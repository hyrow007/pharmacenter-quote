"use client";

import { useMemo, useState } from "react";
import type { Lang } from "@/lib/i18n/dict";
import LineChart, { OTHERS_COLOR, PALETTE } from "./LineChart";
import s from "../kpi.module.css";

// Sales by customer: the monthly chart and the customer table, together, so a
// customer can be added to or taken off the chart from its table row
// (user, 2026-12-04). Default = the top N by revenue, as before. Everyone not
// picked is summed into "Everyone else", itself toggleable from the legend.
// The pick is kept in the URL (?show=key,key) so a link reproduces the chart.

export type CustomerRow = {
  key: string;
  name: string;
  revenue: number;
  share: number;
  orders: number;
  byMonth: number[]; // aligned with the chart's months
};

export type CustomerChartText = {
  chartLabel: string;
  everyoneElse: string;
  colRank: string;
  colCustomer: string;
  colRevenue: string;
  colShare: string;
  colOrders: string;
  total: string;
  showLabel: string;   // checkbox column / aria
  resetTop: string;    // "Top {n}"
  clearAll: string;
  showOthers: string;  // checkbox label for the "Everyone else" line
  emptyChart: string;  // shown when every line is off
  selectedN: string;   // "{n} on the chart"
  toggleHint: string;
};

function fmtUsd(n: number, lang: Lang): string {
  return new Intl.NumberFormat(lang === "es" ? "es-US" : "en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n);
}
function fmtPct(f: number, lang: Lang, digits = 1): string {
  return new Intl.NumberFormat(lang === "es" ? "es-US" : "en-US", { style: "percent", maximumFractionDigits: digits }).format(f);
}

export default function CustomerChart({
  lang,
  labels,
  tickLabels,
  customers,
  top,
  initialShow,
  total,
  text,
}: {
  lang: Lang;
  labels: string[];
  tickLabels: (string | null)[];
  customers: CustomerRow[]; // ranked by revenue
  top: number;
  initialShow: string[] | null; // keys from ?show=, or null for the default
  total: number;
  text: CustomerChartText;
}) {
  const defaultKeys = useMemo(() => customers.slice(0, top).map((c) => c.key), [customers, top]);
  const known = useMemo(() => new Set(customers.map((c) => c.key)), [customers]);
  const [picked, setPicked] = useState<string[]>(() => {
    const fromUrl = (initialShow ?? []).filter((k) => known.has(k));
    return initialShow && fromUrl.length ? fromUrl : defaultKeys;
  });
  const [showOthers, setShowOthers] = useState(true);

  const persist = (keys: string[]) => {
    try {
      const url = new URL(window.location.href);
      const isDefault = keys.length === defaultKeys.length && keys.every((k, i) => k === defaultKeys[i]);
      if (isDefault) url.searchParams.delete("show");
      else url.searchParams.set("show", keys.join(","));
      window.history.replaceState(null, "", url.toString());
    } catch {
      /* URL is a convenience; the chart works without it */
    }
  };
  const update = (keys: string[]) => {
    // keep table (revenue) order so colours stay put
    const order = new Map(customers.map((c, i) => [c.key, i]));
    const sorted = [...new Set(keys)].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    setPicked(sorted);
    persist(sorted);
  };
  const flip = (key: string) => update(picked.includes(key) ? picked.filter((k) => k !== key) : [...picked, key]);

  const pickedSet = new Set(picked);
  const colorOf = new Map(picked.map((k, i) => [k, PALETTE[i % PALETTE.length]]));
  const shownRows = customers.filter((c) => pickedSet.has(c.key));
  const others = customers.filter((c) => !pickedSet.has(c.key));

  const series = shownRows.map((c) => ({ name: c.name, color: colorOf.get(c.key)!, values: c.byMonth }));
  if (others.length > 0 && picked.length > 0) {
    series.push({
      name: text.everyoneElse,
      color: OTHERS_COLOR,
      values: labels.map((_, m) => others.reduce((a, c) => a + (c.byMonth[m] ?? 0), 0)),
    });
  }
  // "Everyone else" is the customers NOT ticked. With nobody ticked it would be
  // every customer's total -- a line that looks like it belongs to no one
  // (user, 2026-12-05: "the phantom line"). So it only shows beside at least
  // one ticked customer.
  const othersOn = showOthers && picked.length > 0;
  const visible = series.map((_, i) => (i < shownRows.length ? true : othersOn));
  const onToggle = (i: number) => {
    if (i < shownRows.length) flip(shownRows[i].key);
    else setShowOthers((v) => !v);
  };

  return (
    <>
      <LineChart
        labels={labels}
        tickLabels={tickLabels}
        series={series}
        format="usdCompact"
        lang={lang}
        ariaLabel={text.chartLabel}
        visible={visible}
        onToggle={onToggle}
        toggleHint={text.toggleHint}
      />
      <div className={s.pickBar}>
        <span>{text.selectedN.replace("{n}", String(picked.length))}</span>
        <button type="button" className={s.linkBtn} onClick={() => { update(defaultKeys); setShowOthers(true); }}>
          {text.resetTop.replace("{n}", String(top))}
        </button>
        <button type="button" className={s.linkBtn} onClick={() => { update([]); setShowOthers(false); }}>{text.clearAll}</button>
        {others.length > 0 ? (
          <label className={s.check} style={{ minHeight: 0 }}>
            <input type="checkbox" checked={othersOn} disabled={picked.length === 0} onChange={() => setShowOthers((v) => !v)} />
            {text.showOthers}
          </label>
        ) : null}
      </div>
      {picked.length === 0 ? <p className={s.note}>{text.emptyChart}</p> : null}

      <div className={s.tableWrap}>
        <table className={s.table}>
          <thead>
            <tr>
              <th aria-label={text.showLabel} />
              <th className={s.num}>{text.colRank}</th>
              <th>{text.colCustomer}</th>
              <th className={s.num}>{text.colRevenue}</th>
              <th className={s.num}>{text.colShare}</th>
              <th className={s.num}>{text.colOrders}</th>
            </tr>
          </thead>
          <tbody>
            {customers.map((c, i) => {
              const on = pickedSet.has(c.key);
              return (
                <tr key={c.key}>
                  <td className={s.pick}>
                    <input type="checkbox" checked={on} onChange={() => flip(c.key)} aria-label={`${text.showLabel}: ${c.name}`} />
                  </td>
                  <td className={s.num}>{i + 1}</td>
                  <td>
                    {on ? <span className={s.swatch} style={{ background: colorOf.get(c.key) }} /> : null}
                    {c.name}
                  </td>
                  <td className={s.num}>{fmtUsd(c.revenue, lang)}</td>
                  <td className={s.num}>{fmtPct(c.share, lang)}</td>
                  <td className={s.num}>{c.orders}</td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <td />
              <td />
              <td>{text.total}</td>
              <td className={s.num}>{fmtUsd(total, lang)}</td>
              <td className={s.num}>{fmtPct(1, lang, 0)}</td>
              <td className={s.num}>{customers.reduce((a, c) => a + c.orders, 0)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </>
  );
}
