import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { gate } from "../../orders/_lib/gate";

// /api/issues/[id] -- the buttons on an issue page.
//
// PATCH { action: "resolve" | "reopen" | "note", body }
//
// The assistant can do all three through its own tools; this is the direct
// path for when someone just wants to click Resolve and get on with their
// day. Both doors write the same activity-log row, because the log is what
// makes "anyone can resolve" safe: the permission is open, the record of who
// used it is not optional.

export const runtime = "nodejs";

type Params = { params: Promise<{ id: string }> };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function PATCH(request: Request, { params }: Params) {
  const g = await gate();
  if (g.error) return g.error;
  const { id } = await params;
  if (!UUID_RE.test(id)) {
    return NextResponse.json({ ok: false, error: "bad_id" }, { status: 400 });
  }

  let body: { action?: string; body?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
  }
  const action = body.action;
  const text = typeof body.body === "string" ? body.body.trim().slice(0, 4000) : "";

  const { data: cur } = await g.supabase
    .from("part_issues")
    .select("id, part_nums, title, resolved_at")
    .eq("id", id)
    .maybeSingle();
  if (!cur) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
  const issue = cur as unknown as { resolved_at: string | null };

  if (action === "resolve") {
    if (issue.resolved_at) {
      return NextResponse.json({ ok: false, error: "already_resolved" }, { status: 409 });
    }
    // A resolution with no explanation is the failure mode this register
    // exists to prevent -- six months later nobody knows what was done.
    if (!text) {
      return NextResponse.json({ ok: false, error: "resolution_required" }, { status: 400 });
    }
    const { error } = await g.admin
      .from("part_issues")
      .update({
        resolved_at: new Date().toISOString(),
        resolved_by: g.email,
        resolved_by_name: g.name,
        resolution: text,
      })
      .eq("id", id);
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
    await logEvent(g.admin, id, "resolved", text, g.email, g.name);
    return NextResponse.json({ ok: true });
  }

  if (action === "reopen") {
    if (!issue.resolved_at) {
      return NextResponse.json({ ok: false, error: "already_open" }, { status: 409 });
    }
    if (!text) {
      return NextResponse.json({ ok: false, error: "reason_required" }, { status: 400 });
    }
    const { error } = await g.admin
      .from("part_issues")
      .update({
        resolved_at: null,
        resolved_by: null,
        resolved_by_name: null,
        resolution: null,
      })
      .eq("id", id);
    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
    await logEvent(g.admin, id, "reopened", text, g.email, g.name);
    return NextResponse.json({ ok: true });
  }

  if (action === "note") {
    if (!text) return NextResponse.json({ ok: false, error: "body_required" }, { status: 400 });
    await logEvent(g.admin, id, "note", text, g.email, g.name);
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ ok: false, error: "bad_action" }, { status: 400 });
}

async function logEvent(
  admin: SupabaseClient,
  issueId: string,
  kind: "resolved" | "reopened" | "note",
  text: string,
  email: string,
  name: string | null,
): Promise<void> {
  const { error } = await admin.from("part_issue_events").insert({
    issue_id: issueId,
    kind,
    body: text,
    actor_email: email,
    actor_name: name,
    source: "ui",
  });
  if (error) console.error("part_issue_events insert failed:", error.message);
}
