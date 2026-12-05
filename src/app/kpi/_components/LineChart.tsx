"use client";

import { useState } from "react";
import type { Lang } from "@/lib/i18n/dict";
import s from "../kpi.module.css";

// Plain SVG line chart, no library (same approach as Yields' TrendChart).
// A null value breaks the line. `dashed` series draw dashed (estimates).
// Hovering a point shows its numbers via <title>.
//
// Every legend entry is a toggle: click it to hide or show that line, and the
// scale follows what is shown (user, 2026-12-04: any chart with several lines
// lets you pick which ones). Pass `visible` + `onToggle` to control it from
// outside (the Sales page does, from its customer table); otherwise the chart
// keeps its own state.

export type ChartSeries = {
  name: string;
  color: string;
  values: (number | null)[];
  dashed?: boolean;
  dots?: boolean;
};

export type ChartFormat = "usdCompact" | "number";

const W = 900;
const H = 260;
const PAD = { top: 12, right: 16, bottom: 30, left: 70 };

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

export function formatValue(n: number, format: ChartFormat, lang: Lang): string {
  const loc = lang === "es" ? "es-US" : "en-US";
  if (format === "usdCompact") {
    return new Intl.NumberFormat(loc, { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 }).format(n);
  }
  return new Intl.NumberFormat(loc, { maximumFractionDigits: 1 }).format(n);
}

export const PALETTE = [
  "#1d6c7b", "#7fb04f", "#b4532a", "#6a4c93", "#d4a017",
  "#3a8d9c", "#c2577a", "#5f8e3a", "#2f4858", "#e07b39",
];
export const OTHERS_COLOR = "#8a9498";

export default function LineChart({
  labels,
  tickLabels,
  series,
  format,
  lang,
  ariaLabel,
  highlight,
  visible,
  onToggle,
  toggleHint,
}: {
  labels: string[];               // one per x position, used in tooltips
  tickLabels?: (string | null)[]; // what to print under the axis (null = nothing)
  series: ChartSeries[];
  format: ChartFormat;
  lang: Lang;
  ariaLabel: string;
  highlight?: number;             // x index to mark with a vertical line
  visible?: boolean[];            // controlled: which series are shown
  onToggle?: (index: number) => void;
  toggleHint?: string;            // tooltip on legend entries
}) {
  const [own, setOwn] = useState<boolean[]>(() => series.map(() => true));
  const shown = visible ?? series.map((_, i) => own[i] ?? true);
  const toggle = (i: number) => {
    if (onToggle) onToggle(i);
    else setOwn((prev) => series.map((_, j) => (j === i ? !(prev[j] ?? true) : prev[j] ?? true)));
  };
  const fmt = (n: number) => formatValue(n, format, lang);

  const n = labels.length;
  const live = series.filter((_, i) => shown[i]);
  const all = live.flatMap((se) => se.values.filter((v): v is number => v !== null));
  if (n === 0) return null;
  const yMax = niceMax(all.length ? Math.max(...all) : 1);
  const yMin = Math.min(0, ...all);
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (n === 1 ? innerW / 2 : (i / (n - 1)) * innerW);
  const y = (v: number) => PAD.top + innerH - ((v - yMin) / (yMax - yMin || 1)) * innerH;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => yMin + f * (yMax - yMin));
  const every = Math.max(1, Math.ceil(n / 8));
  const ticksX = tickLabels ?? labels.map((l, i) => (i % every === 0 || i === n - 1 ? l : null));

  const path = (vals: (number | null)[]) => {
    let d = "";
    let pen = false;
    vals.forEach((v, i) => {
      if (v === null) { pen = false; return; }
      d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)} `;
      pen = true;
    });
    return d.trim();
  };

  return (
    <div className={s.chart}>
      {series.length > 1 || onToggle ? (
        <div className={s.legend}>
          {series.map((se, i) => (
            <button
              key={se.name + i}
              type="button"
              className={`${s.legendBtn} ${shown[i] ? "" : s.legendOff}`}
              aria-pressed={shown[i]}
              title={toggleHint}
              onClick={() => toggle(i)}
            >
              <i style={{ background: se.color, opacity: se.dashed ? 0.6 : 1 }} />
              {se.name}
            </button>
          ))}
        </div>
      ) : null}
      <svg viewBox={`0 0 ${W} ${H}`} className={s.chartSvg} role="img" aria-label={ariaLabel}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={PAD.left} x2={W - PAD.right} y1={y(v)} y2={y(v)} stroke="var(--stone)" strokeWidth={1} />
            <text x={PAD.left - 8} y={y(v) + 4} textAnchor="end" className={s.axis}>{fmt(v)}</text>
          </g>
        ))}
        {ticksX.map((l, i) =>
          l ? (
            <text key={i} x={x(i)} y={H - 8} textAnchor={i === 0 ? "start" : i === n - 1 ? "end" : "middle"} className={s.axis}>{l}</text>
          ) : null,
        )}
        {highlight !== undefined && highlight >= 0 && highlight < n ? (
          <line x1={x(highlight)} x2={x(highlight)} y1={PAD.top} y2={PAD.top + innerH} stroke="var(--ink-3)" strokeWidth={1} strokeDasharray="3 3" />
        ) : null}
        {series.map((se, si) =>
          shown[si] ? (
            <path key={se.name + si} d={path(se.values)} fill="none" stroke={se.color} strokeWidth={2.25}
              strokeDasharray={se.dashed ? "6 4" : undefined} strokeLinejoin="round" strokeLinecap="round" />
          ) : null,
        )}
        {series.map((se, si) =>
          !shown[si] || se.dots === false
            ? null
            : se.values.map((v, i) =>
                v === null ? null : (
                  <circle key={`${si}-${i}`} cx={x(i)} cy={y(v)} r={n > 40 ? 1.8 : 3.5} fill="var(--paper)" stroke={se.color} strokeWidth={2}>
                    <title>{`${labels[i]}\n${se.name}: ${fmt(v)}`}</title>
                  </circle>
                ),
              ),
        )}
      </svg>
    </div>
  );
}
