import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readBoard, type BoardItem } from "./board";

// One pull: read the Monday board live, store what it says now, and record
// every change in the four fields that describe where an opportunity stands.
//
// Runs on every page view and once a day from /api/cron/daily, so history is
// written on days nobody opens the app. The board keeps no history of its own
// and its Closed group has never been used -- opportunity_stage_changes is the
// only record of movement there will ever be, and it starts at the first pull.
//
// Reading and recording are separate on purpose: if the database write fails
// (say the migration has not been applied yet) the page still shows the live
// board, and says that history is not being recorded. A broken history must
// not look like a quiet pipeline, and it must not hide the pipeline either.
//
// Nothing here writes to Monday.

export type Trigger = "view" | "cron" | "manual";

export type PullResult =
  | { ok: true; items: BoardItem[]; at: string; changes: number; recordError: string | null }
  | { ok: false; error: string; at: string };

type Stored = {
  item_id: number;
  group_title: string | null;
  classification: string | null;
  owners: string[] | null;
  next_follow_up: string | null;
  outcome: string | null;
  removed_at: string | null;
};

type Change = {
  item_id: number;
  field: "group" | "classification" | "owners" | "next_follow_up" | "outcome" | "present";
  from_value: string | null;
  to_value: string | null;
};

const ownersText = (o: string[] | null | undefined) => (o && o.length ? [...o].sort().join(", ") : null);

/** What changed between the stored row and the board. Pure, for testing. */
export function diff(prev: Stored | undefined, cur: BoardItem): Change[] {
  if (!prev || prev.removed_at) {
    // First sighting (or back from the dead): one 'present' row carrying the
    // group it was in, so time-in-stage has a starting point.
    return [{ item_id: cur.item_id, field: "present", from_value: null, to_value: cur.group_title }];
  }
  const out: Change[] = [];
  const pairs: [Change["field"], string | null, string | null][] = [
    ["group", prev.group_title, cur.group_title],
    ["classification", prev.classification, cur.classification],
    ["owners", ownersText(prev.owners), ownersText(cur.owners)],
    ["next_follow_up", prev.next_follow_up, cur.next_follow_up],
    ["outcome", prev.outcome, cur.outcome],
  ];
  for (const [field, a, b] of pairs) {
    if ((a ?? null) !== (b ?? null)) out.push({ item_id: cur.item_id, field, from_value: a, to_value: b });
  }
  return out;
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message.slice(0, 300);
  if (err && typeof err === "object" && "message" in err) return String((err as { message: unknown }).message).slice(0, 300);
  return String(err).slice(0, 300);
}

async function record(db: SupabaseClient, items: BoardItem[], pullId: number | null, now: string): Promise<number> {
  const { data: prevRows, error: readErr } = await db
    .from("opportunity_items")
    .select("item_id, group_title, classification, owners, next_follow_up, outcome, removed_at");
  if (readErr) throw readErr;
  const prev = new Map<number, Stored>();
  for (const r of (prevRows ?? []) as Stored[]) prev.set(Number(r.item_id), r);

  const changes: Change[] = [];
  for (const it of items) changes.push(...diff(prev.get(it.item_id), it));

  // Gone from the board since last time: deleted or archived on Monday.
  const seen = new Set(items.map((i) => i.item_id));
  const gone = [...prev.values()].filter((p) => !p.removed_at && !seen.has(Number(p.item_id)));
  for (const g of gone) changes.push({ item_id: Number(g.item_id), field: "present", from_value: g.group_title, to_value: null });

  // latest_update_text is customer correspondence: shown live, never stored.
  const rows = items.map((it) => {
    const { latest_update_text: _drop, brief_url: _brief, ...keep } = it;
    void _drop;
    void _brief;
    return { ...keep, last_seen_at: now, removed_at: null };
  });
  if (rows.length) {
    const { error } = await db.from("opportunity_items").upsert(rows, { onConflict: "item_id" });
    if (error) throw error;
  }
  if (gone.length) {
    const { error } = await db
      .from("opportunity_items")
      .update({ removed_at: now })
      .in("item_id", gone.map((g) => Number(g.item_id)));
    if (error) throw error;
  }
  if (changes.length) {
    const { error } = await db
      .from("opportunity_stage_changes")
      .insert(changes.map((c) => ({ ...c, observed_at: now, pull_id: pullId })));
    if (error) throw error;
  }
  return changes.length;
}

export async function pullOpportunities(db: SupabaseClient | null, trigger: Trigger): Promise<PullResult> {
  const now = new Date().toISOString();

  let pullId: number | null = null;
  let recordError: string | null = db ? null : "server_misconfigured";
  if (db) {
    const { data, error } = await db.from("opportunity_pulls").insert({ trigger, started_at: now }).select("id").single();
    if (error) recordError = describe(error);
    else pullId = Number((data as { id: number }).id);
  }
  const finish = async (fields: Record<string, unknown>) => {
    if (db && pullId !== null) {
      await db.from("opportunity_pulls").update({ finished_at: new Date().toISOString(), ...fields }).eq("id", pullId);
    }
  };

  let items: BoardItem[];
  try {
    items = await readBoard();
  } catch (err) {
    const error = describe(err);
    await finish({ ok: false, error });
    return { ok: false, error, at: now };
  }

  let changes = 0;
  if (db && !recordError) {
    try {
      changes = await record(db, items, pullId, now);
    } catch (err) {
      recordError = describe(err);
    }
  }
  await finish({ ok: recordError === null, item_count: items.length, changes, error: recordError });
  return { ok: true, items, at: now, changes, recordError };
}
