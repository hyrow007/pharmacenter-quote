"use client";

// Nudge build: force Vercel to redeploy the latest signature-trim change.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getBrowserClient } from "@/lib/supabase/client";
import type {
  IssuedQuoteTab,
  PricingSnapshot,
  QuoteScenarioOption,
  WorkflowState,
} from "@/lib/workflows";
import {
  AIR_TERMINAL_HANDLING_FEE,
  BROKER_BASELINE_LINES,
  BROKER_BASELINE_TOTAL,
  DEFAULT_DUTY_PCT,
  DEFAULT_LAB_TESTING,
  DEFAULT_OTHER_COSTS,
  DEFAULT_SHIPPING_MODE,
  DELIVERY_FLAT_AMOUNT,
  DELIVERY_FLAT_KG_THRESHOLD,
  HMF_RATE,
  MPF_MAX,
  MPF_RATE,
  STATE_TO_ZONE,
  suggestDomesticFreight,
  unitWeightForForm,
} from "@/lib/pricing-defaults";

// The origin-state picker, grouped by the freight zone each state keys
// into, built from the rate table's own mapping. Grouping is the point:
// the zone is what sets the rate, so a rep choosing CA can see it is a
// West lane rather than discovering it in the derived number.
const ZONE_LABELS: Record<string, string> = {
  west: "West",
  central: "Central",
  northeast: "Northeast",
  midwest: "Midwest",
  southeast: "Southeast",
};
const LB_PER_KG = 2.20462;
// A 48x40 GMA wooden pallet, dry. Freight is billed on gross weight, so
// leaving the pallets out understates every load: two pallets is 74 lb,
// and on an LTL southeast lane at $0.55/lb that is $40 of freight the
// quote was absorbing. Named in the derivation line under the card rather
// than buried, because a plastic pallet is nearer 50 lb and this number
// should be arguable.
const PALLET_TARE_LB = 37;
// The assumed piece weight when nobody has typed one. A flat 1 g, by
// operator decision 2026-11-13, rather than the dosage-form median.
// DEFAULT_UNIT_WEIGHT_G still backs the international delivery tier; it
// just no longer guesses on this form, where the rep is standing right
// there and can say. A gummy is 3.0 g, so a gummy load defaults to a
// third of its real weight until someone types the number -- the field is
// the fix for that, not the default.
const ASSUMED_PIECE_WEIGHT_G = 1;

// Shipment weight from the tab's own figures. Module-level and pure so the
// live calculation and the did-we-write-this check below cannot drift:
// they are the same function, not two copies of a formula.
function deriveShipmentWeight(
  quantity: string,
  pieceWeightG: string,
  palletCount: string,
) {
  const q = num(quantity);
  if (!(q > 0)) return null;
  const typed = num(pieceWeightG);
  const g = typed > 0 ? typed : ASSUMED_PIECE_WEIGHT_G;
  // quantity x unitWeightG is kilograms: a bulk unit is 1,000 eaches and
  // the weight is grams per each, so the thousands cancel.
  const productLb = q * g * LB_PER_KG;
  const pallets = num(palletCount);
  const palletLb = pallets > 0 ? pallets * PALLET_TARE_LB : 0;
  return {
    productLb,
    pallets,
    palletLb,
    totalLb: Math.round((productLb + palletLb) * 100) / 100,
  };
}

// Was the figure saved on this tab one WE wrote, or one the rep typed?
//
// Both auto-fills back off as soon as the box holds something that is not
// our last suggestion, and the ref holding that suggestion is empty on
// every fresh mount. So a saved freight of "1440.00" matched neither
// "blank" nor "ours", the effect bailed, and the field froze: changing the
// origin state moved the derivation line under the card and left the
// Freight box alone. Q0064.
//
// Nothing extra is persisted to tell them apart. Re-derive from the tab's
// own saved metadata instead: if the stored figure is exactly what we
// would have produced from it, we produced it. A rep's own number will not
// coincide to the cent, and if it ever does, we would only overwrite it
// with the identical value.
function seedWeightRef(t: TabState | undefined): string {
  if (!t) return "";
  const derived = deriveShipmentWeight(t.quantity, t.pieceWeightG, t.palletCount);
  if (!derived) return "";
  return String(derived.totalLb) === t.shipmentWeightLb ? t.shipmentWeightLb : "";
}

function seedFreightRef(t: TabState | undefined): string {
  if (!t) return "";
  const suggestion = suggestDomesticFreight(
    t.domesticMode,
    t.originState,
    num(t.shipmentWeightLb),
  );
  if (!suggestion) return "";
  return suggestion.total.toFixed(2) === t.freight ? t.freight : "";
}

const STATES_BY_ZONE = Object.entries(ZONE_LABELS).map(([zone, label]) => ({
  zone,
  label,
  states: Object.keys(STATE_TO_ZONE)
    .filter((st) => STATE_TO_ZONE[st] === zone)
    .sort(),
}));

// Pricing calculator client component. All math is dollar-and-percent simple
// arithmetic, derived from input strings live as the user types. Inputs are
// kept as strings (with comma formatting for dollars) so we can render
// exactly what the user typed and re-parse to numbers per render.

type Mode = "markup" | "gross-margin";
type VendorMode = "existing" | "new";
// Shipping origin — affects whether duties apply. "usa" treats the duties
// percentage as zero and hides the input; "international" exposes it. The
// product cost stays whatever the user types regardless of origin.
type ShippingOrigin = "usa" | "international";

// Domestic mode v1 (task #157). Parallel to shippingMode (ocean/air) but
// for USA/domestic shipments. FTL = full truckload (ALG-style broker
// quotes ~$1,300–$2,675 in the calibration sample). LTL = less-than-
// truckload (TQL/TForce-style ~$430–$560). Purely informational — the
// landed-cost math is identical for both modes because the rep types the
// final freight cost. The mode drives rate-history segmentation.
type DomesticMode = "ftl" | "ltl";

// Incoterms 2020 for international shipments. Each term flips which cost
// inputs the buyer is responsible for. The matrix below (INCOTERM_FIELDS)
// is the source of truth — change there to update the visible inputs.
type Incoterm = "EXW" | "FOB" | "CFR" | "CIF" | "DAP" | "DDP";

const INCOTERM_LABELS: Record<Incoterm, string> = {
  EXW: "EXW — Ex Works",
  FOB: "FOB — Free On Board",
  CFR: "CFR — Cost & Freight",
  CIF: "CIF — Cost, Insurance & Freight",
  DAP: "DAP — Delivered at Place",
  DDP: "DDP — Delivered Duty Paid",
};

const INCOTERM_DESCRIPTIONS: Record<Incoterm, string> = {
  EXW: "You pay everything from the supplier's door — international freight, insurance, duties, and customs clearance.",
  FOB: "Supplier delivers to the ship at the origin port. You pay international freight, insurance, duties, and customs clearance.",
  CFR: "Supplier pays freight to the destination port. You pay insurance, duties, and customs clearance.",
  CIF: "Supplier pays freight + insurance to the destination port. You pay duties and customs clearance.",
  DAP: "Supplier delivers to the place you name. You pay duties and customs clearance.",
  DDP: "Supplier handles everything including duties. Your only extras are lab testing and any other miscellaneous fees.",
};

// Which buyer-side cost fields show up for each Incoterm. Lab testing and
// "other fees" are always shown (constants across all terms).
const INCOTERM_FIELDS: Record<
  Incoterm,
  { freight: boolean; insurance: boolean; duties: boolean; customs: boolean }
> = {
  EXW: { freight: true, insurance: true, duties: true, customs: true },
  FOB: { freight: true, insurance: true, duties: true, customs: true },
  CFR: { freight: false, insurance: true, duties: true, customs: true },
  CIF: { freight: false, insurance: false, duties: true, customs: true },
  DAP: { freight: false, insurance: false, duties: true, customs: true },
  DDP: { freight: false, insurance: false, duties: false, customs: false },
};

// Per-workflow-product dropdown option passed in from the server.
export type WorkflowProductOption = {
  uid: string;
  label: string;
  sub: string | null;
  // Pre-fill value for the calculator's quantity input when the user picks
  // this product. Already formatted with commas if applicable.
  quantity: string | null;
  // "stock" products skip the inbound-cost section because the landed cost
  // is already known in Fishbowl. Optional for back-compat — older workflow
  // products without the field behave like "purchase".
  sourceMode?: "purchase" | "stock";
  // PC-manufactured gummy: identity of the pinned formula from the Formula
  // catalog. When present the calculator offers "Import cost from formula",
  // which pulls the live True Cost breakdown from /api/formulas/[id]
  // (costingComputed). versionNum is the formula's DISPLAY version (the
  // issued version shown in the editor meta strip, e.g. 2 → "v2") — NOT the
  // internal version-row counter the detail API reports.
  pinnedFormula?: {
    formulaId: string;
    formulaNumber: number;
    versionNum: number;
  } | null;
  // Fishbowl inventory average cost per unit (products.avg_cost, synced
  // nightly from partcost.avgCost). When the product is picked with
  // Source = "Existing stock", Cost per unit pre-fills with this value —
  // it IS the landed cost, which is why stock products skip the entire
  // inbound-costs section. Null = no cost history in Fishbowl yet.
  stockAvgCost?: number | null;
  /**
   * Fishbowl on-hand quantity (products.qty_on_hand), in the product's own
   * unit, and when the sync last said so. An average cost outlives the last
   * piece, so without this an Existing-stock line prices stock that does not
   * exist. Null = never synced: shown as unverified, never treated as zero.
   */
  stockQtyOnHand?: number | null;
  stockQtyOnHandAt?: string | null;
};

// Row shape we get back from the vendors table search. Mirrors the columns
// declared by the vendors schema migration.
type VendorRow = {
  id: string;
  name: string;
};

// State machine for the "Import cost from formula" action (task #165).
// The fetch is live-on-click — we intentionally never snapshot dollar
// values at pin time, so a re-saved formula reprices on the next import.
type FormulaImportState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "done";
      /** True Cost converted to the calculator's sales unit ($/1,000 pcs). */
      perUnit: number;
      /** Per-piece component breakdown straight off costingComputed. */
      breakdown: {
        material: number | null;
        labor: number | null;
        overhead: number | null;
        testing: number | null;
      };
      /** True Cost / gummy (topDec-rounded, same as the Costing tab). */
      totalPerPiece: number | null;
      /** Macro denominations — mirror the Costing tab's COSTS card. */
      costPerKg: number | null;
      totalBatchCost: number | null;
      /** created_at of the version the costing came from — freshness stamp. */
      savedAt: string | null;
      /** v69: the Costing tab's saved what-if scenarios ({name, qty in
       *  gummies}). Rendered as quick-pick pills — clicking one stamps the
       *  calculator's Quantity, which re-imports at that run size. */
      scenarios: Array<{ id: string; name: string; qty: number }>;
      /** The formula's saved Target Yield (pieces) — the "Base" pill. */
      baseYieldUnits: number;
    };

const VENDOR_SEARCH_LIMIT = 12;

// ---------- input formatters ----------

function formatValueInput(raw: string): string {
  const cleaned = raw.replace(/[^\d.]/g, "");
  const firstDot = cleaned.indexOf(".");
  const safe =
    firstDot === -1
      ? cleaned
      : cleaned.slice(0, firstDot + 1) + cleaned.slice(firstDot + 1).replace(/\./g, "");
  const [intPart, decPart] = safe.split(".");
  const withCommas = (intPart || "").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  if (decPart === undefined) return withCommas;
  return `${withCommas}.${decPart.slice(0, 2)}`;
}

function formatPercentInput(raw: string): string {
  const cleaned = raw.replace(/[^\d.]/g, "");
  const firstDot = cleaned.indexOf(".");
  const safe =
    firstDot === -1
      ? cleaned
      : cleaned.slice(0, firstDot + 1) + cleaned.slice(firstDot + 1).replace(/\./g, "");
  const [intPart, decPart] = safe.split(".");
  if (decPart === undefined) return intPart;
  return `${intPart}.${decPart.slice(0, 4)}`;
}

