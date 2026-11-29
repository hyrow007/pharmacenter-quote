import { NextResponse } from "next/server";
import { requireSyncAuth } from "@/lib/sync-auth";
import { collectMetrics, writeSnapshots } from "@/app/kpi/_lib/run";
import { serviceClient } from "@/app/kpi/_lib/service";
import { overheadDaily } from "@/app/admin/overhead/_lib/auto";
import { pullOpportunities } from "@/app/opportunities/_lib/pull";
import { askForJson } from "@/lib/sync/anthropic";
import {
  buildTranslationPrompt,
  buildSynthesisPrompt,
  keepKnownIds,
  keepKnownSoNumbers,
  sessionNeedsWork,
  noteNeedsWork,
  trimSynthesisInput,
  chunk,
  selectStale,
  inputFingerprint,
  type PendingSession,
  type PendingNote,
  type SynthesisInput,
} from "@/lib/sync/llm-core";

// GET /api/cron/daily
//
// The daily server-side run: translate pending meeting content, then generate
// SO key points. Both used to be Cowork scheduled tasks.
//
// ---------------------------------------------------------------------------
// Why this exists
// ---------------------------------------------------------------------------
// A Cowork scheduled task cannot make an authenticated HTTP call. Its sandbox
// has no outbound network, its shell is Linux (so the Windows scripts written
// for it are unrunnable), its built-in web fetch cannot set headers, and the
// browser route is refused by a credential classifier. Four independent walls.
// The work therefore moved here, where ANTHROPIC_API_KEY already lives and
// nothing depends on a particular laptop being awake. See claude/automation.md.
//
// ---------------------------------------------------------------------------
// Why it calls its own endpoints over HTTP
// ---------------------------------------------------------------------------
// The read and write logic already exists, tested, in /api/sync/*. Duplicating
// those queries here to save two internal hops would mean two copies of the
// same joins drifting apart. The hops cost a few hundred ms inside a 60s
// budget. CRON_SECRET authenticates them — see CRON_SCOPES in sync-auth-core.
//
// ---------------------------------------------------------------------------
// Why one endpoint does both jobs
// ---------------------------------------------------------------------------
// Vercel Hobby allows 2 cron jobs, once daily. /api/sync/monday holds one.
// This is the other, so it has to carry both jobs.
//
// Auth: requireSyncAuth(request, "so-synthesis") — accepts CRON_SECRET (what
// Vercel sends) or SO_SYNTHESIS_SECRET for a manual catch-up run.

export const runtime = "nodejs";
export const maxDuration = 60;

// Hobby kills the function at 60s flat, with no error worth reading. Stop at
// 50 and report what got done: a partial run that says so is worth far more
// than a complete-looking one that was cut off mid-write.
const BUDGET_MS = 50_000;

// Bounded batches keep one enormous backlog from blowing the budget on the
// first model call. Whatever is left is still pending next run.
const MAX_SESSIONS = 12;
const MAX_NOTES = 25;
const MAX_SOS = 24;

// Synthesis goes out in small chunks, each written back as it completes.
//
// One call covering 15 SOs cannot finish inside the budget: bilingual bullets
// for that many orders run to thousands of output tokens, and generation is
// the bottleneck. The first attempt spent the entire 50s and wrote nothing.
// Three per call is ~10s, and a chunk that finishes is a chunk that is saved.
const SO_CHUNK = 3;

// Do not start a chunk without room to finish it. Starting one with 5s left
// guarantees a wasted model call and a timeout instead of a clean stop.
const CHUNK_HEADROOM_MS = 14_000;

type StepResult = Record<string, unknown>;

// Any of the custom domains serves every /api route: src/middleware.ts carves
// /api out of all host rewrites. quote is chosen because it is the canonical
// one; nothing depends on which.
const PUBLIC_BASE = "https://quote.pharmacenter.app";

function baseUrl(request: Request): string {
  const override = process.env.SYNC_BASE_URL;
  if (override) return override.replace(/\/+$/, "");

  const origin = new URL(request.url).origin;

  // NOT VERCEL_URL, and not a *.vercel.app origin. Those deployment URLs sit
  // behind Vercel's Deployment Protection, which answers an unauthenticated
  // request with an HTML SSO page rather than the route. The fetch then dies
  // on `Unexpected token '<'` — a JSON parse error that looks like a bug in
  // the endpoint being called, not an auth wall in front of it. The custom
  // domains are public, so use one of those.
  if (origin.endsWith(".vercel.app")) return PUBLIC_BASE;

  return origin;
}

/**
 * Read a JSON response, or explain what arrived instead.
 *
 * A bare res.json() on an HTML error page throws `Unexpected token '<'`, which
 * says nothing about which host answered or why. Naming the content-type and
 * showing the first bytes turns a whole debugging session into one log line.
 */
async function readJson(res: Response, what: string): Promise<unknown> {
  const type = res.headers.get("content-type") ?? "";
  if (!type.includes("json")) {
    const head = (await res.text().catch(() => "")).slice(0, 120);
    throw new Error(
      `${what}: expected JSON, got ${type || "no content-type"} from ${res.url} — ${head}`,
    );
  }
  return res.json();
}

