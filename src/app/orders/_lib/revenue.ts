// Fulfilled-order revenue from the Fishbowl SO mirror. Owned by Orders; the
// KPI app's Sales page and headline metrics read it from here and never
// recompute it.
//
// Decided with the user 2026-11-16:
//   - Revenue = FULFILLED Fishbowl orders (status 60), dated by date_completed
//     (plant day, America/New_York), valued at total_price -- the same field
//     as open order value.
//   - Gross = gross PROFIT: total_price minus Fishbowl's line cost
//     (items[].total_cost, recorded at fulfillment). A zero cost means
//     UNKNOWN, not free (the Yields rule) -- those orders count toward revenue
//     but are left out of gross, and the coverage says how many.
//   - FGBG: an SO whose customer is PharmaCenter itself is a stock build of
//     the house brand, not a sale. Excluded by default, can be included.
//
// Limits of the mirror: the sync sends fulfilled orders completed in roughly
// the last 365 days (first: 2025-10-31), and never sends cancelled ones.
// Customers are matched by name -- the mirror has no customer id.

import type { SupabaseClient } from "@supabase/supabase-js";

export const PLANT_TZ = "America/New_York";
const FULFILLED = 60;
const PAGE = 1000;

export type FulfilledOrder = {
  so: string;
  customer: string;     // display name, as first seen
  customerKey: string;  // matching key (trimmed, lowercased, spaces collapsed)
  day: string;          // plant date of completion, YYYY-MM-DD
  revenue: number;
  cost: number | null;  // null = unknown (Fishbowl cost 0 or missing)
  house: boolean;       // PharmaCenter's own stock build (FGBG)
};

export function plantDay(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: PLANT_TZ }).format(new Date(iso));
}

export function customerKey(name: string | null): string {
  return (name ?? "—").trim().toLowerCase().replace(/\s+/g, " ").replace(/[.,]+$/g, "");
}

/** PharmaCenter as its own customer = house-brand (FGBG) stock build. */
export function isHouse(name: string | null): boolean {
  return /pharma\s*center/i.test(name ?? "");
}

type Row = {
  so_number: string;
  customer_name: string | null;
  date_completed: string | null;
  total_price: number | null;
  items: { total_cost?: number | null }[] | null;
};

// ---------- full history (fishbowl_so_history) ----------
//
// The SO mirror only reaches ~365 days back. fishbowl_so_history holds one
// slim row per SO ever (from the nightly sync, 2026-11-30), so with it:
//   - customers are keyed by Fishbowl customer id ("id:678"), not name;
//   - first order placed is the true first-ever order;
//   - the new-customer look-back sees every delivery, not just the last year.
// While the table is still empty everything falls back to the mirror alone.

const HISTORY_ORDERED = new Set([20, 25, 60, 70, 95]); // issued … fulfilled/closed short/historical
const HISTORY_DELIVERED = new Set([60, 70, 95]);       // something shipped

export type History = {
  rows: number;
  soKey: Map<string, string>;          // so_number -> customer key
  firstOrdered: Map<string, string>;   // customer key -> plant day of first SO issued
  delivered: Map<string, string[]>;    // customer key -> plant days of every completed delivery
  earliest: string | null;             // first completed delivery in the history
  monthly: Map<string, MonthRevenue>;  // YYYY-MM -> fulfilled revenue that month (all years)
};

/** Fulfilled (status 60) revenue in one month, by completion date. House-brand
 *  (FGBG) builds are kept apart so the page's checkbox can add them back. */
export type MonthRevenue = {
  revenue: number;
  orders: number;
  unpriced: number;      // orders with a $0 / missing total
  houseRevenue: number;
  houseOrders: number;
};

export function historyKey(fbCustomerId: number | null, name: string | null): string {
  return fbCustomerId !== null && fbCustomerId !== undefined ? `id:${fbCustomerId}` : customerKey(name);
}

