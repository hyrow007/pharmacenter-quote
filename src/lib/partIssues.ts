import type { SupabaseClient } from "@supabase/supabase-js";

// Part issues, as every other app reads them.
//
// An issue is raised against one or more PART NUMBERS, not a sales order, and
// it alerts on every open order carrying ANY of those parts until someone
// resolves it. One problem often touches several products -- the same
// blister tooling runs several SKUs -- so an issue carries a list
// (part_nums), with one title, one log and one resolution. The
// register itself lives at issues.pharmacenter.app; this file is the read
// side that Orders -- and later Dielines, Yields, Quote -- use to surface the
// flag where the part shows up.
//
// The table is small by nature (a production issue worth logging happens a
// few times a month), so the open set comes across whole and the match
// happens in memory. No per-part queries, no N+1.

export type PartIssue = {
  id: string;
  /** Every part this issue covers. Never empty. */
  part_nums: string[];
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
  "id, part_nums, title, detail, noticed_on_so, opened_by, opened_by_name, " +
  "opened_at, resolved_at, resolved_by, resolved_by_name, resolution";

/**
 * Where an issue's own page lives, for links from other apps.
 *
 * issues.pharmacenter.app is NOT provisioned yet (checked 2026-12-05: it does
 * not resolve), so links pointed there go nowhere. Until Master and Jairo add
 * the host in Vercel, Wix and the Supabase allowlist, the register is served
 * from the quote host. Flip this one line when the host resolves.
 */
export const ISSUES_BASE = "https://quote.pharmacenter.app/issues";

export function issueHref(id: string): string {
  return `${ISSUES_BASE}/${id}`;
}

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

/** Open issues grouped by normalized part number. An issue on three parts appears under all three. */
export function issuesByPart(rows: PartIssue[]): Map<string, PartIssue[]> {
  const out = new Map<string, PartIssue[]>();
  for (const r of rows) {
    for (const p of new Set((r.part_nums ?? []).map(normalizePart))) {
      if (!p) continue;
      out.set(p, [...(out.get(p) ?? []), r]);
    }
  }
  return out;
}

/** An issue that applies to an order, with the order's parts that triggered it. */
export type OrderPartIssue = PartIssue & {
  /** The issue's parts that this order actually carries -- what to show on the alert. */
  matched_parts: string[];
};

/**
 * The open issues that apply to one sales order: any issue naming a part that
 * appears on a line of that order. An issue covering two parts the order
 * carries comes back ONCE, with both in matched_parts -- one alert per
 * problem, not one per line.
 *
 * Takes the SO's items as the mirror stores them (a JSON array on
 * fishbowl_sales_orders). Lines are filtered to real product lines -- sale
 * (10) and drop ship (30) -- the same rule the cards and the detail page use,
 * so a note or discount line can never drag an alert in.
 */
export function issuesForOrder(
  items: Array<{ type_id?: number | null; product_num?: string | null }> | null,
  byPart: Map<string, PartIssue[]>,
): OrderPartIssue[] {
  if (!items || byPart.size === 0) return [];
  const byId = new Map<string, OrderPartIssue>();
  for (const it of items) {
    const type = it?.type_id;
    if (type !== 10 && type !== 30) continue;
    const key = normalizePart(it?.product_num);
    const hits = byPart.get(key);
    if (!hits) continue;
    for (const h of hits) {
      const cur = byId.get(h.id) ?? { ...h, matched_parts: [] };
      const shown = h.part_nums.find((p) => normalizePart(p) === key) ?? key;
      if (!cur.matched_parts.includes(shown)) cur.matched_parts.push(shown);
      byId.set(h.id, cur);
    }
  }
  return Array.from(byId.values());
}
