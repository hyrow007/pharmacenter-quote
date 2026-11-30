import { NextResponse } from "next/server";
import { gate } from "../../orders/_lib/gate";
import { loadIssueContext } from "@/app/issues/_lib/issueContext";
import {
  streamMessage,
  type ApiMessage,
  type ContentBlock,
} from "@/app/orders/_lib/anthropicStream";
import {
  TOOLS,
  TOOL_LABELS,
  DEFAULT_MODEL,
  DEFAULT_EFFORT,
  buildSystem,
  runTool,
  type ActionEvent,
  type ToolCtx,
} from "@/app/issues/_lib/issueAssistant";

// /api/issues/chat -- the part issue assistant.
//
// GET  ?issueId=<uuid>   the issue's whole conversation
//      ?threadId=<uuid>  one intake thread, before it has become an issue
// POST { message, lang, issueId?, threadId? } -> NDJSON stream:
//        {"t":"text","d":"…"}               reply text as it is written
//        {"t":"status","label":"…"}         thinking / running a tool
//        {"t":"action","action":{…}}        something was recorded
//        {"t":"issue","id":"<uuid>"}        an issue was just OPENED in this
//                                           thread -- the client goes to it
//        {"t":"done","id":"<message id>"}
//        {"t":"error","error":"…"}
//
// Threads, not issues, are the unit of conversation. An issue is born out of
// a conversation that starts before it exists: someone describes a problem,
// the assistant pins the part, and only then is there a row to attach to. So
// the browser mints a thread_id up front, messages hang off that, and the
// moment open_issue succeeds every message in the thread is stamped with the
// new issue_id -- the intake conversation becomes the issue's history rather
// than being thrown away.

export const runtime = "nodejs";
export const maxDuration = 60;

const BUDGET_MS = 52_000;
const MAX_ROUNDS = 8;
const HISTORY_TURNS = 30;

const MSG_COLS =
  "id, thread_id, issue_id, role, content, lang, tool_events, " +
  "author_email, author_name, created_at";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v: string | null): string | null => (v && UUID_RE.test(v) ? v : null);

export async function GET(request: Request) {
  const g = await gate();
  if (g.error) return g.error;
  const url = new URL(request.url);
  const issueId = uuid(url.searchParams.get("issueId"));
  const threadId = uuid(url.searchParams.get("threadId"));
  if (!issueId && !threadId) {
    return NextResponse.json({ ok: false, error: "need issueId or threadId" }, { status: 400 });
  }
  const q = g.supabase.from("part_issue_messages").select(MSG_COLS);
  const { data, error } = await (issueId ? q.eq("issue_id", issueId) : q.eq("thread_id", threadId!))
    .order("created_at", { ascending: true })
    .limit(300);
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true, me: g.email, messages: data ?? [] });
}