export async function loadHistory(supabase: SupabaseClient): Promise<History | null> {
  const h: History = { rows: 0, soKey: new Map(), firstOrdered: new Map(), delivered: new Map(), earliest: null, monthly: new Map() };
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("fishbowl_so_history")
      .select("so_number, fb_customer_id, customer_name, status_id, date_issued, date_completed, total_price")
      .order("fb_so_id")
      .range(from, from + PAGE - 1);
    if (error) return null;
    for (const r of (data ?? []) as {
      so_number: string; fb_customer_id: number | null; customer_name: string | null;
      status_id: number | null; date_issued: string | null; date_completed: string | null;
      total_price: number | null;
    }[]) {
      h.rows += 1;
      const key = historyKey(r.fb_customer_id, r.customer_name);
      h.soKey.set(r.so_number, key);
      const st = r.status_id ?? -1;
      if (HISTORY_ORDERED.has(st) && r.date_issued) {
        const d = plantDay(r.date_issued);
        const cur = h.firstOrdered.get(key);
        if (!cur || d < cur) h.firstOrdered.set(key, d);
      }
      if (HISTORY_DELIVERED.has(st) && r.date_completed) {
        const d = plantDay(r.date_completed);
        const l = h.delivered.get(key) ?? [];
        l.push(d);
        h.delivered.set(key, l);
        if (!h.earliest || d < h.earliest) h.earliest = d;
      }
      if (st === 60 && r.date_completed) {
        const ym = plantDay(r.date_completed).slice(0, 7);
        const m = h.monthly.get(ym) ?? { revenue: 0, orders: 0, unpriced: 0, houseRevenue: 0, houseOrders: 0 };
        const price = typeof r.total_price === "number" ? r.total_price : Number(r.total_price ?? 0) || 0;
        if (isHouse(r.customer_name)) {
          m.houseRevenue += price;
          m.houseOrders += 1;
        } else {
          m.revenue += price;
          m.orders += 1;
          if (price <= 0) m.unpriced += 1;
        }
        h.monthly.set(ym, m);
      }
    }
    if (!data || data.length < PAGE) break;
  }
  return h.rows > 0 ? h : null;
}

/** Every fulfilled order with a completion date, oldest first. With the
 *  history loaded, customers are keyed by Fishbowl customer id. */
export async function loadFulfilled(supabase: SupabaseClient, history?: History | null): Promise<FulfilledOrder[] | null> {
  const out: FulfilledOrder[] = [];
  const names = new Map<string, string>();
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("fishbowl_sales_orders")
      .select("so_number, customer_name, date_completed, total_price, items")
      .eq("status_id", FULFILLED)
      .not("date_completed", "is", null)
      .order("date_completed")
      .range(from, from + PAGE - 1);
    if (error) return null;
    for (const r of (data ?? []) as Row[]) {
      if (!r.date_completed) continue;
      const key = history?.soKey.get(r.so_number) ?? customerKey(r.customer_name);
      if (!names.has(key)) names.set(key, (r.customer_name ?? "—").trim());
      const cost = (r.items ?? []).reduce((a, it) => a + (typeof it?.total_cost === "number" ? it.total_cost : 0), 0);
      out.push({
        so: r.so_number,
        customer: names.get(key)!,
        customerKey: key,
        day: plantDay(r.date_completed),
        revenue: r.total_price ?? 0,
        cost: cost > 0 ? cost : null,
        house: isHouse(r.customer_name),
      });
    }
    if (!data || data.length < PAGE) break;
  }
  return out;
}

/**
 * The day each customer's earliest sales order was ISSUED (placed), across
 * every order the mirror holds -- open, in progress or fulfilled; estimates
 * excluded. Keyed like FulfilledOrder.customerKey. Limited to what the mirror
 * keeps: fulfilled orders completed since ~2025-10-31 plus everything open.
 */
export async function loadFirstOrdered(supabase: SupabaseClient): Promise<Map<string, string> | null> {
  const out = new Map<string, string>();
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("fishbowl_sales_orders")
      .select("customer_name, date_issued")
      .in("status_id", [20, 25, FULFILLED])
      .not("date_issued", "is", null)
      .order("so_number")
      .range(from, from + PAGE - 1);
    if (error) return null;
    for (const r of (data ?? []) as { customer_name: string | null; date_issued: string }[]) {
      const key = customerKey(r.customer_name);
      const day = plantDay(r.date_issued);
      const cur = out.get(key);
      if (!cur || day < cur) out.set(key, day);
    }
    if (!data || data.length < PAGE) break;
  }
  return out;
}

export function firstDay(rows: FulfilledOrder[]): string | null {
  return rows.length ? rows[0].day : null;
}

// ---------- months ----------

export function monthOf(day: string): string {
  return day.slice(0, 7);
}

export function monthsBetween(fromMonth: string, toMonth: string): string[] {
  const out: string[] = [];
  let [y, m] = fromMonth.split("-").map(Number);
  const [ty, tm] = toMonth.split("-").map(Number);
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
    if (out.length > 120) break;
  }
  return out;
}

export function addMonths(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  const target = d.getUTCMonth() + n;
  d.setUTCDate(1);
  d.setUTCMonth(target);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(Number(day.slice(8, 10)), last));
  return d.toISOString().slice(0, 10);
}

