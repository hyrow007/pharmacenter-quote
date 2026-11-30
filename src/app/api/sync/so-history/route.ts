import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

// POST /api/sync/so-history
//
// Receives one slim row per Fishbowl sales order EVER (every status, no line
// items) from the nightly sync (pharmacenter-sync 52e3fbb) and writes
// public.fishbowl_so_history. Contract: claude/so-history.md. Read by KPI for
// customers' true first order and the new-customer test.
//
// Same shape as /api/sync/purchase-orders: bearer FISHBOWL_SYNC_SECRET,
// service-role write, batches share a run_id.
//
//   1. Data batch:  { run_id, so_history: [ {...}, ... ] }   (key MUST be so_history)
//   2. Finalize:    { run_id, finalize: true }
//
// Finalize deletes rows the current run did not send (an SO deleted in
// Fishbowl). Guarded: if this run wrote fewer than MIN_ROWS_FOR_FINALIZE rows
// it is treated as partial and nothing is deleted -- a failed run must never
// wipe the history.

export const runtime = "nodejs";

const MIN_ROWS_FOR_FINALIZE = 1000;

type HistoryPayload = {
  fb_so_id: number;
  so_number: string;
  fb_customer_id?: number | null;
  customer_name?: string | null;
  status_id?: number | null;
  date_created?: string | null;
  date_issued?: string | null;
  date_completed?: string | null;
  total_price?: number | null;
};

type Body = { run_id?: string; so_history?: unknown; finalize?: boolean };

function badRequest(msg: string): NextResponse {
  return NextResponse.json({ ok: false, error: msg }, { status: 400 });
}

function isRow(v: unknown): v is HistoryPayload {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  if (typeof r.fb_so_id !== "number" || !Number.isFinite(r.fb_so_id)) return false;
  if (typeof r.so_number !== "string" || r.so_number.trim() === "") return false;
  return true;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

export async function POST(request: Request) {
  const expected = process.env.FISHBOWL_SYNC_SECRET;
  if (!expected) {
    console.error("FISHBOWL_SYNC_SECRET not configured");
    return NextResponse.json({ ok: false, error: "server_misconfigured" }, { status: 500 });
  }
  const authz = request.headers.get("authorization") || "";
  const provided = authz.startsWith("Bearer ") ? authz.slice("Bearer ".length).trim() : "";
  if (provided !== expected) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  let body: Body;
  try {
    body = (await request.json()) as Body;
  } catch {
    return badRequest("bad_json");
  }
  if (typeof body.run_id !== "string" || body.run_id.trim() === "") return badRequest("missing_run_id");

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.error("Supabase env vars missing");
    return NextResponse.json({ ok: false, error: "server_misconfigured" }, { status: 500 });
  }
  const supabase = createClient(url, key, { auth: { persistSession: false } });

  // ----- finalize -----------------------------------------------------
  if (body.finalize) {
    const { count, error: countErr } = await supabase
      .from("fishbowl_so_history")
      .select("fb_so_id", { count: "exact", head: true })
      .eq("sync_run_id", body.run_id);
    if (countErr) {
      console.error("so-history finalize count failed:", countErr.message);
      return NextResponse.json({ ok: false, error: countErr.message }, { status: 500 });
    }
    if ((count ?? 0) < MIN_ROWS_FOR_FINALIZE) {
      console.warn(`so-history finalize skipped: run ${body.run_id} wrote only ${count ?? 0} rows`);
      return NextResponse.json({ ok: true, finalized: false, reason: "partial_run", run_rows: count ?? 0 });
    }
    const { data, error } = await supabase
      .from("fishbowl_so_history")
      .delete()
      .neq("sync_run_id", body.run_id)
      .select("fb_so_id");
    if (error) {
      console.error("so-history finalize failed:", error.message);
      return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
    }
    return NextResponse.json({ ok: true, finalized: true, run_rows: count, removed: (data ?? []).length });
  }

  // ----- data batch ---------------------------------------------------
  if (!Array.isArray(body.so_history)) return badRequest("missing_so_history_array");

  const now = new Date().toISOString();
  const rows: Record<string, unknown>[] = [];
  for (const raw of body.so_history as unknown[]) {
    if (!isRow(raw)) continue;
    rows.push({
      fb_so_id: raw.fb_so_id,
      so_number: raw.so_number.trim(),
      fb_customer_id: num(raw.fb_customer_id),
      customer_name: str(raw.customer_name),
      status_id: num(raw.status_id),
      date_created: str(raw.date_created),
      date_issued: str(raw.date_issued),
      date_completed: str(raw.date_completed),
      total_price: num(raw.total_price),
      sync_run_id: body.run_id,
      synced_at: now,
    });
  }
  if (rows.length === 0) return NextResponse.json({ ok: true, received: 0, upserted: 0 });

  const { error } = await supabase.from("fishbowl_so_history").upsert(rows, { onConflict: "fb_so_id" });
  if (error) {
    console.error("fishbowl_so_history upsert failed:", error.message);
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }
  return NextResponse.json({ ok: true, received: rows.length, upserted: rows.length });
}