export async function POST(request: Request) {
  const started = Date.now();
  const g = await gate();
  if (g.error) return g.error;

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return NextResponse.json({ ok: false, error: "no_api_key" }, { status: 503 });
  const model = process.env.SO_CHAT_MODEL || DEFAULT_MODEL;
  const effort = process.env.SO_CHAT_EFFORT || DEFAULT_EFFORT;

  let body: { message?: string; lang?: string; issueId?: string; threadId?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
  }
  const message = typeof body.message === "string" ? body.message.trim().slice(0, 8000) : "";
  if (!message) return NextResponse.json({ ok: false, error: "empty_message" }, { status: 400 });
  const lang: "en" | "es" = body.lang === "es" ? "es" : "en";

  let issueId = uuid(body.issueId ?? null);
  let threadId = uuid(body.threadId ?? null);

  // Which conversation is this? An issue page hands us the issue and we pick
  // up (or start) its thread; the register hands us a thread that may already
  // have produced an issue in an earlier turn.
  if (issueId) {
    const { data: issueRow } = await g.supabase
      .from("part_issues")
      .select("id")
      .eq("id", issueId)
      .maybeSingle();
    if (!issueRow) return NextResponse.json({ ok: false, error: "no_such_issue" }, { status: 404 });
    if (!threadId) {
      const { data: last } = await g.supabase
        .from("part_issue_messages")
        .select("thread_id")
        .eq("issue_id", issueId)
        .order("created_at", { ascending: false })
        .limit(1);
      threadId =
        ((last ?? [])[0] as { thread_id: string } | undefined)?.thread_id ?? crypto.randomUUID();
    }
  } else if (threadId) {
    const { data: stamped } = await g.supabase
      .from("part_issue_messages")
      .select("issue_id")
      .eq("thread_id", threadId)
      .not("issue_id", "is", null)
      .limit(1);
    issueId = ((stamped ?? [])[0] as { issue_id: string } | undefined)?.issue_id ?? null;
  } else {
    threadId = crypto.randomUUID();
  }

  // Prior turns, BEFORE this message is saved. Scoped to the issue once there
  // is one, so the conversation reads as one continuous thread even when it
  // was carried on across several sittings.
  const priorQuery = g.supabase
    .from("part_issue_messages")
    .select("role, content, author_name, author_email, created_at");
  const { data: priorRaw } = await (issueId
    ? priorQuery.eq("issue_id", issueId)
    : priorQuery.eq("thread_id", threadId!)
  )
    .order("created_at", { ascending: false })
    .limit(HISTORY_TURNS);
  const prior = ((priorRaw ?? []) as Array<{
    role: "user" | "assistant";
    content: string;
    author_name: string | null;
    author_email: string;
    created_at: string;
  }>).reverse();

  // Writes go through the service role: RLS on these tables grants reads
  // only, same as the readiness and action-log tables.
  const { error: userErr } = await g.admin.from("part_issue_messages").insert({
    thread_id: threadId,
    issue_id: issueId,
    role: "user",
    content: message,
    lang,
    author_email: g.email,
    author_name: g.name,
  });
  if (userErr) {
    return NextResponse.json(
      { ok: false, error: `could not save message: ${userErr.message}` },
      { status: 500 },
    );
  }

  const context = await loadIssueContext(g.supabase, issueId);
  const system = buildSystem({ userName: g.name, userEmail: g.email, lang, context });

  const stamp = (iso: string) =>
    new Date(iso).toLocaleString("en-US", {
      timeZone: "America/New_York",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  const turns: ApiMessage[] = [];
  const push = (role: "user" | "assistant", text: string) => {
    const last = turns[turns.length - 1];
    if (last && last.role === role && typeof last.content === "string") {
      last.content += `\n\n${text}`;
    } else {
      turns.push({ role, content: text });
    }
  };
  for (const m of prior) {
    if (m.role === "user") {
      push("user", `[${m.author_name ?? m.author_email}, ${stamp(m.created_at)}]: ${m.content}`);
    } else if (turns.length > 0) {
      push("assistant", m.content);
    }
  }
  push("user", `[${g.name ?? g.email}, now]: ${message}`);

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (obj: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
        } catch {
          closed = true;
        }
      };
      const actions: ActionEvent[] = [];
      let replyText = "";
      let failure: string | null = null;
      let createdIssueId: string | null = null;
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), BUDGET_MS - (Date.now() - started));

      const ctx: ToolCtx = {
        issueId,
        threadId: threadId!,
        userEmail: g.email,
        userName: g.name,
        supabase: g.supabase,
        admin: g.admin,
        onAction: (a) => {
          actions.push(a);
          send({ t: "action", action: a });
        },
        onIssueCreated: async (id) => {
          createdIssueId = id;
          // The conversation that produced the issue becomes the issue's
          // history. Service role, because RLS only grants reads here.
          await g.admin
            .from("part_issue_messages")
            .update({ issue_id: id })
            .eq("thread_id", threadId!)
            .is("issue_id", null);
          send({ t: "issue", id });
        },
      };

      try {
        send({
          t: "status",
          label: context.issue
            ? lang === "es"
              ? "Leyendo el problema…"
              : "Reading the issue…"
            : lang === "es"
              ? "Pensando…"
              : "Thinking…",
        });
        for (let round = 0; round < MAX_ROUNDS; round++) {
          const result = await streamMessage({
            apiKey,
            model,
            effort,
            system,
            messages: turns,
            tools: TOOLS,
            maxTokens: 8000,
            signal: abort.signal,
            onThinking: () => send({ t: "status", label: lang === "es" ? "Pensando…" : "Thinking…" }),
            onText: (d) => {
              replyText += d;
              send({ t: "text", d });
            },
          });
          if (!result.ok) {
            failure =
              result.error === "timeout"
                ? "timeout"
                : `${result.error}${result.detail ? `: ${result.detail}` : ""}`;
            break;
          }
          turns.push({ role: "assistant", content: result.content });
          const calls = result.content.filter(
            (b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use",
          );
          if (result.stopReason !== "tool_use" || calls.length === 0) break;

          const results: ContentBlock[] = [];
          for (const call of calls) {
            const label = TOOL_LABELS[call.name]?.[lang] ?? call.name;
            send({ t: "status", label: `${label}…` });
            const out = await runTool(call.name, call.input, ctx);
            results.push({
              type: "tool_result",
              tool_use_id: call.id,
              content: out.content,
              ...(out.isError ? { is_error: true } : {}),
            });
          }
          turns.push({ role: "user", content: results });
          if (replyText && !replyText.endsWith("\n")) {
            replyText += "\n\n";
            send({ t: "text", d: "\n\n" });
          }
          if (round === MAX_ROUNDS - 1) failure = "too_many_steps";
        }
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      } finally {
        clearTimeout(timer);
      }

      if (failure) {
        const note =
          failure === "timeout"
            ? lang === "es"
              ? "(Se acabó el tiempo antes de terminar. Pregunta de nuevo para continuar.)"
              : "(Ran out of time before finishing. Ask again to continue.)"
            : `(Error: ${failure.slice(0, 200)})`;
        replyText = replyText ? `${replyText.trimEnd()}\n\n${note}` : note;
        send({ t: failure === "timeout" ? "text" : "error", d: `\n\n${note}`, error: failure });
      }

      const { data: asstRow } = await g.admin
        .from("part_issue_messages")
        .insert({
          thread_id: threadId,
          issue_id: ctx.issueId,
          role: "assistant",
          content: replyText.trim() || "(no reply)",
          lang,
          tool_events: actions,
          model,
          author_email: g.email,
          author_name: "Issue assistant",
        })
        .select("id")
        .single();
      send({
        t: "done",
        id: asstRow ? String((asstRow as { id: string }).id) : null,
        issueId: createdIssueId ?? ctx.issueId,
      });
      if (!closed) {
        try {
          controller.close();
        } catch {
          /* already closed by the client */
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}
