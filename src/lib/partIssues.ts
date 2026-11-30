import type { SupabaseClient } from "@supabase/supabase-js";

// Part issues, as every other app reads them.
//
// An issue is raised against a PART NUMBER, not a sales order, and it alerts
// on every open order carrying that part until someone resolves it. The
// register itself lives at issues.pharmacenter.app; this file is the read
// side that Orders -- and later Dielines, Yields, Quote -- use to surface the
// flag where the part shows up.
//
// The table is small by nature (a production issue worth logging happens a
// few times a month), so the open set comes across whole and the match
// happens in memory. No per-part queries, no N+1.

export type PartIssue = {
  id: string;
  part_num: string;
  title: string;
  detail: string | null;
  noticed_on_so: string | null;
  opened_by: string;
  opened_by_name: string | null;
  opened_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
  resolved_by_name: string | null;
  resolution: string | null;
};

export const PART_ISSUE_COLS =
  "id, part_num, title, detail, noticed_on_so, opened_by, opened_by_name, " +
  "opened_at, resolved_at, resolved_by, resolved_by_name, resolution";

/** Part numbers compare case- and space-insensitively; Fishbowl is inconsistent. */
export function normalizePart(raw: string | null | undefined): string {
  return (raw ?? "").trim().toUpperCase();
}

/** Every unresolved issue, newest first. */
export async function loadOpenPartIssues(
  supabase: SupabaseClient,
): Promise<PartIssue[]> {
  const { data } = await supabase
    .from("part_issues")
    .select(PART_ISSUE_COLS)
    .is("resolved_at", null)
    .order("opened_at", { ascending: false })
    .limit(500);
  return (data ?? []) as unknown as PartIssue[];
}

/** Open issues grouped by normalized part number. */
export function issuesByPart(rows: PartIssue[]): Map<string, PartIssue[]> {
  const out = new Map<string, PartIssue[]>();
  for (const r of rows) {
    const key = normalizePart(r.part_num);
    if (!key) continue;
    out.set(key, [...(out.get(key) ?? []), r]);
  }
  return out;
}

/**
 * The open issues that apply to one sales order: any issue whose part
 * appears on a line of that order.
 *
 * Takes the SO's items as the mirror stores them (a JSON array on
 * fishbowl_sales_orders). Lines are filtered to real product lines -- sale
 * (10) and drop ship (30) -- the same rule the cards and the detail page use,
 * so a note or discount line can never drag an alert in.
 */
export function issuesForOrder(
  items: Array<{ type_id?: number | null; product_num?: string | null }> | null,
  byPart: Map<string, PartIssue[]>,
): PartIssue[] {
  if (!items || byPart.size === 0) return [];
  const seen = new Set<string>();
  const out: PartIssue[] = [];
  for (const it of items) {
    const type = it?.type_id;
    if (type !== 10 && type !== 30) continue;
    const hits = byPart.get(normalizePart(it?.product_num));
    if (!hits) continue;
    for (const h of hits) {
      if (seen.has(h.id)) continue;
      seen.add(h.id);
      out.push(h);
    }
  }
  return out;
}
