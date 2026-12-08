import type { SupabaseClient } from "@supabase/supabase-js";

// Part issues, as every other app reads them.
//
// An issue is raised against one or more PART NUMBERS and/or one or more
// CUSTOMERS -- never against a single sales order -- and it alerts on every
// open order that carries ANY listed part OR belongs to ANY listed customer,
// until someone resolves it. One problem often touches several products (the
// same blister tooling runs several SKUs), and some problems are about the
// customer rather than any product (their supplied components always arrive
// late, their artwork always needs a second proof). Either way it is one
// issue: one title, one log, one resolution. The
// register itself lives at issues.pharmacenter.app; this file is the read
// side that Orders -- and later Dielines, Yields, Quote -- use to surface the
// flag where the part shows up.
//
// The table is small by nature (a production issue worth logging happens a
// few times a month), so the open set comes across whole and the match
// happens in memory. No per-part queries, no N+1.

export type PartIssue = {
  id: string;
  /** Parts this issue covers. May be empty when it targets customers. */
  part_nums: string[];
  /**
   * Customers this issue covers, as Fishbowl spells them -- every order of
   * theirs is flagged. May be empty when it targets parts. The two lists
   * together are never empty.
   */
  customer_names: string[];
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
  "id, part_nums, customer_names, title, detail, noticed_on_so, opened_by, opened_by_name, " +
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

/** Customer names compare case- and whitespace-insensitively. */
export function normalizeCustomer(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/\s+/g, " ").toUpperCase();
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

/** Open issues grouped by normalized customer name. */
export function issuesByCustomer(rows: PartIssue[]): Map<string, PartIssue[]> {
  const out = new Map<string, PartIssue[]>();
  for (const r of rows) {
    for (const c of new Set((r.customer_names ?? []).map(normalizeCustomer))) {
      if (!c) continue;
      out.set(c, [...(out.get(c) ?? []), r]);
    }
  }
  return out;
}

/** Both lookups, built once per page from the open set. */
export type IssueIndex = {
  byPart: Map<string, PartIssue[]>;
  byCustomer: Map<string, PartIssue[]>;
};

export function indexIssues(rows: PartIssue[]): IssueIndex {
  return { byPart: issuesByPart(rows), byCustomer: issuesByCustomer(rows) };
}

/** An issue that applies to an order, with what about the order triggered it. */
export type OrderPartIssue = PartIssue & {
  /** The issue's parts that this order actually carries. */
  matched_parts: string[];
  /** The order's customer, when the issue flags that customer's orders. */
  matched_customer: string | null;
};

/**
 * The open issues that apply to one sales order: any issue naming a part that
 * appears on a line of that order, or naming the order's customer. An issue
 * that matches several ways comes back ONCE, with every reason recorded --
 * one alert per problem, not one per line.
 *
 * Lines are filtered to real product lines -- sale (10) and drop ship (30) --
 * the same rule the cards and the detail page use, so a note or discount line
 * can never drag an alert in.
 */
export function issuesForOrder(
  order: {
    customer_name?: string | null;
    items: Array<{ type_id?: number | null; product_num?: string | null }> | null;
  },
  index: IssueIndex,
): OrderPartIssue[] {
  if (index.byPart.size === 0 && index.byCustomer.size === 0) return [];
  const byId = new Map<string, OrderPartIssue>();
  const entry = (h: PartIssue): OrderPartIssue => {
    const cur = byId.get(h.id) ?? { ...h, matched_parts: [], matched_customer: null };
    byId.set(h.id, cur);
    return cur;
  };

  const cust = normalizeCustomer(order.customer_name);
  if (cust) {
    for (const h of index.byCustomer.get(cust) ?? []) {
      const e = entry(h);
      e.matched_customer = h.customer_names.find((c) => normalizeCustomer(c) === cust) ?? order.customer_name ?? cust;
    }
  }

  for (const it of order.items ?? []) {
    const type = it?.type_id;
    if (type !== 10 && type !== 30) continue;
    const key = normalizePart(it?.product_num);
    for (const h of index.byPart.get(key) ?? []) {
      const e = entry(h);
      const shown = h.part_nums.find((p) => normalizePart(p) === key) ?? key;
      if (!e.matched_parts.includes(shown)) e.matched_parts.push(shown);
    }
  }
  return Array.from(byId.values());
}

/** What to print on an alert for why it applies: the parts, else the customer. */
export function matchLabel(i: OrderPartIssue): string {
  if (i.matched_parts.length) return i.matched_parts.join(", ");
  return i.matched_customer ?? "";
}
