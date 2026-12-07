"use client";

/**
 * Blister costing board for Contract-Packaging (Blisters) workflows.
 *
 * Forked from BottleCostingBoard (v80). The math lives in
 * lib/blisterCosting.ts, which re-exports lib/bottleCosting.ts wholesale and
 * swaps in the blister labour model: line speed = strokes/min x blisters per
 * stroke x (1 - penalty%), pricing per FINISHED UNIT (several blisters per
 * carton), and hand stations (packout / cartoning / bundling) derived from
 * per-person speeds the way bottle kitting is.
 *
 * Visually this is the gummy Costing tab: the same `shell` / `band` cards, the
 * same ParamBlock + ReadOnly readouts, the same auto-fit metric grid, and the
 * same running order — Considerations on top, Costs at the bottom.
 *
 * All arithmetic lives in lib/bottleCosting.ts. This file renders and collects
 * input; it never works out a number itself. That is the deliberate difference
 * from FormulaEditor.tsx, where the math is trapped in render state and has to
 * be mirrored by hand into formulaCosting.ts.
 *
 * PERSISTENCE: we store the INPUTS (bpm, crew, rates, BOM choices) on the
 * workflow — never the computed dollars. Reopening a quote next quarter then
 * recalculates honestly against today's costs instead of quietly showing a
 * stale number that looks authoritative.
 */

import OverheadFeedWarning from "@/app/components/OverheadFeedWarning";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  computeBlisterCosting,
  blisterLaborBreakdown,
  effectiveBlistersPerMinute,
  DEFAULT_SPEED_PENALTY_PCT,
  DEFAULT_LEADER_RATE,
  DEFAULT_OPERATOR_RATE,
  DEFAULT_SETUP_HOURS,
  DEFAULT_CLEANING_HOURS,
  DEFAULT_WORKING_DAYS_PER_MONTH,
  overheadRowMonthly,
  overheadRowCharged,
  overheadGroupCharged,
  labTestsTotal,
  type OverheadItem,
  type LabTestItem,
  type OverheadGroupMode,
  DEFAULT_TAX_PCT,
  DEFAULT_WC_PCT,
  DEFAULT_MARGIN_PCT,
  DEFAULT_HOS_COMMISSION_PCT,
  DEFAULT_REP_COMMISSION_PCT,
  DEFAULT_COST_SOURCE,
  DEFAULT_WASTE_PCT,
  COST_SOURCES,
  costFromSource,
  wasteFactor,
  type SuppliedBy,
  type CostSource,
  type BomLine,
  type CostStatus,
  type PackagingSlot,
  type BlisterCostingInputs,
  type MarginMode,
  BREAKEVEN_OP_PROFIT_PER_RUN_DAY,
  BREAKEVEN_ASOF,
} from "@/lib/blisterCosting";
import {
  LeaseBreakdownTable,
  IndirectBreakdownTable,
  OtherBreakdownTable,
  type LeaseBreakdownRow,
  type IndirectBreakdownRow,
  type OtherBreakdownRow,
} from "@/app/components/overheadBreakdown";
import {
  OVERHEAD_RENT_DEFAULTS_BOTTLE,
  OVERHEAD_INDIRECT_DEFAULTS,
  OVERHEAD_OTHER_DEFAULTS,
  INDIRECT_HOURS_PER_MONTH,
} from "@/lib/overheadCosting";
import {
  buildQuoteHtml,
  bulkCostPerPiece,
  type QuoteLineItem,
} from "@/app/pricing/PricingCalculator";
import type {
  BulkTabOption,
  IssuedQuoteTab,
  PricingSnapshot,
  QuoteScenarioOption,
} from "@/lib/workflows";
import { suggestParts } from "@/lib/suggestParts";
import {
  fetchFishbowlCosts,
  refreshBomCosts,
  type CostRefreshChange,
} from "@/lib/refreshCosts";

/**
 * Print rules. Written as a normal single-quoted string, NOT a template
 * literal: a stray backtick inside a template literal is what broke the
 * builds behind tasks #348 and #349, and CSS is full of quotes.
 */
const PRINT_CSS = [
  /* Letterhead is print-only. */
  ".bc-print-only { display: none; }",
  "@media print {",
  "  .bc-print-only { display: block !important; }",
  "  body { background: #fff !important; }",
  "  * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }",
  /* App chrome, the back pill, the lede paragraph, the action bar and every
     interactive control disappear — the sheet is the numbers, not the tool.
     Hiding ALL buttons at once (chevrons, toggles, presets, Remove, Save)
     is the whole interactivity story here, since every control is a button. */
  "  header, nav, .bc-actions, .bc-noprint, .lede, button { display: none !important; }",
  /* Exception to the button purge: the component picker's picked state IS
     the printed part name. It prints as bare text. */
  "  button.bc-part { display: block !important; border: none !important; background: none !important; padding: 0 !important; font-size: 8pt !important; cursor: default; }",
  /* The page shell around the board stays cream on screen; paper is white. */
  "  html, body, main, .page, .page__inner { background: #fff !important; }",
  /* The materials grid and the labor/overhead tables are sized for a
     1240px screen; letter paper is ~720px. Fractional grid tracks and
     auto table layout let everything shrink to fit instead of running
     off the right edge. */
  /* Materials, minimal edition: the six-column screen grid cannot survive
     a 720px page (v1 printed crushed columns and blank part names), so each
     component prints as ONE flowing line — slot, part, supplied-by, cost
     source, waste, then the $/bottle pushed to the right edge. The header
     row has nothing to head and disappears. */
  "  .bc-mat-head { display: none !important; }",
  "  .bc-mat-row { display: flex !important; flex-wrap: wrap !important; align-items: baseline !important; gap: 2px 10px !important; font-size: 8pt !important; padding: 3px 0 !important; border-bottom: 0.5pt solid #d6d1c2; break-inside: avoid; page-break-inside: avoid; }",
  "  .bc-mat-row > div { width: auto !important; min-width: 0 !important; }",
  "  .bc-mat-row > div:last-child { margin-left: auto !important; text-align: right !important; }",
  "  .bc-mat-row select { font-size: 7.5pt !important; }",
  "  .bc-card table { table-layout: auto !important; }",
  "  .bc-card th, .bc-card td { width: auto !important; min-width: 0 !important; }",
  /* v1 printed the overhead tables' scrollbars and clipped their last two
     columns: every scroll wrapper opens up on paper, and the 8-9 column
     breakdown tables drop to 7pt so they fit the sheet. */
  "  .bc-print-root [style*=overflow] { overflow: visible !important; }",
  /* fixed layout is the only hard guarantee a 9-column table CANNOT
     exceed the page: columns share the width and the wordy "absorbed
     over" / "serves" cells wrap instead of pushing the money columns
     off the sheet. First column gets a little extra room for names. */
  "  .bc-sub table { width: 100% !important; table-layout: fixed !important; }",
  "  .bc-sub table th, .bc-sub table td { overflow-wrap: break-word !important; white-space: normal !important; }",
  "  .bc-sub table th:first-child, .bc-sub table td:first-child { width: 13% !important; }",
  "  .bc-sub table th { font-size: 5.5pt !important; padding: 1px 3px !important; letter-spacing: 0 !important; }",
  "  .bc-sub table td, .bc-sub table td input, .bc-sub table td select { font-size: 6.5pt !important; }",
  "  .bc-sub table td { padding: 1px 3px !important; }",
  /* Everything renders pure black on white, like the formula sheet (its
     print v28). Banners keep their border so they still read as callouts. */
  "  .bc-print-root, .bc-print-root * {",
  "    color: #000 !important;",
  "    -webkit-text-fill-color: #000 !important;",
  "    background: #fff !important;",
  "    text-shadow: none !important;",
  "    box-shadow: none !important;",
  "  }",
  "  .bc-print-root { font-size: 10pt; gap: 8px !important; }",
  /* Heading tiers, normalized like the formula sheet: card titles 13pt/800,
     sub-card titles 11pt/700; field labels keep their ~8.5pt uppercase. */
  "  .bc-card > div:first-child { font-size: 13pt !important; font-weight: 800 !important; padding: 6px 10px !important; }",
  "  .bc-sub > div:first-child { font-size: 11pt !important; font-weight: 700 !important; }",
  /* v2: the forced page-per-card breaks left half-empty pages; cards now
     flow continuously (user request: minimal). .bc-page kept as an inert
     hook should a per-card mode ever return. */
  /* Row rules match the formula sheet exactly. */
  "  .bc-card tbody tr { border-bottom: 0.5pt solid #d6d1c2 !important; }",
  /* Delete-affordance cells (a lone x button) vanish with their column. */
  "  .bc-card td:has(> button:only-child) { display: none !important; }",
  /* The on-screen page heading gives way to the letterhead, and the small
     identity line above the action bar duplicates the footer margin box. */
  "  .eyebrow, .page-header__title, .bc-screen-ident { display: none !important; }",
  /* Packing, minimal-gap edition: cards FLOW and split freely so no page
     prints half empty; the keep-together unit is one level down — each
     sub-table, metric grid and total footer jumps whole. Titles still
     cannot strand at a page bottom. */
  "  .bc-card { break-inside: auto; border-color: #000 !important; }",
  "  .bc-sub { break-inside: avoid; page-break-inside: avoid; border-color: #999 !important; }",
  "  .bc-card > div { break-inside: avoid; page-break-inside: avoid; }",
  "  .bc-materials > div { break-inside: auto !important; }",
  "  .bc-card > div:first-child { break-after: avoid; page-break-after: avoid; border-bottom: 1pt solid #000 !important; }",
  /* A card's TOTAL footer stranded at the top of a page reads like an
     orphaned number. break-before: avoid pins it to whatever precedes it —
     if the last sub-table jumps, the total jumps with it. */
  "  .bc-total { break-before: avoid-page; page-break-before: avoid; break-inside: avoid; }",
  /* Tables tighten like the gummy costing sheet: small caps headers, thin
     rules, numeric cells hugging their numbers. */
  "  .bc-card table { width: 100% !important; border-collapse: collapse !important; }",
  "  .bc-card thead th { font-size: 6.5pt !important; word-break: normal !important; hyphens: none !important; }",
  "  .bc-card td, .bc-card th { padding: 2px 4px !important; }",
  "  .bc-card td, .bc-card td input, .bc-card td select { font-size: 8pt !important; }",
  "  .bc-card thead tr { border-bottom: 1pt solid #000 !important; }",
  "  .bc-card tbody tr { border-bottom: 0.5pt solid #ccc !important; }",
  "  .bc-card tr { break-inside: avoid; page-break-inside: avoid; }",
  /* Inputs and selects print as their values: no boxes, no arrows. */
  "  .bc-print-root input, .bc-print-root select {",
  "    border: none !important;",
  "    background: none !important;",
  "    appearance: none !important;",
  "    -webkit-appearance: none !important;",
  "    field-sizing: content;",
  "    max-width: 100% !important;",
  "  }",
  "  .bc-card td input { text-align: right !important; width: auto !important; }",
  /* Tooltip affordances (dotted underlines) are screen chrome. */
  "  .bc-print-root span[title] { border-bottom: none !important; cursor: default; }",
  /* Open picker popups never print. */
  "  .bc-pop { display: none !important; }",
  "}",
  // The component dropdown renders inside the Material Costs card, whose
  // overflow:hidden (there to clip the rounded corners) was cutting the
  // result list off at the card edge. While a list is open, let the clipping
  // ancestor overflow; the rounded corners come back when it closes. Same
  // fix as task #190 on the gummy editor.
  ".bc-materials:has(.bc-pop) { overflow: visible !important; }",
].join("\n");

// ============================================================
// Shared look — lifted verbatim from the gummy Costing tab
// ============================================================
const shell: React.CSSProperties = {
  border: "1px solid var(--teal-700, #1d6c7b)",
  borderRadius: 8,
  background: "var(--paper, #fffdf8)",
  overflow: "hidden",
};
const band: React.CSSProperties = {
  padding: "12px 16px",
  fontSize: 14.5,
  fontWeight: 700,
  letterSpacing: "0.06em",
  textTransform: "uppercase",
  color: "var(--teal-900, #0f4a56)",
  background: "var(--cream, #f6efe3)",
  borderBottom: "2px solid var(--teal-700, #1d6c7b)",
  whiteSpace: "nowrap",
};
const metricGrid: React.CSSProperties = {
  padding: 14,
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
  gap: 14,
  alignItems: "end",
};

function ParamBlock({
  label,
  children,
  nowrap,
  hint,
}: {
  label: string;
  children: React.ReactNode;
  /**
   * Keep the label on one line.
   *
   * Only for labels that FIT. A grid track is as narrow as 200px, and a
   * label too long for one line does not clip or scroll — it runs over the
   * label in the next column and both become unreadable. Anything past
   * roughly twenty-five characters wraps instead; the grid bottom-aligns,
   * so a two-line label grows upward and the inputs stay on one baseline.
   */
  nowrap?: boolean;
  /** Hover explainer — shown as a native tooltip on the label, marked by a
   *  small ⓘ so the affordance is discoverable. Used to disambiguate the
   *  margin metrics ("which margin am I looking at?"). */
  hint?: string;
}) {
  return (
    <div>
      <div
        title={hint}
        style={{
          fontSize: 11.5,
          fontWeight: 700,
          letterSpacing: "0.05em",
          textTransform: "uppercase",
          color: "var(--teal-700, #1d6c7b)",
          marginBottom: 6,
          whiteSpace: nowrap ? "nowrap" : undefined,
          cursor: hint ? "help" : undefined,
        }}
      >
        {label}
        {hint ? (
          <span
            aria-hidden="true"
            style={{ marginLeft: 4, opacity: 0.55, fontWeight: 600 }}
          >
            ⓘ
          </span>
        ) : null}
      </div>
      {children}
    </div>
  );
}

/**
 * The bottom line of a cost card.
 *
 * One component for all three cards rather than three hand-built footers, so
 * they cannot drift into three different shapes — and so the em dash for
 * "not resolved yet" is guaranteed to mean the same thing in each.
 *
 * It never computes a cost. `perUnit` always arrives from the model, because a
 * footer that re-derived its own subtotal could disagree with the Costs card
 * above it, and two different answers to the same question is the exact
 * failure this calculator exists to avoid. The only arithmetic here is
 * per-bottle × quantity, which is presentation, not costing.
 */
/**
 * Editable price with a draft-while-focused buffer. The margin stays the
 * stored truth; typing a price back-solves the margin, so a re-render mid-
 * keystroke cannot fight the user with a reformatted value. Blur or Enter
 * commits; Escape abandons.
 */
function PriceField({
  value,
  dec,
  disabled,
  onCommit,
}: {
  value: number | null;
  dec: number;
  disabled?: boolean;
  onCommit: (price: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      inputMode="decimal"
      disabled={disabled}
      style={{ ...numInput, opacity: disabled ? 0.5 : 1 }}
      value={draft !== null ? draft : value !== null ? value.toFixed(dec) : ""}
      onFocus={(e) => {
        setDraft(value !== null ? String(value) : "");
        e.target.select();
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        if (draft !== null) {
          const n = Number(draft);
          if (Number.isFinite(n) && n > 0) onCommit(n);
        }
        setDraft(null);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") {
          setDraft(null);
          (e.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}

/**
 * Shared decimal chevron picker (< fewer / > more, range 0–4), ported from
 * the formula tool's Costing tab so the two boards share one convention.
 * One board-wide value drives every per-bottle figure — adjusting it on any
 * card adjusts them all, deliberately: two cards showing the same kind of
 * number at different precisions is how people misread a screen.
 */
function DecimalPicker({
  value,
  onChange,
}: {
  value: number;
  onChange: (next: number) => void;
}) {
  const btnStyle = (off: boolean): React.CSSProperties => ({
    width: 16,
    height: 18,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: 11,
    fontWeight: 700,
    color: off ? "var(--ink-4, #c7cccf)" : "var(--ink-3, #8a9498)",
    background: "transparent",
    border: "1px solid var(--line, #e3dcc9)",
    borderRadius: 3,
    padding: 0,
    cursor: off ? "default" : "pointer",
  });
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
      <button
        type="button"
        onClick={() => onChange(Math.max(0, value - 1))}
        disabled={value <= 0}
        title="Fewer decimal places"
        aria-label="Fewer decimal places"
        style={btnStyle(value <= 0)}
      >
        &lt;
      </button>
      <button
        type="button"
        onClick={() => onChange(Math.min(4, value + 1))}
        disabled={value >= 4}
        title="More decimal places"
        aria-label="More decimal places"
        style={btnStyle(value >= 4)}
      >
        &gt;
      </button>
    </span>
  );
}

function CardTotal({
  label,
  perUnit,
  quantity,
  dec = 4,
  picker,
  // What the quantity counts. "units" was unambiguous until QTY started
  // counting bundles; now a card reading "$4,954.25 for 36,000 units" sits
  // under a header reading QTY (BUNDLES) 3,000, and the two words do not
  // mean the same thing. Callers that know the noun should pass it.
  unitNoun = "units",
}: {
  label: string;
  perUnit: number | null;
  quantity: number | null;
  dec?: number;
  picker?: React.ReactNode;
  unitNoun?: string;
}) {
  const total =
    perUnit !== null && quantity !== null && quantity > 0
      ? perUnit * quantity
      : null;
  return (
    <div
      className="bc-total"
      style={{
        display: "flex",
        alignItems: "baseline",
        justifyContent: "space-between",
        gap: 12,
        margin: "0 14px",
        padding: "10px 0 12px",
        borderTop: "1px solid var(--line, #e3dcc9)",
      }}
    >
      <span
        style={{
          fontSize: 11.5,
          fontWeight: 700,
          textTransform: "uppercase",
          letterSpacing: "0.04em",
          color: "var(--ink-3, #7b7364)",
        }}
      >
        {label}
      </span>
      <span style={{ textAlign: "right" }}>
        {/* "Total" sits against the figure rather than being folded into the
            left-hand label, so the eye lands on the word and the number as one
            unit. The card already says WHAT is being measured on the left;
            this says that the number beside it is the sum, not another row. */}
        <span
          style={{
            display: "flex",
            alignItems: "baseline",
            justifyContent: "flex-end",
            gap: 8,
          }}
        >
          <span
            style={{
              fontSize: 11.5,
              fontWeight: 700,
              textTransform: "uppercase",
              letterSpacing: "0.04em",
              color: "var(--ink-3, #7b7364)",
            }}
          >
            Total
          </span>
          <ReadOnly>{perUnit !== null ? money(perUnit, dec) : "—"}</ReadOnly>
          {picker}
        </span>
        {total !== null && (
          <div
            style={{
              fontSize: 11,
              color: "var(--ink-3, #7b7364)",
              marginTop: 2,
            }}
          >
            {money(total, 2)} for {quantity!.toLocaleString("en-US")}{" "}
            {unitNoun}
          </div>
        )}
      </span>
    </div>
  );
}

// ============================================================
// Direct Labor Costs table chrome
//
// Ported from the gummy Costing tab so the two cards are visually identical.
// `tableLayout: fixed` with explicit 170px data columns is what makes the five
// stacked sub-tables line up their columns even though their row labels are
// different lengths.
// ============================================================
const labSub: React.CSSProperties = {
  border: "1px solid var(--line, #e3dcc9)",
  borderRadius: 8,
  margin: "12px 14px",
  background: "var(--paper, #fffdf8)",
  overflow: "hidden",
};
const labSubTitle: React.CSSProperties = {
  padding: "10px 14px 4px",
  fontSize: 13,
  fontWeight: 700,
  color: "var(--teal-900, #0f4a56)",
};
const labTable: React.CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  tableLayout: "fixed",
};
const labHeadRow: React.CSSProperties = {
  borderBottom: "1.5px solid var(--teal-700, #1d6c7b)",
};
const labBodyRow: React.CSSProperties = {
  borderBottom: "1px solid var(--line-2, #efe9da)",
};
const labTotalRow: React.CSSProperties = {
  background: "var(--cream-soft, #fbf6ec)",
};
const labTh: React.CSSProperties = {
  padding: "8px 12px",
  fontSize: 11,
  fontWeight: 700,
  letterSpacing: "0.09em",
  textTransform: "uppercase",
  color: "var(--ink-3, #8a9498)",
  textAlign: "right",
};
const labTd: React.CSSProperties = {
  padding: "8px 12px",
  fontSize: 13,
  textAlign: "right",
  fontVariantNumeric: "tabular-nums",
  fontWeight: 600,
  color: "var(--ink-1, #1f2a2d)",
};

/**
 * Read-only figure cell.
 *
 * type="text" rather than a number input so thousands can carry commas —
 * number inputs reject them. The 14px right padding mirrors the spinner
 * gutter Chrome reserves on the editable cells, so digits in a computed row
 * still column-align with digits in a typed one.
 */
const labSum = (v: number | null, dec = 2) => (
  <input
    type="text"
    readOnly
    tabIndex={-1}
    value={
      v === null
        ? ""
        : v.toLocaleString("en-US", {
            minimumFractionDigits: dec,
            maximumFractionDigits: dec,
          })
    }
    style={{
      width: "100%",
      maxWidth: 120,
      border: "none",
      background: "transparent",
      textAlign: "right",
      fontVariantNumeric: "tabular-nums",
      fontWeight: 700,
      fontSize: 13,
      color: "var(--teal-900, #0f4a56)",
      pointerEvents: "none",
      paddingRight: 14,
    }}
  />
);

const labMoney = (v: number, dec = 2) => (
  <input
    type="text"
    readOnly
    tabIndex={-1}
    value={v.toLocaleString("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: dec,
      maximumFractionDigits: dec,
    })}
    style={{
      width: "100%",
      maxWidth: 120,
      border: "none",
      background: "transparent",
      textAlign: "right",
      fontVariantNumeric: "tabular-nums",
      fontWeight: 700,
      fontSize: 13,
      color: "var(--teal-900, #0f4a56)",
      pointerEvents: "none",
      paddingRight: 14,
    }}
  />
);

/** Editable cell for the labour tables, with the #206 focus-select fix. */
function LabNum({
  value,
  onChange,
  step,
  prefix,
}: {
  value: number;
  onChange: (v: number | null) => void;
  step?: string;
  prefix?: string;
}) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 2,
        justifyContent: "flex-end",
        width: "100%",
      }}
    >
      {prefix && (
        <span style={{ fontSize: 12, color: "var(--ink-3, #7b7364)" }}>
          {prefix}
        </span>
      )}
      <input
        type="number"
        step={step ?? "any"}
        min={0}
        value={Number.isFinite(value) ? value : ""}
        onFocus={(e) => {
          const el = e.currentTarget;
          setTimeout(() => {
            try {
              el.select();
            } catch {}
          }, 0);
        }}
        onChange={(e) => {
          const raw = e.target.value;
          if (raw === "") return onChange(null);
          const n = Number(raw);
          onChange(Number.isFinite(n) ? n : null);
        }}
        style={{
          width: "100%",
          maxWidth: 110,
          padding: "4px 6px",
          border: "1px solid var(--line, #e3dcc9)",
          borderRadius: 6,
          fontSize: 13,
          fontWeight: 600,
          textAlign: "right",
          fontVariantNumeric: "tabular-nums",
          background: "#fff",
          color: "var(--ink-1, #1f2a2d)",
        }}
      />
    </span>
  );
}

/**
 * One overhead sub-card: Lease Expenses, Indirect Labor or Other Expenses.
 *
 * One component for all three rather than three tables, because the only real
 * difference is which columns a row needs — a lease has CAM, a payroll row has
 * a rate and a burden, an expense has neither. The Monthly / Share / Allocated
 * / per-bottle tail is identical, and that tail is the part carrying money.
 */
