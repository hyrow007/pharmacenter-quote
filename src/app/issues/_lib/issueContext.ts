import type { SupabaseClient } from "@supabase/supabase-js";
import { PART_ISSUE_COLS, normalizePart, type PartIssue } from "@/lib/partIssues";

// What the issue assistant is given to work with, and the reads behind it.
//
// Two shapes, because the assistant does two jobs. On an issue's own page it
// needs that issue, its activity log, and the part's situation. On the
// register it has no issue yet -- it is helping someone describe one -- so it
// needs to be able to find a part from a half-remembered number or a
// description, and to see what is already logged against it before opening a
// duplicate.

export type IssueEvent = {
  id: string;
  kind: "opened" | "edited" | "note" | "resolved" | "reopened" | "part_added" | "part_removed";
  body: string | null;
  actor_email: string;
  actor_name: string | null;
  source: "ui" | "chat";
  created_at: string;
};

export const ISSUE_EVENT_COLS =
  "id, kind, body, actor_email, actor_name, source, created_at";

export type PartCandidate = {
  part_num: string;
  description: string | null;
  uom: string | null;
  qty_on_hand: number | null;
  qty_available: number | null;
};

export type PartFacts = {
  part_num: string;
  /** false when the number matches nothing in the inventory mirror. */
  known: boolean;
  description: string | null;
  uom: string | null;
  qty_on_hand: number | null;
  qty_available: number | null;
  qty_on_order: number | null;
  /** Open orders carrying this part -- who is exposed while the issue stands. */
  open_orders: Array<{
    so_number: string;
    customer_name: string | null;
    status_name: string | null;
    date_first_ship: string | null;
    qty_ordered: number | null;
  }>;
  issues: PartIssue[];
};

export type IssueContext = {
  issue:
    | (PartIssue & {
        events: IssueEvent[];
      })
    | null;
  /** One entry per part the issue covers, in the issue's own order. */
  parts: PartFacts[];
};

const PART_COLS =
  "part_num, description, uom, qty_on_hand, qty_available, qty_on_order";

/**
 * Find parts by number or description.
 *
 * Someone on the floor says "1409" or "the Vermoccin blister", not a
 * canonical part number, so both routes have to work. Inventory is the source
 * of truth for what a part IS; matching is case-insensitive and substring so
 * a partial number still lands.
 */
export async function searchParts(
  supabase: SupabaseClient,
  query: string,
  limit = 20,
): Promise<PartCandidate[]> {
  const q = query.trim();
  if (!q) return [];
  const like = q.replace(/[%_,]/g, " ").trim();
  const { data } = await supabase
    .from("fishbowl_part_inventory")
    .select(PART_COLS)
    .or(`part_num.ilike.%${like}%,description.ilike.%${like}%`)
    .order("part_num", { ascending: true })
    .limit(limit);
  const rows = (data ?? []) as unknown as PartCandidate[];
  // An exact number match is what the user meant; put it first however the
  // alphabet would have sorted it.
  const exact = normalizePart(q);
  return rows.sort((a, b) => {
    const ax = normalizePart(a.part_num) === exact ? 0 : 1;
    const bx = normalizePart(b.part_num) === exact ? 0 : 1;
    return ax - bx;
  });
}