/** Last day of a YYYY-MM month. */
export function monthEnd(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

// ---------- sales by customer ----------

export type CustomerSales = {
  key: string;
  name: string;
  revenue: number;
  share: number;            // of total revenue in the range, 0..1
  orders: number;
  byMonth: Map<string, number>;
};

export type SalesByCustomer = {
  months: string[];
  total: number;
  totalByMonth: Map<string, number>;
  customers: CustomerSales[]; // sorted by revenue, descending
};

export function salesByCustomer(
  rows: FulfilledOrder[],
  from: string, // YYYY-MM-DD inclusive
  to: string,   // YYYY-MM-DD inclusive
  opts: { includeHouse: boolean },
): SalesByCustomer {
  const months = monthsBetween(monthOf(from), monthOf(to));
  const byKey = new Map<string, CustomerSales>();
  const totalByMonth = new Map<string, number>(months.map((m) => [m, 0]));
  let total = 0;
  for (const r of rows) {
    if (r.day < from || r.day > to) continue;
    if (r.house && !opts.includeHouse) continue;
    const c = byKey.get(r.customerKey) ?? { key: r.customerKey, name: r.customer, revenue: 0, share: 0, orders: 0, byMonth: new Map() };
    c.revenue += r.revenue;
    c.orders += 1;
    const m = monthOf(r.day);
    c.byMonth.set(m, (c.byMonth.get(m) ?? 0) + r.revenue);
    totalByMonth.set(m, (totalByMonth.get(m) ?? 0) + r.revenue);
    total += r.revenue;
    byKey.set(r.customerKey, c);
  }
  const customers = [...byKey.values()].sort((a, b) => b.revenue - a.revenue);
  for (const c of customers) c.share = total > 0 ? c.revenue / total : 0;
  return { months, total, totalByMonth, customers };
}

// ---------- new customers ----------

export type NewCustomer = {
  key: string;
  name: string;
  firstDay: string;        // first fulfilled order in the period
  firstOrdered: string | null; // earliest SO issued (placed), any status but estimate
  orders: number;
  revenue: number;
  gross: number;           // over orders with a known cost
  costKnownRevenue: number; // revenue of the orders the gross rests on
  costKnown: number;
  // "new": no delivery ever before firstDay. "returning": delivered before,
  // but nothing in the look-back window (user, 2026-11-30: split them).
  kind: "new" | "returning";
  lastBefore: string | null;  // last delivery before coming back (returning only)
};

export type GroupTotals = {
  count: number;
  revenue: number;
  gross: number;
  costKnownRevenue: number;
  ordersKnown: number;
  ordersTotal: number;
};

export type NewCustomers = {
  lookbackMonths: number;
  customers: NewCustomer[];  // new AND returning, by revenue, descending
  /** True when the full SO history is loaded, so new vs returning is known. */
  canTellReturning: boolean;
  returning: GroupTotals;
  // The fields below are NEW customers only.
  count: number;
  revenue: number;
  gross: number;
  costKnownRevenue: number;
  ordersKnown: number;
  ordersTotal: number;
  periodRevenue: number;     // all customers in the period (same filter), for share
  /** Earliest first-order day for which the full lookback is inside the data. */
  fullHistoryFrom: string | null;
};

/**
 * A customer is NEW in [from, to] when it has a fulfilled order in the period
 * and NO fulfilled order in the `lookbackMonths` before its first order in the
 * period. Revenue and gross are everything it was billed in the period.
 */
export function newCustomers(
  rows: FulfilledOrder[],
  from: string,
  to: string,
  lookbackMonths: number,
  opts: { includeHouse: boolean; firstOrdered?: Map<string, string> | null; history?: History | null },
): NewCustomers {
  const days = new Map<string, string[]>(); // customer -> sorted fulfilled days
  for (const r of rows) {
    if (r.house && !opts.includeHouse) continue;
    const list = days.get(r.customerKey) ?? [];
    list.push(r.day);
    days.set(r.customerKey, list);
  }
  // Every delivery Fishbowl ever recorded, beyond the mirror's year.
  if (opts.history) {
    for (const [key, list] of opts.history.delivered) {
      const cur = days.get(key) ?? [];
      days.set(key, cur.concat(list));
    }
  }
  const firstOrdered = opts.history?.firstOrdered ?? opts.firstOrdered ?? null;
  for (const l of days.values()) l.sort();

  const inPeriod = new Map<string, FulfilledOrder[]>();
  let periodRevenue = 0;
  for (const r of rows) {
    if (r.day < from || r.day > to) continue;
    if (r.house && !opts.includeHouse) continue;
    periodRevenue += r.revenue;
    const l = inPeriod.get(r.customerKey) ?? [];
    l.push(r);
    inPeriod.set(r.customerKey, l);
  }

  const out: NewCustomer[] = [];
  for (const [key, orders] of inPeriod) {
    const first = orders.reduce((a, o) => (o.day < a ? o.day : a), orders[0].day);
    const windowStart = addMonths(first, -lookbackMonths);
    const prior = (days.get(key) ?? []).filter((d) => d < first);
    if (prior.some((d) => d >= windowStart)) continue; // delivered within the look-back: not new
    const lastBefore = prior.length ? prior.reduce((a, d) => (d > a ? d : a)) : null;
    let revenue = 0, gross = 0, costKnownRevenue = 0, costKnown = 0;
    for (const o of orders) {
      revenue += o.revenue;
      if (o.cost !== null) { gross += o.revenue - o.cost; costKnownRevenue += o.revenue; costKnown += 1; }
    }
    out.push({ key, name: orders[0].customer, firstDay: first, firstOrdered: firstOrdered?.get(key) ?? null, orders: orders.length, revenue, gross, costKnownRevenue, costKnown, kind: lastBefore ? "returning" : "new", lastBefore });
  }
  out.sort((a, b) => b.revenue - a.revenue);

  const earliest = opts.history?.earliest ?? firstDay(rows);
  const totals = (list: NewCustomer[]): GroupTotals => ({
    count: list.length,
    revenue: list.reduce((a, c) => a + c.revenue, 0),
    gross: list.reduce((a, c) => a + c.gross, 0),
    costKnownRevenue: list.reduce((a, c) => a + c.costKnownRevenue, 0),
    ordersKnown: list.reduce((a, c) => a + c.costKnown, 0),
    ordersTotal: list.reduce((a, c) => a + c.orders, 0),
  });
  const fresh = totals(out.filter((c) => c.kind === "new"));
  return {
    lookbackMonths,
    customers: out,
    canTellReturning: !!opts.history,
    returning: totals(out.filter((c) => c.kind === "returning")),
    count: fresh.count,
    revenue: fresh.revenue,
    gross: fresh.gross,
    costKnownRevenue: fresh.costKnownRevenue,
    ordersKnown: fresh.ordersKnown,
    ordersTotal: fresh.ordersTotal,
    periodRevenue,
    fullHistoryFrom: earliest ? addMonths(earliest, lookbackMonths) : null,
  };
}


// ---------- revenue by year (fishbowl_so_history) ----------
//
// User, 2026-12-05: compare revenue across 3, 5 or 10 years. Same definition as
// the rest of the Sales page -- fulfilled orders (status 60) by completion
// date, total_price -- but from the full history rather than the mirror's year.
// Fishbowl SO prices were mostly not entered before 2018 (2012-2017 orders are
// nearly all $0), so a year where most orders are unpriced is flagged, never
// presented as a real low year.

export type YearRevenue = {
  year: number;
  revenue: number;
  orders: number;
  unpriced: number;
  byMonth: (number | null)[];  // Jan..Dec; null for months not reached yet
  partial: boolean;            // the current year, still running
  pricesMissing: boolean;      // most orders have no price in Fishbowl
};

export function revenueByYear(history: History, years: number, today: string, includeHouse: boolean): YearRevenue[] {
  const thisYear = Number(today.slice(0, 4));
  const thisMonth = Number(today.slice(5, 7));
  const out: YearRevenue[] = [];
  for (let y = thisYear - years + 1; y <= thisYear; y++) {
    const byMonth: (number | null)[] = [];
    let revenue = 0, orders = 0, unpriced = 0;
    for (let m = 1; m <= 12; m++) {
      if (y === thisYear && m > thisMonth) { byMonth.push(null); continue; }
      const r = history.monthly.get(`${y}-${String(m).padStart(2, "0")}`);
      const v = (r?.revenue ?? 0) + (includeHouse ? r?.houseRevenue ?? 0 : 0);
      byMonth.push(v);
      revenue += v;
      orders += (r?.orders ?? 0) + (includeHouse ? r?.houseOrders ?? 0 : 0);
      unpriced += r?.unpriced ?? 0;
    }
    out.push({ year: y, revenue, orders, unpriced, byMonth, partial: y === thisYear, pricesMissing: orders > 0 && unpriced / orders > 0.25 });
  }
  return out;
}

/** Revenue in the same months of a year that `upToMonth` covers (for YTD comparisons). */
export function yearToDate(y: YearRevenue, upToMonth: number): number {
  return y.byMonth.slice(0, upToMonth).reduce<number>((a, v) => a + (v ?? 0), 0);
}