function OverheadGroup({
  title,
  mode,
  list,
  onChange,
  jobDays,
  workingDays,
  quantity,
  perRunDayRate,
  dec = 4,
}: {
  title: string;
  mode: OverheadGroupMode;
  list: OverheadItem[];
  onChange: (next: OverheadItem[]) => void;
  jobDays: number | null;
  workingDays: number | null;
  quantity: number | null;
  /** Lease only: $/run-day the model is charging. See rateDriven below. */
  perRunDayRate?: number | null;
  dec?: number;
}) {
  const patch = (i: number, p: Partial<OverheadItem>) =>
    onChange(list.map((r, n) => (n === i ? { ...r, ...p } : r)));
  const remove = (i: number) => onChange(list.filter((_, n) => n !== i));
  const add = () =>
    onChange([
      ...list,
      mode === "labor"
        ? {
            label: "",
            monthly: 0,
            payType: "hourly",
            rate: 0,
            qty: 1,
            taxPct: DEFAULT_TAX_PCT,
            wcPct: DEFAULT_WC_PCT,
            hours: INDIRECT_HOURS_PER_MONTH,
            sharePct: 0,
          }
        : { label: "", monthly: 0, sharePct: 0 },
    ]);

  const wd = workingDays ?? DEFAULT_WORKING_DAYS_PER_MONTH;
  /** This row's contribution to the cost of one bottle. */
  const perUnitOf = (charged: number) =>
    jobDays === null || wd <= 0 || !quantity || quantity <= 0
      ? null
      : ((charged / wd) * jobDays) / quantity;

  const groupCharged = overheadGroupCharged(list, mode);

  // v74.2: when the lease is charged per RUN-DAY, the share% x monthly / 21
  // arithmetic no longer drives anything — the model uses rate x job days. The
  // rows below stay on screen because the leases themselves are worth seeing,
  // but their Allocated and $/bottle cells would be reporting a calculation
  // that is not happening. Showing a number the total does not agree with is
  // how people stop trusting the screen, so those cells go blank and the group
  // footer reports the figure the model actually used.
  const rateDriven = mode === "lease" && !!perRunDayRate && perRunDayRate > 0;
  const rateJobCost =
    rateDriven && jobDays !== null ? (perRunDayRate as number) * jobDays : null;
  const rateJobPerUnit =
    rateJobCost !== null && quantity && quantity > 0
      ? rateJobCost / quantity
      : null;

  return (
    <div className="bc-sub" style={labSub}>
      <div style={labSubTitle}>{title}</div>
      <div style={{ overflowX: "auto" }}>
        <table style={{ ...labTable, minWidth: mode === "labor" ? 1150 : 760 }}>
          <thead>
            <tr style={labHeadRow}>
              <th style={{ ...labTh, textAlign: "left", minWidth: 190 }}>
                Item
              </th>
              {mode === "lease" && (
                <>
                  <th style={{ ...labTh, width: 120 }}>Base rent</th>
                  <th style={{ ...labTh, width: 120 }}>CAM</th>
                </>
              )}
              {mode === "labor" && (
                <>
                  <th style={{ ...labTh, width: 110 }}>Pay type</th>
                  <th style={{ ...labTh, width: 110 }}>Rate</th>
                  <th style={{ ...labTh, width: 80 }}>QTY</th>
                  <th style={{ ...labTh, width: 90 }}>Tax %</th>
                  <th style={{ ...labTh, width: 90 }}>WC %</th>
                  <th style={{ ...labTh, width: 100 }}>Hours / mo</th>
                </>
              )}
              {mode === undefined && (
                <>
                  <th style={{ ...labTh, width: 110 }}>QB acct</th>
                  <th style={{ ...labTh, width: 130 }}>Monthly</th>
                </>
              )}
              {mode !== undefined && (
                <th style={{ ...labTh, width: 130 }}>Monthly</th>
              )}
              <th style={{ ...labTh, width: 100 }}>Share %</th>
              <th style={{ ...labTh, width: 130 }}>Allocated</th>
              <th style={{ ...labTh, width: 120 }}>$ / unit</th>
              <th style={{ ...labTh, width: 44 }} />
            </tr>
          </thead>
          <tbody>
            {list.map((r, i) => {
              const charged = overheadRowCharged(r, mode);
              const per = perUnitOf(charged);
              return (
                <tr key={i} style={labBodyRow}>
                  <td style={{ ...labTd, textAlign: "left" }}>
                    <input
                      value={r.label}
                      onChange={(e) => patch(i, { label: e.target.value })}
                      placeholder="Name this line"
                      style={{
                        width: "100%",
                        padding: "4px 6px",
                        border: "1px solid var(--line, #e3dcc9)",
                        borderRadius: 6,
                        fontSize: 13,
                        background: "#fff",
                      }}
                    />
                  </td>

                  {mode === "lease" && (
                    <>
                      <td style={labTd}>
                        <LabNum
                          value={r.monthly}
                          onChange={(n) => patch(i, { monthly: n ?? 0 })}
                          step="0.01"
                          prefix="$"
                        />
                      </td>
                      <td style={labTd}>
                        <LabNum
                          value={r.cam ?? 0}
                          onChange={(n) => patch(i, { cam: n })}
                          step="0.01"
                          prefix="$"
                        />
                      </td>
                    </>
                  )}

                  {mode === "labor" && (
                    <>
                      <td style={labTd}>
                        <select
                          value={r.payType ?? "hourly"}
                          onChange={(e) =>
                            patch(i, {
                              payType: e.target.value as "hourly" | "salary",
                            })
                          }
                          style={{
                            width: "100%",
                            padding: "4px 6px",
                            border: "1px solid var(--line, #e3dcc9)",
                            borderRadius: 6,
                            fontSize: 12,
                            background: "#fff",
                          }}
                        >
                          <option value="hourly">Hourly</option>
                          <option value="salary">Salary</option>
                        </select>
                      </td>
                      <td style={labTd}>
                        <LabNum
                          value={r.rate ?? 0}
                          onChange={(n) => patch(i, { rate: n })}
                          step="0.01"
                          prefix="$"
                        />
                      </td>
                      <td style={labTd}>
                        <LabNum
                          value={r.qty ?? 1}
                          onChange={(n) => patch(i, { qty: n })}
                          step="1"
                        />
                      </td>
                      <td style={labTd}>
                        <LabNum
                          value={r.taxPct ?? DEFAULT_TAX_PCT}
                          onChange={(n) => patch(i, { taxPct: n })}
                          step="0.1"
                        />
                      </td>
                      <td style={labTd}>
                        <LabNum
                          value={r.wcPct ?? DEFAULT_WC_PCT}
                          onChange={(n) => patch(i, { wcPct: n })}
                          step="0.1"
                        />
                      </td>
                      <td style={labTd}>
                        {/* Only meaningful for hourly rows — a salary is
                            already a monthly figure. */}
                        {r.payType === "salary" ? (
                          labSum(null)
                        ) : (
                          <LabNum
                            value={r.hours ?? INDIRECT_HOURS_PER_MONTH}
                            onChange={(n) => patch(i, { hours: n })}
                            step="0.01"
                          />
                        )}
                      </td>
                    </>
                  )}

                  {mode === undefined && (
                    <>
                      <td style={labTd}>
                        <input
                          value={r.qbAccount ?? ""}
                          onChange={(e) =>
                            patch(i, { qbAccount: e.target.value })
                          }
                          placeholder="—"
                          style={{
                            width: "100%",
                            padding: "4px 6px",
                            border: "1px solid var(--line, #e3dcc9)",
                            borderRadius: 6,
                            fontSize: 12,
                            textAlign: "right",
                            background: "#fff",
                          }}
                        />
                      </td>
                      <td style={labTd}>
                        <LabNum
                          value={r.monthly}
                          onChange={(n) => patch(i, { monthly: n ?? 0 })}
                          step="0.01"
                          prefix="$"
                        />
                      </td>
                    </>
                  )}

                  {/* Effective monthly — base + CAM for a lease, the burdened
                      conversion for payroll. Computed, never typed. */}
                  {mode !== undefined && (
                    <td style={labTd}>{labMoney(overheadRowMonthly(r, mode), 2)}</td>
                  )}

                  <td style={labTd}>
                    <LabNum
                      value={r.sharePct ?? 0}
                      onChange={(n) => patch(i, { sharePct: n ?? 0 })}
                      step="1"
                    />
                  </td>
                  <td style={labTd}>
                    {rateDriven ? labSum(null) : labMoney(charged, 2)}
                  </td>
                  <td style={labTd}>
                    {rateDriven || per === null ? labSum(null) : labMoney(per, dec)}
                  </td>
                  <td style={labTd}>
                    <button
                      type="button"
                      onClick={() => remove(i)}
                      title="Remove this line"
                      style={{
                        border: "none",
                        background: "none",
                        color: "#8b2f2f",
                        cursor: "pointer",
                        fontSize: 15,
                        lineHeight: 1,
                        padding: 2,
                      }}
                    >
                      ×
                    </button>
                  </td>
                </tr>
              );
            })}

            <tr style={labTotalRow}>
              <td style={{ ...labTh, textAlign: "left" }}>Group total</td>
              {mode === "lease" && (
                <>
                  <td style={labTd} />
                  <td style={labTd} />
                </>
              )}
              {mode === "labor" && (
                <>
                  <td style={labTd} />
                  <td style={labTd} />
                  <td style={labTd} />
                  <td style={labTd} />
                  <td style={labTd} />
                  <td style={labTd} />
                </>
              )}
              {mode === undefined && (
                <>
                  <td style={labTd} />
                  <td style={labTd} />
                </>
              )}
              {mode !== undefined && <td style={labTd} />}
              <td style={labTd} />
              <td style={labTd}>
                {rateDriven
                  ? rateJobCost === null
                    ? labSum(null)
                    : labMoney(rateJobCost, 2)
                  : labMoney(groupCharged, 2)}
              </td>
              <td style={labTd}>
                {rateDriven
                  ? rateJobPerUnit === null
                    ? labSum(null)
                    : labMoney(rateJobPerUnit, dec)
                  : perUnitOf(groupCharged) === null
                    ? labSum(null)
                    : labMoney(perUnitOf(groupCharged) as number, dec)}
              </td>
              <td style={labTd} />
            </tr>
          </tbody>
        </table>
      </div>
      <div style={{ padding: "0 14px 12px" }}>
        <button
          type="button"
          onClick={add}
          style={{
            padding: "5px 12px",
            border: "1px solid var(--teal-700, #1d6c7b)",
            borderRadius: 6,
            background: "#fff",
            color: "var(--teal-900, #0f4a56)",
            fontSize: 12.5,
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          + Add line
        </button>
      </div>
    </div>
  );
}

/**
 * The tests the lab routinely quotes, with their standard prices
 * (2026-08-30). Both the Bulk and Finished Product lists offer the same
 * three; a preset seeds the row, it does not lock it — cost and count stay
 * editable per job.
 */
const LAB_TEST_PRESETS = [
  { label: "Microbiology", cost: 80 },
  { label: "Yeast & Mold", cost: 80 },
  { label: "Actives", cost: 120 },
] as const;

/**
 * One lab-testing sub-card: Bulk or Finished Product.
 *
 * Starts empty on purpose. Testing varies by customer and by job, and a seeded
 * list would put dollars on a quote that nobody chose to spend.
 */
function LabTestGroup({
  title,
  list,
  onChange,
  quantity,
  dec = 4,
}: {
  title: string;
  list: LabTestItem[];
  onChange: (next: LabTestItem[]) => void;
  quantity: number | null;
  dec?: number;
}) {
  const patch = (i: number, p: Partial<LabTestItem>) =>
    onChange(list.map((r, n) => (n === i ? { ...r, ...p } : r)));
  const remove = (i: number) => onChange(list.filter((_, n) => n !== i));
  const total = labTestsTotal(list);
  const per = quantity && quantity > 0 ? total / quantity : null;

  return (
    <div className="bc-sub" style={labSub}>
      <div style={labSubTitle}>{title}</div>
      <table style={labTable}>
        <thead>
          <tr style={labHeadRow}>
            <th style={{ ...labTh, textAlign: "left", minWidth: 200 }}>Test</th>
            <th style={{ ...labTh, width: 150 }}>Cost / test</th>
            <th style={{ ...labTh, width: 150 }}>Tests / job</th>
            <th style={{ ...labTh, width: 150 }}>Job total</th>
            <th style={{ ...labTh, width: 150 }}>$ / unit</th>
            <th style={{ ...labTh, width: 44 }} />
          </tr>
        </thead>
        <tbody>
          {list.length === 0 && (
            <tr style={labBodyRow}>
              <td
                colSpan={6}
                style={{
                  ...labTd,
                  textAlign: "left",
                  fontWeight: 500,
                  fontStyle: "italic",
                  color: "var(--ink-3, #7b7364)",
                }}
              >
                No tests on this job yet.
              </td>
            </tr>
          )}
          {list.map((t, i) => {
            const line = (Number(t.cost) || 0) * (Number(t.qty) || 0);
            return (
              <tr key={i} style={labBodyRow}>
                <td style={{ ...labTd, textAlign: "left" }}>
                  <input
                    value={t.label}
                    onChange={(e) => patch(i, { label: e.target.value })}
                    placeholder="Name this test"
                    style={{
                      width: "100%",
                      padding: "4px 6px",
                      border: "1px solid var(--line, #e3dcc9)",
                      borderRadius: 6,
                      fontSize: 13,
                      background: "#fff",
                    }}
                  />
                </td>
                <td style={labTd}>
                  <LabNum
                    value={t.cost}
                    onChange={(n) => patch(i, { cost: n ?? 0 })}
                    step="0.01"
                    prefix="$"
                  />
                </td>
                <td style={labTd}>
                  <LabNum
                    value={t.qty}
                    onChange={(n) => patch(i, { qty: n ?? 0 })}
                    step="1"
                  />
                </td>
                <td style={labTd}>{labMoney(line, 2)}</td>
                <td style={labTd}>
                  {quantity && quantity > 0
                    ? labMoney(line / quantity, dec)
                    : labSum(null)}
                </td>
                <td style={labTd}>
                  <button
                    type="button"
                    onClick={() => remove(i)}
                    title="Remove this test"
                    style={{
                      border: "none",
                      background: "none",
                      color: "#8b2f2f",
                      cursor: "pointer",
                      fontSize: 15,
                      lineHeight: 1,
                      padding: 2,
                    }}
                  >
                    ×
                  </button>
                </td>
              </tr>
            );
          })}
          <tr style={labTotalRow}>
            <td style={{ ...labTh, textAlign: "left" }}>Group total</td>
            <td style={labTd} />
            <td style={labTd} />
            <td style={labTd}>{labMoney(total, 2)}</td>
            <td style={labTd}>
              {per === null ? labSum(null) : labMoney(per, dec)}
            </td>
            <td style={labTd} />
          </tr>
        </tbody>
      </table>
      <div
        style={{
          padding: "0 14px 12px",
          display: "flex",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        {/* The three tests the lab actually runs, with their standard prices,
            one click each. Cost stays editable on the row afterwards — the
            default is a starting point, not a lock. "Other test" keeps the
            old blank row for anything off-menu. */}
        {LAB_TEST_PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            onClick={() =>
              onChange([...list, { label: p.label, cost: p.cost, qty: 1 }])
            }
            style={{
              padding: "5px 12px",
              border: "1px solid var(--teal-700, #1d6c7b)",
              borderRadius: 6,
              background: "#fff",
              color: "var(--teal-900, #0f4a56)",
              fontSize: 12.5,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            + {p.label} (${p.cost})
          </button>
        ))}
        <button
          type="button"
          onClick={() => onChange([...list, { label: "", cost: 0, qty: 1 }])}
          style={{
            padding: "5px 12px",
            border: "1px dashed var(--teal-700, #1d6c7b)",
            borderRadius: 6,
            background: "#fff",
            color: "var(--teal-900, #0f4a56)",
            fontSize: 12.5,
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          + Other test
        </button>
      </div>
    </div>
  );
}

function ReadOnly({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        fontSize: 16,
        fontWeight: 700,
        color: "var(--teal-900, #0f4a56)",
        fontVariantNumeric: "tabular-nums",
      }}
    >
      {children}
    </div>
  );
}

const numInput: React.CSSProperties = {
  width: "100%",
  padding: "0 9px",
  border: "1px solid var(--teal-700, #1d6c7b)",
  borderRadius: 6,
  background: "var(--paper, #fffdf8)",
  fontSize: 15,
  fontWeight: 600,
  color: "var(--teal-900, #0f4a56)",
  fontVariantNumeric: "tabular-nums",
  textAlign: "right",
  // 33px border-box, stated rather than left to the browser. The selects and
  // the read-only derived boxes beside these inputs already pin themselves to
  // 33 (see yesNoSelect); an input left to size itself from padding and
  // line-height lands a pixel or two taller, which reads as a wobble along a
  // row of five boxes. One number, one height, everywhere.
  height: 33,
  boxSizing: "border-box",
  lineHeight: "31px",
};

/**
 * Yes/No selects in Considerations. Pinned to the same 33px box as the
 * NumField inputs beside them — a native select otherwise renders a pixel
 * or two taller and the row's bottom edges stop lining up.
 */
const yesNoSelect: React.CSSProperties = {
  ...numInput,
  height: 33,
  boxSizing: "border-box",
  padding: "0 9px",
  textAlign: "left",
  cursor: "pointer",
};

/**
 * A field in Considerations with a caption hanging under it.
 *
 * metricGrid bottom-aligns its cells, so a caption placed IN FLOW under a
 * field lifts that whole cell — label, input and all — by the caption's
 * height, and the cell stops lining up with the rest of the row. The fix is
 * the one FormYesNo already uses: take the caption out of flow and hang it
 * below. This wrapper supplies both the relative parent and the absolute
 * note, so no caller has to remember either half.
 *
 * Every note under a Considerations field goes through here.
 */
function FieldNote({
  note,
  tone = "muted",
  wrap,
  children,
}: {
  /** Null/false renders no caption. */
  note?: React.ReactNode;
  tone?: "muted" | "warn";
  /** Long captions that cannot fit one line. They grow into the row gap, so
   *  only the rare ones worth the space set this. */
  wrap?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div style={{ position: "relative" }}>
      {children}
      {note ? (
        <div
          className="bc-noprint"
          style={{
            position: "absolute",
            top: "100%",
            left: 0,
            right: 0,
            whiteSpace: wrap ? "normal" : "nowrap",
            lineHeight: "14px",
            marginTop: 2,
            fontSize: 11,
            fontWeight: tone === "warn" ? 600 : 500,
            textTransform: "none",
            letterSpacing: 0,
            color: tone === "warn" ? "#8a5a00" : "var(--ink-3, #7b7364)",
          }}
        >
          {note}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A Yes/No in Considerations whose DEFAULT comes from the packaging form but
 * which the costing can override without touching the form. Choosing what
 * the form already says clears the override, so the board goes back to
 * following the form; the caption always says which of the two is in force.
 */
function FormYesNo({
  on,
  fromForm,
  overridden,
  onChange,
}: {
  on: boolean;
  fromForm: boolean;
  overridden: boolean;
  /** null = follow the form again. */
  onChange: (v: boolean | null) => void;
}) {
  return (
    <div style={{ position: "relative" }}>
      <select
        value={on ? "yes" : "no"}
        onChange={(e) => {
          const v = e.target.value === "yes";
          onChange(v === fromForm ? null : v);
        }}
        style={yesNoSelect}
      >
        <option value="no">No</option>
        <option value="yes">Yes</option>
      </select>
      <div
        className="bc-noprint"
        // Out of flow, hanging just below the select: the Considerations
        // grid bottom-aligns its cells, so an in-flow caption would lift
        // this select above every input in the row.
        style={{
          position: "absolute",
          top: "100%",
          left: 0,
          right: 0,
          whiteSpace: "nowrap",
          lineHeight: "14px",
          marginTop: 2,
          fontSize: 11,
          fontWeight: 500,
          textTransform: "none",
          letterSpacing: 0,
          color: "var(--ink-3, #7b7364)",
        }}
      >
        {!overridden ? (
          "From packaging form"
        ) : (
          <>
            Changed here — form says {fromForm ? "Yes" : "No"}
            {" · "}
            <button
              type="button"
              onClick={() => onChange(null)}
              style={{
                padding: 0,
                border: "none",
                background: "none",
                font: "inherit",
                color: "var(--teal-700, #1d6c7b)",
                textDecoration: "underline",
                cursor: "pointer",
              }}
            >
              use form
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function NumField({
  value,
  onChange,
  placeholder,
}: {
  value: number | null;
  onChange: (v: number | null) => void;
  placeholder?: string;
}) {
  // Text input, not type=number, so thousands separators can render: a
  // 5,000-blister film yield reads as five thousand at a glance where 5000
  // has to be counted — same treatment the QTY input has always had.
  //
  // A draft string carries the text WHILE FOCUSED, so commas never appear
  // mid-typing and a trailing "5." survives long enough to become 5.5; the
  // formatted view returns on blur. The stored number is untouched by any of
  // this — formatting is chrome, not data.
  const [draft, setDraft] = useState<string | null>(null);
  const shown =
    draft !== null
      ? draft
      : value !== null
        ? value.toLocaleString("en-US", { maximumFractionDigits: 6 })
        : "";
  return (
    <input
      inputMode="decimal"
      value={shown}
      placeholder={placeholder}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        const cleaned = raw.replace(/,/g, "");
        if (cleaned.trim() === "") return onChange(null);
        const n = Number(cleaned);
        if (Number.isFinite(n)) onChange(n);
      }}
      onBlur={() => setDraft(null)}
      onFocus={(e) => {
        setDraft(
          value !== null
            ? String(value)
            : "",
        );
        // Deferred by a frame, per #206. Chrome does not select an input's
        // contents synchronously on focus, so the first keystroke prepends
        // to the existing digits instead of replacing them — typing 5 over
        // 10 gave 510.
        const el = e.currentTarget;
        setTimeout(() => {
          try {
            el.select();
          } catch {}
        }, 0);
      }}
      style={numInput}
    />
  );
}

const money = (v: number, dec = 4) =>
  v.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: dec,
    maximumFractionDigits: dec,
  });

// ============================================================
// Types shared with the page
// ============================================================
export type ComponentOption = {
  fp_code: string;
  name: string;
  category: PackagingSlot | null;
  owner: "pharmacenter" | "customer";
  /** Per-each, from Fishbowl's inventory average. */
  effective_cost_per_unit: number | null;
  /** Per-each, from the last purchase order. Feeds the cost-source picker. */
  last_order_cost_per_unit: number | null;
  cost_status: CostStatus;
  /**
   * Raw Fishbowl figures, denominated in the purchase UOM (a roll, a kg).
   * For film and foil these ARE the price: the web yield in Considerations
   * converts per-UOM to per-blister, so a part the view flags uom_unresolved
   * is perfectly priceable on a web row.
   */
  inventory_cost_per_purchase_unit: number | null;
  last_order_cost_per_purchase_unit: number | null;
  inventory_cost_uom: string | null;
};

export type SavedState = {
  bom: BomLine[];
  /**
   * Quantity for THIS costing, when it differs from the workflow's stated one.
   *
   * Null means "use the workflow's figure" — the normal case. An override is a
   * scenario ("what does 24,000 look like?") and deliberately does NOT write
   * back to the workflow: the quantity on the request is a fact about what the
   * customer asked for, and a costing experiment must not quietly rewrite it.
   *
   * Q0016 is exactly why this exists — its 12,000 is flagged CONFIRM BEFORE
   * QUOTING on the spec itself.
   */
  quantityOverride: number | null;
  /** Scenario tabs. Each scenario is a COMPLETE board snapshot — BOM,
   *  speeds, crew, margin, everything — so edits on one tab never bleed
   *  into another (qty-only scenarios did exactly that and it read as a
   *  bug). The list persists with the costing; the ACTIVE selection is
   *  screen-local. Base lives in the top-level fields as always. */
  scenarios: { id: string; name: string; state: Omit<SavedState, "scenarios"> }[];
  /** Display name for the Base tab (right-click to rename, like scenario
   *  pills). GLOBAL like the scenarios list — never swapped by tab loads;
   *  older saves lack it and render as "Base". */
  baseName?: string;
  /** Machine strokes per minute — the nameplate figure. */
  strokesPerMinute: number | null;
  /** Blisters formed per stroke (tooling-dependent). */
  blistersPerStroke: number | null;
  /** % knocked off the nameplate speed. Default 20 — see blisterCosting. */
  speedPenaltyPct: number | null;
  /**
   * Blisters in one FINISHED UNIT. 1 for a bare card; the carton count when
   * secondary packaging exists. Seeded from the spec's retailBlistersPerPack.
   * Quantity everywhere on this board is FINISHED UNITS.
   */
  blistersPerUnit: number | null;
  /**
   * Is `quantityOverride` the OUTER pack count, or finished units?
   *
   * Quantity on this board is now the largest pack the job actually makes:
   * bundles when it bundles, retail packs when it only packs out, bare
   * cards otherwise (operator rule, 2026-11-17). It used to be finished
   * units always. Absent on every costing saved before that, and those
   * have to be divided back down rather than silently reinterpreted --
   * a saved 3,000 would become 3,000 displays, twelve times the job.
   */
  qtyIsOuter?: boolean;
  /**
   * Does `bottlesPerMasterBox` count BUNDLES, or finished units?
   *
   * Bundles, on a bundling job, since the shipper holds displays. It
   * counted finished units before 2026-11-17 and a saved figure read the
   * new way makes the box hold packsPerBundle times more than it does --
   * so the same once-only conversion as the quantity, behind its own
   * marker because the quantity's was already spent on states loaded
   * earlier today.
   */
  boxCountsBundles?: boolean;
  /**
   * Doses in ONE blister card — the packaging form's
   * "Count (doses per card)".
   *
   * The Bulk row's quantity is this times blistersPerUnit, recomputed whenever
   * either moves. It lives here rather than only on the row because a job
   * that changes its carton count has to reprice its bulk with it: a row
   * holding "2 doses per unit" cannot tell 2-in-1-blister from 2-in-30, so
   * the bulk silently under-charges by the carton count.
   * Null = nobody has said yet, and the Bulk row blocks the total.
   */
  dosesPerBlister: number | null;
  /**
   * Packout (secondary packaging) FOR THIS COSTING. null = follow the
   * packaging form's "Secondary/retail packaging required?"; true/false =
   * overridden here, never written back to the form.
   */
  packoutRequired: boolean | null;
  /** Units per minute PER PERSON on packout. Only read when packout is on. */
  packoutSpeed: number | null;
  /**
   * Cartoning rate PER PERSON, typed in whatever cartoning actually
   * handles: BUNDLES when the job bundles (cartoning runs after it, on
   * displays rather than on packs), finished units when it does not.
   * Converted to a per-unit rate on the way into the model.
   */
  cartoningSpeed: number | null;
  /** Bundling FOR THIS COSTING. null = follow the form's "Bundling
   *  required?"; true/false = overridden here, never written back. */
  bundlingRequired: boolean | null;
  /**
   * Bundling rate PER PERSON, in whatever bundling produces: BUNDLES when
   * there is a bundle size to produce them in, finished units otherwise.
   * Converted to a per-unit rate on the way into the model, same as
   * cartoning. Only read when bundling is on.
   */
  bundlingSpeed: number | null;
  /**
   * WEB YIELDS — the bridge between how Fishbowl prices the webs and how the
   * job consumes them. Film and foil are bought by the roll (or kg, or foot):
   * the part's cost is per UOM, not per blister. These say how many BLISTERS
   * one UOM of each web forms, so
   *
   *   qty per finished unit = blisters per unit / blisters per UOM
   *
   * and the ordinary qty x cost x waste arithmetic prices the web correctly.
   * Null = not stated yet, which BLOCKS the film/foil lines rather than
   * multiplying a roll price by the blister count and quoting nonsense.
   */
  filmBlistersPerUom: number | null;
  liddingBlistersPerUom: number | null;
  /**
   * Bottles in one master box, for a job WITHOUT an inner pack.
   *
   * With an inner pack the master box is counted in inners instead, and this
   * field goes unread — bottles-per-box becomes a derived figure. Two fields
   * rather than one that changes meaning: a saved "12" must always mean twelve
   * bottles, whatever the job grows into later.
   */
  bottlesPerMasterBox: number | null;
  /** Bottles in one inner pack. */
  bottlesPerInnerPack: number | null;
  /** Inner packs in one master box. Only read when an inner pack exists. */
  innersPerMasterBox: number | null;
  /** TOTAL setup hours. */
  setupHours: number | null;
  setupLeaders: number | null;
  setupOperators: number | null;
  /**
   * TOTAL production hours. Null means "derive from bottles per minute" — the
   * default path. A typed value overrides it, which is also how a job gets
   * priced before anyone has timed the line.
   *
   * Named ...Total rather than reusing the old `prodHours` on purpose: that
   * field briefly meant hours PER SHIFT and was saved as 8. Reusing the name
   * would have made a stale 8 read as an eight-hour run.
   */
  prodHoursTotal: number | null;
  prodLeaders: number | null;
  prodOperators: number | null;
  /** TOTAL cleaning hours. */
  cleaningHours: number | null;
  cleaningLeaders: number | null;
  cleaningOperators: number | null;
  packoutLeaders: number | null;
  packoutOperators: number | null;
  cartoningLeaders: number | null;
  cartoningOperators: number | null;
  bundlingLeaders: number | null;
  bundlingOperators: number | null;
  leaderRate: number | null;
  operatorRate: number | null;
  /** Payroll burden, per role and editable — as on the gummy Pay Rates card. */
  leaderTaxPct: number | null;
  leaderWcPct: number | null;
  operatorTaxPct: number | null;
  operatorWcPct: number | null;
  /**
   * Overhead as three editable lists, matching the gummy Costing tab. The old
   * single overheadMonthly/overheadSharePct pair is migrated on load.
   */
  overheadRent: OverheadItem[];
  overheadIndirect: OverheadItem[];
  overheadOther: OverheadItem[];
  workingDaysPerMonth: number | null;
  /**
   * v74.1: the lease rate this costing was priced against, in $ per run-day.
   *
   * Saved WITH the job, for the same reason overheadRent is: a costing that has
   * been saved owns its figures and must still reproduce them. Without this the
   * rate came fresh from the API on every load, so a job saved last week would
   * silently re-price the moment a rent band stepped or a share was retuned —
   * exactly what the row snapshot exists to prevent.
   *
   * Null on a costing saved before this existed, and on a fresh board until the
   * fetch lands; the plant rate is used in that case.
   */
  leasePerRunDay: number | null;
  /** v76: indirect payroll per run-day, snapshotted on the same terms. */
  indirectPerRunDay: number | null;
  /** v77: other expenses per run-day, snapshotted on the same terms. */
  otherPerRunDay: number | null;
  /** Lab testing as two lists — raw material and finished product. */
  labTestRm: LabTestItem[];
  labTestFp: LabTestItem[];
  /**
   * v78: master switch for the Lab Testing card. Off means the job carries no
   * testing dollars at all — the lists are kept (toggling back on restores
   * them) but excluded from the model. Off is the default on a fresh board;
   * turning testing ON is a choice, not something to forget to remove.
   */
  labTestingEnabled: boolean;
  /**
   * v79: decimal places for the per-bottle figures (0–4), one value for the
   * whole board — same chevron control as the formula tool's Costing tab.
   * Display-only; the stored numbers keep full precision.
   */
  displayDec: number;

  // ---- pricing tier ----
  // For contract-packaging bottles this board IS the pricing calculator, so
  // it carries margin through to a sale price. Without these a quote could
  // never be issued from here.
  marginPct: number | null;
  marginMode: MarginMode;
  hosCommissionPct: number | null;
  repCommissionPct: number | null;
};

/**
 * The seven slots a bottle job fills. Order matches the physical build-up:
 * the bottle, what goes in it, what closes it, what decorates it, what ships it.
 */
type SlotDef = {
  /** Stable identity for the row — several entries share the "other" slot,
   * so the Fishbowl category alone cannot tell film from foil. */
  key: string;
  /** packaging_components.category the picker filters on. */
  slot: PackagingSlot;
  label: string;
  /** Spec yes/no that decides presence. null = inherent to any blister job. */
  presenceKey: string | null;
  /** Spec answer that decides who supplies it. */
  suppliedKey: string | null;
  /** Starting scrap %, from Melissa's sheet: foil 20, film 15, boxes 2-3. */
  waste: number;
  /** Consumed once per BLISTER (not per finished unit): film and foil. */
  perBlister?: boolean;
};

const SLOTS: SlotDef[] = [
  // The bulk itself — Melissa's sheet always carried a "Tab/m (C.S)" row,
  // priced at $0 when customer-supplied but VISIBLE, so the costing reads as
  // the whole job. Bulk is a product, not a packaging component, so Fishbowl's
  // packaging picker has nothing for it: the row defaults to Manual pricing.
  { key: "bulk", slot: "other", label: "Bulk (doses)", presenceKey: null, suppliedKey: "bulkSuppliedBy", waste: 3 },
  { key: "film", slot: "other", label: "Film (forming web)", presenceKey: null, suppliedKey: "filmSuppliedBy", waste: 15, perBlister: true },
  { key: "lidding", slot: "other", label: "Lidding (foil)", presenceKey: null, suppliedKey: "liddingSuppliedBy", waste: 20, perBlister: true },
  { key: "retail", slot: "carton", label: "Retail / unit carton", presenceKey: "retailRequired", suppliedKey: "retailSuppliedBy", waste: 3 },
  { key: "safety_seal", slot: "safety_seal", label: "Safety seal", presenceKey: "safetySealRequired", suppliedKey: "safetySealSuppliedBy", waste: 5 },
  { key: "insert", slot: "insert", label: "Insert", presenceKey: "insertRequired", suppliedKey: "insertSuppliedBy", waste: 5 },
  { key: "sticker", slot: "label", label: "Sticker(s)", presenceKey: "stickersRequired", suppliedKey: "stickersSuppliedBy", waste: 10 },
  { key: "bundle", slot: "other", label: "Bundling/Kitting material", presenceKey: "bundlingRequired", suppliedKey: "bundleShrinkWrapSuppliedBy", waste: 5 },
  { key: "inner_pack", slot: "inner_pack", label: "Inner pack", presenceKey: "innerPackRequired", suppliedKey: "innerPackSuppliedBy", waste: 2 },
  { key: "master_box", slot: "master_box", label: "Master box", presenceKey: null, suppliedKey: "masterBoxSuppliedBy", waste: 2 },
];

/** The SlotDef behind a BOM line, recovered from the id it was created with
 *  (`slot-<i>-<key>` from the spec, `added-<key>-<ts>` from the picker). */
const slotKeyOf = (line: { id: string }): SlotDef | undefined =>
  SLOTS.find(
    (s) => line.id.endsWith(`-${s.key}`) || line.id.includes(`-${s.key}-`),
  );

/**
 * Which packaging-form answer decides whether a slot is on this job at all.
 *
 * Verified against PackagingSpecSection. null = inherent to any bottle job
 * (there is no "bottle required?" question, because there always is one).
 */
/**
 * One source of truth for the Material Costs column layout.
 *
 * The header row and every data row have to agree exactly or the columns
 * visibly drift apart, and this literal was previously written out twice —
 * which is precisely the shape of edit that lets them disagree. Named once,
 * they cannot.
 *
 * Only the part-name column grows. Everything else is a control of known size
 * (a supplied-by select, a cost-source select, a right-aligned figure), so
 * handing them extra width would just spread them out; the Fishbowl name is
 * the one field with genuinely unbounded content — "ALTERNATIVE LABS /
 * SHIPPER BOXES (24X12X12)" and friends.
 */
const MATERIALS_COLUMNS = "170px 1fr 118px 165px 78px 120px";

/**
 * Liner types, spelled as the packaging form spells them. Shown as a caption
 * on the Closure row because the liner has no row of its own.
 */
const LINER_LABEL: Record<string, string> = {
  induction: "Induction (heat seal)",
  "pressure-sensitive": "Pressure-sensitive",
  foam: "Foam",
  other: "Other — see spec",
};

/**
 * Is this slot part of the job, per the packaging form?
 *
 * Same asymmetry as the bottle board: only an explicit "no" removes a
 * component, because a blank means the form was not filled in — and silently
 * dropping something we might actually buy would under-quote the job.
 * Two blister-specific exceptions below.
 */
function slotDefInSpec(
  def: SlotDef,
  spec: Record<string, string> | null,
): boolean {
  // Safety seal, insert and stickers are asked INSIDE the retail-packaging
  // section. With retail explicitly "no" those questions are never rendered,
  // so their blanks must not generate components on a bare-card job.
  if (
    (def.key === "safety_seal" || def.key === "insert" || def.key === "sticker") &&
    (spec?.retailRequired ?? "") === "no"
  )
    return false;
  // The inner pack is the reverse of the bottle board's: the blister form DOES
  // ask, so it is generated only on an explicit yes — most jobs go straight
  // from finished unit to master case, and an unpriceable row on every job is
  // exactly what the bottle board learned not to do.
  if (def.key === "inner_pack")
    return (spec?.innerPackRequired ?? "") === "yes";
  if (!def.presenceKey) return true; // film, lidding, master box
  return (spec?.[def.presenceKey] ?? "") !== "no";
}



/**
 * Which packaging-form answer decides who supplies each slot.
 *
 * These key names are VERIFIED against PackagingSpecSection, not guessed —
 * the last time I guessed spec keys the failure was silent and the fields
 * just sat empty. Values are "pharmacenter" | "customer" | "".
 *
 * Two slots have no answer of their own:
 *   liner  — PharmaCenter stocks no standalone liners; it arrives as part of
 *            the cap, so it inherits the closure's answer (#362).
 *   carton — the form calls this "Secondary / retail packaging".
 */
/**
 * Read the form's supplied-by answer. Defaults to PharmaCenter when the form
 * is silent — the conservative direction, because assuming the customer
 * supplies something we actually buy would drop a real cost to $0 and
 * under-quote the job. Assuming the reverse merely asks for a part number.
 */
function suppliedByForDef(
  def: SlotDef | undefined,
  spec: Record<string, string> | null,
): SuppliedBy {
  const v = def?.suppliedKey ? spec?.[def.suppliedKey] : undefined;
  return v === "customer" ? "customer" : "pharmacenter";
}

/** Slot-level fallback for saved lines whose id no longer names an entry. */
function suppliedByFromSpec(
  slot: PackagingSlot,
  spec: Record<string, string> | null,
): SuppliedBy {
  return suppliedByForDef(
    SLOTS.find((s) => s.slot === slot),
    spec,
  );
}

export function blankState(
  bottlesPerMasterBox: number | null,
  spec?: Record<string, string> | null,
): SavedState {
  // Blisters per finished unit, straight off the packaging form. 1 when the
  // form is silent — a bare blister card IS the finished unit.
  const bpuRaw = Number(spec?.retailBlistersPerPack ?? "");
  const bpu = Number.isFinite(bpuRaw) && bpuRaw > 0 ? bpuRaw : 1;
  // Container counts, also from the form — SEEDS, not law: every one lands in
  // an editable input. With an inner pack in play the form's masterBoxQty is
  // labelled "Units / inner cases per box" and counts INNERS, so the same
  // number routes to a different field depending on that answer.
  const innerReq = (spec?.innerPackRequired ?? "") === "yes";
  const ipRaw = Number(spec?.innerPackQty ?? "");
  const unitsPerInner = Number.isFinite(ipRaw) && ipRaw > 0 ? ipRaw : null;
  const unitsPerBox = innerReq
    ? unitsPerInner && bottlesPerMasterBox
      ? unitsPerInner * bottlesPerMasterBox
      : null
    : bottlesPerMasterBox;
  // Seals per finished unit — some jobs seal both ends. Seeded from the
  // form, editable on the row like every other count.
  const sealRaw = Number(spec?.safetySealQty ?? "");
  const sealQty = Number.isFinite(sealRaw) && sealRaw > 0 ? sealRaw : 1;
  // Doses per finished unit: the card count times the blisters that go into
  // one unit. Null until the form states a card count — a customer-supplied
  // bulk resolves at $0 regardless, so the blank only gates PC-supplied bulk.
  const cardRaw = Number(spec?.cardCount ?? "");
  const dosesPerBlister = Number.isFinite(cardRaw) && cardRaw > 0 ? cardRaw : null;
  const dosesPerUnit = dosesPerBlister !== null ? dosesPerBlister * bpu : null;
  return {
    // The list is generated FROM THE SPEC, not fixed. A job with no retail
    // carton simply has no carton row to explain away.
    bom: SLOTS.filter((s) => slotDefInSpec(s, spec ?? null)).map((s, i) => ({
      id: `slot-${i}-${s.key}`,
      slot: s.slot,
      fpCode: null,
      name: s.label,
      // Film and foil are priced per UOM of web, and how many blisters a
      // UOM forms is not known until the yield is typed — so they start
      // BLANK and block, exactly like an unchosen part. A master box is
      // shared across the units inside it; an inner pack arrives blank.
      qtyPerUnit:
        s.slot === "master_box"
          ? unitsPerBox && unitsPerBox > 0
            ? 1 / unitsPerBox
            : null
          : s.key === "inner_pack"
            ? unitsPerInner && unitsPerInner > 0
              ? 1 / unitsPerInner
              : null
            : s.perBlister
              ? null
              : s.key === "safety_seal"
                ? sealQty
                : s.key === "bulk"
                  ? dosesPerUnit
                  : 1,
      costPerUnit: null,
      costStatus: "no_cost",
      suppliedBy: suppliedByForDef(s, spec ?? null),
      // Bulk has no Fishbowl packaging record to price from — Manual is the
      // only source that can ever resolve it, so start there.
      costSource: s.key === "bulk" ? "Manual" : DEFAULT_COST_SOURCE,
      wastePct: s.waste,
      manualCostPerUnit: null,
      inventoryCostPerUnit: null,
      lastOrderCostPerUnit: null,
    })),
    quantityOverride: null,
    scenarios: [],
    baseName: "Base",
    strokesPerMinute: null,
    blistersPerStroke: null,
    speedPenaltyPct: DEFAULT_SPEED_PENALTY_PCT,
    blistersPerUnit: bpu,
    dosesPerBlister,
    qtyIsOuter: true,
    boxCountsBundles: true,
    // null = follow the packaging form.
    packoutRequired: null,
    packoutSpeed: null,
    cartoningSpeed: null,
    bundlingRequired: null,
    bundlingSpeed: null,
    filmBlistersPerUom: null,
    liddingBlistersPerUom: null,
    // With an inner pack the box counts inners (the form's masterBoxQty
    // answer), and the direct units-per-box field stays blank; without one
    // the same answer is a straight units count. Both remain editable on
    // their Material Costs rows — these are starting values off the form.
    bottlesPerMasterBox: innerReq ? null : bottlesPerMasterBox,
    bottlesPerInnerPack: unitsPerInner,
    innersPerMasterBox: innerReq ? bottlesPerMasterBox : null,
    setupHours: DEFAULT_SETUP_HOURS,
    setupLeaders: 1,
    setupOperators: 2,
    // Null so it derives from bottles per minute until someone overrides it.
    prodHoursTotal: null,
    prodLeaders: 1,
    prodOperators: 3,
    cleaningHours: DEFAULT_CLEANING_HOURS,
    cleaningLeaders: 0,
    cleaningOperators: 2,
    // Melissa's sheet: packout ran with 1, carton printing and bundling
    // with 2 each — hand stations, all operators.
    packoutLeaders: 0,
    packoutOperators: 1,
    cartoningLeaders: 0,
    cartoningOperators: 2,
    bundlingLeaders: 0,
    bundlingOperators: 2,
    leaderRate: DEFAULT_LEADER_RATE,
    operatorRate: DEFAULT_OPERATOR_RATE,
    leaderTaxPct: DEFAULT_TAX_PCT,
    leaderWcPct: DEFAULT_WC_PCT,
    operatorTaxPct: DEFAULT_TAX_PCT,
    operatorWcPct: DEFAULT_WC_PCT,
    overheadRent: OVERHEAD_RENT_DEFAULTS_BOTTLE,
    overheadIndirect: OVERHEAD_INDIRECT_DEFAULTS,
    overheadOther: OVERHEAD_OTHER_DEFAULTS,
    workingDaysPerMonth: DEFAULT_WORKING_DAYS_PER_MONTH,
    // Null until the plant rate arrives from /api/overhead. Blank means "no
    // rate yet", never "rent is free" — the model falls back to the old
    // row-and-share arithmetic rather than costing a job at zero rent.
    leasePerRunDay: null,
    indirectPerRunDay: null,
    otherPerRunDay: null,
    // Empty, not seeded. Testing varies job to job and a default list would
    // put invented dollars on every quote.
    labTestRm: [],
    labTestFp: [],
    labTestingEnabled: false,
    displayDec: 4,
    marginPct: DEFAULT_MARGIN_PCT,
    marginMode: "gross-margin",
    hosCommissionPct: DEFAULT_HOS_COMMISSION_PCT,
    repCommissionPct: DEFAULT_REP_COMMISSION_PCT,
  };
}

// ============================================================
// Component picker — type-to-search, recommendations first
// ============================================================
function ComponentPicker({
  slot,
  slotKey,
  current,
  spec,
  onPick,
  onCustom,
  bulkTabs = [],
  activeBulkTabId = null,
  bulkTabCostOf,
  onPickBulkTab,
}: {
  /** "bulk" routes the search to the products table (PC-BK / CA-BK). */
  slot: PackagingSlot | "bulk";
  /** SlotDef key — several entries share the "other" Fishbowl category, so
   * the category alone cannot pick the right suggestion seed. */
  slotKey?: string;
  current: BomLine;
  spec: Record<string, string> | null;
  onPick: (opt: ComponentOption | null) => void;
  /** Commit the typed text as a hand-described part with no Fishbowl record. */
  onCustom: (name: string) => void;
  /**
   * Finished Product, bulk row only: the Bulk tabs priced on this quote.
   *
   * The row's real identity is WHICH BULK, and this box is where you go to
   * say what a row is — so the bulk belongs in the same list as the parts,
   * not only in a separate select two columns away that stays hidden until
   * a second tab exists. A quote with one bulk still has to show which one
   * is feeding the price.
   */
  bulkTabs?: BulkTabOption[];
  activeBulkTabId?: string | null;
  bulkTabCostOf?: (tabId: string) => number | null;
  onPickBulkTab?: (tab: BulkTabOption) => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<ComponentOption[]>([]);
  const [loading, setLoading] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  /**
   * Seed the search from the packaging spec so the first thing the user sees
   * is a shortlist rather than 1,927 rows. Recommendations only — the pick is
   * always theirs, because a description match is a hint, not an identification.
   */
  /**
   * Seed the search from the packaging spec so the first thing the user sees
   * is a shortlist rather than 1,927 rows.
   *
   * KEY NAMES HERE ARE VERIFIED against a real saved workflow, not guessed. An
   * earlier pass used `closureSize` and `masterBoxUnitsPerBox` — neither
   * exists (they are `closureSizeMm` and `masterBoxQty`) and the failure was
   * silent: an empty suggestion rather than an error. If you add a slot, go
   * and read a stored spec first.
   */
  const suggested = useMemo(() => {
    if (!spec) return "";
    const pick = (...keys: string[]) => {
      for (const k of keys) {
        const v = spec[k];
        if (v && !/^n\/a$/i.test(v)) return v;
      }
      return "";
    };
    const bits: string[] = [];
    if (slotKey === "film") {
      bits.push(pick("filmMaterialOther", "filmMaterial") || "film");
      bits.push(pick("filmThicknessOther", "filmThickness").replace("-", " "));
    } else if (slotKey === "lidding") {
      bits.push("foil");
      bits.push(pick("liddingMaterialOther", "liddingMaterial"));
    } else if (slotKey === "retail") {
      bits.push(pick("retailTypeOther", "retailType") || "carton");
    } else if (slotKey === "sticker") {
      bits.push("sticker");
    } else if (slotKey === "bundle") {
      bits.push("shrink");
    } else if (slotKey === "master_box") {
      bits.push("box");
    } else if (slotKey === "inner_pack") {
      // Fishbowl has no inner-pack category, so there is nothing to filter on
      // and the seed has to do the work. "inner" catches parts named as such;
      // the rest of the list is whatever the user types.
      bits.push("inner");
    }
    // "other" is a spec ANSWER, not a search term — without this every picker
    // whose field was set to Other would go looking for the word "other".
    return bits
      .filter((b) => b && b.toLowerCase() !== "other")
      .join(" ")
      .trim();
  }, [slotKey, spec]);

  useEffect(() => {
    if (!open) return;
    const term = (q || suggested).trim();
    let cancelled = false;
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const r = await fetch(
          `/api/packaging-components?slot=${encodeURIComponent(slot)}&q=${encodeURIComponent(term)}`,
        );
        const j = await r.json();
        if (!cancelled) setRows(Array.isArray(j.rows) ? j.rows : []);
      } catch {
        if (!cancelled) setRows([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [open, q, slot, suggested]);

  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node))
        setOpen(false);
    };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, []);

  return (
    <div ref={boxRef} style={{ position: "relative" }}>
      {/* bc-part: this button IS the printed part name — the print sheet
          hides every other button but exempts this one, stripped of its
          border, so the Fishbowl column doesn't print blank. */}
      <button
        type="button"
        className="bc-part"
        onClick={() =>
          setOpen((v) => {
            const next = !v;
            // A typed-in part opens with its CURRENT text in the box, so a
            // noticed error is corrected in place — edit, press Enter —
            // rather than cleared and retyped from scratch.
            if (next && current.customPart) setQ(current.name);
            return next;
          })
        }
        style={{
          width: "100%",
          textAlign: "left",
          padding: "7px 9px",
          border: "1px solid var(--teal-700, #1d6c7b)",
          borderRadius: 6,
          background: "var(--paper, #fffdf8)",
          fontSize: 14,
          color:
            current.fpCode || current.customPart
              ? "var(--teal-900, #0f4a56)"
              : "var(--teal-700, #1d6c7b)",
          cursor: "pointer",
        }}
      >
        {current.fpCode ? (
          <>
            <span style={{ fontWeight: 700 }}>{current.fpCode}</span>{" "}
            <span style={{ opacity: 0.75 }}>{current.name}</span>
          </>
        ) : current.customPart ? (
          <>
            {/* Tagged, not disguised. A typed part should never be mistaken at
                a glance for one Fishbowl has vouched for. */}
            <span
              style={{
                display: "inline-block",
                padding: "1px 7px",
                borderRadius: 999,
                background: "#fdf3e0",
                color: "#8a5a00",
                fontSize: 11,
                fontWeight: 700,
                marginRight: 6,
              }}
            >
              typed in
            </span>
            <span>{current.name}</span>
          </>
        ) : (
          "Choose a component…"
        )}
      </button>

      {open && (
        <div
          className="bc-pop"
          style={{
            position: "absolute",
            zIndex: 40,
            top: "calc(100% + 4px)",
            left: 0,
            right: 0,
            maxHeight: 300,
            overflowY: "auto",
            border: "1px solid var(--teal-700, #1d6c7b)",
            borderRadius: 8,
            background: "var(--paper, #fffdf8)",
            boxShadow: "0 8px 20px rgba(0,0,0,.12)",
          }}
        >
          <div style={{ padding: 8, borderBottom: "1px solid #e6ddcc" }}>
            <input
              autoFocus
              value={q}
              placeholder={
                suggested
                  ? `Suggested: ${suggested}`
                  : "Search code or name — or type any description"
              }
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                // Enter commits the typed text. The escape hatch is worthless
                // if you have to hunt for it with the mouse.
                if (e.key === "Enter" && q.trim()) {
                  e.preventDefault();
                  onCustom(q.trim());
                  setQ("");
                  setOpen(false);
                }
              }}
              style={{ ...numInput, textAlign: "left", fontWeight: 500 }}
            />
          </div>

          {/* Type-it-yourself escape hatch.
              Sits directly under the search box rather than at the end of the
              list, because the moment you need it is the moment the list is
              empty — and hiding it below "No matching components" would put it
              exactly where a user has already given up looking.
              Deliberately NOT offered on an empty query: a blank description
              is worse than no part at all. */}
          {slot === "bulk" && bulkTabs.length > 0 && onPickBulkTab ? (
            <div style={{ borderBottom: "1px solid #e6ddcc" }}>
              <div
                style={{
                  padding: "7px 10px 4px",
                  fontSize: 10.5,
                  fontWeight: 700,
                  letterSpacing: "0.08em",
                  textTransform: "uppercase",
                  color: "var(--ink-3, #7b7364)",
                  background: "#fdf9f0",
                }}
              >
                Priced on this quote
              </div>
              {bulkTabs.map((t) => {
                const chosen =
                  current.costSource === "Bulk tab" && activeBulkTabId === t.tabId;
                const c = bulkTabCostOf ? bulkTabCostOf(t.tabId) : null;
                return (
                  <button
                    key={t.tabId}
                    type="button"
                    onClick={() => {
                      onPickBulkTab(t);
                      setQ("");
                      setOpen(false);
                    }}
                    style={{ ...rowBtn, background: "#fdf9f0" }}
                  >
                    <div
                      style={{
                        fontWeight: 700,
                        fontSize: 13,
                        color: "var(--teal-900, #0f4a56)",
                      }}
                    >
                      {chosen ? "\u2713 " : ""}
                      {t.label}
                    </div>
                    <div style={{ fontSize: 11.5, opacity: 0.8, marginTop: 2 }}>
                      {/* The landed bulk cost this tab would hand the row, so
                          the choice is made on the number rather than on the
                          tab's name. A tab with no quantity yet prices
                          nothing and says so rather than reading as free. */}
                      {c !== null
                        ? `${money(c * 1000, 2)} / 1,000 doses`
                        : "not priced yet"}
                      {t.partFpCode ? ` \u00b7 ${t.partFpCode}` : ""}
                    </div>
                  </button>
                );
              })}
            </div>
          ) : null}

          {q.trim() && (
            <button
              type="button"
              onClick={() => {
                onCustom(q.trim());
                setQ("");
                setOpen(false);
              }}
              style={{
                ...rowBtn,
                background: "#fdf9f0",
                borderBottom: "1px solid #e6ddcc",
              }}
            >
              <div
                style={{
                  fontSize: 13,
                  fontWeight: 700,
                  color: "var(--teal-900, #0f4a56)",
                }}
              >
                + Use “{q.trim()}”
              </div>
              <div style={{ fontSize: 11.5, opacity: 0.75, marginTop: 2 }}>
                Not in Fishbowl — you will enter the cost manually.
              </div>
            </button>
          )}

          {(current.fpCode || current.customPart) && (
            <button
              type="button"
              onClick={() => {
                onPick(null);
                setOpen(false);
              }}
              style={rowBtn}
            >
              <span style={{ color: "#a3421f" }}>Clear this line</span>
            </button>
          )}
          {loading && <div style={{ padding: 10, fontSize: 13 }}>Searching…</div>}
          {!loading && rows.length === 0 && (
            <div style={{ padding: 10, fontSize: 13, opacity: 0.7 }}>
              No matching components.
            </div>
          )}
          {rows.map((r) => (
            <button
              key={r.fp_code}
              type="button"
              onClick={() => {
                onPick(r);
                setOpen(false);
              }}
              style={rowBtn}
            >
              <div style={{ fontWeight: 700, fontSize: 13 }}>{r.fp_code}</div>
              <div style={{ fontSize: 12.5, opacity: 0.8 }}>{r.name}</div>
              <div style={{ fontSize: 11.5, marginTop: 2 }}>
                <StatusChip status={r.cost_status} />{" "}
                {/* On a web row (film / foil) a UOM-unresolved part is still
                    priceable — the yield converts it — so show the raw
                    per-UOM price rather than a discouraging "no cost". */}
                {r.effective_cost_per_unit !== null
                  ? money(r.effective_cost_per_unit)
                  : (slotKey === "film" || slotKey === "lidding") &&
                      r.inventory_cost_per_purchase_unit !== null
                    ? `${money(r.inventory_cost_per_purchase_unit, 2)} / ${r.inventory_cost_uom || "UOM"}`
                    : "no cost"}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const rowBtn: React.CSSProperties = {
  display: "block",
  width: "100%",
  textAlign: "left",
  padding: "8px 10px",
  border: "none",
  borderBottom: "1px solid #efe7d8",
  background: "transparent",
  cursor: "pointer",
};

function StatusChip({ status }: { status: CostStatus }) {
  const map: Record<CostStatus, { bg: string; fg: string; text: string }> = {
    ok: { bg: "#e3f2e6", fg: "#1d6b2f", text: "costed" },
    customer_asset: { bg: "#e7eef5", fg: "#24506e", text: "customer — $0" },
    no_cost: { bg: "#fdecec", fg: "#a3281f", text: "no cost" },
    zero_cost: { bg: "#fdf3e0", fg: "#8a5a00", text: "$0 — confirm" },
    uom_unresolved: { bg: "#fdf3e0", fg: "#8a5a00", text: "UOM unresolved" },
  };
  const s = map[status];
  return (
    <span
      style={{
        display: "inline-block",
        padding: "1px 7px",
        borderRadius: 999,
        background: s.bg,
        color: s.fg,
        fontSize: 11,
        fontWeight: 700,
      }}
    >
      {s.text}
    </span>
  );
}

// ============================================================
// Board
// ============================================================

/** One product tab's inputs, straight off the workflow. A workflow with
 *  several products gets one of these per product — and one Base pill
 *  (plus its own scenarios) per product on the board. */
/** A new Finished Product costing: the Bulk row prices from the Bulk tab
 *  rather than defaulting to Manual. Saved costings keep their choice. */
function seedBulkFromBulkTab(state: SavedState): SavedState {
  return {
    ...state,
    bom: state.bom.map((l) =>
      slotKeyOf(l)?.key === "bulk"
        ? { ...l, suppliedBy: "pharmacenter", costSource: "Bulk tab" }
        : l,
    ),
  };
}

/** Name the Bulk row's part from the bulk itself — the pinned formula's
 *  PC-BK code, or the Fishbowl product the quote is packaging. Only fills a
 *  BLANK row, so it is safe on a saved board and never argues with a part
 *  someone chose by hand. A hand-typed (custom) row is left alone. */
function seedBulkPart(
  state: SavedState,
  part: { fpCode: string; name: string } | null,
): SavedState {
  if (!part) return state;
  let changed = false;
  const bom = state.bom.map((l) => {
    if (slotKeyOf(l)?.key !== "bulk") return l;
    if (l.customPart || l.fpCode) return l;
    changed = true;
    return { ...l, fpCode: part.fpCode, name: part.name };
  });
  return changed ? { ...state, bom } : state;
}

export type BoardProduct = {
  name: string;
  /** The FIRST requested tier — the board's default quantity. */
  quantity: number | null;
  /**
   * Every quantity the request asked for, in the order it listed them.
   *
   * Most quotes ask for several: 5,000 / 10,000 / 15,000 / 20,000 / 25,000
   * is one request with five prices, which is what scenarios are for. The
   * board needs the whole set to tell a priced tier apart from a figure
   * nobody asked for.
   */
  quantities?: number[];
  spec: Record<string, string> | null;
  initial: SavedState | null;
  /** Finished Product only: this product's saved Bulk-tab pricing, whose
   *  landed cost prices the Bulk row. Null = not priced there yet. */
  bulkSnapshot?: PricingSnapshot | null;
  /** Bulk tab zeroes inbound costs for stock / PC-formula products. */
  bulkNoInbound?: boolean;
  /** Every Bulk tab on the quote, so the Bulk row can be pointed at one
   *  other than the uid-matched default. */
  bulkTabs?: BulkTabOption[];
};

/**
 * Back-fill `dosesPerBlister` on a costing saved before the question was asked.
 * Those saves carried doses per FINISHED UNIT on the Bulk row and nothing
 * else, so the per-blister figure is that number divided by the
 * blistersPerUnit it was saved with. Dividing it back out reprices the row to
 * exactly the quantity it already held — a migration must never move a
 * saved total, and this one is arithmetically incapable of it.
 *
 * `!== undefined` and not `??`: a deliberate null (someone cleared the
 * field) is an answer, and re-deriving over it would resurrect a number
 * they removed on purpose.
 */
function backfillDosesPerBlister<T extends Omit<SavedState, "scenarios">>(s: T): T {
  if ((s as { dosesPerBlister?: number | null }).dosesPerBlister !== undefined) return s;
  const bpu = s.blistersPerUnit && s.blistersPerUnit > 0 ? s.blistersPerUnit : 1;
  const bulk = (s.bom ?? []).find((l) => slotKeyOf(l)?.key === "bulk");
  const q = bulk?.qtyPerUnit ?? null;
  return { ...s, dosesPerBlister: q !== null && q > 0 ? q / bpu : null };
}

/**
 * Convert a pre-rule quantity to the outer pack count.
 *
 * Quantity used to mean finished units. It now means the outermost pack
 * the job makes, so a bundling job's saved figure is packsPerBundle times
 * too large when read under the new rule. Divide it back out once, and
 * mark the state so it is never divided twice.
 *
 * Only bundling moves the number: with packout alone the finished unit IS
 * the retail pack, which is already the outermost one.
 */
function backfillOuterBasis<T extends Omit<SavedState, "scenarios">>(s: T): T {
  if (s.qtyIsOuter) return s;
  const per = s.bottlesPerInnerPack;
  // bundlingRequired null means "follow the form", and the form is not in
  // scope here. Only an explicit yes is safe to convert on: guessing wrong
  // would silently shrink a saved quote by the bundle count.
  const bundling = s.bundlingRequired === true;
  if (!bundling || !per || per <= 0) return { ...s, qtyIsOuter: true };

  const q = s.quantityOverride;
  // Cartoning speed used to be typed per finished unit and is now typed
  // per bundle, so a saved figure means `per` times fewer bundles a
  // minute than it looks. Divide it to the new basis or the job suddenly
  // cartons `per` times faster than it was quoted at.
  const cart = s.cartoningSpeed;
  return {
    ...s,
    quantityOverride: q === null || q === undefined ? q : q / per,
    cartoningSpeed: cart === null || cart === undefined ? cart : cart / per,
    qtyIsOuter: true,
  };
}

/**
 * Convert a master-box count from finished units to bundles.
 *
 * Separate from backfillOuterBasis and separately marked: that one's flag
 * was already set on every state loaded earlier today, so piggybacking
 * would skip exactly the costings that need this.
 */
function backfillBoxBasis<T extends Omit<SavedState, "scenarios">>(s: T): T {
  if (s.boxCountsBundles) return s;
  const per = s.bottlesPerInnerPack;
  const box = s.bottlesPerMasterBox;
  if (
    s.bundlingRequired !== true ||
    !per ||
    per <= 1 ||
    box === null ||
    box === undefined
  ) {
    return { ...s, boxCountsBundles: true };
  }
  return { ...s, bottlesPerMasterBox: box / per, boxCountsBundles: true };
}

/** Build the working state for one product: its saved costing hydrated
 *  over a spec-seeded blank, with every pre-list save shape migrated.
 *  Extracted verbatim from the old useState initializer when the board
 *  went multi-product — one hydration per Base tab. */
function hydrateSaved(
  initial: SavedState | null,
  spec: Record<string, string> | null,
): SavedState {
  // masterBoxQty — verified key name. See the note on `suggested` above.
  {
    const perBox = Number(spec?.masterBoxQty ?? "");
    const blank = blankState(
      Number.isFinite(perBox) && perBox > 0 ? perBox : null,
      spec,
    );
    if (!initial) return blank;
    // Read off the pre-list shape before it is spread away.
    const legacy = initial as unknown as {
      overheadMonthly?: number | null;
      overheadSharePct?: number | null;
      labTestingTotal?: number | null;
    };
    const legacyOverheadMonthly = legacy.overheadMonthly ?? null;
    const legacySharePct = legacy.overheadSharePct ?? null;
    const legacyLabTotal = legacy.labTestingTotal ?? null;
    // Costings saved BEFORE the pricing tier existed have no margin fields.
    // Spreading blank first backfills them, so an old record opens with the
    // standard 30% / commissions rather than an undefined that would turn
    // the margin select into an uncontrolled input and the price into NaN.
    //
    // The bom array needs the SAME treatment one level down: a top-level
    // spread replaces it wholesale, so saved lines would arrive with no
    // suppliedBy and no costSource. An undefined suppliedBy is not merely
    // cosmetic — resolveLine would read it as "not customer", silently
    // demanding a cost for something the customer actually free-issues.
    return {
      ...blank,
      ...initial,
      // Costings saved before Direct Labor Costs became a five-table matrix
      // have no production shift fields and no per-role burden. A top-level
      // spread would leave them undefined, which turns the burden inputs into
      // uncontrolled fields and the rates into NaN. `??` so a saved 0 — a
      // deliberate "no workers' comp on this one" — is not overwritten.
      prodHoursTotal: initial.prodHoursTotal ?? blank.prodHoursTotal,
      setupHours: initial.setupHours ?? blank.setupHours,
      cleaningHours: initial.cleaningHours ?? blank.cleaningHours,
      // Costings saved before the three-list overhead card. The old pair was
      // one lump sum with one share; carry it across as a single "Other" row
      // so the number survives and is visible, rather than silently resetting
      // the job to the plant defaults it was never costed against.
      // v74.1: costings saved before the run-day rate existed have no key at
      // all. `?? null` rather than `?? blank.leasePerRunDay` so the difference
      // between "saved with a rate" and "predates rates" stays visible — the
      // fetch fills the second case in, and leaves the first alone.
      leasePerRunDay: initial.leasePerRunDay ?? null,
      indirectPerRunDay: initial.indirectPerRunDay ?? null,
      otherPerRunDay: initial.otherPerRunDay ?? null,
      overheadRent: initial.overheadRent ?? blank.overheadRent,
      overheadIndirect: initial.overheadIndirect ?? blank.overheadIndirect,
      overheadOther:
        initial.overheadOther ??
        (legacyOverheadMonthly && legacyOverheadMonthly > 0
          ? [
              {
                label: "Facility overhead (migrated)",
                monthly: legacyOverheadMonthly,
                sharePct: legacySharePct ?? 100,
              },
            ]
          : blank.overheadOther),
      labTestRm:
        initial.labTestRm ??
        (legacyLabTotal && legacyLabTotal > 0
          ? [{ label: "Lab testing (migrated)", cost: legacyLabTotal, qty: 1 }]
          : []),
      labTestFp: initial.labTestFp ?? [],
      // Costings saved before the toggle existed have no flag. A job that was
      // saved WITH tests on it was priced with those dollars, so it comes back
      // on; anything else comes back off. `??` keeps a deliberate saved false
      // even on a job whose (retained) lists still hold rows.
      labTestingEnabled:
        initial.labTestingEnabled ??
        Boolean(
          (initial.labTestRm?.length ?? 0) > 0 ||
            (initial.labTestFp?.length ?? 0) > 0 ||
            (legacyLabTotal && legacyLabTotal > 0),
        ),
      displayDec: initial.displayDec ?? blank.displayDec,
      speedPenaltyPct: initial.speedPenaltyPct ?? blank.speedPenaltyPct,
      blistersPerUnit: initial.blistersPerUnit ?? blank.blistersPerUnit,
      dosesPerBlister: backfillDosesPerBlister(initial).dosesPerBlister,
      // Both fields the outer-basis migration touches have to be READ from
      // it, not just the one. Taking quantityOverride alone and letting
      // cartoningSpeed fall through to the spread below would migrate half
      // the state and leave the other half meaning the old thing.
      quantityOverride: backfillOuterBasis(initial).quantityOverride,
      cartoningSpeed: backfillOuterBasis(initial).cartoningSpeed,
      bottlesPerMasterBox: backfillBoxBasis(initial).bottlesPerMasterBox,
      qtyIsOuter: true,
      boxCountsBundles: true,
      // Scenarios are loaded raw by selectTab — they never pass through this
      // function again — so each one is migrated HERE or not at all.
      scenarios: (initial.scenarios ?? blank.scenarios).map((sc) =>
        sc && sc.state
          ? {
              ...sc,
              state: backfillBoxBasis(
                backfillOuterBasis(backfillDosesPerBlister(sc.state)),
              ),
            }
          : sc,
      ),
      // Costings saved before these questions: follow the form, UNLESS the
      // job was priced with a speed the form would now switch off — then
      // keep it on explicitly so the saved total does not move.
      packoutRequired:
        initial.packoutRequired !== undefined
          ? initial.packoutRequired
          : typeof initial.packoutSpeed === "number" &&
              initial.packoutSpeed > 0 &&
              (spec?.retailRequired ?? "") !== "yes"
            ? true
            : null,
      bundlingRequired:
        initial.bundlingRequired !== undefined
          ? initial.bundlingRequired
          : typeof initial.bundlingSpeed === "number" &&
              initial.bundlingSpeed > 0 &&
              (spec?.bundlingRequired ?? "") !== "yes"
            ? true
            : null,
      packoutLeaders: initial.packoutLeaders ?? blank.packoutLeaders,
      packoutOperators: initial.packoutOperators ?? blank.packoutOperators,
      cartoningLeaders: initial.cartoningLeaders ?? blank.cartoningLeaders,
      cartoningOperators: initial.cartoningOperators ?? blank.cartoningOperators,
      bundlingLeaders: initial.bundlingLeaders ?? blank.bundlingLeaders,
      bundlingOperators: initial.bundlingOperators ?? blank.bundlingOperators,
      leaderTaxPct: initial.leaderTaxPct ?? blank.leaderTaxPct,
      leaderWcPct: initial.leaderWcPct ?? blank.leaderWcPct,
      operatorTaxPct: initial.operatorTaxPct ?? blank.operatorTaxPct,
      operatorWcPct: initial.operatorWcPct ?? blank.operatorWcPct,
      bom: (initial.bom ?? blank.bom).map((l) => ({
        ...l,
        // A saved line that already resolved as a customer asset must stay
        // customer-supplied. That fact came from the chosen Fishbowl part
        // (a CA- code), which is a stronger signal than the form answer —
        // and without this check such a line would silently flip to
        // PharmaCenter and start demanding a $0 confirmation for something
        // we never buy.
        suppliedBy:
          l.suppliedBy ??
          (l.costStatus === "customer_asset"
            ? "customer"
            : suppliedByFromSpec(l.slot, spec)),
        costSource: l.costSource ?? DEFAULT_COST_SOURCE,
        // Seed the house scrap rate on lines saved before the column existed,
        // so an old costing and a new one price the same job identically.
        //
        // `??` and not `||` on purpose: a deliberate 0% must survive. Someone
        // who typed zero meant zero, and `||` would overwrite it with 5.
        //
        // This does move the number on an already-saved costing — but it moves
        // it visibly, with 5 / 10 / 2 sitting in the inputs where they can be
        // read and changed, and nothing is written back until Save is pressed.
        wastePct: l.wastePct ?? DEFAULT_WASTE_PCT[l.slot],
      })),
    };
  }
}

export default function BlisterCostingBoard({
  workflowId,
  quoteNumber,
  customerName,
  customerAddress = null,
  customerContact = null,
  customerEmail = null,
  initialIssuedQuotes = [],
  products,
  finishedProduct = null,
}: {
  workflowId: string;
  quoteNumber: string;
  customerName: string;
  /** Contact block for the customer-facing quote — ship-to from the
   *  customers row, contact + email from a new customer typed on /start. */
  customerAddress?: string | null;
  customerContact?: string | null;
  customerEmail?: string | null;
  /** Quotes already issued on this workflow. Passed through so a quote
   *  issued here joins the same history the calculator writes, instead of
   *  replacing it. */
  initialIssuedQuotes?: IssuedQuoteTab[];
  products: BoardProduct[];
  /** Set on a Finished Product quote, where this board is the Packaging
   *  tab and the Bulk row is priced from the Bulk tab. */
  finishedProduct?: { dosageForm: string | null } | null;
}) {
  // ---- Multi-product dimension -------------------------------------
  // Every product on the workflow gets its own Base tab with its own
  // scenarios. All the machinery below is written against ONE product;
  // the others wait, fully composed, in productStatesRef until their
  // Base pill is clicked. `activeBaseIdx` picks which product the
  // single-product code path is currently looking at.
  const [activeBaseIdx, setActiveBaseIdx] = useState(0);
  const productStatesRef = useRef<SavedState[] | null>(null);
  if (productStatesRef.current === null)
    productStatesRef.current = products.map((p) => {
      const base = hydrateSaved(p.initial, p.spec);
      if (!finishedProduct) return base;
      // A fresh Finished Product costing also gets its Bulk row pointed at
      // the Bulk tab; a saved one keeps whatever it chose.
      const seeded = p.initial ? base : seedBulkFromBulkTab(base);
      const matched =
        (p.bulkTabs ?? []).find((o) => o.tabId === p.bulkSnapshot?.tabId) ??
        (p.bulkTabs ?? [])[0] ??
        null;
      return seedBulkPart(
        seeded,
        matched?.partFpCode
          ? {
              fpCode: matched.partFpCode,
              name: matched.partName ?? matched.partFpCode,
            }
          : null,
      );
    });
  // Ref edits (rename / delete on an INACTIVE product's pills) don't
  // re-render on their own — this ticks the strip after one.
  const [, forcePillRefresh] = useState(0);
  const productName =
    products[activeBaseIdx]?.name ?? "Blistered product";
  const quantity = products[activeBaseIdx]?.quantity ?? null;
  const spec = products[activeBaseIdx]?.spec ?? null;

  // Finished Product: the bulk COST per dose from this product's saved Bulk
  // tab (landed, before that tab's margin and commissions). Null = not
  // priced there yet, which blocks the Bulk row instead of pricing it $0.
  const bulkTabCost = useMemo(() => {
    const snap = products[activeBaseIdx]?.bulkSnapshot ?? null;
    if (!finishedProduct || !snap) return null;
    return bulkCostPerPiece(
      snap,
      finishedProduct.dosageForm,
      Boolean(products[activeBaseIdx]?.bulkNoInbound),
    );
  }, [finishedProduct, products, activeBaseIdx]);
  // The per-row $/unit readouts call costFromSource on the SAVED line, which
  // never carries the Bulk-tab figure (it is derived, not stored) — so they
  // read it through this, exactly as the totals do via \`inputs\`.
  // Which Bulk tabs this row may read from, and what each one costs. The
  // uid match above stays the default; a row that names a tab wins.
  const bulkTabOptions = products[activeBaseIdx]?.bulkTabs ?? [];
  const defaultBulkTabId =
    products[activeBaseIdx]?.bulkSnapshot?.tabId ?? null;
  const bulkCostByTabId = useMemo(() => {
    const m = new Map<string, number | null>();
    if (!finishedProduct) return m;
    for (const o of bulkTabOptions) {
      m.set(
        o.tabId,
        bulkCostPerPiece(o.snapshot, finishedProduct.dosageForm, o.noInbound),
      );
    }
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finishedProduct, products, activeBaseIdx]);
  /** The bulk cost for ONE row — its chosen tab, else the matched one. */
  const bulkCostOf = (l: BomLine): number | null => {
    const id = l.bulkTabId ?? defaultBulkTabId;
    if (id && bulkCostByTabId.has(id)) return bulkCostByTabId.get(id) ?? null;
    return bulkTabCost;
  };

  const withBulkTabCost = (l: BomLine): BomLine =>
    l.costSource === "Bulk tab"
      ? { ...l, bulkTabCostPerUnit: bulkCostOf(l) }
      : l;

  const [st, setSt] = useState<SavedState>(
    () => productStatesRef.current![0],
  );
  const [saving, setSaving] = useState(false);
  // Scenario tabs — selection and chrome are screen-local; the list lives
  // in st.scenarios and saves with the board. While a scenario is active,
  // `st` IS that scenario's working copy; the Base snapshot waits in
  // baseStashRef until you tab back (or Save, which writes both).
  const [activeScenarioId, setActiveScenarioId] = useState<string | null>(null);
  const [renamingScenarioId, setRenamingScenarioId] = useState<string | null>(null);
  const [hoveredScenarioId, setHoveredScenarioId] = useState<string | null>(null);
  const baseStashRef = useRef<Omit<SavedState, "scenarios"> | null>(null);
  const stripScenarios = (x: SavedState): Omit<SavedState, "scenarios"> => {
    const { scenarios: _drop, ...rest } = x;
    return rest;
  };
  // One-time normalization: pre-scenario saves have no list, and the short
  // -lived qty-only shape ({id,name,qty}) upgrades to a full snapshot of
  // the base with that quantity.
  useEffect(() => {
    setSt((prev) => {
      const list = (prev.scenarios ?? []) as unknown as Array<
        { id: string; name: string; state?: Omit<SavedState, "scenarios">; qty?: number }
      >;
      if (prev.scenarios && list.every((sc) => sc && sc.state)) return prev;
      const { scenarios: _d, ...rest } = prev;
      return {
        ...prev,
        scenarios: list.map((sc) =>
          sc.state
            ? { id: sc.id, name: sc.name, state: sc.state }
            : {
                id: sc.id,
                name: sc.name,
                state: {
                  ...rest,
                  quantityOverride:
                    typeof sc.qty === "number" ? sc.qty : rest.quantityOverride,
                },
              },
        ),
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /** Switch tabs: write the outgoing tab's working copy home, load the
   *  incoming tab's snapshot. The scenarios list rides along untouched. */
  const selectTab = (nextId: string | null) => {
    if (nextId === activeScenarioId) return;
    const cur = stripScenarios(st);
    let scenarios = st.scenarios ?? [];
    if (activeScenarioId === null) {
      baseStashRef.current = cur;
    } else {
      scenarios = scenarios.map((sc) =>
        sc.id === activeScenarioId ? { ...sc, state: cur } : sc,
      );
    }
    if (nextId === null) {
      const base = baseStashRef.current ?? cur;
      // baseName is global chrome (like the scenarios list): the working
      // copy always carries the live name, so it never rolls back to the
      // stash's copy.
      setSt({ ...base, scenarios, baseName: cur.baseName ?? base.baseName });
    } else {
      const target = scenarios.find((sc) => sc.id === nextId);
      if (!target) return;
      setSt({ ...target.state, scenarios, baseName: cur.baseName });
    }
    setActiveScenarioId(nextId);
  };
  const addScenario = () => {
    const id = "sc_" + Math.random().toString(36).slice(2, 9);
    const cur = stripScenarios(st);
    let scenarios = st.scenarios ?? [];
    if (activeScenarioId === null) {
      baseStashRef.current = cur;
    } else {
      scenarios = scenarios.map((sc) =>
        sc.id === activeScenarioId ? { ...sc, state: cur } : sc,
      );
    }
    // A new scenario is a copy of whatever you are looking at — tweak from
    // there rather than starting blank.
    scenarios = [
      ...scenarios,
      { id, name: `Scenario ${scenarios.length + 1}`, state: cur },
    ];
    setSt({ ...cur, scenarios });
    setActiveScenarioId(id);
  };
  const deleteScenario = (id: string) => {
    const scenarios = (st.scenarios ?? []).filter((x) => x.id !== id);
    if (activeScenarioId === id) {
      const base = baseStashRef.current ?? stripScenarios(st);
      setSt({ ...base, scenarios, baseName: st.baseName ?? base.baseName });
      setActiveScenarioId(null);
    } else {
      setSt((p) => ({ ...p, scenarios }));
    }
  };
  /** The active product's COMPLETE bundle — Base in the top-level fields,
   *  the active tab synced into its slot — composed exactly the way save()
   *  persists it. */
  const composeActive = (): SavedState => {
    const cur = stripScenarios(st);
    const scenarios = (st.scenarios ?? []).map((sc) =>
      sc.id === activeScenarioId ? { ...sc, state: cur } : sc,
    );
    return {
      ...(activeScenarioId === null ? cur : (baseStashRef.current ?? cur)),
      scenarios,
      baseName: cur.baseName,
    };
  };
  /** Jump to another product's Base tab (or straight to one of its
   *  scenarios). The outgoing product's bundle is written home first, so
   *  nothing bleeds between products any more than between scenarios. */
  const selectBase = (idx: number, scenarioId: string | null = null) => {
    if (idx === activeBaseIdx) {
      selectTab(scenarioId);
      return;
    }
    const bundles = productStatesRef.current!;
    bundles[activeBaseIdx] = composeActive();
    const next = bundles[idx];
    setActiveBaseIdx(idx);
    if (scenarioId) {
      const target = (next.scenarios ?? []).find((s) => s.id === scenarioId);
      if (target) {
        baseStashRef.current = stripScenarios(next);
        setSt({
          ...target.state,
          scenarios: next.scenarios ?? [],
          baseName: next.baseName,
        });
        setActiveScenarioId(scenarioId);
        return;
      }
    }
    baseStashRef.current = null;
    setSt(next);
    setActiveScenarioId(null);
  };
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [addSlot, setAddSlot] = useState<string>("film");

  // ----------------------------------------------------------------
  // Plant overhead: refresh the DEFAULTS from the shared reference data
  // ----------------------------------------------------------------
  //
  // The rows above came from the constants in lib/overheadCosting.ts, which are
  // a fallback. The live figures live in Supabase (sql/overhead_reference.sql),
  // banded by date so a rent step-up applies itself. Fetch them and swap in.
  //
  // ONLY FOR A JOB THAT HAS NEVER SAVED ITS OWN ROWS. Once a costing has been
  // saved it owns its overhead, and quietly re-pricing someone's saved job
  // because a lease changed is exactly the behaviour a snapshot exists to
  // prevent. `initial.overheadRent` present means this job made that choice.
  // Multi-product: the one-time plant-defaults adoption keys off the FIRST
  // product's saved costing, same as the single-product board always did
  // (other products' bundles get the per-run-day RATES patched separately;
  // their overhead ROWS come from blankState defaults).
  const usingPlantDefaults = useRef(!products[0]?.initial?.overheadRent);
  const [overheadMeta, setOverheadMeta] = useState<{
    asOf: string | null;
    leasePerRunDay: number | null;
    leaseFloorRate: number | null;
    leaseFacilityRate: number | null;
    runDaysPerMonth: number | null;
    /**
     * v75: the rate exploded per suite x pool so the Lease card can show the
     * gummy-style logic chain. Display only — the PRICE stays leasePerRunDay.
     */
    leaseBreakdown: LeaseBreakdownRow[] | null;
    /** v76: indirect payroll per run-day, same contract as the lease. */
    indirectPerRunDay: number | null;
    indirectBreakdown: IndirectBreakdownRow[] | null;
    /** v77: other expenses per run-day. */
    otherPerRunDay: number | null;
    otherBreakdown: OtherBreakdownRow[] | null;
    attention: {
      label: string;
      status: string;
      daysLeft: number | null;
      camEstimated: boolean;
    }[];
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // The key is the DEPARTMENT, not this calculator. Blisters, sachets,
        // pouches and kitting run on the same floor with the same equipment and
        // will ask for the same key — they are not dividing Suite 300 between
        // them, they are each claiming it for the days they run. Five copies of
        // one judgement is what went wrong with the rent rows.
        const res = await fetch("/api/overhead?line=contract_packaging");
        const json = await res.json();
        // reason === "not_migrated" lands here too: the SQL has not been run on
        // this project yet, the constants on screen are correct, say nothing.
        if (cancelled || !json?.ok) return;
        setOverheadMeta({
          asOf: json.asOf ?? null,
          leasePerRunDay: json.lease?.perRunDay ?? null,
          leaseFloorRate: json.lease?.floorRate ?? null,
          leaseFacilityRate: json.lease?.facilityRate ?? null,
          runDaysPerMonth: json.lease?.runDaysPerMonth ?? null,
          leaseBreakdown:
            Array.isArray(json.lease?.breakdown) && json.lease.breakdown.length > 0
              ? (json.lease.breakdown as LeaseBreakdownRow[])
              : null,
          indirectPerRunDay: json.indirectPools?.perRunDay ?? null,
          indirectBreakdown:
            Array.isArray(json.indirectPools?.breakdown) &&
            json.indirectPools.breakdown.length > 0
              ? (json.indirectPools.breakdown as IndirectBreakdownRow[])
              : null,
          otherPerRunDay: json.otherPools?.perRunDay ?? null,
          otherBreakdown:
            Array.isArray(json.otherPools?.breakdown) &&
            json.otherPools.breakdown.length > 0
              ? (json.otherPools.breakdown as OtherBreakdownRow[])
              : null,
          attention: json.attention ?? [],
        });
        // v74.1: the lease RATE is adopted on its own terms, not with the rows.
        // A job saved before the rate existed has overhead rows but no rate, and
        // should pick one up; a job that already carries a rate keeps it.
        setSt((p) => {
          const next = { ...p };
          if (next.leasePerRunDay === null && json.lease?.perRunDay)
            next.leasePerRunDay = json.lease.perRunDay;
          if (next.indirectPerRunDay === null && json.indirectPools?.perRunDay)
            next.indirectPerRunDay = json.indirectPools.perRunDay;
          if (next.otherPerRunDay === null && json.otherPools?.perRunDay)
            next.otherPerRunDay = json.otherPools.perRunDay;
          return next;
        });
        // The OTHER products' bundles wait in the ref and never see the
        // setSt above — adopt the plant rates into any of them still at
        // null, so switching to a second Base tab later doesn't cost
        // against missing overhead rates.
        productStatesRef.current = (productStatesRef.current ?? []).map(
          (b) => ({
            ...b,
            leasePerRunDay: b.leasePerRunDay ?? json.lease?.perRunDay ?? null,
            indirectPerRunDay:
              b.indirectPerRunDay ?? json.indirectPools?.perRunDay ?? null,
            otherPerRunDay:
              b.otherPerRunDay ?? json.otherPools?.perRunDay ?? null,
          }),
        );
        if (!usingPlantDefaults.current) return;
        // Flip the guard BEFORE the state update so a slow response cannot
        // land twice and overwrite an edit made in between.
        usingPlantDefaults.current = false;
        setSt((p) => ({
          ...p,
          overheadRent: json.rent ?? p.overheadRent,
          overheadIndirect: json.indirect ?? p.overheadIndirect,
          overheadOther: json.other ?? p.overheadOther,
        }));
      } catch {
        // Offline, blocked, or the route is missing. The constants already
        // rendered are a complete answer — a costing board that cannot reach
        // the network should still cost.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const set = <K extends keyof SavedState>(k: K, v: SavedState[K]) =>
    setSt((p) => ({ ...p, [k]: v }));


  // ---- Refresh costs from Fishbowl -------------------------------------
  //
  // The picker stores a part's costs on the line when it is picked, so a
  // board reopened months later shows the numbers it was quoted with. That
  // is the right default for a quote and the wrong one the day Fishbowl
  // gains a cost it never had (every last-order cost was null before the
  // 2026-09-20 sync fix). This button is the deliberate way across: pull
  // current costs, show what moved, leave it to Save.
  const [costRefreshing, setCostRefreshing] = useState(false);
  const [costRefreshNote, setCostRefreshNote] = useState<{
    changes: CostRefreshChange[];
    checked: number;
    missing: string[];
    error?: string;
  } | null>(null);

  const refreshFishbowlCostsNow = async () => {
    setCostRefreshing(true);
    setCostRefreshNote(null);
    try {
      const codes = st.bom
        .filter((l) => l.fpCode && !l.customPart)
        .map((l) => l.fpCode as string);
      const rows = await fetchFishbowlCosts(codes);
      const res = refreshBomCosts(st.bom, rows, (line) => Boolean(slotKeyOf(line)?.perBlister));
      setSt((p) => ({ ...p, bom: res.bom }));
      setCostRefreshNote({
        changes: res.changes,
        checked: res.checked,
        missing: res.missing,
      });
    } catch (e) {
      setCostRefreshNote({
        changes: [],
        checked: 0,
        missing: [],
        error: e instanceof Error ? e.message : "Could not reach Fishbowl.",
      });
    } finally {
      setCostRefreshing(false);
    }
  };

  // ---- Default the Fishbowl part on empty rows ----------------------
  // The product's own name (plus the packaging spec's box size and bulk
  // code) identifies its customer-specific parts, so an empty row gets the
  // one part that clearly matches. Only blank rows, only a clear winner,
  // and every default is labelled until a human confirms it. Unsaved until
  // Save, like any other edit.
  const [autoPicked, setAutoPicked] = useState<Record<string, string>>({});
  useEffect(() => {
    let cancelled = false;
    const empty = st.bom.filter(
      (l) => !l.fpCode && !l.customPart && !l.notUsed,
    );
    if (!empty.length) return;
    (async () => {
      const picks = await suggestParts({
        lines: empty.map((l) => ({
          id: l.id,
          slot: l.slot,
          label: slotKeyOf(l)?.label ?? l.name,
          isBulk: slotKeyOf(l)?.key === "bulk",
          suppliedBy: l.suppliedBy === "customer" ? "customer" : "pharmacenter",
        })),
        productName,
        spec,
      });
      const codes = Object.values(picks);
      if (cancelled || !codes.length) return;
      let rows;
      try {
        rows = await fetchFishbowlCosts(codes);
      } catch {
        return;
      }
      if (cancelled) return;
      const applied: Record<string, string> = {};
      setSt((p) => ({
        ...p,
        bom: p.bom.map((l) => {
          const code = picks[l.id];
          // Re-check at apply time: the user may have picked meanwhile.
          if (!code || l.fpCode || l.customPart || !rows.has(code)) return l;
          applied[l.id] = code;
          return refreshBomCosts([{ ...l, fpCode: code }], rows, (l) => Boolean(slotKeyOf(l)?.perBlister)).bom[0];
        }),
      }));
      setAutoPicked((m) => ({ ...m, ...applied, ...picks }));
    })();
    return () => {
      cancelled = true;
    };
    // Once per product tab: re-running on every edit would re-fill a row
    // the user deliberately cleared.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBaseIdx]);

  const setLine = (id: string, patch: Partial<BomLine>) =>
    setSt((p) => ({
      ...p,
      bom: p.bom.map((l) => (l.id === id ? { ...l, ...patch } : l)),
    }));

  /**
   * Add a component the spec did not call for. The spec is a starting point,
   * not a cage — real jobs pick up an extra part after the form is filled in.
   * The id carries a timestamp so a slot can appear twice (two label types,
   * say) without the two rows sharing a key.
   */
  const addLine = (key: string) => {
    const meta = SLOTS.find((s) => s.key === key);
    const slot: PackagingSlot = meta?.slot ?? "other";
    setSt((p) => ({
      ...p,
      bom: [
        ...p.bom,
        {
          id: `added-${key}-${Date.now()}`,
          slot,
          fpCode: null,
          name: meta?.label ?? key,
          // A shared container starts blank so the user states how many
          // units it holds; film and foil count per blister; everything
          // else is one per finished unit.
          qtyPerUnit:
            key === "inner_pack"
              ? p.bottlesPerInnerPack && p.bottlesPerInnerPack > 0
                ? 1 / p.bottlesPerInnerPack
                : null
              : key === "master_box"
                ? p.bottlesPerMasterBox && p.bottlesPerMasterBox > 0
                  ? 1 / p.bottlesPerMasterBox
                  : null
                : meta?.perBlister
                  ? (() => {
                      const y =
                        key === "film"
                          ? p.filmBlistersPerUom
                          : p.liddingBlistersPerUom;
                      const bpu =
                        p.blistersPerUnit && p.blistersPerUnit > 0
                          ? p.blistersPerUnit
                          : 1;
                      return y && y > 0 ? bpu / y : null;
                    })()
                  : 1,
          costPerUnit: null,
          costStatus: "no_cost",
          suppliedBy: suppliedByForDef(meta, spec),
          costSource: meta?.key === "bulk" ? "Manual" : DEFAULT_COST_SOURCE,
          wastePct: meta?.waste ?? DEFAULT_WASTE_PCT[slot],
          manualCostPerUnit: null,
          inventoryCostPerUnit: null,
          lastOrderCostPerUnit: null,
        },
      ],
    }));
  };

  const removeLine = (id: string) =>
    setSt((p) => ({ ...p, bom: p.bom.filter((l) => l.id !== id) }));

  // ---- drag-and-drop row reordering (same pattern as the formula editor's
  // ingredient rows). Order is presentation the user owns: the BOM array's
  // order IS what renders and what saves, so a drop is just a splice.
  // Only the ⋮⋮ HANDLE is draggable — putting `draggable` on the whole row
  // div would fight text selection inside its inputs.
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const reorderLine = (fromId: string, toId: string) =>
    setSt((p) => {
      const bom = [...p.bom];
      const from = bom.findIndex((l) => l.id === fromId);
      const to = bom.findIndex((l) => l.id === toId);
      if (from < 0 || to < 0 || from === to) return p;
      const [moved] = bom.splice(from, 1);
      bom.splice(to, 0, moved);
      return { ...p, bom };
    });

  /**
   * Does this job bundle bottles into inner packs before they go in the case?
   *
   * This single fact changes how the master box is counted, which is why it is
   * derived from the BOM rather than being a separate switch the user could
   * forget to flip. Adding the Inner pack row IS the declaration.
   */
  const hasInnerPack = st.bom.some((l) => l.slot === "inner_pack");

  /**
   * The quantity everything below costs against. The override when one is set,
   * otherwise the workflow's. Resolved once here so no card can be looking at
   * a different number than the card next to it.
   */
  const activeScenario =
    activeScenarioId !== null
      ? (st.scenarios ?? []).find((sc) => sc.id === activeScenarioId) ?? null
      : null;
  // `st` is the working copy of whichever tab is active, so the ordinary
  // derivation is already scenario-aware. Base's quantity comes from the
  // stash while a scenario is on screen (for the Base pill's label).
  const packoutFromForm = (spec?.retailRequired ?? "") === "yes";
  const packoutOn = st.packoutRequired ?? packoutFromForm;
  const bundlingFromForm = (spec?.bundlingRequired ?? "") === "yes";
  const bundlingOn = st.bundlingRequired ?? bundlingFromForm;

  /**
   * Quantity is the OUTERMOST pack this job makes (operator rule,
   * 2026-11-17): bundles when it bundles, retail packs when it only packs
   * out, bare cards when it does neither. That is the number the customer
   * asks for and the number the quote goes out in.
   *
   * The model underneath still runs entirely on FINISHED UNITS, so the
   * conversion happens here, once, and nothing downstream changes. Only
   * bundling moves it -- with packout alone the finished unit already IS
   * the retail pack.
   */
  const outerQty = st.quantityOverride ?? quantity;
  const packsPerBundle =
    bundlingOn && st.bottlesPerInnerPack && st.bottlesPerInnerPack > 0
      ? st.bottlesPerInnerPack
      : 1;
  const qty = outerQty === null ? null : outerQty * packsPerBundle;
  /**
   * What ONE FINISHED UNIT is called. Distinct from outerUnitLabel below:
   * the model counts finished units and the quote counts the outer pack,
   * and on a bundling job those differ by the bundle size. Every card that
   * says "per unit" means this one.
   */
  const unitNoun = bundlingOn
    ? "bundles"
    : packoutOn
      ? "retail packs"
      : "blister cards";
  const unitNounSingular = bundlingOn
    ? "bundle"
    : packoutOn
      ? "retail pack"
      : "blister card";
  /** What one unit of the quoted quantity is called, for labels. */
  const outerUnitLabel = bundlingOn
    ? "bundles"
    : packoutOn
      ? "retail packs"
      : "blister cards";
  /** Every quantity this product's request asked for. Empty on an old
   *  workflow whose rows predate the tier list. */
  const tiers = products[activeBaseIdx]?.quantities ?? [];
  const baseQty =
    activeScenarioId === null
      ? outerQty
      : (baseStashRef.current?.quantityOverride ?? quantity);

  /**
   * The planning line speed: strokes/min x blisters per stroke x (1 - penalty).
   * Display-only here — the model derives it again itself, so the readout and
   * the price can never disagree.
   */
  const effBpm = useMemo(
    () =>
      effectiveBlistersPerMinute({
        strokesPerMinute: st.strokesPerMinute,
        blistersPerStroke: st.blistersPerStroke,
        speedPenaltyPct: st.speedPenaltyPct,
      }),
    [st.strokesPerMinute, st.blistersPerStroke, st.speedPenaltyPct],
  );

  /**
   * Bottles in one master box.
   *
   * WITHOUT an inner pack this is typed directly, as it always has been.
   * WITH one the case is counted in inners, so the bottle figure is the
   * product of the two nestings and becomes a readout rather than an input.
   *
   * Null if any part of the chain is missing. A half-specified nesting must
   * not quietly collapse to "1", which would price a whole case against every
   * single bottle.
   */
  const bottlesPerMasterBoxEffective = useMemo(() => {
    if (!hasInnerPack) {
      const n = st.bottlesPerMasterBox;
      if (!n || n <= 0) return null;
      // On a bundling job the box is the SHIPPER and what goes into it is
      // displays, so its count is bundles per box and the finished units it
      // holds is that times the bundle size.
      //
      // Without this the two nestings collapse: twelve packs per bundle
      // beside twelve "units" per box made one whole master box per
      // display, at $1.04 a bundle instead of $0.0867. The box here holds
      // 12 displays -- 144 retail packs -- and that is a different number
      // from the 12 beside it, however alike they look.
      return packsPerBundle > 1 ? n * packsPerBundle : n;
    }
    const per = st.bottlesPerInnerPack;
    const inners = st.innersPerMasterBox;
    if (!per || per <= 0 || !inners || inners <= 0) return null;
    return per * inners;
  }, [
    hasInnerPack,
    st.bottlesPerMasterBox,
    st.bottlesPerInnerPack,
    st.innersPerMasterBox,
  ]);

  // Both containers are shared across the bottles inside them, so both are
  // derived from the counts above rather than typed as fractions.
  useEffect(() => {
    const perInner = st.bottlesPerInnerPack;
    const perBox = bottlesPerMasterBoxEffective;
    setSt((p) => ({
      ...p,
      bom: p.bom.map((l) => {
        if (l.slot === "master_box")
          return { ...l, qtyPerUnit: perBox ? 1 / perBox : null };
        if (l.slot === "inner_pack")
          return {
            ...l,
            qtyPerUnit: perInner && perInner > 0 ? 1 / perInner : null,
          };
        // Film and lidding: one UOM of web forms `blistersPerUom` blisters,
        // and each finished unit consumes `blistersPerUnit` of them —
        //   qty per unit = blisters per unit / blisters per UOM.
        // Missing yield leaves the line null (blocked), never a guess.
        const def = slotKeyOf(l);
        // Bulk is doses per FINISHED UNIT = doses per card x blistersPerUnit,
        // so
        // it has to move with blistersPerUnit for exactly the reason the film
        // and lidding rows do. Left behind, it under-charges the bulk by the whole carton
        // count and raises no flag, because the row still holds a perfectly
        // plausible number.
        //
        // A null doses-per-blister leaves the row ALONE rather than clearing
        // it: an old scenario state that predates the field would otherwise
        // have its saved bulk quantity wiped the moment it is opened.
        if (def?.key === "bulk") {
          const dps = st.dosesPerBlister;
          if (dps === null || dps === undefined) return l;
          const per = st.blistersPerUnit && st.blistersPerUnit > 0 ? st.blistersPerUnit : 1;
          return { ...l, qtyPerUnit: dps > 0 ? dps * per : null };
        }
        if (def?.perBlister) {
          const yieldPerUom =
            def.key === "film"
              ? st.filmBlistersPerUom
              : st.liddingBlistersPerUom;
          const bpu =
            st.blistersPerUnit && st.blistersPerUnit > 0
              ? st.blistersPerUnit
              : 1;
          return {
            ...l,
            qtyPerUnit:
              yieldPerUom && yieldPerUom > 0 ? bpu / yieldPerUom : null,
          };
        }
        return l;
      }),
    }));
  }, [
    bottlesPerMasterBoxEffective,
    st.bottlesPerInnerPack,
    st.blistersPerUnit,
    st.filmBlistersPerUom,
    st.liddingBlistersPerUom,
    st.dosesPerBlister,
  ]);

  // Packout and bundling follow the packaging form unless this costing
  // overrides them (see SavedState.packoutRequired / bundlingRequired).

  /**
   * Costing inputs for ANY scenario's state, not only the one on screen.
   *
   * This lived inline in a useMemo over `st`, so the board could only ever
   * price what it was displaying — which is why a quote issued from here
   * carried the active scenario alone. Same arithmetic, now callable for a
   * scenario the user is not looking at.
   *
   * Pure: reads nothing but its argument and the props above it.
   */
  function inputsForState(s: SavedState): BlisterCostingInputs {
    const packoutOn = s.packoutRequired ?? packoutFromForm;
    const bundlingOn = s.bundlingRequired ?? bundlingFromForm;
    const outerQty = s.quantityOverride ?? quantity;
    const packsPerBundle =
      bundlingOn && s.bottlesPerInnerPack && s.bottlesPerInnerPack > 0
        ? s.bottlesPerInnerPack
        : 1;
    const q = outerQty === null ? null : outerQty * packsPerBundle;
    return {
      quantity: q,
      // The Bulk-tab cost is derived on read, never stored on the line.
      bom: finishedProduct
        ? s.bom.map((l) =>
            l.costSource === "Bulk tab"
              ? { ...l, bulkTabCostPerUnit: bulkCostOf(l) }
              : l,
          )
        : s.bom,
      labor: {
        strokesPerMinute: s.strokesPerMinute,
        blistersPerStroke: s.blistersPerStroke,
        speedPenaltyPct: s.speedPenaltyPct,
        blistersPerUnit: s.blistersPerUnit,
        packoutSpeed: packoutOn ? s.packoutSpeed : null,
        // Cartoning happens to BUNDLES, not to finished units: by the time
        // it runs, twelve retail packs are already one display. So the
        // speed is typed per bundle and converted to the per-unit rate the
        // model works in -- bundles/min x packs/bundle = packs/min.
        //
        // The conversion is the whole point. Feeding a bundle rate straight
        // in would charge the job for cartoning all 36,000 packs when only
        // 3,000 displays are ever handled: twelve times the hours, and the
        // floor-days and overhead that ride on them.
        cartoningSpeed:
          s.cartoningSpeed !== null && packsPerBundle > 1
            ? s.cartoningSpeed * packsPerBundle
            : s.cartoningSpeed,
        // Bundling is quoted per BUNDLE, like cartoning: "3 a minute" means
        // three displays assembled, not three packs handled. Converted to
        // the per-unit rate the model counts in.
        bundlingSpeed:
          bundlingOn && s.bundlingSpeed !== null && packsPerBundle > 1
            ? s.bundlingSpeed * packsPerBundle
            : bundlingOn
              ? s.bundlingSpeed
              : null,
        setup: {
          hours: s.setupHours,
          leaders: s.setupLeaders,
          operators: s.setupOperators,
        },
        // Every quantity-driven phase passes null hours: the speed-and-crew
        // derivation is the only source, so a stale stored figure can never
        // outrank the inputs the user can actually see.
        line: {
          hours: null,
          leaders: s.prodLeaders,
          operators: s.prodOperators,
        },
        packout: {
          hours: null,
          leaders: s.packoutLeaders,
          operators: s.packoutOperators,
        },
        cartoning: {
          hours: null,
          leaders: s.cartoningLeaders,
          operators: s.cartoningOperators,
        },
        bundling: {
          hours: null,
          leaders: s.bundlingLeaders,
          operators: s.bundlingOperators,
        },
        cleaning: {
          hours: s.cleaningHours,
          leaders: s.cleaningLeaders,
          operators: s.cleaningOperators,
        },
        leaderRate: s.leaderRate,
        operatorRate: s.operatorRate,
        // These were in SavedState and on the Pay Rates card from the start,
        // but never made it into this mapping — so the tax and workers'-comp
        // cells were editable and inert, and every burdened rate quietly used
        // the 8.5 / 4 defaults no matter what was typed. Caught while chasing
        // an unrelated build failure.
        leaderTaxPct: s.leaderTaxPct,
        leaderWcPct: s.leaderWcPct,
        operatorTaxPct: s.operatorTaxPct,
        operatorWcPct: s.operatorWcPct,
      },
      overhead: {
        rentLease: s.overheadRent,
        indirectLabor: s.overheadIndirect,
        other: s.overheadOther,
        workingDaysPerMonth: s.workingDaysPerMonth,
        // v74.1: the SAVED rate wins over the live plant rate, exactly as the
        // saved overhead rows win over the plant defaults. A costing that has
        // been saved was priced against a particular rate and has to keep
        // reproducing it; re-pricing somebody's saved job because a rent band
        // stepped is the thing the snapshot exists to prevent.
        //
        // s.leasePerRunDay is seeded from the fetch on a job that has none, so
        // on a fresh board this is the live rate and on a saved one it is the
        // rate that job was costed with.
        leasePerRunDay: s.leasePerRunDay ?? overheadMeta?.leasePerRunDay ?? null,
        indirectPerRunDay:
          s.indirectPerRunDay ?? overheadMeta?.indirectPerRunDay ?? null,
        otherPerRunDay:
          s.otherPerRunDay ?? overheadMeta?.otherPerRunDay ?? null,
      },
      // Toggled off, the model sees empty lists — the job carries no testing
      // dollars. The typed rows stay in state so switching back on restores
      // them instead of punishing a mis-click with retyping.
      labTesting: s.labTestingEnabled
        ? {
            rawMaterials: s.labTestRm,
            finishedProduct: s.labTestFp,
          }
        : { rawMaterials: [], finishedProduct: [] },
      pricing: {
        marginPct: s.marginPct,
        marginMode: s.marginMode,
        hosCommissionPct: s.hosCommissionPct,
        repCommissionPct: s.repCommissionPct,
      },
    };
  }

  const inputs: BlisterCostingInputs = useMemo(
    () => inputsForState(st),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [st, qty, packoutOn, bundlingOn, finishedProduct, bulkTabCost, quantity],
  );

  const r = useMemo(() => computeBlisterCosting(inputs), [inputs]);

  /**
   * The same result, per the unit being QUOTED.
   *
   * The model works in finished units because that is how materials are
   * consumed -- one blister's film, one carton. The cards are read by
   * someone selling bundles, and a screen that mixes the two is unreadable
   * even when every figure on it is right: "$0.1376 per unit" above
   * "3,000 bundles" invites exactly the wrong multiplication.
   *
   * So every per-unit figure the cards show comes from here, scaled once,
   * rather than from `r`. Job totals (totalCost, totalRevenue, the
   * commissions) are NOT scaled -- they are already whole-job numbers and
   * multiplying them would be a straightforward error.
   *
   * `r` itself stays the source of truth for logic: null checks, the
   * margin solve, and the quote, which does its own conversion.
   */
  const rq = useMemo(() => {
    if (packsPerBundle <= 1) return r;
    const x = (v: number | null) => (v === null ? null : v * packsPerBundle);
    return {
      ...r,
      materialsPerUnit: x(r.materialsPerUnit),
      laborPerUnit: x(r.laborPerUnit),
      overheadPerUnit: x(r.overheadPerUnit),
      labTestingPerUnit: x(r.labTestingPerUnit),
      costPerUnit: x(r.costPerUnit),
      salePerUnit: x(r.salePerUnit),
    };
  }, [r, packsPerBundle]);

  /**
   * The labour matrix, computed once by the model and merely rendered by the
   * five sub-tables below. Null when production cannot be established — no
   * line speed and no typed shift count — in which case the card says so
   * rather than drawing a table full of zeroes.
   */
  const lb = useMemo(
    () => blisterLaborBreakdown(qty, inputs.labor),
    [qty, inputs.labor],
  );

  /**
   * The phases the labour tables DRAW: a station the job does not have
   * (answered No in Considerations) stays in the model at zero hours but
   * goes silent here. Crew inputs are keyed by phase LABEL, so a hidden
   * column cannot shift an edit into its neighbour.
   */
  const shownPhases = useMemo(
    () =>
      lb
        ? lb.phases.filter(
            (p) =>
              (packoutOn || p.label !== "Packout") &&
              (bundlingOn || p.label !== "Bundling"),
          )
        : [],
    [lb, packoutOn, bundlingOn],
  );

  /**
   * How many working days this job occupies the floor.
   *
   * OCCUPANCY hours — setup + cleaning + max(production, kitting) — over an
   * 8-hour day, left FRACTIONAL. Kitting happens alongside the run, not
   * after it, so summing all four phases would charge rent twice for the
   * same afternoon; and overhead is a smooth spread rather than something
   * you buy in whole days, so rounding a 13-hour job up to two would
   * overcharge it by half. Null when there is no labour estimate at all —
   * the same rule as everywhere else.
   */
  const jobDays = useMemo(
    () => (lb === null ? null : lb.occupancyHours / 8),
    [lb],
  );

  /**
   * The lease rate this board is actually pricing at: the one frozen onto the
   * job if it has saved a figure, otherwise today's plant rate. Null means no
   * rate is available and the old share-and-calendar arithmetic still applies.
   */
  const leaseRateEff =
    st.leasePerRunDay ?? overheadMeta?.leasePerRunDay ?? null;
  const leaseRateDriven = leaseRateEff !== null && leaseRateEff > 0;
  /** v76: same for indirect payroll. */
  const indirectRateEff =
    st.indirectPerRunDay ?? overheadMeta?.indirectPerRunDay ?? null;
  const indirectRateDriven = indirectRateEff !== null && indirectRateEff > 0;
  /** v77: and for other expenses — the whole overhead card on one language. */
  const otherRateEff =
    st.otherPerRunDay ?? overheadMeta?.otherPerRunDay ?? null;
  const otherRateDriven = otherRateEff !== null && otherRateEff > 0;

  /**
   * Charged monthly overhead across all three groups.
   *
   * When the lease is rate-driven the share x monthly arithmetic no longer
   * describes what the lease costs this line, so the lease part is restated as
   * the rate x the floor's run-days a month — the monthly rent the rate
   * recovers at full utilisation. Null when the run-day count has not loaded,
   * because a monthly figure that does not multiply out to the job total is
   * worse than a blank.
   */
  const overheadMonthlyCharged = useMemo(() => {
    const rdpm = overheadMeta?.runDaysPerMonth ?? null;
    const part = (
      driven: boolean,
      rate: number | null,
      fallback: number,
    ): number | null =>
      driven ? (rdpm !== null && rdpm > 0 ? (rate as number) * rdpm : null) : fallback;
    const leasePart = part(
      leaseRateDriven, leaseRateEff,
      overheadGroupCharged(st.overheadRent, "lease"),
    );
    const indirectPart = part(
      indirectRateDriven, indirectRateEff,
      overheadGroupCharged(st.overheadIndirect, "labor"),
    );
    const otherPart = part(
      otherRateDriven, otherRateEff,
      overheadGroupCharged(st.overheadOther),
    );
    if (leasePart === null || indirectPart === null || otherPart === null)
      return null;
    return leasePart + indirectPart + otherPart;
  }, [
    st.overheadRent,
    st.overheadIndirect,
    st.overheadOther,
    leaseRateDriven,
    leaseRateEff,
    indirectRateDriven,
    indirectRateEff,
    otherRateDriven,
    otherRateEff,
    overheadMeta?.runDaysPerMonth,
  ]);

  /**
   * What this job absorbs. Mirrors overheadPerUnit() in lib/bottleCosting.ts
   * exactly — lease on run-days, everything else still on calendar days — so
   * the card and the model can never quote different numbers.
   */
  const overheadJobTotal = useMemo(() => {
    const wd = st.workingDaysPerMonth ?? DEFAULT_WORKING_DAYS_PER_MONTH;
    if (jobDays === null || wd <= 0) return null;
    const lease = leaseRateDriven
      ? (leaseRateEff as number) * jobDays
      : (overheadGroupCharged(st.overheadRent, "lease") / wd) * jobDays;
    const indirect = indirectRateDriven
      ? (indirectRateEff as number) * jobDays
      : (overheadGroupCharged(st.overheadIndirect, "labor") / wd) * jobDays;
    const other = otherRateDriven
      ? (otherRateEff as number) * jobDays
      : (overheadGroupCharged(st.overheadOther) / wd) * jobDays;
    return lease + indirect + other;
  }, [
    st.overheadRent,
    st.overheadIndirect,
    st.overheadOther,
    st.workingDaysPerMonth,
    jobDays,
    leaseRateDriven,
    leaseRateEff,
    indirectRateDriven,
    indirectRateEff,
    otherRateDriven,
    otherRateEff,
  ]);


  // ---- Issued quotes -------------------------------------------------
  // A quote issued from this board is a quote that went to a customer, and
  // it was the one kind the workflow never recorded: the popup was opened
  // with saving switched off, so its Save button sat greyed out and there
  // was no way to keep it. Same plumbing the pricing calculator uses.
  const [issuedQuotes, setIssuedQuotes] = useState<IssuedQuoteTab[]>(
    initialIssuedQuotes,
  );
  const issuedQuotesRef = useRef<IssuedQuoteTab[]>(issuedQuotes);
  useEffect(() => {
    issuedQuotesRef.current = issuedQuotes;
  }, [issuedQuotes]);
  const quotePopupRef = useRef<Window | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    function onMessage(event: MessageEvent) {
      const w = quotePopupRef.current;
      // The popup is a Blob URL, so its origin is "null" — identity is the
      // only trustworthy check.
      if (!w || event.source !== w) return;
      const data = event.data as
        | { type: "issued-quotes-save"; tabs: IssuedQuoteTab[] }
        | null;
      if (!data || typeof data !== "object") return;
      if (data.type !== "issued-quotes-save" || !Array.isArray(data.tabs))
        return;
      const cleanTabs: IssuedQuoteTab[] = data.tabs
        .filter(
          (t): t is IssuedQuoteTab =>
            !!t &&
            typeof t === "object" &&
            typeof t.id === "string" &&
            typeof t.label === "string" &&
            typeof t.sheetHtml === "string",
        )
        .map((t) => ({
          id: t.id,
          label: t.label,
          sheetHtml: t.sheetHtml,
          savedAt: t.savedAt || new Date().toISOString(),
        }));
      (async () => {
        try {
          // A partial state is enough: PUT merges shallowly, so this
          // cannot clobber the costing this board is in the middle of.
          const res = await fetch(`/api/workflows/${workflowId}`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            // The scenarios ride along with the versions, so reopening
            // one from the workflow page offers the same choices. Omitted
            // when this board has not issued anything this session —
            // the PUT merges shallowly, so leaving the key out keeps
            // whatever was stored before rather than wiping it.
            body: JSON.stringify({
              state: {
                issuedQuotes: cleanTabs,
                ...(lastScenarioOptionsRef.current.length
                  ? { quoteScenarios: lastScenarioOptionsRef.current }
                  : {}),
              },
            }),
          });
          if (!res.ok) throw new Error(`http_${res.status}`);
          setIssuedQuotes(cleanTabs);
          try {
            w.postMessage({ type: "issued-quotes-saved", ok: true }, "*");
          } catch { /* popup closed */ }
        } catch (err) {
          try {
            w.postMessage(
              {
                type: "issued-quotes-saved",
                ok: false,
                error: err instanceof Error ? err.message : "save_failed",
              },
              "*",
            );
          } catch { /* popup closed */ }
        }
      })();
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflowId]);

  // ---------- Multi-scenario quote ----------
  // One quote, several volumes. Every scenario on this product is priced
  // and handed to the quote window as its own row; only the one you were
  // looking at starts ticked. Which of them the customer actually sees is
  // decided THERE, on the document, where you can see what you are doing.
  const BASE_SCENARIO_KEY = "__base__";
  /** What the last Issue a Quote priced. Read by the save handler, which
   *  was registered once on mount and so cannot see the live state. */
  const lastScenarioOptionsRef = useRef<QuoteScenarioOption[]>([]);
  type ScenarioQuoteRow = {
    key: string;
    name: string;
    qty: number | null;
    sale: number | null;
  };

  /**
   * Base + this product's scenarios, each run through the model on its own
   * state. composeActive() reconciles the saved scenarios with the live
   * edits in `st`, so the quote and the board cannot disagree.
   *
   * Not a memo: it is called once, when a quote is issued.
   */
  const priceScenarios = (): ScenarioQuoteRow[] => {
    const bundle = composeActive();
    const states: { key: string; name: string; state: SavedState }[] = [
      {
        key: BASE_SCENARIO_KEY,
        name: bundle.baseName || "Base",
        state: { ...(bundle as SavedState), scenarios: [] },
      },
      ...(bundle.scenarios ?? []).map((sc) => ({
        key: sc.id,
        name: sc.name || "Scenario",
        state: { ...(sc.state as SavedState), scenarios: [] },
      })),
    ];
    return states.map((x) => {
      // Blister prices ONE blister card; the quote is in whatever outer
      // unit is being sold, so the quantity is the outer figure and the
      // price scales by the packs inside it -- the same arithmetic the
      // single-scenario quote has always done.
      const sBundlingOn = x.state.bundlingRequired ?? bundlingFromForm;
      const sPacks =
        sBundlingOn &&
        x.state.bottlesPerInnerPack &&
        x.state.bottlesPerInnerPack > 0
          ? x.state.bottlesPerInnerPack
          : 1;
      const res = computeBlisterCosting(inputsForState(x.state));
      return {
        key: x.key,
        name: x.name,
        qty: x.state.quantityOverride ?? quantity,
        sale: res.salePerUnit === null ? null : res.salePerUnit * sPacks,
      };
    });
  };

  /**
   * A quote row's description. Scenario names are internal shorthand —
   * "Scenario 2" tells a customer nothing — so a default name is dropped
   * and the rows are told apart by their quantity, which is exactly what a
   * volume break is. A renamed scenario was named on purpose, so it rides
   * along.
   */
  const quoteRowDescription = (name: string) => {
    const n = (name || "").trim();
    if (!n || n === "Base" || /^Scenario \d+$/.test(n)) return productName;
    const prod = (productName || "").trim();
    if (!prod) return n;
    // These boards get used with a scenario per PRODUCT, renamed to the
    // product it prices. Joining the two then prints the same words twice
    // ("Vitamin A 5,000 IU — Vitamin A 5,000 IU"), so when one contains
    // the other the fuller of the two is the description.
    if (prod.includes(n) || n.includes(prod)) {
      return prod.length >= n.length ? prod : n;
    }
    return `${prod} — ${n}`;
  };

  /**
   * Issue a Quote — one line item per scenario being quoted: the one on
   * screen starts ticked, the rest are on the sheet ready to be ticked on.
   *
   * Refuses when there is no price. Issuing a quote with a blank or zero
   * price is exactly the silent-wrong-number failure the whole model is
   * built to prevent, and it would go out to a customer.
   */
  const issueQuote = useCallback(() => {
    // Every scenario that HAS a price goes onto the sheet. One with no
    // price or no quantity is left off rather than shown at zero — the
    // same rule the totals follow.
    const activeKey = activeScenarioId ?? BASE_SCENARIO_KEY;
    const rows = priceScenarios().filter(
      (x) => x.sale !== null && x.qty !== null && x.qty > 0,
    );
    if (!rows.some((x) => x.key === activeKey)) {
      window.alert(
        r.costPerUnit === null
          ? "No price yet — the costing is incomplete. Resolve the flagged component lines and enter the line speeds first."
          : "No price yet — enter a margin percentage.",
      );
      return;
    }
    // The pills read "<name> — <qty>", and the chooser should read the
    // same. It is normal for several scenarios to share a name and differ
    // only by volume (the same product at 5,000 and at 10,000), and the
    // sheet's chooser keys on this string — so a bare name would collapse
    // nine scenarios into four tick boxes pointing at the wrong rows. A
    // collision that survives even the quantity gets a counter.
    const seenLabels = new Map<string, number>();
    const labelled = rows.map((x) => {
      const base = `${x.name} — ${Math.round(x.qty!).toLocaleString("en-US")}`;
      const n = (seenLabels.get(base) ?? 0) + 1;
      seenLabels.set(base, n);
      return { ...x, label: n === 1 ? base : `${base} (${n})` };
    });
    lastScenarioOptionsRef.current = labelled.map((x) => ({
      name: x.label,
      description: quoteRowDescription(x.name),
      quantity: x.qty!,
      unitPrice: x.sale!,
    }));
    const lineItems: QuoteLineItem[] = labelled.map((x, idx) => ({
      itemRef: `ITEM ${idx + 1}`,
      description: quoteRowDescription(x.name),
      quantity: x.qty!,
      unitPrice: x.sale!,
      scenarioName: x.label,
      // The scenario you were looking at is the quote; the rest are
      // there to be ticked on.
      selected: x.key === activeKey,
    }));
    const backUrl =
      typeof window !== "undefined"
        ? `${window.location.origin}/workflow/${workflowId}`
        : null;
    const html = buildQuoteHtml({
      customerName,
      customerAddress,
      customerContact,
      customerEmail,
      workflowLabel: quoteNumber,
      preparerName: "",
      preparerEmail: "",
      lineItems,
      scenarioOptions: lastScenarioOptionsRef.current,
      // Volumes of one job, not items bought together.
      rowsAreAlternatives: true,
      backUrl,
      backLabel: `Back to workflow (${quoteNumber})`,
      initialTabs: issuedQuotesRef.current,
      issuingNew: true,
      saveEnabled: !!workflowId,
      quoteKind: finishedProduct
        ? "Finished Product Quote"
        : "Contract Packaging Quote (Blisters)",
    });
    const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    const w = window.open(url, "_blank");
    quotePopupRef.current = w;
    if (!w) {
      window.alert(
        "Couldn't open the quote window — please allow popups for this site and try again.",
      );
      URL.revokeObjectURL(url);
      return;
    }
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }, [
    r,
    productName,
    qty,
    workflowId,
    customerName,
    quoteNumber,
    customerAddress,
    customerContact,
    customerEmail,
    finishedProduct,
    st,
    activeScenarioId,
    quantity,
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ]);

  /**
   * Same endpoint the pricing calculator and gummy formula save through.
   *
   * This sends ONLY the bottleCosting key and relies on the API to merge it
   * into the existing state. That merge is real as of the 2026-08-29 fix in
   * api/workflows/[id]/route.ts — before that the API REPLACED the state
   * column, and this exact call wiped Q0016's customer, products and
   * packaging spec. If you ever copy this pattern to a new board, make sure
   * the endpoint still merges.
   */
  const save = useCallback(async () => {
    setSaving(true);
    try {
      // The saved shape ALWAYS carries Base in the top-level fields.
      // While a scenario is on screen, `st` is that scenario's working
      // copy — so sync it into its slot and restore Base from the stash
      // before persisting. Saving from any tab saves every tab.
      const cur = stripScenarios(st);
      const scenarios = (st.scenarios ?? []).map((sc) =>
        sc.id === activeScenarioId ? { ...sc, state: cur } : sc,
      );
      const payload: SavedState = {
        ...(activeScenarioId === null ? cur : (baseStashRef.current ?? cur)),
        scenarios,
        // The working copy always carries the live Base name (it is global
        // chrome, like the scenarios list) — the stash's copy may be stale
        // if Base was renamed while a scenario was on screen.
        baseName: cur.baseName,
      };
      // Save persists EVERY product's bundle, not just the one on screen:
      // blisterCosting keeps its historical meaning (first product) so every
      // existing reader still works, and products 2..n ride in
      // blisterCostingMore, index-aligned with state.products[1..].
      const bundles = [...(productStatesRef.current ?? [payload])];
      bundles[activeBaseIdx] = payload;
      productStatesRef.current = bundles;
      const res = await fetch(`/api/workflows/${workflowId}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          state: {
            blisterCosting: bundles[0],
            blisterCostingMore: bundles.slice(1),
          },
        }),
      });
      if (res.ok) setSavedAt(new Date().toLocaleTimeString());
    } finally {
      setSaving(false);
    }
  }, [st, workflowId, activeScenarioId, activeBaseIdx]);

  // ---- price <-> margin back-solving --------------------------------
  // The margin % stays the single stored truth. Typing a price, or pressing
  // "Set to break-even", solves the margin that produces that price under
  // the current mode and writes THAT — so every readout (profit, operating
  // margin, banner) follows from one number, never from two that can drift.
  const commissionRate =
    ((st.hosCommissionPct ?? 0) + (st.repCommissionPct ?? 0)) / 100;
  const marginFromPrice = (p: number): number | null => {
    if (r.costPerUnit === null || !(p > 0)) return null;
    let m: number;
    if (st.marginMode === "markup") {
      const denom = r.costPerUnit + p * commissionRate;
      if (denom <= 0) return null;
      m = (p / denom - 1) * 100;
    } else {
      m = (1 - commissionRate - r.costPerUnit / p) * 100;
    }
    // 4 decimal places of percent keeps the typed price round-tripping to
    // within a hundredth of a cent without storing noise.
    return Math.round(m * 10000) / 10000;
  };
  // The price at which this job's operating profit per run-day exactly meets
  // the plant break-even: P·qty·(1−c) − cost = BREAKEVEN × days.
  const breakEvenPrice: number | null =
    r.totalCost !== null &&
    qty &&
    qty > 0 &&
    jobDays !== null &&
    jobDays > 0 &&
    1 - commissionRate > 0
      ? (BREAKEVEN_OP_PROFIT_PER_RUN_DAY * jobDays + r.totalCost) /
        (qty * (1 - commissionRate))
      : null;

  // -- Print / Save PDF ------------------------------------------------
  // Same pattern as the formula editor (its v72): the browser names a saved
  // PDF after document.title, so swap in "Q0016 - <product> - Bottle
  // Costing" for the duration of the print and restore after.
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    if (!printing) return;
    const prevTitle = document.title;
    document.title = [quoteNumber, productName || "Blister Costing", "Costing"]
      .filter(Boolean)
      .join(" - ");
    const t = window.setTimeout(() => {
      window.print();
      window.setTimeout(() => {
        setPrinting(false);
        document.title = prevTitle;
      }, 300);
    }, 120);
    return () => {
      window.clearTimeout(t);
      document.title = prevTitle;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [printing]);

  const pctOf = (v: number) =>
    r.costPerUnit && r.costPerUnit > 0 ? (
      <span style={{ fontSize: 12, fontWeight: 600, opacity: 0.65 }}>
        {"  "}
        {((v / r.costPerUnit) * 100).toFixed(1)}%
      </span>
    ) : null;

  return (
    <div
      className="bc-print-root"
      style={{ display: "flex", flexDirection: "column", gap: 14 }}
    >
      <OverheadFeedWarning line="contract_packaging" />
      {/* Page geometry + footer margin boxes. Interpolated at render time
          because the @bottom-center identity strip carries the quote number
          and product; quotes/backslashes/newlines are stripped so the value
          cannot break out of the CSS string (same guard as the formula
          editor's printFooterIdentity). Kept as a joined array — NOT a
          template literal — per the #348/#349 backtick rule. */}
      <style>
        {[
          "@media print {",
          "  @page {",
          "    size: letter;",
          "    margin: 18.5mm 10mm 22mm 10mm;",
          '    @bottom-right { content: "Page " counter(page) " of " counter(pages); font-size: 9pt; color: #000; font-family: sans-serif; text-align: right; padding-right: 5mm; }',
          '    @bottom-center { content: "' +
            [quoteNumber, customerName, productName]
              .filter(Boolean)
              .join("  \u00B7  ")
              .replace(/["\\\r\n]/g, " ") +
            '"; font-size: 9pt; color: #000; font-family: sans-serif; text-align: center; }',
          "  }",
          "  @page :first { margin-top: 12mm; }",
          "}",
        ].join("\n")}
      </style>

      {/* Letterhead — page 1 only, in-flow, exactly the formula sheet's
          shape: centered document title, uppercase letterspaced subtitle
          naming the sheet, then one wrapping meta row above a 1.5px rule. */}
      <div
        className="bc-print-only bc-print-header"
        style={{
          marginBottom: 14,
          paddingBottom: 8,
          borderBottom: "1.5px solid #0f4a56",
        }}
      >
        <div style={{ textAlign: "center" }}>
          <div
            style={{
              fontSize: 18,
              fontWeight: 800,
              color: "#0f4a56",
              letterSpacing: "-0.01em",
              lineHeight: 1.1,
            }}
          >
            Blister Costing Sheet
          </div>
          <div
            style={{
              marginTop: 2,
              fontSize: 11,
              fontWeight: 600,
              color: "#4a5c60",
              letterSpacing: "0.06em",
              textTransform: "uppercase",
            }}
          >
            Costing
          </div>
        </div>
        <div
          style={{
            marginTop: 29,
            display: "flex",
            gap: 18,
            flexWrap: "wrap",
            fontSize: 11,
            color: "#333",
          }}
        >
          <span>
            <strong style={{ color: "#0f4a56" }}>Quote</strong> {quoteNumber}
          </span>
          <span>
            <strong style={{ color: "#0f4a56" }}>Customer</strong>{" "}
            {customerName || "—"}
          </span>
          <span>
            <strong style={{ color: "#0f4a56" }}>Product</strong>{" "}
            {productName || "—"}
          </span>
          <span>
            <strong style={{ color: "#0f4a56" }}>QTY</strong>{" "}
            {qty !== null && qty > 0 ? qty.toLocaleString("en-US") : "—"}{" "}
            units
          </span>
          <span suppressHydrationWarning>
            <strong style={{ color: "#0f4a56" }}>Printed</strong>{" "}
            {new Date().toLocaleDateString("en-US", {
              month: "short",
              day: "numeric",
              year: "numeric",
            })}
          </span>
        </div>
      </div>
      {/* ---------- Scenario tabs ---------- */}
      {/* What-if quantities, same pills as the gummy Costing tab: Base is
          the workflow / override figure, each scenario re-runs the whole
          board at its own qty. Right-click renames, hover × deletes. The
          strip is chrome — hidden on print. */}
      <div
        className="bc-noprint"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
          marginBottom: 14,
        }}
      >
        <span
          style={{
            fontSize: 11,
            fontWeight: 700,
            letterSpacing: "0.09em",
            textTransform: "uppercase",
            color: "var(--ink-3, #8a9498)",
          }}
        >
          Scenarios
        </span>
        {(() => {
          const pillStyle = (active: boolean): React.CSSProperties => ({
            padding: "6px 14px",
            borderRadius: 999,
            border: `1px solid ${active ? "var(--teal-700, #1d6c7b)" : "var(--line, #e3dcc9)"}`,
            background: active
              ? "var(--teal-700, #1d6c7b)"
              : "var(--paper, #fffdf8)",
            color: active ? "#fff" : "var(--teal-900, #0f4a56)",
            fontSize: 12,
            fontWeight: 700,
            cursor: "pointer",
          });
          // One group per product: its Base pill (named after the product
          // when the workflow has several) followed by that product's own
          // scenarios. The active product renders live values from `st`;
          // the rest read their composed bundles out of productStatesRef.
          const bundles = productStatesRef.current!;
          const renameInputStyle: React.CSSProperties = {
            width: 140,
            fontSize: 12,
            fontWeight: 700,
            borderRadius: 999,
            padding: "6px 14px",
            border: "1px solid var(--teal-700, #1d6c7b)",
          };
          return (
            <>
              {products.map((prod, i) => {
                const isActiveProduct = i === activeBaseIdx;
                const bundle = isActiveProduct ? null : bundles[i];
                // On a multi-product board the default label is the PRODUCT
                // name — a literal "Base" (blankState's default, or an old
                // single-product save) counts as "never renamed" there,
                // because three pills all reading "Base" identify nothing.
                const rawName = isActiveProduct
                  ? st.baseName
                  : bundle?.baseName;
                const bName =
                  products.length > 1
                    ? (rawName && rawName !== "Base" ? rawName : prod.name)
                    : rawName || "Base";
                const bQty = isActiveProduct
                  ? baseQty
                  : (bundle?.quantityOverride ?? prod.quantity);
                const scList = isActiveProduct
                  ? (st.scenarios ?? [])
                  : (bundle?.scenarios ?? []);
                const renameKey = `__base__${i}`;
                return (
                  <Fragment key={`prod-${i}`}>
                    {i > 0 ? (
                      <span
                        aria-hidden="true"
                        style={{
                          width: 1,
                          height: 20,
                          background: "var(--line, #e3dcc9)",
                          margin: "0 4px",
                        }}
                      />
                    ) : null}
                    {renamingScenarioId === renameKey ? (
                      <input
                        autoFocus
                        type="text"
                        defaultValue={bName}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === "Escape")
                            (e.target as HTMLInputElement).blur();
                        }}
                        onBlur={(e) => {
                          const name = e.target.value.trim();
                          if (name) {
                            if (isActiveProduct) set("baseName", name);
                            else {
                              bundles[i] = { ...bundles[i], baseName: name };
                              forcePillRefresh((v) => v + 1);
                            }
                          }
                          setRenamingScenarioId(null);
                        }}
                        style={renameInputStyle}
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => selectBase(i)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setRenamingScenarioId(renameKey);
                        }}
                        title="Right-click to rename"
                        style={pillStyle(
                          isActiveProduct && activeScenarioId === null,
                        )}
                      >
                        {bName} —{" "}
                        {bQty !== null && bQty !== undefined
                          ? Math.round(bQty).toLocaleString("en-US")
                          : "—"}
                      </button>
                    )}
                    {scList.map((sc) => {
                      const active =
                        isActiveProduct && activeScenarioId === sc.id;
                      if (renamingScenarioId === sc.id) {
                        return (
                          <input
                            key={sc.id}
                            autoFocus
                            type="text"
                            defaultValue={sc.name}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === "Escape")
                                (e.target as HTMLInputElement).blur();
                            }}
                            onBlur={(e) => {
                              const name = e.target.value.trim();
                              if (name) {
                                if (isActiveProduct)
                                  set(
                                    "scenarios",
                                    (st.scenarios ?? []).map((x) =>
                                      x.id === sc.id ? { ...x, name } : x,
                                    ),
                                  );
                                else {
                                  bundles[i] = {
                                    ...bundles[i],
                                    scenarios: (bundles[i].scenarios ?? []).map(
                                      (x) =>
                                        x.id === sc.id ? { ...x, name } : x,
                                    ),
                                  };
                                  forcePillRefresh((v) => v + 1);
                                }
                              }
                              setRenamingScenarioId(null);
                            }}
                            style={renameInputStyle}
                          />
                        );
                      }
                      return (
                        <button
                          key={sc.id}
                          type="button"
                          onClick={() => selectBase(i, sc.id)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setRenamingScenarioId(sc.id);
                          }}
                          onMouseEnter={() => setHoveredScenarioId(sc.id)}
                          onMouseLeave={() => setHoveredScenarioId(null)}
                          title="Right-click to rename"
                          style={pillStyle(active)}
                        >
                          {sc.name || "Scenario"} —{" "}
                          {(() => {
                            const q = active
                              ? qty
                              : (sc.state?.quantityOverride ?? prod.quantity);
                            return q !== null && q !== undefined
                              ? Math.round(q).toLocaleString("en-US")
                              : "—";
                          })()}
                          {(
                            <span
                              role="button"
                              aria-label="Delete scenario"
                              onClick={(e) => {
                                e.stopPropagation();
                                if (isActiveProduct) deleteScenario(sc.id);
                                else {
                                  bundles[i] = {
                                    ...bundles[i],
                                    scenarios: (
                                      bundles[i].scenarios ?? []
                                    ).filter((x) => x.id !== sc.id),
                                  };
                                  forcePillRefresh((v) => v + 1);
                                }
                                setHoveredScenarioId(null);
                              }}
                              style={{
                                marginLeft: 8,
                                fontWeight: 700,
                                // Revealed, not inserted. Appearing on
                                // hover used to WIDEN the pill under the
                                // cursor; on a strip that has wrapped onto
                                // several rows that bumps the pointer off
                                // the pill, the icons vanish again and the
                                // row flickers instead of letting you
                                // click ×. The space is always reserved.
                                opacity: hoveredScenarioId === sc.id ? 0.75 : 0,
                                pointerEvents:
                                  hoveredScenarioId === sc.id ? "auto" : "none",
                              }}
                            >
                              ×
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </Fragment>
                );
              })}
            </>
          );
        })()}
        <button
          type="button"
          onClick={addScenario}
          style={{
            padding: "6px 12px",
            borderRadius: 999,
            border: "1px dashed var(--line, #e3dcc9)",
            background: "transparent",
            color: "var(--teal-700, #1d6c7b)",
            fontSize: 12,
            fontWeight: 700,
            cursor: "pointer",
          }}
        >
          + Scenario
        </button>
      </div>
      {/* ---------- Considerations ---------- */}
      <div className="bc-card" style={shell}>
        <div style={band}>Considerations</div>
        {/* Extra row gap: the form-driven Yes/No captions hang below their
            selects, out of flow, and need the space between rows. */}
        <div style={{ ...metricGrid, rowGap: 24, paddingBottom: 22 }}>
          {/* Editable, because the quantity on the request is often a
              placeholder and a costing is where you test alternatives. It
              writes to quantityOverride, NOT back to the workflow — what the
              customer asked for is a fact, and trying 24,000 here must not
              quietly rewrite it. Blank restores the workflow's figure. */}
          <ParamBlock
            label={`QTY (${outerUnitLabel})`}
            nowrap
          >
            {/* Text input, not type=number, so the thousands separator can
                render: 12,000 reads as twelve thousand at a glance where
                12000 has to be counted. Digits only; commas are chrome. */}
            {/* Hung, not in flow: this caption only appears while a
                scenario is open, so in flow it would lift the QTY cell a
                line above the rest of the row the moment you opened one —
                and leave it level again when you went back to Base, which
                is how a layout bug hides. Ellipsis rather than wrap: a
                scenario can be named anything, and a long one must not run
                into the column beside it. */}
            <FieldNote
              note={
                activeScenario ? (
                  <span
                    style={{
                      display: "block",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      color: "var(--teal-700, #1d6c7b)",
                      fontWeight: 600,
                    }}
                  >
                    editing “{activeScenario.name}”
                  </span>
                ) : null
              }
            >
            <input
              inputMode="numeric"
              // outerQty, not qty. This box writes quantityOverride, which
              // IS the outer count -- showing the derived finished units in
              // it meant every keystroke was re-multiplied by the bundle
              // size: type 3,000 and read back 36,000, type again and get
              // 432,000. The derived figure has its own read-only block.
              value={outerQty?.toLocaleString("en-US") ?? ""}
              placeholder="required"
              onChange={(e) => {
                const digits = e.target.value.replace(/[^0-9]/g, "");
                const v = digits === "" ? null : Number(digits);
                // st is the active tab's working copy, so this lands on
                // the scenario when one is open and on Base otherwise.
                set("quantityOverride", v === quantity ? null : v);
              }}
              style={numInput}
            />
            </FieldNote>
          </ParamBlock>
          {/* ORDER. Each question comes after the answer that decides
              whether to ask it, and the groups run quantity -> what a pack
              IS -> what goes in a blister -> the machine -> the web -> the
              hand stations. Anything added here goes after its gate, not
              before it: a field that asks how many blisters are in a
              secondary pack is unanswerable until you know there is one. */}

          {/* Pack structure. These two answers decide what QTY above counts,
              so they are asked before anything that depends on them. */}
          <ParamBlock label="Secondary packaging (packout)?">
            <FormYesNo
              on={packoutOn}
              fromForm={packoutFromForm}
              overridden={st.packoutRequired !== null}
              onChange={(v) => set("packoutRequired", v)}
            />
          </ParamBlock>
          {/* Only asked when there IS secondary packaging. Without it a bare
              blister card IS the finished unit, so the answer can only be 1 and a
              field that can only hold one value is noise.

              The guard also tests the stored value, and that is the load-
              bearing half: hiding a count that is NOT 1 would leave a number
              nobody can see driving the price. A costing whose packout was
              overridden off here, or whose form answer changed after it was
              saved, keeps the field on screen with a note saying so. Hiding
              is therefore incapable of moving a total — it only ever happens
              when the value is already the 1 the model would use anyway.

              packoutOn, not the raw form answer, so overriding packout ON
              here reveals the field rather than stranding it. */}
          {packoutOn || (st.blistersPerUnit ?? 1) !== 1 ? (
            <ParamBlock
              label={
                packoutOn ? "Blisters / secondary pack" : "Blisters / finished unit"
              }
              nowrap
            >
              <FieldNote
                tone="warn"
                wrap
                note={
                  !packoutOn ? "No secondary packaging — should this be 1?" : null
                }
              >
                <NumField
                  value={st.blistersPerUnit}
                  onChange={(v) => set("blistersPerUnit", v)}
                  placeholder="1"
                />
              </FieldNote>
            </ParamBlock>
          ) : null}
          <ParamBlock label="Bundling?">
            <FormYesNo
              on={bundlingOn}
              fromForm={bundlingFromForm}
              overridden={st.bundlingRequired !== null}
              onChange={(v) => set("bundlingRequired", v)}
            />
          </ParamBlock>
          {/* Secondary packs per bundle. The same number the inner-pack row
              in Material Costs edits -- one piece of state, asked in both
              places, because it is two different questions to the same
              person: "how many go in a display" while sizing the job, and
              "how many does this box hold" while picking the box.

              It is also the divisor between what is quoted and what is
              made, so it belongs where the quantity is. Without it a
              bundling job's QTY and its finished-unit count are the same
              number, which is the twelve-fold error on Q0080. */}
          {bundlingOn ? (
            <ParamBlock label="Secondary packs / bundle" nowrap>
              <FieldNote
                tone="warn"
                wrap
                note={
                  !st.bottlesPerInnerPack || st.bottlesPerInnerPack <= 0
                    ? "Required — the quantity above is bundles."
                    : null
                }
              >
                <NumField
                  value={st.bottlesPerInnerPack}
                  onChange={(v) => set("bottlesPerInnerPack", v)}
                  placeholder="required"
                />
              </FieldNote>
            </ParamBlock>
          ) : null}
          {/* What the quantity above actually comes to in the units the model
              runs on. Only shown when the two differ -- with no bundling the
              quoted pack IS the finished unit and a second identical number
              would just be noise. Read-only in the Line speed style: derived,
              never typed. */}
          {bundlingOn && packsPerBundle > 1 ? (
            <ParamBlock label="Finished units (derived)">
              <div
                style={{
                  ...numInput,
                  border: "1px dashed var(--line, #cfc7b4)",
                  background: "transparent",
                  color: "var(--teal-900, #0f4a56)",
                  fontWeight: 700,
                  textAlign: "right",
                  fontVariantNumeric: "tabular-nums",
                  height: 33,
                  boxSizing: "border-box",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "flex-end",
                }}
              >
                {qty !== null ? qty.toLocaleString("en-US") : "—"}
              </div>
            </ParamBlock>
          ) : null}
          {/* How many doses go in ONE blister card — the packaging form's
              "Count (doses per card)". Together with the field above this is what the
              Bulk row is priced on; neither number alone says how much bulk
              a finished unit holds. */}
          <ParamBlock
            label="Doses / blister"
            nowrap
            hint="Doses in one blister card. Bulk quantity = this x blisters per finished unit."
          >
            <NumField
              value={st.dosesPerBlister}
              onChange={(v) => set("dosesPerBlister", v)}
              placeholder="required"
            />
          </ParamBlock>

          {/* The machine. */}
          <ParamBlock label="Strokes / minute" nowrap>
            <NumField
              value={st.strokesPerMinute}
              onChange={(v) => set("strokesPerMinute", v)}
              placeholder="required"
            />
          </ParamBlock>
          <ParamBlock label="Blisters / stroke" nowrap>
            <NumField
              value={st.blistersPerStroke}
              onChange={(v) => set("blistersPerStroke", v)}
              placeholder="required"
            />
          </ParamBlock>
          {/* The nameplate speed is a promise the floor never keeps — film
              splices, reel changes, jams. 20% off is the house planning
              figure; editable because a well-behaved format earns some back. */}
          <ParamBlock label="Speed penalty %" nowrap>
            <NumField
              value={st.speedPenaltyPct}
              onChange={(v) => set("speedPenaltyPct", v)}
              placeholder="20"
            />
          </ParamBlock>
          <ParamBlock label="Line speed (blisters / minute)">
            {/* Boxed like the inputs around it, so the derived figure sits on
                the same baseline instead of floating — but visibly read-only:
                dashed border, muted paper. */}
            <div
              style={{
                ...numInput,
                border: "1px dashed var(--line, #cfc7b4)",
                background: "transparent",
                color: "var(--teal-900, #0f4a56)",
                fontWeight: 700,
                textAlign: "right",
                fontVariantNumeric: "tabular-nums",
                // Same 33px box as the inputs beside it, so the row's bottom
                // edges line up.
                height: 33,
                boxSizing: "border-box",
                display: "flex",
                alignItems: "center",
                justifyContent: "flex-end",
              }}
            >
              {effBpm !== null
                ? effBpm.toLocaleString("en-US", { maximumFractionDigits: 1 })
                : "—"}
            </div>
          </ParamBlock>
          {/* Web yields: Fishbowl prices film and foil per UOM (a roll, a kg,
              a foot — whatever the part is stocked in), and these convert
              that price to per-blister. Required before the film and foil
              lines can price: a roll price multiplied by a blister count is
              exactly the plausible-looking nonsense this board refuses. */}
          <ParamBlock label="Film yield (blisters / UOM)">
            <NumField
              value={st.filmBlistersPerUom}
              onChange={(v) => set("filmBlistersPerUom", v)}
              placeholder="required"
            />
          </ParamBlock>
          <ParamBlock label="Lidding yield (blisters / UOM)">
            <NumField
              value={st.liddingBlistersPerUom}
              onChange={(v) => set("liddingBlistersPerUom", v)}
              placeholder="required"
            />
          </ParamBlock>

          {/* The hand stations, in the order the floor does them: pack out
              into the retail pack, bundle those into a display, carton the
              displays. Not alphabetical and not gated-first -- a rep
              reading down this card is walking the job.

              Per PERSON, unlike the line speed: two people pack twice as
              fast, whereas the line runs at its own pace whoever is
              watching it.

              No `nowrap` on these three: the labels are the longest on the
              board and a forced single line overflows a 200px grid track
              straight into the neighbouring label. Wrapping to two lines is
              the fix, not smaller words — "units / min / person" is the unit
              and it stays. */}
          {/* "Units" was ambiguous the moment QTY started counting bundles:
              on a job like Q0080 the card speaks in displays at the top and
              this speed meant retail packs, with nothing saying which.
              Packout is what MAKES the retail pack, so name it. */}
          {packoutOn && (
            <ParamBlock label="Packout speed (retail packs / min / person)">
              <NumField
                value={st.packoutSpeed}
                onChange={(v) => set("packoutSpeed", v)}
                placeholder="required"
              />
            </ParamBlock>
          )}
          {bundlingOn && (
            <ParamBlock
              label={
                packsPerBundle > 1
                  ? "Bundling speed (bundles / min / person)"
                  : "Bundling speed (units / min / person)"
              }
            >
              <NumField
                value={st.bundlingSpeed}
                onChange={(v) => set("bundlingSpeed", v)}
                placeholder="required"
              />
            </ParamBlock>
          )}
          <ParamBlock
            label={
              packsPerBundle > 1
                ? "Cartoning speed (bundles / min / person)"
                : "Cartoning speed (units / min / person)"
            }
          >
            <NumField
              value={st.cartoningSpeed}
              onChange={(v) => set("cartoningSpeed", v)}
            />
          </ParamBlock>
          {/* What the request actually asked for, measured against what this
              tab is pricing.

              Most quotes ask for several quantities at once, which is the
              whole reason scenarios exist. This row used to compare against
              quantities[0] alone and call every other tier a departure from
              the request — so on a five-tier quote it cried wolf on four
              perfectly ordinary scenarios, which is how a row that should
              catch a typo gets ignored.

              Three cases, and each earns its wording:
                · several tiers, this one is one of them → say which. Calm,
                  and it is the only place the board admits the other tiers
                  exist at all, so it shows even on Base.
                · several tiers, this one is none of them → flag it, and
                  list what was asked for.
                · one tier only → the old behaviour, which was right there:
                  any departure is worth showing. */}
          {(() => {
            const onTier = qty !== null && tiers.includes(qty);
            if (tiers.length > 1) {
              const idx = onTier ? tiers.indexOf(qty as number) + 1 : 0;
              return (
                <ParamBlock label={onTier ? "Requested tier" : "Qty not requested"} nowrap>
                  <ReadOnly>
                    <span
                      title={`Requested: ${tiers
                        .map((t) => t.toLocaleString("en-US"))
                        .join(" \u00b7 ")}`}
                      style={{
                        fontSize: 13,
                        fontWeight: 600,
                        opacity: onTier ? 0.7 : 1,
                        color: onTier ? undefined : "#8a5a00",
                        display: "block",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {onTier
                        ? `${idx} of ${tiers.length}`
                        : `asked for ${tiers
                            .map((t) => t.toLocaleString("en-US"))
                            .join(" \u00b7 ")}`}
                    </span>
                  </ReadOnly>
                </ParamBlock>
              );
            }
            if (st.quantityOverride !== null && st.quantityOverride !== quantity) {
              return (
                <ParamBlock label="Workflow qty" nowrap>
                  <ReadOnly>
                    <span style={{ fontSize: 13, fontWeight: 600, opacity: 0.7 }}>
                      {quantity ? quantity.toLocaleString("en-US") : "\u2014"}
                    </span>
                  </ReadOnly>
                </ParamBlock>
              );
            }
            return null;
          })()}
          {/* Master-box and inner-pack counts used to live here too. They are
              typed on their own rows in Material Costs, where the part being
              counted is right next to the count — so a second copy up here was
              a second place for the same number to be edited. */}
        </div>
      </div>

      {/* ---------- Bill of materials ---------- */}
      <div style={shell} className="bc-materials bc-card">
        <div
          style={{
            ...band,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <span>Material Costs</span>
          {/* Screen-only: a print sheet is a record of what was quoted, and
              a button that would change the figures has no place on it. */}
          <button
            type="button"
            className="bc-noprint"
            onClick={refreshFishbowlCostsNow}
            disabled={costRefreshing}
            title="Re-read every picked part's inventory and last-order cost from Fishbowl. Nothing is saved until you press Save."
            style={{
              font: "inherit",
              fontSize: 11,
              letterSpacing: "0.04em",
              padding: "4px 10px",
              borderRadius: 6,
              border: "1px solid var(--teal-700, #1d6c7b)",
              background: "#fff",
              color: "var(--teal-700, #1d6c7b)",
              cursor: costRefreshing ? "wait" : "pointer",
              opacity: costRefreshing ? 0.6 : 1,
              whiteSpace: "nowrap",
            }}
          >
            {costRefreshing ? "Refreshing…" : "Refresh costs from Fishbowl"}
          </button>
        </div>
        {costRefreshNote && (
          <div
            className="bc-noprint"
            style={{
              padding: "8px 16px",
              fontSize: 12.5,
              lineHeight: 1.5,
              borderBottom: "1px solid var(--line, #e3dcc9)",
              background: costRefreshNote.error ? "#fdf1ef" : "#f4f8f0",
              color: costRefreshNote.error
                ? "#a3281f"
                : "var(--ink-2, #4a4438)",
            }}
          >
            {costRefreshNote.error ? (
              <>Could not refresh: {costRefreshNote.error}</>
            ) : costRefreshNote.changes.length === 0 ? (
              <>
                {costRefreshNote.checked} Fishbowl line
                {costRefreshNote.checked === 1 ? "" : "s"} checked — every cost
                already matches Fishbowl.
              </>
            ) : (
              <>
                <strong>
                  {costRefreshNote.changes.length} cost
                  {costRefreshNote.changes.length === 1 ? "" : "s"} updated
                </strong>{" "}
                of {costRefreshNote.checked} line
                {costRefreshNote.checked === 1 ? "" : "s"} checked — press Save
                to keep them.
                <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                  {costRefreshNote.changes.map((c, i) => (
                    <li key={`${c.fpCode}-${c.field}-${i}`}>
                      {c.fpCode} {c.field}:{" "}
                      {c.before === null ? "—" : money(c.before)} →{" "}
                      {c.after === null ? "—" : money(c.after)}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {costRefreshNote.missing.length > 0 && (
              <div style={{ marginTop: 4, color: "#a3281f" }}>
                Not found in Fishbowl (left untouched):{" "}
                {costRefreshNote.missing.join(", ")}
              </div>
            )}
          </div>
        )}
        <div style={{ padding: 14, display: "grid", gap: 10 }}>
          {/* Column headers — six columns is too many to read unlabelled. */}
          <div
            className="bc-mat-row bc-mat-head"
            style={{
              display: "grid",
              gridTemplateColumns: MATERIALS_COLUMNS,
              gap: 8,
              fontSize: 11,
              fontWeight: 700,
              textTransform: "uppercase",
              letterSpacing: "0.04em",
              color: "var(--ink-3, #7b7364)",
              paddingBottom: 2,
              borderBottom: "1px solid var(--line, #e3dcc9)",
            }}
          >
            <div>Component</div>
            <div>Fishbowl part</div>
            <div>Supplied by</div>
            <div>Cost source</div>
            <div style={{ textAlign: "right", whiteSpace: "nowrap" }}>
              Waste %
            </div>
            <div style={{ textAlign: "right" }}>$ / {unitNounSingular}</div>
          </div>
          {st.bom.map((line) => {
            const slotLabel =
              slotKeyOf(line)?.label ??
              SLOTS.find((s) => s.slot === line.slot)?.label ??
              line.slot;
            const issue = r.issues.find((i) => i.lineId === line.id);
            return (
              <div
                key={line.id}
                className="bc-mat-row"
                onDragOver={(e) => {
                  // preventDefault is what marks this a valid drop target —
                  // without it onDrop never fires.
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (dropTargetId !== line.id) setDropTargetId(line.id);
                }}
                onDragLeave={(e) => {
                  // Only clear the hint when the pointer truly leaves the
                  // row, not when it moves between the row's own children.
                  const next = e.relatedTarget as Node | null;
                  if (next && e.currentTarget.contains(next)) return;
                  if (dropTargetId === line.id) setDropTargetId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const fromId = e.dataTransfer.getData("text/plain");
                  setDraggingId(null);
                  setDropTargetId(null);
                  if (fromId && fromId !== line.id) reorderLine(fromId, line.id);
                }}
                style={{
                  display: "grid",
                  gridTemplateColumns: MATERIALS_COLUMNS,
                  gap: 8,
                  alignItems: "start",
                  opacity:
                    draggingId === line.id ? 0.4 : line.notUsed ? 0.55 : 1,
                  borderTop:
                    dropTargetId === line.id && draggingId !== line.id
                      ? "2px solid var(--teal-700, #1d6c7b)"
                      : "2px solid transparent",
                }}
              >
                <div
                  style={{
                    fontSize: 12.5,
                    fontWeight: 700,
                    textTransform: "uppercase",
                    letterSpacing: "0.04em",
                    color: "var(--teal-700, #1d6c7b)",
                    paddingTop: 9,
                  }}
                >
                  {/* The one draggable element on the row. Hidden on print
                      via bc-noprint — a reorder affordance is chrome, not
                      costing. */}
                  <span
                    className="bc-noprint"
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData("text/plain", line.id);
                      e.dataTransfer.effectAllowed = "move";
                      setDraggingId(line.id);
                    }}
                    onDragEnd={() => {
                      setDraggingId(null);
                      setDropTargetId(null);
                    }}
                    title="Drag to reorder"
                    aria-label="Drag to reorder"
                    style={{
                      display: "inline-block",
                      marginRight: 6,
                      fontSize: 13,
                      lineHeight: 1,
                      color: "var(--ink-3, #8a9498)",
                      cursor: "grab",
                      userSelect: "none",
                      opacity: draggingId === line.id ? 0.9 : 0.35,
                    }}
                  >
                    ⋮⋮
                  </span>
                  {slotLabel}
                  {/* The liner has no row of its own (it arrives in the cap),
                      so the spec's answer is surfaced here — otherwise the
                      requirement would simply disappear from the costing and
                      someone could pick a cap with the wrong liner. */}
                  {line.slot === "closure" && LINER_LABEL[spec?.closureLiner ?? ""] && (
                    <div
                      style={{
                        fontSize: 11,
                        fontWeight: 500,
                        textTransform: "none",
                        letterSpacing: 0,
                        color: "var(--ink-3, #7b7364)",
                        marginTop: 2,
                      }}
                    >
                      liner: {LINER_LABEL[spec?.closureLiner ?? ""]}
                    </div>
                  )}
                  {/* A component shared across several bottles — the master box
                      being the usual one. Shown as the ratio a human would say
                      out loud rather than the 0.08333 the arithmetic needs. */}
                  {/* Shown whenever a component is shared across bottles, and
                      ALWAYS for the master box — otherwise a spec with no
                      units-per-box would render no caption and leave nowhere
                      to type the number. */}
                  {/* Film and foil are excluded: their fraction comes from
                      the web yield in Considerations, and offering a second
                      place to type the same ratio is how two numbers learn
                      to disagree. They get a read-only caption below. */}
                  {!slotKeyOf(line)?.perBlister &&
                    (line.slot === "master_box" ||
                    line.slot === "inner_pack" ||
                    (line.qtyPerUnit !== null &&
                      line.qtyPerUnit > 0 &&
                      line.qtyPerUnit < 1)) && (
                      <div
                        style={{
                          fontSize: 11,
                          fontWeight: 500,
                          textTransform: "none",
                          letterSpacing: 0,
                          color: "var(--ink-3, #7b7364)",
                          marginTop: 3,
                          display: "flex",
                          alignItems: "center",
                          gap: 3,
                        }}
                      >
                        {line.slot !== "master_box" &&
                          line.slot !== "inner_pack" &&
                          "1 per"}
                        <input
                          type="number"
                          min={1}
                          step="1"
                          placeholder="?"
                          value={
                            // The master box counts INNERS when the job has
                            // them, so it must show the number that was typed
                            // rather than 1/qtyPerUnit — which is bottles, and
                            // would put 72 in a box the user called 12 inners.
                            line.slot === "master_box" && hasInnerPack
                              ? (st.innersPerMasterBox ?? "")
                              : // Same reason on a bundling job: the box counts
                                // BUNDLES and qtyPerUnit is per finished unit,
                                // so 1/qtyPerUnit is 144 where the user typed
                                // 12. Showing it put the derived figure back in
                                // the box that writes the raw one, and every
                                // keystroke multiplied again.
                                line.slot === "master_box" &&
                                  packsPerBundle > 1
                                ? (st.bottlesPerMasterBox ?? "")
                                : line.qtyPerUnit !== null &&
                                    line.qtyPerUnit > 0
                                  ? Math.round(1 / line.qtyPerUnit)
                                  : ""
                          }
                          onFocus={(e) => {
                            // Chrome does not select a number input's contents
                            // synchronously on focus, so a keystroke prepends
                            // to the existing digits instead of replacing them
                            // — typing 24 over 12 gave 124. Deferring a frame
                            // is the workaround already proven in #206.
                            const el = e.currentTarget;
                            setTimeout(() => {
                              try {
                                el.select();
                              } catch {}
                            }, 0);
                          }}
                          onChange={(e) => {
                            const n = Number(e.target.value);
                            const per =
                              Number.isFinite(n) && n > 0 ? n : null;
                            // The master box has ONE source of truth —
                            // bottlesPerMasterBox, seeded from the packaging
                            // form and shown in Considerations. Write there and
                            // let the existing effect derive qtyPerUnit, rather
                            // than setting the row directly and ending up with
                            // two fields that can disagree.
                            if (line.slot === "master_box") {
                              // With inners in play the case is counted in
                              // inners, so the number typed here belongs to a
                              // different field. Writing it to bottlesPer-
                              // MasterBox would leave a stale bottle count
                              // sitting behind the derived one.
                              set(
                                hasInnerPack
                                  ? "innersPerMasterBox"
                                  : "bottlesPerMasterBox",
                                per,
                              );
                            } else if (line.slot === "inner_pack") {
                              set("bottlesPerInnerPack", per);
                            } else {
                              setLine(line.id, {
                                qtyPerUnit: per ? 1 / per : null,
                              });
                            }
                          }}
                          style={{
                            width: 44,
                            padding: "1px 4px",
                            border: "1px solid var(--line, #e3dcc9)",
                            borderRadius: 4,
                            fontSize: 11,
                            fontWeight: 600,
                            textAlign: "right",
                            color: "var(--teal-900, #0f4a56)",
                            background: "#fff",
                          }}
                        />
                        {line.slot === "master_box"
                          ? hasInnerPack
                            ? "inner packs per box"
                            : packsPerBundle > 1
                              ? "bundles per box"
                              : "units per box"
                          : line.slot === "inner_pack"
                            ? "units per inner pack"
                            : "units"}
                        {/* The derived bottle count, which used to sit in
                            Considerations. With two levels of nesting the
                            product is not obvious at a glance, and this is
                            the one place it can be checked against the two
                            numbers that produced it. */}
                        {line.slot === "master_box" &&
                          hasInnerPack &&
                          bottlesPerMasterBoxEffective !== null && (
                            <span style={{ opacity: 0.8 }}>
                              {" · "}
                              {bottlesPerMasterBoxEffective.toLocaleString(
                                "en-US",
                              )}{" "}
                              units
                            </span>
                          )}
                      </div>
                    )}
                  {/* Film and foil: read-only, because the ratio is DERIVED
                      from the web yield typed in Considerations — the one
                      place that number lives. */}
                  {(() => {
                    const def = slotKeyOf(line);
                    if (!def?.perBlister) return null;
                    const y =
                      def.key === "film"
                        ? st.filmBlistersPerUom
                        : st.liddingBlistersPerUom;
                    return (
                      <div
                        style={{
                          fontSize: 11,
                          fontWeight: 500,
                          textTransform: "none",
                          letterSpacing: 0,
                          color: "var(--ink-3, #7b7364)",
                          marginTop: 2,
                        }}
                      >
                        {y && y > 0
                          ? `yield: ${y.toLocaleString("en-US")} blisters / UOM`
                          : "needs a web yield — see Considerations"}
                      </div>
                    );
                  })()}
                  {/* Bulk is DERIVED from the two Considerations fields, so
                      it is shown here rather than typed — a second place to
                      enter the same number is how two numbers learn to
                      disagree, the same rule the film and lidding rows follow. */}
                  {slotKeyOf(line)?.key === "bulk" && !line.notUsed && (
                    <div
                      style={{
                        fontSize: 11,
                        fontWeight: 500,
                        textTransform: "none",
                        letterSpacing: 0,
                        color: "var(--ink-3, #7b7364)",
                        marginTop: 2,
                      }}
                    >
                      {line.qtyPerUnit !== null && line.qtyPerUnit > 0 ? (
                        <>
                          {line.qtyPerUnit.toLocaleString("en-US", {
                            maximumFractionDigits: 2,
                          })}{" "}
                          doses per unit
                          {/* The x-times breakdown only earns its place
                              when there is a multiplier to explain. With one
                              blister per unit the doses-per-unit figure IS the
                              doses-per-blister figure, and "x 1" is noise. */}
                          {st.dosesPerBlister &&
                          st.dosesPerBlister > 0 &&
                          (st.blistersPerUnit ?? 1) > 1 ? (
                            <span style={{ opacity: 0.8 }}>
                              {" \u00b7 "}
                              {st.dosesPerBlister.toLocaleString("en-US", {
                                maximumFractionDigits: 2,
                              })}{" "}
                              per blister ×{" "}
                              {(st.blistersPerUnit && st.blistersPerUnit > 0
                                ? st.blistersPerUnit
                                : 1
                              ).toLocaleString("en-US")}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <span style={{ fontStyle: "italic" }}>
                          set “Doses / blister” in Considerations
                        </span>
                      )}
                    </div>
                  )}
                  {/* Safety seal: an editable per-unit COUNT — 2 seals per
                      unit. Unlike the shared containers this is a straight
                      multiplier, so it writes qtyPerUnit directly rather
                      than 1/n. Seeded from the packaging form. */}
                  {slotKeyOf(line)?.key === "safety_seal" &&
                    !line.notUsed && (
                    <div
                      style={{
                        fontSize: 11,
                        fontWeight: 500,
                        textTransform: "none",
                        letterSpacing: 0,
                        color: "var(--ink-3, #7b7364)",
                        marginTop: 2,
                        display: "flex",
                        alignItems: "center",
                        gap: 4,
                      }}
                    >
                      <input
                        type="number"
                        min={1}
                        step={1}
                        value={
                          line.qtyPerUnit !== null && line.qtyPerUnit > 0
                            ? Math.round(line.qtyPerUnit)
                            : ""
                        }
                        onFocus={(e) => {
                          const el = e.currentTarget;
                          setTimeout(() => {
                            try {
                              el.select();
                            } catch {}
                          }, 0);
                        }}
                        onChange={(e) => {
                          const n = Number(e.target.value);
                          setLine(line.id, {
                            qtyPerUnit:
                              Number.isFinite(n) && n > 0 ? Math.round(n) : null,
                          });
                        }}
                        style={{
                          width: 44,
                          padding: "1px 4px",
                          border: "1px solid var(--line, #e3dcc9)",
                          borderRadius: 4,
                          fontSize: 11,
                          fontWeight: 600,
                          textAlign: "right",
                          color: "var(--teal-900, #0f4a56)",
                          background: "#fff",
                        }}
                      />
                      seals per unit
                    </div>
                  )}
                </div>
                <div>
                  {line.notUsed ? (
                    <div
                      style={{
                        padding: "7px 9px",
                        border: "1px dashed var(--line, #e3dcc9)",
                        borderRadius: 6,
                        fontSize: 14,
                        color: "var(--ink-3, #7b7364)",
                        fontStyle: "italic",
                      }}
                    >
                      Not used on this job
                    </div>
                  ) : (
                    <ComponentPicker
                      slot={
                        slotKeyOf(line)?.key === "bulk" ? "bulk" : line.slot
                      }
                      bulkTabs={finishedProduct ? bulkTabOptions : []}
                      activeBulkTabId={line.bulkTabId ?? defaultBulkTabId}
                      bulkTabCostOf={(id) => bulkCostByTabId.get(id) ?? null}
                      onPickBulkTab={(t) => {
                        // Picking from THIS box always renames the row.
                        //
                        // The small select under Cost source preserves a
                        // hand-picked part, and rightly so: it is a
                        // cost-routing control and the part is not what you
                        // went there to change. This box is the opposite —
                        // it is where you say what the row IS, so choosing a
                        // bulk here is a statement about identity. Leaving a
                        // typed "Women' Mood Bulk" on a row now priced from
                        // the Saffron tab is exactly the silent disagreement
                        // the rest of this board exists to prevent.
                        setLine(line.id, {
                          costSource: "Bulk tab",
                          bulkTabId: t.tabId,
                          ...(t.partFpCode
                            ? {
                                fpCode: t.partFpCode,
                                name: t.partName ?? t.partFpCode,
                                customPart: false,
                              }
                            : {
                                // The tab names no Fishbowl part, so the
                                // tab's own label is the truest name the row
                                // can carry.
                                fpCode: null,
                                customPart: true,
                                name: t.label,
                              }),
                        });
                      }}
                      slotKey={slotKeyOf(line)?.key}
                      current={line}
                      spec={spec}
                      onPick={(opt) => {
                        // Film and foil are priced PER UOM OF WEB (a roll, a
                        // kg) — the view flags those parts uom_unresolved
                        // because it cannot convert them to eaches, but on a
                        // web row the yield in Considerations IS the
                        // conversion. So the raw per-purchase-unit figures
                        // become the row's costs, and the status clears:
                        // qty (bpu ÷ yield) × cost-per-UOM prices correctly.
                        const web = Boolean(slotKeyOf(line)?.perBlister);
                        const rawInv =
                          opt?.inventory_cost_per_purchase_unit ?? null;
                        const webPriced =
                          web &&
                          opt?.cost_status === "uom_unresolved" &&
                          rawInv !== null;
                        setLine(line.id, {
                          fpCode: opt?.fp_code ?? null,
                          name: opt?.name ?? slotLabel,
                          // Clearing or choosing a real part both end any
                          // custom description that was here before.
                          customPart: false,
                          costPerUnit: webPriced
                            ? rawInv
                            : (opt?.effective_cost_per_unit ?? null),
                          // Both Fishbowl figures are stored so the source
                          // picker can switch between them without a refetch.
                          inventoryCostPerUnit: webPriced
                            ? rawInv
                            : (opt?.effective_cost_per_unit ?? null),
                          lastOrderCostPerUnit: webPriced
                            ? (opt?.last_order_cost_per_purchase_unit ?? null)
                            : (opt?.last_order_cost_per_unit ?? null),
                          costStatus: webPriced
                            ? "ok"
                            : (opt?.cost_status ?? "no_cost"),
                          zeroCostConfirmed: false,
                        });
                      }}
                      onCustom={(text) =>
                        setLine(line.id, {
                          fpCode: null,
                          customPart: true,
                          name: text,
                          // Manual is the only source that can price this, so
                          // set it rather than leaving the user on a Fishbowl
                          // source that will never resolve. Any stale Fishbowl
                          // figures from a previously picked part are wiped —
                          // keeping them would let the old part's price hide
                          // behind the new part's name.
                          costSource: "Manual",
                          // …but RENAMING an already-typed part is a
                          // correction, not a new part: its manual price
                          // survives the edit. Only switching from a Fishbowl
                          // part starts the price blank.
                          manualCostPerUnit: line.customPart
                            ? line.manualCostPerUnit
                            : null,
                          costPerUnit: null,
                          inventoryCostPerUnit: null,
                          lastOrderCostPerUnit: null,
                          costStatus: "no_cost",
                          zeroCostConfirmed: false,
                        })
                      }
                    />
                  )}
                  {line.fpCode && autoPicked[line.id] === line.fpCode && (
                    <div
                      className="bc-noprint"
                      style={{
                        marginTop: 3,
                        fontSize: 11,
                        color: "var(--teal-700, #1d6c7b)",
                      }}
                    >
                      Auto-matched from the product — confirm or change
                    </div>
                  )}
                  {/* Remove replaces the old "Not used" checkbox: now that the
                      spec generates the list, a row that does not belong should
                      simply not be here. Anything removed can be added back
                      from the picker below. */}
                  <button
                    type="button"
                    onClick={() => removeLine(line.id)}
                    title="Remove this component from the costing"
                    style={{
                      marginTop: 5,
                      padding: 0,
                      border: "none",
                      background: "none",
                      fontSize: 12,
                      color: "#8b2f2f",
                      cursor: "pointer",
                      textDecoration: "underline",
                    }}
                  >
                    Remove
                  </button>
                  {/* The #358 gate. A PharmaCenter $0 does not count until a
                      human says it is genuinely free. */}
                  {!line.notUsed &&
                    line.suppliedBy === "pharmacenter" &&
                    costFromSource(withBulkTabCost(line)) === 0 && (
                    <label
                      style={{
                        display: "flex",
                        gap: 6,
                        alignItems: "center",
                        marginTop: 6,
                        fontSize: 12.5,
                        color: "#8a5a00",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={!!line.zeroCostConfirmed}
                        onChange={(e) =>
                          setLine(line.id, {
                            zeroCostConfirmed: e.target.checked,
                          })
                        }
                      />
                      $0 from this source — confirm the part is genuinely free
                    </label>
                  )}
                  {issue && issue.reason !== "zero_unconfirmed" && (
                    <div
                      style={{ marginTop: 5, fontSize: 12, color: "#a3281f" }}
                    >
                      {issue.message}
                    </div>
                  )}
                </div>
                {/* Supplied by — defaults from the packaging form, but the
                    human can override. This is what decides whether the line
                    costs anything, so it sits before the money columns. */}
                <div style={{ paddingTop: 4 }}>
                  <select
                    value={line.suppliedBy}
                    disabled={line.notUsed}
                    onChange={(e) =>
                      setLine(line.id, {
                        suppliedBy: e.target.value as SuppliedBy,
                      })
                    }
                    style={{
                      width: "100%",
                      padding: "6px 6px",
                      border: "1px solid var(--line, #e3dcc9)",
                      borderRadius: 6,
                      fontSize: 12,
                      background: "#fff",
                    }}
                  >
                    <option value="pharmacenter">PharmaCenter</option>
                    <option value="customer">Customer</option>
                  </select>
                  {suppliedByFromSpec(line.slot, spec) !== line.suppliedBy && (
                    <div
                      className="bc-noprint"
                      style={{
                        marginTop: 3,
                        fontSize: 11,
                        color: "#8a5a00",
                      }}
                    >
                      Changed from the spec
                    </div>
                  )}
                </div>

                {/* Cost source — same four options as the gummy Costing tab.
                    Hidden when the customer supplies it: there is no cost to
                    source, and offering the choice would imply otherwise. */}
                <div style={{ paddingTop: 4 }}>
                  {line.notUsed || line.suppliedBy === "customer" ? (
                    <div
                      style={{
                        paddingTop: 5,
                        fontSize: 12,
                        color: "var(--ink-3, #7b7364)",
                        fontStyle: "italic",
                      }}
                    >
                      {line.notUsed ? "—" : "No cost to PC"}
                    </div>
                  ) : (
                    <>
                      <select
                        value={line.costSource}
                        onChange={(e) =>
                          setLine(line.id, {
                            costSource: e.target.value as CostSource,
                          })
                        }
                        style={{
                          width: "100%",
                          padding: "6px 6px",
                          border: "1px solid var(--line, #e3dcc9)",
                          borderRadius: 6,
                          fontSize: 12,
                          background: "#fff",
                        }}
                      >
                        {(finishedProduct && slotKeyOf(line)?.key === "bulk"
                          ? [...COST_SOURCES, "Bulk tab" as CostSource]
                          : COST_SOURCES
                        ).map((s) => (
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </select>
                      {line.costSource === "Bulk tab" && (
                        <div
                          style={{
                            marginTop: 4,
                            fontSize: 11,
                            color: "var(--ink-3, #7b7364)",
                          }}
                        >
                          {bulkCostOf(line) !== null
                            ? `${money(bulkCostOf(line)! * 1000, 2)} / 1,000 doses`
                            : "Not priced on that Bulk tab yet"}
                        </div>
                      )}
                      {/* Which Bulk tab. Only worth asking once there is
                          more than one to choose from — a single-bulk
                          quote has exactly one right answer and a select
                          with one option is just clutter. */}
                      {line.costSource === "Bulk tab" &&
                      bulkTabOptions.length > 1 ? (
                        <select
                          value={line.bulkTabId ?? defaultBulkTabId ?? ""}
                          onChange={(e) => {
                            const next = e.target.value || null;
                            const opt = bulkTabOptions.find(
                              (o) => o.tabId === next,
                            );
                            // The part follows the tab — but only when the
                            // row is still carrying an auto-filled part (or
                            // none). A part someone picked by hand stays.
                            const autoFilled =
                              !line.customPart &&
                              (!line.fpCode ||
                                bulkTabOptions.some(
                                  (o) => o.partFpCode === line.fpCode,
                                ));
                            setLine(line.id, {
                              bulkTabId: next,
                              ...(autoFilled && opt?.partFpCode
                                ? {
                                    fpCode: opt.partFpCode,
                                    name: opt.partName ?? opt.partFpCode,
                                  }
                                : {}),
                            });
                          }}
                          title="Which Bulk tab this row prices from"
                          style={{
                            width: "100%",
                            marginTop: 4,
                            padding: "4px 6px",
                            border: "1px solid var(--line, #e3dcc9)",
                            borderRadius: 6,
                            fontSize: 11,
                            background: "#fff",
                          }}
                        >
                          {bulkTabOptions.map((o) => (
                            <option key={o.tabId} value={o.tabId}>
                              {o.label}
                              {o.tabId === defaultBulkTabId ? " (matched)" : ""}
                            </option>
                          ))}
                        </select>
                      ) : null}
                      {line.costSource === "Manual" && (
                        <div style={{ marginTop: 4 }}>
                          <NumField
                            value={
                              slotKeyOf(line)?.key === "bulk"
                                ? line.manualCostPerUnit !== null &&
                                  line.manualCostPerUnit !== undefined
                                  ? line.manualCostPerUnit * 1000
                                  : null
                                : line.manualCostPerUnit ?? null
                            }
                            onChange={(v) =>
                              setLine(line.id, {
                                // Bulk is bought per 1,000 doses (house
                                // rule) — the box takes the per-M price
                                // and stores it ÷1,000. See bottle board.
                                manualCostPerUnit:
                                  slotKeyOf(line)?.key === "bulk"
                                    ? v === null
                                      ? null
                                      : v / 1000
                                    : v,
                              })
                            }
                            placeholder={
                              slotKeyOf(line)?.key === "bulk"
                                ? "$ / 1,000 doses"
                                : "$ / each"
                            }
                          />
                        </div>
                      )}
                    </>
                  )}
                </div>

                {/* Waste % — the scrap rate for THIS component.
                    Per-line because the rates differ by an order of magnitude:
                    a label web changeover throws away hundreds, a bottle
                    almost never gets lost. Blank means none is claimed.
                    Hidden when the customer supplies it or the slot is unused,
                    for the same reason the cost source is: we buy none of it,
                    so there is nothing of ours to scrap. */}
                <div style={{ paddingTop: 4 }}>
                  {line.notUsed || line.suppliedBy === "customer" ? (
                    <div
                      style={{
                        paddingTop: 5,
                        textAlign: "right",
                        fontSize: 12,
                        color: "var(--ink-3, #7b7364)",
                        fontStyle: "italic",
                      }}
                    >
                      —
                    </div>
                  ) : (
                    <input
                      type="number"
                      min={0}
                      max={99}
                      step="0.5"
                      placeholder="0"
                      value={line.wastePct ?? ""}
                      onFocus={(e) => {
                        // #206 again — deferred a frame or the first keystroke
                        // prepends instead of replacing.
                        const el = e.currentTarget;
                        setTimeout(() => {
                          try {
                            el.select();
                          } catch {}
                        }, 0);
                      }}
                      onChange={(e) => {
                        const raw = e.target.value;
                        if (raw === "")
                          return setLine(line.id, { wastePct: null });
                        const n = Number(raw);
                        // Out-of-range is STORED, not clamped. Clamping 150
                        // to 99 would silently invent a rate nobody typed;
                        // storing it lets resolveLine refuse the line and say
                        // why, which is the behaviour everywhere else here.
                        setLine(line.id, {
                          wastePct: Number.isFinite(n) ? n : null,
                        });
                      }}
                      style={{
                        width: "100%",
                        padding: "6px 6px",
                        border: "1px solid var(--line, #e3dcc9)",
                        borderRadius: 6,
                        fontSize: 12,
                        textAlign: "right",
                        background: "#fff",
                      }}
                    />
                  )}
                </div>

                {/* The $/each actually in play, per the chosen source — not
                    whatever Fishbowl's inventory column happens to hold. If
                    this showed the inventory figure while the line was set to
                    Last Order, the displayed number and the number in the
                    total would disagree, which is worse than showing nothing. */}
                {/* What this line actually contributes to ONE BOTTLE —
                    i.e. the unit price already divided by how many bottles
                    share it. A master box at $3.30 for 12 bottles shows
                    $0.2750 here, which is the number that lands in the
                    total; the undivided price is kept as a caption so the
                    buyer can still sanity-check what a box costs. */}
                <div style={{ textAlign: "right", paddingTop: 8 }}>
                  <ReadOnly>
                    {line.notUsed
                      ? "—"
                      : line.suppliedBy === "customer"
                        ? money(0, st.displayDec)
                        : (() => {
                            const c = costFromSource(withBulkTabCost(line));
                            const q = line.qtyPerUnit;
                            // Mirrors resolveLine's final expression exactly,
                            // waste included, so the column and the total can
                            // never tell different stories.
                            const w = wasteFactor(line);
                            if (c === null || q === null || w === null)
                              return "—";
                            // Scaled to the quoted unit like every other
                            // figure on the card -- the column heading says
                            // so, and a header in one unit over values in
                            // another is the mix this change exists to end.
                            return money(
                              q * c * w * packsPerBundle,
                              st.displayDec,
                            );
                          })()}
                  </ReadOnly>
                  {/* Show the working, not just the answer. The figure above
                      can now be moved by two separate divisors — how many
                      bottles share the part, and how many we scrap — and a
                      caption that named neither would leave the user unable
                      to tell why $3.30 became $0.29. */}
                  {!line.notUsed &&
                    line.suppliedBy === "pharmacenter" &&
                    costFromSource(withBulkTabCost(line)) !== null &&
                    (() => {
                      const c = costFromSource(withBulkTabCost(line)) as number;
                      const w =
                        typeof line.wastePct === "number" &&
                        Number.isFinite(line.wastePct)
                          ? line.wastePct
                          : null;
                      const parts: string[] = [];
                      if (line.qtyPerUnit !== null && line.qtyPerUnit !== 1)
                        // Web rows are priced per UOM of web, not per each —
                        // saying "each" there would misname the yield math.
                        parts.push(
                          money(c) +
                            (slotKeyOf(line)?.perBlister ? " / UOM" : " each"),
                        );
                      if (w !== null && w > 0 && w < 100)
                        parts.push("incl. " + w + "% waste");
                      if (!parts.length) return null;
                      return (
                        <div
                          style={{
                            fontSize: 11,
                            color: "var(--ink-3, #7b7364)",
                            marginTop: 2,
                          }}
                        >
                          {parts.join(" · ")}
                        </div>
                      );
                    })()}
                </div>
              </div>
            );
          })}

          {/* Add a component the spec did not ask for. */}
          <div
            className="bc-noprint"
            style={{
              display: "flex",
              gap: 8,
              alignItems: "center",
              marginTop: 4,
              paddingTop: 10,
              borderTop: "1px solid var(--line, #e3dcc9)",
            }}
          >
            <span
              style={{
                fontSize: 11.5,
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: "0.04em",
                color: "var(--ink-3, #7b7364)",
              }}
            >
              Add component
            </span>
            <select
              value={addSlot}
              onChange={(e) => setAddSlot(e.target.value)}
              style={{
                padding: "6px 8px",
                border: "1px solid var(--line, #e3dcc9)",
                borderRadius: 6,
                fontSize: 13,
                background: "#fff",
              }}
            >
              {SLOTS.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => addLine(addSlot)}
              style={{
                padding: "6px 14px",
                border: "1px solid var(--teal-700, #1d6c7b)",
                borderRadius: 6,
                background: "#fff",
                color: "var(--teal-900, #0f4a56)",
                fontSize: 13,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Add
            </button>
            <span style={{ fontSize: 12, color: "var(--ink-3, #7b7364)" }}>
              The list above comes from the packaging spec — add anything it
              missed.
            </span>
          </div>
        </div>
        <CardTotal
          label={`Material cost / ${unitNounSingular}`}
          perUnit={rq.materialsPerUnit}
          quantity={outerQty}
          unitNoun={unitNoun}
          dec={st.displayDec}
          picker={
            <DecimalPicker
              value={st.displayDec}
              onChange={(n) => set("displayDec", n)}
            />
          }
        />
      </div>

      {/* ---------- Direct labor ----------
          Ported from the gummy Costing tab so the two calculators read the
          same way: five stacked sub-tables walking Shifts -> Hours -> Man
          Hours -> Rates -> Money. Every number below comes from `lb`, the
          model's single pass; nothing here does its own arithmetic. */}
      <div className="bc-card bc-page" style={shell}>
        <div style={band}>Direct Labor Costs</div>
        {lb === null ? (
          <div
            style={{
              margin: 14,
              padding: "10px 12px",
              borderRadius: 6,
              background: "#fdf3e0",
              border: "1px solid #e8cf9a",
              fontSize: 13,
              color: "#7a4f00",
            }}
          >
            {/* Points ONLY at Considerations. An earlier draft also offered
                "or type the production shifts below" — but the table holding
                that input is the very thing this message replaces, so the
                instruction pointed at something that was not on screen. */}
            <strong>No production estimate yet.</strong> Enter strokes per
            minute and blisters per stroke in Considerations above. The hours
            tables appear once there is a line speed.
          </div>
        ) : (
          <>
            {/* ---- Hours ----
                One editable row, not shifts x hours-per-shift. A changeover
                is two hours and a wash-down is two hours; making someone
                express that as a fraction of a shift was arithmetic in the
                head for no gain. Production carries its derived line time,
                and stays editable like the rest. */}
            <div className="bc-sub" style={labSub}>
              <div style={labSubTitle}>Hours</div>
              <table style={labTable}>
                <thead>
                  <tr style={labHeadRow}>
                    <th style={{ ...labTh, textAlign: "left" }} />
                    {shownPhases.map((p) => (
                      <th key={p.label} style={{ ...labTh, width: 170 }}>
                        {p.label}
                      </th>
                    ))}
                    <th style={{ ...labTh, width: 170 }}>Total</th>
                  </tr>
                </thead>
                <tbody>
                  <tr style={labTotalRow}>
                    <td style={{ ...labTh, textAlign: "left" }}>Total Hours</td>
                    {shownPhases.map((p) => (
                      <td key={p.label} style={labTd}>
                        {/* Every quantity-driven phase is READ-ONLY. Each is
                            a function of inputs typed in Considerations —
                            the line of the stroke speed chain, the hand
                            stations of their per-person speeds — so an
                            editable cell here would offer to contradict the
                            inputs that produce it, and whichever the user
                            changed last would win silently. Change the
                            speeds instead. */}
                        {p.label !== "Setup" && p.label !== "Cleaning" ? (
                          labSum(p.totalHours)
                        ) : (
                          <LabNum
                            value={p.totalHours}
                            onChange={(n) =>
                              set(
                                p.label === "Setup"
                                  ? "setupHours"
                                  : "cleaningHours",
                                n,
                              )
                            }
                            step="0.5"
                          />
                        )}
                      </td>
                    ))}
                    <td style={labTd}>{labSum(lb.totalHours)}</td>
                  </tr>
                </tbody>
              </table>
              {/* Says where Production's number came from, so a figure that
                  moves when the line speed changes is not a surprise. */}
              <div
                style={{
                  padding: "0 14px 10px",
                  fontSize: 11.5,
                  color: "var(--ink-3, #7b7364)",
                }}
              >
                Setup and cleaning default to 2 hours. The line runs
                (units × blisters per unit) ÷ line speed; packout, cartoning
                and bundling follow their per-person speeds and crews —
                change those inputs in Considerations, not these cells.
              </div>
            </div>

            {/* ---- Line Crew ---- */}
            <div className="bc-sub" style={labSub}>
              <div style={labSubTitle}>Line Crew</div>
              <table style={labTable}>
                <thead>
                  <tr style={labHeadRow}>
                    <th style={{ ...labTh, textAlign: "left" }} />
                    {shownPhases.map((p) => (
                      <th key={p.label} style={{ ...labTh, width: 170 }}>
                        {p.label}
                      </th>
                    ))}
                    {/* Empty 170px column keeps these columns landing on the
                        same x-positions as the tables above and below. */}
                    <th style={{ ...labTh, width: 170 }} />
                  </tr>
                </thead>
                <tbody>
                  {(
                    [
                      {
                        label: "QTY of Line Leaders",
                        get: (p: (typeof lb.phases)[number]) => p.leaders,
                        keys: {
                          Setup: "setupLeaders",
                          "Blister Line": "prodLeaders",
                          Packout: "packoutLeaders",
                          Cartoning: "cartoningLeaders",
                          Bundling: "bundlingLeaders",
                          Cleaning: "cleaningLeaders",
                        },
                      },
                      {
                        label: "QTY of Line Operators",
                        get: (p: (typeof lb.phases)[number]) => p.operators,
                        keys: {
                          Setup: "setupOperators",
                          "Blister Line": "prodOperators",
                          Packout: "packoutOperators",
                          Cartoning: "cartoningOperators",
                          Bundling: "bundlingOperators",
                          Cleaning: "cleaningOperators",
                        },
                      },
                    ] as const
                  ).map((row) => (
                    <tr key={row.label} style={labBodyRow}>
                      <td style={{ ...labTh, textAlign: "left" }}>{row.label}</td>
                      {shownPhases.map((p) => (
                        <td key={p.label} style={labTd}>
                          <LabNum
                            value={row.get(p)}
                            onChange={(n) =>
                              set(
                                row.keys[p.label as keyof typeof row.keys],
                                n === null ? null : Math.max(0, Math.round(n)),
                              )
                            }
                            step="1"
                          />
                        </td>
                      ))}
                      <td style={labTd} />
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* ---- Man Hours (computed) ---- */}
            <div className="bc-sub" style={labSub}>
              <div style={labSubTitle}>Man Hours</div>
              <table style={labTable}>
                <thead>
                  <tr style={labHeadRow}>
                    <th style={{ ...labTh, textAlign: "left" }} />
                    {shownPhases.map((p) => (
                      <th key={p.label} style={{ ...labTh, width: 170 }}>
                        {p.label}
                      </th>
                    ))}
                    <th style={{ ...labTh, width: 170 }}>Total</th>
                  </tr>
                </thead>
                <tbody>
                  {[
                    {
                      label: "Line Leaders Man Hours",
                      per: shownPhases.map((p) => p.leaderManHours),
                      total: lb.roles[0].manHours,
                    },
                    {
                      label: "Line Operators Man Hours",
                      per: shownPhases.map((p) => p.operatorManHours),
                      total: lb.roles[1].manHours,
                    },
                  ].map((row) => (
                    <tr key={row.label} style={labBodyRow}>
                      <td style={{ ...labTh, textAlign: "left" }}>{row.label}</td>
                      {row.per.map((v, i) => (
                        <td key={i} style={labTd}>
                          {labSum(v)}
                        </td>
                      ))}
                      <td style={labTd}>{labSum(row.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* ---- Pay Rates ---- */}
            <div className="bc-sub" style={labSub}>
              <div style={labSubTitle}>Pay Rates</div>
              <table style={labTable}>
                <thead>
                  <tr style={labHeadRow}>
                    <th style={{ ...labTh, textAlign: "left" }} />
                    <th style={{ ...labTh, width: 170 }}>Hourly Base Rate</th>
                    <th style={{ ...labTh, width: 170 }}>Payroll Tax %</th>
                    <th style={{ ...labTh, width: 170 }}>Workers&#39; Comp %</th>
                    <th style={{ ...labTh, width: 170 }}>Burdened Rate</th>
                  </tr>
                </thead>
                <tbody>
                  {(
                    [
                      {
                        role: lb.roles[0],
                        baseKey: "leaderRate",
                        taxKey: "leaderTaxPct",
                        wcKey: "leaderWcPct",
                      },
                      {
                        role: lb.roles[1],
                        baseKey: "operatorRate",
                        taxKey: "operatorTaxPct",
                        wcKey: "operatorWcPct",
                      },
                    ] as const
                  ).map(({ role, baseKey, taxKey, wcKey }) => (
                    <tr key={role.label} style={labBodyRow}>
                      <td style={{ ...labTh, textAlign: "left" }}>{role.label}</td>
                      <td style={labTd}>
                        <LabNum
                          value={role.base}
                          onChange={(n) => set(baseKey, n)}
                          step="0.01"
                          prefix="$"
                        />
                      </td>
                      <td style={labTd}>
                        <LabNum
                          value={role.taxPct}
                          onChange={(n) => set(taxKey, n)}
                          step="0.1"
                        />
                      </td>
                      <td style={labTd}>
                        <LabNum
                          value={role.wcPct}
                          onChange={(n) => set(wcKey, n)}
                          step="0.1"
                        />
                      </td>
                      <td style={labTd}>{labMoney(role.burdened, 2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* ---- Job Labor Costs ---- */}
            <div className="bc-sub" style={labSub}>
              <div style={labSubTitle}>Job Labor Costs</div>
              <table style={labTable}>
                <thead>
                  <tr style={labHeadRow}>
                    <th style={{ ...labTh, textAlign: "left" }} />
                    <th style={{ ...labTh, width: 170 }}>Man Hours</th>
                    <th style={{ ...labTh, width: 170 }}>Burdened Rate</th>
                    <th style={{ ...labTh, width: 170 }}>Job Total</th>
                    <th style={{ ...labTh, width: 170 }}>Cost per Unit</th>
                  </tr>
                </thead>
                <tbody>
                  {lb.roles.map((role) => (
                    <tr key={role.label} style={labBodyRow}>
                      <td style={{ ...labTh, textAlign: "left" }}>{role.label}</td>
                      <td style={labTd}>{labSum(role.manHours)}</td>
                      <td style={labTd}>{labMoney(role.burdened, 2)}</td>
                      <td style={labTd}>{labMoney(role.total, 2)}</td>
                      <td style={labTd}>
                        {qty && qty > 0
                          ? labMoney(
                              (role.total / qty) * packsPerBundle,
                              st.displayDec,
                            )
                          : labSum(null)}
                      </td>
                    </tr>
                  ))}
                  <tr style={labTotalRow}>
                    <td style={{ ...labTh, textAlign: "left" }}>Grand Total</td>
                    <td style={labTd} />
                    <td style={labTd} />
                    <td style={labTd}>{labMoney(lb.grandTotal, 2)}</td>
                    <td style={labTd}>
                      {lb.perUnit !== null
                        ? labMoney(lb.perUnit, st.displayDec)
                        : labSum(null)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </>
        )}
        <CardTotal
          label={`Direct labor / ${unitNounSingular}`}
          perUnit={rq.laborPerUnit}
              unitNoun={unitNoun}
          quantity={outerQty}
          dec={st.displayDec}
          picker={
            <DecimalPicker
              value={st.displayDec}
              onChange={(n) => set("displayDec", n)}
            />
          }
        />
      </div>

      {/* ---------- Overhead ----------
          Three sub-cards, as on the gummy Costing tab: the lease, the indirect
          payroll, and everything else. Each row carries a share percentage —
          the fraction of that monthly cost this production line should bear —
          and the allocation spreads the charged total over the job's days.

          The plant figures come from lib/overheadCosting.ts. The rent AMOUNTS
          are shared with the gummy tab so a rise is edited once; the SHARES are
          not — this board reads OVERHEAD_RENT_DEFAULTS_BOTTLE, which charges
          Suite 300 (packaging) and zeroes Suite 400 (gummy manufacturing). The
          gummy tab does the opposite. Do not collapse the two back together. */}
      <div className="bc-card bc-page" style={shell}>
        <div style={band}>Overhead Costs</div>

        {/* v75: when the run-day rate is driving AND the database can explain
            it, the Lease card shows the per-suite logic chain instead of the
            editable rows — the gummy-style table where every figure traces to
            the one before it. The editable rows remain the fallback for a
            board that cannot reach the breakdown (old database, offline). */}
        {leaseRateDriven && overheadMeta?.leaseBreakdown ? (
          <LeaseBreakdownTable
            rows={overheadMeta.leaseBreakdown}
            jobDays={jobDays}
            quantity={outerQty}
            effRate={leaseRateEff}
            dec={st.displayDec}
            unit="unit"
            unitPlural="units"
          />
        ) : (
          <OverheadGroup
            title="Lease Expenses"
            mode={"lease" as OverheadGroupMode}
            list={st.overheadRent}
            onChange={(next) => set("overheadRent", next)}
            jobDays={jobDays}
            workingDays={st.workingDaysPerMonth}
            quantity={outerQty}
            perRunDayRate={leaseRateEff}
            dec={st.displayDec}
          />
        )}
        {/* v76: same swap as the lease — the pool table when the rate drives
            and the database can explain it, the editable rows otherwise. */}
        {indirectRateDriven && overheadMeta?.indirectBreakdown ? (
          <IndirectBreakdownTable
            rows={overheadMeta.indirectBreakdown}
            jobDays={jobDays}
            quantity={outerQty}
            effRate={indirectRateEff}
            dec={st.displayDec}
            unit="unit"
            unitPlural="units"
          />
        ) : (
          <OverheadGroup
            title="Indirect Labor"
            mode={"labor" as OverheadGroupMode}
            list={st.overheadIndirect}
            onChange={(next) => set("overheadIndirect", next)}
            jobDays={jobDays}
            workingDays={st.workingDaysPerMonth}
            quantity={outerQty}
            perRunDayRate={null}
            dec={st.displayDec}
          />
        )}
        {otherRateDriven && overheadMeta?.otherBreakdown ? (
          <OtherBreakdownTable
            rows={overheadMeta.otherBreakdown}
            jobDays={jobDays}
            quantity={outerQty}
            effRate={otherRateEff}
            dec={st.displayDec}
            unit="unit"
            unitPlural="units"
          />
        ) : (
          <OverheadGroup
            title="Other Expenses"
            mode={undefined as OverheadGroupMode}
            list={st.overheadOther}
            onChange={(next) => set("overheadOther", next)}
            jobDays={jobDays}
            workingDays={st.workingDaysPerMonth}
            quantity={outerQty}
            perRunDayRate={null}
            dec={st.displayDec}
          />
        )}

        {/* ---- Job Allocation ---- */}
        <div className="bc-sub" style={labSub}>
          <div style={labSubTitle}>Job Allocation</div>
          <table style={labTable}>
            <thead>
              <tr style={labHeadRow}>
                <th style={{ ...labTh, textAlign: "left" }} />
                <th style={{ ...labTh, width: 170 }}>Charged / month</th>
                {/* v77: when every group is rate-driven, Working days drives
                    nothing — an editable input that moves no number teaches
                    people the screen lies. The column becomes the figure
                    that DOES drive: the combined rate per run-day. The
                    editable input returns only in fallback mode, where the
                    calendar spread still uses it. */}
                <th style={{ ...labTh, width: 170 }}>
                  {leaseRateDriven && indirectRateDriven && otherRateDriven
                    ? "Rate / run-day"
                    : "Working days"}
                </th>
                <th style={{ ...labTh, width: 170 }}>Job days</th>
                <th style={{ ...labTh, width: 170 }}>Job total</th>
              </tr>
            </thead>
            <tbody>
              <tr style={labBodyRow}>
                <td style={{ ...labTh, textAlign: "left" }}>Allocation</td>
                <td style={labTd}>
                  {overheadMonthlyCharged === null
                    ? labSum(null)
                    : labMoney(overheadMonthlyCharged, 2)}
                </td>
                <td style={labTd}>
                  {leaseRateDriven && indirectRateDriven && otherRateDriven ? (
                    labMoney(
                      (leaseRateEff as number) +
                        (indirectRateEff as number) +
                        (otherRateEff as number),
                      2,
                    )
                  ) : (
                    <LabNum
                      value={st.workingDaysPerMonth ?? DEFAULT_WORKING_DAYS_PER_MONTH}
                      onChange={(n) => set("workingDaysPerMonth", n)}
                      step="1"
                    />
                  )}
                </td>
                {/* Job days is hours ÷ 8, left fractional — overhead is a
                    smooth spread, so rounding a 13-hour job up to two whole
                    days would overcharge it by half. */}
                <td style={labTd}>
                  {jobDays === null ? labSum(null) : labSum(jobDays, 2)}
                </td>
                <td style={labTd}>
                  {overheadJobTotal === null
                    ? labSum(null)
                    : labMoney(overheadJobTotal, 2)}
                </td>
              </tr>
            </tbody>
          </table>
          <div
            style={{
              padding: "0 14px 10px",
              fontSize: 11.5,
              color: "var(--ink-3, #7b7364)",
            }}
          >
            {leaseRateDriven && indirectRateDriven && otherRateDriven ? (
              <>
                All three overhead groups are charged per run-day from the
                pool tables above — nothing on this card spreads over
                calendar days or a typed share any more.
              </>
            ) : leaseRateDriven && indirectRateDriven ? (
              <>
                Lease and indirect labour are charged per run-day from the
                pool tables above. Only Other Expenses still spreads over
                calendar days at a typed share — treat that as a starting
                figure until it gets the same treatment.
              </>
            ) : leaseRateDriven ? (
              <>
                Indirect labour and other expenses are still spread over
                calendar days at the shares shown above — treat those as a
                starting figure. The lease is no longer share-driven; see
                below.
              </>
            ) : (
              <>
                Lease shares are set for the bottling line: Suite 300 is
                offices and packaging, so it carries the job; Suite 400 is
                gummy manufacturing and sits at 0%. Suite 300 at 100% does
                include the office floor, and the indirect-labour and
                other-expense shares are still the gummy line&rsquo;s — treat
                those as a starting figure.
              </>
            )}
            {overheadMeta?.asOf ? (
              <>
                {" "}
                Figures are the plant rates in force on{" "}
                <strong>{overheadMeta.asOf}</strong> — the date this job is
                expected to run, not today — and step up on their own.
              </>
            ) : null}
            {/* The pool tables above now explain the rates row by row, so the
                old prose explainer is gone (it also misstated 52.08 CP
                run-days as the floor's throughput — the floor runs 67.2).
                What remains is the one thing the tables cannot say: whether
                this job is priced at a rate FROZEN by an earlier save that
                differs from today's plant rate. */}
            {st.leasePerRunDay &&
            overheadMeta?.leasePerRunDay &&
            Math.abs(st.leasePerRunDay - overheadMeta.leasePerRunDay) > 0.005 ? (
              <div
                style={{
                  marginTop: 8,
                  padding: "8px 10px",
                  borderRadius: 6,
                  background: "var(--paper, #fffdf8)",
                  border: "1px solid var(--line, #e3dcc9)",
                }}
              >
                <strong>
                  This costing was saved at ${st.leasePerRunDay.toFixed(2)}
                  /run-day of lease and keeps that rate.
                </strong>{" "}
                The plant rate is now ${overheadMeta.leasePerRunDay.toFixed(2)}
                {" "}— re-save after resetting to adopt it.
              </div>
            ) : null}
            {st.indirectPerRunDay &&
            overheadMeta?.indirectPerRunDay &&
            Math.abs(st.indirectPerRunDay - overheadMeta.indirectPerRunDay) >
              0.005 ? (
              <div
                style={{
                  marginTop: 8,
                  padding: "8px 10px",
                  borderRadius: 6,
                  background: "var(--paper, #fffdf8)",
                  border: "1px solid var(--line, #e3dcc9)",
                }}
              >
                <strong>
                  Saved at ${st.indirectPerRunDay.toFixed(2)}/run-day of
                  indirect labour.
                </strong>{" "}
                The plant rate is now $
                {overheadMeta.indirectPerRunDay.toFixed(2)}.
              </div>
            ) : null}
            {st.otherPerRunDay &&
            overheadMeta?.otherPerRunDay &&
            Math.abs(st.otherPerRunDay - overheadMeta.otherPerRunDay) > 0.005 ? (
              <div
                style={{
                  marginTop: 8,
                  padding: "8px 10px",
                  borderRadius: 6,
                  background: "var(--paper, #fffdf8)",
                  border: "1px solid var(--line, #e3dcc9)",
                }}
              >
                <strong>
                  Saved at ${st.otherPerRunDay.toFixed(2)}/run-day of other
                  expenses.
                </strong>{" "}
                The plant rate is now ${overheadMeta.otherPerRunDay.toFixed(2)}.
              </div>
            ) : null}
            {overheadMeta?.attention?.length ? (
              <div
                style={{
                  marginTop: 8,
                  padding: "7px 10px",
                  borderRadius: 6,
                  background: "#fdf3e3",
                  border: "1px solid #e6d3ac",
                  color: "#7a5b18",
                }}
              >
                <strong>Wants a look:</strong>{" "}
                {overheadMeta.attention
                  .map((a) =>
                    a.status === "expired"
                      ? `${a.label} — lease band has lapsed, the rate shown is stale`
                      : a.daysLeft !== null && a.daysLeft <= 90
                        ? `${a.label} — term ends in ${a.daysLeft} days`
                        : `${a.label} — CAM is an estimate, not a billed figure`,
                  )
                  .join("; ")}
                .
              </div>
            ) : null}
          </div>
        </div>

        <CardTotal
          label={`Overhead / ${unitNounSingular}`}
          perUnit={rq.overheadPerUnit}
              unitNoun={unitNoun}
          quantity={outerQty}
          dec={st.displayDec}
          picker={
            <DecimalPicker
              value={st.displayDec}
              onChange={(n) => set("displayDec", n)}
            />
          }
        />
      </div>

      {/* ---------- Lab Testing ----------
          Its own card, as on the gummy Costing tab. Two lists because the two
          are triggered by different things: raw-material tests by lots
          arriving, finished-product tests by the job shipping.

          Seeded EMPTY. A default list would put invented dollars on a quote,
          and testing genuinely varies job to job. */}
      <div className="bc-card bc-page" style={shell}>
        <div
          style={{
            ...band,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <span>Lab Testing</span>
          {/* Off/On master switch. Off = the job carries no testing dollars;
              the typed rows are kept for a later re-enable. */}
          <div style={{ display: "flex", gap: 0 }}>
            {(
              [
                { label: "Off", value: false },
                { label: "On", value: true },
              ] as const
            ).map((o, i) => {
              const active = st.labTestingEnabled === o.value;
              return (
                <button
                  key={o.label}
                  type="button"
                  onClick={() => set("labTestingEnabled", o.value)}
                  style={{
                    padding: "4px 14px",
                    fontSize: 12.5,
                    fontWeight: 700,
                    letterSpacing: "0.04em",
                    textTransform: "uppercase",
                    border: "1px solid var(--teal-700, #1d6c7b)",
                    borderRadius:
                      i === 0 ? "6px 0 0 6px" : "0 6px 6px 0",
                    borderLeftWidth: i === 0 ? 1 : 0,
                    cursor: "pointer",
                    background: active
                      ? "var(--teal-700, #1d6c7b)"
                      : "#fff",
                    color: active ? "#fff" : "var(--teal-900, #0f4a56)",
                  }}
                >
                  {o.label}
                </button>
              );
            })}
          </div>
        </div>

        {st.labTestingEnabled ? (
          <>
            {(
              [
                // "Bulk" — the customer's bulk product being packaged — not
                // "Raw Materials", which on this board would read as bottles
                // and caps. Storage key stays labTestRm for saved-state compat.
                { title: "Bulk", key: "labTestRm" },
                { title: "Finished Product", key: "labTestFp" },
              ] as const
            ).map((g) => (
              <LabTestGroup
                key={g.title}
                title={g.title}
                list={st[g.key]}
                onChange={(next) => set(g.key, next)}
                quantity={outerQty}
                dec={st.displayDec}
              />
            ))}

            <CardTotal
              label={`Lab testing / ${unitNounSingular}`}
              perUnit={rq.labTestingPerUnit}
              unitNoun={unitNoun}
              quantity={outerQty}
              dec={st.displayDec}
              picker={
                <DecimalPicker
                  value={st.displayDec}
                  onChange={(n) => set("displayDec", n)}
                />
              }
            />
          </>
        ) : (
          <div
            style={{
              padding: "14px 16px",
              fontSize: 13.5,
              fontStyle: "italic",
              color: "var(--ink-3, #7b7364)",
            }}
          >
            No lab testing on this job — nothing is added to the cost. Switch
            On to add testing costs.
            {st.labTestRm.length + st.labTestFp.length > 0 && (
              <>
                {" "}
                {st.labTestRm.length + st.labTestFp.length} entered test
                {st.labTestRm.length + st.labTestFp.length === 1 ? "" : "s"}{" "}
                kept and currently excluded.
              </>
            )}
          </div>
        )}
      </div>

      {/* ---------- Commissions ----------
          Its own card, above Costs. The rates are terms of the deal, not a
          cost of making the bottles, so they read separately — but the
          dollars still land in gross profit below. Commission is a % of the
          sale price, so the $ figure can only exist once Margin & Price has
          produced one. */}
      <div className="bc-card bc-page" style={shell}>
        <div
          style={{
            ...band,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <span>Commissions</span>
          <DecimalPicker
            value={st.displayDec}
            onChange={(n) => set("displayDec", n)}
          />
        </div>
        <div style={metricGrid}>
          <ParamBlock label="HoS commission %" nowrap>
            <NumField
              value={st.hosCommissionPct}
              onChange={(v) => set("hosCommissionPct", v)}
            />
          </ParamBlock>
          <ParamBlock label="Sales rep commission %" nowrap>
            <NumField
              value={st.repCommissionPct}
              onChange={(v) => set("repCommissionPct", v)}
            />
          </ParamBlock>
          <ParamBlock label={`Commissions / ${unitNounSingular}`} nowrap>
            <ReadOnly>
              {r.hosCommission !== null &&
              r.repCommission !== null &&
              qty &&
              qty > 0
                ? money(
                    ((r.hosCommission + r.repCommission) / qty) *
                      packsPerBundle,
                    st.displayDec,
                  )
                : "—"}
            </ReadOnly>
          </ParamBlock>
          <ParamBlock label="Total commissions" nowrap>
            <ReadOnly>
              {r.hosCommission !== null && r.repCommission !== null
                ? money(r.hosCommission + r.repCommission, 2)
                : "—"}
            </ReadOnly>
          </ParamBlock>
        </div>
      </div>

      {/* ---------- Costs ---------- */}
      <div className="bc-card" style={shell}>
        <div
          style={{
            ...band,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <span>Costs</span>
          <DecimalPicker
            value={st.displayDec}
            onChange={(n) => set("displayDec", n)}
          />
        </div>
        <div style={metricGrid}>
          <ParamBlock label={`Material cost / ${unitNounSingular}`} nowrap>
            <ReadOnly>
              {rq.materialsPerUnit !== null ? (
                <>
                  {money(rq.materialsPerUnit, st.displayDec)}
                  {pctOf(rq.materialsPerUnit)}
                </>
              ) : (
                "—"
              )}
            </ReadOnly>
          </ParamBlock>
          <ParamBlock label={`Direct labor / ${unitNounSingular}`} nowrap>
            <ReadOnly>
              {rq.laborPerUnit !== null ? (
                <>
                  {money(rq.laborPerUnit, st.displayDec)}
                  {pctOf(rq.laborPerUnit)}
                </>
              ) : (
                "—"
              )}
            </ReadOnly>
          </ParamBlock>
          <ParamBlock label={`Overhead / ${unitNounSingular}`} nowrap>
            <ReadOnly>
              {rq.overheadPerUnit !== null ? (
                <>
                  {money(rq.overheadPerUnit, st.displayDec)}
                  {pctOf(rq.overheadPerUnit)}
                </>
              ) : (
                "—"
              )}
            </ReadOnly>
          </ParamBlock>
          <ParamBlock label={`Lab testing / ${unitNounSingular}`} nowrap>
            <ReadOnly>
              {rq.labTestingPerUnit !== null ? money(rq.labTestingPerUnit, st.displayDec) : "—"}
            </ReadOnly>
          </ParamBlock>
          {/* Display-only: commission is a % of the SALE price, so it lives
              in the pricing math, not in costPerUnit — True Cost stays the
              make-cost. It appears here so the card shows every per-bottle
              dollar the job carries in one place. Blank until a price
              exists, since without one there is nothing to take a % of. */}
          <ParamBlock label={`Commissions / ${unitNounSingular}`} nowrap>
            <ReadOnly>
              {r.hosCommission !== null &&
              r.repCommission !== null &&
              qty &&
              qty > 0
                ? money(
                    ((r.hosCommission + r.repCommission) / qty) *
                      packsPerBundle,
                    st.displayDec,
                  )
                : "—"}
            </ReadOnly>
          </ParamBlock>
          <ParamBlock label={`True Cost / ${unitNounSingular}`} nowrap>
            <ReadOnly>
              {rq.costPerUnit !== null ? money(rq.costPerUnit, st.displayDec) : "—"}
            </ReadOnly>
          </ParamBlock>
          <ParamBlock label="Total Job Cost" nowrap>
            <ReadOnly>
              {r.totalCost !== null ? money(r.totalCost, 2) : "—"}
            </ReadOnly>
          </ParamBlock>
        </div>

        {/* Why the number is blank, stated plainly rather than left a mystery. */}
        {r.costPerUnit === null && (
          <div
            style={{
              margin: "0 14px 14px",
              padding: "10px 12px",
              borderRadius: 6,
              background: "#fdf3e0",
              border: "1px solid #e8cf9a",
              fontSize: 13,
              color: "#7a4f00",
            }}
          >
            <strong>Not costed yet.</strong>{" "}
            {r.issues.length > 0
              ? `${r.issues.length} component line${r.issues.length > 1 ? "s" : ""} still unresolved.`
              : "Enter the line speeds and the overhead inputs."}{" "}
            A blank is deliberate — an unresolved input never silently becomes $0.
          </div>
        )}

      </div>

      {/* ---------- Margin & Price ----------
          For contract-packaging bottles this board IS the pricing
          calculator, so cost has to carry through to a price. Same margin
          convention as the main calculator, deliberately: two shops using
          two different definitions of "30%" is how quotes get mispriced. */}
      <div style={shell} className="bc-price bc-card">
        <div
          style={{
            ...band,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <span>Margin &amp; Price</span>
          <DecimalPicker
            value={st.displayDec}
            onChange={(n) => set("displayDec", n)}
          />
        </div>
        <div style={metricGrid}>
          <ParamBlock label="Target margin / markup %" nowrap>
            <NumField
              value={st.marginPct}
              onChange={(v) => set("marginPct", v)}
            />
          </ParamBlock>
          <ParamBlock label="Margin type" nowrap>
            <select
              value={st.marginMode}
              onChange={(e) => set("marginMode", e.target.value as MarginMode)}
              style={{
                padding: "7px 9px",
                border: "1px solid var(--line, #e3dcc9)",
                borderRadius: 6,
                fontSize: 14,
                background: "#fff",
                width: "100%",
              }}
            >
              <option value="gross-margin">
                Operating margin (% of price, after commissions)
              </option>
              <option value="markup">Markup (% on cost)</option>
            </select>
          </ParamBlock>
        </div>
        <div style={metricGrid}>
          <ParamBlock label={`Price / ${unitNounSingular}`} nowrap>
            {/* Editable: quoting sometimes starts from the number the
                customer will see. Typing here back-solves the margin above,
                so profit, operating margin and the break-even banner all
                move together. */}
            <PriceField
              value={rq.salePerUnit}
              dec={Math.max(st.displayDec, 2)}
              disabled={r.costPerUnit === null}
              onCommit={(p) => {
                // Typed per quoted unit, solved per finished unit. The
                // margin maths runs on the model's basis, so a price typed
                // against bundles has to come back down before it is used
                // or the solve reads a twelve-times margin.
                const m = marginFromPrice(p / packsPerBundle);
                if (m !== null) set("marginPct", m);
              }}
            />
            <button
              type="button"
              disabled={breakEvenPrice === null}
              onClick={() => {
                if (breakEvenPrice === null) return;
                const m = marginFromPrice(breakEvenPrice);
                if (m !== null) set("marginPct", m);
              }}
              title="Price this job so its operating profit per run-day exactly meets the plant break-even"
              style={{
                marginTop: 6,
                padding: "4px 10px",
                border: "1px solid var(--teal-700, #1d6c7b)",
                borderRadius: 6,
                background: "#fff",
                color: "var(--teal-900, #0f4a56)",
                fontSize: 12,
                fontWeight: 600,
                cursor: breakEvenPrice === null ? "default" : "pointer",
                opacity: breakEvenPrice === null ? 0.5 : 1,
              }}
            >
              Set to break-even
              {/* Shown per quoted unit like every other price on the card;
                  the click still solves on the model's per-finished-unit
                  figure. Unscaled it read $0.3439 a retail pack beside a
                  price field quoting bundles -- the same number in two
                  units, a dozen-fold apart, on one button. */}
              {breakEvenPrice !== null
                ? ` ($${(breakEvenPrice * packsPerBundle).toFixed(
                    Math.max(st.displayDec, 2),
                  )})`
                : ""}
            </button>
          </ParamBlock>
          <ParamBlock label="Total Quote Value" nowrap>
            <ReadOnly>
              {r.totalRevenue !== null ? money(r.totalRevenue, 2) : "—"}
            </ReadOnly>
          </ParamBlock>
          <ParamBlock label="Job operating profit" nowrap>
            <ReadOnly>
              {r.grossProfit !== null ? money(r.grossProfit, 2) : "—"}
            </ReadOnly>
          </ParamBlock>
          {/* The number the break-even banner judges — surfaced as its own
              metric so the comparison is total-to-total, not total-to-rate. */}
          <ParamBlock label="Daily operating profit" nowrap>
            <ReadOnly>
              {r.grossProfit !== null && jobDays !== null && jobDays > 0
                ? money(r.grossProfit / jobDays, 2)
                : "—"}
            </ReadOnly>
          </ParamBlock>
          <ParamBlock
            label="Operating margin"
            nowrap
            hint="Operating margin = (price − ALL costs) ÷ price. Counts materials, labor, overhead, lab testing AND commissions — the margin the business actually keeps on this job."
          >
            <ReadOnly>
              {r.effectiveMarginPct !== null
                ? `${r.effectiveMarginPct.toFixed(1)}%`
                : "—"}
            </ReadOnly>
          </ParamBlock>
          <ParamBlock
            label="Gross margin (materials)"
            nowrap
            hint="Gross margin on MATERIALS ONLY = (price − material cost) ÷ price. Ignores labor, overhead, lab testing and commissions — the classic manufacturing gross margin, useful for comparing against industry benchmarks. Always higher than the operating margin."
          >
            <ReadOnly>
              {rq.salePerUnit !== null &&
              rq.salePerUnit > 0 &&
              rq.materialsPerUnit !== null
                ? `${(
                    ((rq.salePerUnit - rq.materialsPerUnit) / rq.salePerUnit) *
                    100
                  ).toFixed(1)}%`
                : "—"}
            </ReadOnly>
          </ParamBlock>
        </div>

        {/* Plant break-even yardstick. Display-only: the number a run-day of
            operating profit has to clear before the COMPANY makes money,
            derived from the trailing-12 P&L (see BREAKEVEN_OP_PROFIT_PER_
            RUN_DAY in lib/bottleCosting.ts for the full arithmetic). It never
            enters the price - it tells the quoter whether the margin they
            typed actually feeds the business or just feeds the job. */}
        {r.grossProfit !== null && jobDays !== null && jobDays > 0 && (
          (() => {
            const perDay = r.grossProfit / jobDays;
            // $1/day of tolerance: the margin is stored to 4 decimal places
            // of percent, so "Set to break-even" can land at $1,744.9999 —
            // and a banner that calls its own button's result a miss teaches
            // people to distrust both.
            const above = perDay >= BREAKEVEN_OP_PROFIT_PER_RUN_DAY - 1;
            return (
              <div
                style={{
                  margin: "0 14px 14px",
                  padding: "9px 12px",
                  borderRadius: 6,
                  fontSize: 13,
                  background: above ? "#eef7ee" : "#fdf3e0",
                  border: above
                    ? "1px solid #bcd9bc"
                    : "1px solid #e8cf9a",
                  color: above ? "#2f5d31" : "#7a4f00",
                }}
              >
                <strong>
                  {above ? "Above" : "Below"} plant break-even:
                </strong>{" "}
                this job earns ${perDay.toLocaleString("en-US", { maximumFractionDigits: 0 })}
                {" "}of operating profit per run-day against the ~$
                {BREAKEVEN_OP_PROFIT_PER_RUN_DAY.toLocaleString("en-US")} a CP
                run-day must clear for the company to break even
                ({BREAKEVEN_ASOF}, full utilization).
                {!above && (
                  <>
                    {" "}Below it, the job still contributes — but the company
                    loses money overall at this rate.
                  </>
                )}
              </div>
            );
          })()
        )}
      </div>

      {/* ---------- Action bar ----------
          Mirrors the pricing calculator's bar, because for this workflow
          type this page fills that role. */}
      <div
        className="bc-actions"
        style={{
          display: "flex",
          justifyContent: "flex-end",
          gap: 8,
          alignItems: "center",
          padding: "2px 0",
        }}
      >
        {savedAt && (
          <span style={{ fontSize: 12.5, opacity: 0.7, marginRight: "auto" }}>
            Saved {savedAt}
          </span>
        )}
        <button
          type="button"
          onClick={() => setPrinting(true)}
          title='Open the browser print dialog. Choose "Save as PDF" for a copy of this costing.'
          style={{
            background: "#fff",
            color: "#0f172a",
            border: "1px solid #cbd5e1",
            padding: "8px 14px",
            borderRadius: 8,
            fontSize: 14,
            fontWeight: 500,
            cursor: "pointer",
          }}
        >
          Print / Save PDF
        </button>
        <button
          type="button"
          onClick={() => {
            // Destructive, so confirm. Master-box qty is re-seeded from the
            // spec rather than blanked — it is a fact about the job, not a
            // typed assumption, so wiping it would just make work.
            if (
              !window.confirm(
                "Reset this costing to defaults? Every component pick and typed input will be cleared.",
              )
            )
              return;
            const perBox = Number(spec?.masterBoxQty ?? "");
            setSt(
              blankState(
                Number.isFinite(perBox) && perBox > 0 ? perBox : null,
                spec,
              ),
            );
          }}
          title="Clear all picks and inputs and restore default rates."
          style={{
            background: "#fffdf8",
            color: "#8b2f2f",
            border: "1px solid #d8b3b3",
            padding: "8px 14px",
            borderRadius: 8,
            fontSize: 14,
            fontWeight: 500,
            cursor: "pointer",
          }}
        >
          Reset
        </button>
        <button
          type="button"
          onClick={issueQuote}
          title="Generate a customer-facing quote (PDF) at the price above."
          style={{
            background: "var(--teal-700, #1d6c7b)",
            color: "#fff",
            border: "1px solid var(--teal-900, #0f4a56)",
            padding: "8px 14px",
            borderRadius: 8,
            fontSize: 14,
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          Issue a Quote
        </button>
        <button
          type="button"
          onClick={save}
          disabled={saving}
          style={{
            padding: "8px 18px",
            borderRadius: 8,
            border: "none",
            background: "var(--teal-900, #0f4a56)",
            color: "#fff",
            fontWeight: 700,
            fontSize: 14,
            cursor: saving ? "default" : "pointer",
            opacity: saving ? 0.6 : 1,
          }}
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </div>

      <div
        className="bc-screen-ident"
        style={{ fontSize: 12, opacity: 0.6, textAlign: "right" }}
      >
        {quoteNumber} · {customerName} · {productName}
      </div>

      {/* Print: drop the app chrome and the buttons, keep the numbers. */}
      <style>{PRINT_CSS}</style>
    </div>
  );
}

function PhaseLabel({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        fontSize: 12.5,
        fontWeight: 700,
        textTransform: "uppercase",
        letterSpacing: "0.04em",
        color: "var(--teal-700, #1d6c7b)",
        paddingTop: 10,
      }}
    >
      {children}
    </div>
  );
}