// Record<string, string> rather than HeadersInit on purpose: HeadersInit is a
// union (Headers | string[][] | Record<string,string>) and spreading a union
// into an object literal does not typecheck under strict mode.
function internalHeaders(): Record<string, string> {
  // Whatever authenticated US is good enough to authenticate our own calls
  // onward: Vercel sends CRON_SECRET, a manual caller sends the dedicated
  // secret, and both are accepted by the scopes we call.
  const token = process.env.CRON_SECRET || process.env.SO_SYNTHESIS_SECRET;
  return token ? { authorization: `Bearer ${token}` } : {};
}

async function translations(
  request: Request,
  signal: AbortSignal,
): Promise<StepResult> {
  const root = baseUrl(request);

  const res = await fetch(`${root}/api/sync/meeting-translations`, {
    headers: internalHeaders(),
    signal,
  });
  if (!res.ok) {
    return { ok: false, error: `fetch_${res.status}` };
  }

  const body = (await readJson(res, "translations read")) as {
    sessions?: PendingSession[];
    notes?: PendingNote[];
  };

  const sessions = (body.sessions ?? []).filter(sessionNeedsWork).slice(0, MAX_SESSIONS);
  const notes = (body.notes ?? []).filter(noteNeedsWork).slice(0, MAX_NOTES);

  if (sessions.length === 0 && notes.length === 0) {
    // Nothing pending is a success, not a failure. Recording it as one is how
    // a healthy quiet day gets mistaken for a broken job.
    return { ok: true, translated: 0, note: "nothing pending" };
  }

  const answer = await askForJson(
    buildTranslationPrompt(sessions, notes),
    8000,
    signal,
  );
  if (!answer.ok) return { ok: false, error: answer.error, detail: answer.detail };

  const out = answer.json as { sessions?: unknown; notes?: unknown };
  const payload = {
    sessions: keepKnownIds(out.sessions, sessions.map((s) => s.id)),
    notes: keepKnownIds(out.notes, notes.map((n) => n.id)),
  };

  if (payload.sessions.length === 0 && payload.notes.length === 0) {
    return { ok: false, error: "model_returned_no_usable_rows" };
  }

  const write = await fetch(`${root}/api/sync/meeting-translations`, {
    method: "POST",
    headers: { ...internalHeaders(), "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!write.ok) {
    return { ok: false, error: `write_${write.status}` };
  }

  return {
    ok: true,
    sessions_translated: payload.sessions.length,
    notes_translated: payload.notes.length,
    sessions_remaining: Math.max(0, (body.sessions ?? []).filter(sessionNeedsWork).length - sessions.length),
  };
}

async function synthesis(
  request: Request,
  signal: AbortSignal,
  deadline: number,
): Promise<StepResult> {
  const root = baseUrl(request);

  const res = await fetch(`${root}/api/sync/so-synthesis/inputs`, {
    headers: internalHeaders(),
    signal,
  });
  if (!res.ok) return { ok: false, error: `fetch_${res.status}` };

  const body = (await readJson(res, "synthesis inputs read")) as {
    sos?: SynthesisInput[];
  };
  const all = body.sos ?? [];

  // The inputs endpoint returns EVERY SO with activity, synthesized or not —
  // skipping fresh ones is the caller's job. Without this filter the same
  // orders are regenerated on every run: the backlog never shrinks and each
  // pass pays for bullets that were already correct. The first drain attempt
  // oscillated between 60 and 63 "remaining" for five passes before this
  // filter existed.
  const stale = selectStale(all);

  // Signature of the inputs each SO was summarized from, captured BEFORE the
  // trim so a reply that gets trimmed out of the prompt still counts. Written
  // back with the bullets; isFresh compares against it next run.
  const fingerprints = new Map<string, string>();
  for (const so of all) fingerprints.set(String(so.so_number), inputFingerprint(so));

  if (stale.length === 0) {
    return {
      ok: true,
      synthesized: 0,
      note: "all current",
      considered: all.length,
    };
  }

  const queue = stale.slice(0, MAX_SOS).map(trimSynthesisInput);

  let written = 0;
  let chunksDone = 0;
  let stopped: string | null = null;
  const errors: string[] = [];

  for (const group of chunk(queue, SO_CHUNK)) {
    if (Date.now() + CHUNK_HEADROOM_MS > deadline) {
      stopped = "out_of_time";
      break;
    }

    // Tokens scale with the chunk, not the backlog.
    const answer = await askForJson(buildSynthesisPrompt(group), 2500, signal);
    if (!answer.ok) {
      errors.push(answer.error);
      // A timeout means the clock beat us and every later chunk would too.
      // Any other error may be specific to this chunk's content, so continue.
      if (answer.error === "timeout") {
        stopped = "timeout";
        break;
      }
      continue;
    }

    const out = answer.json as { items?: unknown };
    const items = keepKnownSoNumbers(
      out.items,
      group.map((g) => String(g.so_number)),
    ).map((item) => {
      const so = String((item as { so_number: string }).so_number);
      const prev = (item as { based_on?: Record<string, unknown> | null })
        .based_on;
      return {
        ...(item as Record<string, unknown>),
        based_on: {
          ...(prev && typeof prev === "object" ? prev : {}),
          fingerprint: fingerprints.get(so) ?? null,
          synthesized_at: new Date().toISOString(),
        },
      };
    });
    if (items.length === 0) {
      errors.push("no_usable_items");
      continue;
    }

    // Write each chunk as it lands. This is the whole point of chunking: a
    // run cut short keeps everything finished so far instead of losing it.
    const write = await fetch(`${root}/api/sync/so-synthesis`, {
      method: "POST",
      headers: { ...internalHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ items }),
      signal,
    });
    if (!write.ok) {
      errors.push(`write_${write.status}`);
      continue;
    }

    written += items.length;
    chunksDone++;
  }

  return {
    // Partial progress is success. The remainder is still pending and the next
    // run picks it up; reporting ok=false here would cry wolf every day there
    // is a backlog.
    ok: written > 0 || (queue.length === 0 && errors.length === 0),
    synthesized: written,
    chunks: chunksDone,
    // Stale minus written — a number that actually falls as work completes.
    // The old `all.length - written` counted every SO the endpoint returned,
    // including fresh ones, so it could never reach zero no matter how much
    // was done. A progress counter that cannot reach zero hides a loop.
    remaining: Math.max(0, stale.length - written),
    considered: all.length,
    ...(stopped ? { stopped } : {}),
    ...(errors.length ? { errors: errors.slice(0, 5) } : {}),
  };
}

// KPI snapshots: one row per metric for today (kpi.pharmacenter.app). First and
// cheap -- no model call, a few queries -- so it never competes with the two
// model steps for the 60s budget. Every value comes from the owning app's
// kpi.ts; see src/app/kpi/_lib/sections.ts.
async function kpiSnapshots(): Promise<StepResult> {
  const db = serviceClient();
  if (!db) return { ok: false, error: "server_misconfigured" };
  const metrics = await collectMetrics(db);
  const r = await writeSnapshots(db, metrics.values());
  return r.ok ? { ok: true, written: r.written } : { ok: false, error: r.error };
}

// Opportunities: one read of the Monday `Oportunites` board, recording any
// change in stage, classification, owner or follow-up date. The page pulls on
// every view too; this guarantees history is written on days nobody opens it.
// No model call, about a second -- runs before the model steps.
async function opportunities(): Promise<StepResult> {
  const r = await pullOpportunities(serviceClient(), "cron");
  if (!r.ok) return { ok: false, error: r.error };
  return r.recordError
    ? { ok: false, items: r.items.length, error: `record: ${r.recordError}` }
    : { ok: true, items: r.items.length, changes: r.changes };
}

async function run(request: Request): Promise<NextResponse> {
  const denied = requireSyncAuth(request, "so-synthesis");
  if (denied) return denied;

  const started = Date.now();
  const deadline = started + BUDGET_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BUDGET_MS);

  const result: Record<string, unknown> = {};
  try {
    // Sequential on purpose. Both steps call the model, and running them at
    // once doubles the peak against a single 60s ceiling for no gain — the
    // cron runs once a day and has nobody waiting on it.
    result.kpi = await kpiSnapshots().catch((err: unknown) => ({ ok: false, error: describe(err) }));
    // Overhead: monthly run-days measurement, QuickBooks pull when the books move,
    // and auto-apply of changes under 10%. Quick (a few seconds at most); runs
    // before the model calls so the budget can never starve it.
    result.overhead = await overheadDaily().catch((err: unknown) => ({ ok: false, error: describe(err) }));
    result.opportunities = await opportunities().catch((err: unknown) => ({ ok: false, error: describe(err) }));
    result.translations = await translations(request, controller.signal).catch(
      (err: unknown) => ({ ok: false, error: describe(err) }),
    );
    result.synthesis = await synthesis(request, controller.signal, deadline).catch(
      (err: unknown) => ({ ok: false, error: describe(err) }),
    );
  } finally {
    clearTimeout(timer);
  }

  const steps = [result.kpi, result.overhead, result.opportunities, result.translations, result.synthesis] as StepResult[];
  const ok = steps.every((s) => s?.ok === true);

  console.log(
    `cron/daily ok=${ok} elapsed_ms=${Date.now() - started} ${JSON.stringify(result)}`,
  );

  // 200 even on partial failure: a non-2xx makes Vercel's cron UI show a red
  // run with no detail, and the body is where the detail is. `ok` is the field
  // to watch, not the status code.
  return NextResponse.json({ ok, elapsed_ms: Date.now() - started, ...result });
}

function describe(err: unknown): string {
  if (err instanceof Error) {
    return err.name === "AbortError" ? "timeout" : err.message.slice(0, 200);
  }
  return String(err).slice(0, 200);
}

// Vercel Cron issues GET. POST is here for manual catch-up runs.
export async function GET(request: Request) {
  return run(request);
}

export async function POST(request: Request) {
  return run(request);
}