function formatQtyInput(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function num(formatted: string): number {
  const cleaned = formatted.replace(/,/g, "");
  if (cleaned.trim() === "") return 0;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

// Kept as a separate formatter in case we ever want sub-cent precision back,
// but for now every price/cost display uses 2 decimal places — the per-unit
// values were too noisy when shown to 4 decimals.
const usdFine = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const pct = new Intl.NumberFormat("en-US", {
  style: "percent",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

// Escape a value for safe interpolation into the issued-quote HTML. We're
// building the doc as a raw string before window.open()ing it, so any
// customer/vendor/product field could otherwise inject markup.
function htmlEscape(s: string | number | null | undefined): string {
  if (s === null || s === undefined) return "";
  const str = String(s);
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Tiny "just now / 2m ago" helper used in the save-status text. Lives here
// to avoid pulling in a full date library for one label.
function relativeFromNow(iso: string): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (diffSec < 30) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  return `${day}d ago`;
}

// ----------------------------------------------------------------------
// Customer-facing quote PDF builder.
// Spits out a complete self-contained HTML document we can window.open()
// and then trigger window.print() on. Styled with PharmaCenter brand
// tokens lifted from the Packing List generator so the two documents
// feel like a matched set.
//
// `lineItems` is whatever the calculator's tabs computed to — one row per
// tab. The `notes` and `terms` blocks are baked in (from the Excel quote
// template the team currently uses).
// ----------------------------------------------------------------------
export type QuoteLineItem = {
  itemRef: string;       // e.g. "ITEM 1"
  description: string;
  quantity: number;
  unitPrice: number;
  /** Which scenario this row came from. Present = the row joins the
   *  scenario chooser in the quote window's strip, so the person looking
   *  at the document decides whether the customer sees it. Absent = an
   *  ordinary row that is always on the sheet. */
  scenarioName?: string;
  /** false renders the row hidden — it is on the sheet, ready to be
   *  ticked, but out of the table and out of the Total until it is.
   *  Absent means shown, which is every caller that predates this. */
  selected?: boolean;
};

export function buildQuoteHtml(args: {
  customerName: string | null;
  customerAddress: string | null;       // multi-line ok
  customerContact: string | null;       // e.g. for new customers
  customerEmail: string | null;
  workflowLabel: string | null;         // doubles as the QUOTE #
  preparerName: string;
  preparerEmail: string;
  lineItems: QuoteLineItem[];
  /** Every scenario this costing can price, whether or not it is on the
   *  sheet yet. The quote window's chooser is built from these, so a
   *  version issued BEFORE a scenario existed — or before this feature —
   *  can still have it ticked on: the row is built from the option on the
   *  spot. Absent/empty = no chooser, which is every caller that predates
   *  scenarios. */
  /** True when the rows are ALTERNATIVES — the same job at different
   *  volumes — rather than separate items being bought together. Adding
   *  1,500 bottles to 7,380 is not a figure anybody quotes, so the Total
   *  steps aside while more than one is showing. False (the default) is a
   *  normal multi-item quote, where the Total is the point and nothing
   *  touches it. */
  rowsAreAlternatives?: boolean;
  scenarioOptions?: {
    name: string;
    description: string;
    quantity: number;
    unitPrice: number;
  }[];
  // Optional "Back to workflow" pill rendered in the quote tab's top-left.
  // When backUrl is null we skip the pill entirely (e.g. the calculator
  // wasn't launched from a workflow).
  backUrl: string | null;
  backLabel: string | null;
  // Previously-saved customer-facing quote versions for this workflow.
  // Empty array means "fresh popup — synthesise a single Version 1 tab
  // from lineItems above". Each tab carries a full sheet HTML snapshot.
  initialTabs: IssuedQuoteTab[];
  /** Save the versions as soon as the popup opens, without waiting for a
   *  click. Used when the caller supplied the versions itself (a costing
   *  board turning each scenario into one) — there is nothing for the user
   *  to do first, and an unrecorded quote is the failure being fixed. */
  autoSaveOnOpen?: boolean;
  /** True when this popup is ISSUING a quote — the sheet it was built with
   *  is a new version, not a reopening of history. With saved versions
   *  present the popup used to show those and silently discard the sheet it
   *  had just built, which is why a second quote could never be recorded.
   *  Now it appends the new sheet as the next version and opens on it. */
  issuingNew?: boolean;
  /** Which of initialTabs to open on. Absent = the first one. Lets a caller
   *  outside the calculator (the workflow page's Issued quotes list) open
   *  straight to the version that was clicked. */
  startTabId?: string;
  // Whether the popup's Save button should be active. False = no workflow
  // context, so we render a disabled, explanatory pill instead.
  saveEnabled: boolean;
  /** The line under the PharmaCenter wordmark. It was hardcoded "Bulk
   *  Quote", so a Contract Packaging or Finished Product quote went to the
   *  customer describing itself as bulk. Defaults to "Quote" rather than
   *  guessing when a caller has not said. */
  quoteKind?: string;
}): string {
  const today = new Date();
  const validUntil = new Date(today);
  validUntil.setDate(validUntil.getDate() + 15);
  const fmtDate = (d: Date) =>
    d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
  const fmtMoney = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  // Unticked scenario rows are on the sheet but out of the table, so they
  // are out of the Total too — the script below keeps the two in step as
  // the chooser is used.
  const total = args.lineItems.reduce(
    (sum, li) =>
      li.selected === false ? sum : sum + li.unitPrice * li.quantity,
    0,
  );

  const itemRowsHtml = args.lineItems
    .map((li, idx) => `
      <tr data-row${li.scenarioName ? ` data-scenario="${htmlEscape(li.scenarioName)}"` : ""}${li.selected === false ? ' class="q-items__row--off"' : ""}>
        <td class="q-items__item" contenteditable="true">${htmlEscape(li.itemRef || `ITEM ${idx + 1}`)}</td>
        <td class="q-items__desc" contenteditable="true">${htmlEscape(li.description)}</td>
        <td class="q-items__qty" contenteditable="true" data-qty>${li.quantity.toLocaleString("en-US")}</td>
        <td class="q-items__price" contenteditable="true" data-price>${htmlEscape(fmtMoney.format(li.unitPrice))}</td>
        <td class="q-items__amount" data-amount>${htmlEscape(fmtMoney.format(li.unitPrice * li.quantity))}</td>
      </tr>
    `).join("");

  // No padding rows — the table sits tight against the real line items so
  // a one-item quote doesn't look like it has half a page of empty rows.

  // Optional "Back to workflow" pill in the top-left of the quote tab. Only
  // rendered when we have an absolute URL to send the user to. Hidden in
  // print via the .q-back rule above. target="_top" so it replaces the
  // Blob-URL tab instead of opening yet another window.
  const backPillHtml =
    args.backUrl && args.backLabel
      ? `<a class="q-back" href="${htmlEscape(args.backUrl)}" target="_top" rel="noopener"><span aria-hidden="true">&larr;</span> ${htmlEscape(args.backLabel)}</a>`
      : "";

  // Serialise the initial saved tabs as JSON for client-side hydration.
  // We escape forward slash and ampersands so the script tag terminator
  // (</script>) and < cannot appear inside the JSON payload. The popup's
  // bootstrap script reads this from the inline JSON script tag.
  const startTabIdJson = JSON.stringify(args.startTabId ?? null);
  const issuingNewJson = args.issuingNew ? "true" : "false";
  const initialTabsJson = JSON.stringify(args.initialTabs)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
  const scenarioOptionsJson = JSON.stringify(args.scenarioOptions ?? [])
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");

  const preparedForLines: string[] = [];
  if (args.customerName) preparedForLines.push(args.customerName);
  if (args.customerAddress) {
    for (const line of args.customerAddress.split(/\r?\n/)) {
      const t = line.trim();
      if (t) preparedForLines.push(t);
    }
  }
  if (args.customerContact && !preparedForLines.includes(args.customerContact)) {
    preparedForLines.push(args.customerContact);
  }
  if (args.customerEmail && !preparedForLines.includes(args.customerEmail)) {
    preparedForLines.push(args.customerEmail);
  }
  const preparedForHtml = preparedForLines
    .map((l, i) => `<div class="q-prep__line${i === 0 ? " q-prep__line--strong" : ""}" contenteditable="true">${htmlEscape(l)}</div>`)
    .join("");

  const quoteNumber = args.workflowLabel ?? "—";
  const preparedBy = args.preparerName?.trim() || args.preparerEmail || "Sales";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Quote ${htmlEscape(quoteNumber)} · ${htmlEscape(args.customerName ?? "PharmaCenter")}</title>
<style>
  /* PharmaCenter brand tokens — lifted from the Packing List stylesheet so
     this quote sits next to it as a matched pair. */
  :root {
    --teal-900:#0f4a56;
    --teal-700:#1d6c7b;
    --teal-500:#3a8d9c;
    --sage-700:#5f8e3a;
    --sage-500:#7fb04f;
    --cream:#f6efe3;
    --cream-soft:#fbf6ec;
    --paper:#fffdf8;
    --ink:#1f2a2d;
    --ink-2:#415056;
    --ink-3:#8a9498;
    --line:#e3dcc9;
    --line-2:#efe9da;
    --bg:#e7ddc8;
    --sans:"Nunito", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, Arial, sans-serif;
    --serif:"Cormorant Garamond", Georgia, serif;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    background: var(--bg);
    color: var(--ink);
    font-family: var(--sans);
    font-size: 10.5pt;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
    font-feature-settings: "tnum" 1;
  }
  .q-stage {
    display: flex; justify-content: center; padding: 26px 0 60px;
  }
  .q-sheet {
    width: 8.5in;
    min-height: 11in;
    background: var(--paper);
    padding: 0.62in;
    display: flex; flex-direction: column;
    box-shadow: 0 1px 0 rgba(15,74,86,.04), 0 18px 44px -22px rgba(15,74,86,.32);
  }

  /* Letterhead ----------------------------------------------------- */
  .q-lh {
    display: flex; align-items: flex-start; justify-content: space-between;
    gap: 24px; padding-bottom: 14px;
    border-bottom: 2.5px solid var(--teal-700);
  }
  .q-lh__brand {
    display: flex; flex-direction: column; gap: 4px;
  }
  .q-lh__co {
    font-family: var(--serif);
    font-size: 30px; font-weight: 500; line-height: 1;
    color: var(--teal-900); letter-spacing: -0.01em;
  }
  .q-lh__tag {
    font-size: 9px; font-weight: 700; letter-spacing: 0.18em;
    text-transform: uppercase; color: var(--sage-700);
  }
  .q-lh__info {
    text-align: right; font-size: 8.8px; line-height: 1.62; color: var(--ink-2);
  }
  .q-lh__addr-label {
    font-size: 9.6px; font-weight: 700; color: var(--teal-900);
  }
  .q-lh__addr {
    margin-top: 5px; color: var(--teal-700); font-weight: 700; font-size: 9.4px;
    white-space: pre-line;
  }

  /* Title band ---------------------------------------------------- */
  .q-title {
    display: flex; align-items: flex-end; justify-content: space-between;
    padding-top: 16px; margin-bottom: 6px;
  }
  .q-title h1 {
    margin: 0;
    font-family: var(--serif);
    font-size: 56px; font-weight: 500; letter-spacing: -0.005em;
    color: var(--teal-900); line-height: 0.9;
  }
  .q-title__meta {
    display: grid;
    grid-template-columns: auto auto;
    gap: 6px 14px;
    text-align: right;
    font-size: 9px;
  }
  .q-title__meta dt {
    font-weight: 700; letter-spacing: 0.16em; text-transform: uppercase;
    color: var(--ink-3);
  }
  .q-title__meta dd {
    margin: 0; font-weight: 600; color: var(--ink); font-size: 11px;
  }

  /* Prepared For block ------------------------------------------- */
  .q-prep {
    margin-top: 22px; display: flex; gap: 32px;
  }
  .q-prep__col {
    flex: 1;
  }
  .q-prep__heading {
    font-size: 8.5px; font-weight: 700; letter-spacing: 0.18em;
    text-transform: uppercase; color: var(--ink-3);
    border-bottom: 1px solid var(--line); padding-bottom: 4px; margin-bottom: 8px;
  }
  .q-prep__line { font-size: 11px; color: var(--ink-2); line-height: 1.45; }
  .q-prep__line--strong { font-weight: 700; color: var(--teal-900); font-size: 12.5px; }

  /* Items table -------------------------------------------------- */
  .q-items {
    margin-top: 22px;
    border-collapse: collapse;
    width: 100%;
  }
  .q-items thead th {
    background: var(--cream);
    color: var(--teal-900);
    font-size: 8.5px; font-weight: 700; letter-spacing: 0.14em;
    text-transform: uppercase;
    text-align: left;
    padding: 8px 10px;
    border-bottom: 1.5px solid var(--teal-700);
  }
  .q-items th.q-items__qty,
  .q-items th.q-items__price,
  .q-items th.q-items__amount { text-align: right; }
  .q-items td {
    padding: 10px;
    font-size: 10.5px;
    border-bottom: 1px solid var(--line-2);
    vertical-align: top;
  }
  /* The Items cell holds a part number, and 80px broke "PC-BK-0175" over
     two lines — a browser will break at the hyphens when the column is too
     narrow. 120px fits a PC-XX-0000 code with room to spare, and because
     the table is auto-layout this is a floor rather than a cap: a longer
     hand-typed label widens the column, and only wraps once Description
     has no more room to give. */
  .q-items__item {
    width: 120px;
    min-width: 120px;
    font-weight: 700;
    color: var(--teal-700);
    font-size: 9.5px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .q-items__desc { color: var(--ink); }
  .q-items__qty { width: 80px; text-align: right; font-variant-numeric: tabular-nums; }
  .q-items__price { width: 110px; text-align: right; font-variant-numeric: tabular-nums; }
  .q-items__amount { width: 130px; text-align: right; font-variant-numeric: tabular-nums; font-weight: 600; }

  .q-totals {
    display: flex; justify-content: flex-end; align-items: center;
    gap: 14px;
    margin-top: 14px;
  }
  .q-totals__inner {
    min-width: 280px; display: grid; grid-template-columns: auto auto;
    gap: 6px 18px; align-items: center;
  }
  .q-totals dt { font-size: 9px; font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase; color: var(--ink-3); text-align: right; }
  .q-totals dd { margin: 0; font-size: 14px; font-weight: 700; color: var(--teal-900); text-align: right; font-variant-numeric: tabular-nums; }
  .q-totals .q-totals__grand dd { font-size: 17px; }

  /* Notes block --------------------------------------------------- */
  .q-notes {
    margin-top: 18px; padding: 12px 14px;
    background: var(--cream-soft); border: 1px solid var(--line);
    border-radius: 8px;
  }
  .q-notes__heading {
    font-size: 8.5px; font-weight: 700; letter-spacing: 0.18em; text-transform: uppercase;
    color: var(--ink-3); margin-bottom: 6px;
  }
  .q-notes ul { margin: 0; padding-left: 18px; font-size: 10px; color: var(--ink-2); }
  .q-notes li { margin: 2px 0; }

  /* Preparer line ------------------------------------------------- */
  .q-prepared-by {
    margin-top: 18px;
    font-size: 10px; color: var(--ink-2);
  }
  .q-prepared-by strong { color: var(--teal-900); }

  /* Terms --------------------------------------------------------- */
  .q-terms {
    margin-top: 22px; padding-top: 14px;
    border-top: 1px solid var(--line);
    page-break-before: always;
  }
  .q-terms__title {
    font-size: 10px; font-weight: 800; letter-spacing: 0.14em; text-transform: uppercase;
    color: var(--teal-900); margin-bottom: 10px;
  }
  .q-terms p { margin: 6px 0; font-size: 9.5px; line-height: 1.55; color: var(--ink-2); }
  .q-terms strong { color: var(--teal-900); }

  /* Signature block --------------------------------------------- */
  .q-sign {
    margin-top: 26px; padding-top: 18px;
    border-top: 2px solid var(--teal-700);
  }
  .q-sign__heading {
    font-size: 10px; font-weight: 800; letter-spacing: 0.14em; text-transform: uppercase;
    color: var(--teal-900); margin-bottom: 18px;
  }
  .q-sign__grid {
    display: grid; grid-template-columns: 1.4fr 1.6fr 1fr;
    gap: 22px;
  }
  .q-sign__cell { display: flex; flex-direction: column; }
  .q-sign__line {
    border-bottom: 1.2px solid var(--ink); height: 26px;
  }
  .q-sign__caption {
    margin-top: 4px;
    font-size: 8.5px; font-weight: 700; letter-spacing: 0.16em; text-transform: uppercase;
    color: var(--ink-3);
  }

  /* Editable affordance --------------------------------------- */
  /* Subtle hover/focus halo so users know the fields are editable
     without it looking like a form on the printed PDF. */
  [contenteditable="true"] { outline: none; transition: background-color 0.15s; }
  [contenteditable="true"]:hover {
    background: rgba(29, 108, 123, 0.05);
    box-shadow: 0 0 0 2px rgba(29, 108, 123, 0.12);
    border-radius: 3px;
  }
  [contenteditable="true"]:focus {
    background: rgba(29, 108, 123, 0.08);
    box-shadow: 0 0 0 2px rgba(29, 108, 123, 0.35);
    border-radius: 3px;
  }

  /* Floating toolbar --------------------------------------- */
  .q-toolbar {
    position: fixed; top: 16px; right: 16px; z-index: 100;
    display: flex; gap: 8px; align-items: center;
    padding: 8px 12px;
    background: #fff;
    border: 1px solid var(--line);
    border-radius: 10px;
    box-shadow: 0 4px 16px rgba(15, 74, 86, 0.18);
  }
  .q-toolbar__hint {
    font-size: 11px; color: var(--ink-3); margin-right: 4px;
  }
  .q-toolbar__btn {
    background: var(--teal-700); color: #fff;
    border: 1px solid var(--teal-900);
    padding: 7px 14px;
    border-radius: 7px;
    font-size: 13px; font-weight: 600; cursor: pointer;
    font-family: inherit;
  }
  .q-toolbar__btn:hover { background: var(--teal-900); }
  /* Back-to-workflow pill — sits as the first item in the Versions bar
     so it doesn't overlap the + New version / Save controls. Mirrors
     the same pill used on /pricing for visual consistency. Hidden in
     print. */
  .q-back {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 6px 12px;
    background: #fff;
    border: 1px solid var(--line);
    border-radius: 999px;
    font-size: 12px; font-weight: 700;
    color: var(--teal-900);
    text-decoration: none;
    white-space: nowrap;
    margin-right: 4px;
  }
  .q-back:hover { background: #fffdf8; }
  /* Show-total checkbox lives next to the Total row, on its left. The
     print-hide rule on .q-totals__toggle below removes it from the printed
     PDF. When the checkbox is unchecked the inner dl gets
     .q-totals--hidden, which collapses the number but leaves the toggle
     visible so the editor can flip it back. */
  .q-totals__toggle {
    display: inline-flex; align-items: center; gap: 6px;
    font-size: 11px; color: var(--ink-3);
    background: var(--cream-soft); border: 1px dashed var(--line);
    border-radius: 6px; padding: 4px 8px; cursor: pointer;
    user-select: none;
  }
  .q-totals__toggle input { margin: 0; cursor: pointer; }
  .q-totals--hidden { visibility: hidden; }
  /* An unticked scenario row. display:none keeps it out of the table, the
     Total and the printed page while leaving it in the document, so
     ticking it back puts it where it was -- edits included. */
  .q-items__row--off { display: none; }
  /* Scenario chooser, in the editor strip beside the version chips. Same
     chrome as everything else up there, so it is hidden in print. */
  .q-scen { display: inline-flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .q-scen__item {
    display: inline-flex; align-items: center; gap: 5px;
    font-size: 12px; font-weight: 600; color: var(--teal-900);
    cursor: pointer; user-select: none;
  }
  .q-scen__item input { margin: 0; cursor: pointer; }

  /* Version tab bar -------------------------------------------------
     Excel-style strip above the quote sheet. Each chip is one saved
     version. The active chip is highlighted; the + chip adds a fresh
     clone of the current tab; the pencil on the active chip renames it
     (double-click renames any chip); the small x deletes (with confirm).
     Hidden in print. */
  .q-tabs {
    position: sticky; top: 0; z-index: 80;
    background: var(--cream-soft);
    border-bottom: 1px solid var(--line);
    padding: 8px 16px;
    display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
  }
  .q-tabs__label {
    font-size: 11px; font-weight: 700; letter-spacing: 0.08em;
    text-transform: uppercase; color: var(--ink-3);
    margin-right: 8px;
  }
  .q-tabs__chip {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 5px 12px;
    background: #fff;
    border: 1px solid var(--line);
    border-radius: 999px;
    font-size: 12px; font-weight: 600;
    color: var(--ink-2, #415056);
    cursor: pointer;
    font-family: inherit;
    user-select: none;
  }
  .q-tabs__chip:hover { background: var(--paper, #fffdf8); }
  .q-tabs__chip--active {
    background: var(--teal-700, #1d6c7b); color: #fff;
    border-color: var(--teal-900, #0f4a56);
  }
  .q-tabs__chip--active:hover { background: var(--teal-900, #0f4a56); }
  .q-tabs__chip .q-tabs__x {
    display: inline-flex; align-items: center; justify-content: center;
    width: 14px; height: 14px;
    border-radius: 50%;
    font-size: 13px; line-height: 1;
    opacity: 0.55;
  }
  .q-tabs__chip .q-tabs__x:hover { opacity: 1; }
  /* Rename affordance. Renaming has always worked by double-clicking a
     chip, and nobody found it -- a title tooltip is not an affordance. It
     shows on the ACTIVE chip only, so the strip stays readable when there
     are six versions; double-click still renames any of them. */
  .q-tabs__chip .q-tabs__pen {
    display: inline-flex; align-items: center; justify-content: center;
    width: 14px; height: 14px;
    font-size: 11px; line-height: 1;
    opacity: 0.65;
  }
  .q-tabs__chip .q-tabs__pen:hover { opacity: 1; }
  .q-tabs__add {
    background: transparent; border: 1px dashed var(--line);
    color: var(--teal-900, #0f4a56);
  }
  .q-tabs__hint {
    margin-left: auto;
    font-size: 11px; color: var(--ink-3);
  }
  .q-tabs__print {
    background: #fff; color: var(--teal-900, #0f4a56);
    border: 1px solid var(--teal-700, #1d6c7b);
    padding: 6px 14px; border-radius: 7px;
    font-size: 12px; font-weight: 700; cursor: pointer;
    font-family: inherit;
  }
  .q-tabs__print:hover { background: var(--paper, #fffdf8); }
  .q-tabs__save {
    background: var(--teal-700, #1d6c7b); color: #fff;
    border: 1px solid var(--teal-900, #0f4a56);
    padding: 6px 14px; border-radius: 7px;
    font-size: 12px; font-weight: 700; cursor: pointer;
    font-family: inherit;
  }
  .q-tabs__save:hover { background: var(--teal-900, #0f4a56); }
  .q-tabs__save:disabled {
    background: #c7d2d6; border-color: #b6c1c5;
    color: #fff; cursor: not-allowed;
  }
  .q-tabs__status {
    font-size: 11px; color: var(--ink-3); margin: 0 6px;
    min-width: 60px;
  }
  .q-tabs__status--ok { color: var(--teal-700, #1d6c7b); }
  .q-tabs__status--err { color: #8b2f2f; }

  /* Print ---------------------------------------------------- */
  @page { margin: 0.4in; size: letter; }
  @media print {
    body { background: #fff !important; }
    .q-stage { padding: 0 !important; }
    .q-sheet { box-shadow: none !important; }
    /* Hide editing chrome on the printed copy. */
    .q-toolbar { display: none !important; }
    .q-back { display: none !important; }
    .q-tabs { display: none !important; }
    .q-totals__toggle { display: none !important; }
    [contenteditable="true"]:hover,
    [contenteditable="true"]:focus {
      background: transparent !important;
      box-shadow: none !important;
    }
  }
</style>
</head>
<body>
  <!-- Single editor strip. Holds the Back-to-workflow pill, the
       Versions chips, and both action buttons (Print + Save versions)
       so they can't overlap one another. The whole bar is hidden in
       print. -->
  <div class="q-tabs" id="q-tabs" aria-hidden="true">
    ${backPillHtml}
    <span class="q-tabs__label">Versions</span>
    <span id="q-tabs-chips" style="display:inline-flex; gap:6px; flex-wrap:wrap;"></span>
    <button type="button" class="q-tabs__chip q-tabs__add" id="q-tabs-add">+ New version</button>
    <span class="q-scen" id="q-scen" style="display:none;"></span>
    <span class="q-tabs__hint">Editable — click any field</span>
    <span class="q-tabs__status" id="q-tabs-status"></span>
    <button type="button" class="q-tabs__print" id="q-print-btn" title="Open the browser print dialog — choose Save as PDF to download.">Print / PDF</button>
    <button type="button" class="q-tabs__save" id="q-tabs-save"${args.saveEnabled ? "" : " disabled"} title="${args.saveEnabled ? "Save all versions to this workflow" : "Open from a workflow to save versions"}">Save versions</button>
  </div>
  <script type="application/json" id="q-initial-tabs-json">${initialTabsJson}</script>
  <script type="application/json" id="q-start-tab-json">${startTabIdJson}</script>
  <script type="application/json" id="q-scenarios-json">${scenarioOptionsJson}</script>
  <div class="q-stage">
    <div class="q-sheet">

      <header class="q-lh">
        <div class="q-lh__brand">
          <div class="q-lh__co">PharmaCenter</div>
          <div class="q-lh__tag">${htmlEscape(args.quoteKind || "Quote")}</div>
        </div>
        <div class="q-lh__info">
          <div class="q-lh__addr-label">PharmaCenter, LLC</div>
          <div class="q-lh__addr">15851 SW 41st Street, Suite #300
Davie, FL 33331
(954) 384-8728</div>
        </div>
      </header>

      <section class="q-title">
        <h1>Quote</h1>
        <dl class="q-title__meta">
          <dt>Prepared Date</dt><dd contenteditable="true">${htmlEscape(fmtDate(today))}</dd>
          <dt>Valid Until</dt><dd contenteditable="true">${htmlEscape(fmtDate(validUntil))}</dd>
          <dt>Quote&nbsp;#</dt><dd class="q-quote-no" contenteditable="true">${htmlEscape(quoteNumber)}</dd>
        </dl>
      </section>

      <section class="q-prep">
        <div class="q-prep__col">
          <div class="q-prep__heading">Prepared For</div>
          ${preparedForHtml || '<div class="q-prep__line" contenteditable="true">—</div>'}
        </div>
      </section>

      <table class="q-items">
        <thead>
          <tr>
            <th class="q-items__item">Items</th>
            <th class="q-items__desc">Description</th>
            <th class="q-items__qty">Quantity</th>
            <th class="q-items__price">Price</th>
            <th class="q-items__amount">Amount</th>
          </tr>
        </thead>
        <tbody>
          ${itemRowsHtml}
        </tbody>
      </table>

      <div class="q-totals" id="q-totals-block">
        <label class="q-totals__toggle" aria-hidden="true">
          <input type="checkbox" id="q-show-total" checked />
          <span>Show total</span>
        </label>
        <dl class="q-totals__inner q-totals__grand" id="q-totals-dl">
          <dt>Total</dt>
          <dd data-total>${htmlEscape(fmtMoney.format(total))}</dd>
        </dl>
      </div>

      <div class="q-notes">
        <div class="q-notes__heading">Notes</div>
        <ul contenteditable="true">
          <li>All pricing is ex-works PharmaCenter LLC (Davie, FL).</li>
          <li>Pallet fee of $18.00 will be applied per pallet unless replacements in good condition are provided.</li>
        </ul>
      </div>

      <p class="q-prepared-by" contenteditable="true">
        This quote was prepared by <strong>${htmlEscape(preparedBy)}</strong>.
        If you have any questions concerning this quotation, contact ${htmlEscape(preparedBy)} at (954) 384-8728 or ${htmlEscape(args.preparerEmail || "sales@pharmacenterusa.com")}.
      </p>

      <section class="q-terms">
        <div class="q-terms__title">This quotation is subject to the following terms and conditions:</div>
        <p>The ability of PharmaCenter, LLC to manufacture or package product(s) will depend upon the combination of ingredients, bulk product and/or packaging components and their behaviours on production equipment. This will be determined on the equipment during the manufacturing of your order. Additionally, if non-stock ingredients and/or packaging components are included, additional testing and verification may be needed, and manufacturing/packaging restrictions may be encountered.</p>

        <p><strong>APPROVAL:</strong> To approve an order for the proceeding quoted product(s)/service(s), please sign, and return the quote with purchase order. Digital signatures from authorized personnel shall be considered adequate for approval. For additional order information please contact your account manager.</p>

        <p><strong>ACKNOWLEDGMENT:</strong> The information and Product(s)/service(s) herein are to the best of PharmaCenter, LLC's knowledge, true, and accurate. PharmaCenter, LLC warrants that it will manufacture/package products, or cause to have manufactured/packaged the Product(s) in conformity with all the information, formulas and specifications set forth herein. Provided the Product(s) were handled with reasonable care after leaving PharmaCenter LLC's possession, and within no later than fifteen (15) business days after arrival of products at customer's location, a written notice to PharmaCenter, LLC should be given of any defect or failure to conform with the herein specifications. PharmaCenter LLC at its option agrees to provide a credit in the amount of the purchase price of the non-confirming products, or to replace such products. PharmaCenter LLC shall not be responsible for any delay in the performance or orders or in the delivery of the products, or for any loss or damages arising from such delay, if such delay is directly or indirectly caused by, or arises from events beyond our control, including but not limited to strikes or other labor difficulties, fire, flood, accidents, riots, electrical or other power failure or shortage, delays or defaults of carriers or customs, failure or curtailment in PharmaCenter LLC's usual sources of supply or government orders. No warranty is given or is to be implied in respect of any recommendations or suggestions which may be made or that any use will not infringe any intellectual property. Customer acknowledges that this order may contain proprietary ingredients, which are subject to specifications, guidelines, and protection under the law. Customer represents and agrees to follow all guidelines and specifications for any proprietary product(s). Due to manufacturing of customer Product(s), Customers may be subject to an industry standard 10% overage of the quantity ordered, a percentage that will be reflected on the Customer's Invoice.</p>

        <p><strong>FINANCIAL TERMS:</strong> Please contact your account manager or PharmaCenter, LLC's finance department for payment terms beyond those represented herein by this final quote.</p>

        <p><strong>PURCHASE ORDER STATEMENTS:</strong> PharmaCenter, LLC will not accept any order accompanied by any purchase terms and conditions statements without prior authorization by an officer of PharmaCenter, LLC.</p>

        <p><strong>CONFIDENTIALITY:</strong> This document and the information within this document, including the product formula, is confidential information. Nothing contained herein may be disclosed to any third party without PharmaCenter LLC's prior approval. DO NOT use this document or the information contained within this document to obtain a competitive quote(s).</p>

        <p><strong>PRODUCT SAFETY:</strong> Persons taking prescription or OTC medications should consult with a healthcare professional prior to taking any dietary supplements.</p>

        <p><strong>SHIPMENT:</strong> Lead times are contingent upon receipt and lab release of all materials and packaging components at time of order. To ensure your inventory is not disrupted by the newly mandated, additional testing requirements of the FDA, we strongly encourage you to incorporate a few extra weeks into your inventory level review to minimize the impact new ingredient testing requirements may have throughout the supply chain. PharmaCenter is not responsible for any loss or damaged items that may occur during delivery or shipping of goods to the customer's location.</p>

        <p><strong>SHELF LIFE:</strong> Suggested Expiration Date from Date of Manufacture *3 year* Initial shelf-life estimate based on ingredients and similar product data which has been collected from properly-stored materials. Each unique combination of ingredients, packaging, and storage conditions present uncertainty to the shelf-life estimate. This is only an estimation of shelf life, packaging, and storage quality, and not a real-time analysis. Customers are highly encouraged to independently verify the stability performance of their product. Since PharmaCenter, LLC has no control over individual storage practices, we must disclaim any liability or warranty for particular results.</p>
      </section>

      <section class="q-sign">
        <div class="q-sign__heading">Agreed and Accepted</div>
        <div class="q-sign__grid">
          <div class="q-sign__cell">
            <div class="q-sign__line"></div>
            <div class="q-sign__caption">Name</div>
          </div>
          <div class="q-sign__cell">
            <div class="q-sign__line"></div>
            <div class="q-sign__caption">Signature</div>
          </div>
          <div class="q-sign__cell">
            <div class="q-sign__line"></div>
            <div class="q-sign__caption">Date</div>
          </div>
        </div>
      </section>

    </div>
  </div>
  <script>
    // Quote editor — runs after the document loads. Lets the user tweak
    // any contenteditable field, auto-recomputes line-item Amount and the
    // Total when Qty or Price are edited, and wires the "Save / Print PDF"
    // button to window.print() (where the user picks "Save as PDF").
    (function () {
      var money = new Intl.NumberFormat("en-US", {
        style: "currency", currency: "USD",
        minimumFractionDigits: 2, maximumFractionDigits: 2,
      });

      // Parse a user-typed cell value as a number. Strip currency symbols,
      // commas, whitespace; allow a leading minus. Returns 0 on garbage so
      // a typo doesn't blow up the total.
      function parseNum(s) {
        if (s == null) return 0;
        var cleaned = String(s).replace(/[^0-9.\\-]/g, "");
        if (cleaned === "" || cleaned === "-" || cleaned === ".") return 0;
        var n = parseFloat(cleaned);
        return isFinite(n) ? n : 0;
      }

      // Every row that is currently ON the sheet. An unticked scenario is
      // still in the DOM -- it just is not part of this quote.
      function visibleRows() {
        return Array.prototype.slice
          .call(document.querySelectorAll("[data-row]"))
          .filter(function (r) {
            return !r.classList.contains("q-items__row--off");
          });
      }

      // Every scenario this costing can price. A version that predates a
      // scenario -- or predates the chooser -- carries no row for it, so
      // the row is built from here the moment it is ticked.
      var scenarioOptions = (function () {
        try {
          var el = document.getElementById("q-scenarios-json");
          if (!el) return [];
          var parsed = JSON.parse(el.textContent || "[]");
          return parsed && parsed.length ? parsed : [];
        } catch (e) {
          return [];
        }
      })();

      function recompute() {
        var rows = visibleRows();
        var total = 0;
        rows.forEach(function (row) {
          var qtyCell = row.querySelector("[data-qty]");
          var priceCell = row.querySelector("[data-price]");
          var amtCell = row.querySelector("[data-amount]");
          if (!qtyCell || !priceCell || !amtCell) return;
          var qty = parseNum(qtyCell.textContent);
          var price = parseNum(priceCell.textContent);
          var amt = qty * price;
          amtCell.textContent = money.format(amt);
          total += amt;
        });
        var totalCell = document.querySelector("[data-total]");
        if (totalCell) totalCell.textContent = money.format(total);
      }

      // Reformat the cell when the user finishes editing so the qty/price
      // visually snaps back to canonical form (1,000 / $22.14) even if
      // they typed "1000" or "22.1".
      function reformatCell(cell, mode) {
        var n = parseNum(cell.textContent);
        if (mode === "qty") {
          cell.textContent = n.toLocaleString("en-US");
        } else if (mode === "price") {
          cell.textContent = money.format(n);
        }
      }

      // Rebindable handlers: when a tab is switched the .q-sheet's
      // innerHTML is replaced wholesale, so the old DOM nodes (and their
      // event listeners) are gone. We extract the wiring into a function
      // that runs both on initial load and after every tab swap.
      // ITEM 1, ITEM 2 ... over the rows that are actually showing, so
      // ticking a scenario off does not leave a gap in the numbering. A
      // hand-typed ref ("TOLLING") is left exactly as the user wrote it.
      function renumberRows() {
        visibleRows().forEach(function (row, i) {
          var cell = row.querySelector(".q-items__item");
          if (!cell) return;
          var ref = (cell.textContent || "").trim();
          var tail = ref.slice(5);
          var isDefaultRef =
            ref.slice(0, 5).toUpperCase() === "ITEM " &&
            tail.length > 0 &&
            String(Number(tail)) === tail;
          if (isDefaultRef) {
            cell.textContent = "ITEM " + (i + 1);
          }
        });
      }

      function setTotalVisible(on) {
        var dl = document.getElementById("q-totals-dl");
        var cb = document.getElementById("q-show-total");
        if (!dl) return;
        if (on) dl.classList.remove("q-totals--hidden");
        else dl.classList.add("q-totals--hidden");
        if (cb) cb.checked = on;
      }

      function afterScenarioChange() {
        renumberRows();
        // Only for alternatives. On an ordinary multi-item quote the
        // Total is the whole point, so ticking a row never touches it.
        if (rowsAreAlternatives) setTotalVisible(visibleRows().length <= 1);
        recompute();
      }

      // Add a scenario to THIS sheet as a new row at the bottom of the
      // table. Used when the version on screen was issued before the
      // scenario existed, so there is nothing to un-hide.
      function createScenarioRow(opt) {
        var tbody = document.querySelector(".q-items tbody");
        if (!tbody || !opt) return null;
        var tr = document.createElement("tr");
        tr.setAttribute("data-row", "");
        tr.setAttribute("data-scenario", opt.name);
        function cell(cls, text, attr) {
          var td = document.createElement("td");
          td.className = cls;
          if (attr) td.setAttribute(attr, "");
          if (cls !== "q-items__amount") td.setAttribute("contenteditable", "true");
          td.textContent = text;
          return td;
        }
        var q = Number(opt.quantity) || 0;
        var pr = Number(opt.unitPrice) || 0;
        tr.appendChild(cell("q-items__item", "ITEM 1"));
        tr.appendChild(cell("q-items__desc", opt.description || opt.name));
        tr.appendChild(cell("q-items__qty", q.toLocaleString("en-US"), "data-qty"));
        tr.appendChild(cell("q-items__price", money.format(pr), "data-price"));
        tr.appendChild(cell("q-items__amount", money.format(q * pr), "data-amount"));
        tbody.appendChild(tr);
        bindRow(tr);
        return tr;
      }

      // A version issued before the chooser has one plain row and no idea
      // which scenario it came from. When the sheet holds exactly one such
      // row and its quantity AND price match an option to the cent, it IS
      // that scenario -- tag it, so ticking that scenario toggles this row
      // instead of adding a second copy of the same volume. Anything less
      // certain is left alone: a wrong guess would silently merge two
      // different volumes into one line.
      function adoptUntaggedRow() {
        if (!scenarioOptions.length) return;
        var untagged = Array.prototype.slice
          .call(document.querySelectorAll("[data-row]"))
          .filter(function (r) { return !r.hasAttribute("data-scenario"); });
        if (untagged.length !== 1) return;
        var row = untagged[0];
        var qCell = row.querySelector("[data-qty]");
        var pCell = row.querySelector("[data-price]");
        if (!qCell || !pCell) return;
        var q = parseNum(qCell.textContent);
        var pr = parseNum(pCell.textContent);
        for (var i = 0; i < scenarioOptions.length; i++) {
          var o = scenarioOptions[i];
          if (
            Number(o.quantity) === q &&
            Math.abs(Number(o.unitPrice) - pr) < 0.005
          ) {
            row.setAttribute("data-scenario", o.name);
            return;
          }
        }
      }

      // Build the strip's scenario chooser from the rows the sheet carries.
      // Rebuilt on every tab swap, because each version holds its own rows
      // and its own ticks. Fewer than two scenario rows = nothing to choose
      // between, so the chooser stays out of the way entirely.
      function buildScenarioChooser() {
        var host = document.getElementById("q-scen");
        if (!host) return;
        host.innerHTML = "";
        adoptUntaggedRow();

        // The choices are the options this costing can price UNION the
        // scenario rows this sheet already carries, so a sheet that holds
        // a scenario the caller did not pass still offers it.
        var byName = {};
        var order = [];
        scenarioOptions.forEach(function (o) {
          if (!o || !o.name || byName[o.name]) return;
          byName[o.name] = { opt: o, row: null };
          order.push(o.name);
        });
        Array.prototype.slice
          .call(document.querySelectorAll("[data-row][data-scenario]"))
          .forEach(function (r) {
            var n = r.getAttribute("data-scenario");
            if (!n) return;
            if (!byName[n]) {
              byName[n] = { opt: null, row: r };
              order.push(n);
            } else {
              byName[n].row = r;
            }
          });

        // One choice is not a choice.
        if (order.length < 2) {
          host.style.display = "none";
          return;
        }
        host.style.display = "inline-flex";
        var lab = document.createElement("span");
        lab.className = "q-tabs__label";
        lab.textContent = "Scenarios";
        host.appendChild(lab);

        order.forEach(function (name) {
          var entry = byName[name];
          var wrap = document.createElement("label");
          wrap.className = "q-scen__item";
          wrap.title = "Show this scenario as a line on the quote";
          var cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked =
            !!entry.row && !entry.row.classList.contains("q-items__row--off");
          cb.addEventListener("change", function () {
            if (cb.checked) {
              // No row on this version: it was issued before this
              // scenario. Build it now.
              if (!entry.row) entry.row = createScenarioRow(entry.opt);
              if (!entry.row) {
                cb.checked = false;
                return;
              }
              entry.row.classList.remove("q-items__row--off");
            } else if (entry.row) {
              // Never strip the sheet down to no lines at all: a quote
              // with an empty table and a $0.00 total is the silent
              // wrong number this whole model refuses to produce.
              if (visibleRows().length <= 1) {
                cb.checked = true;
                return;
              }
              entry.row.classList.add("q-items__row--off");
            }
            afterScenarioChange();
          });
          var txt = document.createElement("span");
          txt.textContent = name;
          wrap.appendChild(cb);
          wrap.appendChild(txt);
          host.appendChild(wrap);
        });
      }

      // Wiring for ONE row. Extracted from bindSheetHandlers so a row the
      // chooser builds mid-session is live immediately, instead of staying
      // inert until the next tab swap.
      function bindRow(row) {
        var q = row.querySelector("[data-qty]");
        if (q) {
          q.addEventListener("input", recompute);
          q.addEventListener("blur", function () { reformatCell(q, "qty"); recompute(); });
        }
        var pr = row.querySelector("[data-price]");
        if (pr) {
          pr.addEventListener("input", recompute);
          pr.addEventListener("blur", function () { reformatCell(pr, "price"); recompute(); });
        }
      }

      function bindSheetHandlers() {
        document.querySelectorAll("[data-row]").forEach(bindRow);
        buildScenarioChooser();
        renumberRows();
        var showTotalCb = document.getElementById("q-show-total");
        var totalsDl = document.getElementById("q-totals-dl");
        if (showTotalCb && totalsDl) {
          // Alternatives with more than one row showing: the sum of two
          // volumes is not a quote, so it opens hidden. Otherwise honour
          // whatever this sheet was saved with.
          if (rowsAreAlternatives && visibleRows().length > 1) {
            setTotalVisible(false);
          } else {
            setTotalVisible(!totalsDl.classList.contains("q-totals--hidden"));
          }
          showTotalCb.addEventListener("change", function () {
            if (showTotalCb.checked) {
              totalsDl.classList.remove("q-totals--hidden");
            } else {
              totalsDl.classList.add("q-totals--hidden");
            }
          });
        }
        recompute();
      }
      bindSheetHandlers();

      // Print button.
      var btn = document.getElementById("q-print-btn");
      if (btn) {
        btn.addEventListener("click", function () {
          // Blur whatever's focused so any in-flight edit gets reformatted
          // + folded into the total before we print.
          if (document.activeElement && document.activeElement.blur) {
            document.activeElement.blur();
          }
          // Snapshot the active tab's edits before printing so the printed
          // copy matches what shows on screen and the saved state.
          snapshotActiveTab();
          setTimeout(function () { window.print(); }, 50);
        });
      }

      // ---- Version tabs -----------------------------------------------
      // Hydrate the tabs array from the inline JSON. Empty array means
      // we synthesise a Version 1 tab from the freshly-rendered sheet.
      var sheetEl = document.querySelector(".q-sheet");
      var tabsChipsEl = document.getElementById("q-tabs-chips");
      var tabsAddBtn = document.getElementById("q-tabs-add");
      var tabsSaveBtn = document.getElementById("q-tabs-save");
      var tabsStatusEl = document.getElementById("q-tabs-status");

      var saveEnabled = ${args.saveEnabled ? "true" : "false"};
      var issuingNew = ${issuingNewJson};
      var rowsAreAlternatives = ${args.rowsAreAlternatives ? "true" : "false"};
      // The workflow's quote number ("Q0062") and the rest of the document
      // title. The title is what the browser offers as the PDF filename, so
      // it has to follow the active version, not the sheet it was built with.
      var quoteBase = ${JSON.stringify(quoteNumber)};
      var quoteTitleTail = ${JSON.stringify(" \u00b7 " + (args.customerName ?? "PharmaCenter"))};
      var autoSaveOnOpen = ${args.autoSaveOnOpen ? "true" : "false"};
      var versions = [];
      var activeId = null;
      var rawJson = document.getElementById("q-initial-tabs-json");
      try {
        var parsed = rawJson ? JSON.parse(rawJson.textContent || "[]") : [];
        if (Array.isArray(parsed)) {
          for (var i = 0; i < parsed.length; i++) {
            var t = parsed[i];
            if (t && typeof t.id === "string" && typeof t.label === "string" && typeof t.sheetHtml === "string") {
              versions.push({ id: t.id, label: t.label, sheetHtml: t.sheetHtml, savedAt: t.savedAt || "" });
            }
          }
        }
      } catch (e) { /* ignore — start fresh */ }

      function newId() {
        // Cheap, collision-resistant enough for in-tab use.
        return "v-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
      }

      // The sheet this popup was built with, captured before any saved
      // version can overwrite it.
      var freshSheetHtml = sheetEl ? sheetEl.innerHTML : "";
      // True when a new version was created just now — either the first one
      // this workflow has, or a new one appended alongside its history.
      var synthesizedFresh = false;
      var appendedIdx = -1;
      if (versions.length === 0 && sheetEl) {
        // First time opening — capture the default sheet as Version 1.
        versions.push({ id: newId(), label: "Version 1", sheetHtml: freshSheetHtml, savedAt: "" });
        synthesizedFresh = true;
      } else if (issuingNew && sheetEl) {
        // History exists AND a quote is being issued: the new sheet becomes
        // the next version rather than being thrown away.
        versions.push({
          id: newId(),
          label: "Version " + (versions.length + 1),
          sheetHtml: freshSheetHtml,
          savedAt: "",
        });
        appendedIdx = versions.length - 1;
        synthesizedFresh = true;
      }
      // Open on the requested version when the caller named one and it is
      // actually here; otherwise the first, as before.
      var startId = null;
      try {
        var startRaw = document.getElementById("q-start-tab-json");
        startId = startRaw ? JSON.parse(startRaw.textContent || "null") : null;
      } catch (e) { /* ignore — first tab */ }
      var startIdx = appendedIdx >= 0 ? appendedIdx : 0;
      if (startId) {
        for (var si = 0; si < versions.length; si++) {
          if (versions[si].id === startId) { startIdx = si; break; }
        }
      }
      activeId = versions[startIdx] ? versions[startIdx].id : null;
      // If we hydrated from saved tabs, replace the default sheet with that
      // tab's content so what the user sees matches.
      if (sheetEl && versions[startIdx]) {
        sheetEl.innerHTML = versions[startIdx].sheetHtml;
        bindSheetHandlers();
      }

      function activeIndex() {
        for (var i = 0; i < versions.length; i++) {
          if (versions[i].id === activeId) return i;
        }
        return -1;
      }
      function snapshotActiveTab() {
        var idx = activeIndex();
        if (idx < 0 || !sheetEl) return;
        versions[idx].sheetHtml = sheetEl.innerHTML;
      }
      function switchTo(id) {
        if (id === activeId) return;
        snapshotActiveTab();
        var next = null;
        for (var i = 0; i < versions.length; i++) {
          if (versions[i].id === id) { next = versions[i]; break; }
        }
        if (!next || !sheetEl) return;
        activeId = id;
        sheetEl.innerHTML = next.sheetHtml;
        bindSheetHandlers();
        renderChips();
        syncDocTitle();
        // Scroll to top so the user sees the freshly-loaded version.
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
      function addVersion() {
        snapshotActiveTab();
        var src = versions[activeIndex()];
        var nextLabel = "Version " + (versions.length + 1);
        var clone = { id: newId(), label: nextLabel, sheetHtml: src ? src.sheetHtml : (sheetEl ? sheetEl.innerHTML : ""), savedAt: "" };
        versions.push(clone);
        switchTo(clone.id);
        // The clone carried the source version's number over with it.
        renumberVersions();
      }
      // ---- Issued numbers -------------------------------------------
      // The first version IS the quote: Q0062. Revisions of it carry the
      // dash -- Q0062-1, Q0062-2 -- so the suffix counts revisions, not
      // versions, and the original keeps the number the customer already
      // knows it by.
      //
      // Numbering follows POSITION, so deleting a version renumbers the
      // ones after it. That keeps the strip honest about what is in front
      // of you. If a number ever has to survive being sent to a customer,
      // this is the line to change -- issue max+1 at creation and leave it
      // alone instead.
      function numberingOn() {
        return !!quoteBase && quoteBase !== "\u2014";
      }
      // Ours to overwrite: the bare number, or the bare number plus a
      // dash and digits. Anything else somebody typed into the field by
      // hand, and a typed quote number outranks a generated one.
      function isIssuedNumber(text) {
        var t = String(text == null ? "" : text).trim();
        if (t === quoteBase) return true;
        var prefix = quoteBase + "-";
        if (t.indexOf(prefix) !== 0) return false;
        var tail = t.slice(prefix.length);
        if (tail.length === 0) return false;
        for (var i = 0; i < tail.length; i++) {
          if (tail[i] < "0" || tail[i] > "9") return false;
        }
        return true;
      }
      // Position 0 is the quote itself and takes no suffix; every position
      // after it is revision N.
      function numberForIndex(i) {
        return i <= 0 ? quoteBase : quoteBase + "-" + i;
      }
      function stampSheetHtml(html, i) {
        var box = document.createElement("div");
        box.innerHTML = html;
        var cell = box.querySelector(".q-quote-no");
        if (!cell || !isIssuedNumber(cell.textContent)) return html;
        cell.textContent = numberForIndex(i);
        return box.innerHTML;
      }
      function syncDocTitle() {
        // Read the LIVE sheet, not the stored copy. The number is
        // contenteditable, and someone who types one and prints straight
        // away should get that number on the file, not the one from the
        // last snapshot.
        var shown = quoteBase;
        var cell = sheetEl ? sheetEl.querySelector(".q-quote-no") : null;
        var txt = cell ? String(cell.textContent || "").trim() : "";
        if (txt) shown = txt;
        document.title = "Quote " + shown + quoteTitleTail;
      }
      function renumberVersions() {
        if (numberingOn()) {
          for (var i = 0; i < versions.length; i++) {
            versions[i].sheetHtml = stampSheetHtml(versions[i].sheetHtml, i);
          }
          // The visible sheet is a copy of the active version, so it needs
          // the same treatment or the page and the saved HTML disagree.
          var idx = activeIndex();
          if (idx >= 0 && sheetEl) {
            var live = sheetEl.querySelector(".q-quote-no");
            if (live && isIssuedNumber(live.textContent)) {
              live.textContent = numberForIndex(idx);
            }
          }
        }
        syncDocTitle();
      }
      function renameVersion(id) {
        for (var i = 0; i < versions.length; i++) {
          if (versions[i].id === id) {
            var current = versions[i].label;
            var next = window.prompt("Rename this version:", current);
            if (next != null) {
              var trimmed = String(next).trim();
              if (trimmed.length > 0) {
                versions[i].label = trimmed.slice(0, 40);
                renderChips();
              }
            }
            return;
          }
        }
      }
      function deleteVersion(id) {
        if (versions.length <= 1) {
          window.alert("There needs to be at least one version. Add another version before deleting this one.");
          return;
        }
        var idx = -1;
        for (var i = 0; i < versions.length; i++) {
          if (versions[i].id === id) { idx = i; break; }
        }
        if (idx < 0) return;
        if (!window.confirm("Delete \\"" + versions[idx].label + "\\"? This cannot be undone unless you re-save.")) return;
        versions.splice(idx, 1);
        if (activeId === id) {
          var nextActive = versions[Math.max(0, idx - 1)];
          activeId = nextActive.id;
          if (sheetEl) {
            sheetEl.innerHTML = nextActive.sheetHtml;
            bindSheetHandlers();
          }
        }
        // Positions shifted, so the numbers after the gap are now wrong.
        renumberVersions();
        renderChips();
      }
      function renderChips() {
        if (!tabsChipsEl) return;
        tabsChipsEl.innerHTML = "";
        for (var i = 0; i < versions.length; i++) {
          (function (v) {
            var chip = document.createElement("button");
            chip.type = "button";
            chip.className = "q-tabs__chip" + (v.id === activeId ? " q-tabs__chip--active" : "");
            chip.title = "Click to switch. Double-click to rename.";
            chip.addEventListener("click", function () { switchTo(v.id); });
            chip.addEventListener("dblclick", function (e) { e.preventDefault(); renameVersion(v.id); });
            var label = document.createElement("span");
            label.textContent = v.label;
            chip.appendChild(label);
            if (v.id === activeId) {
              var pen = document.createElement("span");
              pen.className = "q-tabs__pen";
              pen.textContent = "✎";
              pen.title = "Rename this version";
              pen.addEventListener("click", function (e) {
                e.stopPropagation();
                renameVersion(v.id);
              });
              chip.appendChild(pen);
            }
            if (versions.length > 1) {
              var x = document.createElement("span");
              x.className = "q-tabs__x";
              x.textContent = "×";
              x.title = "Delete this version";
              x.addEventListener("click", function (e) {
                e.stopPropagation();
                deleteVersion(v.id);
              });
              chip.appendChild(x);
            }
            tabsChipsEl.appendChild(chip);
          })(versions[i]);
        }
      }
      renumberVersions();
      renderChips();

      if (tabsAddBtn) tabsAddBtn.addEventListener("click", addVersion);

      // The browser names the PDF after document.title. The Print button
      // lives in the other script block and cannot reach syncDocTitle, and
      // the number is editable anyway, so catch it at the one moment that
      // is guaranteed to come before the file is named.
      window.addEventListener("beforeprint", syncDocTitle);

      // Save → postMessage to the opener (the calculator window), which
      // owns the API/cookie context and persists the array on the
      // workflow. The opener replies with type:"issued-quotes-saved".
      function setStatus(text, cls) {
        if (!tabsStatusEl) return;
        tabsStatusEl.textContent = text || "";
        tabsStatusEl.className = "q-tabs__status" + (cls ? " " + cls : "");
      }
      window.addEventListener("message", function (event) {
        if (!event || !event.data) return;
        if (event.data.type === "issued-quotes-saved") {
          if (event.data.ok) {
            setStatus("Saved", "q-tabs__status--ok");
            setTimeout(function () { setStatus("", ""); }, 2500);
          } else {
            var msg = event.data.error || "save_failed";
            if (msg === "no_workflow") msg = "Open from a workflow to save versions.";
            setStatus(msg, "q-tabs__status--err");
          }
          if (tabsSaveBtn) tabsSaveBtn.disabled = false;
        }
      });
      if (tabsSaveBtn) {
        tabsSaveBtn.addEventListener("click", function () {
          if (!window.opener || window.opener.closed) {
            setStatus("Calculator window is closed — re-open from there.", "q-tabs__status--err");
            return;
          }
          if (document.activeElement && document.activeElement.blur) {
            document.activeElement.blur();
          }
          snapshotActiveTab();
          var payloadTabs = versions.map(function (v) {
            return {
              id: v.id,
              label: v.label,
              sheetHtml: v.sheetHtml,
              savedAt: new Date().toISOString(),
            };
          });
          setStatus("Saving...", "");
          tabsSaveBtn.disabled = true;
          try {
            window.opener.postMessage(
              { type: "issued-quotes-save", tabs: payloadTabs },
              "*"
            );
          } catch (err) {
            setStatus("Send failed.", "q-tabs__status--err");
            tabsSaveBtn.disabled = false;
          }
        });
      }

      // Record a freshly issued quote without being asked.
      //
      // Saving was a button nobody pressed: of 17 workflows carrying
      // issued quotes' worth of work, exactly one had a saved version. A
      // quote that went to a customer and left no trace is the failure
      // this record exists to prevent, so issuing one now saves it.
      //
      // Only on a brand-new sheet (synthesizedFresh). Reopening saved
      // versions — from the workflow page, or from the calculator once this
      // workflow has history — hydrates them instead of synthesising, so
      // nothing re-saves and no duplicate versions pile up.
      //
      // The limit that follows from that: this captures the FIRST quote a
      // workflow issues. A later revision still needs the Save button,
      // because the popup shows saved history in preference to the sheet it
      // just built. Worth revisiting — the fix is for the popup to offer
      // both rather than choose.
      if ((synthesizedFresh || autoSaveOnOpen) && saveEnabled && window.opener && !window.opener.closed) {
        setTimeout(function () {
          snapshotActiveTab();
          var autoTabs = versions.map(function (v) {
            return {
              id: v.id,
              label: v.label,
              sheetHtml: v.sheetHtml,
              savedAt: new Date().toISOString(),
            };
          });
          try {
            window.opener.postMessage(
              { type: "issued-quotes-save", tabs: autoTabs, auto: true },
              "*"
            );
          } catch (err) { /* the Save button is still there */ }
        }, 400);
      }
    })();
  </script>
</body>
</html>`;
}

type Props = {
  workflowProducts: WorkflowProductOption[];
  workflowLabel: string | null;
  // When non-null, the calculator was opened from /workflow/[id]?from=... and
  // is allowed to write pricing snapshots back into that workflow's state.
  workflowId: string | null;
  // Full workflow.state needed for the PUT — we merge our pricing changes
  // into it and send the whole object back, since the workflow update
  // endpoint replaces state wholesale rather than deep-merging.
  workflowState: WorkflowState | null;
  // Saved tabs, in display order. Empty array = no saved tabs yet.
  initialPricingTabs: PricingSnapshot[];
  // Saved customer-facing quote document versions ("Issue a Quote" tabs).
  // Each entry is a serialised sheet snapshot. Empty array = no saved
  // versions, the popup starts with a single freshly-generated tab.
  initialIssuedQuotes: IssuedQuoteTab[];
  // Resolved customer name from the workflow (existing customer or
  // newly-entered name). Null when not in workflow context or unresolved.
  customerName: string | null;
  // Customer ship-to address (only present for existing customers).
  customerAddress: string | null;
  // Contact / email captured at workflow-creation time when the customer
  // was entered as "new". Populates the PREPARED FOR block on the quote.
  newCustomerContact: string | null;
  newCustomerEmail: string | null;
  // Signed-in preparer's email + display name. Used in the quote footer.
  preparerEmail: string;
  preparerName: string | null;
};

// Per-tab persisted state. We keep every input + the last-save timestamp
// here so switching tabs is "save current state into the old tab, hydrate
// from the new tab". Vendor search/edit UX flags live alongside the rest
// so they survive a tab switch too.
type TabState = {
  tabId: string;
  label: string | null;
  workflowProductUid: string;
  vendorMode: VendorMode;
  vendorId: string | null;
  vendorName: string | null;
  vendorSearch: string;
  vendorEditing: boolean;
  newVendorName: string;
  shippingOrigin: ShippingOrigin;
  incoterm: Incoterm;
  unitCost: string;
  quantity: string;
  freight: string;
  insurance: string;
  customsBroker: string;
  dutiesPct: string;
  handling: string;
  testing: string;
  margin: string;
  marginMode: Mode;
  // Sales commissions (task #352) — % of sale price, deducted from gross
  // profit. Stored as typed strings like every other input.
  hosCommissionPct: string;
  repCommissionPct: string;
  savedAt: string | null;
  // v2 landed-cost model (see task #155).
  shippingMode: "ocean" | "air";
  otherCosts: string;
  deliveryOverride: string;
  // Domestic v1 model (task #157). See PricingSnapshot for field docs.
  domesticMode: DomesticMode;
  originState: string;
  shipmentWeightLb: string;
  pieceWeightG: string;
  palletCount: string;
  freightClass: string;
  accessorials: string;
};

// Commission defaults (task #352). Bulk quotes seed these on fresh tabs;
// other quote types (and scratch calculations) start blank = 0%.
const DEFAULT_HOS_COMMISSION_PCT = "0.5";
const DEFAULT_REP_COMMISSION_PCT = "3";

function newTabId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return `tab-${crypto.randomUUID()}`;
  }
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Name for a duplicated tab: "Omega 3" → "Omega 3 (copy)", and the next one
 * "(copy 2)" rather than "(copy) (copy)". Strips any existing suffix first
 * so duplicating a duplicate counts up instead of nesting.
 */
function copyLabel(base: string, taken: string[]): string {
  const root = base.replace(/\s*\(copy(?: \d+)?\)\s*$/i, "").trim() || base;
  let candidate = `${root} (copy)`;
  let n = 2;
  while (taken.includes(candidate)) {
    candidate = `${root} (copy ${n})`;
    n += 1;
  }
  return candidate;
}

// Defaults for a freshly added blank tab. `commissionSeed` carries the
// bulk-quote commission defaults (HoS 0.50% / Rep 3%) — undefined for
// non-bulk quote types so those tabs start at 0%.
function blankTab(commissionSeed?: { hos: string; rep: string }): TabState {
  return {
    tabId: newTabId(),
    label: null,
    workflowProductUid: "",
    vendorMode: "existing",
    vendorId: null,
    vendorName: null,
    vendorSearch: "",
    vendorEditing: true,
    newVendorName: "",
    shippingOrigin: "usa",
    incoterm: "CIF",
    unitCost: "",
    quantity: "",
    freight: "",
    insurance: "",
    customsBroker: "",
    // v2 default duty: 25% covers the observed 23.9% China stack (base HTSUS
    // 6.4% + Section 301 7.5% + IEEPA 10%) with a small buffer.
    dutiesPct: String(DEFAULT_DUTY_PCT),
    handling: "",
    testing: String(DEFAULT_LAB_TESTING),
    margin: "30",
    marginMode: "gross-margin",
    hosCommissionPct: commissionSeed?.hos ?? "",
    repCommissionPct: commissionSeed?.rep ?? "",
    savedAt: null,
    shippingMode: DEFAULT_SHIPPING_MODE,
    otherCosts: String(DEFAULT_OTHER_COSTS),
    deliveryOverride: "",
    // Domestic v1 defaults (task #157). FTL because most raw material
    // inbound loads we've calibrated against are truckload from CA/TX.
    // Fields are blank so the rep is nudged to fill them explicitly.
    domesticMode: "ftl",
    originState: "",
    shipmentWeightLb: "",
    pieceWeightG: "",
    palletCount: "",
    freightClass: "",
    accessorials: "",
  };
}

// Pull a TabState out of a saved PricingSnapshot. We can't recover the
// vendorSearch / vendorEditing UX flags, so reset them to sensible defaults
// based on whether a vendor was selected.
function tabFromSnapshot(snap: PricingSnapshot): TabState {
  const hasVendor = snap.vendorMode === "existing" && !!snap.vendorId;
  return {
    tabId: snap.tabId || newTabId(),
    label: snap.label ?? null,
    workflowProductUid: snap.workflowProductUid || "",
    vendorMode: snap.vendorMode,
    vendorId: snap.vendorId,
    vendorName: snap.vendorLabel,
    vendorSearch: hasVendor ? (snap.vendorLabel ?? "") : "",
    vendorEditing: !hasVendor,
    newVendorName: snap.newVendorName,
    shippingOrigin: snap.shippingOrigin,
    incoterm: snap.incoterm,
    unitCost: snap.unitCost,
    quantity: snap.quantity,
    freight: snap.freight,
    insurance: snap.insurance,
    customsBroker: snap.customsBroker,
    // Legacy snapshots may have empty duty/testing; leave what the user typed
    // if present so we don't retroactively bump a saved 20% quote to 25%. New
    // tabs get the v2 defaults through blankTab().
    dutiesPct: snap.dutiesPct,
    handling: snap.handling,
    testing: snap.testing,
    margin: snap.margin,
    marginMode: snap.marginMode,
    // Commissions (task #352) — legacy snapshots hydrate blank (0%) so a
    // saved quote's profit math doesn't change retroactively.
    hosCommissionPct: snap.hosCommissionPct ?? "",
    repCommissionPct: snap.repCommissionPct ?? "",
    savedAt: snap.savedAt,
    // v2 fields — default when the snapshot predates the model change.
    shippingMode: snap.shippingMode ?? DEFAULT_SHIPPING_MODE,
    otherCosts: snap.otherCosts ?? String(DEFAULT_OTHER_COSTS),
    deliveryOverride: snap.deliveryOverride ?? "",
    // Domestic v1 fields (task #157) — default to blank/FTL for
    // pre-domestic snapshots so nothing surprising renders.
    domesticMode: snap.domesticMode ?? "ftl",
    originState: snap.originState ?? "",
    shipmentWeightLb: snap.shipmentWeightLb ?? "",
    pieceWeightG: snap.pieceWeightG ?? "",
    palletCount: snap.palletCount ?? "",
    freightClass: snap.freightClass ?? "",
    accessorials: snap.accessorials ?? "",
  };
}

// v2 landed-cost model — see /lib/pricing-defaults.ts for the constants and
// task #155 for the rationale. Summary:
//
//   USA / domestic mode: unchanged from v1 — freight + insurance + testing +
//     "other costs" are the only additions to product cost. No duty, no CBP
//     fees, no broker baseline.
//
//   International mode (default: CIF):
//     productCost = unitCost × qty          (already the CIF value when
//                                             Incoterm == CIF; when the rep
//                                             uses FOB/EXW they type freight
//                                             + insurance which get added
//                                             into the CIF-equivalent below)
//     CIF         = productCost + freight_if_visible + insurance_if_visible
//     brokerBase  = $450 baseline
//                 + $200 IF shippingMode == "air"
//     delivery    = $230 (LCL flat) IF shipmentKg ≤ 500
//                 = deliveryOverride if the rep typed one (used > 500 kg)
//     duty        = CIF × dutiesPct
//     MPF         = min(CIF × 0.003464, $634.62)
//     HMF         = CIF × 0.00125  (ocean only, zero on air)
//     lab         = testing
//     other       = otherCosts (buffer for hold/exam fees etc.)
//     landed      = CIF + brokerBase + delivery + duty + MPF + HMF + lab + other
//
// The saved PricingSnapshot's `result` object only carries the top-level
// totals — this function also returns the auto-computed sub-items so the
// live UI can render the audit breakdown without re-doing the math.
/**
 * Finished Product: the Bulk tab's COST per piece, for the packaging board.
 *
 * A Finished Product quote prices bulk on this calculator (the Bulk tab) and
 * packaging on the bottle / blister / pouch board (the Packaging tab). The
 * board's Bulk row takes the bulk COST from here — landed cost, before this
 * calculator's margin and commissions — so the packaging margin is applied
 * exactly once, to the whole finished unit.
 *
 * Bulk units are 1,000 pieces (see /start), so per piece = per unit ÷ 1,000.
 * Null when the tab has no unit cost or quantity yet — the board then blocks
 * the Bulk row rather than pricing it at $0.
 */
export function bulkCostPerPiece(
  snap: PricingSnapshot,
  dosageForm: string | null,
  /** Stock or PC-manufactured (formula) product: the calculator zeroes every
   *  inbound cost for these, and so must this — otherwise the saved default
   *  freight / testing rows inflate the cost the Packaging tab sees. */
  noInbound = false,
): number | null {
  const z = (v: string | undefined) => (noInbound ? "" : v ?? "");
  const r = computeResults({
    unitCost: snap.unitCost,
    quantity: snap.quantity,
    freight: z(snap.freight),
    insurance: z(snap.insurance),
    customsBroker: z(snap.customsBroker),
    dutiesPct: z(snap.dutiesPct),
    handling: z(snap.handling),
    testing: z(snap.testing),
    margin: snap.margin,
    marginMode: snap.marginMode,
    shippingOrigin: snap.shippingOrigin,
    incoterm: snap.incoterm,
    shippingMode: snap.shippingMode,
    otherCosts: z(snap.otherCosts),
    deliveryOverride: z(snap.deliveryOverride),
    unitWeightG: unitWeightForForm(dosageForm),
    accessorials: z(snap.accessorials),
    hosCommissionPct: snap.hosCommissionPct,
    repCommissionPct: snap.repCommissionPct,
  });
  if (!r.hasInputs) return null;
  const q = num(snap.quantity);
  if (!(q > 0)) return null;
  // Commissions are % of the BULK sale price; the packaging tab charges its
  // own on the finished unit, so they come out of the cost handed across.
  const landedBase = r.landedTotal - r.hosCommission - r.repCommission;
  return landedBase / q / 1000;
}

function computeResults(input: {
  unitCost: string;
  quantity: string;
  freight: string;
  insurance: string;
  customsBroker: string;
  dutiesPct: string;
  handling: string;
  testing: string;
  margin: string;
  marginMode: Mode;
  shippingOrigin: ShippingOrigin;
  incoterm: Incoterm;
  // v2 fields — optional so pre-v2 saved snapshots (which don't carry them)
  // still evaluate cleanly with the international auto-costs zeroed out. In
  // practice the calculator UI always passes them.
  shippingMode?: "ocean" | "air";
  otherCosts?: string;
  deliveryOverride?: string;
  // Per-unit weight in grams, sourced from the workflow's dosage form. Used
  // to auto-compute shipment weight for the delivery tier lookup. When the
  // form is unknown, we fall back to 1 g/unit (see unitWeightForForm).
  unitWeightG?: number;
  // Domestic (task #157, rate table added in #339). accessorials and
  // handling feed the math directly. domesticMode, originState and
  // shipmentWeightLb are not inputs to this function, but the calculator
  // runs them through suggestDomesticFreight() and stamps the result into
  // `freight`, which IS summed — so they reach landed cost by that route.
  // palletCount and freightClass are still metadata for the lane-history
  // table that will replace the seed rates with real lane lookups.
  accessorials?: string;
  // Sales commissions (task #352) — % of the sale price, deducted from
  // gross profit. They do NOT change the sale price itself. Optional so
  // pre-commission snapshots evaluate with 0.
  hosCommissionPct?: string;
  repCommissionPct?: string;
}) {
  const u = num(input.unitCost);
  const q = num(input.quantity);
  const mPct = num(input.margin) / 100;
  const isUsa = input.shippingOrigin === "usa";
  const visibility = isUsa
    ? { freight: true, insurance: false, duties: false, customs: false }
    : INCOTERM_FIELDS[input.incoterm];

  // Reader-friendly rep inputs — parsed once, referenced below.
  const fr = visibility.freight ? num(input.freight) : 0;
  const ins = visibility.insurance ? num(input.insurance) : 0;
  const ts = num(input.testing);
  const otherCosts = num(input.otherCosts ?? "");
  const accessorials = num(input.accessorials ?? "");
  // Handling (domestic) — a USA-only inbound line. It has been collected,
  // persisted, shown on the Results card and printed on the audit sheet
  // since task #157, but it was never summed into the landed base, so every
  // domestic quote carrying a handling charge under-costed by that amount.
  const handlingDom = isUsa ? num(input.handling) : 0;
  // Commission rates (task #352) — shared by both the USA and international
  // branches below; each computes its dollar amounts off its own revenue.
  const hosRate = num(input.hosCommissionPct ?? "") / 100;
  const repRate = num(input.repCommissionPct ?? "") / 100;

  const productCost = u * q;

  // ---------- USA / domestic: v1 model (task #157) ----------
  // landed = productCost + freight + accessorials + testing + otherCosts
  //          + handling + sales commissions (see below).
  // No CBP fees, no broker baseline — domestic broker rates already roll
  // fuel surcharge into the flat quote and there's no border to cross.
  //
  // Commissions (task #352 rev 2): they're part of the landed cost, but
  // they're a % of the SALE price — so the sale solves algebraically:
  //   gross-margin: sale = base / (1 − margin − commissionRate)
  //   markup:       sale = base × (1 + markup) / (1 − rate × (1 + markup))
  // Either way the effective margin/markup on the commission-inclusive
  // landed cost comes out exactly what the rep asked for.
  if (isUsa) {
    const landedBase =
      productCost + fr + accessorials + ts + otherCosts + handlingDom;
    const landedBasePerUnit = q > 0 ? landedBase / q : 0;
    const commissionRate = hosRate + repRate;
    let salePerUnit = 0;
    if (landedBasePerUnit > 0) {
      if (input.marginMode === "markup") {
        const denom = 1 - commissionRate * (1 + mPct);
        salePerUnit =
          denom > 0.0001 ? (landedBasePerUnit * (1 + mPct)) / denom : 0;
      } else {
        const capped = Math.min(mPct + commissionRate, 0.9999);
        salePerUnit = landedBasePerUnit / (1 - capped);
      }
    }
    const totalRevenue = salePerUnit * q;
    const hosCommission = totalRevenue * hosRate;
    const repCommission = totalRevenue * repRate;
    const landedTotal = landedBase + hosCommission + repCommission;
    const landedPerUnit = q > 0 ? landedTotal / q : 0;
    const grossProfit = totalRevenue - landedTotal;
    const effectiveMargin = totalRevenue > 0 ? grossProfit / totalRevenue : 0;
    const effectiveMarkup = landedTotal > 0 ? grossProfit / landedTotal : 0;
    return {
      productCost,
      dutiesAmount: 0,
      landedTotal,
      landedPerUnit,
      salePerUnit,
      totalRevenue,
      grossProfit,
      effectiveMargin,
      effectiveMarkup,
      // Commission dollars — already inside landedTotal (task #352 rev 2).
      hosCommission,
      repCommission,
      hasInputs: u > 0 && q > 0,
      // v2 breakdown fields (zero for USA — no CBP / broker involvement).
      cifValue: productCost,
      brokerBaseline: 0,
      airTerminalFee: 0,
      delivery: 0,
      mpf: 0,
      hmf: 0,
      other: otherCosts,
      shipmentKg: 0,
      // Uplift gauge stays commission-free — it measures import/inbound
      // friction, not sales compensation.
      cifLandedUpliftPct: productCost > 0 ? (landedBase - productCost) / productCost : 0,
    };
  }

  // ---------- International (v2 model) ----------
  const cif = productCost + fr + ins;
  const dutiesRate = visibility.duties ? num(input.dutiesPct) / 100 : 0;
  const dutiesAmount = cif * dutiesRate;

  const shippingMode = input.shippingMode ?? "ocean";
  const brokerBaseline = BROKER_BASELINE_TOTAL;
  const airTerminalFee = shippingMode === "air" ? AIR_TERMINAL_HANDLING_FEE : 0;

  // Delivery: flat under threshold, rep-typed override above it. The override
  // wins whenever it's non-empty so the rep can also nudge small shipments
  // (e.g. a rush surcharge) without us fighting them.
  const overrideNum = num(input.deliveryOverride ?? "");
  const unitWeightG = input.unitWeightG ?? 1;
  const shipmentKg = q * unitWeightG;
  const delivery =
    overrideNum > 0
      ? overrideNum
      : shipmentKg <= DELIVERY_FLAT_KG_THRESHOLD
        ? DELIVERY_FLAT_AMOUNT
        : DELIVERY_FLAT_AMOUNT; // fallback: keep the flat rate; rep should override.

  const mpf = Math.min(cif * MPF_RATE, MPF_MAX);
  const hmf = shippingMode === "ocean" ? cif * HMF_RATE : 0;

  const landedBase =
    cif +
    brokerBaseline +
    airTerminalFee +
    delivery +
    dutiesAmount +
    mpf +
    hmf +
    ts +
    otherCosts;
  const landedBasePerUnit = q > 0 ? landedBase / q : 0;

  // Commissions are part of the landed cost but priced as a % of the sale,
  // so the sale solves algebraically — same derivation as the USA branch.
  const commissionRate = hosRate + repRate;
  let salePerUnit = 0;
  if (landedBasePerUnit > 0) {
    if (input.marginMode === "markup") {
      const denom = 1 - commissionRate * (1 + mPct);
      salePerUnit =
        denom > 0.0001 ? (landedBasePerUnit * (1 + mPct)) / denom : 0;
    } else {
      const capped = Math.min(mPct + commissionRate, 0.9999);
      salePerUnit = landedBasePerUnit / (1 - capped);
    }
  }
  const totalRevenue = salePerUnit * q;
  const hosCommission = totalRevenue * hosRate;
  const repCommission = totalRevenue * repRate;
  const landedTotal = landedBase + hosCommission + repCommission;
  const landedPerUnit = q > 0 ? landedTotal / q : 0;
  const grossProfit = totalRevenue - landedTotal;
  const effectiveMargin = totalRevenue > 0 ? grossProfit / totalRevenue : 0;
  const effectiveMarkup = landedTotal > 0 ? grossProfit / landedTotal : 0;

  // CIF → landed uplift %: how much friction is added by importing (broker,
  // delivery, duty, CBP fees, lab, other). Shown as a sanity gauge — typical
  // China softgel imports land around 30–40 %. Commission-free on purpose:
  // it measures import friction, not sales compensation.
  const cifLandedUpliftPct = cif > 0 ? (landedBase - cif) / cif : 0;

  return {
    productCost,
    dutiesAmount,
    landedTotal,
    landedPerUnit,
    salePerUnit,
    totalRevenue,
    grossProfit,
    effectiveMargin,
    effectiveMarkup,
    // Commission dollars — already inside landedTotal (task #352 rev 2).
    hosCommission,
    repCommission,
    hasInputs: u > 0 && q > 0,
    // v2 breakdown for the audit-trail UI.
    cifValue: cif,
    brokerBaseline,
    airTerminalFee,
    delivery,
    mpf,
    hmf,
    other: otherCosts,
    shipmentKg,
    cifLandedUpliftPct,
  };
}

export default function PricingCalculator({
  workflowProducts,
  workflowLabel,
  workflowId,
  workflowState,
  initialPricingTabs,
  initialIssuedQuotes,
  customerName,
  customerAddress,
  newCustomerContact,
  newCustomerEmail,
  preparerEmail,
  preparerName,
}: Props) {
  // Bulk quotes carry sales commissions (task #352): Head of Sales 0.50% +
  // Sales Rep 3% of the sale price, both editable. Other quote types (and
  // scratch calculations outside a workflow) start blank = 0%.
  const isBulkWorkflow = workflowState?.type === "bulk";
  // Finished Product: this calculator is the Bulk tab, a COST sheet only.
  const isFinishedProduct = workflowState?.type === "finished-product";
  const commissionSeed = isBulkWorkflow
    ? { hos: DEFAULT_HOS_COMMISSION_PCT, rep: DEFAULT_REP_COMMISSION_PCT }
    : undefined;

  // --- Tabs ------------------------------------------------------------
  // Excel-style tabs at the top. Each tab is one independent calculator
  // state. Switching tabs writes the current input state into the old
  // tab's slot, then hydrates from the new tab's slot.
  const [tabs, setTabs] = useState<TabState[]>(() =>
    initialPricingTabs.length > 0
      ? initialPricingTabs.map(tabFromSnapshot)
      : [blankTab(commissionSeed)],
  );
  const [activeTabIndex, setActiveTabIndex] = useState<number>(0);

  // --- Issued quote versions (separate from calculator tabs) ---------
  // The customer-facing quote document supports its own Excel-style tabs
  // for multiple saved versions. We track them in calculator state because
  // (a) saving them needs the workflowState/PUT plumbing that already
  // lives here, and (b) the popup posts messages back to this window when
  // the user clicks Save inside the quote. Refs let the postMessage
  // handler read the latest value without re-binding.
  const [issuedQuotes, setIssuedQuotes] = useState<IssuedQuoteTab[]>(
    () => initialIssuedQuotes ?? [],
  );
  const issuedQuotesRef = useRef<IssuedQuoteTab[]>(issuedQuotes);
  useEffect(() => {
    issuedQuotesRef.current = issuedQuotes;
  }, [issuedQuotes]);
  // The popup window we last opened — used to validate inbound postMessage
  // events (we only listen to events from THIS window reference).
  const quotePopupRef = useRef<Window | null>(null);
  const workflowIdRef = useRef<string | null>(workflowId);
  useEffect(() => {
    workflowIdRef.current = workflowId;
  }, [workflowId]);
  const workflowStateRef = useRef<WorkflowState | null>(workflowState);
  useEffect(() => {
    workflowStateRef.current = workflowState;
  }, [workflowState]);
  // Auto-numbered fallback when a tab doesn't have a label / picked product.
  // We just use "Tab N" based on display position.

  // --- Workflow product picker ----------------------------------------
  // Only relevant when we were launched from a workflow. "" means "not picked"
  // — the dropdown shows "Choose product" in that state. Tab-scoped.
  const [workflowProductUid, setWorkflowProductUid] = useState<string>(
    () => tabs[0]?.workflowProductUid ?? "",
  );

  // --- Save-to-workflow state ----------------------------------------
  // Only used when workflowId is set. We track the in-flight save plus the
  // last-known save timestamp so the UI can render "Saved · just now".
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // --- Print portal ---------------------------------------------------
  // We render the print summary into a portal attached directly to <body>
  // so the @media print stylesheet can `display: none` every sibling.
  // This avoids the blank-page bug we'd get when keeping the calculator
  // form in the print layout with `visibility: hidden`.
  const [printRoot, setPrintRoot] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = document.createElement("div");
    el.className = "pricing-print-portal";
    document.body.appendChild(el);
    setPrintRoot(el);
    return () => {
      el.remove();
    };
  }, []);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(
    () => tabs[0]?.savedAt ?? null,
  );

  const pickedProduct = useMemo(
    () => workflowProducts.find((p) => p.uid === workflowProductUid) ?? null,
    [workflowProducts, workflowProductUid],
  );
  // True when the picked workflow product is a PC-manufactured gummy pinned
  // to a Formula catalog entry. These behave like stock products for
  // section visibility (no vendor, no inbound costs — the product never
  // ships inbound to us; we make it), but with formula-specific copy and an
  // "Import cost from formula" action on the Product cost section.
  const isFormulaProduct = !!pickedProduct?.pinnedFormula;
  // True when the user picked an "existing stock" product on the workflow.
  // Hides every inbound-cost input (freight/insurance/duties/customs/lab/
  // other fees) because the landed cost is already known from Fishbowl —
  // the calculator collapses to unit cost × qty + margin = sale price.
  // Formula products ride the same rails: their True Cost import already
  // includes labor, overhead, AND lab testing, so surfacing the inbound
  // testing/freight inputs would double-count.
  // Fishbowl says there is none of this product in the building. An average
  // cost outlives the last piece, so "existing stock" with an empty shelf is
  // not a cheap quote — it is a purchase nobody has priced yet. The tab
  // therefore stops behaving like stock entirely: it switches itself onto the
  // purchase path below (vendor, shipping origin, inbound costs all return)
  // and shows no price until someone enters what it will cost to buy.
  //
  // Only a real zero does this. A null quantity means the sync has never
  // reported on this product, which is not the same as reporting none.
  const stockExhausted =
    pickedProduct?.sourceMode === "stock" &&
    !isFormulaProduct &&
    typeof pickedProduct.stockQtyOnHand === "number" &&
    pickedProduct.stockQtyOnHand <= 0;
  // The workflow says WE make this bulk ("Manufactured at PharmaCenter"),
  // whatever the product picker holds. That is a fact about where the bulk
  // comes from, and it is true before anyone pins a formula.
  const isPcManufactured = workflowState?.source === "pharmacenter";
  // True when the picked product needs no inbound costs. Stock qualifies
  // only while there is stock; formula products always do; and so does
  // anything we manufacture.
  //
  // PC-manufactured used to qualify only VIA a pinned formula, and on a
  // Finished Product the formula picker is labelled "Bulk formula
  // (optional)". So a gummy made here and packed into sachets, with no
  // formula pinned yet, was priced as an import: $500 lab testing, $200
  // other costs and 25% duty on a bulk that never crosses a border and
  // never ships to us. Q0072.
  //
  // Note this also outranks stockExhausted: an empty shelf means "make
  // more", not "go buy some", when the shelf is ours to fill.
  const isStockProduct =
    (pickedProduct?.sourceMode === "stock" && !stockExhausted) ||
    isFormulaProduct ||
    isPcManufactured;


  // --- Vendor picker --------------------------------------------------
  // Mirrors the customer selector UX on /start: toggle between existing
  // (autocomplete from vendors table) and new (free-text). All vendor
  // fields are tab-scoped — switching tabs replaces them via applyTab.
  const [vendorMode, setVendorMode] = useState<VendorMode>(
    () => tabs[0]?.vendorMode ?? "existing",
  );
  const [vendorId, setVendorId] = useState<string | null>(
    () => tabs[0]?.vendorId ?? null,
  );
  const [vendorName, setVendorName] = useState<string | null>(
    () => tabs[0]?.vendorName ?? null,
  );
  const [vendorSearch, setVendorSearch] = useState<string>(
    () => tabs[0]?.vendorSearch ?? "",
  );
  const [vendorResults, setVendorResults] = useState<VendorRow[]>([]);
  const [vendorSearching, setVendorSearching] = useState(false);
  // True when the user is actively browsing the dropdown — once they pick a
  // vendor we collapse the search list. The "Change" link reopens it.
  const [vendorEditing, setVendorEditing] = useState(
    () => tabs[0]?.vendorEditing ?? true,
  );
  const [newVendorName, setNewVendorName] = useState<string>(
    () => tabs[0]?.newVendorName ?? "",
  );

  // Debounced search against the vendors table. We use ilike so any
  // substring matches, matching how the customer selector behaves.
  useEffect(() => {
    if (vendorMode !== "existing") {
      setVendorResults([]);
      return;
    }
    const term = vendorSearch.trim();
    if (term.length === 0) {
      setVendorResults([]);
      return;
    }
    const sb = getBrowserClient();
    if (!sb) return;
    setVendorSearching(true);
    const handle = setTimeout(async () => {
      const { data, error } = await sb
        .from("vendors")
        .select("id, name")
        .eq("active", true)
        .ilike("name", `%${term}%`)
        .order("name")
        .limit(VENDOR_SEARCH_LIMIT);
      // Table may not exist yet in the schema (early bootstrap); swallow
      // and treat as "no results" so the UI doesn't surface a scary error.
      if (error) {
        console.warn("vendors search failed:", error.message);
        setVendorResults([]);
      } else {
        setVendorResults((data ?? []) as VendorRow[]);
      }
      setVendorSearching(false);
    }, 180);
    return () => {
      clearTimeout(handle);
      setVendorSearching(false);
    };
  }, [vendorSearch, vendorMode]);

  const pickVendor = (v: VendorRow) => {
    setVendorId(v.id);
    setVendorName(v.name);
    setVendorSearch(v.name);
    setVendorEditing(false);
    setVendorResults([]);
  };

  const resetVendor = () => {
    setVendorId(null);
    setVendorName(null);
    setVendorSearch("");
    setVendorEditing(true);
    setVendorResults([]);
  };

  const onVendorModeChange = (next: VendorMode) => {
    setVendorMode(next);
    // Clear cross-mode state so we don't keep stale picks lingering.
    setVendorId(null);
    setVendorName(null);
    setVendorSearch("");
    setVendorResults([]);
    setVendorEditing(true);
  };

  const selectedVendorDisplay =
    vendorMode === "existing"
      ? vendorName
      : newVendorName.trim().length > 0
        ? newVendorName.trim()
        : null;

  // --- Inputs ----------------------------------------------------------
  // Every cost-input hook seeds from tabs[0] so a workflow that already has
  // saved tabs lands on the first tab pre-filled. Switching tabs writes the
  // current values into the previous tab and replays setters with the new
  // tab's values (see switchTab below).
  const [shippingOrigin, setShippingOrigin] = useState<ShippingOrigin>(
    () => tabs[0]?.shippingOrigin ?? "usa",
  );
  // Default Incoterm. Only meaningful when shippingOrigin is "international".
  // CIF is the most common term we quote against — supplier pays freight +
  // insurance to the destination port and we cover duties + customs.
  const [incoterm, setIncoterm] = useState<Incoterm>(
    () => tabs[0]?.incoterm ?? "CIF",
  );
  const [unitCost, setUnitCost] = useState<string>(() => tabs[0]?.unitCost ?? "");
  const [quantity, setQuantity] = useState<string>(() => tabs[0]?.quantity ?? "");

  // --- Formula cost import (task #165) --------------------------------
  // UNIT CONVENTION: the calculator's Quantity is in sales units where
  // 1 unit = 1,000 gummies — the same convention /start uses when it seeds
  // the workflow quantity from the formula's Target Yield. So the imported
  // Cost per unit = costingComputed.totalUsdPerPiece × 1,000, which equals
  // the "COST PER THOUSAND" readout on the formula's Costing tab.
  const [formulaImport, setFormulaImport] = useState<FormulaImportState>({
    status: "idle",
  });
  // Auto-import when the tab points at a formula product: reset the old
  // breakdown, then fetch the new one immediately so the COSTS card is
  // visible without the rep having to click anything. The auto path only
  // fills Cost per unit when the field is empty (saved tabs may carry a
  // rep-adjusted cost we must not stomp on hydration); the button re-runs
  // with force:true and always stamps.
  // Last value WE stamped into Cost per unit. Lets qty-driven re-imports
  // tell "field still holds our number" (safe to update) apart from "rep
  // typed their own cost" (leave it alone).
  const lastImportedCostRef = useRef<string>("");
  useEffect(() => {
    setFormulaImport({ status: "idle" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflowProductUid]);
  // Fetch (and re-fetch) the formula costing whenever the product or the
  // quoted quantity changes. Labor + overhead amortize over the run, so a
  // different quantity is a genuinely different per-piece cost — the API
  // recomputes with ?yieldUnits=<pieces>. Debounced so typing "150,000"
  // doesn't fire six requests.
  useEffect(() => {
    const pin = workflowProducts.find(
      (p) => p.uid === workflowProductUid,
    )?.pinnedFormula;
    if (!pin) return;
    const t = setTimeout(() => {
      void importFormulaCostFor(pin, { force: false });
    }, 500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflowProductUid, quantity]);
  const importFormulaCost = () => {
    const pin = pickedProduct?.pinnedFormula;
    if (pin) void importFormulaCostFor(pin, { force: true });
  };
  const importFormulaCostFor = async (
    pin: { formulaId: string; formulaNumber: number; versionNum: number },
    opts: { force: boolean },
  ) => {
    setFormulaImport({ status: "loading" });
    try {
      // Pass the quoted quantity as a yield override (units × 1,000 =
      // pieces) so the API recomputes labor/overhead amortization for THIS
      // run size. No quantity yet → server uses the formula's saved
      // Target Yield.
      const qtyPieces = Math.round(num(quantity) * 1000);
      const yieldParam =
        Number.isFinite(qtyPieces) && qtyPieces > 0
          ? `?yieldUnits=${qtyPieces}`
          : "";
      const res = await fetch(
        `/api/formulas/${encodeURIComponent(pin.formulaId)}${yieldParam}`,
      );
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `fetch_failed_${res.status}`);
      }
      // costingComputed is null when the formula has no Costing tab data —
      // a setup gap the rep can fix, so say exactly that instead of a
      // generic failure.
      const cc = data?.latestVersion?.costingComputed;
      if (!cc || typeof cc.totalUsdPerPiece !== "number") {
        setFormulaImport({
          status: "error",
          message:
            "This formula has no completed Costing tab yet. Open it in the Formula app, fill in the Costing tab (material sources, labor, overhead), hit Save, then import again.",
        });
        return;
      }
      // Prefer the server's cents-rounded per-thousand figure (computed
      // from the unrounded per-piece total, matching the Costing tab's
      // "Cost per Thousand" exactly). Fall back to ×1000 of the rounded
      // per-piece total for API responses that pre-date the field.
      const perUnit =
        typeof cc.costPerThousandUsd === "number"
          ? cc.costPerThousandUsd
          : cc.totalUsdPerPiece * 1000;
      const formatted = formatValueInput(perUnit.toFixed(2));
      if (opts.force) {
        setUnitCost(formatted);
        lastImportedCostRef.current = formatted;
      } else {
        // Auto path: update when the field is empty OR still holds the
        // value WE stamped last time (qty-driven re-imports should track
        // the field). A cost the rep typed themselves — or a saved tab's
        // hydrated value — is left alone.
        setUnitCost((prev) => {
          if (!prev || prev.trim() === "" || prev === lastImportedCostRef.current) {
            lastImportedCostRef.current = formatted;
            return formatted;
          }
          return prev;
        });
      }
      setFormulaImport({
        status: "done",
        perUnit,
        breakdown: {
          material: cc.materialUsdPerPiece ?? null,
          labor: cc.laborUsdPerPiece ?? null,
          overhead: cc.overheadUsdPerPiece ?? null,
          testing: cc.testingUsdPerPiece ?? null,
        },
        totalPerPiece: cc.totalUsdPerPiece ?? null,
        costPerKg: typeof cc.costPerKgUsd === "number" ? cc.costPerKgUsd : null,
        totalBatchCost:
          typeof cc.totalBatchCostUsd === "number" ? cc.totalBatchCostUsd : null,
        savedAt: data?.latestVersion?.createdAt ?? null,
        scenarios: Array.isArray(data?.latestVersion?.costing?.scenarios)
          ? data.latestVersion.costing.scenarios.filter(
              (s: { qty?: unknown }) =>
                typeof s?.qty === "number" && s.qty > 0,
            )
          : [],
        baseYieldUnits: data?.latestVersion?.targetYieldUnits ?? 0,
      });
    } catch {
      setFormulaImport({
        status: "error",
        message:
          "Couldn't reach the Formula app. Check your connection and try again.",
      });
    }
  };
  const [freight, setFreight] = useState<string>(() => tabs[0]?.freight ?? "");
  // International-shipment specific cost slots. Each is a total-dollar
  // amount distributed across qty (same as freight/handling).
  const [insurance, setInsurance] = useState<string>(() => tabs[0]?.insurance ?? "");
  const [customsBroker, setCustomsBroker] = useState<string>(
    () => tabs[0]?.customsBroker ?? "",
  );
  const [dutiesPct, setDutiesPct] = useState<string>(() => tabs[0]?.dutiesPct ?? "");
  const [handling, setHandling] = useState<string>(() => tabs[0]?.handling ?? "");
  // Lab / analytical testing fee. Constant on all terms — always shown.
  const [testing, setTesting] = useState<string>(
    () => tabs[0]?.testing ?? String(DEFAULT_LAB_TESTING),
  );
  const [margin, setMargin] = useState<string>(() => tabs[0]?.margin ?? "30");
  const [marginMode, setMarginMode] = useState<Mode>(
    () => tabs[0]?.marginMode ?? "gross-margin",
  );
  // Sales commissions (task #352) — % of sale price, deducted from gross
  // profit. Fresh bulk tabs arrive pre-seeded via blankTab(commissionSeed);
  // saved tabs hydrate exactly what they stored (legacy = blank = 0%).
  const [hosCommissionPct, setHosCommissionPct] = useState<string>(
    () => tabs[0]?.hosCommissionPct ?? "",
  );
  const [repCommissionPct, setRepCommissionPct] = useState<string>(
    () => tabs[0]?.repCommissionPct ?? "",
  );

  // v2 landed-cost model state (task #155). shippingMode toggles Air/Ocean
  // for international shipments; otherCosts is the catch-all buffer for
  // hold/exam fees; deliveryOverride only kicks in when the rep decides the
  // shipment is heavy enough that the $230 LCL flat rate no longer applies.
  const [shippingMode, setShippingMode] = useState<"ocean" | "air">(
    () => tabs[0]?.shippingMode ?? DEFAULT_SHIPPING_MODE,
  );
  const [otherCosts, setOtherCosts] = useState<string>(
    () => tabs[0]?.otherCosts ?? String(DEFAULT_OTHER_COSTS),
  );
  const [deliveryOverride, setDeliveryOverride] = useState<string>(
    () => tabs[0]?.deliveryOverride ?? "",
  );
  // Domestic v1 state (task #157). Only accessorials feeds landed cost;
  // the rest is metadata for the lane-history phase.
  const [domesticMode, setDomesticMode] = useState<DomesticMode>(
    () => tabs[0]?.domesticMode ?? "ftl",
  );
  const [originState, setOriginState] = useState<string>(
    () => tabs[0]?.originState ?? "",
  );
  const [shipmentWeightLb, setShipmentWeightLb] = useState<string>(
    () => tabs[0]?.shipmentWeightLb ?? "",
  );
  // Grams per each for this product. Blank means "use the dosage form's
  // median", which is all DEFAULT_UNIT_WEIGHT_G can offer.
  const [pieceWeightG, setPieceWeightG] = useState<string>(
    () => tabs[0]?.pieceWeightG ?? "",
  );
  const [palletCount, setPalletCount] = useState<string>(
    () => tabs[0]?.palletCount ?? "",
  );
  const [freightClass, setFreightClass] = useState<string>(
    () => tabs[0]?.freightClass ?? "",
  );
  const [accessorials, setAccessorials] = useState<string>(
    () => tabs[0]?.accessorials ?? "",
  );

  // Domestic freight auto-calc (task #339). We compute a suggested $ from
  // the zone-based rate table whenever mode / origin / weight change, and
  // stamp it into the freight field. We remember the last suggestion so
  // that if the rep manually overwrites it, we back off — subsequent
  // auto-suggestions only replace the freight when it still matches the
  // previous auto-fill or is empty. That way, the rep never has to fight
  // us for control of the field.
  const domesticSuggestion = useMemo(() => {
    if (shippingOrigin !== "usa") return null;
    return suggestDomesticFreight(domesticMode, originState, num(shipmentWeightLb));
  }, [shippingOrigin, domesticMode, originState, shipmentWeightLb]);
  const lastAutoFilledFreightRef = useRef<string>(seedFreightRef(tabs[0]));
  useEffect(() => {
    if (!domesticSuggestion) return;
    const suggestionStr = String(domesticSuggestion.total.toFixed(2));
    // Only auto-fill when freight is blank OR was previously stamped by us
    // (matches our last remembered suggestion). Once the rep types anything
    // else, `freight !== lastAutoFilledFreightRef.current` and we bail.
    const freightIsEmpty = !freight || freight.trim() === "";
    const freightMatchesLast = freight === lastAutoFilledFreightRef.current;
    if (freightIsEmpty || freightMatchesLast) {
      setFreight(suggestionStr);
      lastAutoFilledFreightRef.current = suggestionStr;
    }
  }, [domesticSuggestion]);

  // The assumed piece weight when nobody has typed one. A flat 1 g, by
  // operator decision 2026-11-13, rather than the dosage-form median.
  // DEFAULT_UNIT_WEIGHT_G still backs the international delivery tier; it
  // just no longer guesses on this form, where the rep is standing right
  // there and can say.
  //
  // Worth knowing what it costs: a gummy is 3.0 g, so a gummy load
  // defaults to a third of its real weight until someone types the
  // number. The field is the fix for that, not the default.
  const formUnitWeightG = ASSUMED_PIECE_WEIGHT_G;
  // What the weight maths actually uses. A typed piece weight wins over the
  // assumption, and it feeds the international delivery tier as well as the
  // domestic pounds -- it is one physical fact, not two.
  const unitWeightG = useMemo(() => {
    const typed = num(pieceWeightG);
    return typed > 0 ? typed : ASSUMED_PIECE_WEIGHT_G;
  }, [pieceWeightG]);
  const pieceWeightIsTyped = num(pieceWeightG) > 0;

  // Shipment weight, derived the same way the international delivery tier
  // has always derived it: shipmentKg = quantity x unitWeightG. The units
  // cancel because a bulk "unit" is 1,000 eaches and unitWeightG is grams
  // per each -- 1,000 x g = kg. See DEFAULT_UNIT_WEIGHT_G.
  //
  // The domestic side never got this. The rep typed pounds by hand, and a
  // blank weight makes suggestDomesticFreight() return null, which is why
  // a USA quote could sit at $0.00 freight with every other field filled
  // in and nothing saying what was missing.
  const suggestedWeight = useMemo(() => {
    if (shippingOrigin !== "usa") return null;
    return deriveShipmentWeight(quantity, pieceWeightG, palletCount);
  }, [shippingOrigin, quantity, pieceWeightG, palletCount]);
  const suggestedWeightLb = suggestedWeight ? suggestedWeight.totalLb : null;

  // Same back-off rule as the freight auto-fill below: stamp the field
  // while it is blank or still holds our last suggestion, and the moment
  // the rep types their own figure, stop touching it. A weight read off a
  // real packing list beats one derived from an average piece weight, and
  // the rep should never have to fight the form for it.
  const lastAutoFilledWeightRef = useRef<string>(seedWeightRef(tabs[0]));
  useEffect(() => {
    if (suggestedWeightLb === null) return;
    const next = String(suggestedWeightLb);
    const isEmpty = !shipmentWeightLb || shipmentWeightLb.trim() === "";
    const matchesLast = shipmentWeightLb === lastAutoFilledWeightRef.current;
    if (isEmpty || matchesLast) {
      setShipmentWeightLb(next);
      lastAutoFilledWeightRef.current = next;
    }
  }, [suggestedWeightLb]);

  // True when the figure in the box is ours rather than the rep's, which
  // is the difference between "derived, here is how" and "you typed this".
  const weightIsAuto =
    suggestedWeightLb !== null &&
    shipmentWeightLb === lastAutoFilledWeightRef.current &&
    shipmentWeightLb.trim() !== "";

  // Which buyer-side cost inputs to show for the current shipping mode.
  // For USA we hide everything Incoterm-related and only keep freight +
  // testing + other fees. For international we let the Incoterm decide.
  // For stock products every inbound cost is hidden — the landed cost is
  // already in Fishbowl, so unit cost × qty IS the landed total.
  const visibility = isStockProduct
    ? { freight: false, insurance: false, duties: false, customs: false }
    : shippingOrigin === "usa"
      ? { freight: true, insurance: false, duties: false, customs: false }
      : INCOTERM_FIELDS[incoterm];

  // When the user picks a workflow product, copy its quantity into the qty
  // field (overwriting whatever was there). Saved-snapshot hydration lives
  // at the tab level now — switching tabs handles the full hydrate path.
  const onPickWorkflowProduct = (uid: string) => {
    setWorkflowProductUid(uid);
    const product = workflowProducts.find((p) => p.uid === uid);
    if (product?.quantity) {
      setQuantity(formatQtyInput(product.quantity));
    }
    // Existing-stock products: pre-fill Cost per unit with Fishbowl's
    // inventory average cost (products.avg_cost). Same overwrite policy
    // as quantity above — picking a product is an explicit action, so
    // stamping the field beats guarding a stale value. The rep can still
    // type over it.
    //
    // Skipped when Fishbowl shows none on hand: that average is what the
    // LAST units cost us, and stamping it into a tab that has become a
    // purchase would quote new goods at the old price — the precise mistake
    // the stock check exists to stop.
    const emptyShelf =
      product?.sourceMode === "stock" &&
      typeof product.stockQtyOnHand === "number" &&
      product.stockQtyOnHand <= 0;
    if (
      product?.sourceMode === "stock" &&
      !emptyShelf &&
      typeof product.stockAvgCost === "number" &&
      product.stockAvgCost > 0
    ) {
      setUnitCost(formatValueInput(product.stockAvgCost.toFixed(2)));
    }
  };

  // --- Can we save right now? -----------------------------------------
  // True whenever the calculator was opened from a workflow. We don't gate
  // on workflowProductUid anymore because tabs may legitimately be unlabelled
  // (e.g. a scratch tab the user hasn't picked a product for yet).
  const canSave = !!workflowId && !!workflowState;

  // --- Derived ---------------------------------------------------------
  // Active-tab live results. Delegates to the shared computeResults helper
  // so the save handler can re-derive results for inactive tabs from their
  // stored inputs without duplicating math. For stock products we zero
  // out every inbound cost so the landed total collapses to product cost
  // (which the user enters as the known landed unit cost from Fishbowl).
  /**
   * Existing stock, checked against Fishbowl's quantity.
   *
   * There is no "none on hand" level here: that case is handled earlier by
   * stockExhausted, which takes the tab off the stock path altogether and
   * quotes it as a purchase. By the time this runs, stock exists.
   *
   * "short"  — some on hand, but less than the quantity being quoted. The
   *            price still shows: the units may not be identical (Fishbowl
   *            counts in the product's own unit, bulk quotes in thousands),
   *            so this states the shortfall and leaves the judgement to the
   *            rep rather than blanking a number that may be right.
   * "unknown"— never synced. Say so rather than imply either answer.
   */
  const stockCheck = useMemo(() => {
    if (!pickedProduct || pickedProduct.sourceMode !== "stock") return null;
    // Empty shelf: the tab is on the purchase path now and this section is
    // not rendered. Bail rather than fall through and report a "shortfall"
    // against zero.
    if (stockExhausted) return null;
    const onHand = pickedProduct.stockQtyOnHand;
    if (onHand === null || onHand === undefined)
      return { level: "unknown" as const, onHand: null, needed: null };
    const needed = num(quantity);
    if (needed > 0 && needed > onHand)
      return { level: "short" as const, onHand, needed };
    return { level: "ok" as const, onHand, needed };
  }, [pickedProduct, quantity, stockExhausted]);

  // A tab saved while the product was in stock still carries Fishbowl's
  // average cost in Cost per unit. Once the shelf is empty that number is
  // history, not a quote, and leaving it there would price a purchase at
  // what the last units cost us. Clear it when the tab flips — but only if
  // it still holds the average, never a figure someone typed themselves.
  const stockAvgCost = pickedProduct?.stockAvgCost;
  useEffect(() => {
    if (!stockExhausted) return;
    if (typeof stockAvgCost !== "number" || stockAvgCost <= 0) return;
    // Compare at cent resolution, not exactly: the field was pre-filled with
    // stockAvgCost.toFixed(2), so a raw average of 16.3612 lands in the box
    // as "16.36" and an === test would decide the rep typed it.
    setUnitCost((prev) =>
      prev.trim() !== "" && Math.abs(num(prev) - stockAvgCost) < 0.005
        ? ""
        : prev,
    );
  }, [stockExhausted, stockAvgCost, pickedProduct?.uid]);

  const stockAsOf = pickedProduct?.stockQtyOnHandAt
    ? new Date(pickedProduct.stockQtyOnHandAt).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
      })
    : null;

  const results = useMemo(
    () =>
      computeResults({
        unitCost,
        quantity,
        freight: isStockProduct ? "" : freight,
        insurance: isStockProduct ? "" : insurance,
        customsBroker: isStockProduct ? "" : customsBroker,
        dutiesPct: isStockProduct ? "" : dutiesPct,
        handling: isStockProduct ? "" : handling,
        testing: isStockProduct ? "" : testing,
        // Finished Product: no margin here — the Packaging tab prices the unit.
        margin: isFinishedProduct ? "0" : margin,
        marginMode,
        shippingOrigin,
        incoterm,
        // v2 fields — passed even for stock products so USA/mixed cases stay
        // consistent. The math function itself zeros them out where appropriate.
        shippingMode,
        otherCosts: isStockProduct ? "" : otherCosts,
        deliveryOverride: isStockProduct ? "" : deliveryOverride,
        unitWeightG,
        // Domestic v1 (task #157): accessorials feeds the USA landed
        // cost; the metadata fields don't affect math but are still
        // captured on the tab state / snapshot.
        accessorials: isStockProduct ? "" : accessorials,
        // Commissions (task #352) apply to every quote type — they're a
        // % of the sale price, so stock / PC-manufactured products keep
        // them even though inbound costs are zeroed.
        hosCommissionPct: isFinishedProduct ? "0" : hosCommissionPct,
        repCommissionPct: isFinishedProduct ? "0" : repCommissionPct,
      }),
    [
      unitCost, quantity,
      freight, insurance, customsBroker, dutiesPct, handling, testing,
      margin, marginMode,
      shippingOrigin, incoterm,
      shippingMode, otherCosts, deliveryOverride, unitWeightG,
      accessorials,
      hosCommissionPct, repCommissionPct,
      isStockProduct,
    ],
  );

  // --- Tab swap helpers -----------------------------------------------
  // Grab every current input field as a TabState. Used right before we
  // change activeTabIndex so the previous tab keeps the user's edits.
  function snapshotCurrentTab(): TabState {
    const current = tabs[activeTabIndex];
    return {
      tabId: current?.tabId ?? newTabId(),
      label: current?.label ?? null,
      workflowProductUid,
      vendorMode,
      vendorId,
      vendorName,
      vendorSearch,
      vendorEditing,
      newVendorName,
      shippingOrigin,
      incoterm,
      unitCost,
      quantity,
      freight,
      insurance,
      customsBroker,
      dutiesPct,
      handling,
      testing,
      margin,
      marginMode,
      hosCommissionPct,
      repCommissionPct,
      savedAt: lastSavedAt,
      // v2 fields
      shippingMode,
      otherCosts,
      deliveryOverride,
      // Domestic v1 fields (task #157).
      domesticMode,
      originState,
      shipmentWeightLb,
      pieceWeightG,
      palletCount,
      freightClass,
      accessorials,
    };
  }

  // Push a TabState into every input setter. Order-sensitive only inasmuch as
  // React batches setters in event handlers, so we don't need to be careful.
  function applyTab(t: TabState) {
    setWorkflowProductUid(t.workflowProductUid);
    setVendorMode(t.vendorMode);
    setVendorId(t.vendorId);
    setVendorName(t.vendorName);
    setVendorSearch(t.vendorSearch);
    setVendorEditing(t.vendorEditing);
    setVendorResults([]);
    setNewVendorName(t.newVendorName);
    setShippingOrigin(t.shippingOrigin);
    setIncoterm(t.incoterm);
    setUnitCost(t.unitCost);
    setQuantity(t.quantity);
    setFreight(t.freight);
    setInsurance(t.insurance);
    setCustomsBroker(t.customsBroker);
    setDutiesPct(t.dutiesPct);
    setHandling(t.handling);
    setTesting(t.testing);
    setMargin(t.margin);
    setMarginMode(t.marginMode);
    setHosCommissionPct(t.hosCommissionPct);
    setRepCommissionPct(t.repCommissionPct);
    setLastSavedAt(t.savedAt);
    setSaveError(null);
    // v2 fields
    setShippingMode(t.shippingMode);
    setOtherCosts(t.otherCosts);
    setDeliveryOverride(t.deliveryOverride);
    // Domestic v1 fields (task #157).
    setDomesticMode(t.domesticMode);
    setOriginState(t.originState);
    setShipmentWeightLb(t.shipmentWeightLb);
    setPieceWeightG(t.pieceWeightG);
    // Re-seed from the incoming tab; never carry the outgoing tab's
    // suggestion across. Compared against the wrong tab's number this
    // either freezes a field we should be updating or overwrites one the
    // rep typed.
    lastAutoFilledWeightRef.current = seedWeightRef(t);
    lastAutoFilledFreightRef.current = seedFreightRef(t);
    setPalletCount(t.palletCount);
    setFreightClass(t.freightClass);
    setAccessorials(t.accessorials);
  }

  function switchTab(newIndex: number) {
    if (newIndex === activeTabIndex) return;
    if (newIndex < 0 || newIndex >= tabs.length) return;
    const snap = snapshotCurrentTab();
    setTabs((prev) =>
      prev.map((t, i) => (i === activeTabIndex ? snap : t)),
    );
    setActiveTabIndex(newIndex);
    applyTab(tabs[newIndex]);
  }

  function addTab() {
    const snap = snapshotCurrentTab();
    const fresh = blankTab(commissionSeed);
    setTabs((prev) => [
      ...prev.map((t, i) => (i === activeTabIndex ? snap : t)),
      fresh,
    ]);
    // The new tab is at the end of the freshly-extended array.
    setActiveTabIndex(tabs.length);
    applyTab(fresh);
  }

  /**
   * Copy a tab, inputs and all, and open the copy.
   *
   * The reason the costing boards grew scenarios: most of the time a second
   * calculation is the first one with ONE number moved — a different
   * quantity, a different margin, air instead of ocean. "+ Add tab" gives a
   * blank sheet, so comparing two near-identical cases meant typing the
   * same eleven fields twice and hoping they matched.
   */
  function duplicateTab(index: number) {
    // Snapshot first: the active tab's in-flight edits live in the field
    // state, not in `tabs`, so duplicating without this copies whatever was
    // there the last time something happened to snapshot it.
    const snap = snapshotCurrentTab();
    const withSnap = tabs.map((t, i) => (i === activeTabIndex ? snap : t));
    const source = withSnap[index];
    if (!source) return;
    const copy: TabState = {
      ...source,
      tabId: newTabId(),
      // A copy has never been written to the workflow. Carrying savedAt
      // across would date it to the original's save and read as saved when
      // nothing of it has been.
      savedAt: null,
      label: copyLabel(tabDisplayLabels[index], tabDisplayLabels),
    };
    // Immediately after its source, not at the end of the strip: the point
    // of a copy is to compare it with what it came from.
    const next = [
      ...withSnap.slice(0, index + 1),
      copy,
      ...withSnap.slice(index + 1),
    ];
    setTabs(next);
    setActiveTabIndex(index + 1);
    applyTab(copy);
  }

  function removeTab(index: number) {
    if (tabs.length <= 1) return; // always keep at least one tab
    const nextTabs = tabs.filter((_, i) => i !== index);
    setTabs(nextTabs);
    if (index === activeTabIndex) {
      // Closing the active tab — focus the neighbour to the left (or 0).
      const newIndex = Math.max(0, index - 1);
      setActiveTabIndex(newIndex);
      applyTab(nextTabs[newIndex]);
    } else if (index < activeTabIndex) {
      // Closing a tab to the left of the active one shifts our index down.
      setActiveTabIndex(activeTabIndex - 1);
    }
  }

  // Move the tab at `index` one slot to the left (-1) or right (+1). Keeps
  // the in-memory `tabs` array in sync with the displayed order and updates
  // `activeTabIndex` so the currently-selected tab stays selected after
  // the swap. We snapshot the active tab's in-flight edits first so a tab
  // the user was typing into doesn't lose data when its position changes.
  /** Move the tab at `index` to sit at `target`, carrying the active
   *  selection with it. The arrows and the drag both come through here so
   *  there is one reordering rule, not two that can disagree. */
  function reorderTab(index: number, target: number) {
    if (index === target || target < 0 || target >= tabs.length) return;
    const snap = snapshotCurrentTab();
    setTabs((prev) => {
      // Apply the latest in-flight edits to the previously-active tab so
      // its move doesn't fork from what the user sees.
      const withSnap = prev.map((t, i) => (i === activeTabIndex ? snap : t));
      const next = withSnap.slice();
      const [tab] = next.splice(index, 1);
      next.splice(target, 0, tab);
      return next;
    });
    // Follow the active tab to wherever it ended up. A neighbour swap moves
    // one slot; a longer drag shifts everything it jumped over by one.
    if (activeTabIndex === index) {
      setActiveTabIndex(target);
    } else if (index < activeTabIndex && target >= activeTabIndex) {
      setActiveTabIndex(activeTabIndex - 1);
    } else if (index > activeTabIndex && target <= activeTabIndex) {
      setActiveTabIndex(activeTabIndex + 1);
    }
  }

  function moveTab(index: number, direction: -1 | 1) {
    reorderTab(index, index + direction);
  }

  // Drag-to-reorder. `dragTab` is the tab being carried, `dropTab` the slot
  // it would land in — kept apart so the strip can show where it will go
  // before the mouse comes up.
  const [dragTab, setDragTab] = useState<number | null>(null);
  const [dropTab, setDropTab] = useState<number | null>(null);

  // Set any tab's label. Blank clears it, which drops the tab back to its
  // auto-derived name (the picked product, else "Tab N") rather than
  // leaving it nameless.
  function setTabLabel(index: number, next: string) {
    const trimmed = next.trim();
    setTabs((prev) =>
      prev.map((t, i) =>
        i === index ? { ...t, label: trimmed.length === 0 ? null : trimmed } : t,
      ),
    );
  }

  // Update just the active tab's label (the "Tab label" field below).
  function setActiveTabLabel(next: string) {
    setTabLabel(activeTabIndex, next);
  }

  // Rename-in-place on the tab strip. Three tabs all reading "90ct Creatine
  // monohydrate pouch" are indistinguishable, and the Tab label field is a
  // scroll away inside the active tab — the name should be editable where
  // it is read. null = nobody is renaming.
  const [renamingTab, setRenamingTab] = useState<number | null>(null);
  /** Which tab the pointer is over. Rename and duplicate show on the active
   *  tab and on whichever one you are pointing at -- the strip stays a row
   *  of names rather than a row of icons, and you can still act on a tab
   *  without switching to it first. */
  const [hoveredTab, setHoveredTab] = useState<number | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  function beginRename(index: number, currentDisplay: string) {
    // Seed with the tab's OWN label when it has one, otherwise the derived
    // name — so the first keystroke edits what the user can see rather than
    // an empty box.
    setRenameDraft(tabs[index]?.label?.trim() || currentDisplay);
    setRenamingTab(index);
  }
  function commitRename() {
    if (renamingTab === null) return;
    setTabLabel(renamingTab, renameDraft);
    setRenamingTab(null);
  }

  // Display labels for the tab bar. Falls back to picked-product name, then
  // to "Tab N" so every tab has something visible.
  const tabDisplayLabels = useMemo(() => {
    return tabs.map((t, i) => {
      if (t.label && t.label.trim().length > 0) return t.label.trim();
      const picked = workflowProducts.find((p) => p.uid === t.workflowProductUid);
      if (picked) return picked.label;
      return `Tab ${i + 1}`;
    });
  }, [tabs, workflowProducts]);

  // Take a TabState → PricingSnapshot ready for the workflow PUT. We
  // re-derive `result` from the inputs so each tab (even inactive ones)
  // carries an accurate result snapshot.
  /**
   * Do inbound costs apply to the tab pricing this product?
   *
   * A fact about the PRODUCT, not about which fields are on screen — this
   * runs for inactive tabs too, where isStockProduct (which follows the
   * picked product) would be the wrong answer. Stock and formula products
   * carry no inbound costs; a stock product Fishbowl shows as empty is a
   * purchase and does.
   */
  function noInboundForUid(uid: string): boolean {
    const p = workflowProducts.find((x) => x.uid === uid);
    if (!p) return false;
    if (p.pinnedFormula) return true;
    if (p.sourceMode !== "stock") return false;
    return !(
      typeof p.stockQtyOnHand === "number" && p.stockQtyOnHand <= 0
    );
  }

  function snapshotFromTab(t: TabState, fallbackSavedAt: string): PricingSnapshot {
    // Whether inbound costs apply is a fact about the PRODUCT this tab
    // prices, not about which fields the active tab happens to be showing —
    // this runs for inactive tabs too. Stock and formula products carry no
    // inbound costs; a stock product with an empty shelf is a purchase and
    // does. Saved with the snapshot so the costing boards read the answer
    // instead of re-deriving it from sourceMode and getting it wrong.
    const noInbound = noInboundForUid(t.workflowProductUid);
    const z = (v: string) => (noInbound ? "" : v);
    const r = computeResults({
      unitCost: t.unitCost,
      quantity: t.quantity,
      freight: z(t.freight),
      insurance: z(t.insurance),
      customsBroker: z(t.customsBroker),
      dutiesPct: z(t.dutiesPct),
      handling: z(t.handling),
      testing: z(t.testing),
      margin: t.margin,
      marginMode: t.marginMode,
      shippingOrigin: t.shippingOrigin,
      incoterm: t.incoterm,
      // v2 fields — the workflow-level dosage form is a constant per
      // calculator instance, so all tabs share the same unitWeightG.
      shippingMode: t.shippingMode,
      otherCosts: z(t.otherCosts),
      deliveryOverride: z(t.deliveryOverride),
      unitWeightG,
      // Domestic v1 (task #157) — accessorials feeds USA landed cost.
      accessorials: z(t.accessorials),
      // Commissions (task #352).
      hosCommissionPct: t.hosCommissionPct,
      repCommissionPct: t.repCommissionPct,
    });
    const vendorLabel =
      t.vendorMode === "existing" ? t.vendorName : t.newVendorName.trim() || null;
    return {
      tabId: t.tabId,
      label: t.label,
      workflowProductUid: t.workflowProductUid,
      vendorMode: t.vendorMode,
      vendorId: t.vendorMode === "existing" ? t.vendorId : null,
      vendorLabel,
      newVendorName: t.vendorMode === "new" ? t.newVendorName : "",
      shippingOrigin: t.shippingOrigin,
      incoterm: t.incoterm,
      unitCost: t.unitCost,
      quantity: t.quantity,
      freight: t.freight,
      insurance: t.insurance,
      customsBroker: t.customsBroker,
      dutiesPct: t.dutiesPct,
      handling: t.handling,
      testing: t.testing,
      margin: t.margin,
      marginMode: t.marginMode,
      // Commissions (task #352) — persist so the tab hydrates as saved.
      hosCommissionPct: t.hosCommissionPct,
      repCommissionPct: t.repCommissionPct,
      // v2 fields — persist so the tab hydrates exactly as saved.
      shippingMode: t.shippingMode,
      otherCosts: t.otherCosts,
      deliveryOverride: t.deliveryOverride,
      // Domestic v1 fields (task #157). All optional on the snapshot,
      // so pre-v1 tabs round-trip cleanly.
      domesticMode: t.domesticMode,
      originState: t.originState,
      shipmentWeightLb: t.shipmentWeightLb,
      pieceWeightG: t.pieceWeightG,
      palletCount: t.palletCount,
      freightClass: t.freightClass,
      accessorials: t.accessorials,
      noInboundCosts: noInbound,
      result: {
        landedTotal: r.landedTotal,
        landedPerUnit: r.landedPerUnit,
        salePerUnit: r.salePerUnit,
        totalRevenue: r.totalRevenue,
        grossProfit: r.grossProfit,
        effectiveMargin: r.effectiveMargin,
        effectiveMarkup: r.effectiveMarkup,
      },
      savedAt: t.savedAt ?? fallbackSavedAt,
      savedByEmail: "",
    };
  }

  // Open a brand-new browser window with a fully-styled customer-facing
  // quote HTML, then auto-trigger print so the user can Save as PDF. Each
  // tab on the calculator becomes one line item on the quote — line item
  // description prefers a saved tab label, else the picked product name,
  // else "Tab N".
  /** What the last Issue a Quote put on the sheet, for the save that
   *  follows — the postMessage handler cannot see live state. */
  const lastScenarioOptionsRef = useRef<QuoteScenarioOption[]>([]);

  const onIssueQuote = () => {
    // Snapshot the active tab so its latest in-flight edits show up.
    const current = snapshotCurrentTab();
    const snapshotted = tabs.map((t, i) => (i === activeTabIndex ? current : t));
    // A tab with no price does not become a line item. This used to compute
    // each tab's price here with the inbound costs left in regardless of the
    // product — so a tab whose Cost per unit was empty (an out-of-stock
    // product now quoted as a purchase, say) still printed a price built
    // from nothing but the default freight and testing. A customer-facing
    // quote is the last place to invent a number.
    const priced: QuoteLineItem[] = [];
    const unpriced: string[] = [];
    snapshotted.forEach((t, i) => {
      const noInbound = noInboundForUid(t.workflowProductUid);
      const z = (v: string) => (noInbound ? "" : v);
      const r = computeResults({
        unitCost: t.unitCost,
        quantity: t.quantity,
        // Stock and formula products carry no inbound costs — match what
        // the calculator UI shows.
        freight: z(t.freight),
        insurance: z(t.insurance),
        customsBroker: z(t.customsBroker),
        dutiesPct: z(t.dutiesPct),
        handling: z(t.handling),
        testing: z(t.testing),
        margin: t.margin,
        marginMode: t.marginMode,
        shippingOrigin: t.shippingOrigin,
        incoterm: t.incoterm,
        shippingMode: t.shippingMode,
        otherCosts: z(t.otherCosts),
        deliveryOverride: z(t.deliveryOverride),
        unitWeightG,
        accessorials: z(t.accessorials),
        // Commissions are part of the landed cost: the sale price is solved
        // so it covers them on top of the margin. Leaving them out here
        // quoted a price BELOW the one the calculator displayed — Q0039's
        // 500-unit tab showed $60.41 on screen and printed $57.76, which is
        // exactly $23,105 / 500 / 0.8 with the 0.5% + 3% commissions
        // dropped. The issue path has always omitted them; it recomputes
        // rather than reading the figures already on screen, so every field
        // it forgets is a silent discount.
        hosCommissionPct: t.hosCommissionPct,
        repCommissionPct: t.repCommissionPct,
      });
      const product = workflowProducts.find((p) => p.uid === t.workflowProductUid);
      const desc =
        (t.label && t.label.trim().length > 0 && t.label.trim()) ||
        product?.label ||
        `Tab ${i + 1}`;
      const fullDesc = product?.sub ? `${desc} — ${product.sub}` : desc;
      const qty = num(t.quantity);
      if (!r.hasInputs || !(r.salePerUnit > 0) || !(qty > 0)) {
        unpriced.push(fullDesc);
        return;
      }
      priced.push({
        itemRef: `ITEM ${priced.length + 1}`,
        description: fullDesc,
        quantity: qty,
        unitPrice: r.salePerUnit,
        // The tab's own name is what the chooser lists. Every tab stays
        // ticked, which is what this quote has always printed -- the
        // chooser only adds the ability to take one off.
        scenarioName: desc,
      });
    });

    if (priced.length === 0) {
      window.alert(
        unpriced.length === 1
          ? `Nothing to quote yet — ${unpriced[0]} has no price.\n\nEnter a cost per unit and quantity, then issue the quote.`
          : "Nothing to quote yet — none of these tabs has a price.\n\nEnter a cost per unit and quantity, then issue the quote.",
      );
      return;
    }
    if (unpriced.length > 0) {
      const ok = window.confirm(
        `${unpriced.length === 1 ? "This item has" : "These items have"} no price and will be LEFT OFF the quote:\n\n` +
          unpriced.map((d) => `  • ${d}`).join("\n") +
          `\n\nIssue the quote with the remaining ${priced.length === 1 ? "item" : `${priced.length} items`}?`,
      );
      if (!ok) return;
    }
    // Two tabs can carry the same name, and the chooser keys on it -- a
    // duplicate would point both tick boxes at one row. Disambiguate here
    // rather than forbidding it on the strip, where a repeated name is the
    // user's business.
    const seenNames = new Map<string, number>();
    for (const li of priced) {
      const base = li.scenarioName || li.description;
      const n = (seenNames.get(base) ?? 0) + 1;
      seenNames.set(base, n);
      li.scenarioName = n === 1 ? base : `${base} (${n})`;
    }
    const lineItems: QuoteLineItem[] = priced;
    lastScenarioOptionsRef.current = priced.map((li) => ({
      name: li.scenarioName!,
      description: li.description,
      quantity: li.quantity,
      unitPrice: li.unitPrice,
    }));

    // Build an absolute URL for the in-document Back-to-workflow pill.
    // Blob-URL tabs have a blob: origin, so a relative href would 404 — we
    // must point back to the app's origin explicitly.
    const backUrl =
      workflowId && typeof window !== "undefined"
        ? `${window.location.origin}/workflow/${workflowId}`
        : null;
    const backLabel = workflowId
      ? `Back to workflow${workflowLabel ? ` (${workflowLabel})` : ""}`
      : null;

    // Hydrate the popup with any previously-saved quote versions for this
    // workflow. Empty array = the popup builds a single default Version 1
    // tab from the current line items.
    const initialTabsForPopup: IssuedQuoteTab[] =
      issuedQuotesRef.current.length > 0 ? issuedQuotesRef.current : [];

    // Only the opener can persist (it has the API access). We tell the
    // popup whether saving is wired up at all by passing a flag.
    const saveEnabled = !!workflowId;

    const html = buildQuoteHtml({
      customerName,
      customerAddress,
      customerContact: newCustomerContact,
      customerEmail: newCustomerEmail,
      workflowLabel,
      preparerName: preparerName ?? "",
      preparerEmail,
      lineItems,
      // Lets a version issued earlier — which has no row for a tab added
      // since — have that tab ticked onto it.
      scenarioOptions: lastScenarioOptionsRef.current,
      backUrl,
      backLabel,
      initialTabs: initialTabsForPopup,
      issuingNew: true,
      saveEnabled,
      quoteKind: isFinishedProduct
        ? "Finished Product Quote"
        : isBulkWorkflow
          ? "Bulk Quote"
          : "Contract Packaging Quote",
    });

    // Use a Blob URL instead of document.write. Two reasons:
    //   1. window.open(..., "noopener") returns null, which used to leave
    //      the user staring at an empty about:blank. Now there's nothing
    //      special to do — the new tab loads the HTML directly.
    //   2. document.write after the new window's initial about:blank loads
    //      is timing-sensitive and sometimes leaves the page blank.
    const blob = new Blob([html], { type: "text/html" });
    const url = URL.createObjectURL(blob);
    const w = window.open(url, "_blank");
    if (!w) {
      window.alert(
        "Couldn't open the quote window — please allow popups for this site and try again.",
      );
      URL.revokeObjectURL(url);
      return;
    }
    // Track the window so the postMessage listener can validate that
    // inbound save/hydrate events came from this popup (and not some
    // other origin trying to spoof a save).
    quotePopupRef.current = w;
    // Revoke the URL after a delay so the browser has time to load it.
    // 30 seconds is generous; the blob is tiny so memory pressure isn't
    // a concern even if the user keeps the tab open.
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };

  // Auto-trigger the Issue Quote flow when the page is loaded with
  // ?issue=1 in the URL (the "Issue Quote" action on /workflow/[id]).
  // Runs once on mount so we don't loop on every state change.
  const autoIssuedRef = useRef(false);
  useEffect(() => {
    if (autoIssuedRef.current) return;
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("issue") !== "1") return;
    autoIssuedRef.current = true;
    // Defer a tick so the tabs/initial state have a chance to hydrate.
    const t = window.setTimeout(() => {
      onIssueQuote();
    }, 60);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Listen for save / hydrate messages from the issued-quote popup.
  // The popup is opened from a Blob URL so its origin is "null" — we
  // validate by identity (event.source === the window we opened) instead
  // of by origin string. Message envelope: { type, payload }.
  useEffect(() => {
    if (typeof window === "undefined") return;
    function onMessage(event: MessageEvent) {
      const w = quotePopupRef.current;
      if (!w || event.source !== w) return;
      const data = event.data as
        | { type: "issued-quotes-save"; tabs: IssuedQuoteTab[] }
        | { type: "issued-quotes-hydrate-request" }
        | null;
      if (!data || typeof data !== "object") return;
      if (data.type === "issued-quotes-hydrate-request") {
        // Replay current issued-quote tabs to the popup. Used when the
        // popup wants to re-sync after a delayed open or a navigation.
        try {
          w.postMessage(
            { type: "issued-quotes-hydrate", tabs: issuedQuotesRef.current },
            "*",
          );
        } catch {
          /* popup closed — ignore */
        }
        return;
      }
      if (data.type === "issued-quotes-save") {
        if (!Array.isArray(data.tabs)) return;
        const wfId = workflowIdRef.current;
        const wfState = workflowStateRef.current;
        if (!wfId || !wfState) {
          // No workflow context — we can't persist. Tell the popup so it
          // can show a hint to the user.
          try {
            w.postMessage(
              { type: "issued-quotes-saved", ok: false, error: "no_workflow" },
              "*",
            );
          } catch {
            /* ignore */
          }
          return;
        }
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
        const nextState: WorkflowState = {
          ...wfState,
          issuedQuotes: cleanTabs,
          // Ride along with the versions so reopening one from the
          // workflow page offers the same tabs. Left alone when nothing
          // has been issued this session, rather than wiped.
          ...(lastScenarioOptionsRef.current.length
            ? { quoteScenarios: lastScenarioOptionsRef.current }
            : {}),
        };
        // Persist on a detached task — postMessage handler doesn't await.
        (async () => {
          try {
            const res = await fetch(`/api/workflows/${wfId}`, {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ state: nextState }),
            });
            if (!res.ok) {
              const body = (await res.json().catch(() => null)) as
                | { error?: string }
                | null;
              throw new Error(body?.error || `http_${res.status}`);
            }
            setIssuedQuotes(cleanTabs);
            try {
              w.postMessage({ type: "issued-quotes-saved", ok: true }, "*");
            } catch {
              /* ignore */
            }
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
            } catch {
              /* ignore */
            }
          }
        })();
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const onSave = async () => {
    if (!workflowId || !workflowState) return;
    setSaving(true);
    setSaveError(null);
    try {
      // Snapshot the active tab into the tabs array first so we capture
      // the user's latest edits in this exact save.
      const now = new Date().toISOString();
      const currentSnap = snapshotCurrentTab();
      const stampedActive: TabState = { ...currentSnap, savedAt: now };
      const nextTabs = tabs.map((t, i) =>
        i === activeTabIndex ? stampedActive : t,
      );
      // Build PricingSnapshot[] for every tab — inactive tabs use their
      // existing savedAt if present, otherwise the same `now` stamp.
      const nextPricing = nextTabs.map((t) => snapshotFromTab(t, now));
      const nextState: WorkflowState = {
        ...workflowState,
        pricing: nextPricing,
      };
      const res = await fetch(`/api/workflows/${workflowId}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: nextState }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error || `save_failed_${res.status}`);
      }
      setTabs(nextTabs);
      setLastSavedAt(now);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "save_failed");
    } finally {
      setSaving(false);
    }
  };

  const reset = () => {
    setWorkflowProductUid("");
    setShippingOrigin("usa");
    setIncoterm("CIF");
    setUnitCost("");
    setQuantity("");
    setFreight("");
    setInsurance("");
    setCustomsBroker("");
    setDutiesPct(String(DEFAULT_DUTY_PCT));
    setHandling("");
    setTesting(String(DEFAULT_LAB_TESTING));
    setMargin("30");
    setMarginMode("gross-margin");
    // Commissions (task #352) — reseed the bulk defaults (blank elsewhere).
    setHosCommissionPct(commissionSeed?.hos ?? "");
    setRepCommissionPct(commissionSeed?.rep ?? "");
    // v2 fields — seed with the same defaults blankTab() uses.
    setShippingMode(DEFAULT_SHIPPING_MODE);
    setOtherCosts(String(DEFAULT_OTHER_COSTS));
    setDeliveryOverride("");
    // Domestic v1 fields (task #157) — blank/FTL default.
    setDomesticMode("ftl");
    setOriginState("");
    setShipmentWeightLb("");
    setPalletCount("");
    setFreightClass("");
    setAccessorials("");
    resetVendor();
    setNewVendorName("");
    setVendorMode("existing");
  };

  return (
    <div className="pricing">
      {/* Header action bar — always shown so the Print/Save-PDF button is
          available even on scratch calculations outside any workflow. The
          Save-to-workflow button only appears when we have workflow context. */}
      <div
        className="pricing-header-bar"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          padding: "10px 14px",
          background: "#f8fafc",
          border: "1px solid #e2e8f0",
          borderRadius: 10,
          marginBottom: 14,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          {canSave ? (
            <>
              <span style={{ fontSize: 13, color: "#64748b" }}>
                Workflow
                {workflowLabel ? ` ${workflowLabel}` : ""}
              </span>
              {customerName ? (
                <span style={{ fontSize: 13, color: "#0f172a", fontWeight: 500 }}>
                  · {customerName}
                </span>
              ) : null}
              {saveError ? (
                <span style={{ fontSize: 13, color: "#b91c1c" }}>
                  Couldn&rsquo;t save: {saveError}
                </span>
              ) : lastSavedAt ? (
                <span style={{ fontSize: 13, color: "#64748b" }}>
                  · Saved {relativeFromNow(lastSavedAt)}
                </span>
              ) : (
                <span style={{ fontSize: 13, color: "#64748b" }}>
                  · Not yet saved
                </span>
              )}
            </>
          ) : (
            <span style={{ fontSize: 13, color: "#64748b" }}>
              Scratch calculation — use Print / Save PDF to keep a copy.
            </span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="button-secondary"
            onClick={() => window.print()}
            title='Open the browser print dialog. Choose "Save as PDF" as the destination to get a one-page PDF of this tab.'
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
              // Reset is destructive — clear the active tab back to blank
              // v2 defaults. Confirm first so a stray click doesn't nuke a
              // half-typed quote. Only wipes the ACTIVE tab (matches the
              // Reset button already present in the Results section — this
              // one just makes it findable from the top action bar).
              if (
                window.confirm(
                  "Reset this tab to defaults? All typed inputs on the active tab will be cleared.",
                )
              ) {
                reset();
              }
            }}
            title="Clear this tab and restore default values (duty 25%, lab $500, other $200, mode Ocean)."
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
          {/* Finished Product: this is the Bulk tab, whose price is only half
              the unit — the quote is issued from the Packaging tab, which
              carries the finished-unit price. */}
          {workflowState?.type !== "finished-product" && (
            <button
              type="button"
              onClick={onIssueQuote}
              title="Generate a customer-facing quote (PDF) with every tab as a line item."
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
          )}
          {canSave ? (
            <button
              type="button"
              className="button-primary"
              onClick={onSave}
              disabled={saving}
              title="Save every tab on this calculator to the workflow"
            >
              {saving ? "Saving…" : "Save"}
            </button>
          ) : null}
        </div>
      </div>

      {/* Excel-style tab bar. Only meaningful in workflow context — outside
          a workflow the user has no place to save the tab anyway, so we hide
          the bar entirely. */}
      {canSave ? (
      <div
        role="tablist"
        aria-label="Pricing tabs"
        style={{
          display: "flex",
          alignItems: "flex-end",
          gap: 4,
          borderBottom: "1px solid #e2e8f0",
          marginBottom: 14,
          overflowX: "auto",
        }}
      >
        {tabs.map((t, i) => {
          const active = i === activeTabIndex;
          const label = tabDisplayLabels[i];
          return (
            <div
              key={t.tabId}
              role="tab"
              aria-selected={active}
              onClick={() => switchTab(i)}
              onMouseEnter={() => setHoveredTab(i)}
              onMouseLeave={() =>
                setHoveredTab((cur) => (cur === i ? null : cur))
              }
              // Not draggable mid-rename: the browser would drag the tab
              // instead of letting you select text in the input.
              draggable={renamingTab !== i}
              onDragStart={(e) => {
                setDragTab(i);
                e.dataTransfer.effectAllowed = "move";
                // Firefox refuses to start a drag without payload.
                e.dataTransfer.setData("text/plain", String(i));
              }}
              onDragOver={(e) => {
                if (dragTab === null) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (dropTab !== i) setDropTab(i);
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (dragTab !== null) reorderTab(dragTab, i);
                setDragTab(null);
                setDropTab(null);
              }}
              onDragEnd={() => {
                setDragTab(null);
                setDropTab(null);
              }}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "8px 12px",
                borderTopLeftRadius: 8,
                borderTopRightRadius: 8,
                border: "1px solid #e2e8f0",
                borderBottom: active ? "1px solid #fff" : "1px solid #e2e8f0",
                background: active ? "#fff" : "#f1f5f9",
                cursor:
                  renamingTab === i ? "default" : active ? "grab" : "pointer",
                fontSize: 14,
                fontWeight: active ? 600 : 500,
                color: active ? "#0f172a" : "#475569",
                marginBottom: -1,
                whiteSpace: "nowrap",
                // The tab being carried fades; the slot it would land in
                // gets a line on the edge the drop will push it toward, so
                // the result is visible before the mouse comes up.
                opacity: dragTab === i ? 0.4 : 1,
                boxShadow:
                  dropTab === i && dragTab !== null && dragTab !== i
                    ? dragTab < i
                      ? "inset -2px 0 0 0 #0f766e"
                      : "inset 2px 0 0 0 #0f766e"
                    : undefined,
              }}
            >
              {/* Reorder arrows. Hidden when there's only one tab. Each
                  shifts this tab one slot left/right; arrows disable at
                  the ends of the row so the user gets visual feedback. */}
              {tabs.length > 1 ? (
                <>
                  <button
                    type="button"
                    aria-label={`Move ${label} left`}
                    disabled={i === 0}
                    onClick={(e) => {
                      e.stopPropagation();
                      moveTab(i, -1);
                    }}
                    style={{
                      background: "transparent",
                      border: "none",
                      color: i === 0 ? "#cbd5e1" : "#475569",
                      cursor: i === 0 ? "not-allowed" : "pointer",
                      fontSize: 12,
                      lineHeight: 1,
                      padding: "0 2px",
                      fontFamily: "inherit",
                    }}
                  >
                    ◀
                  </button>
                  <button
                    type="button"
                    aria-label={`Move ${label} right`}
                    disabled={i === tabs.length - 1}
                    onClick={(e) => {
                      e.stopPropagation();
                      moveTab(i, 1);
                    }}
                    style={{
                      background: "transparent",
                      border: "none",
                      color: i === tabs.length - 1 ? "#cbd5e1" : "#475569",
                      cursor: i === tabs.length - 1 ? "not-allowed" : "pointer",
                      fontSize: 12,
                      lineHeight: 1,
                      padding: "0 2px",
                      fontFamily: "inherit",
                    }}
                  >
                    ▶
                  </button>
                </>
              ) : null}
              {renamingTab === i ? (
                <input
                  type="text"
                  autoFocus
                  value={renameDraft}
                  maxLength={48}
                  aria-label={`Rename ${label}`}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitRename();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setRenamingTab(null); // leave the label as it was
                    }
                  }}
                  style={{
                    font: "inherit",
                    color: "#0f172a",
                    border: "1px solid #94a3b8",
                    borderRadius: 4,
                    padding: "1px 4px",
                    width: Math.max(10, renameDraft.length + 2) + "ch",
                    maxWidth: 280,
                  }}
                />
              ) : (
                <span
                  title="Double-click to rename"
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    beginRename(i, label);
                  }}
                >
                  {label}
                </span>
              )}
              {/* Rename affordance. On the active tab and on the one under
                  the pointer: a pencil on EVERY tab turns the strip into a
                  row of icons, and a double-click alone is too well hidden
                  to count as "editable". */}
              {(active || hoveredTab === i) && renamingTab !== i ? (
                <button
                  type="button"
                  aria-label={`Rename ${label}`}
                  title="Rename this tab"
                  onClick={(e) => {
                    e.stopPropagation();
                    beginRename(i, label);
                  }}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "#94a3b8",
                    cursor: "pointer",
                    fontSize: 12,
                    lineHeight: 1,
                    padding: "0 2px",
                  }}
                >
                  ✎
                </button>
              ) : null}
              {/* Duplicate sits with rename, and appears the same way.
                  duplicateTab() snapshots the active tab before copying by
                  index, so copying a tab you are NOT on is already safe --
                  only the control was missing. */}
              {(active || hoveredTab === i) && renamingTab !== i ? (
                <button
                  type="button"
                  aria-label={`Duplicate ${label}`}
                  title="Duplicate this tab with all its inputs"
                  onClick={(e) => {
                    e.stopPropagation();
                    duplicateTab(i);
                  }}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "#94a3b8",
                    cursor: "pointer",
                    fontSize: 13,
                    lineHeight: 1,
                    padding: "0 2px",
                  }}
                >
                  ⧉
                </button>
              ) : null}
              {tabs.length > 1 ? (
                <button
                  type="button"
                  aria-label={`Close ${label}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (window.confirm(`Remove "${label}" tab?`)) {
                      removeTab(i);
                    }
                  }}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "#94a3b8",
                    cursor: "pointer",
                    fontSize: 16,
                    lineHeight: 1,
                    padding: "0 2px",
                  }}
                >
                  ×
                </button>
              ) : null}
            </div>
          );
        })}
        <button
          type="button"
          onClick={addTab}
          title="Add a new pricing tab"
          style={{
            background: "transparent",
            border: "1px dashed #cbd5e1",
            borderRadius: 8,
            padding: "6px 10px",
            color: "#475569",
            cursor: "pointer",
            fontSize: 13,
            marginLeft: 4,
            marginBottom: 0,
          }}
        >
          + Add tab
        </button>
      </div>
      ) : null}

      {workflowProducts.length > 0 ? (
        <section className="pricing__section">
          <h2 className="pricing__section-title">
            Workflow product
            {workflowLabel ? (
              <span className="pricing__section-tag">{workflowLabel}</span>
            ) : null}
          </h2>
          <label className="pricing__field">
            <span className="pricing__label">Pricing for</span>
            <div className="pricing__input-wrap">
              <select
                className="pricing__input pricing__input--select"
                value={workflowProductUid}
                onChange={(e) => onPickWorkflowProduct(e.target.value)}
              >
                <option value="">Choose a product…</option>
                {workflowProducts.map((p) => (
                  <option key={p.uid} value={p.uid}>
                    {p.label}
                    {p.sub ? ` — ${p.sub}` : ""}
                    {p.quantity ? ` (${p.quantity} units)` : ""}
                  </option>
                ))}
              </select>
            </div>
          </label>
          <label className="pricing__field" style={{ marginTop: 10 }}>
            <span className="pricing__label">Tab label (optional)</span>
            <div className="pricing__input-wrap">
              <input
                type="text"
                className="pricing__input"
                value={tabs[activeTabIndex]?.label ?? ""}
                onChange={(e) => setActiveTabLabel(e.target.value)}
                placeholder={tabDisplayLabels[activeTabIndex] ?? ""}
                maxLength={48}
              />
            </div>
          </label>
          {pickedProduct ? (
            <p className="pricing__hint">
              Pricing <strong>{pickedProduct.label}</strong>. Each tab carries
              its own product + costs, so use <em>+ Add tab</em> above to
              quote another product without losing this one.
            </p>
          ) : (
            <p className="pricing__hint">
              Pick the product on this workflow you&rsquo;re pricing for. The
              quantity from that product will pre-fill below.
            </p>
          )}
        </section>
      ) : null}

      {/* Vendor block is informational only — hide it for existing-stock
          products since the inventory has no vendor we need to record. */}
      {isStockProduct ? null : (
      <section className="pricing__section">
        <h2 className="pricing__section-title">Vendor</h2>
        <div className="pricing__vendor-toggle" role="radiogroup" aria-label="Vendor mode">
          <button
            type="button"
            role="radio"
            aria-checked={vendorMode === "existing"}
            className={`pricing__mode ${vendorMode === "existing" ? "pricing__mode--active" : ""}`}
            onClick={() => onVendorModeChange("existing")}
          >
            Existing vendor
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={vendorMode === "new"}
            className={`pricing__mode ${vendorMode === "new" ? "pricing__mode--active" : ""}`}
            onClick={() => onVendorModeChange("new")}
          >
            New vendor
          </button>
        </div>

        {vendorMode === "existing" ? (
          vendorName && !vendorEditing ? (
            <div className="pricing__vendor-picked">
              <div>
                <div className="pricing__vendor-picked-name">{vendorName}</div>
                <div className="pricing__vendor-picked-sub">
                  From Fishbowl vendor directory
                </div>
              </div>
              <button
                type="button"
                className="pricing__vendor-change"
                onClick={resetVendor}
              >
                Change
              </button>
            </div>
          ) : (
            <div className="pricing__vendor-search">
              <label className="pricing__field">
                <span className="pricing__label">Search vendors</span>
                <div className="pricing__input-wrap">
                  <input
                    type="text"
                    className="pricing__input"
                    placeholder="Start typing a vendor name…"
                    value={vendorSearch}
                    onChange={(e) => {
                      setVendorSearch(e.target.value);
                      setVendorEditing(true);
                      if (vendorId) {
                        setVendorId(null);
                        setVendorName(null);
                      }
                    }}
                    autoComplete="off"
                  />
                </div>
              </label>
              {vendorSearch.trim().length > 0 ? (
                vendorResults.length > 0 ? (
                  <ul className="pricing__vendor-list">
                    {vendorResults.map((v) => (
                      <li key={v.id}>
                        <button
                          type="button"
                          className="pricing__vendor-option"
                          onClick={() => pickVendor(v)}
                        >
                          {v.name}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : vendorSearching ? (
                  <p className="pricing__hint pricing__hint--inline">Searching…</p>
                ) : (
                  <p className="pricing__hint pricing__hint--inline">
                    No vendors matched &ldquo;{vendorSearch.trim()}&rdquo;. Try
                    switching to <strong>New vendor</strong> if this one
                    isn&rsquo;t in Fishbowl yet.
                  </p>
                )
              ) : null}
            </div>
          )
        ) : (
          <label className="pricing__field">
            <span className="pricing__label">Vendor name</span>
            <div className="pricing__input-wrap">
              <input
                type="text"
                className="pricing__input"
                placeholder="e.g. New Asia Pharma Co."
                value={newVendorName}
                onChange={(e) => setNewVendorName(e.target.value)}
                autoComplete="off"
              />
            </div>
          </label>
        )}

        <p className="pricing__hint">
          Vendor is informational — it doesn&rsquo;t change the math. Helpful
          when you&rsquo;re comparing quotes from different suppliers.
        </p>
      </section>
      )}

      <section className="pricing__section">
        <h2 className="pricing__section-title">Product cost</h2>
        {isFormulaProduct && pickedProduct?.pinnedFormula ? (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 6,
              marginBottom: 12,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <button
                type="button"
                onClick={importFormulaCost}
                disabled={formulaImport.status === "loading"}
                style={{
                  background: "#0f766e",
                  color: "#fff",
                  border: "none",
                  borderRadius: 8,
                  padding: "8px 14px",
                  fontSize: 13,
                  fontWeight: 600,
                  cursor:
                    formulaImport.status === "loading" ? "wait" : "pointer",
                  opacity: formulaImport.status === "loading" ? 0.7 : 1,
                }}
              >
                {formulaImport.status === "loading"
                  ? "Importing…"
                  : `${formulaImport.status === "done" ? "Re-import" : "Import cost"} from F${String(
                      pickedProduct.pinnedFormula.formulaNumber,
                    ).padStart(4, "0")} (v${pickedProduct.pinnedFormula.versionNum})`}
              </button>
              {formulaImport.status === "done" ? (
                <span style={{ fontSize: 13, color: "#0f766e", fontWeight: 600 }}>
                  Imported ${formulaImport.perUnit.toFixed(2)} / unit
                </span>
              ) : null}
            </div>
            {formulaImport.status === "done" ? (
              <>
                {/* Full COSTS card — mirrors the formula editor's Costing-tab
                    readout so the rep sees the same figures R&D sees, without
                    leaving the calculator. Row 1: per-gummy components with
                    their share of True Cost. Row 2: macro denominations. */}
                <div
                  style={{
                    border: "1px solid #d6e3e1",
                    borderRadius: 10,
                    background: "#fdfbf7",
                    padding: "12px 16px",
                    marginTop: 4,
                  }}
                >
                  <div
                    style={{
                      fontSize: 11,
                      fontWeight: 700,
                      letterSpacing: "0.08em",
                      color: "#0f766e",
                      textTransform: "uppercase",
                      marginBottom: 10,
                    }}
                  >
                    Formula costs (from Costing tab)
                  </div>
                  {/* v69 scenario pills — mirror the Costing tab's sub-tabs.
                      Clicking one stamps the Quantity field with the
                      scenario's run size (pieces ÷ 1,000 = units); the
                      debounced qty effect then re-imports at that yield, so
                      the card, Cost per unit, Results and print sheet all
                      re-derive. "Base" is the formula's saved Target Yield. */}
                  {formulaImport.baseYieldUnits > 0 ||
                  formulaImport.scenarios.length > 0 ? (
                    <div
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: 6,
                        marginBottom: 10,
                      }}
                    >
                      <span
                        style={{
                          fontSize: 10.5,
                          fontWeight: 700,
                          letterSpacing: "0.06em",
                          color: "#7a8a88",
                          textTransform: "uppercase",
                          marginRight: 2,
                        }}
                      >
                        Scenarios
                      </span>
                      {[
                        ...(formulaImport.baseYieldUnits > 0
                          ? [
                              {
                                id: "__base",
                                name: "Base",
                                qty: formulaImport.baseYieldUnits,
                              },
                            ]
                          : []),
                        ...formulaImport.scenarios,
                      ].map((sc) => {
                        const isActive =
                          Math.round(num(quantity) * 1000) === Math.round(sc.qty);
                        return (
                          <button
                            key={sc.id}
                            type="button"
                            onClick={() =>
                              setQuantity(
                                formatQtyInput(
                                  String(Math.max(1, Math.round(sc.qty / 1000))),
                                ),
                              )
                            }
                            style={{
                              border: isActive
                                ? "1px solid #0f766e"
                                : "1px solid #d6e3e1",
                              background: isActive ? "#0f766e" : "#fff",
                              color: isActive ? "#fff" : "#134e4a",
                              borderRadius: 999,
                              padding: "3px 10px",
                              fontSize: 12,
                              fontWeight: 600,
                              cursor: "pointer",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {sc.name} — {Math.round(sc.qty).toLocaleString("en-US")}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  {(() => {
                    const total = formulaImport.totalPerPiece;
                    const pct = (v: number | null) =>
                      v !== null && total !== null && total > 0
                        ? ` (${((v / total) * 100).toLocaleString("en-US", { maximumFractionDigits: 1 })}%)`
                        : "";
                    const gummy = (v: number | null) =>
                      v !== null ? `$${v.toFixed(4)}` : "—";
                    const money = (v: number | null) =>
                      v !== null
                        ? v.toLocaleString("en-US", {
                            style: "currency",
                            currency: "USD",
                          })
                        : "—";
                    const cell = (label: string, value: string, sub?: string) => (
                      <div key={label} style={{ minWidth: 150 }}>
                        <div
                          style={{
                            fontSize: 10.5,
                            fontWeight: 700,
                            letterSpacing: "0.06em",
                            color: "#7a8a88",
                            textTransform: "uppercase",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {label}
                        </div>
                        <div
                          style={{
                            fontSize: 15,
                            fontWeight: 700,
                            color: "#134e4a",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {value}
                          {sub ? (
                            <span
                              style={{
                                fontSize: 11,
                                fontWeight: 600,
                                color: "#8a9498",
                                marginLeft: 3,
                              }}
                            >
                              {sub}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    );
                    return (
                      <>
                        <div
                          style={{
                            display: "flex",
                            flexWrap: "wrap",
                            gap: "10px 22px",
                            marginBottom: 10,
                          }}
                        >
                          {cell(
                            "Material cost / gummy",
                            gummy(formulaImport.breakdown.material),
                            pct(formulaImport.breakdown.material).trim(),
                          )}
                          {cell(
                            "Direct labor cost / gummy",
                            gummy(formulaImport.breakdown.labor),
                            pct(formulaImport.breakdown.labor).trim(),
                          )}
                          {cell(
                            "Overhead cost / gummy",
                            gummy(formulaImport.breakdown.overhead),
                            pct(formulaImport.breakdown.overhead).trim(),
                          )}
                          {cell(
                            "Lab testing cost / gummy",
                            gummy(formulaImport.breakdown.testing),
                            pct(formulaImport.breakdown.testing).trim(),
                          )}
                          {cell("True cost / gummy", gummy(total))}
                        </div>
                        <div
                          style={{
                            display: "flex",
                            flexWrap: "wrap",
                            gap: "10px 22px",
                          }}
                        >
                          {cell("Cost per thousand", money(formulaImport.perUnit))}
                          {cell("Cost per kg", money(formulaImport.costPerKg))}
                          {cell(
                            "Total batch cost",
                            money(formulaImport.totalBatchCost),
                          )}
                        </div>
                      </>
                    );
                  })()}
                </div>
                <p className="pricing__hint pricing__hint--inline">
                  {formulaImport.savedAt
                    ? `Costing saved ${new Date(
                        formulaImport.savedAt,
                      ).toLocaleDateString("en-US", {
                        month: "short",
                        day: "numeric",
                        year: "numeric",
                      })}. `
                    : ""}
                  Re-import after R&amp;D re-saves the formula to pick up new
                  material prices.
                </p>
              </>
            ) : null}
            {formulaImport.status === "error" ? (
              <p
                className="pricing__hint pricing__hint--inline"
                style={{ color: "#b91c1c" }}
              >
                {formulaImport.message}
              </p>
            ) : null}
          </div>
        ) : null}
        <div className="pricing__row">
          <label className="pricing__field">
            <span className="pricing__label">Cost per unit</span>
            <div className="pricing__input-wrap">
              <span className="pricing__input-prefix">$</span>
              <input
                type="text"
                inputMode="decimal"
                className="pricing__input pricing__input--money"
                value={unitCost}
                onChange={(e) => setUnitCost(formatValueInput(e.target.value))}
                placeholder="0.00"
                autoComplete="off"
              />
            </div>
          </label>
          <label className="pricing__field">
            <span className="pricing__label">Quantity (units)</span>
            <div className="pricing__input-wrap">
              <input
                type="text"
                inputMode="numeric"
                className="pricing__input"
                value={quantity}
                onChange={(e) => setQuantity(formatQtyInput(e.target.value))}
                placeholder="0"
                autoComplete="off"
              />
            </div>
          </label>
        </div>
      </section>

      {isStockProduct ? (
        <section
          className="pricing__section"
          style={{ background: "#f0fdfa", borderColor: "#99f6e4" }}
        >
          <h2 className="pricing__section-title">Inbound costs</h2>
          <p
            className="pricing__hint"
            style={{ color: "#0f766e", fontWeight: 500 }}
          >
            {isFormulaProduct ? (
              <>
                This product is <strong>manufactured in-house</strong> from a
                formula. The imported cost per unit is the formula&rsquo;s True
                Cost — materials, direct labor, overhead, and lab testing —
                so freight, duties, insurance, and customs broker fees
                don&rsquo;t apply. The calculator goes straight to the sale
                price using just your margin.
              </>
            ) : isPcManufactured ? (
              /* Made here, but no formula pinned yet. Says so rather than
                 borrowing the "existing stock" copy below, which would
                 claim a landed cost sits in Fishbowl for something nobody
                 has bought. */
              <>
                This bulk is <strong>manufactured at PharmaCenter</strong>, so
                it never ships inbound: freight, duties, insurance, customs
                broker and inbound lab testing don&rsquo;t apply.{" "}
                <strong>No formula is pinned</strong>, so nothing can be
                imported — enter the bulk cost per unit above, or pin a Bulk
                formula on the workflow to import its True Cost.
              </>
            ) : (
              <>
                This product is <strong>existing stock</strong>. The landed
                cost is already in Fishbowl, so freight, duties, insurance,
                customs broker, lab testing, and other fees don&rsquo;t apply
                here.{" "}
                {typeof pickedProduct?.stockAvgCost === "number" &&
                pickedProduct.stockAvgCost > 0 ? (
                  <>
                    Cost per unit was pre-filled with Fishbowl&rsquo;s average
                    cost (${pickedProduct.stockAvgCost.toFixed(2)}) — adjust
                    it if needed and
                  </>
                ) : (
                  <>Enter the known landed unit cost above and</>
                )}{" "}
                the calculator will go straight to the sale price using just
                your margin.
              </>
            )}
          </p>
          {stockCheck?.level === "short" ? (
            <p
              className="pricing__hint"
              style={{ color: "#a3281f", fontWeight: 600 }}
            >
              Not enough stock: Fishbowl shows{" "}
              {stockCheck.onHand.toLocaleString("en-US")} on hand
              {stockAsOf ? ` as of ${stockAsOf}` : ""}, this tab quotes{" "}
              {stockCheck.needed?.toLocaleString("en-US")}. The price below
              assumes the rest gets made or bought.
            </p>
          ) : null}
          {stockCheck?.level === "unknown" ? (
            <p className="pricing__hint" style={{ color: "#8a6d1f" }}>
              Stock not verified — Fishbowl has not sent an on-hand quantity
              for this product yet, so the calculator cannot tell whether it
              is in the building.
            </p>
          ) : null}
          {stockCheck?.level === "ok" ? (
            <p className="pricing__hint" style={{ color: "#0f766e" }}>
              Fishbowl shows {stockCheck.onHand.toLocaleString("en-US")} on
              hand{stockAsOf ? ` as of ${stockAsOf}` : ""}.
            </p>
          ) : null}
        </section>
      ) : (
      <section className="pricing__section">
        <h2 className="pricing__section-title">Inbound costs</h2>
        {/* The tab said "existing stock" and Fishbowl says the shelf is
            empty, so it is being quoted as a purchase instead. Say so where
            the rep is about to start typing, and say why the old average
            cost is not the answer. */}
        {stockExhausted ? (
          <p
            className="pricing__hint"
            style={{
              color: "#8a5a1f",
              fontWeight: 500,
              background: "#fffbeb",
              border: "1px solid #fcd34d",
              borderRadius: 8,
              padding: "10px 12px",
            }}
          >
            <strong>No stock on hand — quoting this as a purchase.</strong>{" "}
            Fishbowl shows <strong>0 on hand</strong>
            {stockAsOf ? ` as of ${stockAsOf}` : ""}, so this product was
            switched off <em>Existing stock</em> and onto{" "}
            <em>Purchase needed</em>. Enter the vendor&rsquo;s price and the
            inbound costs below; nothing is priced until you do.
            {typeof pickedProduct?.stockAvgCost === "number" &&
            pickedProduct.stockAvgCost > 0 ? (
              <>
                {" "}
                Fishbowl&rsquo;s ${pickedProduct.stockAvgCost.toFixed(2)}{" "}
                average is what the last units cost us, not what new ones
                will.
              </>
            ) : null}
          </p>
        ) : null}
        <div className="pricing__row">
          <div className="pricing__field">
            <span className="pricing__label">Shipping origin</span>
            <div
              className="pricing__mode-toggle"
              role="radiogroup"
              aria-label="Shipping origin"
            >
              <button
                type="button"
                role="radio"
                aria-checked={shippingOrigin === "usa"}
                className={`pricing__mode ${shippingOrigin === "usa" ? "pricing__mode--active" : ""}`}
                onClick={() => setShippingOrigin("usa")}
              >
                USA (domestic)
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={shippingOrigin === "international"}
                className={`pricing__mode ${shippingOrigin === "international" ? "pricing__mode--active" : ""}`}
                onClick={() => setShippingOrigin("international")}
              >
                International
              </button>
            </div>
          </div>
          {shippingOrigin === "international" ? (
            <>
              <div className="pricing__field">
                <span className="pricing__label">Shipping terms (Incoterm)</span>
                <IncotermSelect value={incoterm} onChange={setIncoterm} />
              </div>
              {/* Ocean vs Air — Ocean is default. Air adds a ~$200 airline
                  terminal handling fee to the broker baseline and skips HMF
                  (Harbor Maintenance Fee is ocean-only per CBP). */}
              <div className="pricing__field">
                <span className="pricing__label">Shipping mode</span>
                <div
                  role="radiogroup"
                  aria-label="Shipping mode"
                  className="pricing__mode-group"
                  style={{ display: "flex", gap: 6 }}
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={shippingMode === "ocean"}
                    className={`pricing__mode ${shippingMode === "ocean" ? "pricing__mode--active" : ""}`}
                    onClick={() => setShippingMode("ocean")}
                  >
                    Ocean
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={shippingMode === "air"}
                    className={`pricing__mode ${shippingMode === "air" ? "pricing__mode--active" : ""}`}
                    onClick={() => setShippingMode("air")}
                  >
                    Air
                  </button>
                </div>
              </div>
            </>
          ) : null}
          {/* Domestic v1 (task #157). Mirrors the international Ocean/Air
              toggle: FTL vs LTL is informational for now (rate-history
              lane keying), no math change. Origin state, weight, pallets,
              and freight class are metadata captured for the same
              rate-history table. */}
          {shippingOrigin === "usa" && !isStockProduct ? (
            <>
              <div className="pricing__field">
                <span className="pricing__label">Freight mode</span>
                <div
                  role="radiogroup"
                  aria-label="Freight mode"
                  className="pricing__mode-group"
                  style={{ display: "flex", gap: 6 }}
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={domesticMode === "ftl"}
                    className={`pricing__mode ${domesticMode === "ftl" ? "pricing__mode--active" : ""}`}
                    onClick={() => setDomesticMode("ftl")}
                    title="Full truckload — typical for 5,000+ lb loads"
                  >
                    FTL
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={domesticMode === "ltl"}
                    className={`pricing__mode ${domesticMode === "ltl" ? "pricing__mode--active" : ""}`}
                    onClick={() => setDomesticMode("ltl")}
                    title="Less-than-truckload — priced by NMFC class + density"
                  >
                    LTL
                  </button>
                </div>
              </div>
              <label className="pricing__field">
                <span className="pricing__label">Origin state</span>
                {/* A picker, not a text box. The rate keys off the state's
                    zone, and a typo or a state missing from the table
                    silently fell through to the "default" rate -- which is
                    the most expensive one in the LTL row. Grouped by zone
                    so the lane is visible at the moment of choosing. */}
                <select
                  className="pricing__input"
                  value={originState}
                  onChange={(e) => setOriginState(e.target.value)}
                  style={{ maxWidth: 160 }}
                >
                  <option value="">Select…</option>
                  {STATES_BY_ZONE.map((g) => (
                    <optgroup key={g.zone} label={g.label}>
                      {g.states.map((st) => (
                        <option key={st} value={st}>
                          {st}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </label>
              {/* Piece weight sits immediately before the weight it
                  feeds, because the derived pounds are only as good as
                  this number. NEITHER field carries a caption of its own:
                  .pricing__row is a 180px auto-fit grid with
                  align-items:end, so an in-flow note bottom-aligns every
                  other cell in the row against it, and an absolute one
                  either overflows its 110px column or lands on the Pallets
                  row 14px below. The derivation goes under the card. */}
              <label className="pricing__field">
                <span className="pricing__label">Piece weight (g)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  className="pricing__input"
                  value={pieceWeightG}
                  // formatPercentInput despite the name: it keeps four
                  // decimals where formatValueInput caps at two, and a
                  // small tablet at 0.125 g would be truncated to 0.12 --
                  // a 4% error on every pound of a shipment.
                  onChange={(e) => setPieceWeightG(formatPercentInput(e.target.value))}
                  placeholder={String(formUnitWeightG)}
                  autoComplete="off"
                  style={{ maxWidth: 110 }}
                />
              </label>
              <label className="pricing__field">
                <span className="pricing__label">Weight (lb)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  className="pricing__input"
                  value={shipmentWeightLb}
                  onChange={(e) => setShipmentWeightLb(formatValueInput(e.target.value))}
                  placeholder="0"
                  autoComplete="off"
                  style={{ maxWidth: 120 }}
                />
              </label>
              <label className="pricing__field">
                <span className="pricing__label">Pallets</span>
                <input
                  type="text"
                  inputMode="numeric"
                  className="pricing__input"
                  value={palletCount}
                  onChange={(e) => setPalletCount(e.target.value.replace(/[^0-9]/g, "").slice(0, 3))}
                  placeholder="0"
                  autoComplete="off"
                  style={{ maxWidth: 80 }}
                />
              </label>
              {domesticMode === "ltl" ? (
                <label className="pricing__field">
                  <span className="pricing__label">NMFC class</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    className="pricing__input"
                    value={freightClass}
                    onChange={(e) => setFreightClass(e.target.value.replace(/[^0-9.]/g, "").slice(0, 6))}
                    placeholder="70"
                    autoComplete="off"
                    style={{ maxWidth: 90 }}
                  />
                </label>
              ) : null}
            </>
          ) : null}
        </div>

        <div className="pricing__row" style={{ marginTop: 4 }}>
          {visibility.freight ? (
            <label className="pricing__field">
              <span className="pricing__label">
                {shippingOrigin === "international" ? "Freight (international + inland)" : "Freight (total)"}
              </span>
              <div className="pricing__input-wrap">
                <span className="pricing__input-prefix">$</span>
                <input
                  type="text"
                  inputMode="decimal"
                  className="pricing__input pricing__input--money"
                  value={freight}
                  onChange={(e) => setFreight(formatValueInput(e.target.value))}
                  placeholder="0.00"
                  autoComplete="off"
                />
              </div>
              {/* The task #339 rate breakdown used to hang here, in flow
                  inside this cell. At two lines it made the Freight cell
                  the tallest in the row, and align-items:end then dropped
                  Lab testing, Other costs and Handling a line to meet its
                  bottom edge. It reads under the card now, with the weight
                  derivation it depends on. */}
            </label>
          ) : null}
          {visibility.insurance ? (
            <label className="pricing__field">
              <span className="pricing__label">Insurance</span>
              <div className="pricing__input-wrap">
                <span className="pricing__input-prefix">$</span>
                <input
                  type="text"
                  inputMode="decimal"
                  className="pricing__input pricing__input--money"
                  value={insurance}
                  onChange={(e) => setInsurance(formatValueInput(e.target.value))}
                  placeholder="0.00"
                  autoComplete="off"
                />
              </div>
            </label>
          ) : null}
          {visibility.duties ? (
            <label className="pricing__field">
              <span className="pricing__label">Duties</span>
              <div className="pricing__input-wrap">
                <input
                  type="text"
                  inputMode="decimal"
                  className="pricing__input pricing__input--pct"
                  value={dutiesPct}
                  onChange={(e) => setDutiesPct(formatPercentInput(e.target.value))}
                  placeholder="0"
                  autoComplete="off"
                />
                <span className="pricing__input-suffix">%</span>
              </div>
            </label>
          ) : null}
          {/* v2 landed-cost model — the manual "Customs broker" input is
              fully retired. For international shipments the broker cost is
              auto-computed from the fixed baseline ($450 + $200 air terminal)
              and shown in the audit breakdown below. USA/domestic doesn't
              have a customs broker at all (no border to clear), so we don't
              expose the input in either mode. The `customsBroker` state
              string still exists for backward-compat with saved snapshots
              from the pre-v2 calculator. */}
          <label className="pricing__field">
            <span className="pricing__label">Lab testing</span>
            <div className="pricing__input-wrap">
              <span className="pricing__input-prefix">$</span>
              <input
                type="text"
                inputMode="decimal"
                className="pricing__input pricing__input--money"
                value={testing}
                onChange={(e) => setTesting(formatValueInput(e.target.value))}
                placeholder="0.00"
                autoComplete="off"
              />
            </div>
          </label>
          {/* Other costs — the v2 catch-all buffer for CBP hold/exam fees,
              airline CBP exam surcharges, and misc line items we haven't
              itemised. Under international, replaces the old "Other fees"
              input (which was bound to `handling`). Under USA we keep both
              handling and otherCosts separate for now. */}
          <label className="pricing__field">
            <span className="pricing__label">Other costs</span>
            <div className="pricing__input-wrap">
              <span className="pricing__input-prefix">$</span>
              <input
                type="text"
                inputMode="decimal"
                className="pricing__input pricing__input--money"
                value={otherCosts}
                onChange={(e) => setOtherCosts(formatValueInput(e.target.value))}
                placeholder="0.00"
                autoComplete="off"
              />
            </div>
          </label>
          {shippingOrigin === "usa" ? (
            <label className="pricing__field">
              <span className="pricing__label">Handling (domestic)</span>
              <div className="pricing__input-wrap">
                <span className="pricing__input-prefix">$</span>
                <input
                  type="text"
                  inputMode="decimal"
                  className="pricing__input pricing__input--money"
                  value={handling}
                  onChange={(e) => setHandling(formatValueInput(e.target.value))}
                  placeholder="0.00"
                  autoComplete="off"
                />
              </div>
            </label>
          ) : null}
          {/* Domestic v1 (task #157): accessorials line captures the
              detention / liftgate / late-delivery-credit adjustments
              broker invoices show separately from the base freight.
              Feeds landed cost like the freight input does. */}
          {shippingOrigin === "usa" && !isStockProduct ? (
            <label className="pricing__field">
              <span className="pricing__label">
                Accessorials{" "}
                <span style={{ color: "var(--ink-3)", fontWeight: 400 }}>
                  (detention, liftgate, credits)
                </span>
              </span>
              <div className="pricing__input-wrap">
                <span className="pricing__input-prefix">$</span>
                <input
                  type="text"
                  inputMode="decimal"
                  className="pricing__input pricing__input--money"
                  value={accessorials}
                  onChange={(e) => setAccessorials(formatValueInput(e.target.value))}
                  placeholder="0.00"
                  autoComplete="off"
                />
              </div>
            </label>
          ) : null}
          {/* Delivery override — only useful when the auto-calibrated $230
              LCL flat rate no longer applies (shipment kg > 500). We show
              the field always so a rep can nudge for rush surcharges too,
              but the label reminds them it's optional. */}
          {shippingOrigin === "international" && !isStockProduct ? (
            <label className="pricing__field">
              <span className="pricing__label">
                Delivery override{" "}
                <span style={{ color: "var(--ink-3)", fontWeight: 400 }}>
                  (auto ${DELIVERY_FLAT_AMOUNT.toFixed(0)} under {DELIVERY_FLAT_KG_THRESHOLD} kg)
                </span>
              </span>
              <div className="pricing__input-wrap">
                <span className="pricing__input-prefix">$</span>
                <input
                  type="text"
                  inputMode="decimal"
                  className="pricing__input pricing__input--money"
                  value={deliveryOverride}
                  onChange={(e) => setDeliveryOverride(formatValueInput(e.target.value))}
                  placeholder="0.00"
                  autoComplete="off"
                />
              </div>
            </label>
          ) : null}
        </div>
        {/* How the weight was arrived at, in flow at the bottom of the
            card where a long line is harmless -- unlike inside the grid
            above. Every assumption it leans on is named, because the
            dosage-form median and the pallet tare are both averages and
            the rep is the one who knows better. */}
        {suggestedWeight ? (
          <p
            className="pricing__hint"
            style={{ color: pieceWeightIsTyped ? undefined : "#8a5a00" }}
          >
            {weightIsAuto ? "Weight: " : "Derived weight would be "}
            {num(quantity).toLocaleString()} × 1,000 × {unitWeightG} g
            {pieceWeightIsTyped
              ? " (as weighed)"
              : " (assumed — set the piece weight)"}
            {suggestedWeight.pallets > 0
              ? ` + ${suggestedWeight.pallets} pallet${suggestedWeight.pallets === 1 ? "" : "s"} × ${PALLET_TARE_LB} lb`
              : ""}
            {" = "}
            {suggestedWeight.totalLb.toLocaleString()} lb
            {weightIsAuto ? " — type a weight to override." : "."}
          </p>
        ) : null}
        {shippingOrigin === "usa" && domesticSuggestion ? (
          <p className="pricing__hint">
            Freight: {num(shipmentWeightLb).toLocaleString()} lb × $
            {domesticSuggestion.ratePerLb.toFixed(2)}/lb ({domesticMode.toUpperCase()}{" "}
            {domesticSuggestion.zone}) = $
            {domesticSuggestion.total.toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
            {freight === lastAutoFilledFreightRef.current
              ? " — type a freight total to override."
              : " (overridden above)."}
          </p>
        ) : null}
        <p className="pricing__hint">
          {visibility.duties
            ? "Duties are applied as a percent of the product cost. All other inbound costs are total dollar amounts distributed across the full quantity."
            : "All inbound costs shown are total dollar amounts distributed across the full quantity."}
        </p>
      </section>
      )}

      {/* Finished Product: this tab only COSTS the bulk. Margin and
          commissions are applied once, to the finished unit, on the
          Packaging tab — so neither card appears here. */}
      {!isFinishedProduct && (
      <>
      <section className="pricing__section">
        <h2 className="pricing__section-title">Pricing</h2>
        <div className="pricing__row">
          <label className="pricing__field pricing__field--margin">
            <span className="pricing__label">Margin</span>
            <div className="pricing__input-wrap">
              <input
                type="text"
                inputMode="decimal"
                className="pricing__input pricing__input--pct"
                value={margin}
                onChange={(e) => setMargin(formatPercentInput(e.target.value))}
                placeholder="30"
                autoComplete="off"
              />
              <span className="pricing__input-suffix">%</span>
            </div>
          </label>
          <div className="pricing__field pricing__field--mode">
            <span className="pricing__label">Margin type</span>
            <div className="pricing__mode-toggle" role="radiogroup" aria-label="Margin type">
              <button
                type="button"
                role="radio"
                aria-checked={marginMode === "gross-margin"}
                className={`pricing__mode ${marginMode === "gross-margin" ? "pricing__mode--active" : ""}`}
                onClick={() => setMarginMode("gross-margin")}
              >
                Gross margin
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={marginMode === "markup"}
                className={`pricing__mode ${marginMode === "markup" ? "pricing__mode--active" : ""}`}
                onClick={() => setMarginMode("markup")}
              >
                Markup
              </button>
            </div>
          </div>
        </div>
        <p className="pricing__hint">
          {marginMode === "gross-margin"
            ? "Gross margin: the % of the sale price that's profit. Sale = cost ÷ (1 − margin)."
            : "Markup: the % added on top of cost. Sale = cost × (1 + markup)."}
        </p>
      </section>

      {/* Commissions (task #352) — % of the sale price, deducted from gross
          profit on the Results card. Bulk quotes default HoS 0.50% + Rep 3%;
          everything else starts blank (0%). Always rendered so any quote
          type can add commissions. */}
      <section className="pricing__section">
        <h2 className="pricing__section-title">Commissions</h2>
        <div className="pricing__row">
          <label className="pricing__field pricing__field--margin">
            <span className="pricing__label">Head of Sales commission</span>
            <div className="pricing__input-wrap">
              <input
                type="text"
                inputMode="decimal"
                className="pricing__input pricing__input--pct"
                value={hosCommissionPct}
                onChange={(e) =>
                  setHosCommissionPct(formatPercentInput(e.target.value))
                }
                placeholder="0.50"
                autoComplete="off"
              />
              <span className="pricing__input-suffix">%</span>
            </div>
          </label>
          <label className="pricing__field pricing__field--margin">
            <span className="pricing__label">Sales Rep commission</span>
            <div className="pricing__input-wrap">
              <input
                type="text"
                inputMode="decimal"
                className="pricing__input pricing__input--pct"
                value={repCommissionPct}
                onChange={(e) =>
                  setRepCommissionPct(formatPercentInput(e.target.value))
                }
                placeholder="3"
                autoComplete="off"
              />
              <span className="pricing__input-suffix">%</span>
            </div>
          </label>
        </div>
        <p className="pricing__hint">
          Commissions are part of the landed cost — they&apos;re computed as a
          percent of the sale price, and the sale price is solved so it covers
          them on top of your margin.
        </p>
      </section>
      </>
      )}

      <section className="pricing__results">
        <div className="pricing__results-header">
          <h2 className="pricing__section-title pricing__section-title--results">
            Results
          </h2>
          <button type="button" className="pricing__reset" onClick={reset}>
            Reset
          </button>
        </div>

        {pickedProduct || selectedVendorDisplay ? (
          <div className="pricing__context">
            {pickedProduct ? (
              <div className="pricing__context-pair">
                <span className="pricing__context-label">Product</span>
                <span className="pricing__context-value">{pickedProduct.label}</span>
              </div>
            ) : null}
            {selectedVendorDisplay ? (
              <div className="pricing__context-pair">
                <span className="pricing__context-label">Vendor</span>
                <span className="pricing__context-value">
                  {selectedVendorDisplay}
                  {vendorMode === "new" ? " · New" : ""}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}

        {!results.hasInputs ? (
          <p className="pricing__empty">
            Enter a unit cost and quantity to see the math.
          </p>
        ) : (
          <>
            <div className="pricing__breakdown">
              <Row label="Product cost subtotal" value={usd.format(results.productCost)} />
              {visibility.freight ? (
                <Row label="Freight" value={usd.format(num(freight))} muted />
              ) : null}
              {visibility.insurance ? (
                <Row label="Insurance" value={usd.format(num(insurance))} muted />
              ) : null}
              {/* v2 international breakdown — everything the broker + CBP
                  charges, itemised so the rep can see where the friction is. */}
              {shippingOrigin === "international" && !isStockProduct ? (
                <>
                  <Row
                    label={`CIF value${shippingMode === "air" ? " (air)" : " (ocean)"}`}
                    value={usd.format(results.cifValue)}
                    muted
                  />
                  {visibility.duties ? (
                    <Row
                      label={`Duties (${dutiesPct || "0"}%)`}
                      value={usd.format(results.dutiesAmount)}
                      muted
                    />
                  ) : null}
                  <Row
                    label={`Broker baseline${shippingMode === "air" ? " + air terminal handling" : ""}`}
                    value={usd.format(results.brokerBaseline + results.airTerminalFee)}
                    muted
                  />
                  <Row
                    label={
                      results.shipmentKg > 0
                        ? `Delivery (est. ${results.shipmentKg.toFixed(0)} kg)`
                        : "Delivery"
                    }
                    value={usd.format(results.delivery)}
                    muted
                  />
                  <Row label="MPF" value={usd.format(results.mpf)} muted />
                  {shippingMode === "ocean" ? (
                    <Row label="HMF" value={usd.format(results.hmf)} muted />
                  ) : null}
                </>
              ) : null}
              {/* USA / stock — keep the older single-line duties + broker
                  display. Those cases don't have the v2 auto-cost stack. */}
              {(shippingOrigin === "usa" || isStockProduct) && visibility.duties ? (
                <Row label="Duties" value={usd.format(results.dutiesAmount)} muted />
              ) : null}
              {/* Customs broker retired — USA/domestic has no broker fees
                  (no border to clear), international auto-computes from the
                  baseline. */}
              {/* Inbound-cost rows are meaningless for stock / PC-manufactured
                  products — the math zeroes them (computeResults blanks the
                  inputs), but the DISPLAY was reading the raw input state so
                  the $500/$200 defaults still showed on the Results card.
                  Hide them entirely when the quote type doesn't include them. */}
              {!isStockProduct ? (
                <>
                  <Row label="Lab testing" value={usd.format(num(testing))} muted />
                  <Row label="Other costs" value={usd.format(num(otherCosts))} muted />
                  {shippingOrigin === "usa" ? (
                    <Row label="Handling (domestic)" value={usd.format(num(handling))} muted />
                  ) : null}
                </>
              ) : null}
              {/* Commissions (task #352 rev 2) — cost lines inside the
                  landed total, computed as % of the solved sale price. */}
              {num(hosCommissionPct) > 0 ? (
                <Row
                  label={`Head of Sales commission (${hosCommissionPct}%)`}
                  value={usd.format(results.hosCommission)}
                  muted
                />
              ) : null}
              {num(repCommissionPct) > 0 ? (
                <Row
                  label={`Sales Rep commission (${repCommissionPct}%)`}
                  value={usd.format(results.repCommission)}
                  muted
                />
              ) : null}
              <Row
                label="Landed cost (in warehouse)"
                value={usd.format(results.landedTotal)}
                emphasis
              />
              <Row
                label="Landed cost per unit"
                value={usdFine.format(results.landedPerUnit)}
                muted
              />
              {/* CIF → landed uplift %: sanity gauge for international. Typical
                  China softgel imports land around +30–40%. Anything wildly
                  outside that range is worth a second look. */}
              {shippingOrigin === "international" && !isStockProduct && results.cifValue > 0 ? (
                <Row
                  label="CIF → landed uplift"
                  value={pct.format(results.cifLandedUpliftPct)}
                  muted
                />
              ) : null}
            </div>

            {isFinishedProduct ? (
              <div className="pricing__highlight">
                <div className="pricing__highlight-label">
                  Bulk cost per 1,000 doses
                </div>
                <div className="pricing__highlight-value">
                  {usdFine.format(results.landedPerUnit)}
                </div>
                <div className="pricing__highlight-sub">
                  {(results.landedPerUnit / 1000).toLocaleString("en-US", {
                    style: "currency",
                    currency: "USD",
                    minimumFractionDigits: 4,
                    maximumFractionDigits: 4,
                  })}{" "}
                  per dose ·
                  goes to the Packaging tab&apos;s Bulk row when you Save
                </div>
              </div>
            ) : (
            <>
            <div className="pricing__highlight">
              <div className="pricing__highlight-label">Sale price per unit</div>
              <div className="pricing__highlight-value">
                {usdFine.format(results.salePerUnit)}
              </div>
              <div className="pricing__highlight-sub">
                {pct.format(results.effectiveMargin)} gross margin ·{" "}
                {pct.format(results.effectiveMarkup)} markup
              </div>
            </div>

            <div className="pricing__breakdown">
              <Row
                label="Total revenue at this price"
                value={usd.format(results.totalRevenue)}
              />
              <Row
                label="Gross profit"
                value={usd.format(results.grossProfit)}
                emphasis
              />
            </div>
            </>
            )}
          </>
        )}
      </section>

      {/* ------------------------------------------------------------------
          Print-only summary, rendered through a portal at document.body.
          The portal lets the @media print stylesheet hide every other body
          child cleanly with `display: none` — no blank pages from leftover
          form layout. We keep the markup the same as before but the wrapper
          class is now controlled by the portal target element class.
          ------------------------------------------------------------------ */}
      {printRoot ? createPortal(
      <div className="pricing-print" aria-hidden>
        <div className="pricing-print__header">
          <div>
            <div className="pricing-print__eyebrow">PharmaCenter · Pricing Summary</div>
            <div className="pricing-print__title">
              {tabDisplayLabels[activeTabIndex] || "Untitled"}
            </div>
            {customerName ? (
              <div className="pricing-print__sub">Customer: {customerName}</div>
            ) : null}
            {workflowLabel ? (
              <div className="pricing-print__sub">Workflow {workflowLabel}</div>
            ) : null}
          </div>
          <div className="pricing-print__date">
            {new Date().toLocaleDateString("en-US", {
              year: "numeric",
              month: "short",
              day: "numeric",
            })}
          </div>
        </div>

        <h3 className="pricing-print__section-title">Context</h3>
        <table className="pricing-print__table">
          <tbody>
            {customerName ? (
              <tr>
                <td>Customer</td>
                <td>{customerName}</td>
              </tr>
            ) : null}
            {pickedProduct ? (
              <tr>
                <td>Product</td>
                <td>
                  {pickedProduct.label}
                  {pickedProduct.sub ? ` — ${pickedProduct.sub}` : ""}
                </td>
              </tr>
            ) : null}
            {pickedProduct ? (
              <tr>
                <td>Source</td>
                <td>
                  {isFormulaProduct
                    ? "PC-manufactured (True Cost from Formula app)"
                    : isPcManufactured
                      ? "PC-manufactured (cost entered by hand — no formula pinned)"
                      : isStockProduct
                        ? "Existing stock (landed cost from Fishbowl)"
                        : stockExhausted
                          ? "Purchase needed (no stock on hand)"
                          : "Purchase needed"}
                </td>
              </tr>
            ) : null}
            {isStockProduct ? null : (
              <tr>
                <td>Vendor</td>
                <td>{selectedVendorDisplay || "—"}</td>
              </tr>
            )}
            {isStockProduct ? null : (
              <tr>
                <td>Shipping origin</td>
                <td>{shippingOrigin === "usa" ? "USA (domestic)" : "International"}</td>
              </tr>
            )}
            {!isStockProduct && shippingOrigin === "international" ? (
              <>
                <tr>
                  <td>Shipping terms</td>
                  <td>{INCOTERM_LABELS[incoterm]}</td>
                </tr>
                <tr>
                  <td>Shipping mode</td>
                  <td>{shippingMode === "ocean" ? "Ocean (LCL)" : "Air"}</td>
                </tr>
              </>
            ) : null}
          </tbody>
        </table>

        <h3 className="pricing-print__section-title">Inputs</h3>
        <table className="pricing-print__table">
          <tbody>
            <tr>
              <td>Unit cost</td>
              <td>{usd.format(num(unitCost))}</td>
            </tr>
            <tr>
              <td>Quantity</td>
              <td>{quantity ? Number(quantity.replace(/,/g, "")).toLocaleString("en-US") : "—"}</td>
            </tr>
            {visibility.freight ? (
              <tr>
                <td>Freight</td>
                <td>{usd.format(num(freight))}</td>
              </tr>
            ) : null}
            {visibility.insurance ? (
              <tr>
                <td>Insurance</td>
                <td>{usd.format(num(insurance))}</td>
              </tr>
            ) : null}
            {visibility.duties ? (
              <tr>
                <td>Duties</td>
                <td>{dutiesPct || "0"}%</td>
              </tr>
            ) : null}
            {/* v2 landed-cost model mirrors the on-screen input list:
                the manual "Customs broker" input is fully retired (USA has
                no customs broker, and international auto-computes it from
                the baseline expanded in the Results section below), and
                "Other fees" was replaced by "Other costs" (bound to the
                new `otherCosts` field). Handling stays as a USA-only input
                until we build out the domestic model (task #157). */}
            {/* Hidden for stock / PC-manufactured — these inputs aren't part
                of the landed cost for those quote types (same gate as the
                on-screen Results card). */}
            {!isStockProduct ? (
              <>
                <tr>
                  <td>Lab testing</td>
                  <td>{usd.format(num(testing))}</td>
                </tr>
                <tr>
                  <td>Other costs</td>
                  <td>{usd.format(num(otherCosts))}</td>
                </tr>
                {shippingOrigin === "usa" ? (
                  <tr>
                    <td>Handling</td>
                    <td>{usd.format(num(handling))}</td>
                  </tr>
                ) : null}
              </>
            ) : null}
            {shippingOrigin === "international" && !isStockProduct && num(deliveryOverride) > 0 ? (
              <tr>
                <td>Delivery override</td>
                <td>{usd.format(num(deliveryOverride))}</td>
              </tr>
            ) : null}
            <tr>
              <td>{marginMode === "markup" ? "Markup" : "Gross margin"}</td>
              <td>{margin || "0"}%</td>
            </tr>
            {/* Commissions (task #352) — mirror the on-screen inputs. */}
            {num(hosCommissionPct) > 0 ? (
              <tr>
                <td>Head of Sales commission</td>
                <td>{hosCommissionPct}%</td>
              </tr>
            ) : null}
            {num(repCommissionPct) > 0 ? (
              <tr>
                <td>Sales Rep commission</td>
                <td>{repCommissionPct}%</td>
              </tr>
            ) : null}
          </tbody>
        </table>

        {/* PC-manufactured gummies: mirror the on-screen Formula costs card
            so the printed summary carries the same Costing-tab breakdown. */}
        {isFormulaProduct && formulaImport.status === "done" ? (
          <>
            <h3 className="pricing-print__section-title">
              Formula costs (from Costing tab)
            </h3>
            <table className="pricing-print__table">
              <tbody>
                {(() => {
                  const total = formulaImport.totalPerPiece;
                  const pctTxt = (v: number | null) =>
                    v !== null && total !== null && total > 0
                      ? ` (${((v / total) * 100).toLocaleString("en-US", { maximumFractionDigits: 1 })}%)`
                      : "";
                  const gummyTxt = (v: number | null) =>
                    v !== null ? `$${v.toFixed(4)}` : "—";
                  const moneyTxt = (v: number | null) =>
                    v !== null
                      ? v.toLocaleString("en-US", {
                          style: "currency",
                          currency: "USD",
                        })
                      : "—";
                  return (
                    <>
                      <tr>
                        <td>Material cost / gummy</td>
                        <td>
                          {gummyTxt(formulaImport.breakdown.material)}
                          {pctTxt(formulaImport.breakdown.material)}
                        </td>
                      </tr>
                      <tr>
                        <td>Direct labor cost / gummy</td>
                        <td>
                          {gummyTxt(formulaImport.breakdown.labor)}
                          {pctTxt(formulaImport.breakdown.labor)}
                        </td>
                      </tr>
                      <tr>
                        <td>Overhead cost / gummy</td>
                        <td>
                          {gummyTxt(formulaImport.breakdown.overhead)}
                          {pctTxt(formulaImport.breakdown.overhead)}
                        </td>
                      </tr>
                      <tr>
                        <td>Lab testing cost / gummy</td>
                        <td>
                          {gummyTxt(formulaImport.breakdown.testing)}
                          {pctTxt(formulaImport.breakdown.testing)}
                        </td>
                      </tr>
                      <tr className="pricing-print__row--emphasis">
                        <td>True cost / gummy</td>
                        <td>{gummyTxt(total)}</td>
                      </tr>
                      <tr>
                        <td>Cost per thousand</td>
                        <td>{moneyTxt(formulaImport.perUnit)}</td>
                      </tr>
                      <tr>
                        <td>Cost per kg</td>
                        <td>{moneyTxt(formulaImport.costPerKg)}</td>
                      </tr>
                      <tr>
                        <td>Total batch cost</td>
                        <td>{moneyTxt(formulaImport.totalBatchCost)}</td>
                      </tr>
                    </>
                  );
                })()}
              </tbody>
            </table>
          </>
        ) : null}

        <h3 className="pricing-print__section-title">Results</h3>
        <table className="pricing-print__table">
          <tbody>
            <tr>
              <td>Product cost subtotal</td>
              <td>{usd.format(results.productCost)}</td>
            </tr>
            {/* v2 international audit trail: broker baseline expanded into
                all 7 fixed sub-lines so an auditor can see exactly what
                every dollar of the baseline pays for. Only rendered for
                international purchase products; USA and stock cases fall
                through to the older single-line duty/broker layout below. */}
            {shippingOrigin === "international" && !isStockProduct ? (
              <>
                <tr>
                  <td>CIF value {shippingMode === "air" ? "(air)" : "(ocean)"}</td>
                  <td>{usd.format(results.cifValue)}</td>
                </tr>
                {visibility.duties ? (
                  <tr>
                    <td>Duties ({dutiesPct || "0"}%)</td>
                    <td>{usd.format(results.dutiesAmount)}</td>
                  </tr>
                ) : null}
                <tr>
                  <td>Broker baseline (7 lines)</td>
                  <td>{usd.format(results.brokerBaseline)}</td>
                </tr>
                {BROKER_BASELINE_LINES.map((line) => (
                  <tr key={line.label} className="pricing-print__row--muted">
                    <td style={{ paddingLeft: 18 }}>· {line.label}</td>
                    <td>{usd.format(line.amount)}</td>
                  </tr>
                ))}
                {shippingMode === "air" ? (
                  <tr>
                    <td>Airline terminal handling</td>
                    <td>{usd.format(results.airTerminalFee)}</td>
                  </tr>
                ) : null}
                <tr>
                  <td>
                    Delivery{" "}
                    {results.shipmentKg > 0
                      ? `(~${results.shipmentKg.toFixed(0)} kg)`
                      : ""}
                  </td>
                  <td>{usd.format(results.delivery)}</td>
                </tr>
                <tr>
                  <td>MPF (0.3464%)</td>
                  <td>{usd.format(results.mpf)}</td>
                </tr>
                {shippingMode === "ocean" ? (
                  <tr>
                    <td>HMF (0.125%)</td>
                    <td>{usd.format(results.hmf)}</td>
                  </tr>
                ) : null}
                <tr>
                  <td>Lab testing</td>
                  <td>{usd.format(num(testing))}</td>
                </tr>
                <tr>
                  <td>Other costs</td>
                  <td>{usd.format(num(otherCosts))}</td>
                </tr>
              </>
            ) : (
              // USA / stock — keep the older single-line duty display.
              visibility.duties ? (
                <tr>
                  <td>Duties</td>
                  <td>{usd.format(results.dutiesAmount)}</td>
                </tr>
              ) : null
            )}
            {/* Commissions (task #352 rev 2) — cost lines inside the
                landed total, same placement as the Results card. */}
            {num(hosCommissionPct) > 0 ? (
              <tr>
                <td>Head of Sales commission ({hosCommissionPct}%)</td>
                <td>{usd.format(results.hosCommission)}</td>
              </tr>
            ) : null}
            {num(repCommissionPct) > 0 ? (
              <tr>
                <td>Sales Rep commission ({repCommissionPct}%)</td>
                <td>{usd.format(results.repCommission)}</td>
              </tr>
            ) : null}
            <tr className="pricing-print__row--emphasis">
              <td>Landed cost (in warehouse)</td>
              <td>{usd.format(results.landedTotal)}</td>
            </tr>
            <tr>
              <td>Landed cost per unit</td>
              <td>{usd.format(results.landedPerUnit)}</td>
            </tr>
            {shippingOrigin === "international" && !isStockProduct && results.cifValue > 0 ? (
              <tr>
                <td>CIF → landed uplift</td>
                <td>{pct.format(results.cifLandedUpliftPct)}</td>
              </tr>
            ) : null}
            <tr className="pricing-print__row--emphasis">
              <td>Sale price per unit</td>
              <td>{usd.format(results.salePerUnit)}</td>
            </tr>
            <tr>
              <td>Total revenue</td>
              <td>{usd.format(results.totalRevenue)}</td>
            </tr>
            <tr>
              <td>Gross profit</td>
              <td>{usd.format(results.grossProfit)}</td>
            </tr>
            <tr>
              <td>Effective margin</td>
              <td>{pct.format(results.effectiveMargin)}</td>
            </tr>
            <tr>
              <td>Effective markup</td>
              <td>{pct.format(results.effectiveMarkup)}</td>
            </tr>
          </tbody>
        </table>

        <div className="pricing-print__footer">
          Generated by PharmaCenter Quote ·{" "}
          {new Date().toLocaleString("en-US")}
        </div>
      </div>,
      printRoot,
      ) : null}

      {/* Print stylesheet — the print summary lives in a portal at body
          level (`.pricing-print-portal`). On print, every other body child
          gets display:none so there's no leftover layout = no blank pages.
          The summary itself stays display:none on screen. */}
      <style>{`
        .pricing-print-portal { display: none; }
        @media print {
          /* Nuke every direct body child except our portal so the print
             pipeline has nothing else to lay out. */
          body > *:not(.pricing-print-portal) { display: none !important; }
          html, body {
            background: #fff !important;
            margin: 0 !important;
            padding: 0 !important;
            height: auto !important;
            overflow: visible !important;
          }
          .pricing-print-portal {
            display: block !important;
            position: static !important;
          }
          .pricing-print {
            display: block !important;
            color: #0f172a;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI",
              Roboto, "Helvetica Neue", Arial, sans-serif;
          }
          .pricing-print__header {
            display: flex;
            justify-content: space-between;
            align-items: flex-start;
            border-bottom: 2px solid #0f172a;
            padding-bottom: 10px;
            margin-bottom: 14px;
          }
          .pricing-print__eyebrow {
            font-size: 11px;
            letter-spacing: 0.08em;
            text-transform: uppercase;
            color: #64748b;
          }
          .pricing-print__title {
            font-size: 20px;
            font-weight: 700;
            margin-top: 2px;
          }
          .pricing-print__sub {
            font-size: 12px;
            color: #475569;
            margin-top: 2px;
          }
          .pricing-print__date {
            font-size: 12px;
            color: #475569;
          }
          .pricing-print__section-title {
            font-size: 12px;
            font-weight: 700;
            text-transform: uppercase;
            letter-spacing: 0.06em;
            color: #475569;
            margin: 14px 0 6px;
            border-bottom: 1px solid #cbd5e1;
            padding-bottom: 4px;
          }
          .pricing-print__table {
            width: 100%;
            border-collapse: collapse;
          }
          .pricing-print__table td {
            padding: 4px 0;
            font-size: 12px;
            border-bottom: 1px solid #e2e8f0;
          }
          .pricing-print__table td:first-child { color: #475569; }
          .pricing-print__table td:last-child {
            text-align: right;
            font-variant-numeric: tabular-nums;
          }
          .pricing-print__row--emphasis td {
            font-weight: 700;
            color: #0f172a;
            border-top: 1px solid #0f172a;
            border-bottom: 1px solid #0f172a;
          }
          .pricing-print__footer {
            margin-top: 18px;
            font-size: 10px;
            color: #94a3b8;
            border-top: 1px solid #e2e8f0;
            padding-top: 8px;
          }
          @page { margin: 0.4in; size: letter; }
        }
      `}</style>
    </div>
  );
}

// Custom Incoterm dropdown — native <select> can't style options with
// descriptions, so we render a button that opens a panel listing each term
// with its full label on top and a small muted description below. Click
// outside or press Escape to close.
function IncotermSelect({
  value,
  onChange,
}: {
  value: Incoterm;
  onChange: (v: Incoterm) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    function onDocClick(e: MouseEvent) {
      if (!wrapRef.current) return;
      if (!wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const terms = Object.keys(INCOTERM_LABELS) as Incoterm[];

  return (
    <div ref={wrapRef} style={{ position: "relative" }}>
      <button
        type="button"
        className="pricing__input pricing__input--select"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="listbox"
        aria-expanded={open}
        style={{
          display: "block",
          width: "100%",
          textAlign: "left",
          cursor: "pointer",
        }}
      >
        <div style={{ fontWeight: 500 }}>{INCOTERM_LABELS[value]}</div>
        <div style={{ fontSize: 12, color: "#64748b", marginTop: 2, lineHeight: 1.4 }}>
          {INCOTERM_DESCRIPTIONS[value]}
        </div>
      </button>
      {open ? (
        <div
          role="listbox"
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            left: 0,
            right: 0,
            background: "#fff",
            border: "1px solid #e5e7eb",
            borderRadius: 8,
            boxShadow: "0 12px 32px rgba(15, 23, 42, 0.12)",
            zIndex: 30,
            maxHeight: 360,
            overflowY: "auto",
            padding: 4,
          }}
        >
          {terms.map((t) => {
            const selected = t === value;
            return (
              <button
                key={t}
                type="button"
                role="option"
                aria-selected={selected}
                onClick={() => {
                  onChange(t);
                  setOpen(false);
                }}
                style={{
                  display: "block",
                  width: "100%",
                  textAlign: "left",
                  padding: "10px 12px",
                  background: selected ? "#f1f5f9" : "transparent",
                  border: "none",
                  borderRadius: 6,
                  cursor: "pointer",
                  marginBottom: 2,
                }}
                onMouseEnter={(e) => {
                  if (!selected) e.currentTarget.style.background = "#f8fafc";
                }}
                onMouseLeave={(e) => {
                  if (!selected) e.currentTarget.style.background = "transparent";
                }}
              >
                <div style={{ fontWeight: 500, fontSize: 14, color: "#0f172a" }}>
                  {INCOTERM_LABELS[t]}
                </div>
                <div style={{ fontSize: 12, color: "#64748b", marginTop: 2, lineHeight: 1.4 }}>
                  {INCOTERM_DESCRIPTIONS[t]}
                </div>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function Row({
  label,
  value,
  muted,
  emphasis,
}: {
  label: string;
  value: string;
  muted?: boolean;
  emphasis?: boolean;
}) {
  return (
    <div
      className={`pricing__breakdown-row ${
        emphasis ? "pricing__breakdown-row--emphasis" : ""
      } ${muted ? "pricing__breakdown-row--muted" : ""}`}
    >
      <span className="pricing__breakdown-label">{label}</span>
      <span className="pricing__breakdown-value">{value}</span>
    </div>
  );
}