/** Open sales orders (Fishbowl 10/20/25) whose product lines carry this part. */
export async function openOrdersForPart(
  supabase: SupabaseClient,
  partNum: string,
): Promise<PartFacts["open_orders"]> {
  const key = normalizePart(partNum);
  if (!key) return [];
  // The mirror keeps lines as a JSON array on the order, so the match happens
  // in memory over the open set (a few hundred rows) rather than as a JSONB
  // predicate. Same filter the Orders board uses, minus the estimate
  // freshness rule: an estimate carrying a flagged part is worth flagging
  // whether or not it is still being quoted.
  const { data } = await supabase
    .from("fishbowl_sales_orders")
    .select("so_number, customer_name, status_name, date_first_ship, is_open, items")
    .in("status_id", [10, 20, 25])
    .limit(1000);
  const rows = (data ?? []) as unknown as Array<{
    so_number: string;
    customer_name: string | null;
    status_name: string | null;
    date_first_ship: string | null;
    is_open: boolean;
    items: Array<{ type_id?: number | null; product_num?: string | null; qty_ordered?: number | null }> | null;
  }>;
  const out: PartFacts["open_orders"] = [];
  for (const r of rows) {
    for (const it of r.items ?? []) {
      const type = it?.type_id;
      if (type !== 10 && type !== 30) continue;
      if (normalizePart(it?.product_num) !== key) continue;
      out.push({
        so_number: r.so_number,
        customer_name: r.customer_name,
        status_name: r.status_name,
        date_first_ship: r.date_first_ship,
        qty_ordered: typeof it.qty_ordered === "number" ? it.qty_ordered : null,
      });
      break;
    }
  }
  return out.sort((a, b) =>
    (a.date_first_ship ?? "9999").localeCompare(b.date_first_ship ?? "9999"),
  );
}

/** Everything known about one part: what it is, who is exposed, what is logged. */
export async function loadPartFacts(
  supabase: SupabaseClient,
  partNum: string,
): Promise<PartFacts> {
  const key = normalizePart(partNum);
  const [invRes, orders] = await Promise.all([
    supabase.from("fishbowl_part_inventory").select(PART_COLS).ilike("part_num", key).limit(1),
    openOrdersForPart(supabase, key),
  ]);
  const inv = ((invRes.data ?? []) as unknown as PartCandidate[])[0] ?? null;
  // part_nums holds the part as Fishbowl spells it (open_issue and add_part
  // both store the inventory spelling), so look it up under that spelling and
  // under the normalized key in case the two differ.
  const spellings = Array.from(new Set([inv?.part_num, key, partNum.trim()].filter(Boolean))) as string[];
  const { data: issueRows } = await supabase
    .from("part_issues")
    .select(PART_ISSUE_COLS)
    .overlaps("part_nums", spellings)
    .order("opened_at", { ascending: false })
    .limit(50);
  const invFull = inv as (PartCandidate & { qty_on_order?: number | null }) | null;
  return {
    part_num: inv?.part_num ?? key,
    known: Boolean(inv),
    description: inv?.description ?? null,
    uom: inv?.uom ?? null,
    qty_on_hand: inv?.qty_on_hand ?? null,
    qty_available: inv?.qty_available ?? null,
    qty_on_order: invFull?.qty_on_order ?? null,
    open_orders: orders,
    issues: (issueRows ?? []) as unknown as PartIssue[],
  };
}

/** One issue with its activity log. */
export async function loadIssue(
  supabase: SupabaseClient,
  issueId: string,
): Promise<(PartIssue & { events: IssueEvent[] }) | null> {
  const { data } = await supabase
    .from("part_issues")
    .select(PART_ISSUE_COLS)
    .eq("id", issueId)
    .maybeSingle();
  if (!data) return null;
  const issue = data as unknown as PartIssue;
  const { data: evs } = await supabase
    .from("part_issue_events")
    .select(ISSUE_EVENT_COLS)
    .eq("issue_id", issueId)
    .order("created_at", { ascending: true })
    .limit(300);
  return { ...issue, events: (evs ?? []) as unknown as IssueEvent[] };
}

/** Facts for every part an issue covers, in the issue's order. */
export async function loadPartsFacts(
  supabase: SupabaseClient,
  partNums: string[],
): Promise<PartFacts[]> {
  return Promise.all(partNums.map((p) => loadPartFacts(supabase, p)));
}

/** The assistant's context: the issue it is sitting on, if any, plus its parts. */
export async function loadIssueContext(
  supabase: SupabaseClient,
  issueId: string | null,
): Promise<IssueContext> {
  if (!issueId) return { issue: null, parts: [] };
  const issue = await loadIssue(supabase, issueId);
  if (!issue) return { issue: null, parts: [] };
  const parts = await loadPartsFacts(supabase, issue.part_nums);
  return { issue, parts };
}
