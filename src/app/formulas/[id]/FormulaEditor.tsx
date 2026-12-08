"use client";

import OverheadFeedWarning from "@/app/components/OverheadFeedWarning";
import { useLang } from "@/lib/i18n/context";
import { makeTr } from "@/lib/i18n/labels";

// FormulaEditor — the three-tab spec authoring surface for a single
// gummy formula.
//
// Identity header (Name / PC-BK / Shape / Flavor) floats above all three
// tabs. The tabs are three lenses on the same underlying recipe:
//
//   Bench top      — 250g reference batch, ingredient % + derived grams
//   Scale up       — production batch params + scaled kg amounts, with
//                    the daily-fixed-loss yield surfaced
//   Material cost  — same table plus $/kg and $/gummy contribution; a
//                    "Copy $/gummy" affordance for pricing hand-off
//
// Saves split by intent:
//   - Identity-only changes (name, PC-BK, shape, flavor) → PUT
//     /api/formulas/[id]. No new version created — presentation metadata.
//   - Recipe / batch param changes → POST /api/formulas/[id]/versions.
//     Immutable snapshot, so historical workflow pins stay reproducible.
//
// The Save button figures out which of the two calls to make (or both)
// by comparing the current state to the loaded snapshot.

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { getBrowserClient } from "@/lib/supabase/client";
import {
  BLEND_PHASE_HINTS,
  BLEND_PHASE_LABELS,
  DEFAULT_PROCESS_NOTES,
  FORMULA_SHAPES,
  FORMULA_VERSION_DEFAULTS,
  LABEL_CLAIM_UNITS,
  PROCESS_NOTES_PLACEHOLDER_NOTICE,
  claimBaseGramsForBench,
  computeMaterialCostPerGummy,
  emptyIngredient,
  emptyLabelClaim,
  emptySolutionComponent,
  emptySolutionIngredient,
  ingredientFromSavedSolution,
  ingredientGramsForBench,
  ingredientKgForScaleUp,
  isSolutionRow,
  type BlendPhase,
  type GummyFormulaAuditRecord,
  type GummyFormulaNote,
  type GummyFormulaIngredient,
  type GummyFormulaRecord,
  type GummyFormulaVersion,
  type IdentityDiff,
  type LabelClaim,
  type LabelClaimUnit,
  type OverheadItem,
  type LabTestItem,
  type CostScenario,
  type LabelPanelState,
  type LabelServingVariant,
  type SavedSolution,
  type SolutionComponent,
  type VersionDiff,
  type RawMaterialCostLookup,
} from "@/lib/formulas";
import {
  OVERHEAD_RENT_DEFAULTS_GUMMY,
  OVERHEAD_INDIRECT_DEFAULTS,
  OVERHEAD_OTHER_DEFAULTS,
  INDIRECT_HOURS_PER_MONTH,
} from "@/lib/overheadCosting";
import {
  LeaseBreakdownTable,
  IndirectBreakdownTable,
  OtherBreakdownTable,
  type LeaseBreakdownRow,
  type IndirectBreakdownRow,
  type OtherBreakdownRow,
} from "@/app/components/overheadBreakdown";
import FilesCard from "./FilesCard";
import {
  percentDailyValue,
  formatPercentDv,
  formatAmount,
  CARB_DV_G,
  ADDED_SUGAR_DV_G,
  FIBER_DV_G,
  SODIUM_DV_MG,
} from "@/lib/labelPanel";

// -----------------------------------------------------------------------------
// v72: the default overhead rows moved to lib/overheadCosting.ts so the bottle
// board can spread the SAME plant figures. They used to be declared here; a
// second copy would have meant a rent rise had to be remembered twice.
// -----------------------------------------------------------------------------

// Raw-material catalog option surfaced to the editor. Serialised from
// server so the client doesn't need a separate fetch.
//
// `source` distinguishes rows that live in the curated raw_materials
// table (which have full data — cost, solids, category, notes) from
// rows that only exist as Fishbowl products (fp_code + name, cost null
// until a raw_materials row is created). Fishbowl-only rows use
// `id: "fb:PC-RW-XXXX"` — the fp_code is the durable identifier and
// gets stored on the ingredient row's rawMaterialFpCode field.
export type RawMaterialOption = {
  id: string;
  fpCode: string | null;
  name: string;
  defaultUnit: string | null;
  defaultCostPerKg: number | null;
  // v57: Fishbowl cost sources (nightly sync) for the Costing tab.
  inventoryCostPerKg?: number | null;
  lastOrderCostPerKg?: number | null;
  /** v57.1: source UOM each Fishbowl cost was converted from ("lb",
   *  "gal", …). "kg"/null = no conversion; anything else renders a
   *  "lb → kg" indicator next to the cost. */
  inventoryCostUom?: string | null;
  lastOrderCostUom?: string | null;
  defaultSolids: number;
  category: "primary" | "secondary" | "final" | "other" | null;
  source?: "raw_material" | "fishbowl" | "builtin";
};

// Built-in ingredients that should always appear in the picker regardless
// of Fishbowl / raw_materials state. Currently: Water — used constantly
// in solutions and pre-cook hydration but not tracked in Fishbowl as a
// raw material.
const BUILTIN_INGREDIENTS: RawMaterialOption[] = [
  {
    id: "builtin:water",
    fpCode: null,
    name: "Water",
    defaultUnit: "kg",
    defaultCostPerKg: 0,
    defaultSolids: 0,
    category: "primary",
    source: "builtin",
  },
];

// Default moisture-loss % for known ingredients / solutions in the
// Cooked card's "Primary Blend Carry Over" subsection. Shared by both
// the carry-over UI rendering and the Bench Top card's Primary Blend
// (cooked) total so they always agree. Water is intentionally NOT
// included here — its behavior is defined by a separate rule.
// v85.0: per-scenario costing parameters. Every Costing pill — Base and
// each scenario — owns its own labor / overhead / lab / cost-source inputs;
// editing one pill must never re-price another (before v85 they all shared
// the Base's, so tweaking crew on "Scenario 2" silently re-priced Base and
// every other scenario). The top-level costing fields stay the BASE's —
// that's all the server-side costingComputed reads. Types live here, not
// in lib/formulas (Master's territory); the jsonb just grows a key.
// These helpers are the ONE place that shapes a params blob, so
// costingPayload (what Save writes) and seedCore (what the dirty check
// compares against) produce byte-identical JSON — same literal key order,
// same null rules — and a formula doesn't mount dirty.
type CostScenarioParams = {
  sources: Record<string, string>;
  manualCosts: Record<string, number>;
  setupDays: number | null;
  productionDays: number | null;
  cleaningDays: number | null;
  setupHours: number | null;
  productionHours: number | null;
  cleaningHours: number | null;
  setupLeaders: number | null;
  productionLeaders: number | null;
  cleaningLeaders: number | null;
  setupOperators: number | null;
  productionOperators: number | null;
  cleaningOperators: number | null;
  leaderRate: number | null;
  operatorRate: number | null;
  leaderTaxPct: number | null;
  operatorTaxPct: number | null;
  leaderWcPct: number | null;
  operatorWcPct: number | null;
  workingDaysPerMonth: number | null;
  overheadRent: OverheadItem[];
  overheadIndirect: OverheadItem[];
  overheadOther: OverheadItem[];
  leasePerBatchDay: number | null;
  indirectPerBatchDay: number | null;
  otherPerBatchDay: number | null;
  labTestingRm: LabTestItem[] | null;
  labTestingFp: LabTestItem[] | null;
};
/** A saved scenario plus its own params. Null/absent params (scenarios
 *  saved before v85) = start from a copy of the Base's. */
type CostScenarioP = CostScenario & { params?: CostScenarioParams | null };
function normCostParams(p: CostScenarioParams): CostScenarioParams {
  // Default-source entries dropped, same as the top-level `sources` —
  // an untouched table stays clean.
  const sources: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.sources ?? {})) {
    if (v !== "Fish Bowl (Inventory)") sources[k] = v;
  }
  return {
    sources,
    manualCosts: { ...(p.manualCosts ?? {}) },
    setupDays: p.setupDays ?? null,
    productionDays: p.productionDays ?? null,
    cleaningDays: p.cleaningDays ?? null,
    setupHours: p.setupHours ?? null,
    productionHours: p.productionHours ?? null,
    cleaningHours: p.cleaningHours ?? null,
    setupLeaders: p.setupLeaders ?? null,
    productionLeaders: p.productionLeaders ?? null,
    cleaningLeaders: p.cleaningLeaders ?? null,
    setupOperators: p.setupOperators ?? null,
    productionOperators: p.productionOperators ?? null,
    cleaningOperators: p.cleaningOperators ?? null,
    leaderRate: p.leaderRate ?? null,
    operatorRate: p.operatorRate ?? null,
    leaderTaxPct: p.leaderTaxPct ?? null,
    operatorTaxPct: p.operatorTaxPct ?? null,
    leaderWcPct: p.leaderWcPct ?? null,
    operatorWcPct: p.operatorWcPct ?? null,
    workingDaysPerMonth: p.workingDaysPerMonth ?? null,
    overheadRent: p.overheadRent ?? OVERHEAD_RENT_DEFAULTS_GUMMY,
    overheadIndirect: p.overheadIndirect ?? OVERHEAD_INDIRECT_DEFAULTS,
    overheadOther: p.overheadOther ?? OVERHEAD_OTHER_DEFAULTS,
    leasePerBatchDay: p.leasePerBatchDay ?? null,
    indirectPerBatchDay: p.indirectPerBatchDay ?? null,
    otherPerBatchDay: p.otherPerBatchDay ?? null,
    labTestingRm: p.labTestingRm ?? null,
    labTestingFp: p.labTestingFp ?? null,
  };
}
/** Base pill's params straight off a saved costing blob, with the SAME
 *  seed semantics as the editor's useState initializers (`|| null` treats
 *  a stray saved 0 as "use default"; overhead lists fall back to the
 *  plant constants). */
function baseCostParamsFromCosting(
  c: GummyFormulaVersion["costing"],
): CostScenarioParams {
  return normCostParams({
    sources: c?.sources ?? {},
    manualCosts: c?.manualCosts ?? {},
    setupDays: c?.setupDays || null,
    productionDays: c?.productionDays || null,
    cleaningDays: c?.cleaningDays || null,
    setupHours: c?.setupHours || null,
    productionHours: c?.productionHours || null,
    cleaningHours: c?.cleaningHours || null,
    setupLeaders: c?.setupLeaders || null,
    productionLeaders: c?.productionLeaders || null,
    cleaningLeaders: c?.cleaningLeaders || null,
    setupOperators: c?.setupOperators || null,
    productionOperators: c?.productionOperators || null,
    cleaningOperators: c?.cleaningOperators || null,
    leaderRate: c?.leaderRate || null,
    operatorRate: c?.operatorRate || null,
    leaderTaxPct: c?.leaderTaxPct || null,
    operatorTaxPct: c?.operatorTaxPct || null,
    leaderWcPct: c?.leaderWcPct || null,
    operatorWcPct: c?.operatorWcPct || null,
    workingDaysPerMonth: c?.workingDaysPerMonth || null,
    overheadRent: c?.overheadRent ?? OVERHEAD_RENT_DEFAULTS_GUMMY,
    overheadIndirect: c?.overheadIndirect ?? OVERHEAD_INDIRECT_DEFAULTS,
    overheadOther: c?.overheadOther ?? OVERHEAD_OTHER_DEFAULTS,
    leasePerBatchDay: c?.leasePerBatchDay ?? null,
    indirectPerBatchDay: c?.indirectPerBatchDay ?? null,
    otherPerBatchDay: c?.otherPerBatchDay ?? null,
    labTestingRm: c?.labTestingRm ?? null,
    labTestingFp: c?.labTestingFp ?? null,
  });
}
/** A scenario with its params materialized. Pre-v85 scenarios (no
 *  params) start as a copy of the Base — which is exactly what they
 *  were costing against before, so nothing re-prices on upgrade. */
function normCostScenario(
  s: CostScenarioP,
  base: CostScenarioParams,
): CostScenarioP {
  return {
    id: s.id,
    name: s.name,
    qty: s.qty,
    params: normCostParams({ ...base, ...(s.params ?? {}) }),
  };
}

function carryOverDefaultMoisturePct(r: GummyFormulaIngredient): number {
  const fp = (r.rawMaterialFpCode ?? "").toUpperCase();
  if (fp === "PC-RW-0010") return 0; // Pectin Classic CS 502
  if (fp === "PC-RW-0012") return 0; // Regular white granulated sugar
  if (fp === "PC-RW-0108") return 20; // Corn Syrup (NON GMO)
  if (fp === "PC-RW-0011") return 20; // Corn syrup 42/43 white soluble
  // v85.6: tapioca syrup is 80% solids as purchased, so a fifth of what
  // goes in the kettle boils off. House standard, same figure as the corn
  // syrup above — operators were typing it on every pectin formula, and a
  // blank read as "loses nothing", which quietly understated the water
  // leaving the batch.
  if (fp === "PC-RW-0063") return 20; // Tapioca DE 43 (Conventional)
  if (fp === "PC-RW-0039") return 20; // Organic Tapioca Syrup DE43
  // v85.13: polyglycitol syrup is 75% solids as purchased -- a quarter of
  // what goes in the kettle is water that boils off. Operator standard.
  if (fp === "PC-RW-0028") return 25; // Hystar 3375 Polyglycitol Syrup
  const name = (r.customName ?? "").trim().toLowerCase();
  if (name.startsWith("citric acid + water solution")) return 50;
  if (name.startsWith("sodium citrate + water solution")) return 75;
  // Catches rows typed by hand and the library's tapioca solutions
  // ("Tapioca Syrup (80% sol)", "Tapioca + Water Solution (80/20)").
  if (name.startsWith("tapioca")) return 20;
  // Hand-typed rows and any library solution built on the same syrup.
  if (name.startsWith("hystar") || name.includes("polyglycitol")) return 25;
  return 0;
}

// Format — shared number formatters used across the editor so grams,
// percentages, and signed overages read identically wherever they appear.
// Each helper falls back to "—" on non-finite input so a bad computation
// never surfaces as "NaN" in the UI.
const Format = {
  // Grams — 2 dp default (blend totals, target g, row totals), 3 dp opt-in
  // for scale-up kg columns.
  grams: (n: number, dec: 2 | 3 = 2): string =>
    Number.isFinite(n) ? n.toFixed(dec) : "—",
  // Percentages — always 2 dp (residual moisture, sugar/syrup, overage,
  // % of finished).
  pct: (n: number, dec: 2 = 2): string =>
    Number.isFinite(n) ? n.toFixed(dec) : "—",
  // Signed percentages (Overage %) — always shows a "+" for positives so
  // "+5.00%" and "-5.00%" balance visually.
  pctSigned: (n: number): string => (n > 0 ? "+" : "") + Format.pct(n),
  // Compact percentages — strips trailing ".00" so "100.00%" reads as
  // "100%". Used for "% of bench batch", "% of finished product", etc.
  pctCompact: (n: number): string => {
    if (!Number.isFinite(n)) return "—";
    const s = n.toFixed(2);
    return s.endsWith(".00") ? s.slice(0, -3) : s;
  },
  int: (n: number): string =>
    Number.isFinite(n) ? Math.round(n).toString() : "—",
};

// Drag-and-drop reorder helper. Rebuilds the flat ingredients array by
// walking it once and, on each row that belongs to `phase`, emitting the
// next id from the newly-ordered phase list. Non-`phase` rows keep their
// original slots so unrelated blends don't shift when the operator drags
// a Primary Blend row.
//
// - `fromId` and `toId` must both belong to `phase`. If either doesn't,
//   the input array is returned unchanged (the caller — reorderRow — also
//   guards against cross-phase drops, but this helper is defensive too).
// - `fromId === toId` returns the input unchanged (no-op self-drop).
// - Dropping onto `toId` places the source row where the target currently
//   sits, shifting the target and everything after it down by one slot.
function reorderIngredientsInPhase(
  ingredients: GummyFormulaIngredient[],
  phase: BlendPhase,
  fromId: string,
  toId: string,
): GummyFormulaIngredient[] {
  if (fromId === toId) return ingredients;
  const phaseRows = ingredients.filter((r) => r.blendPhase === phase);
  const fromIdx = phaseRows.findIndex((r) => r.id === fromId);
  const toIdx = phaseRows.findIndex((r) => r.id === toId);
  if (fromIdx === -1 || toIdx === -1) return ingredients;
  const reorderedPhase = phaseRows.slice();
  const [moved] = reorderedPhase.splice(fromIdx, 1);
  reorderedPhase.splice(toIdx, 0, moved);
  // Walk the original array and emit the next reordered phase id whenever
  // we hit a row that belongs to `phase`. Other rows stay in place.
  let cursor = 0;
  return ingredients.map((r) => {
    if (r.blendPhase === phase) {
      const next = reorderedPhase[cursor++];
      return next;
    }
    return r;
  });
}

// Water rows in the Primary Blend Carry Over subsection have a special
// rule: the moisture-loss % is auto-computed so the recipe balances —
// Primary Blend (cooked, net of loss) + Secondary Blend + Final Blend
// = Bench top batch size. This lets the operator dial the recipe and
// the water automatically absorbs the imbalance.
//
// Detection is dual-path: real formulas set rawMaterialId to the
// BUILTIN_INGREDIENTS "builtin:water" sentinel, but we also fall back
// to name matching so legacy rows without a rawMaterialId still get
// picked up correctly.
function isWaterRow(r: GummyFormulaIngredient): boolean {
  if (r.rawMaterialId === "builtin:water") return true;
  const name = (r.customName ?? "").trim().toLowerCase();
  return name === "water";
}

// Fraction of a row's mass that is water — powers the "Residual Moisture %"
// column on every Cooked blend subsection. Water ingredient → 1. Solution
// row → sum of its water-component percentages divided by 100 (clamped to
// [0, 100] first, since operators may enter solutions whose components
// don't sum exactly to 100 while they're still authoring). Everything
// else → 0, which renders as a blank cell downstream. Component-level
// detection mirrors isWaterRow: builtin:water id OR a customName that
// trims/lowercases to "water".
function waterFractionFor(r: GummyFormulaIngredient): number {
  if (isWaterRow(r)) return 1;
  const comps = r.solutionComponents ?? [];
  if (comps.length === 0) return 0;
  let waterPct = 0;
  for (const c of comps) {
    const cName = (c.customName ?? "").trim().toLowerCase();
    if (c.rawMaterialId === "builtin:water" || cName === "water") {
      waterPct += Number(c.pct) || 0;
    }
  }
  return Math.max(0, Math.min(100, waterPct)) / 100;
}

// Compute the auto moisture-loss % (0..100, clamped) that must be
// applied to every water row in the carry-over subsection so the
// recipe balances to the bench-top batch size. Non-water rows use the
// per-row explicit moistureLossPct OR carryOverDefaultMoisturePct as a
// fallback. Returns 0 when there's no water row to absorb the delta.
function computeCarryOverWaterPct(params: {
  preCookRows: GummyFormulaIngredient[];
  benchBatchG: number;
  secondaryG: number;
  finalG: number;
}): number {
  const { preCookRows, benchBatchG, secondaryG, finalG } = params;
  let P = 0;
  let waterGrams = 0;
  let nonWaterLossG = 0;
  for (const r of preCookRows) {
    const g = Number(r.grams) || 0;
    P += g;
    if (isWaterRow(r)) {
      waterGrams += g;
    } else {
      const raw = Number(r.moistureLossPct);
      const pct = Number.isFinite(raw)
        ? raw
        : carryOverDefaultMoisturePct(r);
      const frac = Math.max(0, Math.min(100, pct)) / 100;
      nonWaterLossG += g * frac;
    }
  }
  if (waterGrams <= 0) return 0;
  const targetLossG = P - benchBatchG + secondaryG + finalG;
  const pct = ((targetLossG - nonWaterLossG) / waterGrams) * 100;
  if (!Number.isFinite(pct)) return 0;
  return Math.max(0, Math.min(100, pct));
}

// Compute the Primary Blend (cooked) NET grams for the Bench Top card
// — i.e., the pre-cook rows summed after moisture loss, using the same
// water-auto-balance rule as the carry-over subsection. Shared with
// the UI rendering so the summary card and the carry-over "Tot" row
// always agree, including when water auto-computes.
function computeCarryOverPrimaryNetG(params: {
  preCookRows: GummyFormulaIngredient[];
  benchBatchG: number;
  secondaryG: number;
  finalG: number;
}): number {
  const { preCookRows } = params;
  const waterPct = computeCarryOverWaterPct(params);
  const waterFrac = waterPct / 100;
  return preCookRows.reduce((s, r) => {
    const g = Number(r.grams) || 0;
    if (isWaterRow(r)) {
      return s + g * (1 - waterFrac);
    }
    const raw = Number(r.moistureLossPct);
    const pct = Number.isFinite(raw)
      ? raw
      : carryOverDefaultMoisturePct(r);
    const frac = Math.max(0, Math.min(100, pct)) / 100;
    return s + g * (1 - frac);
  }, 0);
}

// Compute the grand-total Residual Moisture % across the whole Cooked
// blend card — Primary Blend Carry Over (only non-solution rows, water +
// water-defaults contribute), Secondary Blend (only non-solutions), and
// Final Blend (solutions + water rows). Mirrors the exact math used by
// the Grand Total Cooked Blend footer so the Bench Top card's readout
// always matches what's rendered inside the Cooked card itself.
function computeGrandResidualPct(params: {
  preCookRows: GummyFormulaIngredient[];
  secondaryRows: GummyFormulaIngredient[];
  finalRows: GummyFormulaIngredient[];
  benchBatchG: number;
}): number {
  const { preCookRows, secondaryRows, finalRows, benchBatchG } = params;
  const secondaryG = secondaryRows.reduce(
    (s, r) => s + (Number(r.grams) || 0),
    0,
  );
  const finalG = finalRows.reduce((s, r) => s + (Number(r.grams) || 0), 0);
  const primaryNetG = computeCarryOverPrimaryNetG({
    preCookRows,
    benchBatchG,
    secondaryG,
    finalG,
  });
  const grandTotalG = primaryNetG + secondaryG + finalG;
  if (grandTotalG <= 0) return 0;
  const carryWaterPct = computeCarryOverWaterPct({
    preCookRows,
    benchBatchG,
    secondaryG,
    finalG,
  });
  let residualPct = 0;
  // Primary Blend Carry Over — skip solutions, use per-row NET grams.
  for (const r of preCookRows) {
    if (isSolutionRow(r)) continue;
    const wf = waterFractionFor(r);
    if (wf === 0) continue;
    let lossFrac: number;
    if (isWaterRow(r)) {
      lossFrac = carryWaterPct / 100;
    } else {
      const raw = Number(r.moistureLossPct);
      const pct = Number.isFinite(raw) ? raw : carryOverDefaultMoisturePct(r);
      lossFrac = pct <= 0 ? 0 : pct >= 100 ? 1 : pct / 100;
    }
    const netG = (Number(r.grams) || 0) * (1 - lossFrac);
    residualPct += wf * ((netG / grandTotalG) * 100);
  }
  // Secondary Blend — skip solutions.
  for (const r of secondaryRows) {
    if (isSolutionRow(r)) continue;
    const wf = waterFractionFor(r);
    if (wf === 0) continue;
    residualPct += wf * (((Number(r.grams) || 0) / grandTotalG) * 100);
  }
  // Final Blend — solutions AND water rows contribute.
  for (const r of finalRows) {
    const wf = waterFractionFor(r);
    if (wf === 0) continue;
    residualPct += wf * (((Number(r.grams) || 0) / grandTotalG) * 100);
  }
  return residualPct;
}

// Resolve a row's display name: prefer customName, fall back to the
// raw-material's canonical name via rmById. Empty string when neither
// is set. Used by name-based classifiers (sugar/syrup, tapioca, etc.)
// that need the human-readable name regardless of whether the row was
// picked from the raw_materials list or hand-typed as a custom.
function resolveRowName(
  r: GummyFormulaIngredient,
  rmById: Map<string, RawMaterialOption>,
): string {
  const custom = (r.customName ?? "").trim();
  if (custom) return custom;
  if (r.rawMaterialId) {
    const hit = rmById.get(r.rawMaterialId);
    if (hit) return (hit.name ?? "").trim();
  }
  return "";
}

// Classify a Primary Blend Carry Over row as sugar vs syrup by name.
// - Syrup: name contains "syrup" OR "tapioca" (case-insensitive) —
//   covers Corn Syrup, Rice Syrup, Tapioca Syrup, Tapioca Solids, etc.
// - Sugar: name contains "sugar" and does NOT match the syrup rule
//   (so "Sugar Syrup" is classified as syrup, not sugar).
// Returns null for rows that are neither.
function classifySugarSyrup(
  r: GummyFormulaIngredient,
  rmById: Map<string, RawMaterialOption>,
): "sugar" | "syrup" | null {
  const lower = resolveRowName(r, rmById).toLowerCase();
  if (!lower) return null;
  if (lower.includes("syrup") || lower.includes("tapioca")) return "syrup";
  if (lower.includes("sugar")) return "sugar";
  return null;
}

// Compute the Sugar to Syrup Ratio (dry/dry) shown in the Key Indicators
// card. Mirrors the Excel formula on the source sheet:
//     G14 = D14 / (D14 + D15) * 100   (sugar share)
//     G15 = D15 / (D14 + D15) * 100   (syrup share)
// D14/D15 in the sheet are already the DRY contributions of sugar and
// syrup (column C multiplies by solids% before D divides by C29). Here
// we replicate that by computing per-row NET grams = grams × (1 −
// moistureLossPct/100), which is the same value the Primary Blend
// Carry Over subsection shows.
//
// Returns null when either ingredient class is missing from the pre-cook
// rows, so the UI can fall back to "—" placeholders.
function computeSugarSyrupRatio(params: {
  preCookRows: GummyFormulaIngredient[];
  rmById: Map<string, RawMaterialOption>;
}): { sugarPct: number; syrupPct: number } | null {
  const { preCookRows, rmById } = params;
  let sugarDry = 0;
  let syrupDry = 0;
  let sawSugar = false;
  let sawSyrup = false;
  for (const r of preCookRows) {
    const kind = classifySugarSyrup(r, rmById);
    if (!kind) continue;
    const g = Number(r.grams) || 0;
    const raw = Number(r.moistureLossPct);
    const pct = Number.isFinite(raw) ? raw : carryOverDefaultMoisturePct(r);
    const frac = Math.max(0, Math.min(100, pct)) / 100;
    const netG = g * (1 - frac);
    if (kind === "sugar") {
      sugarDry += netG;
      sawSugar = true;
    } else {
      syrupDry += netG;
      sawSyrup = true;
    }
  }
  if (!sawSugar || !sawSyrup) return null;
  const denom = sugarDry + syrupDry;
  if (denom <= 0) return null;
  return {
    sugarPct: (sugarDry / denom) * 100,
    syrupPct: (syrupDry / denom) * 100,
  };
}

// PC-BK Fishbowl product option, powering the "Existing" branch of the
// identity header's PC-BK code picker. Selecting one auto-fills Name.
export type PcBkProductOption = {
  id: string;
  fpCode: string;   // always "PC-BK-{n}" — filtered server-side
  name: string;
};

// Lightweight shape for the Customer picker's search results + picked
// pill. Mirrors the row selected in /start's customer section — we only
// need name + default_ship_to for the display, and the id for the FK.
type CustomerRow = { id: string; name: string; default_ship_to: string | null };

type Props = {
  initialFormula: GummyFormulaRecord;
  initialVersion: GummyFormulaVersion | null;
  rawMaterials: RawMaterialOption[];
  pcBkProducts: PcBkProductOption[];
  initialSavedSolutions?: SavedSolution[];
  // Email of the signed-in operator. Used to gate note edit/delete
  // affordances (only shown on notes the current user authored).
  currentUserEmail: string;
  /** v85.1: signed-in user is in the admins table. Gates the solution
   *  library's Remove control only — the API re-checks every DELETE. */
  isAdmin?: boolean;
  // v54: latest ISSUED version (official number + the internal revision
  // it stamps). Saves cut revisions without bumping the visible number;
  // the Issue button assigns the next issueNum.
  initialIssue: { issueNum: number; revisionNum: number };
  /** v58.6: ADP-synced default hourly rates for the Direct Labor Costs
   *  card (Line Leader / Line Operator reference employees). */
  laborRateDefaults?: { leader: number | null; operator: number | null };
};

type Tab = "bench" | "scale" | "cost" | "label";

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 4,
  maximumFractionDigits: 4,
});
// (usdShort removed in v59.5 — its last consumer, the Daily material $
// readout, was retired from the top costing card.)

export default function FormulaEditor({
  initialFormula,
  initialVersion,
  rawMaterials: rawMaterialsProp,
  pcBkProducts,
  initialSavedSolutions = [],
  currentUserEmail,
  isAdmin = false,
  initialIssue,
  laborRateDefaults,
}: Props) {
  const lang = useLang();
  const tr = makeTr(lang);
  const router = useRouter();

  // v54: draft = there are saved revisions newer than the last issued
  // one. Refresh after save/issue keeps this in sync via server props.
  const isDraft = initialFormula.latestVersionNum > initialIssue.revisionNum;

  // Saved-solutions library — client state so newly-saved entries appear
  // in the "load from library" list without a full page refresh.
  const [savedSolutions, setSavedSolutions] = useState<SavedSolution[]>(
    initialSavedSolutions,
  );

  // Prepend BUILTIN_INGREDIENTS (currently just Water) to whatever the
  // server sent so the picker always has them regardless of Fishbowl or
  // raw_materials state. Deduped by fp_code just in case a real "Water"
  // ever gets loaded into Fishbowl.
  const rawMaterials = useMemo(() => {
    const seenIds = new Set(rawMaterialsProp.map((r) => r.id));
    const seenNames = new Set(
      rawMaterialsProp.map((r) => r.name.trim().toLowerCase()),
    );
    const builtins = BUILTIN_INGREDIENTS.filter(
      (b) => !seenIds.has(b.id) && !seenNames.has(b.name.trim().toLowerCase()),
    );
    return [...builtins, ...rawMaterialsProp];
  }, [rawMaterialsProp]);

  // -- Identity state ---------------------------------------------------------
  const [name, setName] = useState(initialFormula.name);
  const [pcBkCode, setPcBkCode] = useState<string>(initialFormula.pcBkCode ?? "");
  // PC-BK mode: 'tbd' means the code isn't known yet (R&D-stage formula);
  // 'existing' means it maps to a Fishbowl product (fp_code starting with
  // 'PC-BK-'). When mode is 'existing', pcBkCode holds the fp_code and the
  // Name field auto-fills from the picked product on selection.
  const [pcBkMode, setPcBkMode] = useState<"tbd" | "existing">(
    initialFormula.pcBkCode == null ? "tbd" : "existing",
  );
  const [shape, setShape] = useState(initialFormula.shape);
  const [flavor, setFlavor] = useState(initialFormula.flavor ?? "");

  // -- Customer picker state ---------------------------------------------------
  // Mirrors /start's customer section: Existing (default) vs New customer
  // tabs; when Existing is picked and a customer is bound we render a
  // read-only pill with a Change button; otherwise a search input + list
  // of matching customers. New-customer form fields are captured but not
  // wired to a DB write yet — see TODO on the New-customer flow below.
  const [customerId, setCustomerId] = useState<string | null>(
    initialFormula.customerId ?? null,
  );
  // v85.9: free-text customer for a company Fishbowl has not got yet.
  // Stored on the formula (gummy_formulas.customer_name_manual), never in
  // the shared `customers` table — see the note on the type.
  const [customerNameManual, setCustomerNameManual] = useState<string>(
    initialFormula.customerNameManual ?? "",
  );
  const [customerMode, setCustomerMode] = useState<"existing" | "new">(
    // Open on whichever side actually holds this formula's customer.
    initialFormula.customerNameManual && !initialFormula.customerId
      ? "new"
      : "existing",
  );
  // Display state resolved from the customers table when the formula
  // loads with a saved customer_id (or when the operator picks one).
  const [customerName, setCustomerName] = useState<string | null>(null);
  const [customerShipTo, setCustomerShipTo] = useState<string | null>(null);
  // "Am I currently searching?" flag — collapses to the picked pill once
  // a customer is bound, mirrors /start's editingCustomer.
  const [editingCustomer, setEditingCustomer] = useState<boolean>(
    initialFormula.customerId == null,
  );
  const [customerSearch, setCustomerSearch] = useState<string>("");
  const [customerResults, setCustomerResults] = useState<CustomerRow[]>([]);
  // Product Code search state — mirrors the "search vendors" pattern on
  // PricingCalculator. pcBkSearch is the query string; pcBkEditing is the
  // "am I currently searching?" flag which collapses the input into a
  // picked-pill once a product has been chosen.
  const [pcBkSearch, setPcBkSearch] = useState("");
  const [pcBkEditing, setPcBkEditing] = useState<boolean>(
    initialFormula.pcBkCode == null,
  );

  // -- Version state ----------------------------------------------------------
  // Fall back to defaults if the formula somehow has no version yet
  // (shouldn't happen — POST /formulas creates v1 atomically).
  const seedVersion = initialVersion ?? {
    id: "",
    formulaId: initialFormula.id,
    versionNum: 0,
    benchBatchG: FORMULA_VERSION_DEFAULTS.benchBatchG,
    batchKg: FORMULA_VERSION_DEFAULTS.batchKg,
    batchesPerDay: FORMULA_VERSION_DEFAULTS.batchesPerDay,
    fixedLossKgPerDay: FORMULA_VERSION_DEFAULTS.fixedLossKgPerDay,
    gummyPieceWeightG: FORMULA_VERSION_DEFAULTS.gummyPieceWeightG,
    wetCastPieceWeightG: FORMULA_VERSION_DEFAULTS.wetCastPieceWeightG,
    targetYieldUnits: FORMULA_VERSION_DEFAULTS.targetYieldUnits,
    cfaBatchKg: FORMULA_VERSION_DEFAULTS.cfaBatchKg,
    yieldPct: FORMULA_VERSION_DEFAULTS.yieldPct,
    ingredients: [emptyIngredient()],
    notes: null,
    createdAt: new Date().toISOString(),
    createdByEmail: null,
  };

  const [benchBatchG, setBenchBatchG] = useState<number>(seedVersion.benchBatchG);
  const [batchKg, setBatchKg] = useState<number>(seedVersion.batchKg);
  const [batchesPerDay, setBatchesPerDay] = useState<number>(seedVersion.batchesPerDay);
  const [fixedLossKgPerDay, setFixedLossKgPerDay] = useState<number>(
    seedVersion.fixedLossKgPerDay,
  );
  const [gummyPieceWeightG, setGummyPieceWeightG] = useState<number>(
    seedVersion.gummyPieceWeightG,
  );
  // Wet cast piece weight — mass of one gummy right out of the depositor,
  // before drying. Used by claimBaseGramsForBench to convert the wet-
  // measured bench batch into pieces per batch. Seeded from the version
  // or from the code default when the version predates the field.
  const [wetCastPieceWeightG, setWetCastPieceWeightG] = useState<number>(
    seedVersion.wetCastPieceWeightG ?? FORMULA_VERSION_DEFAULTS.wetCastPieceWeightG,
  );
  const [yieldPct, setYieldPct] = useState<number>(seedVersion.yieldPct);
  // v51.3: production Target Yield in finished gummies — operator-set,
  // often in the hundreds of thousands. Rendered with comma grouping.
  const [targetYieldUnits, setTargetYieldUnits] = useState<number>(
    seedVersion.targetYieldUnits ?? 0,
  );
  // v51.4: CFA batch size (kg) — defaults to 25, editable on the Scale up
  // Batch Setup card.
  const [cfaBatchKg, setCfaBatchKg] = useState<number>(
    seedVersion.cfaBatchKg ?? FORMULA_VERSION_DEFAULTS.cfaBatchKg,
  );
  const [ingredients, setIngredients] = useState<GummyFormulaIngredient[]>(
    seedVersion.ingredients.length > 0
      ? seedVersion.ingredients
      : [emptyIngredient()],
  );
  const [versionNotes, setVersionNotes] = useState<string>("");
  // Process notes are per-blend-phase free text (mixing steps, pH targets,
  // hydration times). Stored on the version alongside ingredients. Keyed
  // by BlendPhase string.
  //
  // On first render, any phase without a saved note gets seeded with the
  // canonical default from DEFAULT_PROCESS_NOTES so the textarea is never
  // blank. A "This is placeholder text…" banner + Reset-to-default link
  // are rendered inside BlendSectionCard to signal that the shown text is
  // the default and hasn't been reviewed for this specific formula.
  const [processNotes, setProcessNotes] = useState<Partial<Record<BlendPhase, string>>>(
    () => {
      const saved = seedVersion.processNotes ?? {};
      const merged: Partial<Record<BlendPhase, string>> = { ...saved };
      (Object.keys(DEFAULT_PROCESS_NOTES) as BlendPhase[]).forEach((phase) => {
        if (!merged[phase]) merged[phase] = DEFAULT_PROCESS_NOTES[phase];
      });
      return merged;
    },
  );
  function setPhaseProcessNote(phase: BlendPhase, text: string) {
    setProcessNotes((prev) => ({ ...prev, [phase]: text }));
  }

  // Label claims — active-ingredient claim rows displayed in the Product
  // Details card. Each row pins to a raw material (curated or Fishbowl)
  // and carries an amount + unit. Stored on the version alongside
  // ingredients so claim changes participate in version history.
  const [labelClaims, setLabelClaims] = useState<LabelClaim[]>(
    seedVersion.labelClaims ?? [],
  );
  function addLabelClaim() {
    setLabelClaims((prev) => [...prev, emptyLabelClaim()]);
  }
  function updateLabelClaim(id: string, patch: Partial<LabelClaim>) {
    setLabelClaims((prev) =>
      prev.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    );
    // Cross-sync: when overagePct changes on a claim, back-fill the
    // linked cooked-phase row's grams so the Secondary Blend stays
    // coherent with the label claim. Grams is the row's stored source
    // of truth; overagePct on the claim is the operator-facing dial.
    //   grams = baseG × (1 + overagePct / 100)
    // The reverse (grams edit → overagePct) is handled in updateRow.
    if (patch.overagePct !== undefined) {
      setIngredients((prevRows) => {
        let changed = false;
        const next = prevRows.map((r) => {
          if (r.sourceLabelClaimId !== id) return r;
          // Look up the pre-patch claim so we can recompute baseG with
          // the just-patched values; if it's missing (shouldn't happen
          // in practice) fall through with an empty claim.
          const prevClaim = labelClaims.find((c) => c.id === id);
          const nextClaim: LabelClaim = {
            ...(prevClaim ?? emptyLabelClaim()),
            ...patch,
          };
          const baseG = claimBaseGramsForBench(
            nextClaim,
            benchBatchG ?? 0,
            wetCastPieceWeightG ?? 0,
            gummyPieceWeightG ?? 0,
          );
          const overage = patch.overagePct ?? 0;
          // Snap to 5 decimals so the % display round-trips cleanly
          // (matches the precision used elsewhere in the overage math).
          const nextGrams =
            Math.round(baseG * (1 + overage / 100) * 100000) / 100000;
          if ((r.grams ?? 0) === nextGrams) return r;
          changed = true;
          return { ...r, grams: nextGrams };
        });
        return changed ? next : prevRows;
      });
    }
  }
  function removeLabelClaim(id: string) {
    setLabelClaims((prev) => prev.filter((c) => c.id !== id));
  }

  // v56.3: decimal precision for the Costing tab's quantity columns —
  // same chevron control the bench/scale-up total rows use.
  const [costingDec, setCostingDec] = useState<number>(
    seedVersion.costing?.dec ?? 3,
  );
  // v57.3: costing table column sort. null key = natural (blend) order;
  // clicking a header cycles asc → desc → natural. Not persisted — a
  // view preference, not formula data.
  const [costSortKey, setCostSortKey] = useState<string | null>(null);
  const [costSortDir, setCostSortDir] = useState<"asc" | "desc">("asc");
  /* v64: overhead sub-card sorting. Clicking a relevant column header
     physically reorders that card's list (persists on save). Tracks the
     last-clicked card+column so a second click flips direction. */
  const [ovSort, setOvSort] = useState<{ g: string; k: string; dir: 1 | -1 } | null>(
    null,
  );
  // v56.4: per-ingredient cost source (keyed by the costing table's
  // dedup key). v57.4: persisted on the version (costing jsonb).
  const [costSourceByKey, setCostSourceByKey] = useState<Record<string, string>>(
    () => ({ ...(seedVersion.costing?.sources ?? {}) }),
  );
  // v56.5: manually-entered $/kg per ingredient (used when the row's
  // Cost Source is "Manual" or "Customer Supplied" — the latter is the
  // customer's own figure, typed in the same way).
  const [manualCostByKey, setManualCostByKey] = useState<Record<string, number>>(
    () => ({ ...(seedVersion.costing?.manualCosts ?? {}) }),
  );
  // v57.8: Direct Labor Costs presets. Null = follow the default rule
  // (Setup = 1; Cleaning = Production Days ÷ 4 — Friday teardown / deep
  // clean); a number is an operator override. `|| null` also treats a
  // stray saved 0 as "use default".
  const [setupDays, setSetupDays] = useState<number | null>(
    seedVersion.costing?.setupDays || null,
  );
  const [productionDays, setProductionDays] = useState<number | null>(
    seedVersion.costing?.productionDays || null,
  );
  const [cleaningDays, setCleaningDays] = useState<number | null>(
    seedVersion.costing?.cleaningDays || null,
  );
  // v58.1: hours per shift per phase (null = default 8h).
  const [setupHours, setSetupHours] = useState<number | null>(
    seedVersion.costing?.setupHours || null,
  );
  const [productionHours, setProductionHours] = useState<number | null>(
    seedVersion.costing?.productionHours || null,
  );
  const [cleaningHours, setCleaningHours] = useState<number | null>(
    seedVersion.costing?.cleaningHours || null,
  );
  // v58.4: Man Hours crew counts per phase (null = 0).
  const [setupLeaders, setSetupLeaders] = useState<number | null>(
    seedVersion.costing?.setupLeaders || null,
  );
  const [productionLeaders, setProductionLeaders] = useState<number | null>(
    seedVersion.costing?.productionLeaders || null,
  );
  const [cleaningLeaders, setCleaningLeaders] = useState<number | null>(
    seedVersion.costing?.cleaningLeaders || null,
  );
  const [setupOperators, setSetupOperators] = useState<number | null>(
    seedVersion.costing?.setupOperators || null,
  );
  const [productionOperators, setProductionOperators] = useState<number | null>(
    seedVersion.costing?.productionOperators || null,
  );
  const [cleaningOperators, setCleaningOperators] = useState<number | null>(
    seedVersion.costing?.cleaningOperators || null,
  );
  // v58.6: hourly-rate overrides (null = ADP-synced default).
  const [leaderRate, setLeaderRate] = useState<number | null>(
    seedVersion.costing?.leaderRate || null,
  );
  const [operatorRate, setOperatorRate] = useState<number | null>(
    seedVersion.costing?.operatorRate || null,
  );
  // v59.1: labor burden overrides (null = defaults: tax 8.5%, WC 4%).
  const [leaderTaxPct, setLeaderTaxPct] = useState<number | null>(
    seedVersion.costing?.leaderTaxPct || null,
  );
  const [operatorTaxPct, setOperatorTaxPct] = useState<number | null>(
    seedVersion.costing?.operatorTaxPct || null,
  );
  const [leaderWcPct, setLeaderWcPct] = useState<number | null>(
    seedVersion.costing?.leaderWcPct || null,
  );
  const [operatorWcPct, setOperatorWcPct] = useState<number | null>(
    seedVersion.costing?.operatorWcPct || null,
  );
  // v60: factory overhead allocation inputs. monthlyOverhead is legacy
  // (v60.1 derives the total from the itemized lists) — carried in the
  // payload for compat, no setter needed.
  const [monthlyOverhead] = useState<number | null>(
    seedVersion.costing?.monthlyOverhead || null,
  );
  const [workingDaysPerMonth, setWorkingDaysPerMonth] = useState<number | null>(
    seedVersion.costing?.workingDaysPerMonth || null,
  );
  // v60.3: decimal pickers for the labor + overhead cards.
  const [laborDec, setLaborDec] = useState<number>(
    seedVersion.costing?.laborDec ?? 2,
  );
  const [overheadDec, setOverheadDec] = useState<number>(
    seedVersion.costing?.overheadDec ?? 2,
  );
  // v65: decimal picker for the top summary card's per-gummy readouts.
  const [topDec, setTopDec] = useState<number>(seedVersion.costing?.topDec ?? 4);
  // v68: Lab Testing card — per-batch test costs. Null = "use the
  // default rule" (v68.1): one $120 potency test per active/label-claim
  // ingredient plus Microbiology + Yeast & Mold at $80, on both cards.
  const [labTestingRm, setLabTestingRm] = useState<LabTestItem[] | null>(
    () => seedVersion.costing?.labTestingRm ?? null,
  );
  const [labTestingFp, setLabTestingFp] = useState<LabTestItem[] | null>(
    () => seedVersion.costing?.labTestingFp ?? null,
  );
  const [labDec, setLabDec] = useState<number>(seedVersion.costing?.labDec ?? 2);
  // v69: costing scenarios — what-if quantities. The active scenario is
  // screen-local (never persisted); the scenario LIST saves with the
  // formula. Null active = the base Scale-up yield.
  const [costScenarios, setCostScenarios] = useState<CostScenarioP[]>(() => {
    // v85.0: materialize each scenario's own params up front (pre-v85
    // ones inherit a copy of Base) — seedCore does the same, so clean.
    const base = baseCostParamsFromCosting(seedVersion.costing);
    return (seedVersion.costing?.scenarios ?? []).map((s) =>
      normCostScenario(s, base),
    );
  });
  // v80: the Base pill is renamable too (right-click), same as scenarios.
  const [costBaseName, setCostBaseName] = useState<string>(
    () => seedVersion.costing?.baseName ?? "Base",
  );
  const [activeScenarioId, setActiveScenarioId] = useState<string | null>(null);
  // v69.2: pill interactions — right-click renames in place; a hover ×
  // deletes. Both screen-local.
  const [renamingScenarioId, setRenamingScenarioId] = useState<string | null>(
    null,
  );
  const [hoveredScenarioId, setHoveredScenarioId] = useState<string | null>(
    null,
  );
  // v81: Supplement Facts panel (Label tab). Serving VARIANTS persist
  // like cost scenarios; which one is showing is screen-local. The base
  // panel is always 1 gummy/serving.
  const [labelVariants, setLabelVariants] = useState<LabelServingVariant[]>(
    () => seedVersion.costing?.labelPanel?.variants ?? [],
  );
  const [labelBaseName, setLabelBaseName] = useState<string>(
    () => seedVersion.costing?.labelPanel?.baseName ?? "1 Gummy",
  );
  const [labelServingsPerContainer, setLabelServingsPerContainer] = useState<
    number | null
  >(() => seedVersion.costing?.labelPanel?.servingsPerContainer ?? null);
  const [labelDvOverrides, setLabelDvOverrides] = useState<
    Record<string, number | null>
  >(() => seedVersion.costing?.labelPanel?.dvOverrides ?? {});
  const [labelNameOverrides, setLabelNameOverrides] = useState<
    Record<string, string>
  >(() => seedVersion.costing?.labelPanel?.nameOverrides ?? {});
  const [labelOtherIngredients, setLabelOtherIngredients] = useState<
    string | null
  >(() => seedVersion.costing?.labelPanel?.otherIngredients ?? null);
  // v81.2: per-gummy nutrition facts (Calories / Total Carbohydrate /
  // Total Sugars / Added Sugars). Null field = omit that row.
  const [labelNutrition, setLabelNutrition] = useState<{
    calories: number | null;
    carbsG: number | null;
    sugarsG: number | null;
    addedSugarsG: number | null;
    fiberG: number | null;
    sodiumMg: number | null;
  }>(() => ({
    calories: seedVersion.costing?.labelPanel?.nutrition?.calories ?? null,
    carbsG: seedVersion.costing?.labelPanel?.nutrition?.carbsG ?? null,
    sugarsG: seedVersion.costing?.labelPanel?.nutrition?.sugarsG ?? null,
    addedSugarsG:
      seedVersion.costing?.labelPanel?.nutrition?.addedSugarsG ?? null,
    fiberG: seedVersion.costing?.labelPanel?.nutrition?.fiberG ?? null,
    sodiumMg: seedVersion.costing?.labelPanel?.nutrition?.sodiumMg ?? null,
  }));
  // v81.4: FALCPA allergen "Contains" line. Empty = no line.
  const [labelAllergens, setLabelAllergens] = useState<string>(
    () => seedVersion.costing?.labelPanel?.allergens ?? "",
  );
  // v83.7: claim rows hidden from the panel display (claim + recipe
  // row untouched).
  const [labelHiddenRows, setLabelHiddenRows] = useState<string[]>(
    () => seedVersion.costing?.labelPanel?.hiddenRows ?? [],
  );
  const [activeLabelVariantId, setActiveLabelVariantId] = useState<
    string | null
  >(null);
  const [renamingLabelVariantId, setRenamingLabelVariantId] = useState<
    string | null
  >(null);
  const [hoveredLabelVariantId, setHoveredLabelVariantId] = useState<
    string | null
  >(null);
  // v84.9: "+ Serving Size" swaps to an inline count input.
  const [addingLabelVariant, setAddingLabelVariant] = useState(false);
  // v81.1: Panel assistant chat — screen-local, never persisted. Edits
  // it makes land in the ordinary label* state, so Save picks them up.
  const [labelChatMessages, setLabelChatMessages] = useState<
    Array<{
      role: "user" | "assistant";
      content: string;
      attachmentNames?: string[];
    }>
  >([]);
  const [labelChatInput, setLabelChatInput] = useState("");
  const [labelChatBusy, setLabelChatBusy] = useState(false);
  // v83.9: the thread persists per formula (gummy_formula_panel_chat_messages)
  // — load it once on mount so a reload doesn't lose the conversation.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/formulas/${initialFormula.id}/panel-chat`,
        );
        const json = (await res.json()) as {
          ok: boolean;
          messages?: Array<{
            role: "user" | "assistant";
            content: string;
            attachmentNames?: string[];
          }>;
        };
        if (!cancelled && json.ok && json.messages?.length) {
          setLabelChatMessages(json.messages);
        }
      } catch {
        /* history is a nicety — the chat still works without it */
      }
    })();
    return () => {
      cancelled = true;
    };
    // Load once per formula mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // v83.8: pending uploads (images/PDFs) attached to the NEXT message.
  // Images are downscaled client-side; base64 goes with one request
  // only (history keeps just the filename).
  const [labelChatAttachments, setLabelChatAttachments] = useState<
    Array<{ name: string; mediaType: string; dataBase64: string }>
  >([]);
  const labelChatFileRef = useRef<HTMLInputElement | null>(null);
  async function addChatFiles(list: FileList | File[]) {
    for (const file of Array.from(list)) {
      try {
        if (file.type.startsWith("image/")) {
          // Downscale via canvas → JPEG so even phone photos stay well
          // under the serverless body limit.
          const dataUrl: string = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = reject;
            reader.readAsDataURL(file);
          });
          const img = new Image();
          await new Promise((resolve, reject) => {
            img.onload = resolve;
            img.onerror = reject;
            img.src = dataUrl;
          });
          const maxDim = 1400;
          const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
          const canvas = document.createElement("canvas");
          canvas.width = Math.round(img.width * scale);
          canvas.height = Math.round(img.height * scale);
          canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
          const jpeg = canvas.toDataURL("image/jpeg", 0.85);
          setLabelChatAttachments((prev) => [
            ...prev.slice(-3),
            {
              name: file.name,
              mediaType: "image/jpeg",
              dataBase64: jpeg.split(",")[1] ?? "",
            },
          ]);
        } else if (file.type === "application/pdf") {
          if (file.size > 3 * 1024 * 1024) {
            setLabelChatMessages((m) => [
              ...m,
              {
                role: "assistant",
                content: `${file.name} is too large — PDFs up to 3 MB only.`,
              },
            ]);
            continue;
          }
          const dataUrl: string = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = reject;
            reader.readAsDataURL(file);
          });
          setLabelChatAttachments((prev) => [
            ...prev.slice(-3),
            {
              name: file.name,
              mediaType: "application/pdf",
              dataBase64: dataUrl.split(",")[1] ?? "",
            },
          ]);
        } else {
          setLabelChatMessages((m) => [
            ...m,
            {
              role: "assistant",
              content: `${file.name}: only images and PDFs can be attached here — other files belong in the formula's Files card.`,
            },
          ]);
        }
      } catch {
        /* unreadable file — skip */
      }
    }
  }
  // v60.1: itemized overhead sub-cards.
  const [overheadRent, setOverheadRent] = useState<OverheadItem[]>(
    () => seedVersion.costing?.overheadRent ?? OVERHEAD_RENT_DEFAULTS_GUMMY,
  );
  const [overheadIndirect, setOverheadIndirect] = useState<OverheadItem[]>(
    () => seedVersion.costing?.overheadIndirect ?? OVERHEAD_INDIRECT_DEFAULTS,
  );
  const [overheadOther, setOverheadOther] = useState<OverheadItem[]>(
    () => seedVersion.costing?.overheadOther ?? OVERHEAD_OTHER_DEFAULTS,
  );
  // v73: pool-model rate snapshots, same contract as the bottle board's
  // (its v74.1): null until either a save stamped them or the plant rate
  // arrives from /api/overhead and is adopted ONCE. A saved version keeps
  // reproducing the rates it was costed with; a fresh one takes today's.
  const [leasePerBatchDay, setLeasePerBatchDay] = useState<number | null>(
    () => seedVersion.costing?.leasePerBatchDay ?? null,
  );
  const [indirectPerBatchDay, setIndirectPerBatchDay] = useState<number | null>(
    () => seedVersion.costing?.indirectPerBatchDay ?? null,
  );
  const [otherPerBatchDay, setOtherPerBatchDay] = useState<number | null>(
    () => seedVersion.costing?.otherPerBatchDay ?? null,
  );

  // v85.0: per-scenario costing parameters — SWAP model. The costing
  // useStates above always hold the ACTIVE pill's parameters, so none of
  // the Costing cards had to learn about scenarios. Switching pills stashes
  // the outgoing pill's snapshot (Base → costBaseStash, a scenario → its
  // own `params`) and loads the incoming one into live state. costingPayload
  // reassembles the same blob whichever pill is showing, so flipping pills
  // never dirties the formula. costBaseStash is null while Base is showing.
  const [costBaseStash, setCostBaseStash] =
    useState<CostScenarioParams | null>(null);
  const liveCostParams = useMemo<CostScenarioParams>(
    () =>
      normCostParams({
        sources: costSourceByKey,
        manualCosts: manualCostByKey,
        setupDays,
        productionDays,
        cleaningDays,
        setupHours,
        productionHours,
        cleaningHours,
        setupLeaders,
        productionLeaders,
        cleaningLeaders,
        setupOperators,
        productionOperators,
        cleaningOperators,
        leaderRate,
        operatorRate,
        leaderTaxPct,
        operatorTaxPct,
        leaderWcPct,
        operatorWcPct,
        workingDaysPerMonth,
        overheadRent,
        overheadIndirect,
        overheadOther,
        leasePerBatchDay,
        indirectPerBatchDay,
        otherPerBatchDay,
        labTestingRm,
        labTestingFp,
      }),
    [
    costSourceByKey,
    manualCostByKey,
    setupDays,
    productionDays,
    cleaningDays,
    setupHours,
    productionHours,
    cleaningHours,
    setupLeaders,
    productionLeaders,
    cleaningLeaders,
    setupOperators,
    productionOperators,
    cleaningOperators,
    leaderRate,
    operatorRate,
    leaderTaxPct,
    operatorTaxPct,
    leaderWcPct,
    operatorWcPct,
    workingDaysPerMonth,
    overheadRent,
    overheadIndirect,
    overheadOther,
    leasePerBatchDay,
    indirectPerBatchDay,
    otherPerBatchDay,
    labTestingRm,
    labTestingFp,
    ],
  );
  function applyCostParams(p: CostScenarioParams) {
    setCostSourceByKey({ ...p.sources });
    setManualCostByKey({ ...p.manualCosts });
    setSetupDays(p.setupDays);
    setProductionDays(p.productionDays);
    setCleaningDays(p.cleaningDays);
    setSetupHours(p.setupHours);
    setProductionHours(p.productionHours);
    setCleaningHours(p.cleaningHours);
    setSetupLeaders(p.setupLeaders);
    setProductionLeaders(p.productionLeaders);
    setCleaningLeaders(p.cleaningLeaders);
    setSetupOperators(p.setupOperators);
    setProductionOperators(p.productionOperators);
    setCleaningOperators(p.cleaningOperators);
    setLeaderRate(p.leaderRate);
    setOperatorRate(p.operatorRate);
    setLeaderTaxPct(p.leaderTaxPct);
    setOperatorTaxPct(p.operatorTaxPct);
    setLeaderWcPct(p.leaderWcPct);
    setOperatorWcPct(p.operatorWcPct);
    setWorkingDaysPerMonth(p.workingDaysPerMonth);
    // Fresh copies — a pill's snapshot must never share an array with
    // the live state another pill is about to edit.
    setOverheadRent(p.overheadRent.map((x) => ({ ...x })));
    setOverheadIndirect(p.overheadIndirect.map((x) => ({ ...x })));
    setOverheadOther(p.overheadOther.map((x) => ({ ...x })));
    setLeasePerBatchDay(p.leasePerBatchDay);
    setIndirectPerBatchDay(p.indirectPerBatchDay);
    setOtherPerBatchDay(p.otherPerBatchDay);
    setLabTestingRm(p.labTestingRm ? p.labTestingRm.map((x) => ({ ...x })) : null);
    setLabTestingFp(p.labTestingFp ? p.labTestingFp.map((x) => ({ ...x })) : null);
  }
  /** Switch Costing pills (null = Base). `discardActive` skips saving the
   *  outgoing scenario — used when that scenario is being deleted. */
  function selectCostScenario(
    nextId: string | null,
    opts?: { discardActive?: boolean },
  ) {
    if (nextId === activeScenarioId) return;
    const cur = liveCostParams;
    let base = costBaseStash;
    if (activeScenarioId === null) {
      base = cur;
    } else if (!opts?.discardActive) {
      const leaving = activeScenarioId;
      setCostScenarios((prev) =>
        prev.map((s) => (s.id === leaving ? { ...s, params: cur } : s)),
      );
    }
    const next =
      nextId === null
        ? base
        : (costScenarios.find((s) => s.id === nextId)?.params ?? base);
    if (next) applyCostParams(next);
    setCostBaseStash(nextId === null ? null : base);
    setActiveScenarioId(nextId);
  }
  /** "+ Scenario": the new pill starts as a copy of the pill you're on,
   *  then diverges independently. */
  function addCostScenario(id: string, label: string) {
    const cur = liveCostParams;
    const leaving = activeScenarioId;
    if (leaving === null) setCostBaseStash(cur);
    setCostScenarios((prev) => [
      ...prev.map((s) => (s.id === leaving ? { ...s, params: cur } : s)),
      { id, name: `${label} ${prev.length + 1}`, qty: targetYieldUnits, params: cur },
    ]);
    setActiveScenarioId(id);
  }

  // v73: plant overhead comes from the shared reference tables, not constants.
  //
  // The three states above seed from lib/overheadCosting.ts, which is now a
  // FALLBACK. The live figures live in Supabase (sql/overhead_reference.sql),
  // banded by effective date so a rent step-up applies itself — no code edit,
  // nothing to diarise. Fetch them and swap in.
  //
  // ONLY WHERE THIS VERSION HAS NEVER SAVED ITS OWN ROWS. A saved formula owns
  // its overhead: it was costed against those figures and must still reproduce
  // them. Re-pricing somebody's saved version because a lease changed is the
  // exact thing the snapshot exists to prevent.
  //
  // The as-of date is the PRODUCTION date (current_date + quote_lead_days),
  // not today — see the note in the SQL. That is what the operator was doing
  // by hand when they picked the autumn rates in August.
  const usingPlantDefaults = useRef(!seedVersion.costing?.overheadRent);
  const [overheadMeta, setOverheadMeta] = useState<{
    asOf: string | null;
    attention: {
      label: string;
      status: string;
      daysLeft: number | null;
      camEstimated: boolean;
    }[];
    leasePerBatchDay: number | null;
    leaseBreakdown: LeaseBreakdownRow[] | null;
    indirectPerBatchDay: number | null;
    indirectBreakdown: IndirectBreakdownRow[] | null;
    otherPerBatchDay: number | null;
    otherBreakdown: OtherBreakdownRow[] | null;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // Department key, not calculator key. "gummy" was ambiguous: most bulk
        // PharmaCenter sells is PURCHASED, not made in Suite 400. This key means
        // specifically the manufacturing that happens in Suite 400.
        const res = await fetch("/api/overhead?line=gummy_manufacturing");
        const json = await res.json();
        // reason === "not_migrated" lands here too: tables absent on this
        // project, the constants on screen are already right, stay quiet.
        if (cancelled || !json?.ok) return;
        setOverheadMeta({
          asOf: json.asOf ?? null,
          attention: json.attention ?? [],
          // v73: the pool-model layer. For the gummy line a "run-day" IS a
          // batch-day: Suite 400 charged direct over 21 days of practical
          // capacity, warehouse/office x the line's margin share, production
          // support at the plant-wide per-production-day rate.
          leasePerBatchDay: json.lease?.perRunDay ?? null,
          leaseBreakdown: json.lease?.breakdown ?? null,
          indirectPerBatchDay: json.indirectPools?.perRunDay ?? null,
          indirectBreakdown: json.indirectPools?.breakdown ?? null,
          otherPerBatchDay: json.otherPools?.perRunDay ?? null,
          otherBreakdown: json.otherPools?.breakdown ?? null,
        });
        // Adopt-once: a version saved WITH rates keeps them; only nulls
        // (fresh versions, or versions saved before v73) take today's.
        if (json.lease?.perRunDay)
          setLeasePerBatchDay((v) => v ?? json.lease.perRunDay);
        if (json.indirectPools?.perRunDay)
          setIndirectPerBatchDay((v) => v ?? json.indirectPools.perRunDay);
        if (json.otherPools?.perRunDay)
          setOtherPerBatchDay((v) => v ?? json.otherPools.perRunDay);
        // v85.0: the setters above land on whichever pill is SHOWING;
        // the stashed Base and every scenario snapshot adopt the same
        // rates under the same null-only rule.
        const adoptPools = (p: CostScenarioParams): CostScenarioParams => ({
          ...p,
          leasePerBatchDay: p.leasePerBatchDay ?? json.lease?.perRunDay ?? null,
          indirectPerBatchDay:
            p.indirectPerBatchDay ?? json.indirectPools?.perRunDay ?? null,
          otherPerBatchDay:
            p.otherPerBatchDay ?? json.otherPools?.perRunDay ?? null,
        });
        setCostBaseStash((b) => (b ? adoptPools(b) : b));
        setCostScenarios((prev) =>
          prev.map((s) => (s.params ? { ...s, params: adoptPools(s.params) } : s)),
        );
        if (!usingPlantDefaults.current) return;
        // Flip the guard BEFORE setting state so a slow response cannot land
        // twice and overwrite an edit made in between.
        usingPlantDefaults.current = false;
        if (json.rent) setOverheadRent(json.rent);
        if (json.indirect) setOverheadIndirect(json.indirect);
        if (json.other) setOverheadOther(json.other);
        // v85.0: this version never saved overhead rows, so every pill's
        // lists are the same fallback constants — swap them all.
        const adoptLists = (p: CostScenarioParams): CostScenarioParams => ({
          ...p,
          overheadRent: json.rent ?? p.overheadRent,
          overheadIndirect: json.indirect ?? p.overheadIndirect,
          overheadOther: json.other ?? p.overheadOther,
        });
        setCostBaseStash((b) => (b ? adoptLists(b) : b));
        setCostScenarios((prev) =>
          prev.map((s) => (s.params ? { ...s, params: adoptLists(s.params) } : s)),
        );
      } catch {
        // Offline or the route is missing. The constants already rendered are
        // a complete answer — a costing sheet that cannot reach the network
        // should still cost.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  // Whole-shift rounding rule: fractions of .25 and up round up to an
  // additional shift; .24 and below round down.
  const roundDays = (x: number) =>
    // v84.5: keep the FRACTION when it's real work — a computed 4.37
    // shifts shows as 4.37 — and only snap UP to the next whole shift
    // when the fraction reaches .80 (4.85 → 5). Was whole-shifts-only
    // with >.24 rounding up.
    x <= 0
      ? 0
      : x - Math.floor(x) >= 0.8
        ? Math.ceil(x)
        : Math.round(x * 100) / 100;
  // v57.4: normalized costing blob — what Save writes and what the dirty
  // check compares. Default-source entries are dropped so an untouched
  // table stays clean.
  // v81: Supplement Facts panel state. Collapses to null when every
  // field is at its default so formulas saved before the Label tab
  // existed don't mount dirty (their seedCore reads labelPanel: null).
  const labelPanelPayload = useMemo<LabelPanelState | null>(() => {
    const isDefault =
      labelVariants.length === 0 &&
      labelBaseName === "1 Gummy" &&
      labelServingsPerContainer == null &&
      Object.keys(labelDvOverrides).length === 0 &&
      Object.keys(labelNameOverrides).length === 0 &&
      labelOtherIngredients == null &&
      labelNutrition.calories == null &&
      labelNutrition.carbsG == null &&
      labelNutrition.sugarsG == null &&
      labelNutrition.addedSugarsG == null &&
      labelNutrition.fiberG == null &&
      labelNutrition.sodiumMg == null &&
      labelAllergens.trim() === "" &&
      labelHiddenRows.length === 0;
    if (isDefault) return null;
    return {
      servingsPerContainer: labelServingsPerContainer,
      baseName: labelBaseName,
      variants: labelVariants,
      dvOverrides: labelDvOverrides,
      nameOverrides: labelNameOverrides,
      otherIngredients: labelOtherIngredients,
      nutrition: {
        calories: labelNutrition.calories,
        carbsG: labelNutrition.carbsG,
        sugarsG: labelNutrition.sugarsG,
        addedSugarsG: labelNutrition.addedSugarsG,
        fiberG: labelNutrition.fiberG,
        sodiumMg: labelNutrition.sodiumMg,
      },
      allergens: labelAllergens.trim() || null,
      hiddenRows: labelHiddenRows,
    };
  }, [
    labelVariants,
    labelBaseName,
    labelServingsPerContainer,
    labelDvOverrides,
    labelNameOverrides,
    labelOtherIngredients,
    labelNutrition,
    labelAllergens,
    labelHiddenRows,
  ]);

  const costingPayload = useMemo(() => {
    // v85.0: top-level parameter fields are ALWAYS the Base pill's (that's
    // what the server-side costingComputed / quote side reads), whichever
    // pill is showing; each scenario carries its own `params`. Literal key
    // order is unchanged from v84 — seedCore mirrors it.
    const bp =
      activeScenarioId === null
        ? liveCostParams
        : (costBaseStash ?? liveCostParams);
    return {
      dec: costingDec,
      sources: bp.sources,
      manualCosts: bp.manualCosts,
      setupDays: bp.setupDays,
      productionDays: bp.productionDays,
      cleaningDays: bp.cleaningDays,
      setupHours: bp.setupHours,
      productionHours: bp.productionHours,
      cleaningHours: bp.cleaningHours,
      setupLeaders: bp.setupLeaders,
      productionLeaders: bp.productionLeaders,
      cleaningLeaders: bp.cleaningLeaders,
      setupOperators: bp.setupOperators,
      productionOperators: bp.productionOperators,
      cleaningOperators: bp.cleaningOperators,
      leaderRate: bp.leaderRate,
      operatorRate: bp.operatorRate,
      leaderTaxPct: bp.leaderTaxPct,
      operatorTaxPct: bp.operatorTaxPct,
      leaderWcPct: bp.leaderWcPct,
      operatorWcPct: bp.operatorWcPct,
      monthlyOverhead,
      workingDaysPerMonth: bp.workingDaysPerMonth,
      overheadRent: bp.overheadRent,
      overheadIndirect: bp.overheadIndirect,
      overheadOther: bp.overheadOther,
      leasePerBatchDay: bp.leasePerBatchDay,
      indirectPerBatchDay: bp.indirectPerBatchDay,
      otherPerBatchDay: bp.otherPerBatchDay,
      laborDec,
      overheadDec,
      topDec,
      labTestingRm: bp.labTestingRm,
      labTestingFp: bp.labTestingFp,
      labDec,
      scenarios: costScenarios.map((s) =>
        s.id === activeScenarioId
          ? { id: s.id, name: s.name, qty: s.qty, params: liveCostParams }
          : normCostScenario(s, bp),
      ),
      baseName: costBaseName,
      labelPanel: labelPanelPayload,
    };
  }, [
    costingDec,
    liveCostParams,
    costBaseStash,
    activeScenarioId,
    monthlyOverhead,
    laborDec,
    overheadDec,
    topDec,
    labDec,
    costScenarios,
    costBaseName,
    labelPanelPayload,
  ]);

  // Loaded snapshot — used to compute whether version fields actually
  // changed vs. the currently-pinned version. This is what decides
  // whether Save writes a new version row.
  //
  // Important: we also hydrate the seed's processNotes with the defaults
  // (same as the useState init below) so opening a formula that has no
  // saved process notes doesn't immediately mark it dirty just because
  // the textarea now displays the default text.
  const loadedSnapshot = useMemo(
    () => {
      const hydratedProcessNotes: Partial<Record<BlendPhase, string>> = {
        ...(seedVersion.processNotes ?? {}),
      };
      (Object.keys(DEFAULT_PROCESS_NOTES) as BlendPhase[]).forEach((phase) => {
        if (!hydratedProcessNotes[phase]) {
          hydratedProcessNotes[phase] = DEFAULT_PROCESS_NOTES[phase];
        }
      });
      return JSON.stringify({
        ...seedVersion,
        processNotes: hydratedProcessNotes,
        labelClaims: seedVersion.labelClaims ?? [],
      });
    },
    // Snapshot is fixed once mounted; ignoring reactive drift.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Dirty flags derived from state.
  const identityDirty =
    name.trim() !== initialFormula.name ||
    (pcBkMode === "tbd"
      ? initialFormula.pcBkCode !== null
      : pcBkCode.trim() !== (initialFormula.pcBkCode ?? "")) ||
    shape !== initialFormula.shape ||
    (flavor.trim() || null) !== (initialFormula.flavor ?? null) ||
    // customerId is part of identity — Save must enable when the operator
    // changes the picked customer (or clears it) so it can flush the
    // change even if pickCustomer's inline PUT was skipped or failed.
    (customerId ?? null) !== (initialFormula.customerId ?? null) ||
    // v85.9: typing a customer name is an identity edit like any other —
    // without this Save stays greyed out and the text is silently lost.
    (customerNameManual.trim() || null) !==
      (initialFormula.customerNameManual ?? null);

  const versionDirty = useMemo(() => {
    // Build a version-shape blob and compare against the loaded snapshot.
    const current = {
      benchBatchG,
      batchKg,
      batchesPerDay,
      fixedLossKgPerDay,
      gummyPieceWeightG,
      wetCastPieceWeightG,
      targetYieldUnits,
      cfaBatchKg,
      yieldPct,
      ingredients,
      processNotes,
      labelClaims,
      costing: costingPayload,
    };
    try {
      const seed = JSON.parse(loadedSnapshot);
      const seedCore = {
        benchBatchG: seed.benchBatchG,
        batchKg: seed.batchKg,
        batchesPerDay: seed.batchesPerDay,
        fixedLossKgPerDay: seed.fixedLossKgPerDay,
        gummyPieceWeightG: seed.gummyPieceWeightG,
        // Seed may pre-date the wet cast field — fall back to the code
        // default so an untouched-since-load formula stays clean.
        wetCastPieceWeightG:
          seed.wetCastPieceWeightG ??
          FORMULA_VERSION_DEFAULTS.wetCastPieceWeightG,
        targetYieldUnits:
          seed.targetYieldUnits ?? FORMULA_VERSION_DEFAULTS.targetYieldUnits,
        cfaBatchKg: seed.cfaBatchKg ?? FORMULA_VERSION_DEFAULTS.cfaBatchKg,
        yieldPct: seed.yieldPct,
        ingredients: seed.ingredients,
        processNotes: seed.processNotes ?? {},
        labelClaims: seed.labelClaims ?? [],
        // Rebuild in the same literal key order as costingPayload so the
        // stringify comparison isn't tripped by jsonb key sorting.
        costing: seed.costing
          ? {
              dec: seed.costing.dec ?? 3,
              sources: seed.costing.sources ?? {},
              manualCosts: seed.costing.manualCosts ?? {},
              setupDays: seed.costing.setupDays || null,
              productionDays: seed.costing.productionDays || null,
              cleaningDays: seed.costing.cleaningDays || null,
              setupHours: seed.costing.setupHours || null,
              productionHours: seed.costing.productionHours || null,
              cleaningHours: seed.costing.cleaningHours || null,
              setupLeaders: seed.costing.setupLeaders || null,
              productionLeaders: seed.costing.productionLeaders || null,
              cleaningLeaders: seed.costing.cleaningLeaders || null,
              setupOperators: seed.costing.setupOperators || null,
              productionOperators: seed.costing.productionOperators || null,
              cleaningOperators: seed.costing.cleaningOperators || null,
              leaderRate: seed.costing.leaderRate || null,
              operatorRate: seed.costing.operatorRate || null,
              leaderTaxPct: seed.costing.leaderTaxPct || null,
              operatorTaxPct: seed.costing.operatorTaxPct || null,
              leaderWcPct: seed.costing.leaderWcPct || null,
              operatorWcPct: seed.costing.operatorWcPct || null,
              monthlyOverhead: seed.costing.monthlyOverhead || null,
              workingDaysPerMonth: seed.costing.workingDaysPerMonth || null,
              overheadRent: seed.costing.overheadRent ?? OVERHEAD_RENT_DEFAULTS_GUMMY,
              overheadIndirect:
                seed.costing.overheadIndirect ?? OVERHEAD_INDIRECT_DEFAULTS,
              overheadOther: seed.costing.overheadOther ?? OVERHEAD_OTHER_DEFAULTS,
              leasePerBatchDay: seed.costing.leasePerBatchDay ?? null,
              indirectPerBatchDay: seed.costing.indirectPerBatchDay ?? null,
              otherPerBatchDay: seed.costing.otherPerBatchDay ?? null,
              laborDec: seed.costing.laborDec ?? 2,
              overheadDec: seed.costing.overheadDec ?? 2,
              topDec: seed.costing.topDec ?? 4,
              labTestingRm: seed.costing.labTestingRm ?? null,
              labTestingFp: seed.costing.labTestingFp ?? null,
              labDec: seed.costing.labDec ?? 2,
              // v85.0: materialized exactly like the costScenarios seed.
              scenarios: (seed.costing.scenarios ?? []).map(
                (sc: CostScenarioP) =>
                  normCostScenario(sc, baseCostParamsFromCosting(seed.costing)),
              ),
              baseName: seed.costing.baseName ?? "Base",
              // Rebuilt in labelPanelPayload's literal key order, with
              // nutrition hydrated, so panels saved before v81.2 don't
              // mount dirty just because the new key exists.
              labelPanel: seed.costing.labelPanel
                ? {
                    servingsPerContainer:
                      seed.costing.labelPanel.servingsPerContainer ?? null,
                    baseName: seed.costing.labelPanel.baseName ?? "1 Gummy",
                    variants: seed.costing.labelPanel.variants ?? [],
                    dvOverrides: seed.costing.labelPanel.dvOverrides ?? {},
                    nameOverrides: seed.costing.labelPanel.nameOverrides ?? {},
                    otherIngredients:
                      seed.costing.labelPanel.otherIngredients ?? null,
                    nutrition: {
                      calories:
                        seed.costing.labelPanel.nutrition?.calories ?? null,
                      carbsG: seed.costing.labelPanel.nutrition?.carbsG ?? null,
                      sugarsG:
                        seed.costing.labelPanel.nutrition?.sugarsG ?? null,
                      addedSugarsG:
                        seed.costing.labelPanel.nutrition?.addedSugarsG ?? null,
                      fiberG: seed.costing.labelPanel.nutrition?.fiberG ?? null,
                      sodiumMg:
                        seed.costing.labelPanel.nutrition?.sodiumMg ?? null,
                    },
                    allergens: seed.costing.labelPanel.allergens ?? null,
                    hiddenRows: seed.costing.labelPanel.hiddenRows ?? [],
                  }
                : null,
            }
          : {
              dec: 3,
              sources: {},
              manualCosts: {},
              setupDays: null,
              productionDays: null,
              cleaningDays: null,
              setupHours: null,
              productionHours: null,
              cleaningHours: null,
              setupLeaders: null,
              productionLeaders: null,
              cleaningLeaders: null,
              setupOperators: null,
              productionOperators: null,
              cleaningOperators: null,
              leaderRate: null,
              operatorRate: null,
              leaderTaxPct: null,
              operatorTaxPct: null,
              leaderWcPct: null,
              operatorWcPct: null,
              monthlyOverhead: null,
              workingDaysPerMonth: null,
              overheadRent: OVERHEAD_RENT_DEFAULTS_GUMMY,
              overheadIndirect: OVERHEAD_INDIRECT_DEFAULTS,
              overheadOther: OVERHEAD_OTHER_DEFAULTS,
              leasePerBatchDay: null,
              indirectPerBatchDay: null,
              otherPerBatchDay: null,
              laborDec: 2,
              overheadDec: 2,
              topDec: 4,
              labTestingRm: null,
              labTestingFp: null,
              labDec: 2,
              scenarios: [],
              baseName: "Base",
              labelPanel: null,
            },
      };
      return JSON.stringify(current) !== JSON.stringify(seedCore);
    } catch {
      return true;
    }
  }, [
    benchBatchG,
    batchKg,
    batchesPerDay,
    fixedLossKgPerDay,
    gummyPieceWeightG,
    wetCastPieceWeightG,
    targetYieldUnits,
    cfaBatchKg,
    yieldPct,
    ingredients,
    processNotes,
    labelClaims,
    costingPayload,
    loadedSnapshot,
  ]);

  const anyDirty = identityDirty || versionDirty;

  // Warn on tab close if unsaved. Standard beforeunload.
  useEffect(() => {
    if (!anyDirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [anyDirty]);

  // -- Tabs -------------------------------------------------------------------
  const [tab, setTab] = useState<Tab>("bench");

  // Pre-cook blend section unit — lifted from BlendSectionCard so the
  // Cooked card's "Primary Blend Carry Over" subsection can mirror the
  // unit currently shown on the Pre-cook card. When the operator changes
  // the Pre-cook card's Grams/Milligrams/Micrograms picker, the carry-over
  // rows update automatically. The Cooked card keeps its own local
  // sectionUnit state for its Secondary/Final subsections.
  const [preCookUnit, setPreCookUnit] = useState<LabelClaimUnit>("g");

  // -- Raw material lookup (for cost math) ------------------------------------
  const rmById = useMemo(() => {
    const m = new Map<string, RawMaterialOption>();
    for (const r of rawMaterials) m.set(r.id, r);
    return m;
  }, [rawMaterials]);

  const costLookup = useMemo(
    () =>
      (rawMaterialId: string): RawMaterialCostLookup | null => {
        const r = rmById.get(rawMaterialId);
        if (!r) return null;
        return { costPerKg: r.defaultCostPerKg, solids: r.defaultSolids };
      },
    [rmById],
  );

  // -- Derived math -----------------------------------------------------------
  // Legacy `totalPct` (sum of pctInFinished across rows) was removed —
  // Bench Top now shows blend-phase totals + % of bench batch instead of
  // the old ingredients-total percentage.

  const benchGrams = useMemo(
    () => ingredientGramsForBench({ ingredients, benchBatchG }),
    [ingredients, benchBatchG],
  );
  const benchGramById = useMemo(() => {
    const m = new Map<string, number>();
    benchGrams.forEach((row) => m.set(row.id, row.grams));
    return m;
  }, [benchGrams]);

  const scaleKg = useMemo(
    () => ingredientKgForScaleUp({ ingredients, batchKg }),
    [ingredients, batchKg],
  );
  const scaleKgById = useMemo(() => {
    const m = new Map<string, number>();
    scaleKg.forEach((row) => m.set(row.id, row.kg));
    return m;
  }, [scaleKg]);

  const cost = useMemo(
    () =>
      computeMaterialCostPerGummy(
        {
          ingredients,
          gummyPieceWeightG,
          yieldPct,
          batchKg,
          batchesPerDay,
          fixedLossKgPerDay,
          benchBatchG,
        },
        costLookup,
      ),
    [
      ingredients,
      benchBatchG,
      gummyPieceWeightG,
      yieldPct,
      batchKg,
      batchesPerDay,
      fixedLossKgPerDay,
      costLookup,
    ],
  );

  // -- Product Code typeahead ------------------------------------------------
  // Filter is case-insensitive across fpCode + name. Empty query returns [].
  // Capped at 8 results to keep the dropdown compact.
  const pcBkResults = useMemo(() => {
    const q = pcBkSearch.trim().toLowerCase();
    if (!q) return [];
    return pcBkProducts
      .filter(
        (p) =>
          p.fpCode.toLowerCase().includes(q) ||
          p.name.toLowerCase().includes(q),
      )
      .slice(0, 8);
  }, [pcBkSearch, pcBkProducts]);

  // Resolve the currently-picked product record (if any) so the collapsed
  // pill can render "PC-BK-247 · Product Name".
  const pickedPcBkProduct = useMemo(
    () => pcBkProducts.find((p) => p.fpCode === pcBkCode) ?? null,
    [pcBkCode, pcBkProducts],
  );

  function pickPcBkProduct(p: PcBkProductOption) {
    setPcBkCode(p.fpCode);
    setPcBkEditing(false);
    setPcBkSearch("");
    // Auto-fill Name if it's blank or still the default. Don't clobber a
    // rep-typed override.
    if (!name.trim() || name === "Untitled gummy") {
      setName(p.name);
    }
  }

  // -- Customer picker: hydrate + search -------------------------------------
  // Hydrate the display name / ship-to whenever we hold a customerId but
  // haven't resolved the customer row yet. Mirrors /start's approach —
  // one maybeSingle() to fetch the paired display fields off the row.
  useEffect(() => {
    if (!customerId || customerName) return;
    const sb = getBrowserClient();
    if (!sb) return;
    let cancelled = false;
    sb.from("customers")
      .select("id, name, default_ship_to")
      .eq("id", customerId)
      .maybeSingle()
      .then(({ data }) => {
        if (cancelled || !data) return;
        setCustomerName(data.name);
        setCustomerShipTo(data.default_ship_to);
      });
    return () => {
      cancelled = true;
    };
  }, [customerId, customerName]);

  // Debounced customer search — same shape as /start's customer effect
  // (180ms setTimeout, active-only rows, name ilike, capped at 50).
  useEffect(() => {
    const sb = getBrowserClient();
    if (!sb) return;
    const term = customerSearch.trim();
    if (term.length === 0) {
      setCustomerResults([]);
      return;
    }
    const handle = setTimeout(async () => {
      const { data } = await sb
        .from("customers")
        .select("id, name, default_ship_to")
        .eq("active", true)
        .ilike("name", `%${term}%`)
        .order("name")
        .limit(50);
      setCustomerResults((data ?? []) as CustomerRow[]);
    }, 180);
    return () => clearTimeout(handle);
  }, [customerSearch]);

  // Pick + save a customer. Fires an immediate identity PUT (same pattern
  // as name / pcBkCode / shape / flavor saves) so the FK persists without
  // waiting for the operator to hit the top Save button.
  async function pickCustomer(c: CustomerRow) {
    setCustomerId(c.id);
    // v85.9: the real thing wins — the route does the same server-side.
    setCustomerNameManual("");
    setCustomerName(c.name);
    setCustomerShipTo(c.default_ship_to);
    setEditingCustomer(false);
    setCustomerSearch("");
    setCustomerResults([]);
    // Fire the PUT — pass only the customerId so we don't accidentally
    // stomp on other identity fields the operator may be editing.
    try {
      await fetch(`/api/formulas/${initialFormula.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ customerId: c.id }),
      });
      // Refresh audit so the "customer" identity diff appears immediately.
      refetchAudit();
    } catch {
      // Silent — the top Save button will retry the PUT if this fails.
    }
  }

  // Clear the picked customer + write the null through immediately.
  async function clearCustomer() {
    setCustomerId(null);
    setCustomerName(null);
    setCustomerShipTo(null);
    setEditingCustomer(true);
    try {
      await fetch(`/api/formulas/${initialFormula.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ customerId: null }),
      });
      refetchAudit();
    } catch {
      // Silent — see pickCustomer.
    }
  }

  // -- Audit timeline --------------------------------------------------------
  const [auditEvents, setAuditEvents] = useState<GummyFormulaAuditRecord[]>([]);
  const [auditLoading, setAuditLoading] = useState(true);

  async function refetchAudit() {
    setAuditLoading(true);
    try {
      const res = await fetch(`/api/formulas/${initialFormula.id}/audit`, {
        headers: { accept: "application/json" },
      });
      const json = await res.json();
      if (res.ok && json.ok) {
        setAuditEvents(Array.isArray(json.events) ? json.events : []);
      }
    } catch {
      // Silent — timeline is auxiliary; a failure shouldn't disrupt the editor.
    } finally {
      setAuditLoading(false);
    }
  }

  // Fetch once on mount.
  useEffect(() => {
    refetchAudit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // -- Notes (user-authored, read + append only) -----------------------------
  const [notes, setNotes] = useState<GummyFormulaNote[]>([]);
  const [notesLoading, setNotesLoading] = useState(true);
  const [noteDraft, setNoteDraft] = useState("");
  const [submittingNote, setSubmittingNote] = useState(false);

  async function refetchNotes() {
    setNotesLoading(true);
    try {
      const res = await fetch(`/api/formulas/${initialFormula.id}/notes`, {
        headers: { accept: "application/json" },
      });
      const json = await res.json();
      if (res.ok && json.ok) {
        setNotes(Array.isArray(json.notes) ? json.notes : []);
      }
    } catch {
      // Silent — notes are auxiliary; a failure shouldn't disrupt the editor.
    } finally {
      setNotesLoading(false);
    }
  }

  async function submitNote() {
    const body = noteDraft.trim();
    if (!body || submittingNote) return;
    setSubmittingNote(true);
    try {
      const res = await fetch(`/api/formulas/${initialFormula.id}/notes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body }),
      });
      const json = await res.json();
      if (res.ok && json.ok) {
        setNoteDraft("");
        refetchNotes();
      }
    } catch {
      // Silent — the user can retry.
    } finally {
      setSubmittingNote(false);
    }
  }

  // Fetch once on mount.
  useEffect(() => {
    refetchNotes();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Edit an existing note (author-only). Returns true on success so the
  // NoteRow can drop out of edit mode; false on failure so it can display
  // a retry affordance.
  async function editNote(noteId: string, body: string): Promise<boolean> {
    const trimmed = body.trim();
    if (!trimmed) return false;
    try {
      const res = await fetch(
        `/api/formulas/${initialFormula.id}/notes/${noteId}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ body: trimmed }),
        },
      );
      const json = await res.json();
      if (res.ok && json.ok) {
        // Optimistic in-place update so the timeline doesn't jump.
        setNotes((prev) =>
          prev.map((n) => (n.id === noteId ? { ...n, body: trimmed } : n)),
        );
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  // Delete an author's own note. Confirmation lives in the row component.
  async function deleteNote(noteId: string): Promise<boolean> {
    try {
      const res = await fetch(
        `/api/formulas/${initialFormula.id}/notes/${noteId}`,
        { method: "DELETE" },
      );
      const json = await res.json();
      if (res.ok && json.ok) {
        setNotes((prev) => prev.filter((n) => n.id !== noteId));
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  // -- Print / Save PDF -------------------------------------------------------
  // When the operator clicks Print we (a) flip a state flag that forces all
  // tabs, notes, and audit to render at once, (b) call window.print() on the
  // next paint, then (c) revert. CSS below hides interactive chrome (buttons,
  // tabs, chevrons) so the print output reads like a spec sheet.
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    if (!printing) return;
    // v72: the browser's "Save as PDF" filename comes from document.title.
    // Swap in "<product code> - <name> - <tab>" for the duration of the
    // print so saved sheets are self-identifying; restore after.
    const prevTitle = document.title;
    const tabName =
      tab === "scale"
        ? "Scale Up"
        : tab === "cost"
          ? "Costing"
          : tab === "label"
            ? "Supplement Facts"
            : "Bench Top";
    document.title = [
      initialFormula.pcBkCode ?? "TBD",
      (name || "Formula").trim(),
      tabName,
    ].join(" - ");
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

  // -- Save -------------------------------------------------------------------
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<
    | { kind: "ok"; text: string }
    | { kind: "err"; text: string }
    | null
  >(null);

  // v54: the save body is extracted so the Issue button can reuse it
  // (save-if-dirty, then stamp). Returns false when any step failed —
  // the failing step has already set saveStatus.
  async function performSave(): Promise<boolean> {
    {
      // 1. Identity PUT (if identity dirty).
      if (identityDirty) {
        const res = await fetch(`/api/formulas/${initialFormula.id}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: name.trim(),
            pcBkCode: pcBkMode === "tbd" ? null : pcBkCode.trim() || null,
            // v85.9: the route nulls this whenever a real customer is
            // bound, so the two can never disagree.
            customerNameManual: customerNameManual.trim() || null,
            shape,
            flavor: flavor.trim() || null,
            customerId: customerId ?? null,
          }),
        });
        const json = await res.json();
        if (!res.ok || !json.ok) {
          setSaveStatus({
            kind: "err",
            text: json.error || `identity_save_failed_${res.status}`,
          });
          return false;
        }
      }
      // 2. Version POST (if version dirty).
      if (versionDirty) {
        const res = await fetch(
          `/api/formulas/${initialFormula.id}/versions`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              benchBatchG,
              batchKg,
              batchesPerDay,
              fixedLossKgPerDay,
              gummyPieceWeightG,
              wetCastPieceWeightG,
              targetYieldUnits,
              cfaBatchKg,
              yieldPct,
              ingredients,
              processNotes,
              labelClaims,
              costing: costingPayload,
              notes: versionNotes.trim() || null,
            }),
          },
        );
        const json = await res.json();
        if (!res.ok || !json.ok) {
          setSaveStatus({
            kind: "err",
            text: json.error || `version_save_failed_${res.status}`,
          });
          return false;
        }
      }
      setSaveStatus({ kind: "ok", text: "Saved" });
      // Server-render is now stale — refresh so the loaded snapshot
      // resets and dirty flags clear. Also refetch the audit log so the
      // new event appears at the top of the timeline immediately.
      router.refresh();
      refetchAudit();
      return true;
    }
  }

  async function handleSave() {
    setSaving(true);
    setSaveStatus(null);
    try {
      await performSave();
    } catch (err) {
      setSaveStatus({
        kind: "err",
        text: err instanceof Error ? err.message : "save_failed",
      });
    } finally {
      setSaving(false);
    }
  }

  // v54: Issue — save any dirty edits first, then stamp the current
  // revision with the next official version number.
  const [issuing, setIssuing] = useState(false);
  async function handleIssue() {
    setIssuing(true);
    setSaveStatus(null);
    try {
      if (anyDirty) {
        const ok = await performSave();
        if (!ok) return;
      }
      const res = await fetch(`/api/formulas/${initialFormula.id}/issue`, {
        method: "POST",
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        setSaveStatus({
          kind: "err",
          text: json.error || `issue_failed_${res.status}`,
        });
        return;
      }
      setSaveStatus({ kind: "ok", text: `Issued v${json.issue.issueNum}` });
      router.refresh();
      refetchAudit();
    } catch (err) {
      setSaveStatus({
        kind: "err",
        text: err instanceof Error ? err.message : "issue_failed",
      });
    } finally {
      setIssuing(false);
    }
  }

  // -- Row helpers ------------------------------------------------------------
  function updateRow(id: string, patch: Partial<GummyFormulaIngredient>) {
    setIngredients((prev) =>
      prev.map((r) => (r.id === id ? { ...r, ...patch } : r)),
    );
    // Cross-sync: if grams changes on a claim-sourced row, back-solve
    // the linked label claim's overagePct so the Label Claims section
    // reflects the same overage the operator just dialed on the row.
    //   overagePct = (grams / baseG - 1) × 100
    // The reverse (overagePct edit → row grams) is handled in
    // updateLabelClaim. This closes the two-way loop so either surface
    // — Label Claim or Secondary Blend — can drive the same underlying
    // per-piece dose.
    if (patch.grams !== undefined) {
      // We need the row's sourceLabelClaimId to find the linked claim.
      // Read from the current (pre-patch) list — sourceLabelClaimId is
      // never patched here.
      const row = ingredients.find((r) => r.id === id);
      if (row && row.sourceLabelClaimId) {
        const claim = labelClaims.find(
          (c) => c.id === row.sourceLabelClaimId,
        );
        if (claim) {
          const baseG = claimBaseGramsForBench(
            claim,
            benchBatchG ?? 0,
            wetCastPieceWeightG ?? 0,
            gummyPieceWeightG ?? 0,
          );
          if (baseG > 0) {
            const nextGrams = Number(patch.grams) || 0;
            // 3-decimal % precision — the LabelClaim column shows the
            // overage input at 1 decimal step but we store more so
            // grams round-trips cleanly without display jitter.
            const nextOverage =
              Math.round((nextGrams / baseG - 1) * 100 * 1000) / 1000;
            if ((claim.overagePct ?? 0) !== nextOverage) {
              setLabelClaims((prev) =>
                prev.map((c) =>
                  c.id === claim.id ? { ...c, overagePct: nextOverage } : c,
                ),
              );
            }
          }
        }
      }
    }
  }
  function addRow() {
    setIngredients((prev) => [...prev, emptyIngredient()]);
  }
  function addRowForPhase(phase: BlendPhase) {
    setIngredients((prev) => [
      ...prev,
      { ...emptyIngredient(), blendPhase: phase, grams: 0 },
    ]);
  }
  function addSolutionForPhase(phase: BlendPhase) {
    setIngredients((prev) => [
      ...prev,
      { ...emptySolutionIngredient(), blendPhase: phase },
    ]);
  }
  function addSavedSolutionForPhase(phase: BlendPhase, s: SavedSolution) {
    setIngredients((prev) => [
      ...prev,
      ingredientFromSavedSolution(s, phase),
    ]);
  }
  // v85.1: retire a library entry. Admin-only in the UI and re-checked by
  // the route — everyday formulators save solutions, admins prune them.
  // The row is deactivated, not destroyed, and formulas already using the
  // solution are untouched: their components were COPIED in when the row
  // was added (ingredientFromSavedSolution), so nothing here reaches them.
  async function removeSolutionFromLibrary(
    s: SavedSolution,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      const res = await fetch(`/api/solutions?id=${encodeURIComponent(s.id)}`, {
        method: "DELETE",
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        return { ok: false, error: json.error || `remove_failed_${res.status}` };
      }
      setSavedSolutions((prev) => prev.filter((p) => p.id !== s.id));
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "network_error",
      };
    }
  }
  // Persist a solution row's current name + components back to the
  // library. Upserts by name — a second save with the same name
  // overwrites the components. Returns the saved solution so the caller
  // can flash a success message.
  async function saveSolutionToLibrary(
    row: GummyFormulaIngredient,
  ): Promise<{ ok: true; solution: SavedSolution } | { ok: false; error: string }> {
    const name = (row.customName ?? "").trim();
    if (!name) return { ok: false, error: "Solution needs a name before saving." };
    const components = row.solutionComponents ?? [];
    if (components.length === 0) {
      return { ok: false, error: "Add at least one component before saving." };
    }
    try {
      const res = await fetch("/api/solutions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, components }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        return { ok: false, error: json?.error || `save_failed_${res.status}` };
      }
      // Merge into local list (upsert by id).
      setSavedSolutions((prev) => {
        const idx = prev.findIndex((p) => p.id === json.solution.id);
        if (idx === -1) {
          return [...prev, json.solution].sort((a, b) =>
            a.name.localeCompare(b.name),
          );
        }
        const next = [...prev];
        next[idx] = json.solution;
        return next;
      });
      return { ok: true, solution: json.solution as SavedSolution };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "save_failed",
      };
    }
  }
  function removeRow(id: string) {
    // Removing the last-ever ingredient row would leave the shared table
    // stuck, so keep at least one row unless there are phase-scoped rows
    // to fall back on.
    setIngredients((prev) => {
      if (prev.length <= 1) return prev;
      return prev.filter((r) => r.id !== id);
    });
  }
  // Drag-and-drop row reorder. Fired by BlendSectionCard when the operator
  // drops one blend row onto another. No-ops when the two rows are in
  // different phases (drag from Primary Blend, drop on Secondary Blend
  // isn't a supported gesture — the operator would have to explicitly move
  // the row's phase first). See reorderIngredientsInPhase for the
  // rebuild-in-place logic.
  function reorderRow(fromId: string, toId: string) {
    if (fromId === toId) return;
    setIngredients((prev) => {
      const fromRow = prev.find((r) => r.id === fromId);
      const toRow = prev.find((r) => r.id === toId);
      if (!fromRow || !toRow) return prev;
      // Ingredient rows without a blendPhase (legacy or unassigned) live
      // in the shared bottom table which doesn't render a drag handle,
      // so drag events can't reach us with a null phase — but bail
      // defensively so the strict BlendPhase type below holds.
      if (!fromRow.blendPhase || !toRow.blendPhase) return prev;
      if (fromRow.blendPhase !== toRow.blendPhase) return prev;
      return reorderIngredientsInPhase(prev, fromRow.blendPhase, fromId, toId);
    });
  }

  // Label-claim → Secondary Blend auto-sync (identity-only). Keeps the
  // cooked-phase rows in lock-step with the current labelClaims list:
  //   - For each claim, ensure exactly one ingredient row exists with
  //     sourceLabelClaimId === claim.id and blendPhase === "cooked". If
  //     missing, INSERT it at the end of the cooked-phase run with
  //     grams = 0 (operator fills it in). The row's
  //     rawMaterialId/rawMaterialFpCode/customName mirror the claim's
  //     identity.
  //   - For each existing cooked row with sourceLabelClaimId set:
  //       * If the claim still exists, REFRESH the identity fields from
  //         the claim (name / rawMaterialId). GRAMS IS NOT TOUCHED —
  //         the operator owns it. overagePct is no longer used and is
  //         intentionally left alone (any legacy value stays on the row
  //         but the UI reads/writes only `grams`).
  //       * If the claim is gone, REMOVE the row.
  //   - Cooked rows WITHOUT sourceLabelClaimId are untouched (hand-authored).
  //
  // Idempotent — the functional setState returns `prev` unchanged when
  // nothing changed so React doesn't re-render in a loop. The compare
  // set excludes `grams` and `overagePct` for claim-sourced rows so
  // typing a new gram value doesn't trip this effect into a fight.
  useEffect(() => {
    setIngredients((prev) => {
      const claimById = new Map<string, LabelClaim>();
      for (const c of labelClaims) claimById.set(c.id, c);
      // v83: each claim declares which blend its active is weighed into
      // — "cooked" (Secondary, the default) or "pre-cook".
      const phaseFor = (c: LabelClaim): BlendPhase =>
        c.blendPhase === "pre-cook" ? "pre-cook" : "cooked";
      // Walk once, transforming existing rows with sourceLabelClaimId in
      // place (removing when the claim is gone) and tracking which claim
      // ids already have a row so we can append missing ones after the
      // last cooked row.
      const seenClaimIds = new Set<string>();
      const transformed: (GummyFormulaIngredient | null)[] = prev.map((r) => {
        if (r.sourceLabelClaimId == null) return r;
        const claim = claimById.get(r.sourceLabelClaimId);
        if (!claim) return null; // claim removed → drop row
        seenClaimIds.add(claim.id);
        const nextRow: GummyFormulaIngredient = {
          ...r,
          rawMaterialId: claim.rawMaterialId,
          rawMaterialFpCode: claim.rawMaterialFpCode ?? null,
          customName: claim.customName ?? null,
          blendPhase: phaseFor(claim),
          // grams intentionally NOT overwritten — operator owns it.
          // overagePct intentionally NOT overwritten — no longer read.
        };
        return nextRow;
      });
      // Filter out removed rows.
      const kept = transformed.filter(
        (r): r is GummyFormulaIngredient => r !== null,
      );
      // Determine which claims need a fresh row appended.
      const missingClaims = labelClaims.filter(
        (c) => !seenClaimIds.has(c.id),
      );
      let next: GummyFormulaIngredient[];
      if (missingClaims.length === 0) {
        next = kept;
      } else {
        // Insert new rows at the end of THEIR phase's run ("cooked" for
        // secondary-blend actives, "pre-cook" for pre-cook ones). If a
        // phase has no rows yet, its newcomers append at the end of the
        // whole list.
        const makeRow = (c: LabelClaim): GummyFormulaIngredient => ({
          id: `ing_${Math.random().toString(36).slice(2, 10)}`,
          rawMaterialId: c.rawMaterialId,
          rawMaterialFpCode: c.rawMaterialFpCode ?? null,
          customName: c.customName ?? null,
          pctInFinished: 0,
          // Seed grams at the claim baseline scaled by the claim's
          // current overagePct so the row lands ready-to-formulate at
          // the same overage the reg-affairs team dialed into the
          // Label Claim. The operator can then either
          // (a) type an overage % which back-solves a new grams, or
          // (b) type a new grams which re-derives the overage %.
          // The baseline snapshot uses the current bench batch + wet
          // cast piece weight; if either changes later, the
          // operator's grams is preserved and the overage display
          // updates to reflect the new baseline.
          grams:
            claimBaseGramsForBench(
              c,
              benchBatchG,
              wetCastPieceWeightG,
              gummyPieceWeightG,
            ) *
            (1 + (Number.isFinite(c.overagePct) ? (c.overagePct as number) : 0) / 100),
          blendPhase: phaseFor(c),
          costPerKgOverride: null,
          solidsOverride: null,
          notes: null,
          sourceLabelClaimId: c.id,
        });
        next = kept;
        for (const phase of ["pre-cook", "cooked"] as BlendPhase[]) {
          const claimsForPhase = missingClaims.filter(
            (c) => phaseFor(c) === phase,
          );
          if (claimsForPhase.length === 0) continue;
          let lastIdx = -1;
          for (let i = 0; i < next.length; i++) {
            if (next[i].blendPhase === phase) lastIdx = i;
          }
          const newRows = claimsForPhase.map(makeRow);
          next =
            lastIdx === -1
              ? [...next, ...newRows]
              : [
                  ...next.slice(0, lastIdx + 1),
                  ...newRows,
                  ...next.slice(lastIdx + 1),
                ];
        }
      }
      // v71: mirror the CLAIM ORDER onto the claim-sourced cooked rows —
      // dragging actives into a new order on Label Claims rearranges the
      // linked Secondary Blend rows to match. The linked rows keep their
      // SLOTS in the overall ingredient list (only the subset is
      // rearranged), so hand-authored rows never move.
      const claimOrder = new Map<string, number>();
      labelClaims.forEach((c, i) => claimOrder.set(c.id, i));
      // v83: mirror order WITHIN each phase separately — swapping rows
      // across phase runs would drag a pre-cook active's slot into the
      // secondary run (and vice versa).
      for (const phase of ["pre-cook", "cooked"] as BlendPhase[]) {
        const slotIdxs: number[] = [];
        next.forEach((r, i) => {
          if (
            r.sourceLabelClaimId &&
            claimOrder.has(r.sourceLabelClaimId) &&
            r.blendPhase === phase
          )
            slotIdxs.push(i);
        });
        if (slotIdxs.length > 1) {
          const sortedRows = slotIdxs
            .map((i) => next[i])
            .sort(
              (a, b) =>
                (claimOrder.get(a.sourceLabelClaimId as string) ?? 0) -
                (claimOrder.get(b.sourceLabelClaimId as string) ?? 0),
            );
          const rearranged = [...next];
          slotIdxs.forEach((slot, k) => {
            rearranged[slot] = sortedRows[k];
          });
          next = rearranged;
        }
      }
      // Compare-then-set — bail out with `prev` if the effect produced
      // an identical array so React doesn't re-render / re-fire this
      // effect (prevents render loops when nothing actually changed).
      // Grams + overagePct are EXCLUDED from the claim-sourced compare
      // because this effect doesn't touch them anymore — leaving them
      // in would flag every operator-driven grams edit as a diff and
      // fight the input.
      if (next.length !== prev.length) return next;
      for (let i = 0; i < next.length; i++) {
        const a = next[i];
        const b = prev[i];
        if (a === b) continue;
        const claimSourced =
          (a.sourceLabelClaimId ?? null) !== null ||
          (b.sourceLabelClaimId ?? null) !== null;
        // Identity-only comparison for claim-sourced rows.
        if (
          a.id !== b.id ||
          a.rawMaterialId !== b.rawMaterialId ||
          (a.rawMaterialFpCode ?? null) !== (b.rawMaterialFpCode ?? null) ||
          (a.customName ?? null) !== (b.customName ?? null) ||
          a.blendPhase !== b.blendPhase ||
          (a.sourceLabelClaimId ?? null) !== (b.sourceLabelClaimId ?? null) ||
          // Non-claim rows still compare grams so a hand-authored row
          // reference change (e.g. after a splice) is caught.
          (!claimSourced && (a.grams ?? null) !== (b.grams ?? null))
        ) {
          return next;
        }
      }
      return prev;
    });
    // Only labelClaims drives this effect now — grams derivation used
    // to depend on benchBatchG + gummyPieceWeightG, but with grams
    // manual the sync no longer reads them.
  }, [labelClaims]);

  // Group ingredients by blendPhase for the sectioned bench-top view. Rows
  // without a phase (legacy or explicitly unassigned) stay in the shared
  // table at the bottom.
  const phaseIngredients = useMemo(() => {
    const groups: Record<BlendPhase, GummyFormulaIngredient[]> = {
      "pre-cook": [],
      cooking: [],
      cooked: [],
      secondary: [],
      final: [],
    };
    const unassigned: GummyFormulaIngredient[] = [];
    for (const row of ingredients) {
      if (row.blendPhase && groups[row.blendPhase]) {
        groups[row.blendPhase].push(row);
      } else {
        unassigned.push(row);
      }
    }
    return { groups, unassigned };
  }, [ingredients]);

  // v53: shared scale-up model — every derived number the scale-up
  // header cards show comes from this one computation (see
  // computeScaleUpModel). Cheap to recompute per render.
  const scaleUp = computeScaleUpModel({
    groups: phaseIngredients.groups,
    benchBatchG,
    batchKg,
    cfaBatchKg,
  });
  const scaleUpGummiesOf = (kg: number) =>
    wetCastPieceWeightG > 0 ? (kg * 1000) / wetCastPieceWeightG : 0;
  // Daily Yield: CFA kg/day (batches/day × finished cooked mass per
  // batch) minus the fixed daily loss, ÷ cast weight (wet).
  const scaleUpDailyYield =
    wetCastPieceWeightG > 0
      ? (Math.max(0, scaleUp.cfaKgPerBatch * batchesPerDay - fixedLossKgPerDay) *
          1000) /
        wetCastPieceWeightG
      : 0;
  // Batch QTYs: Target Yield ÷ gummies per batch (fractional, 2 dp).
  const fmtQtyBatches = (perBatch: number) =>
    perBatch > 0
      ? (targetYieldUnits / perBatch).toLocaleString("en-US", {
          maximumFractionDigits: 2,
        })
      : "0";
  // v69: the yield the COSTING tab runs against. The active scenario's
  // quantity overrides the Scale-up Target Yield so every downstream
  // figure (material QTYs, shifts, overhead allocation, per-gummy costs)
  // re-derives for the what-if run. Scale-up itself is untouched.
  const costYieldUnits = activeScenarioId
    ? (costScenarios.find((s) => s.id === activeScenarioId)?.qty ??
      targetYieldUnits)
    : targetYieldUnits;
  // v57.6: shared costing model — the Costing table AND the top card's
  // Material cost / gummy readout both read from this single computation
  // (dedup ingredient entries, solutions expanded, Water merged; QTYs
  // scaled by the batch counts; costs resolved per selected source).
  const costingModel = (() => {
    // v85.2: material QTYs now carry the process loss. Until now this
    // table costed a perfect run — every kg deposited became a saleable
    // gummy — while the SAME screen's Scale up tab told the operator the
    // line yields (300 kg - 20 kg) / 300 kg a day. Labor felt that loss
    // (it stretches Production shifts via Daily Yield) and materials did
    // not, so a wasteful process looked cheap on the biggest cost line.
    //
    // The factor is the Effective daily yield already shown on Scale up —
    // deliberately the same number from the same inputs (batchKg x
    // batchesPerDay - fixedLossKgPerDay), so the operator can tie the two
    // screens together rather than wondering which loss is which. Zero
    // fixed loss = factor 1 = v85.1 behaviour exactly.
    //
    // It divides the BATCH COUNT, not the per-batch recipe: you run more
    // batches to ship the target, you don't overcharge each batch.
    const dailyKg = Math.max(0.0001, batchKg * batchesPerDay);
    const materialYieldFactor = Math.min(
      1,
      Math.max(0.0001, (dailyKg - fixedLossKgPerDay) / dailyKg),
    );
    const qtyPrimaryBatches =
      scaleUpGummiesOf(scaleUp.carryKg) > 0
        ? costYieldUnits / scaleUpGummiesOf(scaleUp.carryKg) / materialYieldFactor
        : 0;
    const qtyCfaBatches =
      scaleUpGummiesOf(scaleUp.grandCfaKg) > 0
        ? costYieldUnits / scaleUpGummiesOf(scaleUp.grandCfaKg) / materialYieldFactor
        : 0;
    const preKgOf = (grams: number) =>
      scaleUp.totalPrimaryG > 0 ? (grams * batchKg) / scaleUp.totalPrimaryG : 0;
    const cfaKgOf = (grams: number) =>
      scaleUp.carryNetG > 0 ? (grams * cfaBatchKg) / scaleUp.carryNetG : 0;
    type CostEntry = {
      key: string;
      fpCode: string | null;
      name: string;
      category: string | null;
      preKg: number;
      cfaKg: number;
      /** $/kg from the app's raw-materials catalog (Cost Source
       *  = "App"). Null when the ingredient has no curated cost. */
      appCostPerKg: number | null;
      /** v57: Fishbowl costs from the nightly sync. */
      inventoryCostPerKg: number | null;
      lastOrderCostPerKg: number | null;
      /** v57.1: source UOM the cost was converted from (non-kg
       *  → show the conversion indicator). */
      inventoryCostUom: string | null;
      lastOrderCostUom: string | null;
    };
    const byKey = new Map<string, CostEntry>();
    const order: string[] = [];
    const accumulate = (
      rawMaterialId: string | null,
      fpCodeIn: string | null,
      nameIn: string,
      col: "pre" | "cfa",
      kg: number,
    ) => {
      const rm = rawMaterialId ? rmById.get(rawMaterialId) : null;
      const name = (nameIn || rm?.name || "").trim();
      if (!name) return;
      const keyName = name.toLowerCase();
      const key =
        keyName === "water" || keyName === "agua"
          ? "name:water"
          : rawMaterialId ?? `name:${keyName}`;
      let e = byKey.get(key);
      if (!e) {
        e = {
          key,
          fpCode: rm?.fpCode ?? fpCodeIn ?? null,
          name: key === "name:water" ? tr("Water") : name,
          category: rm?.category ?? null,
          preKg: 0,
          cfaKg: 0,
          appCostPerKg: rm?.defaultCostPerKg ?? null,
          inventoryCostPerKg: rm?.inventoryCostPerKg ?? null,
          lastOrderCostPerKg: rm?.lastOrderCostPerKg ?? null,
          inventoryCostUom: rm?.inventoryCostUom ?? null,
          lastOrderCostUom: rm?.lastOrderCostUom ?? null,
        };
        byKey.set(key, e);
        order.push(key);
      }
      if (col === "pre") e.preKg += kg;
      else e.cfaKg += kg;
    };
    for (const r of ingredients) {
      const phase = r.blendPhase;
      const col: "pre" | "cfa" | null =
        phase === "pre-cook"
          ? "pre"
          : phase === "cooked" || phase === "final"
            ? "cfa"
            : null;
      if (!col) continue;
      const grams = Number(r.grams) || 0;
      const rowKg = col === "pre" ? preKgOf(grams) : cfaKgOf(grams);
      const isSolution =
        !r.rawMaterialId && (r.solutionComponents?.length ?? 0) > 0;
      if (isSolution) {
        for (const c of r.solutionComponents ?? []) {
          const share = (Number(c.pct) || 0) / 100;
          accumulate(
            c.rawMaterialId ?? null,
            c.rawMaterialFpCode ?? null,
            (c.customName ?? "").trim(),
            col,
            rowKg * share,
          );
        }
      } else {
        accumulate(
          r.rawMaterialId ?? null,
          null,
          resolveRowName(r, rmById),
          col,
          rowKg,
        );
      }
    }
    // Resolved $/kg for an entry per its selected Cost Source.
    // Null = the "—" line (no Fishbowl data, App source, or Manual
    // left blank).
    const resolveCostPerKg = (e: CostEntry): number | null => {
      const src = costSourceByKey[e.key] ?? "Fish Bowl (Inventory)";
      if (src === "Fish Bowl (Inventory)") return e.inventoryCostPerKg;
      if (src === "Fish Bowl (Last Order)") return e.lastOrderCostPerKg;
      // "Customer Supplied" is Manual's twin: the customer quoted the
      // cost, but the operator still types it in — same map, same rules.
      if (src === "Manual" || src === "Customer Supplied")
        return manualCostByKey[e.key] ?? null;
      return null; // App — wired a different way later
    };
    // Batch Total sum = Σ (Total QTY × resolved $/kg); the "—" line
    // carries through when any ingredient is unresolved.
    let costSum = 0;
    let costMissing = false;
    for (const k of order) {
      const e = byKey.get(k)!;
      const c = resolveCostPerKg(e);
      if (c === null) costMissing = true;
      else costSum += (e.preKg * qtyPrimaryBatches + e.cfaKg * qtyCfaBatches) * c;
    }
    return {
      qtyPrimaryBatches,
      qtyCfaBatches,
      // v85.2: surfaced so the card can say which loss is baked in.
      materialYieldFactor,
      byKey,
      order,
      resolveCostPerKg,
      costSum,
      costMissing,
    };
  })();
  // v59.5: Direct Labor Cost / gummy for the top card — same math as
  // the Batch Labor Costs sub-card (crew × shift hours × burdened
  // rates ÷ Target Yield).
  const laborCostPerGummy = (() => {
    const prodShifts =
      productionDays ??
      roundDays(scaleUpDailyYield > 0 ? costYieldUnits / scaleUpDailyYield : 0);
    const shifts = [
      setupDays ?? 1,
      prodShifts,
      cleaningDays ?? roundDays(prodShifts / 4),
    ];
    const hours = [setupHours ?? 8, productionHours ?? 8, cleaningHours ?? 8];
    const phaseHours = shifts.map((s, i) => s * hours[i]);
    const roles = [
      {
        crew: [setupLeaders ?? 1, productionLeaders ?? 1, cleaningLeaders ?? 1],
        base: leaderRate ?? laborRateDefaults?.leader ?? 0,
        tax: leaderTaxPct ?? 8.5,
        wc: leaderWcPct ?? 4,
      },
      {
        crew: [setupOperators ?? 4, productionOperators ?? 5, cleaningOperators ?? 5],
        base: operatorRate ?? laborRateDefaults?.operator ?? 0,
        tax: operatorTaxPct ?? 8.5,
        wc: operatorWcPct ?? 4,
      },
    ];
    const grand = roles.reduce(
      (s, r) =>
        s +
        r.crew.reduce((a, c, i) => a + c * phaseHours[i], 0) *
          (r.base * (1 + r.tax / 100 + r.wc / 100)),
      0,
    );
    return costYieldUnits > 0 ? grand / costYieldUnits : null;
  })();
  // v73: effective pool-model rates — the version's stamped rate when it
  // has one, today's plant rate otherwise. When all three are known the
  // whole overhead card switches to $/batch-day; the row-and-share
  // arithmetic below stays as the offline / pre-migration fallback.
  const leaseRateEffG = leasePerBatchDay ?? overheadMeta?.leasePerBatchDay ?? null;
  const indirectRateEffG =
    indirectPerBatchDay ?? overheadMeta?.indirectPerBatchDay ?? null;
  const otherRateEffG = otherPerBatchDay ?? overheadMeta?.otherPerBatchDay ?? null;
  const overheadRatePerBatchDay =
    leaseRateEffG !== null &&
    leaseRateEffG > 0 &&
    indirectRateEffG !== null &&
    indirectRateEffG > 0 &&
    otherRateEffG !== null &&
    otherRateEffG > 0
      ? leaseRateEffG + indirectRateEffG + otherRateEffG
      : null;

  // v65: Overhead Cost / gummy for the top card — same math as the
  // Overhead Costs card's Batch Allocation (pool rates × batch days when
  // driven; Σ allocated monthly ÷ working days × batch days otherwise).
  const overheadCostPerGummy = (() => {
    const H = INDIRECT_HOURS_PER_MONTH;
    // Mirrors effRate/burdenedOf in the Overhead Costs card exactly so
    // the top-card readout always matches the card's Batch Allocation.
    const effRate = (r: OverheadItem) =>
      r.rate ??
      (r.monthly > 0
        ? r.monthly / ((1 + (r.taxPct ?? 8.5) / 100 + (r.wcPct ?? 4) / 100) * H)
        : 0);
    const burdenedOf = (r: OverheadItem) =>
      effRate(r) * (1 + (r.taxPct ?? 8.5) / 100 + (r.wcPct ?? 4) / 100);
    const rowTotal = (r: OverheadItem, mode?: "lease" | "labor") =>
      mode === "labor"
        ? r.payType === "salary"
          ? burdenedOf(r) * (r.qty ?? 1)
          : burdenedOf(r) * (r.hours ?? H) * (r.qty ?? 1)
        : r.monthly + (r.cam ?? 0);
    const chargedOf = (list: OverheadItem[], mode?: "lease" | "labor") =>
      list.reduce((s, r) => s + rowTotal(r, mode) * (r.sharePct / 100), 0);
    const totalMonthly =
      chargedOf(overheadRent, "lease") +
      chargedOf(overheadIndirect, "labor") +
      chargedOf(overheadOther);
    const prodShifts =
      productionDays ??
      roundDays(scaleUpDailyYield > 0 ? costYieldUnits / scaleUpDailyYield : 0);
    const batchDays =
      (setupDays ?? 1) + prodShifts + (cleaningDays ?? roundDays(prodShifts / 4));
    const workDays = workingDaysPerMonth ?? 21;
    if (overheadRatePerBatchDay !== null && costYieldUnits > 0)
      return (overheadRatePerBatchDay * batchDays) / costYieldUnits;
    return workDays > 0 && costYieldUnits > 0
      ? ((totalMonthly / workDays) * batchDays) / costYieldUnits
      : null;
  })();
  // v68.1: default lab tests — one $120 potency test per active
  // (label-claim) ingredient, plus Microbiology and Yeast & Mold at
  // $80 each. Applies to BOTH sub-cards until the user edits a card
  // (its state materializes on first edit and saves with the formula).
  const defaultLabTests = useMemo<{ rm: LabTestItem[]; fp: LabTestItem[] }>(() => {
    const activeNames = labelClaims
      .map((c) => {
        const custom = (c.customName ?? "").trim();
        if (custom) return custom;
        if (c.rawMaterialId)
          return (rmById.get(c.rawMaterialId)?.name ?? "").trim();
        return "";
      })
      .filter(Boolean);
    const actives = activeNames.map((label) => ({ label, cost: 120, qty: 1 }));
    // v71.2: on the RAW MATERIALS card, Microbiology and Yeast & Mold
    // run once per active RM lot — tests/batch defaults to the number
    // of actives. Finished Product tests the batch once.
    const nActives = Math.max(1, activeNames.length);
    return {
      rm: [
        ...actives,
        { label: "Microbiology", cost: 80, qty: nActives },
        { label: "Yeast & Mold", cost: 80, qty: nActives },
      ],
      fp: [
        ...actives.map((a) => ({ ...a })),
        { label: "Microbiology", cost: 80, qty: 1 },
        { label: "Yeast & Mold", cost: 80, qty: 1 },
      ],
    };
  }, [labelClaims, rmById]);
  const labRmList = labTestingRm ?? defaultLabTests.rm;
  const labFpList = labTestingFp ?? defaultLabTests.fp;
  // v68: Lab Testing per gummy — per-batch test spend ÷ Target Yield.
  const labTestingCostPerGummy =
    costYieldUnits > 0
      ? [...labRmList, ...labFpList].reduce(
          (s, t) => s + (Number(t.cost) || 0) * (Number(t.qty) || 0),
          0,
        ) / costYieldUnits
      : null;
  // v47.6: identity strip for the printed footer. Interpolated into the
  // @bottom-center margin box inside the print CSS below. Chromium cannot
  // capture element text via string-set (unsupported), but a plain string
  // in a margin box renders fine — same mechanism as the page counter.
  // Quotes, backslashes and newlines are stripped so the value cannot
  // break out of the CSS string it is embedded in.
  const printFooterIdentity = [
    tr("Formula") + " F" + String(initialFormula.formulaNumber ?? 0).padStart(4, "0"),
    // v54: the printed sheet carries the ISSUED number; a draft marker
    // flags sheets printed with unissued changes.
    tr("Version") +
      " " +
      (initialIssue.issueNum > 0 ? "v" + String(initialIssue.issueNum) : "—") +
      (isDraft ? " (" + tr("draft") + ")" : ""),
    (name || "").trim() || "(unnamed)",
  ]
    .join("  \u00B7  ")
    .replace(/["\\\r\n]/g, " ");

  return (
    <div className={printing ? "fe-print-mode" : undefined}>
      <OverheadFeedWarning line="gummy_manufacturing" />
      {/* Print stylesheet — scoped via `@media print` so on-screen editing
          is unaffected. When the user clicks Print / Save PDF we (a) flip
          `printing` state so tabs, notes, and audit render expanded, and
          (b) rely on these rules to strip interactive chrome (buttons,
          sticky/shadow effects, hover backgrounds), tighten typography,
          and force a white paper background. The result reads like a
          one-shot spec sheet without designing a separate view. */}
      <style>{`
        /* Show the print-only header only when actually printing so the
           on-screen view stays as-is. */
        .fe-print-only { display: none; }
        /* v48.3: Process / Cooking notes rows hidden app-wide (user
           request). The note text still persists and round-trips
           through the API untouched — delete this one rule to bring
           the rows back. Print was already hiding them via the same
           class inside the @media print block. */
        .fe-process-notes { display: none !important; }
        /* v47.6: the <br>s inside .fe-th-break exist for the printed
           column headers only (forces "% of / finished / product" onto
           three short lines inside the narrow print track so it can't
           collide with the neighboring header). Hidden on screen. */
        @media screen {
          .fe-th-break br { display: none; }
        }
        /* v48.2: more distinct section borders on screen (user request).
           Cards get a firmer teal frame + soft shadow; every blend
           subsection (Primary, Primary Blend Carry Over, Secondary,
           Final) reads as an inset panel; the Grand Total band is boxed
           to match. All of this is print-neutralized in the @media
           print block below so the paper sheet is untouched. */
        @media screen {
          .fe-blend-card {
            border: 1.5px solid var(--teal-700, #1d6c7b) !important;
            box-shadow: 0 1px 4px rgba(15, 74, 86, 0.10);
          }
          .fe-blend-panel {
            border: 1px solid var(--line, #e3dcc9);
            border-radius: 8px;
            margin: 12px 14px;
            background: var(--paper, #fffdf8);
            overflow: hidden;
          }
          .fe-blend-panel > .fe-blend-subheading,
          .fe-blend-panel > div:first-child {
            border-top: none !important;
          }
          /* v70: the "+ Add solution ▾" popover renders inside the blend
             panel / card, whose overflow:hidden (rounded-corner clipping)
             was cutting the menu off at the card edge. While a menu is
             open, let every clipping ancestor overflow so the full list
             shows; the rounded corners come right back when it closes. */
          .fe-blend-panel:has(ul[role="menu"]),
          .fe-blend-card:has(ul[role="menu"]),
          [style*="overflow: hidden"]:has(ul[role="menu"]),
          .fe-blend-panel:has(.fe-search-pop),
          .fe-blend-card:has(.fe-search-pop),
          [style*="overflow: hidden"]:has(.fe-search-pop) {
            overflow: visible !important;
          }
          .fe-grand-total-block {
            border: 1.5px solid var(--teal-700, #1d6c7b) !important;
            border-radius: 8px;
            overflow: hidden;
            box-shadow: 0 1px 4px rgba(15, 74, 86, 0.10);
          }
          /* v48.4: the cooked-blend banner freezes below the sticky
             app nav (65px tall, z-index 20) and the card's content
             scrolls up underneath it for as long as the cooked card
             is in view. The header lives inside the .fe-blend-unit
             print wrapper, whose box would cap the sticky range at
             the carry-over table — display: contents dissolves that
             box on screen so the sticky containing block becomes the
             whole cooked card. Print restores the box below. */
          .fe-blend-unit--head {
            display: contents;
          }
          .fe-blend-card--cooked .fe-blend-unit--head > header {
            position: sticky;
            top: 65px;
            z-index: 10;
            box-shadow: 0 2px 6px rgba(15, 74, 86, 0.12);
          }
        }

        /* "d line" — dotted section divider used in the printed sheet
           to separate blocks (e.g. under Label Claims, above Key
           Indicators). Hidden on-screen so it only shows on paper. */
        .fe-d-line { display: none; }

        /* Print-only simplified summary. On-screen we render the full
           boxed Batch Setup + Key Indicators UI; on paper we swap in
           the plain "Label: Value, ..." block via CSS in the @media
           print stylesheet further down. */
        .fe-simple-summary { display: none; }

        /* Suppress the native number-input spinner on the overage %
           editor so its own custom < > chevrons (rendered to the LEFT
           of the input) don't fight the browser's right-side spinner
           for the same visual real estate. Applies both on screen and
           on paper — the chevrons are ".fe-print-hide"'d for print. */
        .fe-overage-input::-webkit-inner-spin-button,
        .fe-overage-input::-webkit-outer-spin-button {
          -webkit-appearance: none;
          appearance: none;
          margin: 0;
        }
        .fe-overage-input {
          -moz-appearance: textfield;
          appearance: textfield;
        }

        @media print {
          /* Reserve top+bottom margin on every printed page so the
             running header (position:fixed below) has a home and the
             page-count marker at bottom-right doesn't overlap
             content. Bumped top margin 22mm → 34mm because the
             letterhead was still overlapping content on some pages —
             this gives the compact fixed header + border + a buffer
             below the border.
             Chrome supports @page margins AND the @bottom-right
             margin box (Chromium 116+); the counter() call renders
             "Page 1 of 5" style output on every printed page IF
             the user has "Headers and footers" disabled in the Print
             dialog. If Chrome ignores it, the on-page JS fallback
             below injects the same text into an on-page footer. */
          @page {
            size: letter;
            /* v41: header is no longer position:fixed (only page 1),
               so we don't need to reserve a huge top margin for a
               running letterhead. Back to a normal 12mm margin.
               v47.3/47.6: bottom stays 22mm so content clears the
               @bottom-center identity strip and the page counter. */
            /* v49.3: top is 18.5mm (12mm + ~0.25in) for staple
               clearance on pages 2+; @page :first below restores the
               tight 12mm on page 1. */
            margin: 18.5mm 10mm 22mm 10mm;
            @bottom-right {
              content: "${lang === "es" ? "P\u00e1gina" : "Page"} " counter(page) " ${lang === "es" ? "de" : "of"} " counter(pages);
              font-size: 9pt;
              color: #000;
              font-family: sans-serif;
              text-align: right;
              padding-right: 5mm;
            }
            /* v47.6: identity strip lives in the @bottom-center margin
               box, same band as the page counter, so the two footer
               pieces share a baseline by construction. The text is a
               plain CSS string interpolated at render time from
               printFooterIdentity (see component body) — Chromium has
               no string-set, but literal strings in margin boxes work
               exactly like the counter to the right. */
            @bottom-center {
              content: "${printFooterIdentity}";
              font-size: 9pt;
              color: #000;
              font-family: sans-serif;
              text-align: center;
            }
          }
          /* v49.3: page 1 keeps the original tight 12mm top margin —
             its header starts high and a staple corner overlaps margin,
             not content. Pages 2+ use the 18.5mm default above so
             stapled sheets don't hide the first rows. */
          @page :first {
            margin-top: 12mm;
          }
          /* v41: header is now an in-flow block that only appears on
             page 1 — no more position:fixed running header on every
             page. The block flows naturally at the top of content and
             pushes the rest of the sheet down normally. */
          .fe-print-header {
            position: static !important;
            margin: 0 0 4mm !important;
            padding: 0 0 2mm !important;
            border-bottom: 1px solid #000 !important;
            background: transparent !important;
            max-height: none !important;
            overflow: visible !important;
          }
          /* v41 header redesign (Option D) uses inline styles to size
             the logo, title, subtitle, and two-row meta strip. No CSS
             overrides on the header children — the JSX handles it. */
          /* NOTE: v34 had a JS-injected .fe-print-footer here as a
             page-count fallback, but position:fixed elements print
             the same text on every page — you'd see "Page 1 of N"
             on all pages. Removed in v35; @page @bottom-right above
             is the correct per-page counter. */
          /* App chrome disappears — AppHeader (the branded top bar uses
             .app-nav in this app, plus its inner subclasses), nav
             elements, and back pills. Only the formula content prints.
             NOTE: we intentionally don't blanket-hide <header> because
             the BlendSectionCard uses <header> for its "Pre-cook blend"
             / "Cooked blend" titles, which we DO want on the print. */
          nav, .app-nav, .app-nav__inner, .app-nav__brand,
          .app-nav__user, .app-nav__email, .app-nav__product,
          .app-nav__logo, .app-nav__divider,
          .app-header, [class*="BackPill"],
          a[href^="/formulas"], a[href="/workflows"] {
            display: none !important;
          }

          body, html {
            background: #fff !important;
            color: #000 !important;
            font-size: 10pt;
          }
          /* NOTE: we intentionally do NOT redeclare @page here with
             margin: 0 — that would clobber the top @page rule's
             margins AND kill the @bottom-right page counter (a
             margin box needs actual margin space to render into).
             The first @page rule above owns page geometry.
             Body padding stays 0 because @page margins already give
             the sheet a proper content area. */
          body { padding: 0 !important; }

          /* Process notes wrappers vanish from print — they're
             editorial background for the R&D bench, not part of a
             printed spec sheet the floor will read. */
          .fe-process-notes { display: none !important; }

          /* Duplicate meta strip that page.tsx renders above the
             editor. My print header already carries Formula / Version /
             Product Code / Name — no need to print both. */
          .fe-meta-strip-page { display: none !important; }

          /* Key Indicators fit awkwardly at letter width; let the
             row wrap so % of bench batch drops to its own line
             instead of clipping off the right edge. Same for the
             outer bench-batch + indicators row: force vertical stack
             so each panel gets full print width. */
          .fe-key-indicators-row { flex-wrap: wrap !important; }
          .fe-bench-and-indicators { flex-direction: column !important; }

          /* Bench-top stats (batch size / piece weight / cast weight /
             theoretical yield) render vertically on-screen; on paper
             they read better as a horizontal strip so the card takes
             one thin row instead of four narrow lines. */
          .fe-bench-stats {
            flex-direction: row !important;
            flex-wrap: wrap !important;
            gap: 24px !important;
            width: 100% !important;
          }

          /* Customer block is duplicated into the print header for
             top-of-page prominence. Hide the inline copy inside the
             Product Details card to avoid printing it twice. */
          .fe-customer-inline { display: none !important; }

          /* Product Details identity (name / product code / shape /
             flavor) is already shown in the print header at the top
             of page 1. Hide the duplicate section title + identity row
             from print — but keep Label Claims below them, which the
             floor still needs. */
          .fe-product-details-title,
          .fe-identity-row {
            display: none !important;
          }

          /* d lines removed per operator request — every section break
             was previously drawn as a 1px dotted rule (under Label
             Claims, above Key Indicators, above each blend subheading).
             We keep the .fe-d-line elements in the DOM but suppress
             them so the printed sheet reads as clean bands of content
             separated only by whitespace + section titles. */
          .fe-d-line {
            display: none !important;
          }
          /* Batch Setup + Key Indicators collapse on print into a
             two-column definition list (label ......... value). The
             boxed cards, section titles, operator glyphs, and row
             dividers are all hidden — the sheet keeps every number
             but reads as a clean ledger instead of two panels. */
          .fe-bench-and-indicators > div:not(.fe-simple-summary),
          .fe-bench-and-indicators > .fe-bench-stats,
          .fe-bench-and-indicators > .fe-key-indicators-card {
            display: none !important;
          }
          .fe-simple-summary {
            display: block !important;
            margin: 4px 0 8px !important;
            padding: 0 !important;
            border: none !important;
            background: transparent !important;
            font-size: 10pt !important;
            color: #1f2a2d !important;
          }
          .fe-simple-summary__row {
            display: flex !important;
            align-items: baseline !important;
            gap: 4px !important;
            padding: 2px 0 !important;
            break-inside: avoid !important;
          }
          .fe-simple-summary__label {
            flex: 0 0 auto !important;
            font-weight: 500 !important;
            color: #4a5c60 !important;
            margin: 0 !important;
          }
          /* Dotted leader — a flex-1 span that stretches to fill the
             gap between label and value. The dotted bottom border sits
             at the baseline so the dots read as a TOC leader. */
          .fe-simple-summary__leader {
            flex: 1 1 auto !important;
            border-bottom: 1px dotted #b8b0a0 !important;
            transform: translateY(-2px) !important;
            min-width: 12px !important;
          }
          .fe-simple-summary__value {
            flex: 0 0 auto !important;
            font-weight: 700 !important;
            color: #0f4a56 !important;
            font-variant-numeric: tabular-nums !important;
            margin: 0 !important;
          }

          /* Blend subheadings no longer carry a top border — the
             heading text itself + whitespace is enough separation for
             the printed sheet. */
          .fe-blend-subheading {
            border-top: none !important;
            padding-top: 6px !important;
            margin-top: 8px !important;
          }

          /* v48: blend sections PACK onto pages instead of each
             forcing its own sheet. Every section is a keep-together
             unit: it stays on the current page when it fits whole,
             and jumps to a fresh page when it doesn't — Chromium's
             break-inside: avoid gives exactly that greedy packing.
             A unit taller than one full page still splits (the only
             possible fallback); row-level break-inside: avoid below
             keeps individual rows intact when that happens.
             Units:
               - the whole pre-cook card (header + Primary Blend)
               - each renderIngredientsBlock subsection on the cooked
                 card (Secondary Blend, Final Blend) via .fe-blend-unit
               - the Grand Total block, so it can't strand alone
             Primary Blend Carry Over + the cooked-card header flow at
             the top of the cooked card as before. */
          .fe-blend-card--pre-cook,
          .fe-blend-card--cooked .fe-blend-unit,
          .fe-grand-total-block {
            break-inside: avoid !important;
            page-break-inside: avoid !important;
          }
          /* v55: scale-up print sheet — same packing rules. The static
             cooked card (header + carry-over) keeps together as a whole,
             like the pre-cook card; the CFA Batch card's sections ride
             the --cooked rule above. */
          .fe-blend-card--cooked-static,
          .fe-blend-card--cooked-static .fe-blend-unit {
            break-inside: avoid !important;
            page-break-inside: avoid !important;
          }
          /* v55.2: a card banner can never strand at a page bottom away
             from its first section. */
          .fe-blend-unit--head,
          .fe-blend-card > header {
            break-after: avoid !important;
            page-break-after: avoid !important;
          }
          /* The on-screen metric-card row collapses into the print-only
             simple-summary ledger (mirrors Batch Setup on the bench
             sheet); decimal chevrons are screen chrome. */
          .fe-scale-cards { display: none !important; }
          .fe-dec-picker { display: none !important; }
          /* v55.5: uniform row rules — the separator lives on the ROW,
             not the cells (a cell-level border fragmented into short
             underlines beneath each value because ingredient rows are
             built from several nested cells). Header rows live in
             <thead> and keep their own treatment; border-collapse
             merges any overlapping inline row borders so no doubling. */
          .fe-blend-card td {
            border-bottom: none !important;
          }
          .fe-blend-card tbody tr {
            border-bottom: 0.5pt solid #d5cfc0 !important;
          }
          /* v48.4: undo the screen-side sticky-banner plumbing. The
             head wrapper must be a real box again so break-inside:
             avoid can keep header + carry-over on one page, and a
             sticky header would break Chromium's page fragmentation. */
          .fe-blend-unit--head {
            display: block !important;
          }
          .fe-blend-unit--head > header {
            position: static !important;
            box-shadow: none !important;
          }
          /* v48.2: strip the on-screen section chrome so the printed
             sheet keeps its rule-only look (no boxes, no shadows). The
             grand-total block keeps its top rule via the tr styling. */
          .fe-blend-card,
          .fe-blend-panel,
          .fe-blend-unit,
          .fe-grand-total-block {
            border: none !important;
            box-shadow: none !important;
            border-radius: 0 !important;
            margin-left: 0 !important;
            margin-right: 0 !important;
            background: transparent !important;
          }

          /* Kill any leftover dashed / dotted rules the on-screen view
             draws (Key Indicators row divider, inline borders on
             hand-authored cards, etc.) so the printed sheet has zero
             horizontal rules of any kind. */
          [style*="dashed"],
          [style*="dotted"] {
            border-top-style: none !important;
            border-bottom-style: none !important;
            border-left-style: none !important;
            border-right-style: none !important;
          }
          hr {
            display: none !important;
          }
          .fe-bench-and-indicators {
            width: 100% !important;
          }

          /* -------- Font size + weight consistency --------
             Base body is 10pt; headings step up in fixed increments so
             the visual hierarchy reads the same across every section
             instead of each inline style choosing its own size. */
          body { font-family: sans-serif; font-size: 10pt; font-weight: 400; }
          /* Big card titles (Product Details, Batch Setup, Key Indicators,
             Pre-cook blend, Cooked blend) all render at the same 13pt
             bold teal size. Targets the specific inline patterns those
             cards use so we don't have to hunt down each site. */
          [style*="font-size: 20px"],
          [style*="fontSize: 20"] {
            font-size: 13pt !important;
            font-weight: 800 !important;
          }
          /* Second-tier titles ("Label claims", "KEY INDICATORS", etc.)
             render at 11pt bold. */
          [style*="font-size: 14.5"], [style*="fontSize: 14.5"] {
            font-size: 11pt !important;
            font-weight: 700 !important;
          }
          /* Third-tier — the small uppercase field labels ("PRODUCT CODE",
             "BENCH TOP BATCH SIZE", etc.). Normalize letter-spacing +
             weight so different sites all read the same. */
          [style*="letter-spacing: 0.14em"],
          [style*="letter-spacing: 0.08em"],
          [style*="letter-spacing: 0.09em"],
          [style*="letter-spacing: 0.06em"] {
            font-size: 8.5pt !important;
            letter-spacing: 0.08em !important;
          }
          /* Values (numeric grams / percentages) uniform at 10.5pt
             semibold so every stat reads the same. */
          [style*="font-size: 22"], [style*="fontSize: 22"],
          [style*="font-size: 20"] input {
            font-size: 12pt !important;
            font-weight: 700 !important;
          }
          /* Hint copy is small regular — never bold, never large. */
          [style*="var(--ink-3"] {
            font-weight: 400 !important;
          }

          /* Drop card borders + shadows so the print reads as clean
             typography rather than a stack of framed rectangles.
             Targets any inline style using the app's --line palette
             (the outer card wrappers) or the sticky-card shadow. */
          [style*="1px solid var(--line"],
          [style*="1.5px solid var(--line"],
          [style*="2px solid var(--line"] {
            border: none !important;
          }
          [style*="box-shadow"] { box-shadow: none !important; }
          /* Kill the cream-colored card backgrounds so everything sits
             on white paper. */
          [style*="var(--cream"], [style*="var(--paper"],
          [style*="var(--cream-soft"] {
            background: #fff !important;
          }
          /* Simplified cards: strip the visual chrome that made each
             section read as a framed "card" on paper.
             1. Kill the teal underline under card titles — they still
                render bold teal (colors are fine) but without the rule
                they read as inline eyebrows instead of card headers.
             2. Kill the fixed internal padding on card wrappers so
                sections sit tight against each other with no wasted
                inch of margin.
             3. Tighten the vertical gap between adjacent cards so the
                whole document takes less vertical real estate. */
          [style*="border-bottom: 2px solid var(--teal"],
          [style*="border-bottom: 1.5px solid var(--teal"] {
            border-bottom: none !important;
            padding-bottom: 0 !important;
            margin-bottom: 4px !important;
          }
          /* Any element whose inline style declares padding: 18 (the
             cardStyle used by Batch Setup / Key Indicators / blend
             cards) gets flattened to zero on print. */
          [style*="padding: 18"] {
            padding: 0 !important;
          }
          /* Tighten the flex/gap wrappers that stacked cards vertically
             on print. */
          .fe-bench-and-indicators,
          [style*="marginBottom: 18"] {
            margin-bottom: 8px !important;
            gap: 6px !important;
          }
          /* Solution rows on print — the on-screen SolutionRow is a
             single <td colSpan=N> whose inner grid uses 90 / 120 / 120
             / 120 / 40 track widths (see SolutionRow render). That
             mismatched the ingredient-row print grid (1fr + 78×4) so
             solution amounts landed under the wrong header and the row
             took multiple visual "rows" of vertical space. On paper we
             (a) force the outer <td> to span every grid track so the
             row runs the full width, (b) override the inner grid's
             template to mirror the ingredient-row template so grams /
             overage / residual line up with the columns above, and
             (c) tighten the row's own vertical padding so it reads as
             one line, not a stacked block. */
          tr.fe-solution-row {
            grid-template-columns: minmax(0, 1fr) 78px 78px 78px 78px !important;
          }
          .fe-solution-row__cell {
            grid-column: 1 / -1 !important;
            padding: 4px 0 !important;
            display: block !important;
          }
          .fe-solution-row__grid {
            /* Same template as ingredient rows: ingredient (1fr) +
               four numeric tracks. Solutions don't render an editable
               overage / residual cell, but the tracks still hold so
               the grams cell drops under the Grams column header. */
            grid-template-columns: minmax(0, 1fr) 78px 78px 78px 78px !important;
            column-gap: 14px !important;
            align-items: baseline !important;
          }
          /* Kill any leftover 40-px delete column left over from the
             on-screen layout. On paper we hide delete affordances
             everywhere else too. */
          .fe-solution-row__grid > *:last-child {
            display: none !important;
          }
          /* v47.8: the solution row's numeric cells are styled DIVS
             that mirror BTd's on-screen padding ("8px 12px") — but the
             print reset above ("th, td { padding: 0 }") only strips
             real table cells, so solution values kept a phantom 12px
             right padding and printed ~12px left of the column edge
             every other row aligns to. Zero it on print. The first
             child (solution name block) keeps its indent — that
             hierarchy is intentional. */
          .fe-solution-row__grid > *:not(:first-child) {
            padding: 0 !important;
          }
          /* v47.4: Grand Total Cooked Blend is the most-checked line on
             the sheet — print it a step larger, with heavy double rules
             above and below, so it anchors the document. */
          tr.fe-grand-total-row {
            border-top: 3px double #000 !important;
            border-bottom: 3px double #000 !important;
            padding: 6px 6px !important;
          }
          /* v47.7: the GT row's 2nd cell is an empty placeholder that
             exists only so the on-screen colgroup lines up with the
             Secondary Blend's Overage % column. On print every row
             shares one 5-track grid, so that invisible cell occupied
             track 2 and shoved grams / % / moisture one column right
             of the Final Blend headers above (and wrapped the 6th
             chevron cell onto a phantom second grid row). Hiding it
             puts the five remaining cells back on the same tracks as
             the Final Blend table. */
          tr.fe-grand-total-row > td:nth-child(2) {
            display: none !important;
          }
          tr.fe-grand-total-row,
          tr.fe-grand-total-row * {
            font-size: 11pt !important;
          }
          /* v47.4: solution component rows print as "Name NN %" on one
             line — on screen the grid parks the bare percentage in its
             own column, which on paper landed under unrelated numeric
             column headers and read as ambiguous data. Collapse the
             grid to an inline flex pair; the remove button is already
             hidden by the global button rule below. */
          .fe-solution-component-row {
            display: flex !important;
            justify-content: flex-start !important;
            align-items: baseline !important;
            gap: 6px !important;
          }
          .fe-solution-component-row > *:first-child {
            flex: 0 1 auto !important;
            min-width: 0 !important;
          }
          .fe-solution-component-row input {
            /* v47.6: right-align the value inside its box and kill the
               wrapper gap so the % sign sits flush against the number
               regardless of field-sizing support. field-sizing
               (Chromium 123+) shrinks the box to the value; the em
               width is the fallback for older engines. */
            width: 2.5em !important;
            field-sizing: content !important;
            text-align: right !important;
          }
          .fe-solution-component-pct {
            gap: 1px !important;
          }
          /* v47.9: number inputs reserve intrinsic width for their
             spinner buttons even when the spinners don't paint, so the
             right-aligned value stopped short of the box edge and left
             air before the % sign. Strip the spinner affordance on
             print so the box hugs the digits. */
          .fe-solution-component-pct input::-webkit-inner-spin-button,
          .fe-solution-component-pct input::-webkit-outer-spin-button {
            -webkit-appearance: none !important;
            margin: 0 !important;
          }
          .fe-solution-component-pct input {
            -moz-appearance: textfield !important;
            appearance: textfield !important;
          }
          /* v47.9: the drag-to-reorder handle is a SPAN, so the
             "button { display: none }" print reset misses it and the
             glyph printed at its resting opacity in the left gutter of
             draggable rows. */
          span[aria-label="Drag to reorder"] {
            display: none !important;
          }

          /* Print-table treatment (Option B: CSS Grid rows).
             Each <tr> becomes its own CSS grid with a fixed column
             template — one flexible ingredient column plus up to four
             numeric tracks. Because every row uses the same template,
             the numeric columns stay perfectly aligned across body,
             header, and totals rows even at small print type. No
             table-layout algorithm quirks, no vertical rules, no
             vestigial <td> padding. Rows still can't split across a
             page break (see "break-inside: avoid" further down). */
          table {
            display: block !important;
            border: none !important;
            width: 100% !important;
            font-variant-numeric: tabular-nums !important;
          }
          thead, tbody, tfoot {
            display: block !important;
          }
          tr {
            display: grid !important;
            /* Ingredient column: flex 1fr, can shrink to fit its
               container. Four numeric tracks at 78px each — wide
               enough for "-99.99 %" without wrapping. Tables with
               fewer than 5 columns simply leave the trailing tracks
               empty; visual alignment stays consistent because every
               table uses the same template. */
            grid-template-columns: minmax(0, 1fr) 78px 78px 78px 78px !important;
            column-gap: 14px !important;
            align-items: baseline !important;
            padding: 4px 6px !important;
            border: none !important;
            border-bottom: 0.5px solid #d6d1c2 !important;
          }
          th, td {
            display: block !important;
            border: none !important;
            padding: 0 !important;
          }
          /* Body cells stay nowrap so the numeric column reads as a
             single value. Header cells are allowed to WRAP so a wide
             label like "% of Finished Product" or "Residual Moisture %"
             breaks onto two short lines within its 78px track instead
             of overflowing and colliding with the next column. */
          tbody td, tfoot td {
            white-space: nowrap !important;
          }
          thead th {
            white-space: normal !important;
            word-break: break-word !important;
            hyphens: auto !important;
            overflow-wrap: break-word !important;
            line-height: 1.15 !important;
          }
          /* Ingredient / label column (always the first cell in each
             row) is allowed to wrap onto a second line so long chemical
             names still fit without truncating. */
          th:first-child, td:first-child {
            white-space: normal !important;
            min-width: 0 !important;
          }
          /* Numeric cells right-align inside their track. */
          th:not(:first-child), td:not(:first-child) {
            text-align: right !important;
            justify-self: end !important;
          }
          /* Header row: teal underline anchors the column titles.
             align-items:end so column labels that wrap to two lines
             baseline-align at their last line — the underline stays
             flush without dragging the shorter labels upward. */
          thead tr {
            border-bottom: 1.5px solid #0f4a56 !important;
            padding-bottom: 4px !important;
            margin-bottom: 1px !important;
            align-items: end !important;
          }
          thead th {
            font-size: 8pt !important;
            font-weight: 700 !important;
            letter-spacing: 0.04em !important;
            text-transform: uppercase !important;
            color: #4a5c60 !important;
          }
          /* Totals / footer row: bold + heavier teal rule closes the
             block. Applies to <tfoot> rows AND the last <tr> in
             <tbody> (some sections put the total on a plain last
             body row rather than a semantic <tfoot>). */
          tfoot tr, tbody tr:last-child {
            border-bottom: 1.2px solid #0f4a56 !important;
          }
          tfoot td, tbody tr:last-child td {
            font-weight: 700 !important;
          }

          /* Show the print-only meta header. */
          .fe-print-only { display: block !important; }

          /* Kill everything interactive: tab strip, action buttons, back
             pills, collapse chevrons, Change/Reset/Edit affordances on
             ingredient + process rows, +Add buttons, drag handles, and
             the < > decimal chevrons on totals. */
          .fe-print-hide,
          .fe-primary-actions,
          .fe-note-row__actions {
            display: none !important;
          }
          /* All buttons vanish on print — the sheet is read-only. */
          button { display: none !important; }
          /* ...except the collapsible Notes header (we still want the
             "Notes" label + count printed as a section title). */
          .fe-notes-card > button[aria-expanded],
          section > button[aria-expanded] {
            display: flex !important;
            pointer-events: none !important;
            background: transparent !important;
            border: none !important;
            padding-left: 0 !important;
          }
          /* Hide the toggle chevron and Show/Hide label on the Notes
             header — keep only the title + count text. */
          section > button[aria-expanded] > span:first-child,
          section > button[aria-expanded] > span:last-child {
            display: none !important;
          }

          /* Sticky positioning breaks page-break flow; flatten it. */
          [style*="position: sticky"], [style*="position:sticky"] {
            position: static !important;
            box-shadow: none !important;
          }

          /* Let sections break across pages so the browser can pack
             page 1 with actual content instead of leaving big dead
             space at the bottom when the next section wouldn't fit
             whole. Notes and table rows still stay intact so a single
             row never straddles a page break. */
          .fe-note-row, tr { break-inside: avoid; }

          /* Compress vertical spacing so more content fits per page.
             Every card block on-screen has generous margin/padding for
             a spacious editor feel — on paper it just wastes room. */
          section { margin-top: 6px !important; }
          h1, h2, h3, h4 { margin-top: 4px !important; margin-bottom: 2px !important; }
          .fe-bench-and-indicators { margin-bottom: 6px !important; }
          /* Tighten inline paddings on inline-styled card wrappers. */
          [style*="padding: 18px"] { padding: 8px !important; }
          [style*="padding: \"14px 16px\""] { padding: 8px 12px !important; }
          [style*="padding: \"10px 14px 14px\""] { padding: 6px 10px !important; }
          [style*="marginBottom: 18"] { margin-bottom: 6px !important; }
          [style*="marginBottom: 14"] { margin-bottom: 5px !important; }
          [style*="marginBottom: 12"] { margin-bottom: 4px !important; }
          [style*="marginTop: 24"] { margin-top: 8px !important; }
          [style*="marginTop: 18"] { margin-top: 6px !important; }
          /* Right-aligned numeric cells (grams / % columns) get nowrap
             so overage values sit on one line; the ingredient-name
             column is free to wrap onto two lines when needed instead
             of truncating with "…". Padding + vertical-align are set
             above in the print-table treatment block. */
          td[style*="text-align: right"], th[style*="text-align: right"] {
            white-space: nowrap;
          }
          /* Undo ellipsis truncation on ingredient-name spans so
             names like "Broccoli Sprout P.E (1% Glucoraphanin)" wrap
             onto a second line instead of getting cut with "…". */
          [style*="text-overflow: ellipsis"] {
            white-space: normal !important;
            overflow: visible !important;
            text-overflow: clip !important;
            min-width: 0 !important;
          }
          /* The ingredient tables have a delete-× cell at the very
             right of every row. That cell wraps ONLY a button as its
             direct child. Match "td:has(> button)" — direct-child
             only — so ingredient-name cells (which contain buttons
             nested inside pickers / drag handles) aren't collapsed
             along with the delete column. */
          td:has(> button),
          th:has(> button) {
            display: none !important;
          }
          /* Add space between the ingredient-name column and the first
             numeric column so "0 %" doesn't sit right against "(25 kg
             boxes)". */
          tbody td:first-child { padding-right: 12px !important; }

          /* Inputs and selects render as plain static text on the
             printed page — no borders, no underline, no form-y
             affordances. The value alone reads cleaner. */
          input, select, textarea {
            border: none !important;
            background: transparent !important;
            color: #000 !important;
            padding: 0 !important;
            height: auto !important;
            min-height: 0 !important;
            resize: none !important;
            appearance: none !important;
            -webkit-appearance: none !important;
          }

          /* ---- v66: Costing print sheet ----
             The bench print treatment above turns every <tr> into a
             fixed 5-track grid; costing tables carry 6–13 columns, so
             inside .fe-cost-card we restore real table rendering and
             let the engine autosize columns to the page. Inputs shrink
             to their value via field-sizing so numeric columns hug
             their numbers instead of printing form-sized boxes. */
          .fe-cost-card table {
            display: table !important;
            table-layout: auto !important;
            width: 100% !important;
            border-collapse: collapse !important;
            break-inside: avoid !important;
            page-break-inside: avoid !important;
          }
          .fe-cost-card thead { display: table-header-group !important; }
          .fe-cost-card tbody { display: table-row-group !important; }
          .fe-cost-card tr {
            display: table-row !important;
            padding: 0 !important;
          }
          .fe-cost-card th,
          .fe-cost-card td {
            display: table-cell !important;
            width: auto !important;
            padding: 2px 3px !important;
            vertical-align: baseline !important;
          }
          .fe-cost-card thead tr {
            border-bottom: 1pt solid #000 !important;
          }
          .fe-cost-card tbody tr {
            border-bottom: 0.5pt solid #d6d1c2 !important;
          }
          /* Headers wrap at WORD boundaries only — the global
             break-word rule shattered "Workers' Comp %" into a
             one-letter-per-line stack inside narrow auto columns. */
          .fe-cost-card thead th {
            font-size: 6.5pt !important;
            letter-spacing: 0.02em !important;
            text-align: right !important;
            word-break: normal !important;
            overflow-wrap: normal !important;
            hyphens: none !important;
          }
          .fe-cost-card thead th:first-child { text-align: left !important; }
          .fe-cost-card td,
          .fe-cost-card td input,
          .fe-cost-card td select {
            font-size: 8pt !important;
          }
          /* Wide tables (Indirect Labor is 12 columns) must never clip
             behind the card's on-screen overflow:hidden. */
          .fe-cost-card,
          .fe-cost-sub {
            overflow: visible !important;
          }
          .fe-cost-card input,
          .fe-cost-card select {
            width: auto !important;
            max-width: 100% !important;
            field-sizing: content !important;
            text-align: right !important;
          }
          .fe-cost-card td:first-child input {
            text-align: left !important;
            width: 100% !important;
          }
          /* v66.3: costing sheet packing — mirror the bench blend
             rules. v66.5: MAIN cards are the keep-together unit (user
             request) — each whole card (Costs pair, Material, Direct
             Labor, Overhead) jumps to a fresh page when it doesn't
             fit, instead of splitting between sub-cards. Sub-cards
             stay marked too as the fallback boundary if a card ever
             outgrows a full page. */
          .fe-cost-sub,
          .fe-cost-card {
            break-inside: avoid !important;
            page-break-inside: avoid !important;
          }
          /* v81: Supplement Facts panel prints as one unbreakable block;
             its in-place editors print as plain text. v81.2: the printed
             sheet is the customer-facing panel document — the FDA box
             stretches to a centered 620px column and the generic formula
             print header is replaced by the tab's own logo header. */
          .fe-label-panel {
            break-inside: avoid !important;
            page-break-inside: avoid !important;
          }
          .fe-label-panel input {
            border: none !important;
            background: transparent !important;
            color: #000 !important;
          }
          .fe-label-wrap {
            width: 100% !important;
            max-width: 620px;
            margin: 0 auto;
          }
          ${tab === "label" ? ".fe-print-header { display: none !important; }" : ""}
          .fe-cost-card > div:first-child,
          .fe-cost-sub > div:first-child {
            break-after: avoid !important;
            page-break-after: avoid !important;
          }

          /* Identity row (Product Code · Name · Shape · Flavor) — force
             everything onto one line for print. On-screen the Product
             Code column is 260px to fit the TBD/Existing radios plus
             the picker; on paper radios are hidden so the column can
             collapse to its content width. */
          .fe-identity-row {
            flex-wrap: nowrap !important;
            gap: 12px !important;
          }
          .fe-identity-row > *:first-child { width: auto !important; min-width: 0 !important; }

          /* Hint / helper copy hidden — the spec sheet is for people
             who already know the formula. Any element with role="note"
             or a class marker gets suppressed. */
          .fe-hint, .fe-print-hide-hint,
          [class*="Placeholder"] { display: none !important; }

          /* Anything explicitly marked print-hide is suppressed. Custom
             class we add to affordance rows and interactive icons. */

          /* Force every element on the printed sheet to render pure
             black — no teal accents, no cream lines, no gray hints.
             Uses the ":not(#nonexistent-id)" specificity trick to bump
             each selector's specificity above the class-based color
             rules earlier in this block, so this override wins the
             cascade regardless of what upstream declarations set.
             Covers text color, borders, SVG fill/stroke, and any
             element that has a color inline-style declaration. */
          :not(#nonexistent) *,
          :not(#nonexistent) *::before,
          :not(#nonexistent) *::after {
            color: #000 !important;
            border-color: #000 !important;
          }
          :not(#nonexistent) svg,
          :not(#nonexistent) svg * {
            fill: #000 !important;
            stroke: #000 !important;
          }
          /* v41: preserve teal accents inside the letterhead (title
             + label-bold). Only re-applies to the print header, not
             the body content. */
          .fe-print-header,
          .fe-print-header * {
            color: revert !important;
            border-color: revert !important;
          }
          .fe-print-header img {
            filter: none !important;
          }

          /* v41 dropped the landscape one-page prototype — all
             body.fe-print-onepage-mode rules removed. The remaining
             print CSS above handles the standard multi-page portrait
             layout with header on page 1 only. */
        }
      `}</style>

      {/* v35 removed the JS-injected .fe-print-footer — Chrome's
          @page @bottom-right counter (declared in the print CSS)
          handles per-page numbers. If a browser doesn't support @page
          margin boxes, the print dialog's own "Headers and footers"
          checkbox is the user's fallback. */}

      {/* v41 print header redesign (Option D): logo on the left,
          title next to it, meta strip below in two rows.
          Only renders on print (page 1 only — no longer position:fixed
          per v41). On-screen the .fe-print-only class hides it. */}
      <div
        className="fe-print-only fe-print-header"
        style={{
          marginBottom: 14,
          paddingBottom: 8,
          borderBottom: "1.5px solid #0f4a56",
        }}
      >
        {/* Title block — logo dropped in v42.1; "Gummy Formula Sheet"
            + "Bench top batch" now center on the page. */}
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
            {tr("Gummy Formula Sheet")}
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
            {/* v55.2: the sheet subtitle names the tab being printed. */}
            {tab === "scale"
              ? tr("Scaled Up Batch")
              : tab === "cost"
                ? tr("Costing")
                : tab === "label"
                  ? tr("Supplement Facts")
                  : tr("Bench top batch")}
          </div>
        </div>

        {/* Meta strip below — two rows for readability with generous
            gap. Row 1: product identity (Formula / Version / Product
            Code / Name / Customer). Row 2: production context
            (Shape / Flavor / Updated on).
            v45: doubled marginTop (10 → 20) between BENCH TOP BATCH
            and row 1, +30% inter-row gap (3 → 3.9).
            v46: +45% on top margin (20 → 29), +30% on inter-row gap
            (3.9 → 5.07). */}
        <div
          style={{
            marginTop: 29,
            display: "flex",
            flexDirection: "column",
            gap: 5.07,
            fontSize: 11,
            color: "#333",
          }}
        >
          <div style={{ display: "flex", gap: 18, flexWrap: "wrap" }}>
            <span>
              <strong style={{ color: "#0f4a56" }}>{tr("Formula")}</strong> F
              {String(initialFormula.formulaNumber ?? 0).padStart(4, "0")}
            </span>
            <span>
              <strong style={{ color: "#0f4a56" }}>{tr("Version")}</strong>{" "}
              {initialIssue.issueNum > 0 ? `v${initialIssue.issueNum}` : "—"}
              {isDraft ? ` (${tr("draft")})` : ""}
            </span>
            {initialFormula.pcBkCode ? (
              <span>
                <strong style={{ color: "#0f4a56" }}>{tr("Product Code")}</strong>{" "}
                {initialFormula.pcBkCode}
              </span>
            ) : null}
            <span>
              <strong style={{ color: "#0f4a56" }}>{tr("Name")}</strong> {name || "—"}
            </span>
            {customerName ? (
              <span>
                <strong style={{ color: "#0f4a56" }}>{tr("Customer")}</strong>{" "}
                {customerName}
              </span>
            ) : null}
            {/* v55.2: Shape / Flavor / Updated on join the same line as
                Customer (single meta row; wraps only when it must). */}
            <span>
              <strong style={{ color: "#0f4a56" }}>{tr("Shape")}</strong> {shape}
            </span>
            {flavor ? (
              <span>
                <strong style={{ color: "#0f4a56" }}>{tr("Flavor")}</strong> {flavor}
              </span>
            ) : null}
            <span>
              <strong style={{ color: "#0f4a56" }}>{tr("Updated on:")}</strong>{" "}
              {initialFormula.updatedAt
                ? new Date(initialFormula.updatedAt).toLocaleDateString(
                    lang === "es" ? "es-MX" : "en-US",
                    {
                      year: "numeric",
                      month: "short",
                      day: "numeric",
                    },
                  )
                : "—"}
            </span>
          </div>
        </div>
      </div>

      {/* ============ Identity header (scrolls with content) ============
          Product Details used to be sticky at the top of the viewport so
          the operator always had the product code / customer / claim
          rows in view. In practice it hogged vertical space on smaller
          screens and got in the way of scanning the blend cards below,
          so it now scrolls off with the rest of the page. */}
      <div
        style={{
          background: "var(--cream-soft, #fbf6ec)",
          border: "1px solid var(--line, #e3dcc9)",
          borderRadius: 10,
          padding: "14px 16px",
          marginBottom: 14,
        }}
      >
        {/* Card title — bold, teal, with a thin teal underline to
            anchor it inside the card without a separate tab shape. */}
        <div
          className="fe-product-details-title"
          style={{
            fontSize: 20,
            fontWeight: 800,
            color: "var(--teal-900, #0f4a56)",
            letterSpacing: "-0.01em",
            lineHeight: 1.15,
            paddingBottom: 8,
            marginBottom: 12,
            borderBottom: "2px solid var(--teal-700, #1d6c7b)",
          }}
        >
          {tr("Product Details")}
        </div>
        {/* Identity row.
            Uses flex-wrap so every column keeps its natural min width and
            the entire row wraps to a second line rather than pushing
            Flavor off the right edge of the card. Fixed pixel widths on
            the small columns; the two long-text columns (Name, Flavor)
            grow to fill remaining space. */}
        <div
          className="fe-identity-row"
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 16,
            alignItems: "flex-end",
          }}
        >
          {/* Product Code — leftmost column. TBD/Existing radio buttons on
              top, either the typeahead product picker or a disabled
              placeholder below. Both branches render an input of the SAME
              height so switching modes doesn't jiggle the row. */}
          <Field label="Product Code" width={260}>
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <div
                className="fe-print-hide"
                style={{ display: "flex", gap: 10, fontSize: 11, fontWeight: 700 }}
              >
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    color:
                      pcBkMode === "tbd"
                        ? "var(--teal-900, #0f4a56)"
                        : "var(--ink-3, #8a9498)",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="radio"
                    name="pc-bk-mode"
                    checked={pcBkMode === "tbd"}
                    onChange={() => {
                      setPcBkMode("tbd");
                      setPcBkCode("");
                      setPcBkSearch("");
                      setPcBkEditing(true);
                    }}
                    style={{ margin: 0 }}
                  />
                  TBD
                </label>
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    color:
                      pcBkMode === "existing"
                        ? "var(--teal-900, #0f4a56)"
                        : "var(--ink-3, #8a9498)",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="radio"
                    name="pc-bk-mode"
                    checked={pcBkMode === "existing"}
                    onChange={() => {
                      setPcBkMode("existing");
                      // Start in search mode unless a code is already
                      // pinned from a previous save.
                      setPcBkEditing(pcBkCode === "");
                    }}
                    style={{ margin: 0 }}
                  />
                  {tr("Existing")}
                </label>
              </div>
              {pcBkMode === "existing" ? (
                pickedPcBkProduct && !pcBkEditing ? (
                  // Picked: render as a read-only input styled exactly
                  // like Name / Shape / Flavor so it lines up in the row.
                  // Clicking anywhere on the field reopens the typeahead;
                  // a tiny right-aligned Change link disambiguates the
                  // affordance so the rep knows the value is editable.
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      setPcBkEditing(true);
                      setPcBkSearch("");
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setPcBkEditing(true);
                        setPcBkSearch("");
                      }
                    }}
                    className="pricing__input"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      cursor: "pointer",
                    }}
                    title={pickedPcBkProduct.name}
                  >
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {pickedPcBkProduct.fpCode}
                    </span>
                    <span
                      className="fe-print-hide"
                      style={{
                        fontSize: 11.5,
                        fontWeight: 700,
                        letterSpacing: "0.08em",
                        textTransform: "uppercase",
                        color: "var(--teal-700, #1d6c7b)",
                      }}
                    >
                      {tr("Change")}
                    </span>
                  </div>
                ) : (
                  // Searching: text input + dropdown of filtered results
                  // that only appears when the query is non-empty. Mirrors
                  // the pricing calc's vendor search pattern.
                  <div style={{ position: "relative" }}>
                    <input
                      type="text"
                      value={pcBkSearch}
                      onChange={(e) => {
                        setPcBkSearch(e.target.value);
                        // Any change to the search field means the
                        // previously picked value is no longer active
                        // until a fresh pick happens.
                        if (pcBkCode) setPcBkCode("");
                      }}
                      placeholder="Type to search…"
                      className="pricing__input"
                      autoComplete="off"
                      autoFocus
                    />
                    {pcBkSearch.trim().length > 0 && pcBkResults.length > 0 ? (
                      <ul
                        style={{
                          position: "absolute",
                          top: "calc(100% + 2px)",
                          left: 0,
                          right: 0,
                          zIndex: 20,
                          margin: 0,
                          padding: 0,
                          listStyle: "none",
                          background: "#fff",
                          border: "1px solid var(--line, #e3dcc9)",
                          borderRadius: 6,
                          boxShadow: "0 4px 12px rgba(15,74,86,0.12)",
                          maxHeight: 240,
                          overflow: "auto",
                        }}
                      >
                        {pcBkResults.map((p) => (
                          <li key={p.id}>
                            <button
                              type="button"
                              onClick={() => pickPcBkProduct(p)}
                              style={{
                                display: "block",
                                width: "100%",
                                textAlign: "left",
                                padding: "8px 10px",
                                background: "transparent",
                                border: "none",
                                borderBottom: "1px solid var(--line-2, #efe9da)",
                                cursor: "pointer",
                                fontSize: 12,
                              }}
                              onMouseEnter={(e) =>
                                (e.currentTarget.style.background = "var(--cream-soft, #fbf6ec)")
                              }
                              onMouseLeave={(e) =>
                                (e.currentTarget.style.background = "transparent")
                              }
                            >
                              <div
                                style={{
                                  fontWeight: 700,
                                  color: "var(--teal-900, #0f4a56)",
                                  fontFamily: "ui-monospace, SFMono-Regular, monospace",
                                }}
                              >
                                {p.fpCode}
                              </div>
                              <div style={{ color: "var(--ink-2, #415056)" }}>
                                {p.name}
                              </div>
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : pcBkSearch.trim().length > 0 ? (
                      <div
                        style={{
                          position: "absolute",
                          top: "calc(100% + 2px)",
                          left: 0,
                          right: 0,
                          zIndex: 20,
                          padding: "8px 10px",
                          background: "#fff",
                          border: "1px solid var(--line, #e3dcc9)",
                          borderRadius: 6,
                          fontSize: 11,
                          color: "var(--ink-3, #8a9498)",
                        }}
                      >
                        No PC-BK products matched &ldquo;{pcBkSearch.trim()}&rdquo;.
                      </div>
                    ) : null}
                  </div>
                )
              ) : (
                <input
                  type="text"
                  value=""
                  disabled
                  placeholder="Assigned later"
                  className="pricing__input"
                />
              )}
            </div>
          </Field>

          {/* Name — second column, grows. Auto-fills from Product Code
              picker when Existing mode is active, but always remains
              editable. */}
          <Field label="Name / description" grow>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="pricing__input"
              placeholder="e.g. Nuro-Brocc Bear Gummy"
              autoComplete="off"
            />
          </Field>

          {/* Piece weight and Cast weight (wet) were moved from here to
              the Bench Top Batch Size card — see BenchTopTab. They're
              per-batch physical properties, so grouping them with the
              batch size reads better than keeping them beside the
              identity fields. */}

          <Field label="Shape" width={110}>
            {/* Wrap the native <select> so we can (a) hide the native
                chrome (which showed a browser-styled border + double
                chevron next to the arrow the user saw), and (b) render
                a small custom chevron that matches the visual weight of
                the plain text inputs in the same row. Keeps the select
                keyboard-accessible; only the appearance is customised. */}
            <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
              <select
                value={shape}
                onChange={(e) => setShape(e.target.value)}
                className="pricing__input"
                style={{
                  appearance: "none",
                  WebkitAppearance: "none",
                  MozAppearance: "none",
                  paddingRight: 18,
                  background: "transparent",
                  border: "none",
                  cursor: "pointer",
                  width: "100%",
                }}
              >
                {FORMULA_SHAPES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
              <span
                aria-hidden="true"
                className="fe-print-hide"
                style={{
                  position: "absolute",
                  right: 2,
                  top: "50%",
                  transform: "translateY(-55%)",
                  fontSize: 11,
                  lineHeight: 1,
                  color: "var(--ink-3, #8a9498)",
                  pointerEvents: "none",
                }}
              >
                ▾
              </span>
            </div>
          </Field>

          <Field label="Flavor" grow>
            <input
              type="text"
              value={flavor}
              onChange={(e) => setFlavor(e.target.value)}
              className="pricing__input"
              placeholder="e.g. Sour Green Apple"
              autoComplete="off"
            />
          </Field>

          <div
            className="fe-primary-actions"
            style={{ display: "flex", flexDirection: "column", gap: 4 }}
          >
            <div style={{ display: "flex", gap: 6 }}>
              {/* Print / Save PDF — v41: single button, drops the
                  v40 One page landscape prototype. */}
              <button
                type="button"
                onClick={() => setPrinting(true)}
                disabled={printing}
                title="Print or Save as PDF"
                style={{
                  padding: "10px 12px",
                  background: "transparent",
                  color: "var(--teal-900, #0f4a56)",
                  border: "1px solid var(--teal-700, #1d6c7b)",
                  borderRadius: 8,
                  fontSize: 12.5,
                  fontWeight: 700,
                  cursor: printing ? "wait" : "pointer",
                  whiteSpace: "nowrap",
                  letterSpacing: "0.03em",
                }}
              >
                {printing ? tr("Preparing…") : `🖨 ${tr("Print / PDF")}`}
              </button>
              <button
                type="button"
                onClick={handleSave}
                disabled={saving || issuing || !anyDirty}
                style={{
                  padding: "10px 18px",
                  background: anyDirty ? "var(--teal-700, #1d6c7b)" : "#c7d2d6",
                  color: "#fff",
                  border: "1px solid",
                  borderColor: anyDirty ? "var(--teal-900, #0f4a56)" : "#b6c1c5",
                  borderRadius: 8,
                  fontSize: 13,
                  fontWeight: 700,
                  cursor: saving ? "wait" : anyDirty ? "pointer" : "not-allowed",
                  whiteSpace: "nowrap",
                  // v58.7: reserve width for the widest label
                  // ("Saving…" / "Guardado") so the label swap doesn't
                  // widen the row and wrap the button block to a new
                  // line mid-save.
                  minWidth: 110,
                }}
              >
                {/* v54: saves log a revision without bumping the visible
                    version — the number is assigned by Issue. */}
                {saving ? "Saving…" : anyDirty ? tr("Save") : tr("Saved")}
              </button>
              {/* v54: Issue — stamps the current state with the next
                  official version number (saving first if dirty).
                  Enabled whenever there's anything unissued. */}
              <button
                type="button"
                onClick={handleIssue}
                disabled={saving || issuing || (!anyDirty && !isDraft)}
                title={
                  !anyDirty && !isDraft
                    ? tr("Nothing to issue — no changes since the last issued version")
                    : undefined
                }
                style={{
                  padding: "10px 14px",
                  background:
                    anyDirty || isDraft ? "var(--sage-500, #7fb04f)" : "#c7d2d6",
                  color: "#fff",
                  border: "1px solid",
                  borderColor:
                    anyDirty || isDraft ? "var(--sage-700, #5f8e3a)" : "#b6c1c5",
                  borderRadius: 8,
                  fontSize: 13,
                  fontWeight: 700,
                  cursor:
                    issuing ? "wait" : anyDirty || isDraft ? "pointer" : "not-allowed",
                  whiteSpace: "nowrap",
                  // v58.7: same width reservation as Save — "Issuing…"
                  // must not reflow the row.
                  minWidth: 110,
                }}
              >
                {issuing
                  ? tr("Issuing…")
                  : `${tr("Issue")} (v${initialIssue.issueNum + 1})`}
              </button>
            </div>
            {saveStatus ? (
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  color: saveStatus.kind === "ok" ? "var(--teal-700, #1d6c7b)" : "#8b2f2f",
                  textAlign: "right",
                }}
              >
                {saveStatus.text}
              </span>
            ) : null}
          </div>
        </div>

        {/* Customer — pinned below the identity row. Mirrors the picker
            on /start (Existing / New customer tabs, search input, picked
            pill with Change button, new-customer form fields). Selecting
            an existing customer immediately fires an identity PUT so the
            customer_id persists without waiting for Save. New-customer
            creation is form-only for now — see the TODO below. */}
        <div className="fe-customer-inline">
          <CustomerSection
            customerId={customerId}
            customerName={customerName}
            customerShipTo={customerShipTo}
            customerMode={customerMode}
            editing={editingCustomer}
            search={customerSearch}
            results={customerResults}
            customerNameManual={customerNameManual}
            onSetMode={setCustomerMode}
            onSearchChange={setCustomerSearch}
            onPick={pickCustomer}
            onCustomerNameManualChange={setCustomerNameManual}
            onClear={clearCustomer}
            onStartEdit={() => setEditingCustomer(true)}
          />
        </div>

        {/* Label claims — active-ingredient claim rows under the identity
            row. Each claim pins to a raw material and carries an amount +
            unit (mcg / mg / g, defaulting to mg). Stored on the version so
            claim edits participate in version history. */}
        <LabelClaimsSection
          claims={labelClaims}
          rawMaterials={rawMaterials}
          onAdd={addLabelClaim}
          onUpdate={updateLabelClaim}
          onRemove={removeLabelClaim}
          ingredients={ingredients}
          benchBatchG={benchBatchG}
          wetCastPieceWeightG={wetCastPieceWeightG}
          gummyPieceWeightG={gummyPieceWeightG}
          onReorder={(fromId, toId) =>
            setLabelClaims((prev) => {
              const fromIdx = prev.findIndex((c) => c.id === fromId);
              const toIdx = prev.findIndex((c) => c.id === toId);
              if (fromIdx < 0 || toIdx < 0) return prev;
              const next = [...prev];
              const [moved] = next.splice(fromIdx, 1);
              next.splice(toIdx, 0, moved);
              return next;
            })
          }
        />

        {/* d line — dotted print-only divider under Label Claims, closes
            out the Product Details section on the printed page. Hidden
            on-screen via .fe-d-line default in the print stylesheet. */}
        <hr className="fe-d-line" />

        {/* Version / Updated / by meta strip now lives above the identity
            card, inside /formulas/[id]/page.tsx — it renders identically
            regardless of the tab you're on and doesn't scroll with the
            sticky header. */}
      </div>

      {/* ============ Tab bar ============ */}
      <div
        role="tablist"
        className="fe-print-hide"
        style={{
          display: "flex",
          gap: 4,
          borderBottom: "2px solid var(--line, #e3dcc9)",
          marginBottom: 16,
        }}
      >
        <TabButton active={tab === "bench"} onClick={() => setTab("bench")}>
          Bench top
        </TabButton>
        <TabButton active={tab === "scale"} onClick={() => setTab("scale")}>
          Scale up
        </TabButton>
        <TabButton active={tab === "label"} onClick={() => setTab("label")}>
          Supplement Facts
        </TabButton>
        <TabButton active={tab === "cost"} onClick={() => setTab("cost")}>
          Costing
        </TabButton>
      </div>

      {/* ============ Tab content ============
          When `printing` is on we always show the Bench top view — the
          print output is scoped to bench per the R&D spec-sheet spec. */}
      {/* v55: printing from the Scale up tab prints the SCALE-UP sheet;
          v66: printing from the Costing tab prints the COSTING sheet;
          every other tab prints the bench sheet as before. */}
      {(tab === "bench" ||
        (printing && tab !== "scale" && tab !== "cost" && tab !== "label")) && (
        <>
          <BenchTopTab
            benchBatchG={benchBatchG}
            setBenchBatchG={setBenchBatchG}
            gummyPieceWeightG={gummyPieceWeightG}
            setGummyPieceWeightG={setGummyPieceWeightG}
            wetCastPieceWeightG={wetCastPieceWeightG}
            setWetCastPieceWeightG={setWetCastPieceWeightG}
            primaryBlendG={computeCarryOverPrimaryNetG({
              // Primary blend (cooked) = pre-cook rows net of moisture
              // loss. Mirrors the "Primary Blend Carry Over" total on
              // the Cooked card so the summary card and the carry-over
              // subsection always agree — including per-ingredient
              // default moisture-loss values (see carryOverDefaultMoisturePct)
              // AND the water auto-balance rule (see computeCarryOverWaterPct).
              preCookRows: phaseIngredients.groups["pre-cook"],
              benchBatchG,
              secondaryG: phaseIngredients.groups["cooked"].reduce(
                (s, r) => s + (Number(r.grams) || 0),
                0,
              ),
              finalG: phaseIngredients.groups["final"].reduce(
                (s, r) => s + (Number(r.grams) || 0),
                0,
              ),
            })}
            secondaryBlendG={phaseIngredients.groups["cooked"].reduce(
              (s, r) => s + (Number(r.grams) || 0),
              0,
            )}
            finalBlendG={phaseIngredients.groups["final"].reduce(
              (s, r) => s + (Number(r.grams) || 0),
              0,
            )}
            residualMoistureTotalPct={computeGrandResidualPct({
              preCookRows: phaseIngredients.groups["pre-cook"],
              secondaryRows: phaseIngredients.groups["cooked"],
              finalRows: phaseIngredients.groups["final"],
              benchBatchG,
            })}
            sugarSyrupRatio={computeSugarSyrupRatio({
              // Match Excel column G: dry/dry ratio computed off the
              // Primary Blend Carry Over rows. Sugar row = name contains
              // "sugar"; Syrup row = name contains "syrup" or "tapioca".
              preCookRows: phaseIngredients.groups["pre-cook"],
              rmById,
            })}
          />
          {/* Blend-phase sections. Currently only Pre-cook is rendered;
              Secondary + Final will drop in the same way as the recipe
              modeling continues. Order matches the physical sheet. */}
          <BlendSectionCard
            phase="pre-cook"
            rows={phaseIngredients.groups["pre-cook"]}
            rawMaterials={rawMaterials}
            rmById={rmById}
            savedSolutions={savedSolutions}
            onUpdate={updateRow}
            onAddRow={() => addRowForPhase("pre-cook")}
            onAddSolution={() => addSolutionForPhase("pre-cook")}
            onAddSavedSolution={(s) => addSavedSolutionForPhase("pre-cook", s)}
            onSaveSolutionToLibrary={saveSolutionToLibrary}
            canRemoveSolution={isAdmin}
            onRemoveSavedSolution={removeSolutionFromLibrary}
            onRemoveRow={removeRow}
            onReorderRow={reorderRow}
            processNote={processNotes["pre-cook"] ?? ""}
            defaultProcessNote={DEFAULT_PROCESS_NOTES["pre-cook"] ?? ""}
            onProcessNoteChange={(text) => setPhaseProcessNote("pre-cook", text)}
            sectionUnitValue={preCookUnit}
            onSectionUnitChange={setPreCookUnit}
            // v83.2: claim context — without these the Primary Blend
            // can't recognize claim-sourced rows, so an active placed
            // here rendered as a plain row and its Overage column
            // couldn't compute (baseG needs the claim + piece weights).
            benchBatchG={benchBatchG}
            labelClaims={labelClaims}
            gummyPieceWeightG={gummyPieceWeightG}
            wetCastPieceWeightG={wetCastPieceWeightG}
            printing={printing}
          />
          <BlendSectionCard
            phase="cooked"
            rows={phaseIngredients.groups["cooked"]}
            rawMaterials={rawMaterials}
            rmById={rmById}
            savedSolutions={savedSolutions}
            onUpdate={updateRow}
            onAddRow={() => addRowForPhase("cooked")}
            onAddSolution={() => addSolutionForPhase("cooked")}
            onAddSavedSolution={(s) => addSavedSolutionForPhase("cooked", s)}
            onSaveSolutionToLibrary={saveSolutionToLibrary}
            canRemoveSolution={isAdmin}
            onRemoveSavedSolution={removeSolutionFromLibrary}
            onRemoveRow={removeRow}
            onReorderRow={reorderRow}
            processNote={processNotes["cooked"] ?? ""}
            defaultProcessNote={DEFAULT_PROCESS_NOTES["cooked"] ?? ""}
            onProcessNoteChange={(text) => setPhaseProcessNote("cooked", text)}
            cookingProcessNote={processNotes["cooking"] ?? ""}
            defaultCookingProcessNote={DEFAULT_PROCESS_NOTES["cooking"] ?? ""}
            onCookingProcessNoteChange={(text) => setPhaseProcessNote("cooking", text)}
            finalRows={phaseIngredients.groups["final"]}
            onAddFinalRow={() => addRowForPhase("final")}
            onAddFinalSolution={() => addSolutionForPhase("final")}
            onAddSavedFinalSolution={(s) => addSavedSolutionForPhase("final", s)}
            finalProcessNote={processNotes["final"] ?? ""}
            defaultFinalProcessNote={DEFAULT_PROCESS_NOTES["final"] ?? ""}
            onFinalProcessNoteChange={(text) => setPhaseProcessNote("final", text)}
            carryOverRows={phaseIngredients.groups["pre-cook"]}
            carryOverUnit={preCookUnit}
            benchBatchG={benchBatchG}
            labelClaims={labelClaims}
            gummyPieceWeightG={gummyPieceWeightG}
            wetCastPieceWeightG={wetCastPieceWeightG}
            printing={printing}
          />
        </>
      )}
      {tab === "scale" && (
        <div className="fe-scale-cards" style={{ display: "flex", gap: 14, alignItems: "stretch", flexWrap: "wrap", marginBottom: 14 }}>
          <ScaleUpBatchSetupCard
            batchKg={batchKg}
            setBatchKg={setBatchKg}
            cfaBatchKg={cfaBatchKg}
            setCfaBatchKg={setCfaBatchKg}
            targetYieldUnits={targetYieldUnits}
            setTargetYieldUnits={setTargetYieldUnits}
            gummyPieceWeightG={gummyPieceWeightG}
            setGummyPieceWeightG={setGummyPieceWeightG}
            wetCastPieceWeightG={wetCastPieceWeightG}
            setWetCastPieceWeightG={setWetCastPieceWeightG}
          />
          {/* Batch Yields (formerly "Place Holder") — per-batch gummy
              counts and how many batches the Target Yield requires. */}
          <MetricCard title="Batch Yields">
            <MetricReadout
              label="Gummies / batch (Cooked Primary Blend)"
              display={fmtMetricInt(scaleUpGummiesOf(scaleUp.carryKg))}
            />
            <MetricReadout
              label="QTY of Primary Blend Batches"
              display={fmtQtyBatches(scaleUpGummiesOf(scaleUp.carryKg))}
            />
            <MetricReadout
              label="Gummies / batch (CFA Batch)"
              display={fmtMetricInt(scaleUpGummiesOf(scaleUp.grandCfaKg))}
            />
            <MetricReadout
              label="QTY of CFA Batches"
              display={fmtQtyBatches(scaleUpGummiesOf(scaleUp.grandCfaKg))}
            />
          </MetricCard>
          {/* Daily Metrics — batches/day input plus the daily throughput
              chain derived from the shared scale-up model. */}
          <MetricCard title="Daily Metrics">
            <MetricInputRow
              label="Batches / day (Primary Blend)"
              value={batchesPerDay}
              onChange={setBatchesPerDay}
              min={1}
            />
            <MetricReadout
              label="Total daily kg (pre-cook blend)"
              display={`${(batchKg * batchesPerDay).toLocaleString("en-US", { maximumFractionDigits: 1 })} kg`}
            />
            <MetricReadout
              label="CFA Batches / day"
              display={(cfaBatchKg > 0
                ? (scaleUp.carryKg * batchesPerDay) / cfaBatchKg
                : 0
              ).toLocaleString("en-US", { maximumFractionDigits: 2 })}
            />
            <MetricReadout
              label="Daily Yield (gummies)"
              display={fmtMetricInt(scaleUpDailyYield)}
            />
            <MetricReadout
              label="Production Days"
              display={(scaleUpDailyYield > 0
                ? targetYieldUnits / scaleUpDailyYield
                : 0
              ).toLocaleString("en-US", { maximumFractionDigits: 2 })}
            />
          </MetricCard>
          {/* Efficiencies — loss input + effective-yield readout. */}
          <MetricCard title="Efficiencies">
            <MetricInputRow
              label="Fixed loss / day"
              value={fixedLossKgPerDay}
              onChange={setFixedLossKgPerDay}
              suffix="kg"
              min={0}
            />
            <MetricReadout
              label="Effective daily yield"
              display={`${Format.pct(cost.dailyEffectiveYield * 100)}%`}
            />
          </MetricCard>
          {/* Key Indicators — same indicators as the bench top tab.
              Both are ratios of the same rows the scale-up cards scale,
              so they're derived through the identical shared helpers. */}
          <MetricCard title="Key Indicators">
            {(() => {
              const resid = computeGrandResidualPct({
                preCookRows: phaseIngredients.groups["pre-cook"],
                secondaryRows: phaseIngredients.groups["cooked"],
                finalRows: phaseIngredients.groups["final"],
                benchBatchG,
              });
              const ratio = computeSugarSyrupRatio({
                preCookRows: phaseIngredients.groups["pre-cook"],
                rmById,
              });
              return (
                <>
                  <BenchTopReadout
                    label="Residual Moisture Total"
                    valueText={Format.pctCompact(resid)}
                    suffix="%"
                  />
                  <BenchTopReadout
                    label="Sugar (dry)"
                    valueText={ratio ? Format.pctCompact(ratio.sugarPct) : "—"}
                    suffix="%"
                  />
                  <BenchTopReadout
                    label="Syrup (dry)"
                    valueText={ratio ? Format.pctCompact(ratio.syrupPct) : "—"}
                    suffix="%"
                  />
                </>
              );
            })()}
          </MetricCard>
        </div>
      )}
      {/* v55: print-only scale-up summary ledger — the metric cards
          above collapse into this definition list on paper, mirroring
          the bench sheet's Batch Setup / Key Indicators summary. */}
      {tab === "scale" && (
        <dl className="fe-simple-summary">
          {/* v55.1: Target Yield leads (matches the Batch Setup card). */}
          <SummaryRow
            label="Target Yield"
            value={
              targetYieldUnits > 0
                ? `${targetYieldUnits.toLocaleString("en-US")} ${tr("gummies")}`
                : "—"
            }
          />
          <SummaryRow
            label="Batch size (pre-cook blend)"
            value={`${batchKg.toLocaleString("en-US")} kg`}
          />
          <SummaryRow
            label="CFA Batch Size"
            value={`${cfaBatchKg.toLocaleString("en-US")} kg`}
          />
          <SummaryRow
            label="Finished piece weight (dry)"
            value={`${Format.grams(gummyPieceWeightG)} g`}
          />
          <SummaryRow
            label="Cast weight (wet)"
            value={`${Format.grams(wetCastPieceWeightG)} g`}
          />
          <SummaryRow
            label="Gummies / batch (Cooked Primary Blend)"
            value={fmtMetricInt(scaleUpGummiesOf(scaleUp.carryKg))}
          />
          <SummaryRow
            label="QTY of Primary Blend Batches"
            value={fmtQtyBatches(scaleUpGummiesOf(scaleUp.carryKg))}
          />
          <SummaryRow
            label="Gummies / batch (CFA Batch)"
            value={fmtMetricInt(scaleUpGummiesOf(scaleUp.grandCfaKg))}
          />
          <SummaryRow
            label="QTY of CFA Batches"
            value={fmtQtyBatches(scaleUpGummiesOf(scaleUp.grandCfaKg))}
          />
          <SummaryRow
            label="Batches / day (Primary Blend)"
            value={String(batchesPerDay)}
          />
          <SummaryRow
            label="Total daily kg (pre-cook blend)"
            value={`${(batchKg * batchesPerDay).toLocaleString("en-US", { maximumFractionDigits: 1 })} kg`}
          />
          <SummaryRow
            label="CFA Batches / day"
            value={(cfaBatchKg > 0
              ? (scaleUp.carryKg * batchesPerDay) / cfaBatchKg
              : 0
            ).toLocaleString("en-US", { maximumFractionDigits: 2 })}
          />
          <SummaryRow
            label="Daily Yield (gummies)"
            value={fmtMetricInt(scaleUpDailyYield)}
          />
          <SummaryRow
            label="Production Days"
            value={(scaleUpDailyYield > 0
              ? targetYieldUnits / scaleUpDailyYield
              : 0
            ).toLocaleString("en-US", { maximumFractionDigits: 2 })}
          />
          <SummaryRow
            label="Fixed loss / day"
            value={`${fixedLossKgPerDay.toLocaleString("en-US")} kg`}
          />
          <SummaryRow
            label="Effective daily yield"
            value={`${Format.pct(cost.dailyEffectiveYield * 100)}%`}
          />
          <SummaryRow
            label="Residual Moisture Total"
            value={`${Format.pctCompact(
              computeGrandResidualPct({
                preCookRows: phaseIngredients.groups["pre-cook"],
                secondaryRows: phaseIngredients.groups["cooked"],
                finalRows: phaseIngredients.groups["final"],
                benchBatchG,
              }),
            )}%`}
          />
          {(() => {
            const ratio = computeSugarSyrupRatio({
              preCookRows: phaseIngredients.groups["pre-cook"],
              rmById,
            });
            return (
              <>
                <SummaryRow
                  label="Sugar (dry)"
                  value={ratio ? `${Format.pctCompact(ratio.sugarPct)}%` : "—"}
                />
                <SummaryRow
                  label="Syrup (dry)"
                  value={ratio ? `${Format.pctCompact(ratio.syrupPct)}%` : "—"}
                />
              </>
            );
          })()}
        </dl>
      )}
      {/* v69: scenario sub-tabs — cost out what-if quantities. The pill
          strip swaps the yield the whole Costing tab computes against;
          Base is the Scale-up Target Yield. Scenario list saves with
          the formula; the selection is screen-local.
          v85.0: each pill also owns its labor / overhead / lab /
          cost-source parameters — see selectCostScenario. */}
      {tab === "cost" && !printing ? (
        <div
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
            {tr("Scenarios")}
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
            return (
              <>
                {renamingScenarioId === "__base__" ? (
                  <input
                    autoFocus
                    type="text"
                    defaultValue={costBaseName || "Base"}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === "Escape")
                        (e.target as HTMLInputElement).blur();
                    }}
                    onBlur={(e) => {
                      const name = e.target.value.trim();
                      if (name) setCostBaseName(name);
                      setRenamingScenarioId(null);
                    }}
                    className="pricing__input"
                    style={{
                      flex: "0 0 auto",
                      width: 140,
                      fontSize: 12,
                      fontWeight: 700,
                      borderRadius: 999,
                      padding: "6px 14px",
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => selectCostScenario(null)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setRenamingScenarioId("__base__");
                    }}
                    title="Right-click to rename"
                    style={pillStyle(activeScenarioId === null)}
                  >
                    {costBaseName === "Base" ? tr("Base") : costBaseName} —{" "}
                    {Math.round(targetYieldUnits).toLocaleString("en-US")}
                  </button>
                )}
                {costScenarios.map((s) => {
                  const active = activeScenarioId === s.id;
                  if (renamingScenarioId === s.id) {
                    // v69.2: in-place rename (right-click opens; Enter /
                    // blur commits).
                    return (
                      <input
                        key={s.id}
                        autoFocus
                        type="text"
                        defaultValue={s.name}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === "Escape")
                            (e.target as HTMLInputElement).blur();
                        }}
                        onBlur={(e) => {
                          const name = e.target.value.trim();
                          if (name)
                            setCostScenarios((prev) =>
                              prev.map((x) =>
                                x.id === s.id ? { ...x, name } : x,
                              ),
                            );
                          setRenamingScenarioId(null);
                        }}
                        className="pricing__input"
                        style={{
                          width: 140,
                          fontSize: 12,
                          fontWeight: 700,
                          borderRadius: 999,
                          padding: "6px 14px",
                        }}
                      />
                    );
                  }
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => selectCostScenario(s.id)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setRenamingScenarioId(s.id);
                      }}
                      onMouseEnter={() => setHoveredScenarioId(s.id)}
                      onMouseLeave={() => setHoveredScenarioId(null)}
                      title="Right-click to rename"
                      style={pillStyle(active)}
                    >
                      {s.name || tr("Scenario")} —{" "}
                      {Math.round(s.qty).toLocaleString("en-US")}
                      {hoveredScenarioId === s.id ? (
                        <span
                          role="button"
                          aria-label="Delete scenario"
                          onClick={(e) => {
                            e.stopPropagation();
                            // v85.0: deleting the pill you're on drops its
                            // params and restores Base's stashed ones.
                            if (activeScenarioId === s.id)
                              selectCostScenario(null, { discardActive: true });
                            setCostScenarios((prev) =>
                              prev.filter((x) => x.id !== s.id),
                            );
                            setHoveredScenarioId(null);
                          }}
                          style={{
                            marginLeft: 8,
                            fontWeight: 700,
                            opacity: 0.75,
                          }}
                        >
                          ×
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </>
            );
          })()}
          <button
            type="button"
            onClick={() => {
              addCostScenario(
                "sc_" + Math.random().toString(36).slice(2, 9),
                tr("Scenario"),
              );
            }}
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
            + {tr("Scenario")}
          </button>
        </div>
      ) : null}
      {tab === "cost" && (
        <CostTab
          cost={cost}
          targetYieldUnits={costYieldUnits}
          materialCostPerGummy={
            !costingModel.costMissing && costYieldUnits > 0
              ? costingModel.costSum / costYieldUnits
              : null
          }
          laborCostPerGummy={laborCostPerGummy}
          overheadCostPerGummy={overheadCostPerGummy}
          labTestingCostPerGummy={labTestingCostPerGummy}
          topDec={topDec}
          onTopDecChange={setTopDec}
          pieceWeightG={gummyPieceWeightG}
          batchesPerDay={batchesPerDay}
          cfaBatchesPerDay={
            cfaBatchKg > 0 ? (scaleUp.carryKg * batchesPerDay) / cfaBatchKg : 0
          }
          batchSizeKg={batchKg}
          cfaBatchSizeKg={cfaBatchKg}
          lineCrewQty={(productionLeaders ?? 1) + (productionOperators ?? 5)}
          onScenarioQtyChange={
            activeScenarioId
              ? (n: number) =>
                  setCostScenarios((prev) =>
                    prev.map((s) =>
                      s.id === activeScenarioId ? { ...s, qty: n } : s,
                    ),
                  )
              : null
          }
        />
      )}

      {/* ============ Ingredient table (shared) ============
          Bench top no longer renders the shared/legacy ingredient table —
          per-blend cards cover ingredients fully. On Scale up + Material
          costing tabs the flat table still shows EVERY row so the rep
          sees production-side totals across all phases in one place. */}
      {/* v51: Scale up shows a table DERIVED from the bench-top blends
          (read-only; batch size ≡ Total Primary Blend). The legacy
          manual IngredientTable remains only on Material costing until
          that tab gets the same treatment. */}
      {tab === "scale" ? (
        <ScaleUpBlendCards
          groups={phaseIngredients.groups}
          rmById={rmById}
          batchKg={batchKg}
          cfaBatchKg={cfaBatchKg}
          benchBatchG={benchBatchG}
          labelClaims={labelClaims}
          gummyPieceWeightG={gummyPieceWeightG}
          wetCastPieceWeightG={wetCastPieceWeightG}
        />
      ) : null}

      {/* ============ Label tab — Supplement Facts panel (v81) ============
          FDA 101.36-style panel generated from the Label Claim section.
          Serving-size sub-tabs work like Costing scenarios: base = 1
          gummy; each variant re-renders the panel at its own serving
          count (amounts and %DV scale). %DV auto-fills from the FDA
          Daily Value table; both the row name and the %DV are editable
          in place (overrides persist with the formula). */}
      {tab === "label" && !printing ? (
        <div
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
            {tr("Serving Size")}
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
            return (
              <>
                {renamingLabelVariantId === "__base__" ? (
                  <input
                    autoFocus
                    type="text"
                    defaultValue={labelBaseName || "1 Gummy"}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === "Escape")
                        (e.target as HTMLInputElement).blur();
                    }}
                    onBlur={(e) => {
                      const nm = e.target.value.trim();
                      if (nm) setLabelBaseName(nm);
                      setRenamingLabelVariantId(null);
                    }}
                    className="pricing__input"
                    style={{
                      flex: "0 0 auto",
                      width: 140,
                      fontSize: 12,
                      fontWeight: 700,
                      borderRadius: 999,
                      padding: "6px 14px",
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => setActiveLabelVariantId(null)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setRenamingLabelVariantId("__base__");
                    }}
                    title="Right-click to rename"
                    style={pillStyle(activeLabelVariantId === null)}
                  >
                    {labelBaseName || "1 Gummy"}
                  </button>
                )}
                {labelVariants.map((v) => {
                  const active = activeLabelVariantId === v.id;
                  if (renamingLabelVariantId === v.id) {
                    return (
                      <input
                        key={v.id}
                        autoFocus
                        type="text"
                        defaultValue={v.name}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === "Escape")
                            (e.target as HTMLInputElement).blur();
                        }}
                        onBlur={(e) => {
                          const nm = e.target.value.trim();
                          if (nm)
                            setLabelVariants((prev) =>
                              prev.map((x) =>
                                x.id === v.id ? { ...x, name: nm } : x,
                              ),
                            );
                          setRenamingLabelVariantId(null);
                        }}
                        className="pricing__input"
                        style={{
                          width: 140,
                          fontSize: 12,
                          fontWeight: 700,
                          borderRadius: 999,
                          padding: "6px 14px",
                        }}
                      />
                    );
                  }
                  return (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() => setActiveLabelVariantId(v.id)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setRenamingLabelVariantId(v.id);
                      }}
                      onMouseEnter={() => setHoveredLabelVariantId(v.id)}
                      onMouseLeave={() => setHoveredLabelVariantId(null)}
                      title="Right-click to rename"
                      style={pillStyle(active)}
                    >
                      {v.name || tr("Serving")}
                      {hoveredLabelVariantId === v.id ? (
                        <span
                          role="button"
                          aria-label="Delete serving size"
                          onClick={(e) => {
                            e.stopPropagation();
                            setLabelVariants((prev) =>
                              prev.filter((x) => x.id !== v.id),
                            );
                            if (activeLabelVariantId === v.id)
                              setActiveLabelVariantId(null);
                            setHoveredLabelVariantId(null);
                          }}
                          style={{
                            marginLeft: 8,
                            fontWeight: 700,
                            opacity: 0.75,
                          }}
                        >
                          ×
                        </span>
                      ) : null}
                    </button>
                  );
                })}
                {/* v84.9: "+ Serving Size" asks for the count up front —
                    the button swaps to a gummies-per-serving input;
                    Enter/blur creates the tab, Escape cancels. */}
                {addingLabelVariant ? (
                  <input
                    autoFocus
                    type="number"
                    min={1}
                    step={1}
                    defaultValue={labelVariants.length + 2}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        (e.target as HTMLInputElement).dataset.cancel = "1";
                        (e.target as HTMLInputElement).blur();
                      } else if (e.key === "Enter") {
                        (e.target as HTMLInputElement).blur();
                      }
                    }}
                    onBlur={(e) => {
                      setAddingLabelVariant(false);
                      if (e.target.dataset.cancel === "1") return;
                      const g = Math.max(
                        1,
                        Math.round(Number(e.target.value) || 0),
                      );
                      if (!Number.isFinite(g) || g < 1) return;
                      const id =
                        "sv_" + Math.random().toString(36).slice(2, 9);
                      setLabelVariants((prev) => [
                        ...prev,
                        {
                          id,
                          name: g === 1 ? "1 Gummy" : `${g} Gummies`,
                          gummiesPerServing: g,
                          servingsPerContainer: null,
                        },
                      ]);
                      setActiveLabelVariantId(id);
                    }}
                    title="Gummies per serving for the new tab"
                    // fe-overage-input hides the number spinners so the
                    // box stays as compact as the pills beside it.
                    className="pricing__input fe-overage-input"
                    style={{
                      // flex 0 0 auto defeats .pricing__input's flex: 1,
                      // which otherwise stretches the box across the
                      // whole strip.
                      flex: "0 0 auto",
                      width: 48,
                      fontSize: 12,
                      fontWeight: 700,
                      borderRadius: 999,
                      padding: "6px 10px",
                      textAlign: "center",
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => setAddingLabelVariant(true)}
                    title="Add a serving-size tab — you'll be asked how many gummies per serving"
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
                    + {tr("Serving Size")}
                  </button>
                )}
              </>
            );
          })()}
        </div>
      ) : null}

      {tab === "label"
        ? (() => {
            const activeVariant =
              labelVariants.find((v) => v.id === activeLabelVariantId) ?? null;
            const perServing = Math.max(
              1,
              activeVariant?.gummiesPerServing ?? 1,
            );
            const servingsCount = activeVariant
              ? activeVariant.servingsPerContainer
              : labelServingsPerContainer;
            const servingLabel = activeVariant
              ? activeVariant.name
              : labelBaseName || "1 Gummy";

            // FDA-style display helpers: grams to the nearest whole
            // ("<1 g" under half), %DV to the nearest whole with the *
            // footnote marker.
            const fmtG = (x: number): string =>
              x > 0 && x < 0.5 ? "<1 g" : `${Math.round(x)} g`;

            // Full display-name resolution: custom → curated by id →
            // curated by fp_code → bare fp_code. The earlier version
            // skipped the fp_code paths, which silently DROPPED every
            // Fishbowl-picked row (flavors, colors, citric acid…) from
            // the panel.
            const panelName = (r: {
              customName?: string | null;
              rawMaterialId?: string | null;
              rawMaterialFpCode?: string | null;
            }): string => {
              const custom = (r.customName ?? "").trim();
              if (custom) return custom;
              const hit =
                (r.rawMaterialId && rmById.get(r.rawMaterialId)) ||
                (r.rawMaterialFpCode
                  ? rawMaterials.find(
                      (x) =>
                        (x.fpCode ?? "").toUpperCase() ===
                        (r.rawMaterialFpCode ?? "").toUpperCase(),
                    ) ?? null
                  : null);
              if (hit) return (hit.name ?? "").trim();
              return (r.rawMaterialFpCode ?? "").trim();
            };

            // Panel rows straight from the Label Claim section, in its
            // (drag-and-drop) order.
            const rows = (labelClaims ?? []).map((c) => {
              const resolvedName = panelName(c);
              const displayName =
                labelNameOverrides[c.id] !== undefined
                  ? labelNameOverrides[c.id]
                  : resolvedName;
              const amountPerServing = (c.amount || 0) * perServing;
              const override = labelDvOverrides[c.id];
              // Overrides are stored per single gummy so every serving
              // variant scales them consistently.
              const autoPct = percentDailyValue(
                displayName,
                amountPerServing,
                c.unit,
              );
              const pct =
                override !== undefined
                  ? override === null
                    ? null
                    : override * perServing
                  : autoPct;
              return {
                id: c.id,
                displayName,
                resolvedName,
                amountPerServing,
                unit: c.unit,
                pct,
                hasOverride: override !== undefined,
              };
            });
            // Auto nutrition estimate (v81.3) — so Calories / Carbs /
            // Sugars appear on EVERY panel without manual entry. Built
            // from the blend: each non-active, non-water row's grams net
            // of its default cook-off moisture, classified by name into
            // sugars (sugar/syrup/tapioca/glucose…) and other carbs
            // (pectin/starch/maltodextrin/sugar alcohols…), then scaled
            // so the finished gummy's piece weight is allocated across
            // the net solids. All added sugars in a manufactured gummy
            // count as Added Sugars. Calories = 4 kcal/g of carbs with
            // FDA rounding. These are ESTIMATES — the Panel Settings
            // fields override them per gummy, and FDA whole-gram
            // rounding absorbs most of the model's slack (it ignores
            // residual moisture retained in the finished piece).
            const nutritionAuto = (() => {
              let totalNet = 0;
              let sugarNet = 0;
              let carbExtraNet = 0;
              let fiberNet = 0;
              let sodiumNetMg = 0;
              for (const r of ingredients) {
                if (r.sourceLabelClaimId) continue;
                if (isWaterRow(r)) continue;
                const g = Number(r.grams) || 0;
                if (g <= 0) continue;
                const rawLoss = Number(r.moistureLossPct);
                const lossPct = Number.isFinite(rawLoss)
                  ? rawLoss
                  : carryOverDefaultMoisturePct(r);
                const net =
                  g * (1 - Math.min(100, Math.max(0, lossPct)) / 100);
                if (net <= 0) continue;
                totalNet += net;
                const nm = panelName(r).toLowerCase();
                const isSugarish =
                  /sugar|syrup|tapioca|glucose|fructose|dextrose|sucrose|honey|agave|juice concentrate/.test(
                    nm,
                  ) && !/sugar[- ]?free/.test(nm);
                const isCarbExtra =
                  /pectin|starch|maltodextrin|inulin|fiber|fibre|polydextrose|sorbitol|maltitol|xylitol|erythritol|allulose/.test(
                    nm,
                  );
                if (isSugarish) sugarNet += net;
                else if (isCarbExtra) carbExtraNet += net;
                // Fiber subset of the carb extras (pectin is an
                // FDA-recognized dietary fiber).
                if (/pectin|inulin|fiber|fibre|polydextrose/.test(nm)) {
                  fiberNet += net;
                }
                // Sodium contributors: trisodium citrate ≈ 23.4% Na by
                // weight (solids), salt ≈ 39.3%, sodium benzoate ≈ 16%.
                if (/sodium citrate/.test(nm)) sodiumNetMg += net * 0.234 * 1000;
                else if (/\bsalt\b/.test(nm)) sodiumNetMg += net * 0.393 * 1000;
                else if (/sodium benzoate/.test(nm))
                  sodiumNetMg += net * 0.16 * 1000;
              }
              const piece = gummyPieceWeightG || 0;
              if (totalNet <= 0 || piece <= 0)
                return {
                  calories: null as number | null,
                  carbsG: null as number | null,
                  sugarsG: null as number | null,
                  addedSugarsG: null as number | null,
                  fiberG: null as number | null,
                  sodiumMg: null as number | null,
                };
              const scale = piece / totalNet;
              const sugars = sugarNet * scale;
              const carbs = (sugarNet + carbExtraNet) * scale;
              const calRaw = carbs * 4;
              const calories =
                calRaw < 50
                  ? Math.round(calRaw / 5) * 5
                  : Math.round(calRaw / 10) * 10;
              return {
                calories,
                carbsG: carbs,
                sugarsG: sugars,
                addedSugarsG: sugars,
                fiberG: fiberNet * scale,
                sodiumMg: sodiumNetMg * scale,
              };
            })();

            // Effective per-gummy values: operator override ?? estimate.
            const effCalories =
              labelNutrition.calories ?? nutritionAuto.calories;
            const effCarbs = labelNutrition.carbsG ?? nutritionAuto.carbsG;
            const effSugars = labelNutrition.sugarsG ?? nutritionAuto.sugarsG;
            const effAddedSugars =
              labelNutrition.addedSugarsG ?? nutritionAuto.addedSugarsG;
            const effFiber = labelNutrition.fiberG ?? nutritionAuto.fiberG;
            const effSodium =
              labelNutrition.sodiumMg ?? nutritionAuto.sodiumMg;
            // Declaration thresholds: fiber shows from 0.5 g/serving
            // (rounds to ≥1 g), sodium from 5 mg/serving — below those
            // FDA treats them as not significant and the row is omitted.
            const nFiber =
              effFiber != null && effFiber * perServing >= 0.5
                ? effFiber * perServing
                : labelNutrition.fiberG != null
                  ? effFiber! * perServing
                  : null;
            const nSodiumRaw =
              effSodium != null ? effSodium * perServing : null;
            const nSodium =
              nSodiumRaw != null &&
              (nSodiumRaw >= 5 || labelNutrition.sodiumMg != null)
                ? nSodiumRaw <= 140
                  ? Math.round(nSodiumRaw / 5) * 5
                  : Math.round(nSodiumRaw / 10) * 10
                : null;
            const nCalories =
              effCalories != null
                ? Math.round(effCalories * perServing)
                : null;
            const nCarbs = effCarbs != null ? effCarbs * perServing : null;
            const nSugars = effSugars != null ? effSugars * perServing : null;
            const nAddedSugars =
              effAddedSugars != null ? effAddedSugars * perServing : null;
            const anyNutrition =
              nCalories != null ||
              nCarbs != null ||
              nSugars != null ||
              nAddedSugars != null ||
              nFiber != null ||
              nSodium != null;

            // v83.7: rows suppressed from the panel display (claim +
            // recipe stay intact — e.g. fiber sources represented by
            // the Dietary Fiber line instead of active rows).
            const visibleRows = rows.filter(
              (r) => !labelHiddenRows.includes(r.id),
            );
            const hiddenRowInfos = rows.filter((r) =>
              labelHiddenRows.includes(r.id),
            );

            const anyDv =
              visibleRows.some((r) => r.pct != null) ||
              nCarbs != null ||
              nAddedSugars != null ||
              nFiber != null ||
              nSodium != null;
            const anyDagger =
              visibleRows.some((r) => r.pct == null) || nSugars != null;

            // "Other ingredients": non-claim-sourced blend rows,
            // deduped by name, descending by grams. Editable override
            // persists; null = keep tracking the formula.
            const autoOther = (() => {
              const byName = new Map<string, { name: string; g: number }>();
              for (const r of ingredients) {
                if (r.sourceLabelClaimId) continue;
                const nm = panelName(r);
                if (!nm) continue;
                const key = nm.toLowerCase();
                const prev = byName.get(key);
                const g = r.grams ?? 0;
                if (prev) prev.g += g;
                else byName.set(key, { name: nm, g });
              }
              return [...byName.values()]
                .sort((a, b) => b.g - a.g)
                .map((x) => x.name)
                .join(", ");
            })();
            const otherText = labelOtherIngredients ?? autoOther;

            // ---- Panel assistant plumbing ----------------------------------
            // Ops arrive from /api/formulas/[id]/panel-chat and are applied
            // to the ordinary label* state, so the user reviews the result
            // live and persists it with the normal Save.
            const applyPanelOps = (ops: unknown[]) => {
              for (const raw of ops) {
                if (!raw || typeof raw !== "object") continue;
                const o = raw as Record<string, unknown>;
                const op = String(o.op ?? "");
                const rowId = String(o.rowId ?? "");
                const variantId = String(o.variantId ?? "");
                if (op === "renameRow" && rowId) {
                  const row = rows.find((r) => r.id === rowId);
                  if (!row) continue;
                  const val = typeof o.name === "string" ? o.name.trim() : "";
                  setLabelNameOverrides((prev) => {
                    const next = { ...prev };
                    if (!val || val === row.resolvedName) delete next[rowId];
                    else next[rowId] = val;
                    return next;
                  });
                } else if (op === "setDv" && rowId) {
                  const n = Number(o.pct);
                  if (Number.isFinite(n))
                    setLabelDvOverrides((prev) => ({
                      ...prev,
                      [rowId]: n / perServing,
                    }));
                } else if (op === "clearDv" && rowId) {
                  setLabelDvOverrides((prev) => {
                    const next = { ...prev };
                    delete next[rowId];
                    return next;
                  });
                } else if (op === "setServingsPerContainer") {
                  const v =
                    o.value == null
                      ? null
                      : Math.max(1, Math.round(Number(o.value) || 1));
                  if (!variantId || variantId === "base")
                    setLabelServingsPerContainer(v);
                  else
                    setLabelVariants((prev) =>
                      prev.map((x) =>
                        x.id === variantId
                          ? { ...x, servingsPerContainer: v }
                          : x,
                      ),
                    );
                } else if (op === "addVariant") {
                  const id = "sv_" + Math.random().toString(36).slice(2, 9);
                  const g = Math.max(
                    1,
                    Math.round(Number(o.gummiesPerServing) || 2),
                  );
                  setLabelVariants((prev) => [
                    ...prev,
                    {
                      id,
                      name:
                        typeof o.name === "string" && o.name.trim()
                          ? o.name.trim()
                          : `${g} Gummies`,
                      gummiesPerServing: g,
                      servingsPerContainer:
                        o.servingsPerContainer == null
                          ? null
                          : Math.max(
                              1,
                              Math.round(Number(o.servingsPerContainer) || 1),
                            ),
                    },
                  ]);
                  setActiveLabelVariantId(id);
                } else if (op === "renameVariant") {
                  const nm = typeof o.name === "string" ? o.name.trim() : "";
                  if (!nm) continue;
                  if (variantId === "base") setLabelBaseName(nm);
                  else
                    setLabelVariants((prev) =>
                      prev.map((x) =>
                        x.id === variantId ? { ...x, name: nm } : x,
                      ),
                    );
                } else if (op === "setVariantServing" && variantId) {
                  const g = Math.max(
                    1,
                    Math.round(Number(o.gummiesPerServing) || 1),
                  );
                  setLabelVariants((prev) =>
                    prev.map((x) =>
                      x.id === variantId ? { ...x, gummiesPerServing: g } : x,
                    ),
                  );
                } else if (op === "deleteVariant" && variantId) {
                  setLabelVariants((prev) =>
                    prev.filter((x) => x.id !== variantId),
                  );
                  if (activeLabelVariantId === variantId)
                    setActiveLabelVariantId(null);
                } else if (op === "setNutrition") {
                  const field = String(o.field ?? "");
                  if (
                    field === "calories" ||
                    field === "carbsG" ||
                    field === "sugarsG" ||
                    field === "addedSugarsG" ||
                    field === "fiberG" ||
                    field === "sodiumMg"
                  ) {
                    const v = o.value == null ? null : Number(o.value);
                    setLabelNutrition((prev) => ({
                      ...prev,
                      [field]:
                        v != null && Number.isFinite(v) && v >= 0 ? v : null,
                    }));
                  }
                } else if (op === "setOtherIngredients") {
                  if (typeof o.text === "string")
                    setLabelOtherIngredients(o.text);
                } else if (op === "resetOtherIngredients") {
                  setLabelOtherIngredients(null);
                } else if (op === "setAllergens") {
                  if (typeof o.text === "string")
                    setLabelAllergens(o.text);
                } else if (op === "hideRow" && rowId) {
                  setLabelHiddenRows((prev) =>
                    prev.includes(rowId) ? prev : [...prev, rowId],
                  );
                } else if (op === "showRow" && rowId) {
                  setLabelHiddenRows((prev) =>
                    prev.filter((id) => id !== rowId),
                  );
                }
              }
            };

            const sendPanelChat = async () => {
              const text = labelChatInput.trim();
              if ((!text && labelChatAttachments.length === 0) || labelChatBusy)
                return;
              const outgoingAttachments = labelChatAttachments;
              setLabelChatAttachments([]);
              const nextMsgs = [
                ...labelChatMessages,
                {
                  role: "user" as const,
                  content: text || "(see attachment)",
                  attachmentNames: outgoingAttachments.map((a) => a.name),
                },
              ];
              setLabelChatMessages(nextMsgs);
              setLabelChatInput("");
              setLabelChatBusy(true);
              try {
                const snapshot = {
                  activeVariantId: activeVariant?.id ?? "base",
                  servingLabel,
                  gummiesPerServing: perServing,
                  servingsPerContainer: servingsCount,
                  variants: [
                    {
                      id: "base",
                      name: labelBaseName || "1 Gummy",
                      gummiesPerServing: 1,
                      servingsPerContainer: labelServingsPerContainer,
                    },
                    ...labelVariants,
                  ],
                  rows: rows.map((r) => ({
                    id: r.id,
                    name: r.displayName,
                    amountPerServing: formatAmount(r.amountPerServing, r.unit),
                    percentDv:
                      r.pct == null
                        ? "† (not established)"
                        : formatPercentDv(r.pct),
                    dvOverridden: r.hasOverride,
                    hiddenFromPanel: labelHiddenRows.includes(r.id),
                  })),
                  otherIngredients: otherText,
                  otherIngredientsIsCustom: labelOtherIngredients != null,
                  nutritionPerGummy: {
                    calories: effCalories,
                    carbsG: effCarbs,
                    sugarsG: effSugars,
                    addedSugarsG: effAddedSugars,
                    fiberG: effFiber,
                    sodiumMg: effSodium,
                    overrides: labelNutrition,
                    note: "values are per single gummy; null override = auto-estimated from the blend",
                  },
                  allergens: labelAllergens.trim() || null,
                };
                // v83.6: read-only view of the whole formula so the
                // assistant can answer recipe questions (fiber from the
                // actual goFOS grams, batch math…) — its EDIT scope
                // stays panel-only.
                const formulaSnapshot = {
                  name: (name || "").trim(),
                  batchSetup: {
                    benchBatchG,
                    batchKg,
                    cfaBatchKg,
                    gummyPieceWeightG,
                    wetCastPieceWeightG,
                    targetYieldUnits,
                    gummiesPerBenchBatch:
                      wetCastPieceWeightG > 0
                        ? Math.round((benchBatchG / wetCastPieceWeightG) * 100) /
                          100
                        : null,
                  },
                  ingredients: ingredients.map((r) => ({
                    name: panelName(r) || "unnamed",
                    grams: Number(r.grams) || 0,
                    blendPhase: r.blendPhase ?? null,
                    isSolution: isSolutionRow(r),
                    fromLabelClaim: !!r.sourceLabelClaimId,
                    moistureLossPct: (() => {
                      const raw = Number(r.moistureLossPct);
                      return Number.isFinite(raw)
                        ? raw
                        : carryOverDefaultMoisturePct(r);
                    })(),
                  })),
                  labelClaims: (labelClaims ?? []).map((c) => ({
                    name: panelName(c),
                    claimPerGummy: c.amount,
                    unit: c.unit,
                    blend:
                      c.blendPhase === "pre-cook" ? "pre-cook" : "secondary",
                  })),
                };
                const res = await fetch(
                  `/api/formulas/${initialFormula.id}/panel-chat`,
                  {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      messages: nextMsgs.map((m) => ({
                        role: m.role,
                        content: m.content,
                      })),
                      panel: snapshot,
                      formula: formulaSnapshot,
                      attachments: outgoingAttachments,
                    }),
                  },
                );
                const json = (await res.json()) as {
                  ok: boolean;
                  reply?: string;
                  ops?: unknown[];
                  error?: string;
                };
                if (json.ok) {
                  applyPanelOps(Array.isArray(json.ops) ? json.ops : []);
                  setLabelChatMessages((m) => [
                    ...m,
                    { role: "assistant", content: json.reply || "Done." },
                  ]);
                } else if (json.error === "no_api_key") {
                  setLabelChatMessages((m) => [
                    ...m,
                    {
                      role: "assistant",
                      content:
                        "The assistant isn't enabled yet — add an ANTHROPIC_API_KEY environment variable to the Vercel project (Settings → Environment Variables) and redeploy.",
                    },
                  ]);
                } else {
                  setLabelChatMessages((m) => [
                    ...m,
                    {
                      role: "assistant",
                      content: `Something went wrong (${json.error ?? res.status}). Try again.`,
                    },
                  ]);
                }
              } catch {
                setLabelChatMessages((m) => [
                  ...m,
                  { role: "assistant", content: "Network error — try again." },
                ]);
              }
              setLabelChatBusy(false);
            };

            const hair = "1px solid #000";
            return (
              <>
              {/* Customer-facing print header (v81.2): centered logo,
                  sage eyebrow, serif product name, then a bordered
                  5-column meta card (Formula / Version / Product Code /
                  Shape / Flavor). No customer, no updated-on — this is
                  a product spec, not an order document. The generic
                  formula print header is suppressed on this tab via the
                  print CSS below. */}
              <div className="fe-print-only" style={{ marginBottom: 22 }}>
                <div style={{ textAlign: "center" }}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src="/logo.png"
                    alt="PharmaCenter"
                    style={{ height: 52, margin: "0 auto 14px" }}
                  />
                  <div
                    style={{
                      fontSize: 11.5,
                      fontWeight: 700,
                      letterSpacing: "0.26em",
                      textTransform: "uppercase",
                      color: "#7fb04f",
                    }}
                  >
                    Supplement Fact Panel
                  </div>
                  <div
                    style={{
                      fontFamily: "'Cormorant Garamond', Georgia, serif",
                      fontSize: 34,
                      fontWeight: 600,
                      color: "#0f4a56",
                      marginTop: 8,
                      lineHeight: 1.15,
                    }}
                  >
                    {(name || "Formula").trim()}
                  </div>
                </div>
                <div
                  style={{
                    marginTop: 20,
                    border: "1px solid #e3dcc9",
                    borderRadius: 10,
                    background: "#fbf8f0",
                    padding: "14px 20px",
                    display: "grid",
                    gridTemplateColumns: "repeat(5, 1fr)",
                    gap: 10,
                  }}
                >
                  {(
                    [
                      [
                        "Formula",
                        `F${String(initialFormula.formulaNumber ?? 0).padStart(4, "0")}`,
                      ],
                      [
                        "Version",
                        `v${seedVersion.versionNum}${isDraft ? " (draft)" : ""}`,
                      ],
                      ["Product Code", initialFormula.pcBkCode ?? "TBD"],
                      ["Shape", shape || "—"],
                      ["Flavor", flavor.trim() || "—"],
                    ] as Array<[string, string]>
                  ).map(([labelText, value]) => (
                    <div key={labelText}>
                      <div
                        style={{
                          fontSize: 9.5,
                          fontWeight: 700,
                          letterSpacing: "0.14em",
                          textTransform: "uppercase",
                          color: "#7fb04f",
                          marginBottom: 4,
                        }}
                      >
                        {labelText}
                      </div>
                      <div
                        style={{
                          fontSize: 13,
                          fontWeight: 700,
                          color: "#0f4a56",
                        }}
                      >
                        {value}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <div
                style={{
                  display: "flex",
                  gap: 20,
                  alignItems: "flex-start",
                  flexWrap: "wrap",
                }}
              >
                {/* ---- The panel (+ other-ingredients line below it) ----
                    v84.8: width flexes 360→720 instead of a fixed 360 so
                    long active wording ("…(Salvia officinalis) Leaf
                    Extract…") has room; it shares the row with the
                    settings column and wraps under it when cramped. */}
                <div
                  className="fe-label-wrap"
                  style={{ flex: "1 1 480px", minWidth: 360, maxWidth: 720 }}
                >
                <div
                  className="fe-label-panel"
                  style={{
                    border: "2.5px solid #000",
                    background: "#fff",
                    color: "#000",
                    padding: "6px 10px 8px",
                    fontFamily:
                      "'Helvetica Neue', Helvetica, Arial, sans-serif",
                  }}
                >
                  <div
                    style={{
                      fontSize: 27,
                      fontWeight: 900,
                      letterSpacing: "-0.01em",
                      lineHeight: 1.1,
                      paddingBottom: 4,
                    }}
                  >
                    Supplement Facts
                  </div>
                  <div
                    style={{
                      fontSize: 12.5,
                      borderTop: hair,
                      paddingTop: 3,
                    }}
                  >
                    Serving Size {servingLabel}
                  </div>
                  {servingsCount ? (
                    <div style={{ fontSize: 12.5, paddingBottom: 2 }}>
                      Servings Per Container {servingsCount}
                    </div>
                  ) : null}
                  <div
                    style={{
                      height: 7,
                      background: "#000",
                      margin: "3px 0 0",
                    }}
                  />
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "flex-end",
                      gap: 18,
                      fontSize: 10.5,
                      fontWeight: 700,
                      padding: "2px 0",
                      borderBottom: hair,
                    }}
                  >
                    <span>Amount Per Serving</span>
                    <span>% Daily Value</span>
                  </div>
                  {nCalories != null ? (
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        fontSize: 13,
                        fontWeight: 700,
                        padding: "2.5px 0",
                        borderBottom: "3px solid #000",
                      }}
                    >
                      <span>Calories</span>
                      <span>{nCalories}</span>
                    </div>
                  ) : null}
                  {nSodium != null ? (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "baseline",
                        gap: 6,
                        fontSize: 12.5,
                        padding: "2.5px 0",
                        borderBottom: hair,
                      }}
                    >
                      <span style={{ flex: 1, fontWeight: 700 }}>Sodium</span>
                      <span style={{ fontWeight: 400 }}>{nSodium} mg</span>
                      <span
                        style={{
                          width: 44,
                          textAlign: "right",
                          fontWeight: 700,
                        }}
                      >
                        {Math.round((nSodium / SODIUM_DV_MG) * 100) || "<1"}%*
                      </span>
                    </div>
                  ) : null}
                  {nCarbs != null ? (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "baseline",
                        gap: 6,
                        fontSize: 12.5,
                        padding: "2.5px 0",
                        borderBottom: hair,
                      }}
                    >
                      <span style={{ flex: 1, fontWeight: 700 }}>
                        Total Carbohydrate
                      </span>
                      <span style={{ fontWeight: 400 }}>{fmtG(nCarbs)}</span>
                      <span
                        style={{
                          width: 44,
                          textAlign: "right",
                          fontWeight: 700,
                        }}
                      >
                        {Math.round((nCarbs / CARB_DV_G) * 100) || "<1"}%*
                      </span>
                    </div>
                  ) : null}
                  {nFiber != null ? (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "baseline",
                        gap: 6,
                        fontSize: 12.5,
                        padding: "2.5px 0 2.5px 14px",
                        borderBottom: hair,
                      }}
                    >
                      <span style={{ flex: 1 }}>Dietary Fiber</span>
                      <span>{fmtG(nFiber)}</span>
                      <span
                        style={{
                          width: 44,
                          textAlign: "right",
                          fontWeight: 700,
                        }}
                      >
                        {Math.round((nFiber / FIBER_DV_G) * 100) || "<1"}%*
                      </span>
                    </div>
                  ) : null}
                  {nSugars != null ? (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "baseline",
                        gap: 6,
                        fontSize: 12.5,
                        padding: "2.5px 0 2.5px 14px",
                        borderBottom: hair,
                      }}
                    >
                      <span style={{ flex: 1 }}>Total Sugars</span>
                      <span>{fmtG(nSugars)}</span>
                      <span style={{ width: 44, textAlign: "right" }}>†</span>
                    </div>
                  ) : null}
                  {nAddedSugars != null ? (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "baseline",
                        gap: 6,
                        fontSize: 12.5,
                        padding: "2.5px 0 2.5px 28px",
                        borderBottom: hair,
                      }}
                    >
                      <span style={{ flex: 1 }}>
                        Includes {fmtG(nAddedSugars)} Added Sugars
                      </span>
                      <span
                        style={{
                          width: 44,
                          textAlign: "right",
                          fontWeight: 700,
                        }}
                      >
                        {Math.round((nAddedSugars / ADDED_SUGAR_DV_G) * 100) ||
                          "<1"}
                        %*
                      </span>
                    </div>
                  ) : null}
                  {anyNutrition ? (
                    <div
                      style={{ height: 4, background: "#000", margin: "1px 0" }}
                    />
                  ) : null}
                  {visibleRows.length === 0 ? (
                    // Empty-state only when the formula truly has no
                    // claims — when rows exist but are all HIDDEN, a
                    // fiber-only (or nutrition-only) panel is the
                    // intended result and needs no message.
                    rows.length === 0 ? (
                      <div
                        style={{
                          fontSize: 12,
                          padding: "10px 0",
                          color: "#555",
                        }}
                      >
                        No label claims yet — add actives in the Label Claim
                        section on the Bench top tab.
                      </div>
                    ) : null
                  ) : (
                    visibleRows.map((r, i) => (
                      <div
                        key={r.id}
                        style={{
                          display: "flex",
                          alignItems: "baseline",
                          gap: 6,
                          fontSize: 12.5,
                          padding: "2.5px 0",
                          borderBottom:
                            i === visibleRows.length - 1 ? undefined : hair,
                        }}
                      >
                        {printing ? (
                          // v84.8: print renders the name as wrapping
                          // text — an <input> is single-line and was
                          // silently truncating long wording on the
                          // customer document.
                          <span
                            style={{
                              flex: 1,
                              minWidth: 0,
                              whiteSpace: "normal",
                              lineHeight: 1.3,
                            }}
                          >
                            {r.displayName}
                          </span>
                        ) : (
                        <input
                          type="text"
                          value={r.displayName}
                          onChange={(e) => {
                            const val = e.target.value;
                            setLabelNameOverrides((prev) => {
                              const next = { ...prev };
                              if (val === r.resolvedName) delete next[r.id];
                              else next[r.id] = val;
                              return next;
                            });
                          }}
                          title="Panel display name — edit freely; the formula keeps its internal name"
                          style={{
                            flex: 1,
                            minWidth: 0,
                            border: "none",
                            outline: "none",
                            background: "transparent",
                            font: "inherit",
                            padding: 0,
                          }}
                        />
                        )}
                        <span
                          style={{ fontWeight: 700, whiteSpace: "nowrap" }}
                        >
                          {formatAmount(r.amountPerServing, r.unit)}
                        </span>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={
                            r.pct == null ? "†" : formatPercentDv(r.pct)
                          }
                          onChange={(e) => {
                            const raw = e.target.value
                              .replace(/[%†]/g, "")
                              .trim();
                            setLabelDvOverrides((prev) => {
                              const next = { ...prev };
                              if (!raw) {
                                delete next[r.id];
                                return next;
                              }
                              const n = Number(raw);
                              if (Number.isFinite(n)) {
                                // Normalize to per-gummy so variants scale.
                                next[r.id] = n / perServing;
                              }
                              return next;
                            });
                          }}
                          title="%DV — auto from FDA Daily Values; type to override, clear to reset"
                          style={{
                            width: 44,
                            border: "none",
                            outline: "none",
                            background: "transparent",
                            font: "inherit",
                            fontWeight: 700,
                            textAlign: "right",
                            padding: 0,
                            color: r.hasOverride ? "#1d6c7b" : "#000",
                          }}
                        />
                      </div>
                    ))
                  )}
                  <div
                    style={{ height: 4, background: "#000", margin: "2px 0" }}
                  />
                  <div style={{ fontSize: 9, lineHeight: 1.35 }}>
                    {anyDv ? (
                      <div>
                        * Percent Daily Values are based on a 2,000 calorie
                        diet.
                      </div>
                    ) : null}
                    {anyDagger ? (
                      <div>† Daily Value not established.</div>
                    ) : null}
                  </div>
                </div>

                {/* Other Ingredients — outside the FDA box, brand teal,
                    matching the customer-facing panel document. */}
                <div
                  style={{
                    marginTop: 12,
                    fontSize: 12.5,
                    lineHeight: 1.55,
                    color: "var(--teal-900, #0f4a56)",
                  }}
                >
                  <strong style={{ color: "var(--teal-700, #1d6c7b)" }}>
                    Other Ingredients:
                  </strong>{" "}
                  {otherText || "—"}
                </div>

                {labelAllergens.trim() ? (
                  <div
                    style={{
                      marginTop: 6,
                      fontSize: 12.5,
                      lineHeight: 1.55,
                      color: "var(--teal-900, #0f4a56)",
                      fontWeight: 700,
                    }}
                  >
                    Contains: {labelAllergens.trim()}
                  </div>
                ) : null}

                {/* Print-only footer — company line, hairline rule. */}
                <div
                  className="fe-print-only"
                  style={{
                    marginTop: 46,
                    borderTop: "1px solid #d8d2c2",
                    paddingTop: 8,
                    fontSize: 9.5,
                    fontWeight: 600,
                    letterSpacing: "0.18em",
                    textTransform: "uppercase",
                    color: "#8a9498",
                  }}
                >
                  PharmaCenter LLC · Davie, FL
                </div>
                </div>

                {/* ---- Panel settings + assistant (screen only) ---- */}
                {!printing ? (
                  <div
                    style={{
                      flex: 1,
                      minWidth: 300,
                      display: "flex",
                      flexDirection: "column",
                      gap: 16,
                    }}
                  >
                  <div
                    style={{
                      border: "1px solid var(--teal-700, #1d6c7b)",
                      borderRadius: 8,
                      background: "var(--paper, #fffdf8)",
                      overflow: "hidden",
                    }}
                  >
                    <div
                      style={{
                        padding: "8px 14px",
                        background: "var(--cream, #f6efe3)",
                        borderBottom: "1.5px solid var(--teal-700, #1d6c7b)",
                        fontSize: 10.5,
                        fontWeight: 700,
                        letterSpacing: "0.14em",
                        textTransform: "uppercase",
                        color: "var(--teal-900, #0f4a56)",
                      }}
                    >
                      {tr("Panel Settings")} — {servingLabel}
                    </div>
                    <div
                      style={{
                        padding: 14,
                        display: "flex",
                        flexDirection: "column",
                        gap: 12,
                      }}
                    >
                      <label
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 10,
                          fontSize: 12.5,
                        }}
                      >
                        <span style={{ width: 190 }}>
                          {tr("Gummies per serving")}
                        </span>
                        <input
                          type="number"
                          min={1}
                          value={perServing}
                          disabled={!activeVariant}
                          title={
                            activeVariant
                              ? undefined
                              : "The base panel is always 1 gummy — add a Serving Size tab for multi-gummy servings"
                          }
                          onChange={(e) => {
                            const n = Math.max(
                              1,
                              Math.round(Number(e.target.value) || 1),
                            );
                            setLabelVariants((prev) =>
                              prev.map((x) =>
                                x.id === activeVariant?.id
                                  ? { ...x, gummiesPerServing: n }
                                  : x,
                              ),
                            );
                          }}
                          className="pricing__input"
                          style={{ width: 90, textAlign: "right" }}
                        />
                      </label>
                      <label
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 10,
                          fontSize: 12.5,
                        }}
                      >
                        <span style={{ width: 190 }}>
                          {tr("Servings per container")}
                        </span>
                        <input
                          type="number"
                          min={1}
                          value={servingsCount ?? ""}
                          placeholder="—"
                          onChange={(e) => {
                            const raw = e.target.value.trim();
                            const n = raw
                              ? Math.max(1, Math.round(Number(raw) || 0)) ||
                                null
                              : null;
                            if (activeVariant) {
                              setLabelVariants((prev) =>
                                prev.map((x) =>
                                  x.id === activeVariant.id
                                    ? { ...x, servingsPerContainer: n }
                                    : x,
                                ),
                              );
                            } else {
                              setLabelServingsPerContainer(n);
                            }
                          }}
                          className="pricing__input"
                          style={{ width: 90, textAlign: "right" }}
                        />
                        <span
                          style={{
                            fontSize: 11,
                            color: "var(--ink-3, #8a9498)",
                          }}
                        >
                          {tr("blank = omit the line (varies by SKU)")}
                        </span>
                      </label>
                      <div>
                        <div style={{ fontSize: 12.5, marginBottom: 6 }}>
                          {tr("Nutrition per gummy")}{" "}
                          <span
                            style={{
                              fontSize: 11,
                              color: "var(--ink-3, #8a9498)",
                            }}
                          >
                            {tr(
                              "(blank = estimated from the blend; type to override)",
                            )}
                          </span>
                        </div>
                        <div
                          style={{
                            display: "grid",
                            gridTemplateColumns: "1fr 1fr",
                            gap: 8,
                          }}
                        >
                          {(
                            [
                              ["calories", "Calories"],
                              ["sodiumMg", "Sodium (mg)"],
                              ["carbsG", "Total Carbohydrate (g)"],
                              ["fiberG", "Dietary Fiber (g)"],
                              ["sugarsG", "Total Sugars (g)"],
                              ["addedSugarsG", "Added Sugars (g)"],
                            ] as Array<
                              [keyof typeof labelNutrition, string]
                            >
                          ).map(([field, labelText]) => (
                            <label
                              key={field}
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 8,
                                fontSize: 11.5,
                              }}
                            >
                              <span style={{ flex: 1 }}>{tr(labelText)}</span>
                              <input
                                type="number"
                                min={0}
                                step="any"
                                value={labelNutrition[field] ?? ""}
                                placeholder={
                                  nutritionAuto[field] != null
                                    ? `${Math.round((nutritionAuto[field] as number) * 100) / 100}`
                                    : "—"
                                }
                                onChange={(e) => {
                                  const raw = e.target.value.trim();
                                  const n = raw ? Number(raw) : NaN;
                                  setLabelNutrition((prev) => ({
                                    ...prev,
                                    [field]:
                                      raw && Number.isFinite(n) && n >= 0
                                        ? n
                                        : null,
                                  }));
                                }}
                                className="pricing__input"
                                style={{ width: 74, textAlign: "right" }}
                              />
                            </label>
                          ))}
                        </div>
                      </div>
                      <label
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 10,
                          fontSize: 12.5,
                        }}
                      >
                        <span style={{ width: 190 }}>
                          {tr("Allergens (Contains)")}
                        </span>
                        <input
                          type="text"
                          value={labelAllergens}
                          placeholder={tr("e.g. Tree Nuts (Coconut), Soy")}
                          onChange={(e) => setLabelAllergens(e.target.value)}
                          className="pricing__input"
                          style={{ flex: 1, fontSize: 12.5 }}
                        />
                      </label>
                      {hiddenRowInfos.length > 0 ? (
                        <div style={{ fontSize: 12 }}>
                          <span style={{ color: "var(--ink-3, #8a9498)" }}>
                            {tr("Hidden panel rows:")}
                          </span>{" "}
                          {hiddenRowInfos.map((r) => (
                            <span
                              key={r.id}
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 4,
                                margin: "0 6px 4px 0",
                                padding: "2px 8px",
                                border: "1px solid var(--line, #e3dcc9)",
                                borderRadius: 999,
                                background: "var(--cream-soft, #fbf6ec)",
                              }}
                            >
                              {r.displayName || "unnamed"}
                              <button
                                type="button"
                                onClick={() =>
                                  setLabelHiddenRows((prev) =>
                                    prev.filter((id) => id !== r.id),
                                  )
                                }
                                title="Show this row on the panel again"
                                style={{
                                  border: "none",
                                  background: "transparent",
                                  color: "var(--teal-700, #1d6c7b)",
                                  fontSize: 11,
                                  fontWeight: 700,
                                  cursor: "pointer",
                                  padding: 0,
                                }}
                              >
                                {tr("show")}
                              </button>
                            </span>
                          ))}
                        </div>
                      ) : null}
                      <div>
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            marginBottom: 4,
                          }}
                        >
                          <span style={{ fontSize: 12.5 }}>
                            {tr("Other ingredients")}
                          </span>
                          {labelOtherIngredients != null ? (
                            <button
                              type="button"
                              onClick={() => setLabelOtherIngredients(null)}
                              style={{
                                border: "none",
                                background: "transparent",
                                color: "var(--teal-700, #1d6c7b)",
                                fontSize: 11,
                                fontWeight: 700,
                                cursor: "pointer",
                                padding: 0,
                                textDecoration: "underline",
                              }}
                            >
                              {tr("Reset to formula")}
                            </button>
                          ) : (
                            <span
                              style={{
                                fontSize: 11,
                                color: "var(--ink-3, #8a9498)",
                              }}
                            >
                              {tr("auto from the blend, heaviest first")}
                            </span>
                          )}
                        </div>
                        <textarea
                          value={otherText}
                          onChange={(e) =>
                            setLabelOtherIngredients(e.target.value)
                          }
                          rows={3}
                          className="pricing__input"
                          style={{
                            width: "100%",
                            resize: "vertical",
                            fontSize: 12.5,
                            lineHeight: 1.4,
                          }}
                        />
                      </div>
                      <div
                        style={{
                          fontSize: 11.5,
                          color: "var(--ink-3, #8a9498)",
                          lineHeight: 1.5,
                        }}
                      >
                        {tr(
                          "Names and %DV on the panel are editable in place — %DV auto-fills from FDA Daily Values (teal = your override; clear the box to go back to auto). Amounts come from the Label Claim section. Right-click a serving pill to rename it; hover for ×.",
                        )}
                      </div>
                    </div>
                  </div>

                  {/* ---- Panel assistant chat ---- */}
                  <div
                    // v84.6: drag a screenshot / image / PDF anywhere on
                    // the chat card to attach it.
                    onDragOver={(e) => {
                      if (e.dataTransfer.types.includes("Files"))
                        e.preventDefault();
                    }}
                    onDrop={(e) => {
                      if (e.dataTransfer.files.length > 0) {
                        e.preventDefault();
                        void addChatFiles(e.dataTransfer.files);
                      }
                    }}
                    style={{
                      border: "1px solid var(--teal-700, #1d6c7b)",
                      borderRadius: 8,
                      background: "var(--paper, #fffdf8)",
                      overflow: "hidden",
                      display: "flex",
                      flexDirection: "column",
                    }}
                  >
                    <div
                      style={{
                        padding: "8px 14px",
                        background: "var(--cream, #f6efe3)",
                        borderBottom: "1.5px solid var(--teal-700, #1d6c7b)",
                        fontSize: 10.5,
                        fontWeight: 700,
                        letterSpacing: "0.14em",
                        textTransform: "uppercase",
                        color: "var(--teal-900, #0f4a56)",
                      }}
                    >
                      <span>{tr("Panel Assistant")}</span>
                      {labelChatMessages.length > 0 ? (
                        <button
                          type="button"
                          onClick={async () => {
                            if (
                              !window.confirm(
                                "Clear this formula's assistant chat history for everyone?",
                              )
                            )
                              return;
                            try {
                              await fetch(
                                `/api/formulas/${initialFormula.id}/panel-chat`,
                                { method: "DELETE" },
                              );
                            } catch {
                              /* clear locally regardless */
                            }
                            setLabelChatMessages([]);
                          }}
                          style={{
                            float: "right",
                            border: "none",
                            background: "transparent",
                            color: "var(--teal-700, #1d6c7b)",
                            fontSize: 10,
                            fontWeight: 700,
                            letterSpacing: "0.1em",
                            textTransform: "uppercase",
                            cursor: "pointer",
                            padding: 0,
                          }}
                        >
                          {tr("Clear")}
                        </button>
                      ) : null}
                    </div>
                    <div
                      style={{
                        padding: "10px 14px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                        maxHeight: 260,
                        overflowY: "auto",
                      }}
                    >
                      {labelChatMessages.length === 0 ? (
                        <div
                          style={{
                            fontSize: 11.5,
                            color: "var(--ink-3, #8a9498)",
                            lineHeight: 1.5,
                          }}
                        >
                          {tr(
                            'Ask for panel edits in plain language — "rename SageXtra to Sage Extract", "add a 2-gummy serving with 30 servings per container", "clean up the other ingredients line". Changes apply instantly; Save keeps them.',
                          )}
                        </div>
                      ) : (
                        labelChatMessages.map((m, i) => (
                          <div
                            key={i}
                            style={{
                              alignSelf:
                                m.role === "user" ? "flex-end" : "flex-start",
                              maxWidth: "88%",
                              padding: "7px 11px",
                              borderRadius: 10,
                              fontSize: 12.5,
                              lineHeight: 1.45,
                              whiteSpace: "pre-wrap",
                              background:
                                m.role === "user"
                                  ? "var(--teal-700, #1d6c7b)"
                                  : "var(--cream, #f6efe3)",
                              color:
                                m.role === "user"
                                  ? "#fff"
                                  : "var(--ink-1, #22333a)",
                            }}
                          >
                            {m.attachmentNames?.length ? (
                              <div
                                style={{
                                  fontSize: 10.5,
                                  opacity: 0.85,
                                  marginBottom: 3,
                                }}
                              >
                                📎 {m.attachmentNames.join(", ")}
                              </div>
                            ) : null}
                            {m.content}
                          </div>
                        ))
                      )}
                      {labelChatBusy ? (
                        <div
                          style={{
                            alignSelf: "flex-start",
                            fontSize: 12,
                            color: "var(--ink-3, #8a9498)",
                          }}
                        >
                          {tr("Thinking…")}
                        </div>
                      ) : null}
                    </div>
                    {labelChatAttachments.length > 0 ? (
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          gap: 6,
                          padding: "6px 14px 0",
                        }}
                      >
                        {labelChatAttachments.map((a, i) => (
                          <span
                            key={i}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 4,
                              fontSize: 11,
                              padding: "2px 8px",
                              border: "1px solid var(--line, #e3dcc9)",
                              borderRadius: 999,
                              background: "var(--cream-soft, #fbf6ec)",
                            }}
                          >
                            📎 {a.name}
                            <button
                              type="button"
                              onClick={() =>
                                setLabelChatAttachments((prev) =>
                                  prev.filter((_, j) => j !== i),
                                )
                              }
                              style={{
                                border: "none",
                                background: "transparent",
                                cursor: "pointer",
                                padding: 0,
                                fontWeight: 700,
                                color: "var(--ink-3, #8a9498)",
                              }}
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                    ) : null}
                    <div
                      style={{
                        display: "flex",
                        gap: 8,
                        padding: "10px 14px",
                        borderTop: "1px solid var(--line, #e3dcc9)",
                      }}
                    >
                      <input
                        ref={labelChatFileRef}
                        type="file"
                        accept="image/*,application/pdf"
                        multiple
                        style={{ display: "none" }}
                        onChange={(e) => {
                          if (e.target.files) void addChatFiles(e.target.files);
                          e.target.value = "";
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => labelChatFileRef.current?.click()}
                        title="Attach an image or PDF (label artwork, CoA…)"
                        style={{
                          padding: "7px 10px",
                          background: "transparent",
                          border: "1px solid var(--line, #e3dcc9)",
                          borderRadius: 6,
                          cursor: "pointer",
                          fontSize: 13,
                        }}
                      >
                        📎
                      </button>
                      <input
                        type="text"
                        value={labelChatInput}
                        onChange={(e) => setLabelChatInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void sendPanelChat();
                        }}
                        // v84.6: Ctrl+V a screenshot straight into the
                        // chat — clipboard images become attachments
                        // (downscaled like any other image).
                        onPaste={(e) => {
                          const files = Array.from(e.clipboardData.items)
                            .filter((it) => it.kind === "file")
                            .map((it) => it.getAsFile())
                            .filter((f): f is File => !!f);
                          if (files.length > 0) {
                            e.preventDefault();
                            void addChatFiles(files);
                          }
                        }}
                        placeholder={tr("Describe a panel edit… (paste screenshots here)")}
                        className="pricing__input"
                        style={{ flex: 1, fontSize: 12.5 }}
                      />
                      <button
                        type="button"
                        onClick={() => void sendPanelChat()}
                        disabled={labelChatBusy || (!labelChatInput.trim() && labelChatAttachments.length === 0)}
                        style={{
                          padding: "7px 16px",
                          background:
                            labelChatBusy || (!labelChatInput.trim() && labelChatAttachments.length === 0)
                              ? "var(--line, #e3dcc9)"
                              : "var(--teal-700, #1d6c7b)",
                          color: "#fff",
                          border: "none",
                          borderRadius: 6,
                          fontSize: 11.5,
                          fontWeight: 700,
                          letterSpacing: "0.06em",
                          textTransform: "uppercase",
                          cursor:
                            labelChatBusy || (!labelChatInput.trim() && labelChatAttachments.length === 0)
                              ? "default"
                              : "pointer",
                        }}
                      >
                        {tr("Send")}
                      </button>
                    </div>
                  </div>
                  </div>
                ) : null}
              </div>
              </>
            );
          })()
        : null}
      {/* v56: Costing ingredient list — every unique ingredient used
          across the blends, each listed exactly once (Water appearing in
          pre-cook AND secondary collapses to one line). Quantities and
          cost columns layer on next; the legacy editable IngredientTable
          is retired from this tab. */}
      {tab === "cost" ? (
        <div
          className="fe-cost-card"
          style={{
            marginBottom: 14,
            border: "1px solid var(--teal-700, #1d6c7b)",
            borderRadius: 8,
            background: "var(--paper, #fffdf8)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "12px 16px",
              fontSize: 14.5,
              fontWeight: 700,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              color: "var(--teal-900, #0f4a56)",
              background: "var(--cream, #f6efe3)",
              borderBottom: "2px solid var(--teal-700, #1d6c7b)",
            }}
          >
            {tr("Material Costs")}
          </div>
          {/* v85.2: name the loss that is in these numbers. An operator
              reading a QTY has to be able to tell whether it is the
              theoretical recipe or what the line actually draws. */}
          {costingModel.materialYieldFactor < 1 ? (
            <div
              style={{
                padding: "8px 16px",
                fontSize: 11.5,
                lineHeight: 1.45,
                color: "var(--ink-3, #8a9498)",
                background: "var(--paper, #fffdf8)",
                borderBottom: "1px solid var(--line-2, #efe9da)",
              }}
            >
              {tr("Quantities include process loss")} —{" "}
              {Format.pct((1 - costingModel.materialYieldFactor) * 100)}%{" "}
              {tr("from the fixed loss on Scale up")} (
              {fixedLossKgPerDay.toLocaleString("en-US")} kg/
              {tr("day")} ÷ {(batchKg * batchesPerDay).toLocaleString("en-US")}{" "}
              kg/{tr("day")}).
            </div>
          ) : null}
          {(() => {
            // v57.6: quantities + costs come from the shared costingModel
            // (built once in the component body; the top card's Material
            // cost / gummy readout uses the same numbers).
            const { qtyPrimaryBatches, qtyCfaBatches, byKey, order, resolveCostPerKg } =
              costingModel;
            const fmtQtyKg = (kg: number) =>
              `${kg.toLocaleString("en-US", { minimumFractionDigits: costingDec, maximumFractionDigits: costingDec })} kg`;
            // Dollar amounts follow the same decimal picker as the
            // quantities (operator request).
            const fmtUsd = (n: number) =>
              n.toLocaleString("en-US", {
                style: "currency",
                currency: "USD",
                minimumFractionDigits: costingDec,
                maximumFractionDigits: costingDec,
              });
            const qth: React.CSSProperties = {
              padding: "8px 12px",
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: "0.09em",
              textTransform: "uppercase",
              color: "var(--ink-3, #8a9498)",
              textAlign: "right",
              whiteSpace: "normal",
              overflowWrap: "break-word",
              lineHeight: 1.35,
              verticalAlign: "bottom",
            };
            const qtd: React.CSSProperties = {
              padding: "10px 12px",
              fontSize: 13,
              textAlign: "right",
              fontVariantNumeric: "tabular-nums",
              color: "var(--ink-1, #1f2a2d)",
              fontWeight: 600,
              whiteSpace: "nowrap",
            };
            // v57.3: column sorting. Clicking a header cycles
            // asc → desc → natural (blend) order. "—" rows sort last.
            const sortValOf = (k: string): number | string | null => {
              const e = byKey.get(k)!;
              const pre = e.preKg * qtyPrimaryBatches;
              const cfa = e.cfaKg * qtyCfaBatches;
              switch (costSortKey) {
                case "name":
                  return e.name.toLowerCase();
                case "pre":
                  return pre;
                case "cfa":
                  return cfa;
                // v85.10: Waste QTY is Total QTY x a constant factor, so
                // it ranks identically to Total QTY -- one comparator, no
                // second code path to drift.
                case "waste":
                case "total":
                  return pre + cfa;
                case "source":
                  return costSourceByKey[k] ?? "Fish Bowl (Inventory)";
                case "cost":
                  return resolveCostPerKg(e);
                case "batch":
                case "gummy":
                // v85.7: % of cost is Batch Total over the card total, so it
                // ranks identically to Batch Total — same comparator, no
                // second code path to drift.
                case "pct": {
                  const c = resolveCostPerKg(e);
                  return c === null ? null : (pre + cfa) * c;
                }
                default:
                  return null;
              }
            };
            const sortedOrder = !costSortKey
              ? order
              : [...order].sort((a, b) => {
                  const va = sortValOf(a);
                  const vb = sortValOf(b);
                  if (va === null && vb === null) return 0;
                  if (va === null) return 1; // "—" rows last either way
                  if (vb === null) return -1;
                  const cmp =
                    typeof va === "string"
                      ? va.localeCompare(String(vb))
                      : (va as number) - (vb as number);
                  return costSortDir === "asc" ? cmp : -cmp;
                });
            const sortableTh = (
              label: string,
              key: string,
              style: React.CSSProperties,
            ) => (
              <th
                style={{ ...style, cursor: "pointer", userSelect: "none" }}
                title="Click to sort"
                onClick={() => {
                  if (costSortKey !== key) {
                    setCostSortKey(key);
                    setCostSortDir("asc");
                  } else if (costSortDir === "asc") {
                    setCostSortDir("desc");
                  } else {
                    setCostSortKey(null);
                  }
                }}
              >
                {label}
                {costSortKey === key ? (costSortDir === "asc" ? " ▲" : " ▼") : ""}
              </th>
            );
            return (
              // v85.12: every fixed-width column takes its width out of
              // Ingredient, which is the one column with no width of its
              // own -- at 1,300px of window that left it 114px and names
              // like "Regenerative Organic Certified(R) Ashwagandha Root
              // Extract" stacked one word per line. minWidth gives
              // Ingredient a floor (~250px) and the card scrolls sideways
              // below that instead of squeezing the names.
              <div style={{ overflowX: "auto" }}>
              <table
                style={{
                  width: "100%",
                  minWidth: 1198,
                  borderCollapse: "collapse",
                  tableLayout: "fixed",
                }}
              >
                <thead>
                  <tr style={{ borderBottom: "1.5px solid var(--teal-700, #1d6c7b)" }}>
                    {sortableTh(tr("Ingredient"), "name", { ...qth, textAlign: "left" })}
                    {sortableTh(tr("Pre-cook Blend QTY"), "pre", { ...qth, width: 104 })}
                    {sortableTh(tr("CFA Batch Addition QTY"), "cfa", { ...qth, width: 104 })}
                    {sortableTh(tr("Total QTY"), "total", { ...qth, width: 104 })}
                    {/* v85.10: the kg of this ingredient inside Total QTY
                        that is there only to cover the fixed process loss.
                        Hidden entirely when no loss is modelled -- a column
                        of zeros reads as "no waste" when it really means
                        "nothing entered on Scale up". */}
                    {costingModel.materialYieldFactor < 1
                      ? sortableTh(
                          // v85.11: the loss rate is the same on every row,
                          // so it belongs in the header once rather than in
                          // 12 cells -- and it answers "waste against what?"
                          // where the operator is already looking.
                          `${tr("Waste QTY")} (${Format.pct(
                            (1 - costingModel.materialYieldFactor) * 100,
                          )}%)`,
                          "waste",
                          { ...qth, width: 96 },
                        )
                      : null}
                    {sortableTh(tr("Cost Source"), "source", { ...qth, width: 134 })}
                    {sortableTh(tr("Cost ($/kg)"), "cost", { ...qth, width: 96 })}
                    {/* Batch Total = Total QTY × Cost ($/kg). */}
                    {sortableTh(tr("Batch Total"), "batch", { ...qth, width: 104 })}
                    {/* v85.7: % of Cost = this row's Batch Total ÷ the card
                        total. Which line is eating the material cost is the
                        question the dollar columns make you do in your head
                        on a 12-row formula. */}
                    {sortableTh(tr("% of Cost"), "pct", { ...qth, width: 76 })}
                    {/* Cost per Gummy = Batch Total ÷ Target Yield. */}
                    {sortableTh(tr("Cost per Gummy"), "gummy", { ...qth, width: 96 })}
                    {/* Trailing utility column — hosts the decimal
                        chevrons in the totals row, same placement as the
                        bench/scale-up cards. */}
                    <th style={{ ...qth, width: 44 }} />
                  </tr>
                </thead>
                <tbody>
                  {sortedOrder.map((k) => {
                    const e = byKey.get(k)!;
                    const pre = e.preKg * qtyPrimaryBatches;
                    const cfa = e.cfaKg * qtyCfaBatches;
                    return (
                      <tr
                        key={e.key}
                        style={{ borderBottom: "1px solid var(--line-2, #efe9da)" }}
                      >
                        <td style={{ ...qtd, textAlign: "left", whiteSpace: "normal" }}>
                          {e.fpCode ? (
                            <span
                              style={{
                                color: "var(--teal-700, #1d6c7b)",
                                fontFamily: "monospace",
                              }}
                            >
                              {e.fpCode}
                              {" · "}
                            </span>
                          ) : null}
                          {e.name}
                          {e.category ? (
                            <div
                              style={{
                                fontSize: 11,
                                fontWeight: 400,
                                color: "var(--ink-3, #8a9498)",
                                textTransform: "capitalize",
                              }}
                            >
                              {tr(e.category)}
                            </div>
                          ) : null}
                        </td>
                        <td style={qtd}>{e.preKg > 0 ? fmtQtyKg(pre) : "—"}</td>
                        <td style={qtd}>{e.cfaKg > 0 ? fmtQtyKg(cfa) : "—"}</td>
                        <td style={{ ...qtd, color: "var(--teal-900, #0f4a56)", fontWeight: 700 }}>
                          {fmtQtyKg(pre + cfa)}
                        </td>
                        {/* v85.10: Waste QTY = Total QTY x (1 - yield
                            factor) -- the portion of the line attributable
                            to the fixed loss, in the same kg as the column
                            beside it. Tooltip carries the dollar value when
                            the row has a cost. */}
                        {costingModel.materialYieldFactor < 1 ? (
                          <td
                            style={{ ...qtd, fontWeight: 500, color: "var(--ink-3, #8a9498)" }}
                            title={(() => {
                              const w =
                                (pre + cfa) *
                                (1 - costingModel.materialYieldFactor);
                              const c = resolveCostPerKg(e);
                              const head = `${fmtQtyKg(w)} of ${e.name} covers process loss`;
                              return c !== null
                                ? `${head} — ${fmtUsd(w * c)}`
                                : head;
                            })()}
                          >
                            {fmtQtyKg(
                              (pre + cfa) *
                                (1 - costingModel.materialYieldFactor),
                            )}
                          </td>
                        ) : null}
                        {/* Cost Source — where this ingredient's $/kg
                            comes from. */}
                        <td style={{ ...qtd, whiteSpace: "normal", padding: "6px 8px" }}>
                          <select
                            value={costSourceByKey[e.key] ?? "Fish Bowl (Inventory)"}
                            onChange={(ev) =>
                              setCostSourceByKey((prev) => ({
                                ...prev,
                                [e.key]: ev.target.value,
                              }))
                            }
                            className="pricing__input"
                            style={{ width: "100%", fontSize: 12, fontWeight: 500 }}
                          >
                            <option value="Fish Bowl (Inventory)">Fish Bowl (Inventory)</option>
                            <option value="Fish Bowl (Last Order)">Fish Bowl (Last Order)</option>
                            <option value="App">App</option>
                            <option value="Manual">Manual</option>
                            <option value="Customer Supplied">
                              {tr("Customer Supplied")}
                            </option>
                          </select>
                        </td>
                        {/* Cost ($/kg) — Manual / Customer Supplied =
                            editable input; the two
                            Fishbowl sources read the nightly sync's
                            inventory-average and last-PO costs. App stays
                            nulled (it gets wired a different way later). */}
                        <td style={{ ...qtd, padding: "6px 8px" }}>
                          {(() => {
                            const src =
                              costSourceByKey[e.key] ?? "Fish Bowl (Inventory)";
                            // No Fishbowl data for this ingredient →
                            // em-dash line, same as Water (operator request).
                            // v57.1: costs converted from a non-kg
                            // Fishbowl UOM get a small "lb → kg" tag so
                            // the operator can see a conversion happened.
                            const withUomTag = (
                              cost: number,
                              uom: string | null,
                            ) => (
                              <>
                                {fmtUsd(cost)}
                                {uom && uom.toLowerCase() !== "kg" ? (
                                  <div
                                    style={{
                                      fontSize: 10,
                                      fontWeight: 500,
                                      color: "var(--ink-3, #8a9498)",
                                    }}
                                    title={`Fishbowl cost is per ${uom}; converted to per kg`}
                                  >
                                    {uom} → kg
                                  </div>
                                ) : null}
                              </>
                            );
                            if (src === "Fish Bowl (Inventory)")
                              return e.inventoryCostPerKg !== null
                                ? withUomTag(
                                    e.inventoryCostPerKg,
                                    e.inventoryCostUom,
                                  )
                                : "—";
                            if (src === "Fish Bowl (Last Order)")
                              return e.lastOrderCostPerKg !== null
                                ? withUomTag(
                                    e.lastOrderCostPerKg,
                                    e.lastOrderCostUom,
                                  )
                                : "—";
                            return null;
                          })() ??
                          (["Manual", "Customer Supplied"].includes(
                            costSourceByKey[e.key] ?? "Fish Bowl (Inventory)",
                          ) ? (
                            <DollarWrap>
                              <input
                                type="number"
                                step="0.01"
                                min={0}
                                value={
                                  manualCostByKey[e.key] !== undefined
                                    ? manualCostByKey[e.key]
                                    : ""
                                }
                                placeholder="/ kg"
                                onChange={(ev) => {
                                  const n = Number(ev.target.value);
                                  setManualCostByKey((prev) => ({
                                    ...prev,
                                    [e.key]: Number.isFinite(n) ? n : 0,
                                  }));
                                }}
                                className="pricing__input"
                                style={{
                                  width: "100%",
                                  textAlign: "right",
                                  fontVariantNumeric: "tabular-nums",
                                }}
                              />
                            </DollarWrap>
                          ) : (
                            "—"
                          ))}
                        </td>
                        {/* Batch Total = Total QTY × resolved $/kg. A "—"
                            cost carries the line through here too. */}
                        <td style={{ ...qtd, padding: "6px 8px" }}>
                          {(() => {
                            const c = resolveCostPerKg(e);
                            return c !== null
                              ? fmtUsd((pre + cfa) * c)
                              : "—";
                          })()}
                        </td>
                        {/* v85.7: share of the card's material total. Blank
                            when ANY row is missing a cost: the denominator is
                            then incomplete, and a percentage of a partial
                            total reads as fact while overstating every row. */}
                        <td style={{ ...qtd, padding: "6px 8px" }}>
                          {(() => {
                            const c = resolveCostPerKg(e);
                            if (c === null || costingModel.costMissing) return "—";
                            if (!(costingModel.costSum > 0)) return "—";
                            return `${Format.pct(
                              (((pre + cfa) * c) / costingModel.costSum) * 100,
                            )}%`;
                          })()}
                        </td>
                        {/* Price per Gummy = this ingredient's Batch Total
                            ÷ Target Yield. Same "—" carry-through. */}
                        <td style={{ ...qtd, padding: "6px 8px" }}>
                          {(() => {
                            const c = resolveCostPerKg(e);
                            return c !== null && costYieldUnits > 0
                              ? fmtUsd(((pre + cfa) * c) / costYieldUnits)
                              : "—";
                          })()}
                        </td>
                        <td style={qtd} />
                      </tr>
                    );
                  })}
                  {/* Totals row — sums each quantity column; hosts the
                      decimal chevrons in the trailing cell. */}
                  {(() => {
                    let preSum = 0;
                    let cfaSum = 0;
                    // Batch Total sum = Σ (Total QTY × resolved $/kg). If
                    // any ingredient's Batch Total shows the "—" line the
                    // sum shows the line too — a partial sum would be
                    // misleading (operator request).
                    let costSum = 0;
                    let costMissing = false;
                    for (const k of order) {
                      const e = byKey.get(k)!;
                      preSum += e.preKg * qtyPrimaryBatches;
                      cfaSum += e.cfaKg * qtyCfaBatches;
                      const c = resolveCostPerKg(e);
                      if (c === null) costMissing = true;
                      else
                        costSum +=
                          (e.preKg * qtyPrimaryBatches +
                            e.cfaKg * qtyCfaBatches) *
                          c;
                    }
                    return (
                      <tr style={{ background: "var(--cream-soft, #fbf6ec)" }}>
                        <td
                          style={{
                            ...qtd,
                            textAlign: "left",
                            fontWeight: 700,
                            fontSize: 11.5,
                            letterSpacing: "0.06em",
                            textTransform: "uppercase",
                            color: "var(--teal-900, #0f4a56)",
                          }}
                        >
                          {tr("Total")}
                        </td>
                        <td style={{ ...qtd, fontWeight: 700, color: "var(--teal-900, #0f4a56)" }}>
                          {fmtQtyKg(preSum)}
                        </td>
                        <td style={{ ...qtd, fontWeight: 700, color: "var(--teal-900, #0f4a56)" }}>
                          {fmtQtyKg(cfaSum)}
                        </td>
                        <td style={{ ...qtd, fontWeight: 700, color: "var(--teal-900, #0f4a56)" }}>
                          {fmtQtyKg(preSum + cfaSum)}
                        </td>
                        {/* v85.10: total kg covering process loss, and in
                            the tooltip what that costs -- same "—" carry
                            through as Batch Total when a row has no cost. */}
                        {costingModel.materialYieldFactor < 1 ? (
                          <td
                            style={{ ...qtd, fontWeight: 700, color: "var(--ink-3, #8a9498)" }}
                            title={
                              costMissing
                                ? undefined
                                : `${fmtUsd(
                                    costSum *
                                      (1 - costingModel.materialYieldFactor),
                                  )} of material cost covers process loss`
                            }
                          >
                            {fmtQtyKg(
                              (preSum + cfaSum) *
                                (1 - costingModel.materialYieldFactor),
                            )}
                          </td>
                        ) : null}
                        <td style={qtd} />
                        <td style={qtd} />
                        {/* Batch Total sum — the "—" line carries through
                            if any row shows it. */}
                        <td style={{ ...qtd, fontWeight: 700, color: "var(--teal-900, #0f4a56)", padding: "6px 8px" }}>
                          {costMissing ? "—" : fmtUsd(costSum)}
                        </td>
                        {/* v85.7: the column sums to 100% by construction —
                            printed rather than omitted so a column that does
                            NOT add up is visible at a glance. */}
                        <td style={{ ...qtd, fontWeight: 700, color: "var(--teal-900, #0f4a56)", padding: "6px 8px" }}>
                          {costMissing || !(costSum > 0) ? "—" : "100.00%"}
                        </td>
                        {/* Price per Gummy total = Batch Total sum ÷
                            Target Yield, same line rule. */}
                        <td style={{ ...qtd, fontWeight: 700, color: "var(--teal-900, #0f4a56)", padding: "6px 8px" }}>
                          {costMissing || !(costYieldUnits > 0)
                            ? "—"
                            : fmtUsd(costSum / costYieldUnits)}
                        </td>
                        <td style={{ ...qtd, padding: "8px 6px" }}>
                          <DecimalPicker value={costingDec} onChange={setCostingDec} />
                        </td>
                      </tr>
                    );
                  })()}
                </tbody>
              </table>
              </div>
            );
          })()}
        </div>
      ) : null}

      {/* v57.7: Labor Costs — placeholder card below Material Costs;
          content to be defined with the operator. */}
      {tab === "cost" ? (
        <div
          className="fe-cost-card"
          style={{
            marginBottom: 14,
            border: "1px solid var(--teal-700, #1d6c7b)",
            borderRadius: 8,
            background: "var(--paper, #fffdf8)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "12px 16px",
              fontSize: 14.5,
              fontWeight: 700,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              color: "var(--teal-900, #0f4a56)",
              background: "var(--cream, #f6efe3)",
              borderBottom: "2px solid var(--teal-700, #1d6c7b)",
            }}
          >
            {tr("Direct Labor Costs")}
          </div>
          {/* v58.1: matrix layout — phases across the top (Setup /
              Production / Cleaning), Shifts / Hours per Shift / Total
              Hours down the side. Shifts follow the day rules (Setup =
              1; Production = Target Yield ÷ Daily Yield; Cleaning =
              Production ÷ 4; fractions kept, .80+ rounds up) and stay
              editable — a typed value overrides and saves. Hours per
              shift default to 8. */}
          {(() => {
            const prodShiftsDefault = roundDays(
              scaleUpDailyYield > 0 ? costYieldUnits / scaleUpDailyYield : 0,
            );
            const setupShifts = setupDays ?? 1;
            const prodShifts = productionDays ?? prodShiftsDefault;
            const cleanShifts = cleaningDays ?? roundDays(prodShifts / 4);
            const cols: Array<{
              label: string;
              shifts: number;
              setShifts: (n: number | null) => void;
              hours: number;
              setHours: (n: number | null) => void;
              /** v84.3/v84.5: Setup + Cleaning accept any fraction;
               *  Production shows fractions too but snaps up to a whole
               *  shift once the fraction hits .80 (roundDays). */
              fractional?: boolean;
            }> = [
              {
                label: "Setup",
                shifts: setupShifts,
                setShifts: setSetupDays,
                hours: setupHours ?? 8,
                setHours: setSetupHours,
                fractional: true,
              },
              {
                label: "Production",
                shifts: prodShifts,
                setShifts: setProductionDays,
                hours: productionHours ?? 8,
                setHours: setProductionHours,
              },
              {
                label: "Cleaning",
                shifts: cleanShifts,
                setShifts: setCleaningDays,
                hours: cleaningHours ?? 8,
                setHours: setCleaningHours,
                fractional: true,
              },
            ];
            const lth: React.CSSProperties = {
              padding: "8px 12px",
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: "0.09em",
              textTransform: "uppercase",
              color: "var(--ink-3, #8a9498)",
              textAlign: "right",
            };
            const ltd: React.CSSProperties = {
              padding: "8px 12px",
              fontSize: 13,
              textAlign: "right",
              fontVariantNumeric: "tabular-nums",
              fontWeight: 600,
              color: "var(--ink-1, #1f2a2d)",
            };
            // v58.3/v59: read-only sum cell. type="text" so thousands
            // get comma grouping (number inputs reject commas); the
            // 14px right padding mirrors the spinner gutter Chrome
            // reserves in the editable type="number" cells so digits
            // still column-align.
            const sumCell = (v: number | null) => (
              <input
                type="text"
                readOnly
                tabIndex={-1}
                value={
                  v === null
                    ? ""
                    : v.toLocaleString("en-US", {
                        minimumFractionDigits: laborDec,
                        maximumFractionDigits: laborDec,
                      })
                }
                className="pricing__input"
                style={{
                  width: 100,
                  textAlign: "right",
                  fontVariantNumeric: "tabular-nums",
                  fontWeight: 700,
                  color: "var(--teal-900, #0f4a56)",
                  pointerEvents: "none",
                  paddingRight: 14,
                }}
              />
            );
            // v59.3: read-only $ cell — same chrome/alignment as sumCell.
            // Optional dec for sub-cent amounts (cost per gummy).
            const moneyCell = (v: number, dec: number = laborDec) => (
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
                className="pricing__input"
                style={{
                  width: 100,
                  textAlign: "right",
                  fontVariantNumeric: "tabular-nums",
                  fontWeight: 700,
                  color: "var(--teal-900, #0f4a56)",
                  pointerEvents: "none",
                  paddingRight: 14,
                }}
              />
            );
            // v59.3: shared burden math for Pay Rates + Batch Labor Costs.
            const rateRows = [
              {
                label: "Line Leaders",
                crew: [setupLeaders ?? 1, productionLeaders ?? 1, cleaningLeaders ?? 1],
                base: leaderRate ?? laborRateDefaults?.leader ?? 0,
                setBase: setLeaderRate,
                tax: leaderTaxPct ?? 8.5,
                setTax: setLeaderTaxPct,
                wc: leaderWcPct ?? 4,
                setWc: setLeaderWcPct,
              },
              {
                label: "Line Operators",
                crew: [setupOperators ?? 4, productionOperators ?? 5, cleaningOperators ?? 5],
                base: operatorRate ?? laborRateDefaults?.operator ?? 0,
                setBase: setOperatorRate,
                tax: operatorTaxPct ?? 8.5,
                setTax: setOperatorTaxPct,
                wc: operatorWcPct ?? 4,
                setWc: setOperatorWcPct,
              },
            ].map((r) => {
              const burdened = r.base * (1 + r.tax / 100 + r.wc / 100);
              return { ...r, burdened };
            });
            // v58.4: Man Hours crew rows (per phase, same column order
            // as `cols`).
            const crewRows = [
              {
                label: "QTY of Line Leaders",
                vals: [setupLeaders ?? 1, productionLeaders ?? 1, cleaningLeaders ?? 1],
                sets: [setSetupLeaders, setProductionLeaders, setCleaningLeaders],
              },
              {
                label: "QTY of Line Operators",
                vals: [setupOperators ?? 4, productionOperators ?? 5, cleaningOperators ?? 5],
                sets: [setSetupOperators, setProductionOperators, setCleaningOperators],
              },
            ];
            // v58.5: sub-card chrome — same treatment as the scale-up
            // card's inner sections (Transferred / Secondary / Final).
            const subCard: React.CSSProperties = {
              border: "1px solid var(--line, #e3dcc9)",
              borderRadius: 8,
              margin: "12px 14px",
              background: "var(--paper, #fffdf8)",
              overflow: "hidden",
            };
            const subTitle: React.CSSProperties = {
              padding: "10px 14px 4px",
              fontSize: 13,
              fontWeight: 700,
              color: "var(--teal-900, #0f4a56)",
            };
            return (
              <>
              <div className="fe-cost-sub" style={subCard}>
              <div style={subTitle}>{tr("Shift Hours")}</div>
              <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
                <thead>
                  <tr style={{ borderBottom: "1.5px solid var(--teal-700, #1d6c7b)" }}>
                    {/* Fixed data-column widths (tableLayout: fixed) so
                        both sub-tables' columns land on identical
                        x-positions regardless of label length. */}
                    <th style={{ ...lth, textAlign: "left" }} />
                    {cols.map((c) => (
                      <th key={c.label} style={{ ...lth, width: 170 }}>
                        {tr(c.label)}
                      </th>
                    ))}
                    <th style={{ ...lth, width: 170 }}>{tr("Total")}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr style={{ borderBottom: "1px solid var(--line-2, #efe9da)" }}>
                    <td style={{ ...lth, textAlign: "left" }}>{tr("Shifts")}</td>
                    {cols.map((c) => (
                      <td key={c.label} style={ltd}>
                        <NumberInput
                          value={c.shifts}
                          onChange={(n) =>
                            c.setShifts(
                              c.fractional
                                ? Math.round(n * 100) / 100
                                : roundDays(n),
                            )
                          }
                          step="0.25"
                          min={0}
                        />
                      </td>
                    ))}
                    <td style={ltd}>
                      {sumCell(cols.reduce((s, c) => s + c.shifts, 0))}
                    </td>
                  </tr>
                  <tr style={{ borderBottom: "1px solid var(--line-2, #efe9da)" }}>
                    <td style={{ ...lth, textAlign: "left" }}>{tr("Hours per Shift")}</td>
                    {cols.map((c) => (
                      <td key={c.label} style={ltd}>
                        <NumberInput
                          value={c.hours}
                          onChange={(n) => c.setHours(n)}
                          step="0.5"
                          min={0}
                        />
                      </td>
                    ))}
                    {/* Summing hours-per-shift across phases isn't
                        meaningful — left blank. */}
                    <td style={ltd}>{sumCell(null)}</td>
                  </tr>
                  <tr style={{ background: "var(--cream-soft, #fbf6ec)" }}>
                    <td style={{ ...lth, textAlign: "left", color: "var(--teal-900, #0f4a56)" }}>
                      {tr("Total Hours")}
                    </td>
                    {cols.map((c) => (
                      <td key={c.label} style={{ ...ltd, fontWeight: 700, color: "var(--teal-900, #0f4a56)" }}>
                        {sumCell(c.shifts * c.hours)}
                      </td>
                    ))}
                    <td style={ltd}>
                      {sumCell(cols.reduce((s, c) => s + c.shifts * c.hours, 0))}
                    </td>
                  </tr>
                </tbody>
              </table>
              </div>
              {/* v58.4: Line Crew — crew counts per phase. */}
              <div className="fe-cost-sub" style={subCard}>
              <div style={subTitle}>{tr("Line Crew")}</div>
              <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
                <thead>
                  <tr style={{ borderBottom: "1.5px solid var(--teal-700, #1d6c7b)" }}>
                    {/* Fixed data-column widths (tableLayout: fixed) so
                        both sub-tables' columns land on identical
                        x-positions regardless of label length. */}
                    <th style={{ ...lth, textAlign: "left" }} />
                    {cols.map((c) => (
                      <th key={c.label} style={{ ...lth, width: 170 }}>
                        {tr(c.label)}
                      </th>
                    ))}
                    {/* No Total for crew counts — empty 170px column
                        keeps the phase columns aligned with Shift
                        Hours. */}
                    <th style={{ ...lth, width: 170 }} />
                  </tr>
                </thead>
                <tbody>
                  {crewRows.map((row) => (
                    <tr
                      key={row.label}
                      style={{ borderBottom: "1px solid var(--line-2, #efe9da)" }}
                    >
                      <td style={{ ...lth, textAlign: "left" }}>{tr(row.label)}</td>
                      {row.vals.map((v, i) => (
                        <td key={i} style={ltd}>
                          <NumberInput
                            value={v}
                            onChange={(n) => row.sets[i](Math.max(0, Math.round(n)))}
                            step="1"
                            min={0}
                          />
                        </td>
                      ))}
                      <td style={ltd} />
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
              {/* v58.9: Man Hours — computed: crew QTY × that phase's
                  total hours (shifts × hours per shift). Read-only. */}
              <div className="fe-cost-sub" style={subCard}>
              <div style={subTitle}>{tr("Man Hours")}</div>
              <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
                <thead>
                  <tr style={{ borderBottom: "1.5px solid var(--teal-700, #1d6c7b)" }}>
                    <th style={{ ...lth, textAlign: "left" }} />
                    {cols.map((c) => (
                      <th key={c.label} style={{ ...lth, width: 170 }}>
                        {tr(c.label)}
                      </th>
                    ))}
                    <th style={{ ...lth, width: 170 }}>{tr("Total")}</th>
                  </tr>
                </thead>
                <tbody>
                  {[
                    { label: "Line Leaders Man Hours", crew: crewRows[0].vals },
                    { label: "Line Operators Man Hours", crew: crewRows[1].vals },
                  ].map((row) => (
                    <tr
                      key={row.label}
                      style={{ borderBottom: "1px solid var(--line-2, #efe9da)" }}
                    >
                      <td style={{ ...lth, textAlign: "left" }}>{tr(row.label)}</td>
                      {cols.map((c, i) => (
                        <td key={c.label} style={ltd}>
                          {sumCell(row.crew[i] * c.shifts * c.hours)}
                        </td>
                      ))}
                      <td style={ltd}>
                        {sumCell(
                          cols.reduce(
                            (s, c, i) => s + row.crew[i] * c.shifts * c.hours,
                            0,
                          ),
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
              {/* v58.6: Hourly Rates — defaults come from ADP (the two
                  reference employees, refreshed nightly); typing a
                  value overrides and saves with the formula. */}
              <div className="fe-cost-sub" style={subCard}>
              <div style={subTitle}>{tr("Pay Rates")}</div>
              {/* v59.1: rows mirror Man Hours. Base rates default from
                  ADP; Payroll Tax % (FICA 7.65 + FUTA/FL SUTA ≈ 8.5)
                  and Workers' Comp % (≈4) are editable defaults.
                  Burdened Rate = base × (1 + tax% + wc%). */}
              {(() => {
                return (
                  <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
                    <thead>
                      <tr style={{ borderBottom: "1.5px solid var(--teal-700, #1d6c7b)" }}>
                        <th style={{ ...lth, textAlign: "left" }} />
                        <th style={{ ...lth, width: 170 }}>{tr("Hourly Base Rate")}</th>
                        <th style={{ ...lth, width: 170 }}>{tr("Payroll Tax %")}</th>
                        <th style={{ ...lth, width: 170 }}>{tr("Workers' Comp %")}</th>
                        <th style={{ ...lth, width: 170 }}>{tr("Burdened Rate")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rateRows.map((row) => (
                        <tr
                          key={row.label}
                          style={{ borderBottom: "1px solid var(--line-2, #efe9da)" }}
                        >
                          <td style={{ ...lth, textAlign: "left" }}>{tr(row.label)}</td>
                          <td style={ltd}>
                            <DollarWrap>
                              <NumberInput
                                value={row.base}
                                onChange={(n) => row.setBase(n)}
                                step="0.01"
                                min={0}
                              />
                            </DollarWrap>
                          </td>
                          <td style={ltd}>
                            <NumberInput
                              value={row.tax}
                              onChange={(n) => row.setTax(n)}
                              step="0.1"
                              min={0}
                            />
                          </td>
                          <td style={ltd}>
                            <NumberInput
                              value={row.wc}
                              onChange={(n) => row.setWc(n)}
                              step="0.1"
                              min={0}
                            />
                          </td>
                          <td style={ltd}>{moneyCell(row.burdened)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                );
              })()}
              </div>
              {/* v59.3: Batch Labor Costs — Man Hours (all phases) ×
                  Burdened Rate per role, with a grand total. Read-only. */}
              <div className="fe-cost-sub" style={subCard}>
              <div style={subTitle}>{tr("Batch Labor Costs")}</div>
              {(() => {
                const laborRows = rateRows.map((r) => {
                  const manHours = cols.reduce(
                    (s, c, i) => s + r.crew[i] * c.shifts * c.hours,
                    0,
                  );
                  return { ...r, manHours, total: manHours * r.burdened };
                });
                const grand = laborRows.reduce((s, r) => s + r.total, 0);
                return (
                  <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
                    <thead>
                      <tr style={{ borderBottom: "1.5px solid var(--teal-700, #1d6c7b)" }}>
                        <th style={{ ...lth, textAlign: "left" }} />
                        <th style={{ ...lth, width: 170 }}>{tr("Man Hours")}</th>
                        <th style={{ ...lth, width: 170 }}>{tr("Burdened Rate")}</th>
                        <th style={{ ...lth, width: 170 }}>{tr("Batch Total")}</th>
                        {/* Cost per Gummy = row total ÷ Target Yield. */}
                        <th style={{ ...lth, width: 170 }}>{tr("Cost per Gummy")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {laborRows.map((row) => (
                        <tr
                          key={row.label}
                          style={{ borderBottom: "1px solid var(--line-2, #efe9da)" }}
                        >
                          <td style={{ ...lth, textAlign: "left" }}>{tr(row.label)}</td>
                          <td style={ltd}>{sumCell(row.manHours)}</td>
                          <td style={ltd}>{moneyCell(row.burdened)}</td>
                          <td style={ltd}>{moneyCell(row.total)}</td>
                          <td style={ltd}>
                            {moneyCell(
                              costYieldUnits > 0 ? row.total / costYieldUnits : 0,
                              laborDec + 2,
                            )}
                          </td>
                        </tr>
                      ))}
                      <tr style={{ background: "var(--cream-soft, #fbf6ec)" }}>
                        <td
                          style={{
                            ...lth,
                            textAlign: "left",
                            color: "var(--teal-900, #0f4a56)",
                          }}
                        >
                          {tr("Grand Total")}
                        </td>
                        <td style={ltd} />
                        <td style={ltd} />
                        <td style={ltd}>{moneyCell(grand)}</td>
                        <td style={ltd}>
                          {moneyCell(
                            costYieldUnits > 0 ? grand / costYieldUnits : 0,
                            laborDec + 2,
                          )}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                );
              })()}
              </div>
              {/* v60.4: decimal picker — bottom-right, same placement
                  convention as Material Costs. */}
              <div
                style={{
                  display: "flex",
                  justifyContent: "flex-end",
                  padding: "0 14px 12px",
                }}
              >
                <DecimalPicker value={laborDec} onChange={setLaborDec} />
              </div>
              </>
            );
          })()}
        </div>
      ) : null}

      {/* v60: Overhead Costs — monthly factory overhead (rent,
          utilities, depreciation, indirect labor, insurance) spread
          over working days and charged to this batch by its total
          shift-days. SG&A deliberately excluded — margin's job. */}
      {tab === "cost" ? (
        <div
          className="fe-cost-card"
          style={{
            marginBottom: 14,
            border: "1px solid var(--teal-700, #1d6c7b)",
            borderRadius: 8,
            background: "var(--paper, #fffdf8)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "12px 16px",
              fontSize: 14.5,
              fontWeight: 700,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              color: "var(--teal-900, #0f4a56)",
              background: "var(--cream, #f6efe3)",
              borderBottom: "2px solid var(--teal-700, #1d6c7b)",
            }}
          >
            {tr("Overhead Costs")}
          </div>
          {/* v73: provenance strip. The figures below now come from the
              shared overhead tables resolved to the date this batch will
              RUN, and anything stale or estimated is named rather than
              left for someone to notice. */}
          {overheadMeta?.asOf ? (
            <div
              style={{
                padding: "8px 14px 0",
                fontSize: 11.5,
                color: "var(--ink-3, #7b7364)",
              }}
            >
              Plant rates in force on <strong>{overheadMeta.asOf}</strong> — the
              date this batch is expected to run, not today. These step up on
              their own; a saved version keeps the figures it was costed with.
              {overheadMeta.attention.length ? (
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
          ) : null}
          {(() => {
            // v60.1: itemized sub-cards. Monthly overhead = Σ of every
            // line's monthly × share%.
            const subCard: React.CSSProperties = {
              border: "1px solid var(--line, #e3dcc9)",
              borderRadius: 8,
              margin: "12px 14px",
              background: "var(--paper, #fffdf8)",
              overflow: "hidden",
            };
            const subTitle: React.CSSProperties = {
              padding: "10px 14px 4px",
              fontSize: 13,
              fontWeight: 700,
              color: "var(--teal-900, #0f4a56)",
            };
            const oth: React.CSSProperties = {
              padding: "8px 12px",
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: "0.09em",
              textTransform: "uppercase",
              color: "var(--ink-3, #8a9498)",
              textAlign: "right",
            };
            const othNW: React.CSSProperties = { ...oth, whiteSpace: "nowrap" };
            const otd: React.CSSProperties = {
              padding: "6px 12px",
              fontSize: 13,
              textAlign: "right",
              fontVariantNumeric: "tabular-nums",
              fontWeight: 600,
              color: "var(--ink-1, #1f2a2d)",
            };
            const roMoney = (v: number, dec = overheadDec) => (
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
                className="pricing__input"
                style={{
                  width: "100%",
                  minWidth: 0,
                  textAlign: "right",
                  fontVariantNumeric: "tabular-nums",
                  fontWeight: 700,
                  color: "var(--teal-900, #0f4a56)",
                  pointerEvents: "none",
                  paddingRight: 14,
                }}
              />
            );
            // v60.9: numeric cell input sized to its column — the shared
            // NumberInput's fixed 100px width overflowed the narrower
            // labor columns and visually blended with neighbors.
            const cellNum = (
              value: number,
              onChange: (n: number) => void,
              step = "1",
            ) => (
              <input
                type="number"
                value={value}
                step={step}
                min={0}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  onChange(Number.isFinite(n) ? n : 0);
                }}
                className="pricing__input"
                style={{
                  width: "100%",
                  minWidth: 0,
                  textAlign: "right",
                  fontVariantNumeric: "tabular-nums",
                }}
              />
            );
            // v60.6: burden math for labor rows (mirrors Pay Rates).
            // effRate back-derives an hourly rate for legacy rows saved
            // with only a monthly burdened total.
            const H = INDIRECT_HOURS_PER_MONTH;
            const effRate = (r: OverheadItem) =>
              r.rate ??
              (r.monthly > 0
                ? r.monthly /
                  ((1 + (r.taxPct ?? 8.5) / 100 + (r.wcPct ?? 4) / 100) * H)
                : 0);
            const burdenedOf = (r: OverheadItem) =>
              effRate(r) * (1 + (r.taxPct ?? 8.5) / 100 + (r.wcPct ?? 4) / 100);
            // Effective monthly total per row: labor rows convert their
            // burdened hourly rate; lease rows add CAM.
            type GroupMode = "lease" | "labor" | undefined;
            const rowTotal = (r: OverheadItem, mode?: GroupMode) =>
              mode === "labor"
                ? r.payType === "salary"
                  ? burdenedOf(r) * (r.qty ?? 1)
                  : burdenedOf(r) * (r.hours ?? H) * (r.qty ?? 1)
                : r.monthly + (r.cam ?? 0);
            const chargedOf = (list: OverheadItem[], mode?: GroupMode) =>
              list.reduce((s, r) => s + rowTotal(r, mode) * (r.sharePct / 100), 0);
            const groups: Array<{
              title: string;
              list: OverheadItem[];
              setList: React.Dispatch<React.SetStateAction<OverheadItem[]>>;
              mode?: GroupMode;
            }> = [
              {
                title: "Lease Expenses",
                list: overheadRent,
                setList: setOverheadRent,
                mode: "lease",
              },
              {
                title: "Indirect Labor",
                list: overheadIndirect,
                setList: setOverheadIndirect,
                mode: "labor",
              },
              { title: "Other Expenses", list: overheadOther, setList: setOverheadOther },
            ];
            const totalMonthly = groups.reduce(
              (s, g) => s + chargedOf(g.list, g.mode),
              0,
            );
            const prodShifts =
              productionDays ??
              roundDays(
                scaleUpDailyYield > 0 ? costYieldUnits / scaleUpDailyYield : 0,
              );
            const batchDays =
              (setupDays ?? 1) + prodShifts + (cleaningDays ?? roundDays(prodShifts / 4));
            const workDays = workingDaysPerMonth ?? 21;
            const batchOverhead =
              workDays > 0 ? (totalMonthly / workDays) * batchDays : 0;
            const perGummy =
              costYieldUnits > 0 ? batchOverhead / costYieldUnits : 0;
            // Per-line contribution to cost per gummy: monthly charged →
            // batch share → ÷ target yield.
            const perGummyOf = (charged: number) =>
              workDays > 0 && costYieldUnits > 0
                ? ((charged / workDays) * batchDays) / costYieldUnits
                : 0;
            // v73: when every group has a pool rate AND the database can
            // explain it row by row, the card shows the logic-chain tables
            // instead of the editable rows — same swap as the bottle board.
            const rateDriven =
              overheadRatePerBatchDay !== null &&
              !!overheadMeta?.leaseBreakdown?.length &&
              !!overheadMeta?.indirectBreakdown?.length &&
              !!overheadMeta?.otherBreakdown?.length;
            const batchOverheadEff = rateDriven
              ? overheadRatePerBatchDay! * batchDays
              : batchOverhead;
            const perGummyEff =
              costYieldUnits > 0 ? batchOverheadEff / costYieldUnits : 0;
            /* v64: sortable columns. Clicking a header physically reorders
               the card's row list (so the order saves with the formula);
               clicking the same header again flips the direction. Only
               columns whose ordering is meaningful get the treatment —
               e.g. Cost per Gummy is skipped (same order as Allocated),
               as are Pay Type / tax % / WC % / hours (near-constant). */
            const rowVal = (
              r: OverheadItem,
              mode: GroupMode | undefined,
              key: string,
            ): number | string => {
              switch (key) {
                case "label":
                  return (r.label || "").toLowerCase();
                case "qb":
                  return (r.qbAccount || "").toLowerCase();
                case "base":
                  return r.monthly;
                case "cam":
                  return r.cam ?? 0;
                case "qty":
                  return r.qty ?? 1;
                case "rate":
                  return effRate(r);
                case "burdened":
                  return burdenedOf(r);
                case "monthly":
                  return rowTotal(r, mode);
                case "share":
                  return r.sharePct;
                case "allocated":
                  return rowTotal(r, mode) * (r.sharePct / 100);
                default:
                  return 0;
              }
            };
            const sortBy = (g: (typeof groups)[number], key: string) => {
              const dir: 1 | -1 =
                ovSort && ovSort.g === g.title && ovSort.k === key
                  ? ((ovSort.dir * -1) as 1 | -1)
                  : 1;
              setOvSort({ g: g.title, k: key, dir });
              g.setList((prev) =>
                [...prev].sort((a, b) => {
                  const va = rowVal(a, g.mode, key);
                  const vb = rowVal(b, g.mode, key);
                  return (va < vb ? -1 : va > vb ? 1 : 0) * dir;
                }),
              );
            };
            const sTh = (
              g: (typeof groups)[number],
              key: string,
              label: string,
              style: React.CSSProperties,
            ) => {
              const active = ovSort && ovSort.g === g.title && ovSort.k === key;
              return (
                <th
                  style={{ ...style, cursor: "pointer", userSelect: "none" }}
                  onClick={() => sortBy(g, key)}
                  title={tr("Sort")}
                >
                  {tr(label)}
                  {active ? (ovSort!.dir === 1 ? " ▲" : " ▼") : ""}
                </th>
              );
            };
            // v60.2: comma-grouped money input. Uncontrolled + commit on
            // blur so grouping doesn't fight the cursor mid-typing; the
            // key remounts it with fresh formatting after each commit.
            const commaMoneyInput = (
              value: number,
              onCommit: (n: number) => void,
              rowKey: string,
            ) => (
              <DollarWrap>
                <input
                  key={rowKey + ":" + value}
                  type="text"
                  inputMode="decimal"
                  defaultValue={value.toLocaleString("en-US", {
                    maximumFractionDigits: 2,
                  })}
                  onBlur={(e) => {
                    const n = Number(e.target.value.replace(/[^0-9.\-]/g, ""));
                    onCommit(Number.isFinite(n) ? Math.max(0, n) : 0);
                  }}
                  className="pricing__input"
                  style={{
                    width: "100%",
                    minWidth: 0,
                    textAlign: "right",
                    fontVariantNumeric: "tabular-nums",
                  }}
                />
              </DollarWrap>
            );
            return (
              <>
                {groups.map((g) => {
                  if (rateDriven && g.title === "Lease Expenses")
                    return (
                      <LeaseBreakdownTable
                        key={g.title}
                        rows={overheadMeta!.leaseBreakdown!}
                        jobDays={batchDays > 0 ? batchDays : null}
                        quantity={costYieldUnits > 0 ? costYieldUnits : null}
                        effRate={leaseRateEffG}
                        dec={overheadDec + 2}
                        unit="gummy"
                        unitPlural="gummies"
                        lineLabel="Gummy"
                      />
                    );
                  if (rateDriven && g.title === "Indirect Labor")
                    return (
                      <IndirectBreakdownTable
                        key={g.title}
                        rows={overheadMeta!.indirectBreakdown!}
                        jobDays={batchDays > 0 ? batchDays : null}
                        quantity={costYieldUnits > 0 ? costYieldUnits : null}
                        effRate={indirectRateEffG}
                        dec={overheadDec + 2}
                        unit="gummy"
                        unitPlural="gummies"
                        lineLabel="Gummy"
                      />
                    );
                  if (rateDriven && g.title === "Other Expenses")
                    return (
                      <OtherBreakdownTable
                        key={g.title}
                        rows={overheadMeta!.otherBreakdown!}
                        jobDays={batchDays > 0 ? batchDays : null}
                        quantity={costYieldUnits > 0 ? costYieldUnits : null}
                        effRate={otherRateEffG}
                        dec={overheadDec + 2}
                        unit="gummy"
                        unitPlural="gummies"
                        lineLabel="Gummy"
                      />
                    );
                  return (
                  <div key={g.title} className="fe-cost-sub" style={subCard}>
                    <div style={subTitle}>{tr(g.title)}</div>
                    <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
                      <thead>
                        <tr style={{ borderBottom: "1.5px solid var(--teal-700, #1d6c7b)" }}>
                          {sTh(g, "label", "Item", { ...oth, textAlign: "left" })}
                          {g.mode === "lease" ? (
                            <>
                              {sTh(g, "base", "Base ($/mo)", { ...othNW, width: 130 })}
                              {sTh(g, "cam", "CAM ($/mo)", { ...othNW, width: 130 })}
                            </>
                          ) : g.mode === "labor" ? (
                            <>
                              <th style={{ ...oth, width: 78 }}>{tr("Pay Type")}</th>
                              {sTh(g, "qty", "QTY", { ...oth, width: 50 })}
                              {sTh(g, "rate", "Base Pay", { ...oth, width: 92 })}
                              <th style={{ ...oth, width: 75 }}>{tr("Payroll Tax %")}</th>
                              <th style={{ ...oth, width: 80 }}>{tr("Workers' Comp %")}</th>
                              {sTh(g, "burdened", "Burdened Rate", { ...oth, width: 112 })}
                              <th style={{ ...oth, width: 88 }}>{tr("Hours / Month")}</th>
                              {sTh(g, "monthly", "Monthly ($)", { ...oth, width: 110 })}
                            </>
                          ) : (
                            <>
                              {sTh(g, "qb", "QB Acct #", { ...othNW, width: 100 })}
                              {sTh(g, "monthly", "Monthly ($)", { ...othNW, width: 130 })}
                            </>
                          )}
                          {sTh(g, "share", "Share %", {
                            ...(g.mode === "labor" ? oth : othNW),
                            width: g.mode === "labor" ? 75 : 90,
                          })}
                          {sTh(g, "allocated", "Allocated ($/mo)", {
                            ...(g.mode === "labor" ? oth : othNW),
                            width: g.mode === "labor" ? 115 : 150,
                          })}
                          <th
                            style={{
                              ...(g.mode === "labor" ? oth : othNW),
                              width: g.mode === "labor" ? 105 : 140,
                            }}
                          >
                            {tr("Cost per Gummy")}
                          </th>
                          <th style={{ ...oth, width: 36 }} />
                        </tr>
                      </thead>
                      <tbody>
                        {g.list.map((row, i) => (
                          <tr
                            key={i}
                            style={{ borderBottom: "1px solid var(--line-2, #efe9da)" }}
                          >
                            <td style={{ ...otd, textAlign: "left" }}>
                              <input
                                type="text"
                                value={row.label}
                                onChange={(e) =>
                                  g.setList((prev) =>
                                    prev.map((r, j) =>
                                      j === i ? { ...r, label: e.target.value } : r,
                                    ),
                                  )
                                }
                                className="pricing__input"
                                style={{ width: "100%", fontSize: 13 }}
                                placeholder="Expense name"
                              />
                            </td>
                            {g.mode === "labor" ? (
                              <>
                                <td style={otd}>
                                  <select
                                    value={row.payType ?? "hourly"}
                                    onChange={(e) =>
                                      g.setList((prev) =>
                                        prev.map((r, j) =>
                                          j === i
                                            ? {
                                                ...r,
                                                payType: e.target.value as
                                                  | "hourly"
                                                  | "salary",
                                              }
                                            : r,
                                        ),
                                      )
                                    }
                                    className="pricing__input"
                                    style={{ width: "100%", minWidth: 0, fontSize: 12 }}
                                  >
                                    <option value="hourly">{tr("Hourly")}</option>
                                    <option value="salary">{tr("Salary")}</option>
                                  </select>
                                </td>
                                <td style={otd}>
                                  {cellNum(row.qty ?? 1, (n) =>
                                    g.setList((prev) =>
                                      prev.map((r, j) =>
                                        j === i
                                          ? { ...r, qty: Math.max(0, Math.round(n)) }
                                          : r,
                                      ),
                                    ),
                                  )}
                                </td>
                                <td style={otd}>
                                  {commaMoneyInput(
                                    effRate(row),
                                    (n) =>
                                      g.setList((prev) =>
                                        prev.map((r, j) =>
                                          j === i ? { ...r, rate: n } : r,
                                        ),
                                      ),
                                    g.title + i + "rate",
                                  )}
                                </td>
                                <td style={otd}>
                                  {cellNum(
                                    row.taxPct ?? 8.5,
                                    (n) =>
                                      g.setList((prev) =>
                                        prev.map((r, j) =>
                                          j === i ? { ...r, taxPct: n } : r,
                                        ),
                                      ),
                                    "0.1",
                                  )}
                                </td>
                                <td style={otd}>
                                  {cellNum(
                                    row.wcPct ?? 4,
                                    (n) =>
                                      g.setList((prev) =>
                                        prev.map((r, j) =>
                                          j === i ? { ...r, wcPct: n } : r,
                                        ),
                                      ),
                                    "0.1",
                                  )}
                                </td>
                                <td style={otd}>{roMoney(burdenedOf(row))}</td>
                                <td style={otd}>
                                  {row.payType === "salary"
                                    ? "—"
                                    : cellNum(row.hours ?? H, (n) =>
                                        g.setList((prev) =>
                                          prev.map((r, j) =>
                                            j === i ? { ...r, hours: n } : r,
                                          ),
                                        ),
                                      )}
                                </td>
                                <td style={otd}>{roMoney(rowTotal(row, "labor"))}</td>
                              </>
                            ) : (
                              <>
                                {g.mode === "lease" ? null : (
                                <td style={otd}>
                                  <input
                                    type="text"
                                    value={row.qbAccount ?? ""}
                                    onChange={(e) =>
                                      g.setList((prev) =>
                                        prev.map((r, j) =>
                                          j === i
                                            ? { ...r, qbAccount: e.target.value }
                                            : r,
                                        ),
                                      )
                                    }
                                    className="pricing__input"
                                    style={{
                                      width: "100%",
                                      minWidth: 0,
                                      fontSize: 12,
                                      textAlign: "right",
                                      fontFamily: "var(--mono, 'IBM Plex Mono', monospace)",
                                    }}
                                    placeholder="—"
                                  />
                                </td>
                                )}
                                <td style={otd}>
                                  {commaMoneyInput(
                                    row.monthly,
                                    (n) =>
                                      g.setList((prev) =>
                                        prev.map((r, j) =>
                                          j === i ? { ...r, monthly: n } : r,
                                        ),
                                      ),
                                    g.title + i,
                                  )}
                                </td>
                              </>
                            )}
                            {g.mode === "lease" ? (
                              <td style={otd}>
                                {commaMoneyInput(
                                  row.cam ?? 0,
                                  (n) =>
                                    g.setList((prev) =>
                                      prev.map((r, j) =>
                                        j === i ? { ...r, cam: n } : r,
                                      ),
                                    ),
                                  g.title + i + "cam",
                                )}
                              </td>
                            ) : null}
                            <td style={otd}>
                              {cellNum(
                                row.sharePct,
                                (n) =>
                                  g.setList((prev) =>
                                    prev.map((r, j) =>
                                      j === i
                                        ? { ...r, sharePct: Math.min(100, Math.max(0, n)) }
                                        : r,
                                    ),
                                  ),
                                "5",
                              )}
                            </td>
                            <td style={otd}>
                              {roMoney(rowTotal(row, g.mode) * (row.sharePct / 100))}
                            </td>
                            <td style={otd}>
                              {roMoney(
                                perGummyOf(rowTotal(row, g.mode) * (row.sharePct / 100)),
                                overheadDec + 2,
                              )}
                            </td>
                            <td style={otd}>
                              <button
                                type="button"
                                title="Remove line"
                                onClick={() =>
                                  g.setList((prev) => prev.filter((_, j) => j !== i))
                                }
                                style={{
                                  border: "none",
                                  background: "transparent",
                                  color: "var(--ink-3, #8a9498)",
                                  cursor: "pointer",
                                  fontSize: 14,
                                  fontWeight: 700,
                                }}
                              >
                                ×
                              </button>
                            </td>
                          </tr>
                        ))}
                        <tr style={{ background: "var(--cream-soft, #fbf6ec)" }}>
                          <td style={{ ...oth, textAlign: "left", color: "var(--teal-900, #0f4a56)" }}>
                            <button
                              type="button"
                              onClick={() =>
                                g.setList((prev) => [
                                  ...prev,
                                  g.mode === "labor"
                                    ? {
                                        label: "",
                                        monthly: 0,
                                        payType: "hourly" as const,
                                        rate: 0,
                                        qty: 1,
                                        taxPct: 8.5,
                                        wcPct: 4,
                                        hours: 173.33,
                                        sharePct: 100,
                                      }
                                    : g.mode === "lease"
                                      ? { label: "", monthly: 0, sharePct: 100 }
                                      : { label: "", monthly: 0, qbAccount: "", sharePct: 100 },
                                ])
                              }
                              style={{
                                border: "none",
                                background: "transparent",
                                color: "var(--teal-700, #1d6c7b)",
                                cursor: "pointer",
                                fontSize: 12,
                                fontWeight: 700,
                                letterSpacing: "0.06em",
                                padding: 0,
                              }}
                            >
                              {tr("+ Add line")}
                            </button>
                          </td>
                          <td style={otd} />
                          {g.mode === "lease" || !g.mode ? <td style={otd} /> : null}
                          {g.mode === "labor" ? (
                            <>
                              <td style={otd} />
                              <td style={otd} />
                              <td style={otd} />
                              <td style={otd} />
                              <td style={otd} />
                              <td style={otd} />
                              <td style={otd} />
                            </>
                          ) : null}
                          <td style={{ ...oth, color: "var(--teal-900, #0f4a56)" }}>
                            {tr("Subtotal")}
                          </td>
                          <td style={otd}>{roMoney(chargedOf(g.list, g.mode))}</td>
                          <td style={otd}>
                            {roMoney(
                              perGummyOf(chargedOf(g.list, g.mode)),
                              overheadDec + 2,
                            )}
                          </td>
                          <td style={otd} />
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  );
                })}
                {/* Allocation — total of the three sub-cards spread over
                    working days and charged by batch days. v63: its own
                    sub-card, matching the expense cards above. */}
                {rateDriven ? (
                  <div className="fe-cost-sub" style={subCard}>
                    <div style={subTitle}>{tr("Batch Allocation")}</div>
                    <table
                      style={{
                        width: "100%",
                        borderCollapse: "collapse",
                        tableLayout: "fixed",
                      }}
                    >
                      <thead>
                        <tr style={{ borderBottom: "1.5px solid var(--teal-700, #1d6c7b)" }}>
                          <th style={{ ...othNW, width: "24%" }}>
                            {tr("Rate / Batch-Day")}
                          </th>
                          <th style={{ ...othNW, width: "16%" }}>
                            {tr("Batch Days")}
                          </th>
                          <th style={othNW}>{tr("Batch Overhead")}</th>
                          <th style={othNW}>{tr("Cost per Gummy")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td style={otd}>{roMoney(overheadRatePerBatchDay ?? 0)}</td>
                          <td style={otd}>{batchDays.toLocaleString("en-US")}</td>
                          <td style={otd}>{roMoney(batchOverheadEff)}</td>
                          <td style={otd}>{roMoney(perGummyEff, overheadDec + 2)}</td>
                        </tr>
                      </tbody>
                    </table>
                    <div
                      style={{
                        padding: "4px 14px 10px",
                        fontSize: 12,
                        color: "var(--ink-3, #7b7364)",
                      }}
                    >
                      All three groups charge per batch-day from the pool
                      tables above. Facility slices divide by 21 batch-days a
                      month — PRACTICAL CAPACITY, assumed rather than
                      measured: the kettle is not yet at full utilization and
                      manufacturing days are not yet logged. Idle-day
                      overhead lands at company level, not on this batch.
                    </div>
                  </div>
                ) : (
                <div className="fe-cost-sub" style={subCard}>
                  <div style={subTitle}>{tr("Batch Allocation")}</div>
                  <table
                    style={{
                      width: "100%",
                      borderCollapse: "collapse",
                      tableLayout: "fixed",
                    }}
                  >
                    <thead>
                      <tr style={{ borderBottom: "1.5px solid var(--teal-700, #1d6c7b)" }}>
                        <th style={{ ...othNW, width: "20%" }}>
                          {tr("Monthly Allocated Overhead")}
                        </th>
                        <th style={{ ...othNW, width: "16%" }}>
                          {tr("Working Days / Month")}
                        </th>
                        <th style={{ ...othNW, width: "19%" }}>
                          {tr("Daily Allocated Overhead")}
                        </th>
                        <th style={{ ...othNW, width: "12%" }}>{tr("Batch Days")}</th>
                        <th style={othNW}>{tr("Batch Overhead")}</th>
                        <th style={othNW}>{tr("Cost per Gummy")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td style={otd}>{roMoney(totalMonthly)}</td>
                        <td style={otd}>
                          {cellNum(workingDaysPerMonth ?? 21, (n) =>
                            setWorkingDaysPerMonth(Math.max(1, Math.round(n))),
                          )}
                        </td>
                        <td style={otd}>
                          {roMoney(totalMonthly / (workingDaysPerMonth ?? 21))}
                        </td>
                        <td style={otd}>
                          <input
                            readOnly
                            tabIndex={-1}
                            value={batchDays.toLocaleString("en-US")}
                            className="pricing__input"
                            style={{
                              width: "100%",
                              minWidth: 0,
                              textAlign: "right",
                              fontVariantNumeric: "tabular-nums",
                              fontWeight: 700,
                              color: "var(--teal-900, #0f4a56)",
                              pointerEvents: "none",
                              paddingRight: 14,
                            }}
                          />
                        </td>
                        <td style={otd}>{roMoney(batchOverhead)}</td>
                        <td style={otd}>{roMoney(perGummy, overheadDec + 2)}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                )}
                {/* v60.4: decimal picker — bottom-right, same placement
                    convention as Material Costs. */}
                <div
                  style={{
                    display: "flex",
                    justifyContent: "flex-end",
                    padding: "0 14px 12px",
                  }}
                >
                  <DecimalPicker value={overheadDec} onChange={setOverheadDec} />
                </div>
              </>
            );
          })()}
        </div>
      ) : null}

      {/* ============ Lab Testing (Costing tab) ============
          v68: per-batch lab test spend, split Raw Materials (incoming
          lots) / Finished Product (release testing). Row total = cost
          per test × tests per batch; card total ÷ Target Yield feeds
          the Costs card + True Cost. */}
      {tab === "cost" ? (
        <div
          className="fe-cost-card"
          style={{
            marginBottom: 14,
            border: "1px solid var(--teal-700, #1d6c7b)",
            borderRadius: 8,
            background: "var(--paper, #fffdf8)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "12px 16px",
              fontSize: 14.5,
              fontWeight: 700,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              color: "var(--teal-900, #0f4a56)",
              background: "var(--cream, #f6efe3)",
              borderBottom: "2px solid var(--teal-700, #1d6c7b)",
            }}
          >
            {tr("Lab Testing")}
          </div>
          {(() => {
            const subCard: React.CSSProperties = {
              border: "1px solid var(--line, #e3dcc9)",
              borderRadius: 8,
              margin: "12px 14px",
              background: "var(--paper, #fffdf8)",
              overflow: "hidden",
            };
            const subTitle: React.CSSProperties = {
              padding: "10px 14px 4px",
              fontSize: 13,
              fontWeight: 700,
              color: "var(--teal-900, #0f4a56)",
            };
            const lth: React.CSSProperties = {
              padding: "8px 12px",
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: "0.09em",
              textTransform: "uppercase",
              color: "var(--ink-3, #8a9498)",
              textAlign: "right",
              whiteSpace: "nowrap",
            };
            const ltd: React.CSSProperties = {
              padding: "6px 12px",
              fontSize: 13,
              textAlign: "right",
              fontVariantNumeric: "tabular-nums",
              fontWeight: 600,
              color: "var(--ink-1, #1f2a2d)",
            };
            const roMoney = (v: number, dec: number = labDec) => (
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
                className="pricing__input"
                style={{
                  width: "100%",
                  minWidth: 0,
                  textAlign: "right",
                  fontVariantNumeric: "tabular-nums",
                  fontWeight: 700,
                  color: "var(--teal-900, #0f4a56)",
                  pointerEvents: "none",
                  paddingRight: 14,
                }}
              />
            );
            const numCell = (
              value: number,
              onChange: (n: number) => void,
              step = "1",
            ) => (
              <input
                type="number"
                value={Number.isFinite(value) ? value : 0}
                step={step}
                min={0}
                onChange={(e) => onChange(Number(e.target.value) || 0)}
                className="pricing__input"
                style={{ width: "100%", minWidth: 0, textAlign: "right", fontSize: 13 }}
              />
            );
            const rowTotal = (t: LabTestItem) =>
              (Number(t.cost) || 0) * (Number(t.qty) || 0);
            // Materializing setters: while a card's state is null (the
            // default rule), the first edit snapshots the rule's rows
            // into real state so the change lands on what's on screen.
            const setRm: React.Dispatch<React.SetStateAction<LabTestItem[]>> = (
              action,
            ) =>
              setLabTestingRm((prev) =>
                typeof action === "function"
                  ? (action as (p: LabTestItem[]) => LabTestItem[])(
                      prev ?? defaultLabTests.rm,
                    )
                  : action,
              );
            const setFp: React.Dispatch<React.SetStateAction<LabTestItem[]>> = (
              action,
            ) =>
              setLabTestingFp((prev) =>
                typeof action === "function"
                  ? (action as (p: LabTestItem[]) => LabTestItem[])(
                      prev ?? defaultLabTests.fp,
                    )
                  : action,
              );
            const groups: Array<{
              title: string;
              list: LabTestItem[];
              setList: React.Dispatch<React.SetStateAction<LabTestItem[]>>;
            }> = [
              { title: "Raw Materials", list: labRmList, setList: setRm },
              { title: "Finished Product", list: labFpList, setList: setFp },
            ];
            const grand = groups.reduce(
              (s, g) => s + g.list.reduce((a, t) => a + rowTotal(t), 0),
              0,
            );
            return (
              <>
                {groups.map((g) => {
                  const subtotal = g.list.reduce((a, t) => a + rowTotal(t), 0);
                  return (
                    <div key={g.title} className="fe-cost-sub" style={subCard}>
                      <div style={subTitle}>{tr(g.title)}</div>
                      <table
                        style={{
                          width: "100%",
                          borderCollapse: "collapse",
                          tableLayout: "fixed",
                        }}
                      >
                        <thead>
                          <tr style={{ borderBottom: "1.5px solid var(--teal-700, #1d6c7b)" }}>
                            <th style={{ ...lth, textAlign: "left" }}>{tr("Test")}</th>
                            <th style={{ ...lth, width: 150 }}>{tr("Cost per Test ($)")}</th>
                            <th style={{ ...lth, width: 120 }}>{tr("Tests / Batch")}</th>
                            <th style={{ ...lth, width: 150 }}>{tr("Batch Total")}</th>
                            <th style={{ ...lth, width: 140 }}>{tr("Cost per Gummy")}</th>
                            <th style={{ ...lth, width: 36 }} />
                          </tr>
                        </thead>
                        <tbody>
                          {g.list.map((row, i) => (
                            <tr
                              key={i}
                              style={{ borderBottom: "1px solid var(--line-2, #efe9da)" }}
                            >
                              <td style={{ ...ltd, textAlign: "left" }}>
                                <input
                                  type="text"
                                  value={row.label}
                                  onChange={(e) =>
                                    g.setList((prev) =>
                                      prev.map((r, j) =>
                                        j === i ? { ...r, label: e.target.value } : r,
                                      ),
                                    )
                                  }
                                  className="pricing__input"
                                  style={{ width: "100%", fontSize: 13 }}
                                  placeholder="Test name"
                                />
                              </td>
                              <td style={ltd}>
                                <DollarWrap>
                                  {numCell(
                                    row.cost,
                                    (n) =>
                                      g.setList((prev) =>
                                        prev.map((r, j) =>
                                          j === i ? { ...r, cost: Math.max(0, n) } : r,
                                        ),
                                      ),
                                    "0.01",
                                  )}
                                </DollarWrap>
                              </td>
                              <td style={ltd}>
                                {numCell(row.qty, (n) =>
                                  g.setList((prev) =>
                                    prev.map((r, j) =>
                                      j === i ? { ...r, qty: Math.max(0, n) } : r,
                                    ),
                                  ),
                                )}
                              </td>
                              <td style={ltd}>{roMoney(rowTotal(row))}</td>
                              <td style={ltd}>
                                {roMoney(
                                  costYieldUnits > 0
                                    ? rowTotal(row) / costYieldUnits
                                    : 0,
                                  labDec + 2,
                                )}
                              </td>
                              <td style={ltd}>
                                <button
                                  type="button"
                                  title="Remove line"
                                  onClick={() =>
                                    g.setList((prev) => prev.filter((_, j) => j !== i))
                                  }
                                  style={{
                                    border: "none",
                                    background: "transparent",
                                    color: "var(--ink-3, #8a9498)",
                                    cursor: "pointer",
                                    fontSize: 14,
                                    fontWeight: 700,
                                  }}
                                >
                                  ×
                                </button>
                              </td>
                            </tr>
                          ))}
                          <tr style={{ background: "var(--cream-soft, #fbf6ec)" }}>
                            <td style={{ ...lth, textAlign: "left", color: "var(--teal-900, #0f4a56)" }}>
                              <button
                                type="button"
                                onClick={() =>
                                  g.setList((prev) => [
                                    ...prev,
                                    { label: "", cost: 0, qty: 1 },
                                  ])
                                }
                                style={{
                                  border: "none",
                                  background: "transparent",
                                  color: "var(--teal-700, #1d6c7b)",
                                  cursor: "pointer",
                                  fontSize: 12,
                                  fontWeight: 700,
                                  letterSpacing: "0.06em",
                                  padding: 0,
                                }}
                              >
                                {tr("+ Add line")}
                              </button>
                            </td>
                            <td style={ltd} />
                            <td style={{ ...lth, color: "var(--teal-900, #0f4a56)" }}>
                              {tr("Subtotal")}
                            </td>
                            <td style={ltd}>{roMoney(subtotal)}</td>
                            <td style={ltd}>
                              {roMoney(
                                costYieldUnits > 0
                                  ? subtotal / costYieldUnits
                                  : 0,
                                labDec + 2,
                              )}
                            </td>
                            <td style={ltd} />
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  );
                })}
                {/* Card totals + decimal picker. */}
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    padding: "0 14px 12px",
                    gap: 14,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", gap: 24, alignItems: "baseline" }}>
                    <span
                      style={{
                        fontSize: 11,
                        fontWeight: 700,
                        letterSpacing: "0.09em",
                        textTransform: "uppercase",
                        color: "var(--ink-3, #8a9498)",
                      }}
                    >
                      {tr("Grand Total")}
                    </span>
                    <span
                      style={{
                        fontSize: 16,
                        fontWeight: 700,
                        color: "var(--teal-900, #0f4a56)",
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {grand.toLocaleString("en-US", {
                        style: "currency",
                        currency: "USD",
                        minimumFractionDigits: labDec,
                        maximumFractionDigits: labDec,
                      })}
                    </span>
                    <span
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        color: "var(--ink-3, #8a9498)",
                      }}
                    >
                      {costYieldUnits > 0
                        ? (grand / costYieldUnits).toLocaleString("en-US", {
                            style: "currency",
                            currency: "USD",
                            minimumFractionDigits: labDec + 2,
                            maximumFractionDigits: labDec + 2,
                          }) + " / gummy"
                        : ""}
                    </span>
                  </div>
                  <DecimalPicker value={labDec} onChange={setLabDec} />
                </div>
              </>
            );
          })()}
        </div>
      ) : null}

      {/* Notes first — user-authored, free-form. Placed above Activity so
          collaboration content that operators actively use is closer to
          the ingredient tables and doesn't require scrolling past the
          audit log. Print: only rendered when there are notes to print
          (empty card is noise on a spec sheet). */}
      {(!printing || notes.length > 0) && (
        <NotesCard
          notes={notes}
          loading={notesLoading}
          draft={noteDraft}
          onDraftChange={setNoteDraft}
          onSubmit={submitNote}
          submitting={submittingNote}
          currentUserEmail={currentUserEmail}
          onEdit={editNote}
          onDelete={deleteNote}
          forceExpanded={printing}
          hideComposer={printing}
        />
      )}

      {/* Files below Notes — per-formula document folder (CoAs, customer
          specs, label artwork, lab reports). Screen-only: attachments
          aren't part of the printed spec sheet. */}
      {!printing && (
        <FilesCard formulaId={initialFormula.id} />
      )}

      {/* Activity timeline (audit log) below Notes — historical/auxiliary,
          useful when investigating a change but not part of day-to-day
          editing flow. Suppressed entirely from print output; the spec
          sheet doesn't need change history. */}
      {!printing && (
        <AuditTimeline events={auditEvents} loading={auditLoading} />
      )}

      {/* Version notes (only relevant when writing a new version).
          v55.3: suppressed from print — it's an editing affordance, not
          sheet content (it was leaking onto prints of dirty drafts). */}
      {versionDirty && !printing ? (
        <div style={{ marginTop: 18 }}>
          <label style={{ display: "block", marginBottom: 6 }}>
            <span
              style={{
                fontSize: 11,
                fontWeight: 700,
                letterSpacing: "0.08em",
                textTransform: "uppercase",
                color: "var(--ink-3, #8a9498)",
              }}
            >
              What changed in this version? <em style={{ fontWeight: 400 }}>(optional)</em>
            </span>
            <textarea
              rows={2}
              value={versionNotes}
              onChange={(e) => setVersionNotes(e.target.value)}
              className="pricing__input"
              style={{ resize: "vertical", width: "100%", marginTop: 4 }}
              placeholder="e.g. Bumped pectin from 1.9% to 2.1% to improve set."
            />
          </label>
        </div>
      ) : null}
    </div>
  );
}

// -----------------------------------------------------------------------------
// Sub-components
// -----------------------------------------------------------------------------

function Field({
  label,
  children,
  width,
  grow,
}: {
  label: string;
  children: React.ReactNode;
  /** Fixed width in px. Ignored when grow is true. */
  width?: number;
  /** When true, the field expands to fill remaining row space. Used for
   *  long-text fields (Name, Flavor) so short-text fields (Piece weight,
   *  Shape) can hold their compact width. */
  grow?: boolean;
}) {
  const tr = makeTr(useLang());
  // Grow columns share leftover row space with each other. maxWidth caps
  // them so if one wraps to the next line the survivors don't stretch to
  // fill the whole row (which left a big empty gap between Name and Piece
  // Weight before this cap was in place).
  const flexBasis = grow
    ? { flex: "1 1 240px", minWidth: 180, maxWidth: 340 }
    : { flex: `0 0 ${width ?? 160}px` };
  return (
    <label
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 4,
        ...flexBasis,
      }}
    >
      <span
        style={{
          fontSize: 11.5,
          fontWeight: 700,
          letterSpacing: "0.09em",
          textTransform: "uppercase",
          color: "var(--ink-3, #8a9498)",
        }}
      >
        {tr(label)}
      </span>
      {children}
    </label>
  );
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  const tr = makeTr(useLang());
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      style={{
        padding: "10px 20px",
        background: active ? "var(--paper, #fffdf8)" : "transparent",
        color: active ? "var(--teal-900, #0f4a56)" : "var(--ink-3, #8a9498)",
        border: "1px solid var(--line, #e3dcc9)",
        borderBottom: active ? "2px solid var(--paper, #fffdf8)" : "1px solid var(--line, #e3dcc9)",
        borderRadius: "8px 8px 0 0",
        marginBottom: -2,
        fontSize: 13,
        fontWeight: 700,
        cursor: "pointer",
      }}
    >
      {typeof children === "string" ? tr(children) : children}
    </button>
  );
}

function NumberInput({
  value,
  onChange,
  suffix,
  step,
  min,
}: {
  value: number;
  onChange: (n: number) => void;
  suffix?: string;
  step?: string;
  min?: number;
}) {
  return (
    <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
      <input
        type="number"
                onFocus={(e) => {
                  // Chrome's <input type="number"> doesn't select on
                  // focus synchronously — defer one frame so the
                  // digits are highlighted and any keystroke replaces
                  // the placeholder 0 instead of prepending to it.
                  const el = e.currentTarget;
                  setTimeout(() => {
                    try { el.select(); } catch {}
                  }, 0);
                }}
        value={Number.isFinite(value) ? value : 0}
        onChange={(e) => {
          const n = Number(e.target.value);
          onChange(Number.isFinite(n) ? n : 0);
        }}
        step={step ?? "any"}
        min={min}
        className="pricing__input"
        style={{ width: 100, textAlign: "right", fontVariantNumeric: "tabular-nums" }}
      />
      {suffix ? (
        <span style={{ fontSize: 12, color: "var(--ink-3, #8a9498)" }}>{suffix}</span>
      ) : null}
    </div>
  );
}

// --- BenchTop tab ------------------------------------------------------------

// Compact labelled weight input used by the Bench Top Batch Size card.
// Renders an uppercase label, a number input with a "g" suffix, and an
// optional hint line beneath. `emphasize` bumps the value's font size
// (used for the primary Bench top batch size field so it reads as the
// heading of the card).
function BenchTopWeightInput({
  label,
  value,
  onChange,
  hint,
  min = 0.1,
  step = 1,
  emphasize = false,
}: {
  label: string;
  value: number;
  onChange: (n: number) => void;
  hint?: string;
  min?: number;
  step?: number;
  emphasize?: boolean;
}) {
  const tr = makeTr(useLang());
  return (
    <div>
      <div
        style={{
          fontSize: 11.5,
          fontWeight: 700,
          letterSpacing: "0.09em",
          textTransform: "uppercase",
          color: "var(--ink-3, #8a9498)",
          marginBottom: 4,
        }}
      >
        {tr(label)}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
        <input
          type="number"
          value={Number.isFinite(value) ? value : 0}
          onFocus={(e) => {
            // Same Chrome-workaround pattern used by every other
            // numeric input on this page — defer .select() one tick
            // so the digits highlight and a keystroke replaces them.
            const el = e.currentTarget;
            setTimeout(() => {
              try { el.select(); } catch {}
            }, 0);
          }}
          onChange={(e) => {
            const n = Number(e.target.value);
            onChange(Number.isFinite(n) ? n : 0);
          }}
          step={step}
          min={min}
          className="pricing__input"
          style={{
            width: 90,
            textAlign: "right",
            fontVariantNumeric: "tabular-nums",
            fontSize: emphasize ? 20 : 15,
            fontWeight: emphasize ? 700 : 500,
          }}
        />
        <span style={{ fontSize: 12, color: "var(--ink-3, #8a9498)" }}>g</span>
      </div>
      {hint ? (
        <div style={{ fontSize: 12, color: "var(--ink-3, #8a9498)", marginTop: 4 }}>
          {hint}
        </div>
      ) : null}
    </div>
  );
}

// Read-only counterpart to BenchTopWeightInput — same visual pattern
// (uppercase label + value + unit) but the value is a computed string
// instead of a live number input. Used for Theoretical Yield in the
// Bench Top Batch Size card so the derived piece count reads as part
// of the same stacked list.
function BenchTopReadout({
  label,
  valueText,
  suffix,
}: {
  label: string;
  valueText: string;
  suffix: string;
}) {
  const tr = makeTr(useLang());
  return (
    <div>
      <div
        style={{
          fontSize: 11.5,
          fontWeight: 700,
          letterSpacing: "0.09em",
          textTransform: "uppercase",
          color: "var(--ink-3, #8a9498)",
          marginBottom: 4,
        }}
      >
        {tr(label)}
      </div>
      {/* Mirror the *exact* horizontal structure of BenchTopWeightInput
          so the digits right-align with the numeric inputs above:
          - outer: flex row with the same alignItems/gap as the input row
          - value column: flex:1 (matches the `flex: 1` on .pricing__input)
            containing the number stacked over the unit caption
          - hidden "g" placeholder: preserves the same right-edge offset
            the input row loses to its visible "g" suffix, so the
            readout's number ends at the same X as the input's digits. */}
      {/* v52.3: unit sits INLINE beside the value (operator request) —
          same baseline row the numeric inputs use, value + suffix
          right-aligned. */}
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "flex-end",
          gap: 4,
        }}
      >
        <div
          style={{
            fontSize: 15,
            fontWeight: 500,
            color: "var(--teal-900, #0f4a56)",
            fontVariantNumeric: "tabular-nums",
            lineHeight: 1.15,
          }}
        >
          {valueText}
        </div>
        <span style={{ fontSize: 12, color: "var(--ink-3, #8a9498)", lineHeight: 1.1 }}>
          {suffix}
        </span>
      </div>
    </div>
  );
}

function BenchTopTab({
  benchBatchG,
  setBenchBatchG,
  gummyPieceWeightG,
  setGummyPieceWeightG,
  wetCastPieceWeightG,
  setWetCastPieceWeightG,
  primaryBlendG,
  secondaryBlendG,
  finalBlendG,
  residualMoistureTotalPct,
  sugarSyrupRatio,
}: {
  benchBatchG: number;
  setBenchBatchG: (n: number) => void;
  /** Finished (dried) per-piece weight in g. Moved from Product Details
   *  to this card because it's a per-piece physical property used by
   *  the bench-top math (piecesPerBatch, cost/gummy, scale-up yields). */
  gummyPieceWeightG: number;
  setGummyPieceWeightG: (n: number) => void;
  /** Wet cast per-piece weight in g. Used with benchBatchG to compute
   *  piecesPerBatch = benchBatchG ÷ wetCastPieceWeightG for the label-
   *  claim → Secondary Blend overage math. */
  wetCastPieceWeightG: number;
  setWetCastPieceWeightG: (n: number) => void;
  /** Sum of pre-cook grams AFTER moisture loss. Matches the total on the
   *  Cooked card's "Primary Blend Carry Over" subsection. */
  primaryBlendG: number;
  /** Sum of "cooked" phase grams — displayed as "Secondary Blend" in the
   *  Cooked card's second subsection. */
  secondaryBlendG: number;
  /** Sum of "final" phase grams — displayed in the Cooked card's Final
   *  Blend subsection. */
  finalBlendG: number;
  /** Grand-total Residual Moisture % across the whole Cooked blend card.
   *  Mirrors the value in the Grand Total Cooked Blend footer row. */
  residualMoistureTotalPct: number;
  /** Sugar/Syrup ratio (dry/dry) computed from Primary Blend Carry Over
   *  rows. null when either a sugar row or a syrup/tapioca row is
   *  missing — the UI shows "—" placeholders in that case. */
  sugarSyrupRatio: { sugarPct: number; syrupPct: number } | null;
}) {
  const tr = makeTr(useLang());
  // Combined batch weight across all three blends. Compared against the
  // bench top batch so the rep can see at a glance how close the recipe
  // sums to the target reference size.
  const totalBlendsG = primaryBlendG + secondaryBlendG + finalBlendG;
  const pctOfBench =
    benchBatchG > 0 ? (totalBlendsG / benchBatchG) * 100 : 0;
  const totalOk = Math.abs(pctOfBench - 100) < 0.01;
  // Shared card chrome — extracted so the two cards below share the
  // same border/background/radius without repeating the style props.
  // Padding bumped 14→18 as part of the calmer, breathier spacing pass.
  const cardStyle: React.CSSProperties = {
    padding: 18,
    border: "1px solid var(--line, #e3dcc9)",
    borderRadius: 8,
    background: "var(--paper, #fffdf8)",
    // v52.2: all three cards (Batch Setup / Reconciliation / Key
    // Indicators) share the row equally so they read as same-size peers.
    flex: "1 1 0",
    minWidth: 220,
  };
  return (
    // Two side-by-side cards separated by a small gap. Wraps to two
    // rows on narrow viewports so the batch input stays reachable
    // even when the equation can't fit on one line. Vertical gap
    // between cards bumped 14→18 for calmer breathing.
    <div
      className="fe-bench-and-indicators"
      style={{
        marginBottom: 18,
        display: "flex",
        gap: 12,
        alignItems: "stretch",
        flexWrap: "wrap",
      }}
    >
      {/* Left card — Bench top batch size plus per-piece physical
          weights plus the derived theoretical yield. All four rows
          stack vertically inside a single card because they describe
          "how the batch is measured and what it produces": the total
          wet blend weight, the finished (dry) piece weight, the wet
          cast weight, and the piece count the batch yields.
          Sized to its content so the right (Key Indicators) card
          gets the remaining width for the equation. */}
      <div style={{ ...cardStyle }}>
        {/* Card title mirrors the "Key Indicators" heading on the
            neighboring card so both panels read as peer sections. */}
        <div
          style={{
            fontSize: 14.5,
            fontWeight: 700,
            letterSpacing: "0.06em",
            textTransform: "uppercase",
            color: "var(--teal-900, #0f4a56)",
            marginBottom: 8,
            paddingBottom: 4,
            borderBottom: "1px solid var(--line, #e3dcc9)",
          }}
        >
          {tr("Batch Setup")}
        </div>
        <div
          className="fe-bench-stats"
          style={{ display: "flex", flexDirection: "column", gap: 10 }}
        >
          <BenchTopWeightInput
            label="Bench top batch size (Cooked)"
            value={benchBatchG}
            onChange={setBenchBatchG}
            min={1}
            emphasize
          />
          <BenchTopWeightInput
            label="Finished piece weight (Dry)"
            value={gummyPieceWeightG}
            onChange={setGummyPieceWeightG}
            min={0.1}
            step={0.1}
          />
          <BenchTopWeightInput
            label="Cast weight (wet)"
            value={wetCastPieceWeightG}
            onChange={setWetCastPieceWeightG}
            min={0.1}
            step={0.1}
          />
          {/* Theoretical yield — batchSize ÷ castWeight, in gummies.
              Read-only display in the same visual pattern as the input
              rows above so the four values read as a stack. Rounded
              to a whole number since you can't produce a fraction of
              a gummy on the line. Falls back to "—" when either side
              is 0/missing. */}
          <BenchTopReadout
            label="Theoretical Yield"
            valueText={
              wetCastPieceWeightG > 0 && benchBatchG > 0
                ? Math.round(benchBatchG / wetCastPieceWeightG).toString()
                : "—"
            }
            suffix={tr("gummies")}
          />
        </div>
      </div>
      {/* Middle card — Reconciliation. The per-phase blend totals that
          used to form the Key Indicators equation, stacked vertically,
          closing with % of bench batch (green at 100%, red otherwise).
          Same content-sized card chrome as Batch Setup. */}
      <div style={{ ...cardStyle }}>
        <div
          style={{
            fontSize: 14.5,
            fontWeight: 700,
            letterSpacing: "0.06em",
            textTransform: "uppercase",
            color: "var(--teal-900, #0f4a56)",
            marginBottom: 8,
            paddingBottom: 4,
            borderBottom: "1px solid var(--line, #e3dcc9)",
          }}
        >
          {tr("Reconciliation")}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <BenchTopReadout
            label="Primary Blend (cooked)"
            valueText={Format.grams(primaryBlendG)}
            suffix="g"
          />
          <BenchTopReadout
            label="Secondary Blend"
            valueText={Format.grams(secondaryBlendG)}
            suffix="g"
          />
          <BenchTopReadout
            label="Final Blend"
            valueText={Format.grams(finalBlendG)}
            suffix="g"
          />
          <BenchTopReadout
            label="Total (Sum of all blends)"
            valueText={Format.grams(totalBlendsG)}
            suffix="g"
          />
          {/* % of bench batch — same stacked layout, value colored by
              whether the blends reconcile to the bench batch. */}
          <div>
            <div
              style={{
                fontSize: 11.5,
                fontWeight: 700,
                letterSpacing: "0.09em",
                textTransform: "uppercase",
                color: "var(--ink-3, #8a9498)",
                marginBottom: 4,
              }}
            >
              {tr("% of bench batch")}
            </div>
            <div
              style={{
                textAlign: "right",
                fontSize: 16,
                fontWeight: 700,
                color: totalOk ? "var(--teal-700, #1d6c7b)" : "#8b2f2f",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {Format.pctCompact(pctOfBench)}%
            </div>
          </div>
        </div>
      </div>
      {/* Right card — Key Indicators equation + % of bench batch.
          Grows to fill remaining space so the equation stays readable
          without cramping on wider viewports. */}
      <div className="fe-key-indicators-card" style={{ ...cardStyle }}>
        {/* Key Indicators — per-phase blend totals wired together as a
            visible equation: Primary + Secondary + Final = Total. The
            block is laid out on a CSS grid with two rows so each label
            (row 1) always sits directly above its value (row 2), and the
            +/= operator glyphs (row 2 only) land on the digit baseline. */}
        <div>
          <div
            style={{
              fontSize: 14.5,
              fontWeight: 700,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              color: "var(--teal-900, #0f4a56)",
              marginBottom: 8,
              paddingBottom: 4,
              borderBottom: "1px solid var(--line, #e3dcc9)",
            }}
          >
            {tr("Key Indicators")}
          </div>
          {/* v52.2: vertical stack, same pattern as the Reconciliation
              card — Residual Moisture Total, then the sugar/syrup split
              as two stacked rows. */}
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <BenchTopReadout
              label="Residual Moisture Total"
              valueText={Format.pctCompact(residualMoistureTotalPct)}
              suffix="%"
            />
            <BenchTopReadout
              label="Sugar (dry)"
              valueText={
                sugarSyrupRatio
                  ? Format.pctCompact(sugarSyrupRatio.sugarPct)
                  : "—"
              }
              suffix="%"
            />
            <BenchTopReadout
              label="Syrup (dry)"
              valueText={
                sugarSyrupRatio
                  ? Format.pctCompact(sugarSyrupRatio.syrupPct)
                  : "—"
              }
              suffix="%"
            />
          </div>
        </div>
      </div>
      {/* Print-only simplified summary.
          On-screen we keep the two-card Batch Setup + Key Indicators
          treatment (labelled boxes, colored operator glyphs, the whole
          equation drawn out). On the printed sheet the operator asked
          for a plain, cohesive definition-list layout: each row is a
          label on the left, a dotted leader in the middle, and the
          value on the right — the ledger/TOC pattern. Hidden on-screen
          via CSS in the print stylesheet block above. */}
      <dl className="fe-simple-summary">
        <SummaryRow label="Bench top batch size (Cooked)" value={`${Format.grams(benchBatchG)} g`} />
        <SummaryRow
          label="Finished piece weight (dry)"
          value={`${Format.grams(gummyPieceWeightG)} g`}
        />
        <SummaryRow
          label="Cast weight (wet)"
          value={`${Format.grams(wetCastPieceWeightG)} g`}
        />
        <SummaryRow
          label="Theoretical Yield"
          value={
            wetCastPieceWeightG > 0 && benchBatchG > 0
              ? `${Math.round(benchBatchG / wetCastPieceWeightG)} ${tr("gummies")}`
              : "—"
          }
        />
        <SummaryRow label="Primary Blend (cooked)" value={`${Format.grams(primaryBlendG)} g`} />
        <SummaryRow label="Secondary Blend" value={`${Format.grams(secondaryBlendG)} g`} />
        <SummaryRow label="Final Blend" value={`${Format.grams(finalBlendG)} g`} />
        <SummaryRow label="Total (sum of all blends)" value={`${Format.grams(totalBlendsG)} g`} />
        <SummaryRow label="% of bench batch" value={`${Format.pctCompact(pctOfBench)}%`} />
        <SummaryRow
          label="Residual Moisture Total"
          value={`${Format.pctCompact(residualMoistureTotalPct)}%`}
        />
        {sugarSyrupRatio ? (
          <>
            <SummaryRow
              label="Sugar (dry)"
              value={`${Format.pctCompact(sugarSyrupRatio.sugarPct)}%`}
            />
            <SummaryRow
              label="Syrup (dry)"
              value={`${Format.pctCompact(sugarSyrupRatio.syrupPct)}%`}
            />
          </>
        ) : null}
      </dl>
    </div>
  );
}

// ---- Print-only summary row ----
// One label/value pair inside the print-time definition list under
// Batch Setup + Key Indicators. The middle "leader" span is a flex-1
// filler with a dotted bottom border, giving the classic TOC look
// (label ................ value). Semantics use <dt>/<dd> pairs so
// screen readers still get the label/value relationship.
function SummaryRow({ label, value }: { label: string; value: string }) {
  const tr = makeTr(useLang());
  return (
    <div className="fe-simple-summary__row">
      <dt className="fe-simple-summary__label">{tr(label)}</dt>
      <span className="fe-simple-summary__leader" aria-hidden="true" />
      <dd className="fe-simple-summary__value">{value}</dd>
    </div>
  );
}

// v53 code-health sweep: the Key Indicator equation components
// (KeyIndicatorStat / PctStat / RatioStat / Op) and the retired
// ScaleUpTab params card were removed — the bench Key Indicators went
// vertical (BenchTopReadout) and the scale-up header cards absorbed the
// params (see MetricCard / MetricReadout / MetricInputRow).

function ParamBlock({
  label,
  children,
  nowrap,
}: {
  label: string;
  children: React.ReactNode;
  /** v66.1: keep the label on a single line (Costs summary card). */
  nowrap?: boolean;
}) {
  const tr = makeTr(useLang());
  return (
    <div>
      <div
        style={{
          fontSize: 11.5,
          fontWeight: 700,
          letterSpacing: "0.09em",
          textTransform: "uppercase",
          color: "var(--ink-3, #8a9498)",
          marginBottom: 4,
          ...(nowrap ? { whiteSpace: "nowrap" as const } : {}),
        }}
      >
        {tr(label)}
      </div>
      {children}
    </div>
  );
}

/** v68.2: $ prefix for editable money inputs on the Costing tab — makes
 *  dollar fields read as dollars and visually separates editable inputs
 *  from computed (already $-formatted) cells. */
function DollarWrap({ children }: { children: React.ReactNode }) {
  return (
    <span
      style={{ display: "flex", alignItems: "center", gap: 3, minWidth: 0 }}
    >
      <span
        style={{
          fontSize: 12,
          fontWeight: 700,
          color: "var(--ink-3, #8a9498)",
          flex: "0 0 auto",
        }}
      >
        $
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>{children}</span>
    </span>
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

// --- Cost tab ----------------------------------------------------------------

// v51.2: bench-top Batch Setup mirror, rendered side by side with the
// scale-up parameter card (same left/right layout as the bench top's
// Batch Setup + Key Indicators row). Values blank until scaling rules
// are defined.
// ---- v53: shared scale-up model + metric-card building blocks ----
// Single source of truth for every derived mass the scale-up header
// cards show. All cards read from this one computation so the numbers
// cannot drift apart (the class of bug we hit with the residual total).
function computeScaleUpModel(params: {
  groups: Record<string, GummyFormulaIngredient[]>;
  benchBatchG: number;
  batchKg: number;
  cfaBatchKg: number;
}) {
  const preCookRows = params.groups["pre-cook"] ?? [];
  const secG = (params.groups["cooked"] ?? []).reduce(
    (s, r) => s + (Number(r.grams) || 0),
    0,
  );
  const finG = (params.groups["final"] ?? []).reduce(
    (s, r) => s + (Number(r.grams) || 0),
    0,
  );
  const totalPrimaryG = preCookRows.reduce(
    (s, r) => s + (Number(r.grams) || 0),
    0,
  );
  const carryNetG = computeCarryOverPrimaryNetG({
    preCookRows,
    benchBatchG: params.benchBatchG,
    secondaryG: secG,
    finalG: finG,
  });
  // Carry-over kg per pre-cook batch: bench NET carry-over grams ×
  // (batchKg ÷ bench Total Primary Blend).
  const carryKg =
    totalPrimaryG > 0 ? (carryNetG * params.batchKg) / totalPrimaryG : 0;
  // Finished cooked mass per pre-cook batch (carry-over + secondary +
  // final on the batch basis).
  const cfaKgPerBatch =
    totalPrimaryG > 0
      ? ((carryNetG + secG + finG) * params.batchKg) / totalPrimaryG
      : 0;
  // Grand Total CFA Batch kg: the tank transfer (= CFA Batch Size by
  // construction) + secondary + final on the CFA basis.
  const grandCfaKg =
    carryNetG > 0
      ? params.cfaBatchKg + ((secG + finG) * params.cfaBatchKg) / carryNetG
      : 0;
  return { secG, finG, totalPrimaryG, carryNetG, carryKg, cfaKgPerBatch, grandCfaKg };
}

// v56.3: shared decimal chevron picker (< fewer / > more, range 0–4) —
// same control the bench and scale-up total rows use, exported at
// module scope so any tab can mount it.
function DecimalPicker({
  value,
  onChange,
}: {
  value: number;
  onChange: React.Dispatch<React.SetStateAction<number>>;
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
    <span
      className="fe-dec-picker"
      style={{ display: "inline-flex", alignItems: "center", gap: 2 }}
    >
      <button
        type="button"
        onClick={() => onChange((x) => Math.max(0, x - 1))}
        disabled={value <= 0}
        title="Fewer decimal places"
        aria-label="Fewer decimal places"
        style={btnStyle(value <= 0)}
      >
        &lt;
      </button>
      <button
        type="button"
        onClick={() => onChange((x) => Math.min(4, x + 1))}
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

// Shared chrome for the small scale-up header cards: one component for
// the card shell, one for a read-only metric, one for an editable one.
const metricLabelStyle: React.CSSProperties = {
  fontSize: 11,
  fontWeight: 700,
  letterSpacing: "0.09em",
  textTransform: "uppercase",
  color: "var(--ink-3, #8a9498)",
};

function MetricCard({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  const tr = makeTr(useLang());
  return (
    <div
      style={{
        flex: "0 0 220px",
        border: "1px solid var(--line, #e3dcc9)",
        borderRadius: 8,
        background: "var(--paper, #fffdf8)",
        padding: "14px 16px",
      }}
    >
      <div
        style={{
          fontSize: 13,
          fontWeight: 700,
          letterSpacing: "0.04em",
          textTransform: "uppercase",
          color: "var(--teal-900, #0f4a56)",
          borderBottom: "1px solid var(--line, #e3dcc9)",
          paddingBottom: 4,
          marginBottom: 8,
        }}
      >
        {tr(title)}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {children}
      </div>
    </div>
  );
}

function MetricReadout({ label, display }: { label: string; display: string }) {
  const tr = makeTr(useLang());
  return (
    <div>
      <div style={metricLabelStyle}>{tr(label)}</div>
      <div
        style={{
          marginTop: 2,
          textAlign: "right",
          fontSize: 16,
          fontWeight: 700,
          color: "var(--teal-900, #0f4a56)",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {display}
      </div>
    </div>
  );
}

function MetricInputRow({
  label,
  value,
  onChange,
  suffix,
  min,
}: {
  label: string;
  value: number;
  onChange: (n: number) => void;
  suffix?: string;
  min?: number;
}) {
  const tr = makeTr(useLang());
  return (
    <div>
      <div style={metricLabelStyle}>{tr(label)}</div>
      <div style={{ marginTop: 2, display: "flex", justifyContent: "flex-end" }}>
        <NumberInput value={value} onChange={onChange} suffix={suffix} min={min} />
      </div>
    </div>
  );
}

const fmtMetricInt = (n: number) =>
  n.toLocaleString("en-US", { maximumFractionDigits: 0 });

function ScaleUpBatchSetupCard({
  batchKg,
  setBatchKg,
  cfaBatchKg,
  setCfaBatchKg,
  targetYieldUnits,
  setTargetYieldUnits,
  gummyPieceWeightG,
  setGummyPieceWeightG,
  wetCastPieceWeightG,
  setWetCastPieceWeightG,
}: {
  batchKg: number;
  setBatchKg: (n: number) => void;
  cfaBatchKg: number;
  setCfaBatchKg: (n: number) => void;
  targetYieldUnits: number;
  setTargetYieldUnits: (n: number) => void;
  gummyPieceWeightG: number;
  setGummyPieceWeightG: (n: number) => void;
  wetCastPieceWeightG: number;
  setWetCastPieceWeightG: (n: number) => void;
}) {
  const tr = makeTr(useLang());
  // Piece + cast weight edit the SAME state as the bench-top card, so
  // they carry over automatically and edits here reflect there (and
  // persist through the same autosave path).
  const editable = (
    label: string,
    value: number,
    onChange: (n: number) => void,
    suffix = "g",
    step = "0.1",
    min = 0,
  ) => (
    <div>
      <div
        style={{
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: "0.09em",
          textTransform: "uppercase",
          color: "var(--ink-3, #8a9498)",
        }}
      >
        {tr(label)}
      </div>
      <div style={{ marginTop: 2, display: "flex", justifyContent: "flex-end" }}>
        <NumberInput value={value} onChange={onChange} suffix={suffix} step={step} min={min} />
      </div>
    </div>
  );

  // Comma-grouped text input for Target Yield — values routinely land in
  // the hundreds of thousands or millions, so a bare number input reads
  // terribly. Renders 250000 as "250,000"; parsing strips non-digits.
  const commaEditable = (
    label: string,
    value: number,
    onChange: (n: number) => void,
    suffix: string,
  ) => (
    <div>
      <div
        style={{
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: "0.09em",
          textTransform: "uppercase",
          color: "var(--ink-3, #8a9498)",
        }}
      >
        {tr(label)}
      </div>
      <div style={{ marginTop: 2, display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 4 }}>
        <input
          type="text"
          inputMode="numeric"
          value={value > 0 ? value.toLocaleString("en-US") : ""}
          placeholder="0"
          onChange={(e) => {
            const digits = e.target.value.replace(/[^0-9]/g, "");
            onChange(digits ? Number(digits) : 0);
          }}
          className="pricing__input"
          style={{ width: 110, textAlign: "right", fontVariantNumeric: "tabular-nums" }}
        />
        <span style={{ fontSize: 11, color: "var(--ink-3, #8a9498)" }}>{tr(suffix)}</span>
      </div>
    </div>
  );

  return (
    <div
      style={{
        flex: "0 0 220px",
        border: "1px solid var(--line, #e3dcc9)",
        borderRadius: 8,
        background: "var(--paper, #fffdf8)",
        padding: "14px 16px",
      }}
    >
      <div
        style={{
          fontSize: 13,
          fontWeight: 700,
          letterSpacing: "0.04em",
          textTransform: "uppercase",
          color: "var(--teal-900, #0f4a56)",
          borderBottom: "1px solid var(--line, #e3dcc9)",
          paddingBottom: 4,
          marginBottom: 8,
        }}
      >
        {tr("Batch Setup")}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {/* v55.1: Target Yield leads the card (operator request). */}
        {commaEditable("Target Yield", targetYieldUnits, setTargetYieldUnits, "gummies")}
        {editable("Batch size (pre-cook blend)", batchKg, setBatchKg, "kg", "1", 1)}
        {editable("CFA Batch Size", cfaBatchKg, setCfaBatchKg, "kg", "1", 0)}
        {editable("Finished piece weight (dry)", gummyPieceWeightG, setGummyPieceWeightG)}
        {editable("Cast weight (wet)", wetCastPieceWeightG, setWetCastPieceWeightG)}
      </div>
    </div>
  );
}

// v51.1: Scale up mirrors the bench-top card structure 1:1 — the
// Pre-cook card and the Cooked card with all three subsections and the
// same column sets — as a READ-ONLY scaffold. Per the operator's spec,
// values are intentionally blank for now ("carry them over with no
// values"); the grams column becomes KILOGRAMS. Scaling rules will be
// dictated and plugged into this structure next.
function ScaleUpBlendCards({
  groups,
  rmById,
  batchKg,
  cfaBatchKg,
  benchBatchG,
  labelClaims,
  gummyPieceWeightG,
  wetCastPieceWeightG,
}: {
  groups: Record<string, GummyFormulaIngredient[]>;
  rmById: Map<string, RawMaterialOption>;
  batchKg: number;
  cfaBatchKg: number;
  benchBatchG: number;
  /** Claim context for the Secondary Blend's Overage % column. The
   *  displayed percentage is the SAME claim-anchored value the bench
   *  derives — row grams vs claimBaseGramsForBench — NOT recomputed
   *  from the scaled kilograms (grams and kg scale by the same factor,
   *  so a scaled-side rederivation cancels to 0% — the F0016 bug). */
  labelClaims: LabelClaim[];
  gummyPieceWeightG: number;
  wetCastPieceWeightG: number;
}) {
  const tr = makeTr(useLang());
  const DASH = "\u2014";

  // v52: per-section decimal pickers \u2014 mirrors the bench card's chevron
  // controls (< drops one decimal, > adds one; range 0\u20134). Each section
  // owns its precision independently, exactly like the bench top tab.
  const [primaryDec, setPrimaryDec] = useState<number>(3);
  const [carryDec, setCarryDec] = useState<number>(3);
  const [tankDec, setTankDec] = useState<number>(3);
  const [secDec, setSecDec] = useState<number>(3);
  const [finalDec, setFinalDec] = useState<number>(3);
  const [grandDec, setGrandDec] = useState<number>(3);
  const decBtnStyle = (off: boolean): React.CSSProperties => ({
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
  const decPicker = (
    d: number,
    setD: React.Dispatch<React.SetStateAction<number>>,
  ) => (
    <span
      className="fe-dec-picker"
      style={{ display: "inline-flex", alignItems: "center", gap: 2 }}
    >
      <button
        type="button"
        onClick={() => setD((x) => Math.max(0, x - 1))}
        disabled={d <= 0}
        title="Fewer decimal places"
        aria-label="Fewer decimal places"
        style={decBtnStyle(d <= 0)}
      >
        &lt;
      </button>
      <button
        type="button"
        onClick={() => setD((x) => Math.min(4, x + 1))}
        disabled={d >= 4}
        title="More decimal places"
        aria-label="More decimal places"
        style={decBtnStyle(d >= 4)}
      >
        &gt;
      </button>
    </span>
  );

  // v51.6: first scaling rule (operator spec). The pre-cook Primary
  // Blend scales linearly from the bench top: the ratio is
  //   batchKg (in grams) ÷ TOTAL PRIMARY BLEND (bench grams)
  // e.g. F0001: 100,000 g ÷ 260.50 g = 383.87716× — every Primary
  // Blend row is its bench grams times that ratio, and the section
  // total lands exactly on the Batch size (pre-cook blend) value.
  // Cooked-card sections remain dashed until their rules are defined.
  const totalPrimaryG = (groups["pre-cook"] ?? []).reduce(
    (sum, r) => sum + (Number(r.grams) || 0),
    0,
  );
  const preCookKg = (grams: number) =>
    totalPrimaryG > 0 ? (grams * batchKg) / totalPrimaryG : 0;

  // v51.9: Secondary + Final Blend scaling (operator spec, corrected) —
  // same shape as the Primary Blend rule but referenced to the COOKED
  // side: the bench TOTAL PRIMARY BLEND CARRY OVER (net grams) relates
  // to the CFA BATCH SIZE on the Batch Setup card:
  //   kg = bench grams × (cfaBatchKg ÷ TOTAL CARRY OVER bench net grams)
  // e.g. F0001 at CFA 25 kg: 25,000 g ÷ 223.82 g = 111.697×. The
  // percentage columns work exactly like the bench card (they're
  // scale-invariant ratios of the bench grand total cooked blend).
  // NOTE: defined as a lazy function — benchNetG below isn't initialized
  // yet at this point in the body, but every call happens at render.
  const cfaKg = (grams: number) => {
    const carryNetTotalG = (groups["pre-cook"] ?? []).reduce(
      (s, r) => s + benchNetG(r),
      0,
    );
    return carryNetTotalG > 0 ? (grams * cfaBatchKg) / carryNetTotalG : 0;
  };

  // v51.7: Primary Blend Carry Over (operator spec) — the percentage
  // columns CARRY OVER unchanged from the bench top (they're ratios,
  // scale-invariant), and the kilograms flow through the identical
  // moisture-loss functions the bench card uses, applied to the scaled
  // inputs. Reusing the same helpers guarantees the two cards agree.
  const preCookRows = groups["pre-cook"] ?? [];
  const secondaryG = (groups["cooked"] ?? []).reduce((sum, r) => sum + (Number(r.grams) || 0), 0);
  const finalG = (groups["final"] ?? []).reduce((sum, r) => sum + (Number(r.grams) || 0), 0);
  const carryWaterPct = computeCarryOverWaterPct({
    preCookRows,
    benchBatchG,
    secondaryG,
    finalG,
  });
  const carryLossPct = (r: GummyFormulaIngredient): number => {
    if (isWaterRow(r)) return carryWaterPct;
    const raw = Number(r.moistureLossPct);
    return Number.isFinite(raw) ? raw : carryOverDefaultMoisturePct(r);
  };
  const benchNetG = (r: GummyFormulaIngredient) =>
    (Number(r.grams) || 0) * (1 - carryLossPct(r) / 100);
  const carryNetKg = (r: GummyFormulaIngredient) =>
    preCookKg(Number(r.grams) || 0) * (1 - carryLossPct(r) / 100);
  // Grand Total Cooked Blend, bench basis — carry-over net + secondary
  // + final (equals the bench batch size by water-balance construction).
  const grandCookedG =
    preCookRows.reduce((sum, r) => sum + benchNetG(r), 0) + secondaryG + finalG;
  const carryPctFin = (r: GummyFormulaIngredient) =>
    grandCookedG > 0 ? (benchNetG(r) / grandCookedG) * 100 : 0;
  // Bench rule: SOLUTION rows in Primary Blend Carry Over do NOT
  // contribute to Residual Moisture % (mirrors the bench card's
  // exclusion) — their per-row cell is blank and they're left out of
  // the section total.
  const carryResid = (r: GummyFormulaIngredient) =>
    isSolutionRow(r) ? 0 : waterFractionFor(r) * carryPctFin(r);
  // Secondary / Final Blend bench-mirror math. "% of finished product"
  // uses the bench grand total cooked blend as its base (the same
  // pctBaseG the bench card passes) so the percentages match the bench
  // card exactly. Residual gating mirrors the bench flags: Secondary
  // excludes SOLUTION rows, Final includes them (water rows always
  // contribute).
  const blendPctFin = (r: GummyFormulaIngredient) =>
    grandCookedG > 0 ? ((Number(r.grams) || 0) / grandCookedG) * 100 : 0;
  const blendWaterFrac = (r: GummyFormulaIngredient, includeSolutions: boolean) =>
    isSolutionRow(r) && !includeSolutions ? 0 : waterFractionFor(r);
  const blendResid = (r: GummyFormulaIngredient, includeSolutions: boolean) =>
    blendWaterFrac(r, includeSolutions) * blendPctFin(r);
  // Total Moisture Loss % — weighted aggregate across the carry-over
  // rows: (gross input − net carry-over) ÷ gross input. Scale-invariant,
  // so the bench card, the carry-over section, and the CFA tank section
  // all show the same value.
  const carryNetTotalBenchG = preCookRows.reduce((s, r) => s + benchNetG(r), 0);
  const totalMoistureLossPct =
    totalPrimaryG > 0 ? (1 - carryNetTotalBenchG / totalPrimaryG) * 100 : 0;
  const fmtKg = (kg: number, dec: number = 3) =>
    `${kg.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec })} kg`;

  const th: React.CSSProperties = {
    padding: "8px 12px",
    fontSize: 11,
    fontWeight: 700,
    letterSpacing: "0.09em",
    textTransform: "uppercase",
    color: "var(--ink-3, #8a9498)",
    textAlign: "right",
    // Wrap, don't overflow — with table-layout: fixed the columns hold
    // exactly 130px, so long headers ("% of finished product",
    // "Residual Moisture %") break onto extra lines instead of
    // overlapping their neighbors (same fix as the bench top tab).
    whiteSpace: "normal",
    overflowWrap: "break-word",
    lineHeight: 1.35,
    verticalAlign: "bottom",
  };
  const td: React.CSSProperties = {
    padding: "10px 12px",
    fontSize: 13,
    textAlign: "right",
    color: "var(--ink-3, #8a9498)",
    fontVariantNumeric: "tabular-nums",
  };

  const rowName = (r: GummyFormulaIngredient) => {
    const solution = !r.rawMaterialId && (r.customName ?? "").trim() !== "" && (r.solutionComponents?.length ?? 0) > 0;
    const nm = resolveRowName(r, rmById) || tr("Solution");
    const rm = r.rawMaterialId ? rmById.get(r.rawMaterialId) : null;
    return (
      <td style={{ ...td, textAlign: "left", color: "var(--ink-1, #1f2a2d)" }}>
        {solution ? (
          <div
            style={{
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: "0.09em",
              textTransform: "uppercase",
              color: "var(--ink-3, #8a9498)",
            }}
          >
            {tr("Solution")}
          </div>
        ) : null}
        <div style={{ fontWeight: 600 }}>
          {rm?.fpCode ? (
            <span style={{ color: "var(--teal-700, #1d6c7b)", fontFamily: "monospace" }}>
              {rm.fpCode}
              {" · "}
            </span>
          ) : null}
          {nm}
        </div>
        {rm?.category ? (
          <div style={{ fontSize: 11, color: "var(--ink-3, #8a9498)", textTransform: "capitalize" }}>
            {tr(rm.category)}
          </div>
        ) : null}
      </td>
    );
  };

  const section = (
    subhead: string,
    rows: GummyFormulaIngredient[],
    cols: string[],
    totalLabel: string,
    valueFor?: (col: string, r: GummyFormulaIngredient) => string | null,
    totalFor?: (col: string) => string | null,
    dec?: [number, React.Dispatch<React.SetStateAction<number>>],
  ) => (
    <div
      className="fe-blend-unit"
      style={{
        border: "1px solid var(--line, #e3dcc9)",
        borderRadius: 8,
        margin: "12px 14px",
        background: "var(--paper, #fffdf8)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          padding: "10px 14px 4px",
          fontSize: 13,
          fontWeight: 700,
          color: "var(--teal-900, #0f4a56)",
        }}
      >
        {tr(subhead)}
      </div>
      {/* table-layout: fixed — data columns hold their exact 130px (and
          the picker column its 44px) so the Kilograms / % / Residual
          columns land on identical x-positions in EVERY section table
          and the grand-total band, regardless of column count. */}
      <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
        <thead>
          <tr style={{ borderBottom: "1.5px solid var(--teal-700, #1d6c7b)" }}>
            <th style={{ ...th, textAlign: "left" }}>{tr("Ingredient")}</th>
            {cols.map((c) => (
              <th key={c} style={{ ...th, width: 130 }}>
                {tr(c)}
              </th>
            ))}
            {/* Trailing utility column — hosts the decimal chevrons in
                the total row, same placement as the bench top card. */}
            {dec ? <th style={{ ...th, width: 44 }} /> : null}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} style={{ borderBottom: "1px solid var(--line-2, #efe9da)" }}>
              {rowName(r)}
              {cols.map((c) => {
                const v = valueFor ? valueFor(c, r) : null;
                return (
                  <td key={c} style={v !== null ? { ...td, color: "var(--ink-1, #1f2a2d)", fontWeight: 600 } : td}>
                    {v ?? DASH}
                  </td>
                );
              })}
              {dec ? <td style={td} /> : null}
            </tr>
          ))}
          <tr style={{ background: "var(--cream-soft, #fbf6ec)" }}>
            <td
              style={{
                ...td,
                textAlign: "left",
                fontWeight: 700,
                fontSize: 11.5,
                letterSpacing: "0.06em",
                textTransform: "uppercase",
                color: "var(--teal-900, #0f4a56)",
              }}
            >
              {tr(totalLabel)}
            </td>
            {cols.map((c) => {
              const v = totalFor ? totalFor(c) : null;
              return (
                <td key={c} style={{ ...td, fontWeight: 700, whiteSpace: "nowrap", ...(v !== null ? { color: "var(--teal-900, #0f4a56)" } : null) }}>
                  {v ?? DASH}
                </td>
              );
            })}
            {/* Decimal chevrons — trailing cell of the total row, the
                same spot they occupy on the bench top card. */}
            {dec ? (
              <td style={{ ...td, padding: "8px 6px" }}>
                {decPicker(dec[0], dec[1])}
              </td>
            ) : null}
          </tr>
        </tbody>
      </table>
    </div>
  );

  const card = (
    title: string,
    hint: string,
    children: React.ReactNode,
    // "cooked-static" = cooked-card chrome + print keep-together, but
    // WITHOUT the sticky banner (the operator unfroze this card).
    variant?: "pre-cook" | "cooked" | "cooked-static",
  ) => {
    // The cooked card reuses the bench card's sticky-banner CSS: the
    // header sits inside a .fe-blend-unit--head wrapper (display:
    // contents on screen) so `.fe-blend-card--cooked .fe-blend-unit--head
    // > header` freezes it below the app nav while the card's sections
    // scroll underneath — identical behaviour to the bench top tab.
    const headerEl = (
      <header
        style={{
          padding: "14px 18px 12px",
          background: "var(--cream, #f6efe3)",
          borderBottom: "2px solid var(--teal-700, #1d6c7b)",
          // Per-corner radius mirrors the bench card — the cooked card
          // needs overflow: visible for position: sticky to work, so the
          // header rounds its own top corners instead of relying on the
          // parent's overflow clip.
          borderTopLeftRadius: 6,
          borderTopRightRadius: 6,
        }}
      >
        <div style={{ fontSize: 20, fontWeight: 700, color: "var(--teal-900, #0f4a56)" }}>
          {tr(title)}
        </div>
        <div style={{ fontSize: 12, color: "var(--ink-3, #8a9498)", marginTop: 4 }}>
          {tr(hint)}
        </div>
      </header>
    );
    return (
      <section
        className={variant ? `fe-blend-card fe-blend-card--${variant}` : undefined}
        style={{
          border: "1.5px solid var(--teal-700, #1d6c7b)",
          borderRadius: 8,
          background: "var(--paper, #fffdf8)",
          marginBottom: 14,
          boxShadow: "0 1px 4px rgba(15, 74, 86, 0.10)",
          // overflow: visible (not hidden) — an overflow-clipping ancestor
          // would break the cooked card's sticky banner.
          overflow: "visible",
        }}
      >
        {variant === "cooked" ? (
          <div className="fe-blend-unit fe-blend-unit--head">{headerEl}</div>
        ) : (
          headerEl
        )}
        {children}
      </section>
    );
  };

  return (
    <div>
      {card(
        "Pre-cook blend",
        "Ingredients weighed in before being cooked.",
        section(
          "Primary Blend",
          groups["pre-cook"] ?? [],
          // v83.1: the Overage column joins the Primary Blend when an
          // active was placed here via the claim's Blend selector —
          // same derivation as the Secondary Blend's column. An
          // actives-free Primary Blend keeps its classic single column.
          [
            ...((groups["pre-cook"] ?? []).some((r) => r.sourceLabelClaimId)
              ? ["Overage %"]
              : []),
            "Kilograms",
          ],
          "Total primary blend",
          (c, r) => {
            if (c === "Overage %") {
              if (!r.sourceLabelClaimId) return null;
              const claim = labelClaims.find(
                (lc) => lc.id === r.sourceLabelClaimId,
              );
              const baseG = claim
                ? claimBaseGramsForBench(
                    claim,
                    benchBatchG ?? 0,
                    wetCastPieceWeightG ?? 0,
                    gummyPieceWeightG ?? 0,
                  )
                : 0;
              if (baseG <= 0) return null;
              const actualG = Number(r.grams) || 0;
              const effectiveG = actualG > 0 ? actualG : baseG;
              const pct =
                Math.round((effectiveG / baseG - 1) * 100 * 100) / 100;
              return `${Format.pctSigned(pct)}%`;
            }
            return c === "Kilograms" ? fmtKg(preCookKg(Number(r.grams) || 0), primaryDec) : null;
          },
          (c) =>
            c === "Kilograms"
              ? fmtKg(preCookRows.reduce((sum, r) => sum + preCookKg(Number(r.grams) || 0), 0), primaryDec)
              : null,
          [primaryDec, setPrimaryDec],
        ),
        "pre-cook",
      )}
      {card(
        "Cooked blend",
        "What remains after cooking. Water boils off.",
        <>
          {section(
            "Primary Blend Carry Over",
            groups["pre-cook"] ?? [],
            ["Moisture Loss", "Kilograms", "% of finished product", "Residual Moisture %"],
            "Total primary blend carry over",
            (c, r) => {
              if (c === "Moisture Loss") return `${Format.pctCompact(carryLossPct(r))} %`;
              if (c === "Kilograms") return fmtKg(carryNetKg(r), carryDec);
              if (c === "% of finished product") return `${Format.pctCompact(carryPctFin(r))}%`;
              if (c === "Residual Moisture %")
                return waterFractionFor(r) > 0 && !isSolutionRow(r)
                  ? `${Format.pctCompact(carryResid(r))}%`
                  : null;
              return null;
            },
            (c) => {
              if (c === "Moisture Loss")
                return `${Format.pctCompact(totalMoistureLossPct)} %`;
              if (c === "Kilograms")
                return fmtKg(preCookRows.reduce((sum, r) => sum + carryNetKg(r), 0), carryDec);
              if (c === "% of finished product")
                return `${Format.pctCompact(preCookRows.reduce((sum, r) => sum + carryPctFin(r), 0))}%`;
              if (c === "Residual Moisture %")
                return `${Format.pctCompact(preCookRows.reduce((sum, r) => sum + carryResid(r), 0))}%`;
              return null;
            },
            [carryDec, setCarryDec],
          )}
        </>,
        "cooked-static",
      )}
      {card(
        "CFA Batch",
        "Scaled to the CFA Batch Size — the transferred cooked primary blend plus the secondary and final additions.",
        <>
          {section(
            "Transferred Cooked Primary Blend to CFA Tank",
            groups["pre-cook"] ?? [],
            ["Moisture Loss", "Kilograms", "% of finished product", "Residual Moisture %"],
            "Total transferred to CFA tank",
            (c, r) => {
              // Same values as Primary Blend Carry Over, re-ratioed so the
              // section's total kilograms equals the CFA Batch Size: each
              // row is its bench NET grams × (cfaBatchKg ÷ total carry-over
              // net grams). The percentage columns are scale-invariant and
              // match the carry-over card exactly.
              if (c === "Moisture Loss") return `${Format.pctCompact(carryLossPct(r))} %`;
              if (c === "Kilograms") return fmtKg(cfaKg(benchNetG(r)), tankDec);
              if (c === "% of finished product") return `${Format.pctCompact(carryPctFin(r))}%`;
              if (c === "Residual Moisture %")
                return waterFractionFor(r) > 0 && !isSolutionRow(r)
                  ? `${Format.pctCompact(carryResid(r))}%`
                  : null;
              return null;
            },
            (c) => {
              if (c === "Moisture Loss")
                return `${Format.pctCompact(totalMoistureLossPct)} %`;
              if (c === "Kilograms")
                return fmtKg(preCookRows.reduce((s, r) => s + cfaKg(benchNetG(r)), 0), tankDec);
              if (c === "% of finished product")
                return `${Format.pctCompact(preCookRows.reduce((s, r) => s + carryPctFin(r), 0))}%`;
              if (c === "Residual Moisture %")
                return `${Format.pctCompact(preCookRows.reduce((s, r) => s + carryResid(r), 0))}%`;
              return null;
            },
            [tankDec, setTankDec],
          )}
          {section(
            "Secondary Blend",
            groups["cooked"] ?? [],
            ["Overage %", "Kilograms", "% of finished product", "Residual Moisture %"],
            "Total secondary blend",
            (c, r) => {
              if (c === "Overage %") {
                // Mirror the bench's OverageInput derivation exactly:
                // overage% = (bench grams ÷ claim baseline − 1) × 100,
                // legacy 0-gram rows treated as at-baseline (0%), and
                // the same 2-decimal snap. r.overagePct is stale — the
                // bench stopped writing it when grams became the sole
                // source of truth — so it must not be read here.
                if (!r.sourceLabelClaimId) return null;
                const claim = labelClaims.find(
                  (lc) => lc.id === r.sourceLabelClaimId,
                );
                const baseG = claim
                  ? claimBaseGramsForBench(
                      claim,
                      benchBatchG ?? 0,
                      wetCastPieceWeightG ?? 0,
                      gummyPieceWeightG ?? 0,
                    )
                  : 0;
                if (baseG <= 0) return null;
                const actualG = Number(r.grams) || 0;
                const effectiveG = actualG > 0 ? actualG : baseG;
                const pct =
                  Math.round((effectiveG / baseG - 1) * 100 * 100) / 100;
                return `${Format.pctSigned(pct)}%`;
              }
              if (c === "Kilograms") return fmtKg(cfaKg(Number(r.grams) || 0), secDec);
              if (c === "% of finished product")
                return `${Format.pctCompact(blendPctFin(r))}%`;
              if (c === "Residual Moisture %")
                return blendWaterFrac(r, false) > 0
                  ? `${Format.pctCompact(blendResid(r, false))}%`
                  : null;
              return null;
            },
            (c) => {
              const rows = groups["cooked"] ?? [];
              if (c === "Kilograms")
                return fmtKg(rows.reduce((s, r) => s + cfaKg(Number(r.grams) || 0), 0), secDec);
              if (c === "% of finished product")
                return `${Format.pctCompact(rows.reduce((s, r) => s + blendPctFin(r), 0))}%`;
              if (c === "Residual Moisture %")
                return `${Format.pctCompact(rows.reduce((s, r) => s + blendResid(r, false), 0))}%`;
              return null;
            },
            [secDec, setSecDec],
          )}
          {section(
            "Final Blend",
            groups["final"] ?? [],
            ["Kilograms", "% of finished product", "Residual Moisture %"],
            "Total final blend",
            (c, r) => {
              if (c === "Kilograms") return fmtKg(cfaKg(Number(r.grams) || 0), finalDec);
              if (c === "% of finished product")
                return `${Format.pctCompact(blendPctFin(r))}%`;
              if (c === "Residual Moisture %")
                return blendWaterFrac(r, true) > 0
                  ? `${Format.pctCompact(blendResid(r, true))}%`
                  : null;
              return null;
            },
            (c) => {
              const rows = groups["final"] ?? [];
              if (c === "Kilograms")
                return fmtKg(rows.reduce((s, r) => s + cfaKg(Number(r.grams) || 0), 0), finalDec);
              if (c === "% of finished product")
                return `${Format.pctCompact(rows.reduce((s, r) => s + blendPctFin(r), 0))}%`;
              if (c === "Residual Moisture %")
                return `${Format.pctCompact(rows.reduce((s, r) => s + blendResid(r, true), 0))}%`;
              return null;
            },
            [finalDec, setFinalDec],
          )}
          {(() => {
            // Grand Total CFA Batch \u2014 sums THIS card's three sections:
            // transferred cooked primary blend (= CFA Batch Size by
            // construction) + secondary + final, all on the CFA basis.
            // % of finished sums to 100% across the card; residual is the
            // sum of the three sections' residual totals. Rendered as a
            // table with the same right-anchored column widths as the
            // sections above so the values line up with their columns.
            const secRows = groups["cooked"] ?? [];
            const finRows = groups["final"] ?? [];
            const grandKg =
              preCookRows.reduce((s, r) => s + cfaKg(benchNetG(r)), 0) +
              secRows.reduce((s, r) => s + cfaKg(Number(r.grams) || 0), 0) +
              finRows.reduce((s, r) => s + cfaKg(Number(r.grams) || 0), 0);
            const grandResid =
              preCookRows.reduce((s, r) => s + carryResid(r), 0) +
              secRows.reduce((s, r) => s + blendResid(r, false), 0) +
              finRows.reduce((s, r) => s + blendResid(r, true), 0);
            const grandTd: React.CSSProperties = {
              ...td,
              fontWeight: 700,
              color: "var(--teal-900, #0f4a56)",
              whiteSpace: "nowrap",
            };
            return (
              <div
                className="fe-grand-total-block"
                style={{
                  border: "1.5px solid var(--teal-700, #1d6c7b)",
                  borderRadius: 8,
                  margin: "12px 14px",
                  background: "var(--cream-soft, #fbf6ec)",
                  overflow: "hidden",
                }}
              >
                <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
                  <tbody>
                    <tr>
                      <td
                        style={{
                          ...td,
                          textAlign: "left",
                          fontWeight: 700,
                          fontSize: 12,
                          letterSpacing: "0.06em",
                          textTransform: "uppercase",
                          color: "var(--teal-900, #0f4a56)",
                        }}
                      >
                        {tr("Grand Total CFA Batch")}
                      </td>
                      <td style={{ ...grandTd, width: 130 }}>
                        {fmtKg(grandKg, grandDec)}
                      </td>
                      <td style={{ ...grandTd, width: 130 }}>100%</td>
                      <td style={{ ...grandTd, width: 130 }}>
                        {Format.pctCompact(grandResid)}%
                      </td>
                      <td style={{ ...td, width: 44, padding: "8px 6px" }}>
                        {decPicker(grandDec, setGrandDec)}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            );
          })()}
        </>,
        // "cooked" variant reuses the bench card's sticky-banner CSS so
        // the CFA Batch header freezes below the app nav while its
        // sections scroll underneath.
        "cooked",
      )}
    </div>
  );
}

function CostTab({
  targetYieldUnits,
  materialCostPerGummy,
  laborCostPerGummy,
  overheadCostPerGummy,
  labTestingCostPerGummy,
  topDec,
  onTopDecChange,
  pieceWeightG,
  batchesPerDay,
  cfaBatchesPerDay,
  batchSizeKg,
  cfaBatchSizeKg,
  lineCrewQty,
  onScenarioQtyChange,
}: {
  cost: {
    dollarsPerGummy: number;
    effectiveDollarsPerGummy: number;
    dailyEffectiveYield: number;
    hasCompleteCosts: boolean;
  };
  /** v57.5: Target Yield from the Scale up tab — shown as QTY (Gummies). */
  targetYieldUnits: number;
  /** v57.6: costing-table grand total ÷ Target Yield. Null = "—" (an
   *  ingredient has the line, or no target yield). */
  materialCostPerGummy: number | null;
  /** v59.5: Batch Labor Costs grand total ÷ Target Yield. */
  laborCostPerGummy: number | null;
  /** v65: Overhead Costs Batch Allocation ÷ Target Yield. */
  overheadCostPerGummy: number | null;
  /** v68: Lab Testing card batch total ÷ Target Yield. */
  labTestingCostPerGummy: number | null;
  /** v65: decimal places for the per-gummy readouts (persisted). */
  topDec: number;
  onTopDecChange: React.Dispatch<React.SetStateAction<number>>;
  /** v66.4: finished piece weight (dry, g) — converts true cost per
   *  gummy into cost per kg of bulk gummies. */
  pieceWeightG: number;
  /** v66.7: production context for the Considerations mini card. */
  batchesPerDay: number;
  cfaBatchesPerDay: number;
  batchSizeKg: number;
  cfaBatchSizeKg: number;
  /** v66.9: production-phase crew size (leaders + operators). */
  lineCrewQty: number;
  /** v69.1: non-null while a scenario is active — QTY (Gummies) on the
   *  Considerations card becomes the editable scenario quantity. */
  onScenarioQtyChange: ((n: number) => void) | null;
}) {
  const trTitle = makeTr(useLang());
  // v66.2: shared shells for the QTY mini card + Costs card pair.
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
  const fmt = (v: number) =>
    v.toLocaleString("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: topDec,
      maximumFractionDigits: topDec,
    });
  const trueCost =
    materialCostPerGummy !== null &&
    laborCostPerGummy !== null &&
    overheadCostPerGummy !== null
      ? materialCostPerGummy +
        laborCostPerGummy +
        overheadCostPerGummy +
        (labTestingCostPerGummy ?? 0)
      : null;
  // v66.4: macro readouts — larger denominations print at plain 2
  // decimals (the picker keeps driving the per-gummy figures).
  const fmt2 = (v: number) =>
    v.toLocaleString("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  // v66.6: each component's share of the true cost, shown in
  // parentheses after its dollar figure.
  const pctOf = (v: number) =>
    trueCost !== null && trueCost > 0 ? (
      <span
        style={{
          fontSize: 12,
          fontWeight: 600,
          color: "var(--ink-3, #8a9498)",
          marginLeft: 4,
        }}
      >
        (
        {((v / trueCost) * 100).toLocaleString("en-US", {
          maximumFractionDigits: 1,
        })}
        %)
      </span>
    ) : null;
  const costPerThousand = trueCost !== null ? trueCost * 1000 : null;
  const costPerKg =
    trueCost !== null && pieceWeightG > 0
      ? trueCost * (1000 / pieceWeightG)
      : null;
  // v67: the whole batch in one figure — true cost × target yield.
  const totalBatchCost =
    trueCost !== null && targetYieldUnits > 0
      ? trueCost * targetYieldUnits
      : null;
  return (
    <div
      className="fe-cost-card"
      style={{
        marginBottom: 14,
        display: "flex",
        flexDirection: "column",
        gap: 14,
      }}
    >
      {/* v66.8: Considerations stacked ABOVE Costs (user request) —
          both full width, metrics flowing horizontally. */}
      <div style={shell}>
        <div style={band}>{trTitle("Considerations")}</div>
        <div
          style={{
            padding: 14,
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
            gap: 14,
            alignItems: "end",
          }}
        >
          <ParamBlock label="QTY (Gummies)" nowrap>
            {onScenarioQtyChange ? (
              /* v69.1: scenario active — the quantity is edited HERE.
                 Uncontrolled + commit-on-blur so comma grouping doesn't
                 fight the cursor; key remounts with fresh formatting. */
              <input
                key={"scqty:" + targetYieldUnits}
                type="text"
                inputMode="numeric"
                defaultValue={
                  targetYieldUnits > 0
                    ? Math.round(targetYieldUnits).toLocaleString("en-US")
                    : ""
                }
                onBlur={(e) => {
                  const n = Number(e.target.value.replace(/[^0-9.]/g, ""));
                  onScenarioQtyChange(Number.isFinite(n) ? Math.max(0, n) : 0);
                }}
                className="pricing__input"
                style={{
                  width: 150,
                  fontSize: 20,
                  fontWeight: 700,
                  color: "var(--teal-900, #0f4a56)",
                  fontVariantNumeric: "tabular-nums",
                  textAlign: "right",
                }}
              />
            ) : (
              <div
                style={{
                  fontSize: 22,
                  fontWeight: 700,
                  color: "var(--teal-900, #0f4a56)",
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                {targetYieldUnits > 0
                  ? Math.round(targetYieldUnits).toLocaleString("en-US")
                  : "—"}
              </div>
            )}
          </ParamBlock>
          <ParamBlock label="Batches / day (Primary Blend)" nowrap>
            <ReadOnly>
              {batchesPerDay.toLocaleString("en-US", {
                maximumFractionDigits: 2,
              })}
            </ReadOnly>
          </ParamBlock>
          <ParamBlock label="CFA Batches / day" nowrap>
            <ReadOnly>
              {cfaBatchesPerDay.toLocaleString("en-US", {
                maximumFractionDigits: 2,
              })}
            </ReadOnly>
          </ParamBlock>
          <ParamBlock label="Batch size (pre-cook blend)" nowrap>
            <ReadOnly>
              {batchSizeKg.toLocaleString("en-US", {
                maximumFractionDigits: 1,
              })}{" "}
              kg
            </ReadOnly>
          </ParamBlock>
          <ParamBlock label="CFA Batch Size" nowrap>
            <ReadOnly>
              {cfaBatchSizeKg.toLocaleString("en-US", {
                maximumFractionDigits: 1,
              })}{" "}
              kg
            </ReadOnly>
          </ParamBlock>
          {/* v66.9: production crew headcount from the Line Crew card. */}
          <ParamBlock label="Line Crew QTY" nowrap>
            <ReadOnly>{lineCrewQty.toLocaleString("en-US")}</ReadOnly>
          </ParamBlock>
        </div>
      </div>
      {/* v66.1: titled like the other costing cards. */}
      <div style={shell}>
      <div style={band}>{trTitle("Costs")}</div>
      <div
        style={{
          padding: 14,
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
          gap: 14,
          // v59.6: bottom-align blocks so the $ values sit on one
          // baseline even when a long label wraps to two lines.
          alignItems: "end",
        }}
      >
      {/* v57.6: costing-table grand total ÷ Target Yield — the same
          line rule as the table (any "—" ingredient blanks this). */}
      <ParamBlock label="Material cost / gummy" nowrap>
        <ReadOnly>
          {materialCostPerGummy !== null ? (
            <>
              {fmt(materialCostPerGummy)}
              {pctOf(materialCostPerGummy)}
            </>
          ) : (
            "—"
          )}
        </ReadOnly>
      </ParamBlock>
      {/* v59.5: labor mirror of the material readout — Batch Labor
          Costs grand total ÷ Target Yield. */}
      <ParamBlock label="Direct Labor Cost / gummy" nowrap>
        <ReadOnly>
          {laborCostPerGummy !== null ? (
            <>
              {fmt(laborCostPerGummy)}
              {pctOf(laborCostPerGummy)}
            </>
          ) : (
            "—"
          )}
        </ReadOnly>
      </ParamBlock>
      {/* v65: overhead mirror — Batch Allocation cost per gummy. */}
      <ParamBlock label="Overhead Cost / gummy" nowrap>
        <ReadOnly>
          {overheadCostPerGummy !== null ? (
            <>
              {fmt(overheadCostPerGummy)}
              {pctOf(overheadCostPerGummy)}
            </>
          ) : (
            "—"
          )}
        </ReadOnly>
      </ParamBlock>
      {/* v68: lab testing mirror — per-batch test spend per gummy. */}
      <ParamBlock label="Lab Testing Cost / gummy" nowrap>
        <ReadOnly>
          {labTestingCostPerGummy !== null ? (
            <>
              {fmt(labTestingCostPerGummy)}
              {pctOf(labTestingCostPerGummy)}
            </>
          ) : (
            "—"
          )}
        </ReadOnly>
      </ParamBlock>
      {/* v65: the all-in number — material + direct labor + overhead.
          Blank if any component is unresolved (same line rule). */}
      <ParamBlock label="True Cost / gummy" nowrap>
        <ReadOnly>{trueCost !== null ? fmt(trueCost) : "—"}</ReadOnly>
      </ParamBlock>
      {/* v66.4: macro denominations of the true cost. */}
      <ParamBlock label="Cost per Thousand" nowrap>
        <ReadOnly>
          {costPerThousand !== null ? fmt2(costPerThousand) : "—"}
        </ReadOnly>
      </ParamBlock>
      <ParamBlock label="Cost per Kg" nowrap>
        <ReadOnly>{costPerKg !== null ? fmt2(costPerKg) : "—"}</ReadOnly>
      </ParamBlock>
      {/* v67: material + labor + overhead across the full run. */}
      <ParamBlock label="Total Batch Cost" nowrap>
        <ReadOnly>
          {totalBatchCost !== null ? fmt2(totalBatchCost) : "—"}
        </ReadOnly>
      </ParamBlock>
      <div
        style={{
          gridColumn: "1 / -1",
          display: "flex",
          justifyContent: "flex-end",
        }}
      >
        <DecimalPicker value={topDec} onChange={onTopDecChange} />
      </div>
      </div>
      </div>
    </div>
  );
}

// --- Ingredient table (shared across all three tabs) -------------------------

function IngredientTable({
  tab,
  ingredients,
  rawMaterials,
  benchGramById,
  scaleKgById,
  onUpdate,
  onAdd,
  onRemove,
  rmById,
  yieldPct,
  gummyPieceWeightG,
}: {
  tab: Tab;
  ingredients: GummyFormulaIngredient[];
  rawMaterials: RawMaterialOption[];
  benchGramById: Map<string, number>;
  scaleKgById: Map<string, number>;
  onUpdate: (id: string, patch: Partial<GummyFormulaIngredient>) => void;
  onAdd: () => void;
  onRemove: (id: string) => void;
  rmById: Map<string, RawMaterialOption>;
  yieldPct: number;
  gummyPieceWeightG: number;
}) {
  const tr = makeTr(useLang());
  return (
    <div>
      <table
        style={{
          width: "100%",
          borderCollapse: "collapse",
          background: "var(--paper, #fffdf8)",
          border: "1px solid var(--line, #e3dcc9)",
          borderRadius: 8,
          overflow: "hidden",
          fontSize: 12.5,
        }}
      >
        <thead>
          <tr style={{ background: "var(--cream, #f6efe3)" }}>
            <ITh>Ingredient</ITh>
            <ITh style={{ textAlign: "right", width: 90 }}>%</ITh>
            {tab === "bench" ? <ITh style={{ textAlign: "right", width: 110 }}>Grams</ITh> : null}
            {tab === "scale" ? <ITh style={{ textAlign: "right", width: 110 }}>Kg / batch</ITh> : null}
            {tab === "cost" ? <ITh style={{ textAlign: "right", width: 110 }}>$ / kg</ITh> : null}
            {tab === "cost" ? <ITh style={{ textAlign: "right", width: 90 }}>Solids</ITh> : null}
            {tab === "cost" ? <ITh style={{ textAlign: "right", width: 110 }}>$ / gummy</ITh> : null}
            <ITh style={{ width: 44 }}></ITh>
          </tr>
        </thead>
        <tbody>
          {ingredients.map((row) => {
            const rm = row.rawMaterialId ? rmById.get(row.rawMaterialId) ?? null : null;
            const effCostPerKg =
              row.costPerKgOverride !== null
                ? row.costPerKgOverride
                : rm?.defaultCostPerKg ?? null;
            const effSolids =
              row.solidsOverride !== null && row.solidsOverride !== undefined
                ? row.solidsOverride
                : rm?.defaultSolids ?? 1;

            // Contribution: this row's $/gummy piece.
            let dollarsPerGummyLine = 0;
            if (effCostPerKg !== null) {
              const yFactor = Math.max(0.0001, yieldPct / 100);
              const dollarsPerGramBlend =
                (effCostPerKg / 1000) * (row.pctInFinished / 100) * effSolids / yFactor;
              dollarsPerGummyLine = dollarsPerGramBlend * gummyPieceWeightG;
            }

            return (
              <tr
                key={row.id}
                style={{ borderTop: "1px solid var(--line-2, #efe9da)" }}
              >
                <ITd>
                  <select
                    value={row.rawMaterialId ?? ""}
                    onChange={(e) =>
                      onUpdate(row.id, {
                        rawMaterialId: e.target.value || null,
                        // Wipe overrides when switching to a fresh raw material
                        // so defaults take effect. Rep can re-set overrides
                        // deliberately if they need to.
                        costPerKgOverride: null,
                        solidsOverride: null,
                      })
                    }
                    className="pricing__input"
                    style={{ width: "100%" }}
                  >
                    <option value="">— pick a raw material —</option>
                    {rawMaterials.map((rm) => (
                      <option key={rm.id} value={rm.id}>
                        {rm.fpCode ? `${rm.fpCode} · ` : ""}
                        {rm.name}
                      </option>
                    ))}
                  </select>
                </ITd>
                <ITd style={{ textAlign: "right" }}>
                  <NumberInput
                    value={row.pctInFinished}
                    onChange={(n) => onUpdate(row.id, { pctInFinished: n })}
                    step="0.01"
                    min={0}
                  />
                </ITd>
                {tab === "bench" ? (
                  <ITd style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                    {Format.grams(benchGramById.get(row.id) ?? 0)} g
                  </ITd>
                ) : null}
                {tab === "scale" ? (
                  <ITd style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                    {Format.grams(scaleKgById.get(row.id) ?? 0, 3)} kg
                  </ITd>
                ) : null}
                {tab === "cost" ? (
                  <ITd style={{ textAlign: "right" }}>
                    <NumberInput
                      value={effCostPerKg ?? 0}
                      onChange={(n) =>
                        onUpdate(row.id, { costPerKgOverride: n === 0 ? null : n })
                      }
                      suffix="$"
                      step="0.01"
                      min={0}
                    />
                  </ITd>
                ) : null}
                {tab === "cost" ? (
                  <ITd style={{ textAlign: "right" }}>
                    <NumberInput
                      value={effSolids}
                      onChange={(n) => onUpdate(row.id, { solidsOverride: n })}
                      step="0.01"
                      min={0}
                    />
                  </ITd>
                ) : null}
                {tab === "cost" ? (
                  <ITd style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                    {effCostPerKg === null ? "—" : usd.format(dollarsPerGummyLine)}
                  </ITd>
                ) : null}
                <ITd>
                  <button
                    type="button"
                    onClick={() => onRemove(row.id)}
                    disabled={ingredients.length <= 1}
                    title="Remove row"
                    style={{
                      background: "transparent",
                      border: "none",
                      color: "var(--ink-3, #8a9498)",
                      cursor: ingredients.length <= 1 ? "not-allowed" : "pointer",
                      fontSize: 16,
                    }}
                  >
                    ×
                  </button>
                </ITd>
              </tr>
            );
          })}
        </tbody>
      </table>

      <div style={{ marginTop: 10 }}>
        <button
          type="button"
          onClick={onAdd}
          style={{
            padding: "8px 14px",
            background: "transparent",
            color: "var(--teal-900, #0f4a56)",
            border: "1px dashed var(--line, #e3dcc9)",
            borderRadius: 6,
            fontSize: 12.5,
            fontWeight: 700,
            cursor: "pointer",
          }}
        >
          {tr("+ Add ingredient")}
        </button>
      </div>
    </div>
  );
}

function ITh({ children, style }: { children?: React.ReactNode; style?: React.CSSProperties }) {
  const tr = makeTr(useLang());
  return (
    <th
      style={{
        textAlign: "left",
        padding: "8px 10px",
        fontSize: 11.5,
        fontWeight: 700,
        letterSpacing: "0.09em",
        textTransform: "uppercase",
        color: "var(--ink-3, #8a9498)",
        borderBottom: "1.5px solid var(--teal-700, #1d6c7b)",
        ...style,
      }}
    >
      {typeof children === "string" ? tr(children) : children}
    </th>
  );
}
function ITd({ children, style }: { children: React.ReactNode; style?: React.CSSProperties }) {
  return (
    <td
      style={{
        padding: "6px 10px",
        verticalAlign: "middle",
        ...style,
      }}
    >
      {children}
    </td>
  );
}

// -----------------------------------------------------------------------------
// ProcessNoteBlock — reusable collapsible container for a process-note
// section (Cooking, or Process for a specific subsection). Mirrors the
// chevron-based toggle used by NotesCard / AuditTimeline: the header row
// is a click target whose ▶ arrow rotates 90° on expand. Collapsed by
// default so the ingredient table stays visually front-and-center; the
// operator opens the block when they need to review or edit the notes.
//
// forceExpanded flips every block open (used by the Print pipeline so
// the printed sheet includes the note text without stomping user state).
// Everything else — default detection, red banner, Reset link, Edit/read
// toggle, textarea — lives inside so both call sites (cooking + per
// subsection) share exactly the same visual + behaviour.
// -----------------------------------------------------------------------------
function ProcessNoteBlock({
  label,
  currentNote,
  defaultNote,
  onNoteChange,
  editing,
  onEditingChange,
  editPlaceholder,
  emptyReadOnlyText,
  forceExpanded,
}: {
  /** Header label — "Cooking" or "Process". Colon is appended by us. */
  label: string;
  currentNote: string;
  defaultNote: string;
  onNoteChange: (text: string) => void;
  editing: boolean;
  onEditingChange: (next: boolean) => void;
  editPlaceholder: string;
  emptyReadOnlyText: string;
  /** When true, forces the block open regardless of local expanded
   *  state (print pipeline uses this so printed sheets include the
   *  note text). Local expand/collapse state is untouched. */
  forceExpanded?: boolean;
}) {
  // Collapsed by default — matches Notes / Activity so the card body
  // reads clean until the operator explicitly opens the block.
  const [expandedState, setExpanded] = React.useState(false);
  const expanded = !!forceExpanded || expandedState;
  const isAtDefault =
    defaultNote.length > 0 && currentNote.trim() === defaultNote.trim();
  // Short one-line preview shown next to the chevron when collapsed so
  // the operator can spot which block is which without opening each
  // one. Empty / default-only notes show a subdued placeholder instead.
  const previewText = currentNote
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  const previewLabel = previewText
    ? previewText
    : "no notes yet";

  return (
    <div
      className="fe-process-notes"
      style={{
        borderBottom: "1px solid var(--line-2, #efe9da)",
        background: "var(--cream-soft, #fbf6ec)",
      }}
    >
      {/* Header — always visible, click to toggle. Placeholder banner
          renders here when we're at the default so reg-affairs still
          sees "not reviewed" without expanding. */}
      <button
        type="button"
        onClick={() => setExpanded((s) => !s)}
        aria-expanded={expanded}
        style={{
          width: "100%",
          padding: "10px 14px",
          background: "transparent",
          border: "none",
          display: "flex",
          alignItems: "center",
          gap: 10,
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <span
          aria-hidden="true"
          style={{
            fontSize: 10,
            color: "var(--teal-900, #0f4a56)",
            transform: expanded ? "rotate(90deg)" : "rotate(0deg)",
            transition: "transform 120ms ease",
            display: "inline-block",
            width: 10,
            flex: "0 0 auto",
          }}
        >
          &#9654;
        </span>
        <span
          style={{
            fontSize: 13,
            fontWeight: 700,
            color: "var(--teal-900, #0f4a56)",
            flex: "0 0 auto",
          }}
        >
          {label}:
        </span>
        {/* Preview of the current note (collapsed only). Placeholder
            banner takes precedence — when the note is still the seeded
            default the red banner replaces the preview so it's clear
            reg-affairs hasn't reviewed this yet. */}
        {!expanded ? (
          isAtDefault ? (
            <span
              style={{
                fontSize: 12,
                fontWeight: 700,
                color: "#b91c1c",
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {PROCESS_NOTES_PLACEHOLDER_NOTICE}
            </span>
          ) : (
            <span
              style={{
                fontSize: 12,
                color: "var(--ink-3, #8a9498)",
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {previewLabel}
            </span>
          )
        ) : (
          // Spacer keeps the Reset / Edit buttons pushed to the right
          // in the expanded state — same layout as the old inline
          // header row that this component replaces.
          <span style={{ flex: 1 }} />
        )}
        {/* Reset + Edit actions — only rendered when expanded so
            collapsed rows stay clean. Placed inside the header button
            visually but with their own onClick handlers that stop
            propagation so hitting them doesn't collapse the block. */}
        {expanded ? (
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 12,
              flex: "0 0 auto",
            }}
          >
            {defaultNote && !isAtDefault ? (
              <span
                role="button"
                tabIndex={0}
                onClick={(e) => {
                  e.stopPropagation();
                  onNoteChange(defaultNote);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    e.stopPropagation();
                    onNoteChange(defaultNote);
                  }
                }}
                style={{
                  padding: "2px 6px",
                  fontSize: 11.5,
                  fontWeight: 700,
                  letterSpacing: "0.08em",
                  textTransform: "uppercase",
                  color: "var(--teal-700, #1d6c7b)",
                  cursor: "pointer",
                  borderRadius: 6,
                }}
              >
                Reset to default
              </span>
            ) : null}
            <span
              role="button"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation();
                onEditingChange(!editing);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  onEditingChange(!editing);
                }
              }}
              style={{
                padding: "5px 12px",
                background: editing ? "var(--teal-700, #1d6c7b)" : "transparent",
                color: editing ? "#fff" : "var(--teal-900, #0f4a56)",
                border: "1px solid var(--teal-700, #1d6c7b)",
                borderRadius: 6,
                fontSize: 11.5,
                fontWeight: 700,
                letterSpacing: "0.08em",
                textTransform: "uppercase",
                cursor: "pointer",
                transition: "background 0.12s ease, color 0.12s ease",
              }}
            >
              {editing ? "Done editing" : "Edit"}
            </span>
          </span>
        ) : null}
      </button>
      {expanded ? (
        <div style={{ padding: "0 14px 14px" }}>
          {isAtDefault ? (
            <div
              role="alert"
              style={{
                marginBottom: 6,
                fontSize: 12,
                fontWeight: 700,
                color: "#b91c1c",
              }}
            >
              {PROCESS_NOTES_PLACEHOLDER_NOTICE}
            </div>
          ) : null}
          {editing ? (
            <textarea
              value={currentNote}
              onChange={(e) => onNoteChange(e.target.value)}
              rows={6}
              placeholder={editPlaceholder}
              className="pricing__input"
              style={{
                width: "100%",
                resize: "vertical",
                fontFamily: "inherit",
                fontSize: 12.5,
                lineHeight: 1.5,
              }}
              autoFocus
            />
          ) : (
            <div
              style={{
                width: "100%",
                padding: "10px 12px",
                background: "#fff",
                border: "1px solid var(--line, #e3dcc9)",
                borderRadius: 6,
                fontSize: 12.5,
                lineHeight: 1.5,
                color: currentNote.trim()
                  ? "var(--ink, #1f2a2d)"
                  : "var(--ink-3, #8a9498)",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                minHeight: 60,
              }}
            >
              {currentNote.trim() || emptyReadOnlyText}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

// -----------------------------------------------------------------------------
// BlendSectionCard — one card per blend phase (Pre-cook / Secondary / Final).
// Contains the phase's ingredient table (ingredient picker + grams + cost),
// a subtotal row, and its own "+ Add ingredient" button. Independent from
// the other phases' cards.
// -----------------------------------------------------------------------------
function BlendSectionCard({
  phase,
  rows,
  rawMaterials,
  rmById,
  savedSolutions,
  onUpdate,
  onAddRow,
  onAddSolution,
  onAddSavedSolution,
  onSaveSolutionToLibrary,
  canRemoveSolution,
  onRemoveSavedSolution,
  onRemoveRow,
  onReorderRow,
  processNote,
  defaultProcessNote,
  onProcessNoteChange,
  cookingProcessNote,
  defaultCookingProcessNote,
  onCookingProcessNoteChange,
  finalRows,
  onAddFinalRow,
  onAddFinalSolution,
  onAddSavedFinalSolution,
  finalProcessNote,
  defaultFinalProcessNote,
  onFinalProcessNoteChange,
  carryOverRows,
  carryOverUnit,
  benchBatchG,
  sectionUnitValue,
  onSectionUnitChange,
  labelClaims,
  gummyPieceWeightG,
  wetCastPieceWeightG,
  printing,
}: {
  phase: BlendPhase;
  rows: GummyFormulaIngredient[];
  rawMaterials: RawMaterialOption[];
  rmById: Map<string, RawMaterialOption>;
  savedSolutions: SavedSolution[];
  onUpdate: (id: string, patch: Partial<GummyFormulaIngredient>) => void;
  onAddRow: () => void;
  onAddSolution: () => void;
  onAddSavedSolution: (s: SavedSolution) => void;
  onSaveSolutionToLibrary: (
    row: GummyFormulaIngredient,
  ) => Promise<{ ok: true; solution: SavedSolution } | { ok: false; error: string }>;
  /** v85.1: draw the library's Remove control (admins only). */
  canRemoveSolution: boolean;
  onRemoveSavedSolution: (
    s: SavedSolution,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  onRemoveRow: (id: string) => void;
  /** Drag-and-drop reorder. Fired when the operator drops one row (fromId)
   *  onto another (toId) in ANY subsection of this card — including the
   *  Primary Blend Carry Over subsection, which reorders the same
   *  pre-cook rows that the pre-cook card renders. Rows in different
   *  phases can't be cross-dropped; the parent handler ignores the call
   *  in that case. */
  onReorderRow: (fromId: string, toId: string) => void;
  processNote: string;
  /** Canonical default text for this phase. Used to detect whether the
   *  current process note is unmodified (banner + Reset link) and as the
   *  target when Reset is clicked. */
  defaultProcessNote: string;
  onProcessNoteChange: (text: string) => void;
  /** Cooked-only: top-level "Cooking" Process notes block rendered right
   *  under the card header, above the Secondary and Final subsections.
   *  Independent default/reset/edit state from the two subsections. */
  cookingProcessNote?: string;
  defaultCookingProcessNote?: string;
  onCookingProcessNoteChange?: (text: string) => void;
  /** Cooked-only: rows/handlers for the Final Blend subsection that lives
   *  inside the same card, right under Secondary Blend. Optional so the
   *  pre-cook card doesn't need to pass them. */
  finalRows?: GummyFormulaIngredient[];
  onAddFinalRow?: () => void;
  onAddFinalSolution?: () => void;
  onAddSavedFinalSolution?: (s: SavedSolution) => void;
  /** Cooked-only: Process notes for the Final Blend subsection. When the
   *  cooked card renders, Secondary Blend and Final Blend each get their
   *  own Process notes block with independent default/reset/edit state. */
  finalProcessNote?: string;
  defaultFinalProcessNote?: string;
  onFinalProcessNoteChange?: (text: string) => void;
  /** Cooked-only: read-only display of the pre-cook blend's ingredient
   *  rows so the cook operator can see what's carrying into the pot.
   *  Rendered as a subsection at the very top of the cooked card, above
   *  the "Cooking" process notes and the Secondary/Final subsections.
   *  Optional — when undefined or empty, the subsection is not rendered. */
  carryOverRows?: GummyFormulaIngredient[];
  /** Cooked-only: unit to render the carry-over subsection in. When
   *  provided, the Primary Blend Carry Over rows display in this unit
   *  instead of the cooked card's own sectionUnit — so operators can see
   *  the same unit as the Pre-cook card. Falls back to the effective
   *  section unit when undefined. */
  carryOverUnit?: LabelClaimUnit;
  /** Cooked-only: bench-top batch size in grams, used to auto-compute
   *  the moisture-loss % on water rows in the Primary Blend Carry Over
   *  subsection so the recipe balances (Primary net + Secondary + Final
   *  = benchBatchG). Optional so the pre-cook card doesn't need it. */
  benchBatchG?: number;
  /** When provided, makes the section unit controlled by the parent
   *  (used for the pre-cook card so the Cooked card's carry-over
   *  subsection can mirror it). When undefined, the card manages its
   *  own local sectionUnit state. */
  sectionUnitValue?: LabelClaimUnit;
  onSectionUnitChange?: (u: LabelClaimUnit) => void;
  /** Cooked-only: current label claims for the version. Passed through
   *  so the Secondary Blend subsection can look up the claim for a
   *  claim-sourced row and drive the Overage % column's grams
   *  recomputation. Undefined for cards that don't need it (pre-cook). */
  labelClaims?: LabelClaim[];
  /** Cooked-only: finished (dried) per-gummy piece weight in grams. Used
   *  as the fallback when wetCastPieceWeightG is missing / <= 0. Paired
   *  with benchBatchG + a label claim's amount inside
   *  claimBaseGramsForBench. */
  gummyPieceWeightG?: number;
  /** Cooked-only: wet cast per-gummy piece weight in grams. Primary input
   *  to claimBaseGramsForBench — the bench batch is measured wet, so
   *  pieces-per-batch = benchBatchG / wetCastPieceWeightG. Active mass
   *  survives drying so the per-piece claim amount stays the same. Falls
   *  back to gummyPieceWeightG inside the helper when undefined / <= 0. */
  wetCastPieceWeightG?: number;
  /** When true, force every collapsible child (Process notes blocks,
   *  Solution Composition dropdowns) into an expanded state so the
   *  printed spec sheet includes their contents. On-screen this stays
   *  false and each block keeps its own operator-controlled toggle. */
  printing?: boolean;
}) {
  // Solution menu: "+ Add solution ▾" opens a popover with "Empty" +
  // every saved-library entry.
  const [solutionMenuOpen, setSolutionMenuOpen] = useState(false);
  // v85.1: removing a library entry takes two clicks, not a confirm() — a
  // modal dialog blocks the page (and any automation driving it). The ×
  // arms, "Remove?" commits.
  const [armedSolutionRemovalId, setArmedSolutionRemovalId] = useState<
    string | null
  >(null);
  const [solutionRemoveError, setSolutionRemoveError] = useState<string | null>(
    null,
  );
  // Independent menu state for the Final Blend subsection so opening
  // that one doesn't close/toggle the Secondary Blend one.
  const [finalSolutionMenuOpen, setFinalSolutionMenuOpen] = useState(false);
  // Process text starts read-only. The rep has to click Edit to modify it,
  // which prevents accidental changes and makes edits deliberate. Each
  // subsection (Secondary + Final on cooked) has its own edit-mode toggle so
  // toggling one doesn't affect the other.
  const [processEditing, setProcessEditing] = useState(false);
  const [finalProcessEditing, setFinalProcessEditing] = useState(false);
  // Top-level "Cooking" Process notes edit toggle (cooked card only). Kept
  // independent of the Secondary/Final subsection toggles so opening one
  // doesn't affect the others.
  const [cookingProcessEditing, setCookingProcessEditing] = useState(false);
  const lang = useLang();
  const tr = makeTr(lang);
  const label = BLEND_PHASE_LABELS[phase];
  const hint = BLEND_PHASE_HINTS[phase];
  // Number of decimal places to show in this section's Total row. Kept
  // per-section so pre-cook can show 3 dp while other sections stay at 2
  // (or vice versa). 0..4 covered by the inline picker.
  const [totalDecimals, setTotalDecimals] = useState<number>(3);
  // Independent decimal-places picker for the Primary Blend Carry Over
  // subsection on the cooked card. Kept separate from `totalDecimals` so
  // the operator can dial in a different precision on the carry-over
  // display vs. the Secondary/Final totals below it. 0..4 range, default 2.
  const [carryOverDecimals, setCarryOverDecimals] = useState<number>(2);
  // Independent decimal-places picker for the Grand Total Cooked Blend
  // footer row (grams, % of finished, residual moisture %). Uses its own
  // state so the operator can dial the summary line's precision without
  // touching the subsection totals above it. Default 2.
  const [grandTotalDecimals, setGrandTotalDecimals] = useState<number>(2);
  // Section-level unit picker — mirrors the mcg/mg/g options on Label
  // claims. Every ingredient row + total is displayed and entered in the
  // selected unit; internally the values are still stored as grams so
  // percentages, scale-up, and cost math don't have to know about the
  // display unit. Default "g" for the bench-scale author.
  const [sectionUnit, setSectionUnit] = useState<LabelClaimUnit>("g");
  // Drag-and-drop reorder state — shared across every subsection in this
  // card (Primary/Secondary/Final/Carry Over) so a drop into any table
  // triggers the same reorder handler on the parent. `draggingId` styles
  // the source row (opacity 0.4) so the operator can see what's picked
  // up; `dropTargetId` styles the hover-over row with a bold top border
  // as a drop-hint. Both are cleared on drop or dragEnd.
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const unitFactor: Record<LabelClaimUnit, number> = {
    g: 1,
    mg: 1000,
    mcg: 1_000_000,
  };
  // When the parent controls the section unit (pre-cook card), use its
  // value/setter; otherwise fall back to local state. This lets the
  // Cooked card mirror the Pre-cook card's unit in the carry-over
  // subsection while keeping its own Secondary/Final subsections on
  // their own local unit.
  const effectiveSectionUnit: LabelClaimUnit = sectionUnitValue ?? sectionUnit;
  const effectiveSetSectionUnit: (u: LabelClaimUnit) => void =
    onSectionUnitChange ?? setSectionUnit;
  const factor = unitFactor[effectiveSectionUnit];
  // Carry-over subsection unit — parent (FormulaEditor) passes the
  // pre-cook card's unit so this card's Primary Blend Carry Over rows
  // display in the same unit as the Pre-cook card. Falls back to the
  // effective section unit when not provided.
  const carryOverEffectiveUnit: LabelClaimUnit =
    carryOverUnit ?? effectiveSectionUnit;
  const carryOverFactor = unitFactor[carryOverEffectiveUnit];
  const carryOverUnitLabel =
    carryOverEffectiveUnit === "g"
      ? "Grams"
      : carryOverEffectiveUnit === "mg"
        ? "Milligrams"
        : "Micrograms";

  // Shared grand-total-cooked-blend math — used by the new "% of finished
  // product" column that appears in every subsection of the cooked card
  // (Primary Blend Carry Over, Secondary Blend, Final Blend). Each row's
  // percentage is (row grams / grandTotalCookedBlendG) * 100. Guarded by
  // phase === "cooked" so the pre-cook card's rendering stays unchanged.
  const secondaryTotalG =
    phase === "cooked"
      ? rows.reduce((s, r) => s + (Number(r.grams) || 0), 0)
      : 0;
  const finalTotalG =
    phase === "cooked"
      ? (finalRows ?? []).reduce((s, r) => s + (Number(r.grams) || 0), 0)
      : 0;
  const primaryNetTotalG =
    phase === "cooked" && carryOverRows && carryOverRows.length > 0
      ? computeCarryOverPrimaryNetG({
          preCookRows: carryOverRows,
          benchBatchG: benchBatchG ?? 0,
          secondaryG: secondaryTotalG,
          finalG: finalTotalG,
        })
      : 0;
  const grandTotalCookedBlendG =
    primaryNetTotalG + secondaryTotalG + finalTotalG;
  // Formatter for the "% of finished product" cell — mirrors the pctOfBench
  // pattern (2 dp, drop trailing .00 so 12.00% renders as 12%). Returns
  // "0%" when the base is 0 to avoid divide-by-zero. Uses shared
  // Format.pctCompact so every subsection's percentage cell reads the same.
  const formatPctOfFinished = (grams: number): string => {
    if (grandTotalCookedBlendG <= 0) return "0";
    return Format.pctCompact((grams / grandTotalCookedBlendG) * 100);
  };
  // Formatter for the "Residual Moisture %" column — takes the residual
  // pct directly (already multiplied through waterFraction × pctOfFinished)
  // and mirrors the ".00" trim pattern used by formatPctOfFinished. Used
  // by both the carry-over subsection and renderIngredientsBlock below so
  // every subsection's residual cell formats identically.
  const formatResidualPct = (residualPct: number): string => Format.pctCompact(residualPct);

  // Drag-and-drop wiring for a single blend row. Returns the set of
  // <tr>-level HTML5 DnD props plus a JSX drag-handle to render inside
  // the row's first cell. The handle sits as an absolutely-positioned
  // ⋮⋮ glyph at the far left of the ingredient/name cell with a small
  // negative margin so it doesn't shift the column widths — every
  // subsection in this card uses different colspans (pre-cook 3 cols,
  // cooked 4/5 cols, carry-over 6 cols) so adding a real column would
  // have required editing every thead + total row. Absolute-positioning
  // sidesteps that entirely.
  //
  // The tr keeps `draggable` on the row (native HTML5 DnD is happy with
  // inputs inside a draggable tr — text-selection + typing still works
  // in Chrome), and the handle itself is also draggable so the row is
  // easy to grab even when the operator's cursor is over an input.
  const rowDndBaseStyle = (rowId: string): React.CSSProperties => ({
    opacity: draggingId === rowId ? 0.4 : 1,
    borderTop:
      dropTargetId === rowId
        ? "2px solid var(--teal-700, #1d6c7b)"
        : undefined,
  });
  const rowDndTrProps = (rowId: string) => ({
    draggable: true,
    onDragStart: (e: React.DragEvent<HTMLTableRowElement>) => {
      e.dataTransfer.setData("text/plain", rowId);
      e.dataTransfer.effectAllowed = "move";
      setDraggingId(rowId);
    },
    onDragOver: (e: React.DragEvent<HTMLTableRowElement>) => {
      // Prevent-default is what tells the browser this is a valid drop
      // target. Without it, onDrop never fires.
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (dropTargetId !== rowId) setDropTargetId(rowId);
    },
    onDragLeave: (e: React.DragEvent<HTMLTableRowElement>) => {
      // Only clear the drop hint when the pointer actually leaves this
      // row (not just moves to a child element). relatedTarget is the
      // element the pointer entered — if it's still inside currentTarget,
      // we're just moving between cells.
      const next = e.relatedTarget as Node | null;
      if (next && e.currentTarget.contains(next)) return;
      if (dropTargetId === rowId) setDropTargetId(null);
    },
    onDrop: (e: React.DragEvent<HTMLTableRowElement>) => {
      e.preventDefault();
      const fromId = e.dataTransfer.getData("text/plain");
      setDraggingId(null);
      setDropTargetId(null);
      if (fromId && fromId !== rowId) onReorderRow(fromId, rowId);
    },
    onDragEnd: () => {
      setDraggingId(null);
      setDropTargetId(null);
    },
  });
  // Small ⋮⋮ handle rendered inside the first cell of every blend row.
  // Absolute-positioned so it sits in the gutter without a real column;
  // mirrors the delete-× opacity-on-hover pattern below.
  const renderDragHandle = (rowId: string, hover: boolean) => (
    <span
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData("text/plain", rowId);
        e.dataTransfer.effectAllowed = "move";
        setDraggingId(rowId);
      }}
      onDragEnd={() => {
        setDraggingId(null);
        setDropTargetId(null);
      }}
      title="Drag to reorder"
      aria-label="Drag to reorder"
      style={{
        position: "absolute",
        left: -4,
        top: "50%",
        transform: "translateY(-50%)",
        fontSize: 13,
        lineHeight: 1,
        color: "var(--ink-3, #8a9498)",
        cursor: "grab",
        userSelect: "none",
        // Match the delete-× opacity ramp so the affordance only fully
        // reveals on row hover, keeping the resting state clean.
        opacity: hover || draggingId === rowId ? 0.9 : 0.25,
        transition: "opacity 80ms ease",
      }}
    >
      ⋮⋮
    </span>
  );

  return (
    <section
      className={`fe-blend-card fe-blend-card--${phase}`}
      style={{
        marginBottom: 14,
        border: "1px solid var(--line, #e3dcc9)",
        borderRadius: 8,
        background: "var(--paper, #fffdf8)",
        // overflow: visible so the ingredient-picker's absolute-positioned
        // results dropdown can extend below the section boundary. The
        // header's border-radius is handled per-corner instead of relying
        // on the parent's overflow clip.
        overflow: "visible",
      }}
    >
      {/* Card header — cream band across the top of the card with a
          teal divider underneath. The bold title reads as the card's
          identity without introducing a floating tab shape. */}
      {/* v48.1: header + Primary Blend Carry Over form one
          keep-together print unit — the carry-over table is hand-
          rendered (not via renderIngredientsBlock), so it missed the
          .fe-blend-unit wrapper in v48 and split across pages. */}
      <div className="fe-blend-unit fe-blend-unit--head">
      <header
        style={{
          padding: "14px 18px 12px",
          background: "var(--cream, #f6efe3)",
          borderBottom: "2px solid var(--teal-700, #1d6c7b)",
          borderTopLeftRadius: 8,
          borderTopRightRadius: 8,
        }}
      >
        <div
          style={{
            fontSize: 20,
            fontWeight: 800,
            color: "var(--teal-900, #0f4a56)",
            letterSpacing: "-0.01em",
            lineHeight: 1.15,
          }}
        >
          {tr(label)}
        </div>
        <div
          style={{
            fontSize: 12,
            color: "var(--ink-3, #8a9498)",
            marginTop: 4,
          }}
        >
          {tr(hint)}
        </div>
      </header>

      {/* Cooked-only: Primary Blend Carry Over — read-only display of
          every ingredient row from the pre-cook blend so the cook
          operator can see what's carrying into the pot. Rendered
          BEFORE the Cooking notes and the Secondary/Final subsections.
          No inputs, no add/delete buttons — just names + amounts scaled
          to the Pre-cook card's current unit (carryOverEffectiveUnit).
          The unit follows the Pre-cook card's picker so operators see
          amounts in the same unit they authored the pre-cook blend in. */}
      {phase === "cooked" && carryOverRows && carryOverRows.length > 0 ? (() => {
        // Water rows in the carry-over auto-balance: their moisture-loss
        // % is computed so Primary (net) + Secondary + Final = benchBatchG.
        // Compute once here and reuse for both the water row display and
        // the total. Non-water rows use the per-row explicit
        // moistureLossPct OR carryOverDefaultMoisturePct as a fallback.
        // Reuses the shared secondaryTotalG/finalTotalG (computed above the
        // return) so the water auto-balance and the "% of finished product"
        // column agree by construction.
        const waterPct = computeCarryOverWaterPct({
          preCookRows: carryOverRows,
          benchBatchG: benchBatchG ?? 0,
          secondaryG: secondaryTotalG,
          finalG: finalTotalG,
        });
        // Per-row moisture-loss fraction, clamped to [0, 1]. Water rows
        // always use the auto waterPct — any stored moistureLossPct on a
        // water row is ignored so the balance rule is inviolable. Every
        // other row falls back to its default (see carryOverDefaultMoisturePct
        // at module scope) when moistureLossPct is null/NaN.
        const lossFracFor = (r: GummyFormulaIngredient): number => {
          if (isWaterRow(r)) return waterPct / 100;
          const raw = Number(r.moistureLossPct);
          const pct = Number.isFinite(raw)
            ? raw
            : carryOverDefaultMoisturePct(r);
          if (pct <= 0) return 0;
          if (pct >= 100) return 1;
          return pct / 100;
        };
        // For the input's displayed value — water rows show the auto
        // waterPct; other rows show the explicit value the user typed,
        // otherwise the ingredient's default.
        const moisturePctFor = (r: GummyFormulaIngredient): number => {
          if (isWaterRow(r)) return waterPct;
          const raw = Number(r.moistureLossPct);
          return Number.isFinite(raw) ? raw : carryOverDefaultMoisturePct(r);
        };
        // Sum of NET grams (post-moisture-loss) across every carry-over
        // row — this is what the operator actually sees carrying into
        // the pot after the water boils off. Reuses the shared
        // primaryNetTotalG (computed above the return) so it stays
        // perfectly in sync with the Bench Top card's Primary Blend
        // total and the "% of finished product" column below.
        const totalNetGrams = primaryNetTotalG;
        // Sum of Residual Moisture % across every carry-over row —
        // matches per-row computation exactly (waterFraction × NET
        // grams / grandTotal * 100) so the total ties out with the
        // column above by construction.
        // SOLUTION rows in Primary Blend Carry Over do NOT contribute
        // residual (only Final Blend does). Water ingredient rows and
        // other non-solution rows continue to contribute via
        // waterFractionFor.
        const totalResidualPct = carryOverRows.reduce((s, r) => {
          if (isSolutionRow(r)) return s;
          const wf = waterFractionFor(r);
          if (wf === 0) return s;
          const netG = (Number(r.grams) || 0) * (1 - lossFracFor(r));
          const pctOfFinished =
            grandTotalCookedBlendG > 0
              ? (netG / grandTotalCookedBlendG) * 100
              : 0;
          return s + wf * pctOfFinished;
        }, 0);
        // Total Moisture Loss % — the weighted aggregate across every
        // carry-over row: (gross input − net carry-over) ÷ gross input.
        // This is the loss the operator actually cooks off, so it belongs
        // in the total row under the Moisture Loss column.
        const totalGrossGrams = carryOverRows.reduce(
          (s, r) => s + (Number(r.grams) || 0),
          0,
        );
        const totalMoistureLossPct =
          totalGrossGrams > 0
            ? (1 - totalNetGrams / totalGrossGrams) * 100
            : 0;
        return (
          <div className="fe-blend-panel">
            {/* Subheading — mirrors the "Secondary Blend" / "Final Blend"
                subheading styling from renderIngredientsBlock. */}
            <div
              style={{
                padding: "10px 14px 4px",
                borderTop: "1px solid var(--line-2, #efe9da)",
                fontSize: 14.5,
                fontWeight: 700,
                color: "var(--teal-900, #0f4a56)",
                letterSpacing: "-0.005em",
              }}
            >
              {tr("Primary Blend Carry Over")}
            </div>
            <table
              style={{
                width: "100%",
                borderCollapse: "collapse",
                fontSize: 12.5,
                tableLayout: "fixed",
              }}
            >
              <thead>
                <tr style={{ background: "var(--cream-soft, #fbf6ec)" }}>
                  <BTh>Ingredient</BTh>
                  {/* Moisture Loss — per-row percentage of the ingredient's
                      mass expected to boil off during cooking. Sits BEFORE
                      the grams column so the reduced grams (grams × (1 −
                      pct/100)) is what's shown in the next cell over. */}
                  <BTh style={{ textAlign: "right", width: 110 }}>
                    Moisture Loss
                  </BTh>
                  {/* Read-only label — the unit is driven by the Pre-cook
                      card's picker, so this header shows the spelled-out
                      unit but isn't interactive from here. */}
                  <BTh style={{ textAlign: "right", width: 120 }}>
                    {carryOverUnitLabel}
                  </BTh>
                  {/* % of finished product — each row's NET grams as a
                      share of the Grand Total Cooked Blend. Sits BETWEEN
                      the grams column and the chevron/delete column. */}
                  <BTh style={{ textAlign: "right", width: 120 }}>
                    <span className="fe-th-break">{lang === "es" ? <>% de<br /> producto<br /> terminado</> : <>% of<br /> finished<br /> product</>}</span>
                  </BTh>
                  {/* Residual Moisture % — the water contribution of each
                      row, expressed as a share of the Grand Total Cooked
                      Blend (waterFraction × % of finished product). Blank
                      for rows with no water. */}
                  <BTh style={{ textAlign: "right", width: 120 }}>
                    Residual Moisture %
                  </BTh>
                  <BTh style={{ width: 40 }} />
                </tr>
              </thead>
              <tbody>
                {carryOverRows.map((row) => {
                  // Drag-and-drop wiring — mirrors the primary/secondary/
                  // final subsections below. Reordering a Primary Blend
                  // Carry Over row rewrites the same underlying pre-cook
                  // rows the Pre-cook card renders, since both point at
                  // the same phase="pre-cook" slice of ingredients.
                  const rowDnd = {
                    trProps: rowDndTrProps(row.id),
                    trStyle: rowDndBaseStyle(row.id),
                    renderHandle: (hover: boolean) =>
                      renderDragHandle(row.id, hover),
                  };
                  // Solutions: show the solution's custom name with a small
                  // SOLUTION label — no component expansion here since this
                  // is a read-only carry-over view.
                  if (isSolutionRow(row)) {
                    const solLossFrac = lossFracFor(row);
                    const solNetGrams = (Number(row.grams) || 0) * (1 - solLossFrac);
                    // Show the explicit value the user set, or the
                    // ingredient's default (see moisturePctFor above).
                    const solMoisturePctValue = moisturePctFor(row);
                    // Solutions can technically be a Water "solution" (rare
                    // but possible via customName), so mirror the same
                    // auto-water treatment as the ingredient rows below.
                    const solIsWater = isWaterRow(row);
                    return (
                      <tr
                        key={row.id}
                        style={{
                          borderBottom: "1px solid var(--line-2, #efe9da)",
                          transition: "opacity 80ms ease",
                          ...rowDnd.trStyle,
                        }}
                        {...rowDnd.trProps}
                      >
                        <BTd style={{ position: "relative" }}>
                          {rowDnd.renderHandle(false)}
                          <div style={{ fontSize: 13.5, fontWeight: 700, color: "var(--ink, #1f2a2d)" }}>
                            {row.customName || tr("Solution")}
                          </div>
                          <div
                            style={{
                              fontSize: 11,
                              fontWeight: 700,
                              letterSpacing: "0.09em",
                              textTransform: "uppercase",
                              color: "var(--ink-3, #8a9498)",
                              marginTop: 2,
                            }}
                          >
                            {tr("Solution")}
                          </div>
                        </BTd>
                        <BTd
                          style={{
                            textAlign: "right",
                            fontVariantNumeric: "tabular-nums",
                            whiteSpace: "nowrap",
                          }}
                        >
                          <div
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 4,
                            }}
                          >
                            <input
                              type="number"
                              min={0}
                              max={100}
                              step="0.1"
                              value={
                                solIsWater
                                  ? Number(solMoisturePctValue.toFixed(2))
                                  : solMoisturePctValue
                              }
                              disabled={solIsWater}
                              title={
                                solIsWater
                                  ? "Auto-calculated so the recipe balances to bench top batch"
                                  : undefined
                              }
                              onFocus={(e) => {
                                // Chrome's <input type="number"> doesn't select
                                // on focus synchronously — defer one frame so the
                                // digits are highlighted and any keystroke
                                // replaces the value instead of prepending to it.
                                const el = e.currentTarget;
                                setTimeout(() => {
                                  try { el.select(); } catch {}
                                }, 0);
                              }}
                              onChange={
                                solIsWater
                                  ? undefined
                                  : (e) => {
                                      const n = Number(e.target.value);
                                      const clamped = !Number.isFinite(n)
                                        ? 0
                                        : Math.max(0, Math.min(100, n));
                                      onUpdate(row.id, {
                                        moistureLossPct: clamped,
                                      });
                                    }
                              }
                              className="pricing__input"
                              style={{
                                width: 60,
                                // Override .pricing__input's `flex: 1` so the
                                // 60px width sticks inside the inline-flex
                                // parent (same pattern as the grams input in
                                // the primary blend tables).
                                flex: "0 0 60px",
                                textAlign: "right",
                                fontVariantNumeric: "tabular-nums",
                                // Muted color hints that the value is
                                // auto-calculated, not user-editable.
                                ...(solIsWater
                                  ? { color: "var(--ink-3, #8a9498)" }
                                  : null),
                              }}
                            />
                            <span
                              style={{
                                fontSize: 12,
                                color: "var(--ink-3, #8a9498)",
                              }}
                            >
                              %
                            </span>
                          </div>
                        </BTd>
                        <BTd
                          style={{
                            textAlign: "right",
                            fontVariantNumeric: "tabular-nums",
                            whiteSpace: "nowrap",
                          }}
                        >
                          <span>
                            {(solNetGrams * carryOverFactor).toFixed(carryOverDecimals)}
                          </span>{" "}
                          <span
                            style={{
                              fontSize: 12,
                              color: "var(--ink-3, #8a9498)",
                            }}
                          >
                            {carryOverEffectiveUnit}
                          </span>
                        </BTd>
                        {/* % of finished product — solution's NET grams
                            as a share of the Grand Total Cooked Blend. */}
                        <BTd
                          style={{
                            textAlign: "right",
                            fontVariantNumeric: "tabular-nums",
                            whiteSpace: "nowrap",
                          }}
                        >
                          <span>{formatPctOfFinished(solNetGrams)}</span>
                          <span
                            style={{
                              fontSize: 12,
                              color: "var(--ink-3, #8a9498)",
                            }}
                          >
                            %
                          </span>
                        </BTd>
                        {/* Residual Moisture % — solutions in Primary Blend
                            Carry Over do NOT contribute residual (only
                            Final Blend does). Render a blank cell so the
                            column width holds; the total row sums only
                            non-solution rows below. */}
                        <BTd
                          style={{
                            textAlign: "right",
                            fontVariantNumeric: "tabular-nums",
                            whiteSpace: "nowrap",
                          }}
                        />
                        <BTd />
                      </tr>
                    );
                  }
                  // Non-solution rows: resolve display name in the order
                  // customName → curated → Fishbowl fp_code → fallback.
                  const resolved =
                    (row.rawMaterialId && rmById.get(row.rawMaterialId)) ||
                    (row.rawMaterialFpCode
                      ? rawMaterials.find(
                          (r) =>
                            (r.fpCode ?? "").toUpperCase() ===
                            (row.rawMaterialFpCode ?? "").toUpperCase(),
                        ) ?? null
                      : null);
                  let displayName: string;
                  if (row.customName) {
                    displayName = row.customName;
                  } else if (resolved) {
                    displayName = resolved.fpCode
                      ? `${resolved.fpCode} · ${resolved.name}`
                      : resolved.name;
                  } else if (row.rawMaterialFpCode) {
                    displayName = row.rawMaterialFpCode;
                  } else {
                    displayName = "Unnamed";
                  }
                  const rowLossFrac = lossFracFor(row);
                  const rowNetGrams = (Number(row.grams) || 0) * (1 - rowLossFrac);
                  // Show the explicit value the user set, or the
                  // ingredient's default (see moisturePctFor above).
                  const rowMoisturePctValue = moisturePctFor(row);
                  // Water rows are auto-computed so the recipe balances
                  // (see computeCarryOverWaterPct). The input is disabled
                  // and shows the calculated value; any stored
                  // moistureLossPct is ignored.
                  const rowIsWater = isWaterRow(row);
                  return (
                    <tr
                      key={row.id}
                      style={{
                        borderBottom: "1px solid var(--line-2, #efe9da)",
                        transition: "opacity 80ms ease",
                        ...rowDnd.trStyle,
                      }}
                      {...rowDnd.trProps}
                    >
                      <BTd style={{ position: "relative" }}>
                        {rowDnd.renderHandle(false)}
                        <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--ink, #1f2a2d)" }}>
                          {displayName}
                        </div>
                        {resolved?.category ? (
                          <div
                            style={{
                              fontSize: 12,
                              color: "var(--ink-3, #8a9498)",
                              marginTop: 2,
                              textTransform: "capitalize",
                            }}
                          >
                            {lang === "es" ? `material de mezcla ${tr(resolved.category)}` : `${resolved.category} blend material`}
                          </div>
                        ) : null}
                      </BTd>
                      <BTd
                        style={{
                          textAlign: "right",
                          fontVariantNumeric: "tabular-nums",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <div
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                          }}
                        >
                          <input
                            type="number"
                            min={0}
                            max={100}
                            step="0.1"
                            value={
                              rowIsWater
                                ? Number(rowMoisturePctValue.toFixed(2))
                                : rowMoisturePctValue
                            }
                            disabled={rowIsWater}
                            title={
                              rowIsWater
                                ? "Auto-calculated so the recipe balances to bench top batch"
                                : undefined
                            }
                            onFocus={(e) => {
                              // Chrome's <input type="number"> doesn't select
                              // on focus synchronously — defer one frame so
                              // the digits are highlighted and any keystroke
                              // replaces the value instead of prepending to it.
                              const el = e.currentTarget;
                              setTimeout(() => {
                                try { el.select(); } catch {}
                              }, 0);
                            }}
                            onChange={
                              rowIsWater
                                ? undefined
                                : (e) => {
                                    const n = Number(e.target.value);
                                    const clamped = !Number.isFinite(n)
                                      ? 0
                                      : Math.max(0, Math.min(100, n));
                                    onUpdate(row.id, {
                                      moistureLossPct: clamped,
                                    });
                                  }
                            }
                            className="pricing__input"
                            style={{
                              width: 60,
                              // Override .pricing__input's `flex: 1` so the
                              // 60px width sticks inside the inline-flex parent.
                              flex: "0 0 60px",
                              textAlign: "right",
                              fontVariantNumeric: "tabular-nums",
                              // Muted color hints that the value is
                              // auto-calculated, not user-editable.
                              ...(rowIsWater
                                ? { color: "var(--ink-3, #8a9498)" }
                                : null),
                            }}
                          />
                          <span
                            style={{
                              fontSize: 12,
                              color: "var(--ink-3, #8a9498)",
                            }}
                          >
                            %
                          </span>
                        </div>
                      </BTd>
                      <BTd
                        style={{
                          textAlign: "right",
                          fontVariantNumeric: "tabular-nums",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <span>
                          {(rowNetGrams * carryOverFactor).toFixed(carryOverDecimals)}
                        </span>{" "}
                        <span
                          style={{
                            fontSize: 12,
                            color: "var(--ink-3, #8a9498)",
                          }}
                        >
                          {carryOverEffectiveUnit}
                        </span>
                      </BTd>
                      {/* % of finished product — this row's NET grams
                          as a share of the Grand Total Cooked Blend. */}
                      <BTd
                        style={{
                          textAlign: "right",
                          fontVariantNumeric: "tabular-nums",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <span>{formatPctOfFinished(rowNetGrams)}</span>
                        <span
                          style={{
                            fontSize: 12,
                            color: "var(--ink-3, #8a9498)",
                          }}
                        >
                          %
                        </span>
                      </BTd>
                      {/* Residual Moisture % — waterFraction × % of
                          finished. Non-water ingredients render blank. */}
                      {(() => {
                        const rowWaterFrac = waterFractionFor(row);
                        if (rowWaterFrac === 0) {
                          return (
                            <BTd
                              style={{
                                textAlign: "right",
                                fontVariantNumeric: "tabular-nums",
                                whiteSpace: "nowrap",
                              }}
                            />
                          );
                        }
                        const rowPctOfFinished =
                          grandTotalCookedBlendG > 0
                            ? (rowNetGrams / grandTotalCookedBlendG) * 100
                            : 0;
                        const rowResidual = rowWaterFrac * rowPctOfFinished;
                        return (
                          <BTd
                            style={{
                              textAlign: "right",
                              fontVariantNumeric: "tabular-nums",
                              whiteSpace: "nowrap",
                            }}
                          >
                            <span>{formatResidualPct(rowResidual)}</span>
                            <span
                              style={{
                                fontSize: 12,
                                color: "var(--ink-3, #8a9498)",
                              }}
                            >
                              %
                            </span>
                          </BTd>
                        );
                      })()}
                      <BTd />
                    </tr>
                  );
                })}
                {/* Read-only total row — same visual treatment as the
                    Tot rows in renderIngredientsBlock, but without the
                    decimal-chevron controls (this is display-only, so
                    the operator's precision preference on the primary
                    subsection isn't relevant here). */}
                <tr
                  style={{
                    borderTop: "1.5px solid var(--teal-700, #1d6c7b)",
                    background: "var(--cream-soft, #fbf6ec)",
                  }}
                >
                  <BTd>
                    <strong
                      style={{
                        fontSize: 11.5,
                        fontWeight: 700,
                        letterSpacing: "0.09em",
                        textTransform: "uppercase",
                        color: "var(--teal-900, #0f4a56)",
                      }}
                    >
                      {tr("Total primary blend carry over")}
                    </strong>
                  </BTd>
                  {/* Total Moisture Loss — weighted aggregate across the
                      carry-over rows: (gross − net) ÷ gross. */}
                  <BTd
                    style={{
                      textAlign: "right",
                      fontVariantNumeric: "tabular-nums",
                      fontWeight: 700,
                      color: "var(--teal-900, #0f4a56)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    <span>{Format.pctCompact(totalMoistureLossPct)}</span>
                    <span
                      style={{
                        color: "var(--ink-3, #8a9498)",
                        fontWeight: 400,
                      }}
                    >
                      {" %"}
                    </span>
                  </BTd>
                  <BTd
                    style={{
                      textAlign: "right",
                      fontVariantNumeric: "tabular-nums",
                      fontWeight: 700,
                      color: "var(--teal-900, #0f4a56)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                      }}
                    >
                      <span>{(totalNetGrams * carryOverFactor).toFixed(carryOverDecimals)}</span>
                      <span
                        style={{
                          color: "var(--ink-3, #8a9498)",
                          fontWeight: 400,
                        }}
                      >
                        {carryOverEffectiveUnit}
                      </span>
                    </span>
                  </BTd>
                  {/* % of finished product — Primary Blend Carry Over's
                      NET total as a share of the Grand Total Cooked Blend. */}
                  <BTd
                    style={{
                      textAlign: "right",
                      fontVariantNumeric: "tabular-nums",
                      fontWeight: 700,
                      color: "var(--teal-900, #0f4a56)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    <span>{formatPctOfFinished(totalNetGrams)}</span>
                    <span
                      style={{
                        color: "var(--ink-3, #8a9498)",
                        fontWeight: 400,
                      }}
                    >
                      %
                    </span>
                  </BTd>
                  {/* Residual Moisture % — Primary Blend Carry Over's
                      total water contribution as a share of the Grand
                      Total Cooked Blend. */}
                  <BTd
                    style={{
                      textAlign: "right",
                      fontVariantNumeric: "tabular-nums",
                      fontWeight: 700,
                      color: "var(--teal-900, #0f4a56)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    <span>{formatResidualPct(totalResidualPct)}</span>
                    <span
                      style={{
                        color: "var(--ink-3, #8a9498)",
                        fontWeight: 400,
                      }}
                    >
                      %
                    </span>
                  </BTd>
                  <BTd style={{ padding: "8px 6px" }}>
                    {/* Two chevron buttons — mirrors the Secondary/Final
                        total-row picker in renderIngredientsBlock. < drops
                        one decimal (min 0), > adds one (max 4). Bound to
                        `carryOverDecimals` so the carry-over precision is
                        independent of the Secondary/Final totalDecimals. */}
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 2,
                      }}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setCarryOverDecimals((d) => Math.max(0, d - 1))
                        }
                        disabled={carryOverDecimals <= 0}
                        title="Fewer decimal places"
                        aria-label="Fewer decimal places"
                        style={{
                          width: 16,
                          height: 18,
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: "center",
                          fontSize: 11,
                          fontWeight: 700,
                          color:
                            carryOverDecimals <= 0
                              ? "var(--ink-4, #c7cccf)"
                              : "var(--ink-3, #8a9498)",
                          background: "transparent",
                          border: "1px solid var(--line, #e3dcc9)",
                          borderRadius: 3,
                          padding: 0,
                          cursor:
                            carryOverDecimals <= 0 ? "default" : "pointer",
                        }}
                      >
                        &lt;
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setCarryOverDecimals((d) => Math.min(4, d + 1))
                        }
                        disabled={carryOverDecimals >= 4}
                        title="More decimal places"
                        aria-label="More decimal places"
                        style={{
                          width: 16,
                          height: 18,
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: "center",
                          fontSize: 11,
                          fontWeight: 700,
                          color:
                            carryOverDecimals >= 4
                              ? "var(--ink-4, #c7cccf)"
                              : "var(--ink-3, #8a9498)",
                          background: "transparent",
                          border: "1px solid var(--line, #e3dcc9)",
                          borderRadius: 3,
                          padding: 0,
                          cursor:
                            carryOverDecimals >= 4 ? "default" : "pointer",
                        }}
                      >
                        &gt;
                      </button>
                    </span>
                  </BTd>
                </tr>
              </tbody>
            </table>
          </div>
        );
      })() : null}
      </div>

      {/* Cooked-only: top-level "Cooking" Process notes block. Rendered
          right below the card header, above the Secondary Blend and
          Final Blend subsections. Same visual/behaviour as the
          per-subsection Process notes blocks inside renderIngredientsBlock,
          just labelled "Cooking:" instead of "Process:" and wired to
          independent cooking* state. */}
      {phase === "cooked" && onCookingProcessNoteChange ? (
        <ProcessNoteBlock
          label="Cooking"
          currentNote={cookingProcessNote ?? ""}
          defaultNote={defaultCookingProcessNote ?? ""}
          onNoteChange={onCookingProcessNoteChange}
          editing={cookingProcessEditing}
          onEditingChange={setCookingProcessEditing}
          editPlaceholder="Describe the cooking steps, target temperature, solids, pH, etc."
          emptyReadOnlyText="No cooking notes yet — click Edit to add."
          forceExpanded={printing}
        />
      ) : null}

      {(() => {
        // Renders one subsection block: optional subheading + ingredients
        // table (or empty state) + Add ingredient / Add solution row. The
        // section-wide UOM picker and decimal chevrons deliberately share
        // state (sectionUnit / totalDecimals) across every block rendered
        // in this card, since they represent the same card-level display
        // choice. Only the solution-menu open flag is per-subsection so
        // opening one dropdown doesn't affect the other.
        const renderIngredientsBlock = ({
          subHeading,
          blockRows,
          blockOnAddRow,
          blockOnAddSolution,
          blockOnAddSavedSolution,
          blockSolutionMenuOpen,
          setBlockSolutionMenuOpen,
          blockProcessNote,
          blockDefaultProcessNote,
          blockOnProcessNoteChange,
          blockProcessEditing,
          setBlockProcessEditing,
          pctBaseG,
          includeSolutionsInResidual,
          showOverageColumn,
        }: {
          subHeading: string | null;
          blockRows: GummyFormulaIngredient[];
          blockOnAddRow: () => void;
          blockOnAddSolution: () => void;
          blockOnAddSavedSolution: (s: SavedSolution) => void;
          blockSolutionMenuOpen: boolean;
          setBlockSolutionMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
          blockProcessNote: string;
          blockDefaultProcessNote: string;
          blockOnProcessNoteChange: (text: string) => void;
          blockProcessEditing: boolean;
          setBlockProcessEditing: React.Dispatch<React.SetStateAction<boolean>>;
          /** Cooked-only: when > 0, renders an EXTRA "% of finished product"
           *  column to the right of the Grams column. Each row's cell shows
           *  (row.grams / pctBaseG) * 100. Pre-cook passes undefined so the
           *  extra column is skipped and its rendering stays unchanged. */
          pctBaseG?: number;
          /** When true, SOLUTION rows in this block contribute to the
           *  Residual Moisture % column (Final Blend behaviour). When false
           *  or undefined, solutions show a blank residual cell and do NOT
           *  add to the subsection's total residual (Secondary Blend
           *  behaviour). Water ingredient rows (isWaterRow) continue to
           *  contribute regardless — this flag only gates SOLUTION rows. */
          includeSolutionsInResidual?: boolean;
          /** Secondary-Blend-only: when true, renders an extra "Overage %"
           *  column to the LEFT of the Grams column. Claim-sourced rows
           *  (sourceLabelClaimId set) show an editable % input driving the
           *  row's overagePct; non-claim rows show an em-dash. Claim-sourced
           *  rows also lose their inline picker (read-only identity) and
           *  their delete button (removal happens via Label Claims). */
          showOverageColumn?: boolean;
        }) => {
          const totalG = blockRows.reduce(
            (s, r) => s + (Number(r.grams) || 0),
            0,
          );
          // Show the extra % column only when the caller passes a
          // non-zero base. Pre-cook omits pctBaseG so this stays false
          // and the layout is unchanged. When true, the row cell is
          // (grams / pctBaseG) * 100 formatted to 2dp with the ".00"
          // trimmed (matches the pctOfBench pattern used elsewhere).
          const showPctColumn = (pctBaseG ?? 0) > 0;
          const formatBlockPct = (grams: number): string => {
            if (!showPctColumn) return "0";
            return Format.pctCompact((grams / (pctBaseG ?? 1)) * 100);
          };
          // Effective water fraction for residual calculation. SOLUTION rows
          // are gated by includeSolutionsInResidual — when false (Secondary
          // Blend behaviour) solutions contribute 0 residual regardless of
          // their water-component content. Water ingredient rows (isWaterRow)
          // and other ingredient rows continue to use waterFractionFor
          // directly — this flag only gates SOLUTION rows.
          const effectiveWaterFracFor = (r: GummyFormulaIngredient): number => {
            if (isSolutionRow(r) && !includeSolutionsInResidual) return 0;
            return waterFractionFor(r);
          };
          // Residual Moisture % for a row: effectiveWaterFrac × (grams / pctBaseG × 100).
          // Returns 0 when the base is 0 or the row has no water (or is a
          // solution excluded by includeSolutionsInResidual). Callers check
          // effectiveWaterFracFor === 0 separately to render a blank cell.
          const residualPctFor = (r: GummyFormulaIngredient): number => {
            if (!showPctColumn) return 0;
            const wf = effectiveWaterFracFor(r);
            if (wf === 0) return 0;
            const pctOfFinished =
              (Number(r.grams) || 0) / (pctBaseG ?? 1) * 100;
            return wf * pctOfFinished;
          };
          const formatBlockResidualPct = (residualPct: number): string => Format.pctCompact(residualPct);
          // Subsection's total residual — the sum of the per-row residual
          // pct across every row. Mirrors the total-row grams computation
          // so the total ties out with the column above by construction.
          const totalResidualPct = blockRows.reduce(
            (s, r) => s + residualPctFor(r),
            0,
          );
          // Per-subsection default-detection so Secondary and Final each
          // decide independently whether to show the red placeholder-notice
          // banner and the Reset link.
          const blockIsAtDefault =
            blockDefaultProcessNote.length > 0 &&
            blockProcessNote.trim() === blockDefaultProcessNote.trim();
          return (
            <div className="fe-blend-unit fe-blend-panel">
              {/* Optional sub-heading — e.g. "Secondary Blend" or
                  "Final Blend" on the cooked card. Other subsections pass
                  null so nothing renders. */}
              {subHeading ? (
                <div
                  className="fe-blend-subheading"
                  style={{
                    padding: "10px 14px 4px",
                    borderTop: "1px solid var(--line-2, #efe9da)",
                    fontSize: 13,
                    fontWeight: 700,
                    color: "var(--teal-900, #0f4a56)",
                    letterSpacing: "-0.005em",
                  }}
                >
                  {tr(subHeading)}
                </div>
              ) : null}

              {/* Process notes — one block per subsection so Secondary and
                  Final each own their default text, Reset link, Edit
                  toggle, and placeholder banner. Free-text mixing
                  instructions for this subsection (pre-blend pectin,
                  hydration times, pH targets, etc.). Persisted on the
                  version's process_notes JSONB column keyed by phase.
                  Collapsible via chevron so operators can hide the
                  block when scanning the ingredient table. */}
              <ProcessNoteBlock
                label="Process"
                currentNote={blockProcessNote}
                defaultNote={blockDefaultProcessNote}
                onNoteChange={blockOnProcessNoteChange}
                editing={blockProcessEditing}
                onEditingChange={(next) => setBlockProcessEditing(next)}
                editPlaceholder="Describe the mixing steps, hydration times, pH targets, etc."
                emptyReadOnlyText="No process notes yet — click Edit to add."
                forceExpanded={printing}
              />

              {blockRows.length === 0 ? (
                <div
                  style={{
                    padding: "18px 14px",
                    textAlign: "center",
                    color: "var(--ink-3, #8a9498)",
                    fontSize: 12,
                    background: "var(--cream-soft, #fbf6ec)",
                  }}
                >
                  No ingredients yet. Add the first one below.
                </div>
              ) : (
                <table
                  style={{
                    width: "100%",
                    borderCollapse: "collapse",
                    fontSize: 12.5,
                    // Fixed layout so the 120px grams column and 40px delete
                    // column are respected exactly. Without this, auto layout
                    // fudges column widths based on content, causing the
                    // solution rows' internal grid (which uses hard-coded
                    // 120/40) to misalign with the ingredient rows above.
                    tableLayout: "fixed",
                  }}
                >
                  <thead>
                    <tr style={{ background: "var(--cream-soft, #fbf6ec)" }}>
                      <BTh>Ingredient</BTh>
                      {/* Secondary-Blend-only: Overage % — inserted to the
                          LEFT of the Grams column so it visually reads as
                          "add X% on top of the label-claim base". Only
                          renders in the Secondary Blend subsection; other
                          subsections keep their existing layout. */}
                      {showOverageColumn ? (
                        <BTh
                          style={{
                            textAlign: "right",
                            // v83.4: 90 → 160 — the cell's real content
                            // (chevrons + input + "%" plus the "Claim
                            // Baseline: NNN.NN g" caption) needs ~150px;
                            // at 90 the fixed table layout let it spill
                            // into the Grams column (visible crowding on
                            // the Primary Blend card). The Ingredient
                            // column absorbs the difference.
                            width: 160,
                            whiteSpace: "nowrap",
                          }}
                        >
                          Overage %
                        </BTh>
                      ) : null}
                      <BTh style={{ textAlign: "right", width: 120 }}>
                        {/* The column header itself picks the unit for the
                            column. Options spell out the unit (Grams, Milligrams,
                            Micrograms) so the header reads naturally as a
                            column label. Internally we always store grams — the
                            ingredient/total display just rescales when this
                            switches. Every subsection in this card shares the
                            same sectionUnit state, so the picker on either
                            table drives both. When the parent controls the
                            unit (pre-cook card), this write goes through
                            effectiveSetSectionUnit — which propagates to the
                            Cooked card's carry-over subsection. */}
                        <select
                          value={effectiveSectionUnit}
                          onChange={(e) =>
                            effectiveSetSectionUnit(e.target.value as LabelClaimUnit)
                          }
                          aria-label="Unit for this blend section"
                          title="Unit for this blend section"
                          style={{
                            background: "transparent",
                            border: "none",
                            padding: 0,
                            margin: 0,
                            fontSize: "inherit",
                            fontWeight: "inherit",
                            letterSpacing: "inherit",
                            textTransform: "inherit",
                            color: "inherit",
                            cursor: "pointer",
                            textAlign: "right",
                            // Small caret hint via appearance:auto (native
                            // browser look) — keeps the header compact.
                            appearance: "auto",
                          }}
                        >
                          <option value="g">{tr("Grams")}</option>
                          <option value="mg">{tr("Milligrams")}</option>
                          <option value="mcg">{tr("Micrograms")}</option>
                        </select>
                      </BTh>
                      {/* Cooked-only: % of finished product — each row's
                          grams as a share of the Grand Total Cooked Blend.
                          Only renders when the caller passes pctBaseG > 0
                          (Secondary/Final on the cooked card). */}
                      {showPctColumn ? (
                        <BTh style={{ textAlign: "right", width: 120 }}>
                          <span className="fe-th-break">{lang === "es" ? <>% de<br /> producto<br /> terminado</> : <>% of<br /> finished<br /> product</>}</span>
                        </BTh>
                      ) : null}
                      {/* Cooked-only: Residual Moisture % — waterFraction ×
                          the row's % of finished. Blank for non-water. */}
                      {showPctColumn ? (
                        <BTh style={{ textAlign: "right", width: 120 }}>
                          Residual Moisture %
                        </BTh>
                      ) : null}
                      <BTh style={{ width: 40 }} />
                    </tr>
                  </thead>
                  <tbody>
                    {blockRows.map((row) => {
                      // Drag-and-drop wiring — built once per row and
                      // passed to whichever component renders this row.
                      // See dndRowProps / renderDragHandle above for the
                      // handlers + handle glyph.
                      const rowDnd = {
                        trProps: rowDndTrProps(row.id),
                        trStyle: rowDndBaseStyle(row.id),
                        renderHandle: (hover: boolean) =>
                          renderDragHandle(row.id, hover),
                      };
                      // Solution rows have their own layout — a name field, a
                      // total-weight input, and an inline list of component
                      // ingredients with %s that sum to 100.
                      if (isSolutionRow(row)) {
                        return (
                          <SolutionRow
                            key={row.id}
                            row={row}
                            rawMaterials={rawMaterials}
                            savedSolutions={savedSolutions}
                            sectionUnit={effectiveSectionUnit}
                            unitFactor={factor}
                            decimals={totalDecimals}
                            onUpdate={(patch) => onUpdate(row.id, patch)}
                            onSaveToLibrary={() => onSaveSolutionToLibrary(row)}
                            onRemove={() => onRemoveRow(row.id)}
                            // Cooked-only: text shown in the extra
                            // "% of finished product" column so it lines
                            // up with the ingredient rows above. undefined
                            // on pre-cook where the column doesn't exist.
                            pctOfFinishedText={
                              showPctColumn
                                ? formatBlockPct(Number(row.grams) || 0)
                                : undefined
                            }
                            // Cooked-only: text shown in the extra
                            // "Residual Moisture %" column. Empty string
                            // for solutions with no water content, AND for
                            // solutions in subsections that don't include
                            // solutions in residual (Secondary Blend, Primary
                            // Blend Carry Over — gated via
                            // includeSolutionsInResidual). Column width holds
                            // but no digits render.
                            residualMoistureText={
                              showPctColumn
                                ? effectiveWaterFracFor(row) === 0
                                  ? ""
                                  : formatBlockResidualPct(residualPctFor(row))
                                : undefined
                            }
                            // Secondary-Blend-only: solutions can't be
                            // claim-sourced (a claim always seeds an
                            // ingredient row, not a solution), so the
                            // Overage cell is a fixed em-dash. Undefined
                            // in other subsections so no cell renders.
                            showOverageColumn={showOverageColumn}
                            dnd={rowDnd}
                            printing={printing}
                          />
                        );
                      }
                      // Resolve the row to a picker option: try rawMaterialId
                      // first (curated), then fp_code (Fishbowl-only rows use
                      // "fb:CODE" as their id).
                      const resolved =
                        (row.rawMaterialId && rmById.get(row.rawMaterialId)) ||
                        (row.rawMaterialFpCode
                          ? rawMaterials.find(
                              (r) =>
                                (r.fpCode ?? "").toUpperCase() ===
                                (row.rawMaterialFpCode ?? "").toUpperCase(),
                            ) ?? null
                          : null);
                      // Claim-sourced row detection. When true, the
                      // picker locks to a read-only pill, delete is
                      // hidden, and (in the Secondary Blend, where the
                      // Overage column exists) the Overage input drives
                      // grams. v83: also applies in the Pre-cook blend —
                      // actives placed there via the claim's Blend
                      // selector lock the same way, with overage dialed
                      // from the Label Claims section.
                      const claimForRow = row.sourceLabelClaimId
                        ? (labelClaims ?? []).find(
                            (c) => c.id === row.sourceLabelClaimId,
                          ) ?? null
                        : null;
                      const isClaimSourced = claimForRow != null;
                      // Display name for a claim-sourced row's read-only
                      // picker cell. Prefer the resolved raw-material
                      // record (fp_code + name) so the styling matches
                      // the picker's picked-pill; fall back to the
                      // claim's customName if the raw material isn't
                      // resolved (custom claim ingredient).
                      const claimDisplayName = isClaimSourced
                        ? resolved
                          ? resolved.name
                          : (claimForRow?.customName ?? "").trim() ||
                            (claimForRow?.rawMaterialFpCode ?? "")
                        : "";
                      return (
                        <BlendIngredientRow
                          key={row.id}
                          onRemove={() => onRemoveRow(row.id)}
                          dnd={rowDnd}
                          hideDelete={isClaimSourced}
                        >
                          <BTd>
                            {isClaimSourced ? (
                              // Read-only picker cell — same visual
                              // language as the IngredientPicker's
                              // picked-pill state (pricing__input frame,
                              // fp_code · name) minus the Change/Clear
                              // affordances. Ingredient identity is
                              // dictated by the label claim; edits
                              // happen in the Product Details card.
                              <div
                                className="pricing__input"
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  gap: 6,
                                }}
                                title={claimDisplayName}
                              >
                                <span
                                  style={{
                                    flex: 1,
                                    minWidth: 0,
                                    whiteSpace: "nowrap",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                  }}
                                >
                                  {resolved && resolved.fpCode ? (
                                    <>
                                      <code
                                        style={{
                                          fontWeight: 700,
                                          color: "var(--teal-900, #0f4a56)",
                                        }}
                                      >
                                        {resolved.fpCode}
                                      </code>{" "}
                                      <span style={{ color: "var(--ink-2, #415056)" }}>
                                        · {resolved.name}
                                      </span>
                                    </>
                                  ) : (
                                    <span style={{ color: "var(--ink-2, #415056)" }}>
                                      {claimDisplayName}
                                    </span>
                                  )}
                                </span>
                              </div>
                            ) : (
                              <IngredientPicker
                                row={row}
                                resolved={resolved ?? null}
                                rawMaterials={rawMaterials}
                                onPick={(opt) => {
                                  // Curated pick: store rawMaterialId. Fishbowl
                                  // pick: store rawMaterialFpCode. Either way we
                                  // reset the override fields so defaults apply.
                                  if (opt.source === "fishbowl") {
                                    onUpdate(row.id, {
                                      rawMaterialId: null,
                                      rawMaterialFpCode: opt.fpCode,
                                      customName: null,
                                      costPerKgOverride: null,
                                      solidsOverride: null,
                                    });
                                  } else {
                                    onUpdate(row.id, {
                                      rawMaterialId: opt.id,
                                      rawMaterialFpCode: opt.fpCode,
                                      customName: null,
                                      costPerKgOverride: null,
                                      solidsOverride: null,
                                    });
                                  }
                                }}
                                onPickCustom={(name) =>
                                  onUpdate(row.id, {
                                    rawMaterialId: null,
                                    rawMaterialFpCode: null,
                                    customName: name,
                                    costPerKgOverride: null,
                                    solidsOverride: null,
                                  })
                                }
                                onRenameCustom={(name) =>
                                  // Pure rename: same identity fields as
                                  // onPickCustom, but the cost/solids
                                  // overrides survive — fixing a typo is
                                  // not choosing a new substance.
                                  onUpdate(row.id, {
                                    rawMaterialId: null,
                                    rawMaterialFpCode: null,
                                    customName: name,
                                  })
                                }
                                onClear={() =>
                                  onUpdate(row.id, {
                                    rawMaterialId: null,
                                    rawMaterialFpCode: null,
                                    customName: null,
                                  })
                                }
                              />
                            )}
                            {isClaimSourced ? (
                              // Tiny caption below the read-only pill so
                              // it's obvious this row is claim-driven.
                              // Mirrors the "primary blend material"
                              // subtitle styling used elsewhere.
                              <div
                                style={{
                                  fontSize: 12,
                                  color: "var(--ink-3, #8a9498)",
                                  marginTop: 2,
                                }}
                              >
                                {tr("from label claim")}
                              </div>
                            ) : resolved?.category ? (
                              <div
                                style={{
                                  fontSize: 12,
                                  color: "var(--ink-3, #8a9498)",
                                  marginTop: 2,
                                  textTransform: "capitalize",
                                }}
                              >
                                {lang === "es" ? `material de mezcla ${tr(resolved.category)}` : `${resolved.category} blend material`}
                              </div>
                            ) : null}
                          </BTd>
                          {/* Overage % — Secondary Blend only. Now an
                              editable input that BACK-SOLVES the row's
                              grams from the claim baseline:
                                overage%  →  grams = baseG × (1 + overage/100)
                              Symmetric with the Grams input (next cell)
                              which forward-solves the overage display
                              from grams:
                                grams     →  overage% = (grams/baseG - 1) × 100
                              Whichever cell the operator touches, the
                              other tracks the same underlying baseG so
                              the two views stay coherent without any
                              extra stored state (grams remains the sole
                              source of truth). Non-claim rows show a
                              grey em-dash so the column width still
                              holds. */}
                          {showOverageColumn ? (
                            <BTd
                              style={{
                                textAlign: "right",
                                fontVariantNumeric: "tabular-nums",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {isClaimSourced ? (
                                <OverageInput
                                  baseG={claimBaseGramsForBench(
                                    claimForRow!,
                                    benchBatchG ?? 0,
                                    wetCastPieceWeightG ?? 0,
                                    gummyPieceWeightG ?? 0,
                                  )}
                                  actualG={Number(row.grams) || 0}
                                  onCommit={(nextGrams) =>
                                    onUpdate(row.id, { grams: nextGrams })
                                  }
                                />
                              ) : (
                                <span
                                  style={{
                                    color: "var(--ink-3, #8a9498)",
                                  }}
                                >
                                  —
                                </span>
                              )}
                            </BTd>
                          ) : null}
                          <BTd style={{ textAlign: "right" }}>
                            <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                              {/* Grams input — the operator-facing precision
                                  is driven by the section's decimals
                                  chevron (bottom-of-section < >). Storage
                                  stays at full precision so the Overage %
                                  cell (above) round-trips cleanly, but
                                  the operator only ever sees clean 2- or
                                  3-decimal numbers on screen. */}
                              <GramsInput
                                grams={row.grams}
                                factor={factor}
                                decimals={totalDecimals}
                                onCommit={(nextGrams) =>
                                  onUpdate(row.id, { grams: nextGrams })
                                }
                              />
                              <span
                                style={{
                                  fontSize: 12,
                                  color: "var(--ink-3, #8a9498)",
                                }}
                              >
                                {effectiveSectionUnit}
                              </span>
                            </div>
                          </BTd>
                          {/* % of finished product — this row's grams
                              as a share of the Grand Total Cooked Blend.
                              Only renders on the cooked card (pctBaseG > 0). */}
                          {showPctColumn ? (
                            <BTd
                              style={{
                                textAlign: "right",
                                fontVariantNumeric: "tabular-nums",
                                whiteSpace: "nowrap",
                              }}
                            >
                              <span>
                                {formatBlockPct(Number(row.grams) || 0)}
                              </span>
                              <span
                                style={{
                                  fontSize: 12,
                                  color: "var(--ink-3, #8a9498)",
                                }}
                              >
                                %
                              </span>
                            </BTd>
                          ) : null}
                          {/* Residual Moisture % — effectiveWaterFrac × the
                              row's % of finished. Blank for non-water
                              ingredients so only water contributions
                              show up in the column. (Ingredient rows are
                              non-solution rows, so effectiveWaterFracFor
                              matches waterFractionFor here — this branch is
                              untouched by includeSolutionsInResidual.) */}
                          {showPctColumn ? (
                            effectiveWaterFracFor(row) === 0 ? (
                              <BTd
                                style={{
                                  textAlign: "right",
                                  fontVariantNumeric: "tabular-nums",
                                  whiteSpace: "nowrap",
                                }}
                              />
                            ) : (
                              <BTd
                                style={{
                                  textAlign: "right",
                                  fontVariantNumeric: "tabular-nums",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                <span>
                                  {formatBlockResidualPct(residualPctFor(row))}
                                </span>
                                <span
                                  style={{
                                    fontSize: 12,
                                    color: "var(--ink-3, #8a9498)",
                                  }}
                                >
                                  %
                                </span>
                              </BTd>
                            )
                          ) : null}
                        </BlendIngredientRow>
                      );
                    })}
                    <tr
                      style={{
                        borderTop: "1.5px solid var(--teal-700, #1d6c7b)",
                        background: "var(--cream-soft, #fbf6ec)",
                      }}
                    >
                      <BTd>
                        <strong
                          style={{
                            fontSize: 11.5,
                            fontWeight: 700,
                            letterSpacing: "0.09em",
                            textTransform: "uppercase",
                            color: "var(--teal-900, #0f4a56)",
                          }}
                        >
                          {/* When a subsection heading is provided, the
                              Total row labels this specific subsection
                              (e.g. "Tot secondary blend" / "Tot final
                              blend"). Otherwise fall back to the outer
                              phase label (pre-cook card). */}
                          {tr(`Total ${subHeading?.toLowerCase() ?? label.toLowerCase()}`)}
                        </strong>
                      </BTd>
                      {/* Empty Overage cell in the Total row so column
                          widths line up with the Overage % header in
                          Secondary Blend. No overall subtotal makes
                          sense for a "per-row scaler" so we deliberately
                          leave the cell blank. */}
                      {showOverageColumn ? (
                        <BTd style={{ textAlign: "right" }} />
                      ) : null}
                      <BTd
                        style={{
                          textAlign: "right",
                          fontVariantNumeric: "tabular-nums",
                          fontWeight: 700,
                          color: "var(--teal-900, #0f4a56)",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {/* Mirror the ingredient rows' inline-flex layout so the
                            unit glyph sits at the exact same X-position as the
                            unit spans above. Total is scaled to the section unit
                            (grams × factor) so switching mid-authoring feels
                            consistent between rows and totals. */}
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                          }}
                        >
                          <span>{(totalG * factor).toFixed(totalDecimals)}</span>
                          <span
                            style={{
                              color: "var(--ink-3, #8a9498)",
                              fontWeight: 400,
                            }}
                          >
                            {effectiveSectionUnit}
                          </span>
                        </span>
                      </BTd>
                      {/* % of finished product — this subsection's total
                          grams as a share of the Grand Total Cooked Blend.
                          Only renders on the cooked card (pctBaseG > 0). */}
                      {showPctColumn ? (
                        <BTd
                          style={{
                            textAlign: "right",
                            fontVariantNumeric: "tabular-nums",
                            fontWeight: 700,
                            color: "var(--teal-900, #0f4a56)",
                            whiteSpace: "nowrap",
                          }}
                        >
                          <span>{formatBlockPct(totalG)}</span>
                          <span
                            style={{
                              color: "var(--ink-3, #8a9498)",
                              fontWeight: 400,
                            }}
                          >
                            %
                          </span>
                        </BTd>
                      ) : null}
                      {/* Residual Moisture % — this subsection's total
                          water contribution as a share of the Grand
                          Total Cooked Blend. */}
                      {showPctColumn ? (
                        <BTd
                          style={{
                            textAlign: "right",
                            fontVariantNumeric: "tabular-nums",
                            fontWeight: 700,
                            color: "var(--teal-900, #0f4a56)",
                            whiteSpace: "nowrap",
                          }}
                        >
                          <span>{formatBlockResidualPct(totalResidualPct)}</span>
                          <span
                            style={{
                              color: "var(--ink-3, #8a9498)",
                              fontWeight: 400,
                            }}
                          >
                            %
                          </span>
                        </BTd>
                      ) : null}
                      <BTd style={{ padding: "8px 6px" }}>
                        {/* Two chevron buttons — tighter than a dropdown pill.
                            < decreases decimal places (min 0), > increases (max 4).
                            Kept small so the delete-x column stays narrow. */}
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 2,
                          }}
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setTotalDecimals((d) => Math.max(0, d - 1))
                            }
                            disabled={totalDecimals <= 0}
                            title="Fewer decimal places"
                            aria-label="Fewer decimal places"
                            style={{
                              width: 16,
                              height: 18,
                              display: "inline-flex",
                              alignItems: "center",
                              justifyContent: "center",
                              fontSize: 11,
                              fontWeight: 700,
                              color:
                                totalDecimals <= 0
                                  ? "var(--ink-4, #c7cccf)"
                                  : "var(--ink-3, #8a9498)",
                              background: "transparent",
                              border: "1px solid var(--line, #e3dcc9)",
                              borderRadius: 3,
                              padding: 0,
                              cursor: totalDecimals <= 0 ? "default" : "pointer",
                            }}
                          >
                            &lt;
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setTotalDecimals((d) => Math.min(4, d + 1))
                            }
                            disabled={totalDecimals >= 4}
                            title="More decimal places"
                            aria-label="More decimal places"
                            style={{
                              width: 16,
                              height: 18,
                              display: "inline-flex",
                              alignItems: "center",
                              justifyContent: "center",
                              fontSize: 11,
                              fontWeight: 700,
                              color:
                                totalDecimals >= 4
                                  ? "var(--ink-4, #c7cccf)"
                                  : "var(--ink-3, #8a9498)",
                              background: "transparent",
                              border: "1px solid var(--line, #e3dcc9)",
                              borderRadius: 3,
                              padding: 0,
                              cursor: totalDecimals >= 4 ? "default" : "pointer",
                            }}
                          >
                            &gt;
                          </button>
                        </span>
                      </BTd>
                    </tr>
                  </tbody>
                </table>
              )}
              <div
                style={{
                  padding: "10px 14px",
                  borderTop: "1px solid var(--line-2, #efe9da)",
                }}
              >
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    onClick={blockOnAddRow}
                    style={{
                      padding: "6px 12px",
                      background: "transparent",
                      color: "var(--teal-900, #0f4a56)",
                      border: "1px dashed var(--line, #e3dcc9)",
                      borderRadius: 6,
                      fontSize: 12.5,
                      fontWeight: 700,
                      cursor: "pointer",
                    }}
                  >
                    {tr("+ Add ingredient")}
                  </button>
                  <div style={{ position: "relative" }}>
                    <button
                      type="button"
                      onClick={() => setBlockSolutionMenuOpen((s) => !s)}
                      title="Add a pre-mixed solution (multiple ingredients at fixed percentages)"
                      aria-haspopup="menu"
                      aria-expanded={blockSolutionMenuOpen}
                      style={{
                        padding: "6px 12px",
                        background: "transparent",
                        color: "var(--teal-900, #0f4a56)",
                        border: "1px dashed var(--line, #e3dcc9)",
                        borderRadius: 6,
                        fontSize: 12.5,
                        fontWeight: 700,
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                      }}
                    >
                      {tr("+ Add solution")}
                      <span
                        aria-hidden="true"
                        style={{ fontSize: 9, color: "var(--ink-3, #8a9498)" }}
                      >
                        ▼
                      </span>
                    </button>
                    {blockSolutionMenuOpen ? (
                      <>
                        {/* Backdrop that closes the menu on any outside click. */}
                        <div
                          onClick={() => setBlockSolutionMenuOpen(false)}
                          style={{
                            position: "fixed",
                            inset: 0,
                            zIndex: 30,
                            background: "transparent",
                          }}
                        />
                        <ul
                          role="menu"
                          style={{
                            position: "absolute",
                            top: "calc(100% + 4px)",
                            left: 0,
                            zIndex: 40,
                            margin: 0,
                            padding: 4,
                            listStyle: "none",
                            background: "#fff",
                            border: "1px solid var(--line, #e3dcc9)",
                            borderRadius: 6,
                            boxShadow: "0 4px 12px rgba(15,74,86,0.12)",
                            minWidth: 240,
                            maxHeight: 320,
                            overflow: "auto",
                          }}
                        >
                          <li>
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                blockOnAddSolution();
                                setBlockSolutionMenuOpen(false);
                              }}
                              style={{
                                display: "block",
                                width: "100%",
                                textAlign: "left",
                                padding: "8px 10px",
                                background: "transparent",
                                border: "none",
                                cursor: "pointer",
                                fontSize: 12.5,
                                fontWeight: 700,
                                color: "var(--teal-900, #0f4a56)",
                              }}
                              onMouseEnter={(e) =>
                                (e.currentTarget.style.background = "var(--cream-soft, #fbf6ec)")
                              }
                              onMouseLeave={(e) =>
                                (e.currentTarget.style.background = "transparent")
                              }
                            >
                              New empty solution
                            </button>
                          </li>
                          {savedSolutions.length > 0 ? (
                            <li
                              style={{
                                borderTop: "1px solid var(--line-2, #efe9da)",
                                margin: "4px 0",
                                padding: "6px 10px 2px",
                                fontSize: 10,
                                fontWeight: 700,
                                letterSpacing: "0.1em",
                                textTransform: "uppercase",
                                color: "var(--ink-3, #8a9498)",
                              }}
                            >
                              From library
                            </li>
                          ) : (
                            <li
                              style={{
                                padding: "6px 10px",
                                borderTop: "1px solid var(--line-2, #efe9da)",
                                marginTop: 4,
                                fontSize: 11,
                                color: "var(--ink-3, #8a9498)",
                              }}
                            >
                              No saved solutions yet. Save one from a solution
                              row to make it show up here.
                            </li>
                          )}
                          {savedSolutions.map((s) => (
                            <li
                              key={s.id}
                              style={{ display: "flex", alignItems: "center" }}
                            >
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  blockOnAddSavedSolution(s);
                                  setBlockSolutionMenuOpen(false);
                                }}
                                style={{
                                  display: "block",
                                  flex: 1,
                                  minWidth: 0,
                                  textAlign: "left",
                                  padding: "6px 10px",
                                  background: "transparent",
                                  border: "none",
                                  cursor: "pointer",
                                  fontSize: 12,
                                  color: "var(--ink, #1f2a2d)",
                                }}
                                onMouseEnter={(e) =>
                                  (e.currentTarget.style.background = "var(--cream-soft, #fbf6ec)")
                                }
                                onMouseLeave={(e) =>
                                  (e.currentTarget.style.background = "transparent")
                                }
                              >
                                <div style={{ fontWeight: 700 }}>{s.name}</div>
                                <div
                                  style={{
                                    fontSize: 10.5,
                                    color: "var(--ink-3, #8a9498)",
                                    marginTop: 1,
                                  }}
                                >
                                  {s.components.length} component
                                  {s.components.length === 1 ? "" : "s"}
                                </div>
                              </button>
                              {/* v85.1: admin-only. × arms, "Remove?"
                                  commits — retiring an entry changes what
                                  every other formulator sees in this menu,
                                  so it earns a deliberate second click. */}
                              {canRemoveSolution ? (
                                armedSolutionRemovalId === s.id ? (
                                  <button
                                    type="button"
                                    title={`Retire "${s.name}" from the library for everyone`}
                                    onClick={async (e) => {
                                      e.stopPropagation();
                                      setSolutionRemoveError(null);
                                      const res = await onRemoveSavedSolution(s);
                                      setArmedSolutionRemovalId(null);
                                      if (!res.ok) {
                                        setSolutionRemoveError(
                                          res.error === "not_admin"
                                            ? "Admins only."
                                            : res.error,
                                        );
                                      }
                                    }}
                                    style={{
                                      flex: "0 0 auto",
                                      margin: "0 6px 0 2px",
                                      padding: "3px 8px",
                                      borderRadius: 999,
                                      border: "1px solid #b3261e",
                                      background: "transparent",
                                      color: "#b3261e",
                                      fontSize: 10.5,
                                      fontWeight: 700,
                                      cursor: "pointer",
                                    }}
                                  >
                                    {tr("Remove?")}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    aria-label={`Remove ${s.name} from the library`}
                                    title="Remove from library (admin)"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setSolutionRemoveError(null);
                                      setArmedSolutionRemovalId(s.id);
                                    }}
                                    style={{
                                      flex: "0 0 auto",
                                      margin: "0 8px 0 2px",
                                      padding: "0 4px",
                                      background: "transparent",
                                      border: "none",
                                      color: "var(--ink-3, #8a9498)",
                                      fontSize: 14,
                                      lineHeight: 1,
                                      fontWeight: 700,
                                      cursor: "pointer",
                                    }}
                                  >
                                    ×
                                  </button>
                                )
                              ) : null}
                            </li>
                          ))}
                          {solutionRemoveError ? (
                            <li
                              style={{
                                padding: "6px 10px",
                                fontSize: 10.5,
                                color: "#b3261e",
                              }}
                            >
                              {solutionRemoveError}
                            </li>
                          ) : null}
                        </ul>
                      </>
                    ) : null}
                  </div>
                </div>
              </div>
            </div>
          );
        };

        return (
          <>
            {/* Primary subsection — this is the ONLY block on pre-cook,
                and the "Secondary Blend" block on cooked. */}
            {renderIngredientsBlock({
              subHeading:
                phase === "cooked"
                  ? "Secondary Blend"
                  : phase === "pre-cook"
                    ? "Primary Blend"
                    : null,
              blockRows: rows,
              blockOnAddRow: onAddRow,
              blockOnAddSolution: onAddSolution,
              blockOnAddSavedSolution: onAddSavedSolution,
              blockSolutionMenuOpen: solutionMenuOpen,
              setBlockSolutionMenuOpen: setSolutionMenuOpen,
              blockProcessNote: processNote,
              blockDefaultProcessNote: defaultProcessNote,
              blockOnProcessNoteChange: onProcessNoteChange,
              blockProcessEditing: processEditing,
              setBlockProcessEditing: setProcessEditing,
              // Cooked-only: base for the "% of finished product"
              // column. Pre-cook passes undefined so the column is
              // skipped and pre-cook rendering stays unchanged.
              pctBaseG:
                phase === "cooked" ? grandTotalCookedBlendG : undefined,
              // Render the "Overage %" column (claim-sourced rows
              // only). Always on for the Secondary Blend; v83.1: also
              // on for the pre-cook Primary Blend WHEN it actually
              // holds an active placed there via the claim's Blend
              // selector — an actives-free Primary Blend keeps its
              // classic layout. Carry Over + Final Blend unchanged.
              showOverageColumn:
                phase === "cooked" ||
                (phase === "pre-cook" &&
                  rows.some((r) => r.sourceLabelClaimId)),
            })}
            {/* Cooked-only Final Blend subsection — same structure as
                Secondary but wired to phase="final" state on the parent.
                Only rendered when the parent passes all four final-*
                props (which FormulaEditor does for the cooked card). */}
            {phase === "cooked" &&
            finalRows &&
            onAddFinalRow &&
            onAddFinalSolution &&
            onAddSavedFinalSolution
              ? renderIngredientsBlock({
                  subHeading: "Final Blend",
                  blockRows: finalRows,
                  blockOnAddRow: onAddFinalRow,
                  blockOnAddSolution: onAddFinalSolution,
                  blockOnAddSavedSolution: onAddSavedFinalSolution,
                  blockSolutionMenuOpen: finalSolutionMenuOpen,
                  setBlockSolutionMenuOpen: setFinalSolutionMenuOpen,
                  blockProcessNote: finalProcessNote ?? "",
                  blockDefaultProcessNote: defaultFinalProcessNote ?? "",
                  blockOnProcessNoteChange: onFinalProcessNoteChange ?? (() => {}),
                  blockProcessEditing: finalProcessEditing,
                  setBlockProcessEditing: setFinalProcessEditing,
                  // Cooked-only: base for the "% of finished product"
                  // column. This branch only ever runs on the cooked
                  // card, so no phase guard is needed here.
                  pctBaseG: grandTotalCookedBlendG,
                  // Final Blend is the only subsection where SOLUTION rows
                  // contribute to Residual Moisture %. Secondary Blend and
                  // Primary Blend Carry Over exclude solutions (default).
                  includeSolutionsInResidual: true,
                })
              : null}
            {/* Grand Total Cooked Blend — full-width footer that sums the
                three cooked-card subsections (Primary Blend Carry Over net
                + Secondary Blend + Final Blend). Only rendered on the
                cooked card when a carry-over section is present, so the
                pre-cook card and cooked cards without a carry-over don't
                get a grand total row. */}
            {phase === "cooked" && carryOverRows && carryOverRows.length > 0
              ? (() => {
                  // Reuse the shared grandTotalCookedBlendG computed at the
                  // top of the render body so the footer and the new "% of
                  // finished product" column agree by construction.
                  // Grams display — driven by the grandTotalDecimals state
                  // so the operator can dial the precision via the < >
                  // chevron picker (same pattern as the subsection totals).
                  const gramsDisplay = (grandTotalCookedBlendG * factor).toFixed(
                    grandTotalDecimals,
                  );
                  // % of finished product — by construction the Grand Total
                  // is 100% of itself. Rendered at the same precision as the
                  // grams cell for consistency.
                  const pctDisplay =
                    grandTotalCookedBlendG > 0
                      ? (100).toFixed(grandTotalDecimals)
                      : "";
                  // Residual Moisture % — sum across all three subsections.
                  // Primary Blend Carry Over: only non-solution rows
                  //   contribute; uses each row's NET grams (post moisture
                  //   loss) so it matches the carry-over table's own total.
                  // Secondary Blend: only non-solution rows contribute; uses
                  //   raw row.grams.
                  // Final Blend: water rows AND solution rows contribute;
                  //   uses raw row.grams.
                  // Divide by grandTotalCookedBlendG (guarded) so each row's
                  // contribution is expressed as a share of the finished
                  // product, mirroring the per-row residual math in each
                  // subsection.
                  let grandResidualPct = 0;
                  if (grandTotalCookedBlendG > 0) {
                    // Primary Blend Carry Over — recompute the same
                    // per-row NET grams the carry-over table uses. This
                    // mirrors the water-auto-balance / per-row loss-fraction
                    // math from the carry-over IIFE above so the footer
                    // ties out with the subsection totals exactly.
                    const carryWaterPct = computeCarryOverWaterPct({
                      preCookRows: carryOverRows,
                      benchBatchG: benchBatchG ?? 0,
                      secondaryG: secondaryTotalG,
                      finalG: finalTotalG,
                    });
                    for (const r of carryOverRows) {
                      if (isSolutionRow(r)) continue;
                      const wf = waterFractionFor(r);
                      if (wf === 0) continue;
                      let lossFrac: number;
                      if (isWaterRow(r)) {
                        lossFrac = carryWaterPct / 100;
                      } else {
                        const raw = Number(r.moistureLossPct);
                        const pct = Number.isFinite(raw)
                          ? raw
                          : carryOverDefaultMoisturePct(r);
                        lossFrac = pct <= 0 ? 0 : pct >= 100 ? 1 : pct / 100;
                      }
                      const netG = (Number(r.grams) || 0) * (1 - lossFrac);
                      grandResidualPct +=
                        wf * ((netG / grandTotalCookedBlendG) * 100);
                    }
                    // Secondary Blend — skip solutions, use raw grams.
                    for (const r of rows) {
                      if (isSolutionRow(r)) continue;
                      const wf = waterFractionFor(r);
                      if (wf === 0) continue;
                      grandResidualPct +=
                        wf *
                        (((Number(r.grams) || 0) / grandTotalCookedBlendG) *
                          100);
                    }
                    // Final Blend — solutions AND water rows contribute.
                    for (const r of finalRows ?? []) {
                      const wf = waterFractionFor(r);
                      if (wf === 0) continue;
                      grandResidualPct +=
                        wf *
                        (((Number(r.grams) || 0) / grandTotalCookedBlendG) *
                          100);
                    }
                  }
                  const residualDisplay = grandResidualPct.toFixed(
                    grandTotalDecimals,
                  );
                  return (
                    <div
                      className="fe-grand-total-block"
                      style={{
                        borderTop: "2px solid var(--teal-700, #1d6c7b)",
                        background: "var(--cream-soft, #fbf6ec)",
                      }}
                    >
                      <table
                        style={{
                          width: "100%",
                          borderCollapse: "collapse",
                          fontSize: 12.5,
                          tableLayout: "fixed",
                        }}
                      >
                        <colgroup>
                          {/* Ingredient — auto width to match the
                              Secondary/Final tables above. */}
                          <col />
                          {/* Overage % — Secondary Blend introduced this
                              column, so the Grand Total footer needs to
                              hold the same slot for column alignment.
                              Always renders empty in the footer (there's
                              no meaningful grand-total overage %). */}
                          <col style={{ width: 90 }} />
                          {/* Grams */}
                          <col style={{ width: 120 }} />
                          {/* % of finished product */}
                          <col style={{ width: 120 }} />
                          {/* Residual Moisture % */}
                          <col style={{ width: 120 }} />
                          {/* Chevron / empty */}
                          <col style={{ width: 40 }} />
                        </colgroup>
                        <tbody>
                          <tr className="fe-grand-total-row">
                            <BTd style={{ padding: "10px 14px" }}>
                              <strong
                                style={{
                                  fontSize: 12,
                                  fontWeight: 700,
                                  letterSpacing: "0.09em",
                                  textTransform: "uppercase",
                                  color: "var(--teal-900, #0f4a56)",
                                }}
                              >
                                {tr("Grand Total Cooked Blend")}
                              </strong>
                            </BTd>
                            {/* Empty Overage % cell for column
                                alignment (see colgroup above). */}
                            <BTd style={{ padding: "10px 14px" }} />
                            <BTd
                              style={{
                                padding: "10px 14px",
                                textAlign: "right",
                                fontVariantNumeric: "tabular-nums",
                                fontWeight: 700,
                                color: "var(--teal-900, #0f4a56)",
                                whiteSpace: "nowrap",
                              }}
                            >
                              <span
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 4,
                                }}
                              >
                                <span>{gramsDisplay}</span>
                                <span
                                  style={{
                                    color: "var(--ink-3, #8a9498)",
                                    fontWeight: 400,
                                  }}
                                >
                                  {effectiveSectionUnit}
                                </span>
                              </span>
                            </BTd>
                            <BTd
                              style={{
                                padding: "10px 14px",
                                textAlign: "right",
                                fontVariantNumeric: "tabular-nums",
                                fontWeight: 700,
                                color: "var(--teal-900, #0f4a56)",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {pctDisplay ? (
                                <>
                                  <span>{pctDisplay}</span>
                                  <span
                                    style={{
                                      color: "var(--ink-3, #8a9498)",
                                      fontWeight: 400,
                                    }}
                                  >
                                    %
                                  </span>
                                </>
                              ) : null}
                            </BTd>
                            <BTd
                              style={{
                                padding: "10px 14px",
                                textAlign: "right",
                                fontVariantNumeric: "tabular-nums",
                                fontWeight: 700,
                                color: "var(--teal-900, #0f4a56)",
                                whiteSpace: "nowrap",
                              }}
                            >
                              <span>{residualDisplay}</span>
                              <span
                                style={{
                                  color: "var(--ink-3, #8a9498)",
                                  fontWeight: 400,
                                }}
                              >
                                %
                              </span>
                            </BTd>
                            {/* Grand Total decimal-places chevrons —
                                same pattern as the subsection totals
                                (< decreases, > increases, 0..4 range).
                                Controls the precision of the grams,
                                % of finished, and residual columns above
                                via the grandTotalDecimals state. */}
                            <BTd style={{ padding: "10px 6px" }}>
                              <span
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 2,
                                }}
                              >
                                <button
                                  type="button"
                                  onClick={() =>
                                    setGrandTotalDecimals((d) => Math.max(0, d - 1))
                                  }
                                  disabled={grandTotalDecimals <= 0}
                                  title="Fewer decimal places"
                                  aria-label="Fewer decimal places"
                                  style={{
                                    width: 16,
                                    height: 18,
                                    display: "inline-flex",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    fontSize: 11,
                                    fontWeight: 700,
                                    color:
                                      grandTotalDecimals <= 0
                                        ? "var(--ink-4, #c7cccf)"
                                        : "var(--ink-3, #8a9498)",
                                    background: "transparent",
                                    border: "1px solid var(--line, #e3dcc9)",
                                    borderRadius: 3,
                                    padding: 0,
                                    cursor:
                                      grandTotalDecimals <= 0
                                        ? "default"
                                        : "pointer",
                                  }}
                                >
                                  &lt;
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setGrandTotalDecimals((d) => Math.min(4, d + 1))
                                  }
                                  disabled={grandTotalDecimals >= 4}
                                  title="More decimal places"
                                  aria-label="More decimal places"
                                  style={{
                                    width: 16,
                                    height: 18,
                                    display: "inline-flex",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    fontSize: 11,
                                    fontWeight: 700,
                                    color:
                                      grandTotalDecimals >= 4
                                        ? "var(--ink-4, #c7cccf)"
                                        : "var(--ink-3, #8a9498)",
                                    background: "transparent",
                                    border: "1px solid var(--line, #e3dcc9)",
                                    borderRadius: 3,
                                    padding: 0,
                                    cursor:
                                      grandTotalDecimals >= 4
                                        ? "default"
                                        : "pointer",
                                  }}
                                >
                                  &gt;
                                </button>
                              </span>
                            </BTd>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  );
                })()
              : null}
          </>
        );
      })()}

    </section>
  );
}

function BTh({ children, style }: { children?: React.ReactNode; style?: React.CSSProperties }) {
  const tr = makeTr(useLang());
  return (
    <th
      style={{
        textAlign: "left",
        padding: "8px 12px",
        fontSize: 11.5,
        fontWeight: 700,
        letterSpacing: "0.09em",
        textTransform: "uppercase",
        color: "var(--ink-3, #8a9498)",
        borderBottom: "1.5px solid var(--teal-700, #1d6c7b)",
        ...style,
      }}
    >
      {typeof children === "string" ? tr(children) : children}
    </th>
  );
}
function BTd({ children, style }: { children?: React.ReactNode; style?: React.CSSProperties }) {
  return (
    <td style={{ padding: "8px 12px", verticalAlign: "middle", ...style }}>
      {children}
    </td>
  );
}

// -----------------------------------------------------------------------------
// CustomerSection — customer picker for the Product Details card.
// Ports the visual pattern from /start's Customer section: Existing / New
// customer tabs, search input with debounced typeahead, a picked pill
// with a Change affordance, and a New-customer form. Reuses the same
// tab / pill / input styles /start already established (redefined here
// as local CSSProperties objects because /start's styles module isn't
// exported).
//
// TODO: the New-customer form currently only captures the fields — it
// does NOT write a new customers row. The plan is to wire it through a
// dedicated POST /api/customers endpoint (or reuse the /start flow's
// insert path) so the operator can create + immediately pin a customer
// from the formula editor. Until then, the form only serves as a
// placeholder for the eventual UX.
// -----------------------------------------------------------------------------
function CustomerSection(props: {
  customerId: string | null;
  customerName: string | null;
  customerShipTo: string | null;
  customerMode: "existing" | "new";
  editing: boolean;
  search: string;
  results: CustomerRow[];
  /** v85.9: free-text customer name held on the formula. */
  customerNameManual: string;
  onSetMode: (m: "existing" | "new") => void;
  onSearchChange: (v: string) => void;
  onPick: (c: CustomerRow) => void;
  onClear: () => void;
  onStartEdit: () => void;
  onCustomerNameManualChange: (v: string) => void;
}) {
  const tr = makeTr(useLang());
  const {
    customerId,
    customerName,
    customerShipTo,
    customerMode,
    editing,
    search,
    results,
    customerNameManual,
    onSetMode,
    onSearchChange,
    onPick,
    onClear,
    onStartEdit,
    onCustomerNameManualChange,
  } = props;

  // Section styles — mirror /start's approach so the picker reads as an
  // obvious sibling of the identity row. Small uppercase label, tab
  // pills, teal-on-cream inputs. Tab buttons + Change link bumped a
  // point for the primary user's readability.
  const sectionLabel: React.CSSProperties = {
    fontSize: 11.5,
    fontWeight: 700,
    letterSpacing: "0.09em",
    textTransform: "uppercase",
    color: "var(--ink-3, #8a9498)",
    marginBottom: 10,
  };
  const inputStyle: React.CSSProperties = {
    width: "100%",
    padding: "10px 14px",
    border: "1.5px solid #e3dcc9",
    borderRadius: 8,
    fontSize: 15,
    background: "#fff",
    color: "var(--ink-1)",
    boxSizing: "border-box",
    fontFamily: "inherit",
  };
  const tabsStyle: React.CSSProperties = {
    display: "inline-flex",
    gap: 0,
    marginBottom: 12,
    border: "1.5px solid #e3dcc9",
    borderRadius: 10,
    padding: 4,
    background: "#fffdf8",
  };
  const tabBtn = (active: boolean): React.CSSProperties => ({
    padding: "7px 18px",
    border: "none",
    borderRadius: 6,
    background: active ? "var(--teal-900, #0f4a56)" : "transparent",
    color: active ? "#fff" : "var(--teal-700, #1d6c7b)",
    fontWeight: 700,
    fontSize: 13,
    cursor: "pointer",
    fontFamily: "inherit",
    transition: "background 0.12s ease, color 0.12s ease",
  });
  const selectedRow: React.CSSProperties = {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "flex-start",
    padding: "12px 14px",
    background: "#fff",
    border: "1.5px solid #e3dcc9",
    borderRadius: 8,
    gap: 12,
  };
  const changeBtn: React.CSSProperties = {
    background: "transparent",
    border: "none",
    color: "var(--teal-700, #1d6c7b)",
    fontWeight: 700,
    fontSize: 13,
    cursor: "pointer",
    padding: "4px 8px",
    borderRadius: 6,
    fontFamily: "inherit",
    transition: "background 0.12s ease, color 0.12s ease",
  };
  const labelText: React.CSSProperties = {
    fontSize: 11.5,
    fontWeight: 700,
    letterSpacing: "0.09em",
    textTransform: "uppercase",
    color: "var(--ink-3, #8a9498)",
  };

  const showPicked =
    customerMode === "existing" && !!customerId && !!customerName && !editing;

  return (
    <div
      style={{
        marginTop: 14,
        paddingTop: 12,
        borderTop: "1px dashed var(--line, #e3dcc9)",
      }}
    >
      <p style={sectionLabel}>{tr("Customer")}</p>
      {showPicked ? (
        <div style={selectedRow}>
          <div>
            <div
              style={{
                fontSize: 15,
                fontWeight: 700,
                color: "var(--ink-1)",
              }}
            >
              {customerName}
            </div>
            {customerShipTo ? (
              <div
                style={{
                  fontSize: 13,
                  color: "var(--ink-3, #8a9498)",
                  marginTop: 2,
                }}
              >
                {customerShipTo}
              </div>
            ) : null}
          </div>
          <button type="button" style={changeBtn} onClick={onStartEdit}>
            {tr("Change")}
          </button>
        </div>
      ) : (
        <>
          <div style={tabsStyle}>
            <button
              type="button"
              style={tabBtn(customerMode === "existing")}
              onClick={() => onSetMode("existing")}
            >
              Existing
            </button>
            <button
              type="button"
              style={tabBtn(customerMode === "new")}
              onClick={() => onSetMode("new")}
            >
              New customer
            </button>
          </div>
          {customerMode === "existing" ? (
            <>
              <input
                type="text"
                placeholder="Search customers…"
                value={search}
                onChange={(e) => onSearchChange(e.target.value)}
                style={inputStyle}
              />
              <div
                style={{
                  marginTop: 10,
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                {results.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => onPick(c)}
                    style={{
                      textAlign: "left",
                      padding: "10px 12px",
                      background: "#fff",
                      border: "1px solid #e3dcc9",
                      borderRadius: 8,
                      cursor: "pointer",
                      fontFamily: "inherit",
                    }}
                  >
                    <div
                      style={{
                        fontSize: 14,
                        fontWeight: 700,
                        color: "var(--ink-1)",
                      }}
                    >
                      {c.name}
                    </div>
                    {c.default_ship_to ? (
                      <div
                        style={{
                          fontSize: 12,
                          color: "var(--ink-3, #8a9498)",
                          marginTop: 2,
                        }}
                      >
                        {c.default_ship_to}
                      </div>
                    ) : null}
                  </button>
                ))}
              </div>
              {/* Give the operator an explicit "unassign" affordance when
                  they're re-editing but still hold a saved customerId.
                  Fires the identity PUT with customerId: null. */}
              {customerId ? (
                <button
                  type="button"
                  onClick={onClear}
                  style={{
                    marginTop: 10,
                    background: "transparent",
                    border: "none",
                    color: "var(--ink-3, #8a9498)",
                    fontSize: 11,
                    fontWeight: 700,
                    letterSpacing: "0.06em",
                    textTransform: "uppercase",
                    cursor: "pointer",
                    padding: 0,
                  }}
                >
                  Clear customer
                </button>
              ) : null}
            </>
          ) : (
            // v85.9: Company name now persists on the formula itself.
            // Contact and email were removed rather than left collecting
            // text nothing reads — they belong on a customer record, and
            // there is no customer record to put them on until Fishbowl
            // has the company.
            <div
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <label
                style={{ display: "flex", flexDirection: "column", gap: 4 }}
              >
                <span style={labelText}>{tr("Company name")}</span>
                <input
                  type="text"
                  value={customerNameManual}
                  onChange={(e) => onCustomerNameManualChange(e.target.value)}
                  placeholder="e.g. Elevate Organic"
                  style={inputStyle}
                />
              </label>
              <p
                style={{
                  fontSize: 11,
                  color: "var(--ink-3, #8a9498)",
                  margin: "2px 0 0",
                  fontStyle: "italic",
                }}
              >
                {/* v85.9: this text has to track what the form actually
                    does. It said "not saved yet" through v85.8, which was
                    true then and became a lie the moment the field started
                    persisting — a stale reassurance is worse than none. */}
                Saved on this formula only — it does not create a Fishbowl
                customer. When the company reaches Fishbowl, switch to
                Existing and pick it; the typed name clears itself.
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// -----------------------------------------------------------------------------
// LabelClaimsSection — active-ingredient label claims for the Product
// Details card. Each row is: [ingredient picker] · [amount] · [unit] · [x].
// Ingredient picker reuses IngredientPicker so it behaves the same as the
// per-blend picker (type-to-search, PC-RW + curated raw_materials, picked
// state collapses to a pill).
// -----------------------------------------------------------------------------
function LabelClaimsSection({
  claims,
  rawMaterials,
  onAdd,
  onUpdate,
  onRemove,
  onReorder,
  ingredients,
  benchBatchG,
  wetCastPieceWeightG,
  gummyPieceWeightG,
}: {
  claims: LabelClaim[];
  rawMaterials: RawMaterialOption[];
  onAdd: () => void;
  onUpdate: (id: string, patch: Partial<LabelClaim>) => void;
  onRemove: (id: string) => void;
  /** v71: drop `fromId` onto `toId` — reorders the actives; the parent
   *  sync mirrors the new order onto the Secondary Blend rows. */
  onReorder: (fromId: string, toId: string) => void;
  /** v83.3: the ingredient list + batch geometry, so Overage % and
   *  Input derive from the linked row's GRAMS — the same single source
   *  of truth the blend cards use. The stored overagePct went stale
   *  whenever the claim amount/unit or batch setup changed after grams
   *  were set, leaving this section contradicting the blend card. */
  ingredients: GummyFormulaIngredient[];
  benchBatchG: number;
  wetCastPieceWeightG: number;
  gummyPieceWeightG: number;
}) {
  const tr = makeTr(useLang());
  // Grams-derived overage: identical math to the blend cards'
  // OverageInput. Falls back to the stored overagePct only while no
  // linked row exists yet (freshly typed claim, sync not landed).
  const derivedOverage = (c: LabelClaim): number => {
    const row = ingredients.find((r) => r.sourceLabelClaimId === c.id);
    const baseG = claimBaseGramsForBench(
      c,
      benchBatchG ?? 0,
      wetCastPieceWeightG ?? 0,
      gummyPieceWeightG ?? 0,
    );
    if (row && baseG > 0) {
      const g = Number(row.grams) || 0;
      const effectiveG = g > 0 ? g : baseG;
      return Math.round((effectiveG / baseG - 1) * 100 * 1000) / 1000;
    }
    return Number.isFinite(c.overagePct) ? (c.overagePct as number) : 0;
  };
  const derivedInput = (c: LabelClaim): number =>
    (Number.isFinite(c.amount) ? c.amount : 0) *
    (1 + derivedOverage(c) / 100);
  // v71: drag-to-reorder state for the claim rows.
  const [dragClaimId, setDragClaimId] = useState<string | null>(null);
  const [dropClaimId, setDropClaimId] = useState<string | null>(null);
  // Build the same lookup the parent uses so we can resolve a claim's
  // rawMaterialId or rawMaterialFpCode back to a RawMaterialOption without
  // threading another prop.
  const rmById = useMemo(() => {
    const m = new Map<string, RawMaterialOption>();
    for (const r of rawMaterials) m.set(r.id, r);
    return m;
  }, [rawMaterials]);
  const rmByFpCode = useMemo(() => {
    const m = new Map<string, RawMaterialOption>();
    for (const r of rawMaterials) {
      if (r.fpCode) m.set(r.fpCode.toUpperCase(), r);
    }
    return m;
  }, [rawMaterials]);

  function resolveClaim(c: LabelClaim): RawMaterialOption | null {
    if (c.rawMaterialId) {
      const hit = rmById.get(c.rawMaterialId);
      if (hit) return hit;
    }
    if (c.rawMaterialFpCode) {
      const hit = rmByFpCode.get(c.rawMaterialFpCode.toUpperCase());
      if (hit) return hit;
    }
    return null;
  }

  return (
    <div
      style={{
        marginTop: 14,
        paddingTop: 12,
        borderTop: "1px dashed var(--line, #e3dcc9)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          marginBottom: 8,
        }}
      >
        <div>
          <div
            style={{
              fontSize: 18,
              fontWeight: 800,
              color: "var(--teal-900, #0f4a56)",
              letterSpacing: "-0.005em",
              lineHeight: 1.15,
            }}
          >
            {tr("Label claims")}{" "}
            <span
              style={{
                fontSize: 13,
                fontWeight: 500,
                color: "var(--ink-3, #8a9498)",
              }}
            >
              {tr("(active ingredients only)")}
            </span>
          </div>
          <div
            style={{
              fontSize: 12,
              color: "var(--ink-3, #8a9498)",
              marginTop: 2,
            }}
          >
            {tr("Per-gummy amount as printed on the finished label.")}{" "}
            <strong style={{ color: "var(--ink-2, #415056)" }}>
              {tr("Values are for one (1) gummy.")}
            </strong>
          </div>
        </div>
        <button
          type="button"
          onClick={onAdd}
          style={{
            padding: "7px 14px",
            background: "var(--paper, #fffdf8)",
            border: "1px solid var(--teal-700, #1d6c7b)",
            borderRadius: 6,
            fontSize: 11.5,
            fontWeight: 700,
            letterSpacing: "0.06em",
            textTransform: "uppercase",
            color: "var(--teal-900, #0f4a56)",
            cursor: "pointer",
            whiteSpace: "nowrap",
            transition: "background 0.12s ease",
          }}
        >
          {tr("+ Add ingredient")}
        </button>
      </div>

      {claims.length === 0 ? (
        <div
          style={{
            padding: "10px 12px",
            fontSize: 12,
            color: "var(--ink-3, #8a9498)",
            background: "var(--paper, #fffdf8)",
            border: "1px dashed var(--line, #e3dcc9)",
            borderRadius: 6,
          }}
        >
          No label claims yet. Click <strong>Add ingredient</strong> to
          declare an active.
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {/* Column headers — align to the same grid template as each
              claim row so labels sit directly above their columns. */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: LABEL_CLAIM_GRID_TEMPLATE,
              gap: 8,
              alignItems: "end",
              padding: "0 2px 2px",
              fontSize: 10.5,
              fontWeight: 700,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              color: "var(--ink-3, #8a9498)",
            }}
          >
            <div>{tr("Ingredient")}</div>
            <div style={{ textAlign: "right" }}>{tr("Claim")}</div>
            <div style={{ textAlign: "left" }}>{tr("Unit")}</div>
            <div style={{ textAlign: "left" }}>{tr("Blend")}</div>
            <div style={{ textAlign: "right", whiteSpace: "nowrap" }}>
              {tr("Overage %")}
            </div>
            <div style={{ textAlign: "right" }}>{tr("Input")}</div>
            {/* Empty header slot for the row delete column so widths
                stay perfectly aligned. */}
            <div aria-hidden="true" />
          </div>
          {claims.map((c) => {
            const resolved = resolveClaim(c);
            // v83.3: both figures derive from the linked row's grams so
            // this section can never disagree with the blend card.
            const overage = derivedOverage(c);
            const inputAmt = derivedInput(c);
            return (
              <LabelClaimRow
                key={c.id}
                onRemove={() => onRemove(c.id)}
                dnd={{
                  dragging: dragClaimId === c.id,
                  dropTarget: dropClaimId === c.id && dragClaimId !== c.id,
                  onDragStart: (e) => {
                    e.dataTransfer.setData("text/plain", c.id);
                    e.dataTransfer.effectAllowed = "move";
                    setDragClaimId(c.id);
                  },
                  onDragEnd: () => {
                    setDragClaimId(null);
                    setDropClaimId(null);
                  },
                  onDragOver: (e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (dropClaimId !== c.id) setDropClaimId(c.id);
                  },
                  onDragLeave: (e) => {
                    const nxt = e.relatedTarget as Node | null;
                    if (nxt && e.currentTarget.contains(nxt)) return;
                    if (dropClaimId === c.id) setDropClaimId(null);
                  },
                  onDrop: (e) => {
                    e.preventDefault();
                    const fromId = e.dataTransfer.getData("text/plain");
                    setDragClaimId(null);
                    setDropClaimId(null);
                    if (fromId && fromId !== c.id) onReorder(fromId, c.id);
                  },
                }}
              >
                <IngredientPicker
                  row={{
                    rawMaterialId: c.rawMaterialId,
                    rawMaterialFpCode: c.rawMaterialFpCode ?? null,
                    customName: c.customName ?? null,
                  }}
                  resolved={resolved}
                  rawMaterials={rawMaterials}
                  onPick={(opt) =>
                    onUpdate(c.id, {
                      rawMaterialId:
                        opt.source === "fishbowl" ? null : opt.id,
                      rawMaterialFpCode:
                        opt.source === "fishbowl" ? opt.fpCode : null,
                      customName: null,
                    })
                  }
                  onPickCustom={(name) =>
                    onUpdate(c.id, {
                      rawMaterialId: null,
                      rawMaterialFpCode: null,
                      customName: name,
                    })
                  }
                  onClear={() =>
                    onUpdate(c.id, {
                      rawMaterialId: null,
                      rawMaterialFpCode: null,
                      customName: null,
                    })
                  }
                />
                {/* Claim amount — the label dose per gummy. */}
                <input
                  type="number"
                  onFocus={(e) => {
                    // Chrome's <input type="number"> doesn't select on
                    // focus synchronously — defer one frame so the
                    // digits are highlighted and any keystroke replaces
                    // the placeholder 0 instead of prepending to it.
                    const el = e.currentTarget;
                    setTimeout(() => {
                      try { el.select(); } catch {}
                    }, 0);
                  }}
                  value={Number.isFinite(c.amount) ? c.amount : 0}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    onUpdate(c.id, { amount: Number.isFinite(n) ? n : 0 });
                  }}
                  step="0.01"
                  min={0}
                  className="pricing__input"
                  style={{
                    textAlign: "right",
                    fontVariantNumeric: "tabular-nums",
                  }}
                  placeholder="Amount"
                />
                <select
                  value={c.unit}
                  onChange={(e) =>
                    onUpdate(c.id, { unit: e.target.value as LabelClaimUnit })
                  }
                  className="pricing__input"
                >
                  {LABEL_CLAIM_UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
                {/* v83: which blend this active is weighed into. The
                    linked ingredient row follows the pick (grams and
                    the dialed overage travel with it); Secondary stays
                    the default. */}
                <select
                  value={c.blendPhase === "pre-cook" ? "pre-cook" : "cooked"}
                  onChange={(e) =>
                    onUpdate(c.id, {
                      blendPhase:
                        e.target.value === "pre-cook" ? "pre-cook" : undefined,
                    })
                  }
                  className="pricing__input"
                  title="Which blend this active is weighed into (Secondary is the default)"
                >
                  <option value="cooked">{tr("Secondary")}</option>
                  <option value="pre-cook">{tr("Pre-cook")}</option>
                </select>
                {/* Overage % — editable percentage applied to the claim
                    to yield the actual per-piece formulation input. */}
                <input
                  type="number"
                  onFocus={(e) => {
                    const el = e.currentTarget;
                    setTimeout(() => {
                      try { el.select(); } catch {}
                    }, 0);
                  }}
                  value={overage}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    onUpdate(c.id, {
                      overagePct: Number.isFinite(n) ? n : 0,
                    });
                  }}
                  step="0.1"
                  className="pricing__input"
                  style={{
                    textAlign: "right",
                    fontVariantNumeric: "tabular-nums",
                  }}
                  placeholder="0"
                  title="Overage %"
                />
                {/* Input (read-only) — computed per-piece amount that
                    accounts for the overage. Same unit as the claim. */}
                <div
                  style={{
                    padding: "6px 8px",
                    background: "var(--paper, #fffdf8)",
                    border: "1px dashed var(--line, #e3dcc9)",
                    borderRadius: 6,
                    fontSize: 13,
                    fontWeight: 600,
                    color: "var(--ink-1, #1f2a2d)",
                    textAlign: "right",
                    fontVariantNumeric: "tabular-nums",
                    whiteSpace: "nowrap",
                  }}
                  title={`Claim × (1 + Overage %) = ${inputAmt.toFixed(4)} ${c.unit} per gummy`}
                >
                  {Number.isFinite(inputAmt) ? inputAmt.toFixed(2) : "0.00"}{" "}
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 500,
                      color: "var(--ink-3, #8a9498)",
                    }}
                  >
                    {c.unit}
                  </span>
                </div>
              </LabelClaimRow>
            );
          })}
          {/* v71.1: Total Load — every active's Claim and Input summed.
              Mixed units are normalized to mg (mcg ÷ 1000, g × 1000). */}
          {(() => {
            const toMg = (amt: number, unit: LabelClaimUnit) =>
              unit === "mcg" ? amt / 1000 : unit === "g" ? amt * 1000 : amt;
            const claimTotal = claims.reduce(
              (s, c) =>
                s + toMg(Number.isFinite(c.amount) ? c.amount : 0, c.unit),
              0,
            );
            const inputTotal = claims.reduce(
              (s, c) => s + toMg(derivedInput(c), c.unit),
              0,
            );
            const fmtMg = (v: number) =>
              v.toLocaleString("en-US", {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              });
            return (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: LABEL_CLAIM_GRID_TEMPLATE,
                  gap: 8,
                  alignItems: "center",
                  borderTop: "1.5px solid var(--teal-700, #1d6c7b)",
                  paddingTop: 6,
                  marginTop: 2,
                }}
              >
                <div
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    letterSpacing: "0.06em",
                    textTransform: "uppercase",
                    color: "var(--teal-900, #0f4a56)",
                  }}
                >
                  {tr("Total Load")}
                </div>
                <div
                  style={{
                    textAlign: "right",
                    fontWeight: 700,
                    fontVariantNumeric: "tabular-nums",
                    color: "var(--teal-900, #0f4a56)",
                  }}
                >
                  {fmtMg(claimTotal)}
                </div>
                <div style={{ fontSize: 11, color: "var(--ink-3, #8a9498)" }}>
                  mg
                </div>
                {/* v83: empty slot under the Blend column. */}
                <div aria-hidden="true" />
                <div aria-hidden="true" />
                <div
                  style={{
                    textAlign: "right",
                    fontWeight: 700,
                    fontVariantNumeric: "tabular-nums",
                    color: "var(--teal-900, #0f4a56)",
                  }}
                >
                  {fmtMg(inputTotal)}{" "}
                  <span style={{ fontSize: 11, color: "var(--ink-3, #8a9498)" }}>
                    mg
                  </span>
                </div>
                <div aria-hidden="true" />
              </div>
            );
          })()}
        </div>
      )}
    </div>
  );
}

// -----------------------------------------------------------------------------
// GramsInput — controlled grams input that formats its DISPLAY value to
// the section's decimals chevron while preserving full precision in
// state. Solves the "why is grams showing 4.74138?" problem: internally
// grams round-trips to overage % at 5-decimal precision (so typing
// "10%" reliably displays "10.00%"), but the input surface only ever
// shows the operator-friendly precision they've dialed in with the
// section chevron.
//
// While the input is focused the operator sees / edits the raw draft
// string — no mid-type formatting fights their typing. On blur or
// Enter we parse and commit; Escape reverts.
// -----------------------------------------------------------------------------
function GramsInput({
  grams,
  factor,
  decimals,
  onCommit,
}: {
  /** Raw stored grams; null / undefined treated as 0. */
  grams: number | null | undefined;
  /** Unit-conversion factor: displayed = grams × factor. */
  factor: number;
  /** Display precision (from section chevron). Draft mode ignores this. */
  decimals: number;
  /** Commits a new grams value (in grams, not display units). */
  onCommit: (nextGrams: number) => void;
}) {
  const [draft, setDraft] = React.useState<string | null>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);

  const displayN = (grams ?? 0) * factor;
  // Snap to the requested decimals AND keep trailing zeros so the
  // whole column reads as the same precision. 3 decimals with grams
  // = 2 renders as "2.000" rather than "2" — matches the section
  // total row (which is `.toFixed(totalDecimals)` too). Draft mode
  // still uses the operator's raw typing.
  const clampedDecimals = Math.max(0, Math.min(6, decimals));
  const displayStr = Number.isFinite(displayN)
    ? displayN.toFixed(clampedDecimals)
    : "0";

  const commit = (raw: string) => {
    const cleaned = raw.trim();
    if (cleaned === "" || cleaned === "-" || cleaned === "-.") {
      setDraft(null);
      return;
    }
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed)) {
      setDraft(null);
      return;
    }
    // Convert the displayed unit back to grams before writing.
    onCommit(parsed / factor);
    setDraft(null);
  };

  return (
    <input
      ref={inputRef}
      type="text"
      inputMode="decimal"
      value={draft !== null ? draft : displayStr}
      onFocus={(e) => {
        setDraft(displayStr);
        const el = e.currentTarget;
        setTimeout(() => {
          try { el.select(); } catch {}
        }, 0);
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={(e) => commit(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit((e.target as HTMLInputElement).value);
          inputRef.current?.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          setDraft(null);
          inputRef.current?.blur();
        }
      }}
      className="pricing__input"
      style={{
        width: 80,
        // Override .pricing__input's default flex:1 — otherwise the
        // width prop is ignored inside the parent inline-flex and the
        // numeric column drifts.
        flex: "0 0 80px",
        textAlign: "right",
        fontVariantNumeric: "tabular-nums",
      }}
    />
  );
}

// -----------------------------------------------------------------------------
// OverageInput — editable Overage % cell for claim-sourced Secondary
// Blend rows. Keeps a local "draft" string during focus so typing feels
// like a normal text field (no feedback loop where every keystroke
// re-derives displayPct from grams and stomps on the operator's
// half-typed value). Commits on blur / Enter and reverts on Escape.
//
// Bidirectional coupling:
//   grams          (parent state) ← single source of truth
//   overage %      (display / draft) ← derived from grams
// Committing an overage back-solves grams via:
//   grams = baseG × (1 + overage / 100)
//
// Legacy safety: if actualG is 0 (rows created before the seed-baseline
// change landed) we display 0% instead of -100% and let the operator
// start typing from a sensible baseline. Committing 0% then sets grams
// to baseG so the row lines up with the claim exactly.
// -----------------------------------------------------------------------------
function OverageInput({
  baseG,
  actualG,
  onCommit,
}: {
  baseG: number;
  actualG: number;
  onCommit: (nextGrams: number) => void;
}) {
  const tr = makeTr(useLang());
  const canCompute = baseG > 0;
  // Legacy rows may have grams = 0 — treat as "unset" and pretend the
  // operator is starting at the baseline (0%) so they don't have to
  // clear a "-100" first.
  const effectiveActualG = actualG > 0 ? actualG : baseG;
  const rawPct = canCompute
    ? (effectiveActualG / baseG - 1) * 100
    : 0;
  // 2-decimal snap keeps display steady when grams round-trips
  // through float math.
  const displayPct = canCompute ? Math.round(rawPct * 100) / 100 : 0;
  const displayStr = canCompute
    ? // Trim trailing zeros so "5.00" reads as "5"
      String(Number(displayPct.toFixed(2)))
    : "";

  // Draft string state — active only while the input is focused. Null
  // outside focus so we render the derived display value directly.
  const [draft, setDraft] = React.useState<string | null>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);

  const commit = (raw: string) => {
    const cleaned = raw.trim();
    // Empty string commits as "no change" → snap back to derived value.
    if (cleaned === "" || cleaned === "-" || cleaned === "-.") {
      setDraft(null);
      return;
    }
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed)) {
      setDraft(null);
      return;
    }
    // Back-solve grams from the operator's overage %. Rounded to 5
    // decimals — enough precision that when displayPct re-derives
    // overage from grams at 2-decimal display precision, the number
    // the operator typed round-trips cleanly (typing 10% now shows
    // 10.00%, not 9.99%). For typical bench baselines in the 0.5–10 g
    // range this leaves the grams input reading like 4.74138 g rather
    // than 4.7413793103…, which is still clean but preserves the
    // display invariant.
    const rawG = baseG * (1 + parsed / 100);
    const cleanG = Math.round(rawG * 100000) / 100000;
    onCommit(cleanG);
    setDraft(null);
  };

  const bump = (deltaPct: number) => {
    if (!canCompute) return;
    const next = Math.round((displayPct + deltaPct) * 100) / 100;
    const rawG = baseG * (1 + next / 100);
    const cleanG = Math.round(rawG * 100000) / 100000;
    onCommit(cleanG);
  };

  // Color band on the displayed pct — only kicks in when the row has
  // been formulated. Legacy 0-grams rows sit neutral.
  const near = Math.abs(rawPct) < 0.005;
  const color =
    !canCompute || near || actualG <= 0
      ? "var(--ink-2, #415056)"
      : rawPct > 0
        ? "var(--teal-700, #1d6c7b)"
        : "#8b2f2f";

  return (
    // Plain block with text-align: right — lets the container size
    // naturally to the surrounding BTd cell (no overflow into the
    // Grams column) while both the input row and the Claim Baseline
    // caption right-anchor to the same edge. The row uses inline-flex
    // so its chevrons + input + "%" pack tight; the caption is text
    // that right-aligns via the outer text-align.
    <div
      style={{
        textAlign: "right",
        lineHeight: 1.15,
      }}
    >
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
        }}
      >
        {/* Nudge chevrons live on the LEFT so the browser's native
            spin-button (right side) doesn't fight the "%" glyph. */}
        <span
          className="fe-print-hide"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 2,
            marginRight: 2,
          }}
        >
          <button
            type="button"
            disabled={!canCompute}
            onClick={() => bump(-0.1)}
            title="Decrease overage 0.1%"
            aria-label="Decrease overage"
            style={{
              width: 16,
              height: 18,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 11,
              fontWeight: 700,
              color: canCompute
                ? "var(--ink-3, #8a9498)"
                : "var(--ink-4, #c7cccf)",
              background: "transparent",
              border: "1px solid var(--line, #e3dcc9)",
              borderRadius: 3,
              padding: 0,
              cursor: canCompute ? "pointer" : "default",
            }}
          >
            &lt;
          </button>
          <button
            type="button"
            disabled={!canCompute}
            onClick={() => bump(0.1)}
            title="Increase overage 0.1%"
            aria-label="Increase overage"
            style={{
              width: 16,
              height: 18,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 11,
              fontWeight: 700,
              color: canCompute
                ? "var(--ink-3, #8a9498)"
                : "var(--ink-4, #c7cccf)",
              background: "transparent",
              border: "1px solid var(--line, #e3dcc9)",
              borderRadius: 3,
              padding: 0,
              cursor: canCompute ? "pointer" : "default",
            }}
          >
            &gt;
          </button>
        </span>
        <input
          ref={inputRef}
          type="text"
          inputMode="decimal"
          disabled={!canCompute}
          value={draft !== null ? draft : displayStr}
          onFocus={(e) => {
            // Prime the draft with the current displayed value so the
            // operator can immediately overwrite it, and select-all so
            // the first keystroke replaces (rather than prepends to)
            // whatever's there.
            setDraft(displayStr);
            const el = e.currentTarget;
            setTimeout(() => {
              try { el.select(); } catch {}
            }, 0);
          }}
          onChange={(e) => {
            // Free-form editing while focused — commit deferred to
            // blur / Enter so partial values like "-", "1.", "-." don't
            // trigger a mid-type re-render fight.
            setDraft(e.target.value);
          }}
          onBlur={(e) => {
            commit(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit((e.target as HTMLInputElement).value);
              inputRef.current?.blur();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setDraft(null);
              inputRef.current?.blur();
            }
          }}
          className="pricing__input fe-overage-input"
          style={{
            width: 64,
            flex: "0 0 64px",
            textAlign: "right",
            fontVariantNumeric: "tabular-nums",
            fontWeight: 700,
            color,
          }}
        />
        <span
          style={{
            fontSize: 12,
            color: "var(--ink-3, #8a9498)",
          }}
        >
          %
        </span>
      </div>
      {/* Caption on its own line — a <div> forces a new row below the
          inline-flex input row above so the two lines stack cleanly
          instead of the caption sliding up to the right of "%". */}
      <div
        className="fe-print-hide"
        style={{
          fontSize: 12,
          color: "var(--ink-3, #8a9498)",
          fontWeight: 400,
          marginTop: 2,
        }}
      >
        {tr("Claim Baseline: ")}{Format.grams(baseG)} g
      </div>
    </div>
  );
}

// -----------------------------------------------------------------------------
// BlendIngredientRow — wraps a blend-section table row so the delete
// affordance stays hidden until the rep hovers the row. Reveals a small
// × on hover that clears the entire ingredient line.
// -----------------------------------------------------------------------------
function BlendIngredientRow({
  onRemove,
  dnd,
  hideDelete,
  children,
}: {
  onRemove: () => void;
  /** Drag-and-drop wiring, produced by BlendSectionCard. When present,
   *  the row becomes draggable and renders a ⋮⋮ handle in the gutter of
   *  its first cell. Optional so any callers that don't need DnD (none
   *  today, but future variants like a read-only view) can skip it. */
  dnd?: {
    trProps: React.HTMLAttributes<HTMLTableRowElement> & { draggable: boolean };
    trStyle?: React.CSSProperties;
    renderHandle: (hover: boolean) => React.ReactNode;
  };
  /** When true, the trailing delete-× cell renders an empty placeholder
   *  instead of a removal button. Used by claim-sourced Secondary Blend
   *  rows — deletion happens by removing the label claim in Product
   *  Details, not by clicking × on the row. */
  hideDelete?: boolean;
  children: React.ReactNode;
}) {
  const [hover, setHover] = useState(false);
  // Splice the drag handle into the first child cell as an
  // absolutely-positioned overlay. Callers always pass a leading <BTd>
  // as the first child (the Ingredient cell), so cloneElement wraps its
  // children with the handle + gives it `position: relative` so the
  // handle can absolute-position inside it. This avoids adding a real
  // column, which would misalign with the shared thead's colgroup.
  const decoratedChildren = React.useMemo(() => {
    if (!dnd) return children;
    const arr = React.Children.toArray(children);
    if (arr.length === 0) return children;
    const [first, ...rest] = arr;
    const firstEl = first as React.ReactElement<{
      children?: React.ReactNode;
      style?: React.CSSProperties;
    }>;
    const injected = React.cloneElement(firstEl, {
      style: { position: "relative", ...(firstEl.props.style ?? null) },
      children: (
        <>
          {dnd.renderHandle(hover)}
          {firstEl.props.children}
        </>
      ),
    });
    return (
      <>
        {injected}
        {rest}
      </>
    );
  }, [dnd, children, hover]);
  return (
    <tr
      style={{
        borderTop: "1px solid var(--line-2, #efe9da)",
        background: hover ? "var(--cream-soft, #fbf6ec)" : "transparent",
        transition: "background 80ms ease, opacity 80ms ease",
        ...(dnd?.trStyle ?? null),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      {...(dnd?.trProps ?? {})}
    >
      {decoratedChildren}
      <BTd style={{ textAlign: "center", width: 40 }}>
        {hideDelete ? null : (
          <button
            type="button"
            onClick={onRemove}
            title="Remove ingredient"
            aria-label="Remove ingredient"
            style={{
              background: "transparent",
              border: "none",
              color: "var(--ink-3, #8a9498)",
              cursor: "pointer",
              fontSize: 16,
              lineHeight: 1,
              padding: 4,
              opacity: hover ? 1 : 0,
              transition: "opacity 80ms ease",
            }}
          >
            ×
          </button>
        )}
      </BTd>
    </tr>
  );
}

// -----------------------------------------------------------------------------
// SolutionRow — blend-section row for a pre-mixed solution. Renders across
// all three columns (colSpan=3) with its own compound layout:
//   - solution name input + total grams
//   - one row per component ingredient (picker · % · × on hover)
//   - "+ Add component" button
// Components' % values should sum to 100; a small summary shows the running
// total in real time.
// -----------------------------------------------------------------------------
function SolutionRow({
  row,
  rawMaterials,
  savedSolutions,
  sectionUnit,
  unitFactor,
  decimals,
  onUpdate,
  onSaveToLibrary,
  onRemove,
  pctOfFinishedText,
  residualMoistureText,
  showOverageColumn,
  dnd,
  printing,
}: {
  row: GummyFormulaIngredient;
  rawMaterials: RawMaterialOption[];
  savedSolutions: SavedSolution[];
  sectionUnit: LabelClaimUnit;
  unitFactor: number;
  /** Section's decimal chevron setting — the solution's grams display
   *  honors it too so all rows in the section share one precision. */
  decimals: number;
  onUpdate: (patch: Partial<GummyFormulaIngredient>) => void;
  onSaveToLibrary: () => Promise<
    { ok: true; solution: SavedSolution } | { ok: false; error: string }
  >;
  onRemove: () => void;
  /** Cooked-only: pre-formatted "% of finished product" for this row's
   *  grams. When provided, the row renders an extra column between the
   *  grams input and the delete button, matching the outer thead's
   *  "% of finished product" column so the numbers line up vertically. */
  pctOfFinishedText?: string;
  /** Cooked-only: pre-formatted "Residual Moisture %" for this row.
   *  Empty string when the solution has no water content (so the
   *  column width still holds but no digits render). undefined on
   *  pre-cook where the column doesn't exist. Paired with
   *  pctOfFinishedText — the two travel together. */
  residualMoistureText?: string;
  /** Secondary-Blend-only: when true, the outer <td> colSpan includes
   *  the Overage % column. Solutions can't be label-claim-sourced (a
   *  claim always seeds a plain ingredient row) so the Overage cell
   *  itself just renders an em-dash inside the row's internal grid. */
  showOverageColumn?: boolean;
  /** Drag-and-drop wiring (same shape as BlendIngredientRow). When
   *  present, the row becomes draggable and renders a ⋮⋮ handle inside
   *  the single spanning <td> at the far left, mirroring the delete-×
   *  opacity-on-hover pattern. */
  dnd?: {
    trProps: React.HTMLAttributes<HTMLTableRowElement> & { draggable: boolean };
    trStyle?: React.CSSProperties;
    renderHandle: (hover: boolean) => React.ReactNode;
  };
  /** When true, force the Composition dropdown open so the printed
   *  sheet includes every solution's ingredient breakdown. On-screen
   *  the operator's own expand/collapse state controls visibility. */
  printing?: boolean;
}) {
  const tr = makeTr(useLang());
  const showPctCell = pctOfFinishedText !== undefined;
  const showResidualCell = residualMoistureText !== undefined;
  const showOverageCell = showOverageColumn === true;
  const [hover, setHover] = useState(false);
  const [saveState, setSaveState] = useState<
    | { kind: "idle" }
    | { kind: "saving" }
    | { kind: "ok"; when: number }
    | { kind: "err"; text: string }
  >({ kind: "idle" });
  const components: SolutionComponent[] = row.solutionComponents ?? [];
  const totalPct = components.reduce((s, c) => s + (Number(c.pct) || 0), 0);
  const nameTrimmed = (row.customName ?? "").trim();
  const canSave = nameTrimmed.length > 0 && components.length > 0;

  // Is the current row already in the library? Check by case-insensitive
  // name match. If the name matches AND the components look the same
  // (same identifiers and same %), it's an exact match — show a static
  // "Saved to library" pill and hide the Save button. If just the name
  // matches (but components differ), fall back to showing a save button
  // so the rep can update the library entry.
  const librarySolution = useMemo(() => {
    if (!nameTrimmed) return null;
    const lower = nameTrimmed.toLowerCase();
    return savedSolutions.find((s) => s.name.trim().toLowerCase() === lower) ?? null;
  }, [nameTrimmed, savedSolutions]);
  const componentsMatchLibrary = useMemo(() => {
    if (!librarySolution) return false;
    if (components.length !== librarySolution.components.length) return false;
    // Compare by (rawMaterialId | rawMaterialFpCode | customName) + pct.
    // Component ids differ per instance so we ignore them.
    const key = (c: SolutionComponent) =>
      `${c.rawMaterialId ?? ""}|${(c.rawMaterialFpCode ?? "").toUpperCase()}|${(c.customName ?? "").trim().toLowerCase()}|${Number(c.pct) || 0}`;
    const rowKeys = components.map(key).sort();
    const libKeys = librarySolution.components.map(key).sort();
    return rowKeys.every((k, i) => k === libKeys[i]);
  }, [librarySolution, components]);
  const isAlreadySaved = !!librarySolution && componentsMatchLibrary;
  // Once a solution has a name, collapse to a pill (like the ingredient
  // picker's picked state). "Change" flips back to editing so the rep
  // can rename or swap the whole solution out.
  const [nameEditing, setNameEditing] = useState<boolean>(nameTrimmed === "");

  async function handleSave() {
    setSaveState({ kind: "saving" });
    const res = await onSaveToLibrary();
    if (res.ok) {
      setSaveState({ kind: "ok", when: Date.now() });
      // Auto-clear the "Saved" flash after a moment.
      setTimeout(() => {
        setSaveState((s) => (s.kind === "ok" ? { kind: "idle" } : s));
      }, 2500);
    } else {
      setSaveState({ kind: "err", text: res.error });
    }
  }
  // Composition collapses by default so the pre-cook table stays scannable.
  // Auto-expand new solutions (no components filled in yet) so the rep isn't
  // confused about where to add them.
  const isFresh =
    components.length === 0 ||
    components.every(
      (c) =>
        !c.rawMaterialId &&
        !c.rawMaterialFpCode &&
        !c.customName &&
        (Number(c.pct) || 0) === 0,
    );
  const [expandedState, setExpanded] = useState<boolean>(isFresh);
  // On print, force the composition open so every component ships to
  // paper. On-screen the operator's toggle owns state.
  const expanded = printing || expandedState;

  function updateComponent(id: string, patch: Partial<SolutionComponent>) {
    onUpdate({
      solutionComponents: components.map((c) =>
        c.id === id ? { ...c, ...patch } : c,
      ),
    });
  }
  function addComponent() {
    onUpdate({
      solutionComponents: [...components, emptySolutionComponent()],
    });
  }
  function removeComponent(id: string) {
    onUpdate({
      solutionComponents: components.filter((c) => c.id !== id),
    });
  }

  return (
    <tr
      className="fe-solution-row"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        borderTop: "1px solid var(--line-2, #efe9da)",
        background: hover ? "var(--cream-soft, #fbf6ec)" : "transparent",
        transition: "background 80ms ease, opacity 80ms ease",
        ...(dnd?.trStyle ?? null),
      }}
      {...(dnd?.trProps ?? {})}
    >
      <td
        className="fe-solution-row__cell"
        colSpan={
          // Base columns: Ingredient + Grams + delete = 3.
          // + Overage column (Secondary Blend only) = +1
          // + % of finished product (cooked-card subsections) = +1
          // + Residual Moisture % (cooked-card subsections) = +1
          3 + (showOverageCell ? 1 : 0) + (showPctCell ? 1 : 0) + (showResidualCell ? 1 : 0)
        }
        style={{ padding: "10px 0", verticalAlign: "top", position: "relative" }}
      >
        {dnd ? dnd.renderHandle(hover) : null}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          {/* Header row — name, [Overage?], grams, [% of finished?],
              [residual?], remove button. Column widths match the outer
              ingredient table (Overage = 90, grams = 120, % = 120,
              delete = 40) so every input/value lines up vertically
              with ingredient rows above and below. Overage only exists
              on the Secondary Blend subsection; % / residual only
              exist on cooked-card subsections (see
              renderIngredientsBlock's pctBaseG param). */}
          <div
            className="fe-solution-row__grid"
            style={{
              display: "grid",
              gridTemplateColumns: [
                "1fr",
                showOverageCell ? "90px" : null,
                "120px",
                showPctCell ? "120px" : null,
                showResidualCell ? "120px" : null,
                "40px",
              ]
                .filter((v): v is string => v !== null)
                .join(" "),
              gap: 0,
              alignItems: "center",
            }}
          >
            {/* Picker column — pad-left 12 to match BTd horizontal
                padding so the name/label lines up with ingredient
                pickers above. */}
            <div style={{ display: "flex", flexDirection: "column", paddingLeft: 12 }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: 2,
                }}
              >
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    letterSpacing: "0.1em",
                    textTransform: "uppercase",
                    color: "var(--teal-700, #1d6c7b)",
                  }}
                >
                  {tr("Solution")}
                </span>
                <span
                  className="fe-print-hide"
                  style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                >
                  {isAlreadySaved ? (
                    // Solution already exists in the library with the
                    // exact same components — no reason to show a save
                    // button. Static "In library" pill instead.
                    <span
                      title="This solution matches an entry in the library"
                      style={{
                        fontSize: 10.5,
                        fontWeight: 700,
                        letterSpacing: "0.06em",
                        textTransform: "uppercase",
                        color: "var(--teal-700, #1d6c7b)",
                        border: "1px solid var(--teal-700, #1d6c7b)",
                        borderRadius: 6,
                        padding: "2px 8px",
                      }}
                    >
                      {tr("Saved to library")}
                    </span>
                  ) : (
                    <>
                      {saveState.kind === "ok" ? (
                        <span
                          style={{
                            fontSize: 10.5,
                            fontWeight: 700,
                            color: "var(--teal-700, #1d6c7b)",
                            letterSpacing: "0.06em",
                            textTransform: "uppercase",
                          }}
                        >
                          {tr("Saved to library")}
                        </span>
                      ) : saveState.kind === "err" ? (
                        <span
                          title={saveState.text}
                          style={{
                            fontSize: 10.5,
                            fontWeight: 700,
                            color: "#8b2f2f",
                            letterSpacing: "0.06em",
                            textTransform: "uppercase",
                          }}
                        >
                          Save failed
                        </span>
                      ) : null}
                      <button
                        type="button"
                        onClick={handleSave}
                        disabled={!canSave || saveState.kind === "saving"}
                        title={
                          canSave
                            ? librarySolution
                              ? "This name matches a library entry but components differ — click to overwrite the library version"
                              : "Save this solution to the library so other formulas can pick it"
                            : "Give the solution a name and at least one component before saving"
                        }
                        style={{
                          fontSize: 10.5,
                          fontWeight: 700,
                          letterSpacing: "0.06em",
                          textTransform: "uppercase",
                          color: canSave
                            ? "var(--teal-700, #1d6c7b)"
                            : "var(--ink-3, #8a9498)",
                          background: "transparent",
                          border: "1px solid var(--line, #e3dcc9)",
                          borderRadius: 6,
                          padding: "2px 8px",
                          cursor:
                            canSave && saveState.kind !== "saving" ? "pointer" : "not-allowed",
                        }}
                      >
                        {saveState.kind === "saving"
                          ? "Saving…"
                          : librarySolution
                            ? "Update in library"
                            : tr("Save to library")}
                      </button>
                    </>
                  )}
                </span>
              </div>
              {nameTrimmed !== "" && !nameEditing ? (
                <div
                  className="pricing__input"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                  }}
                  title={nameTrimmed}
                >
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      fontWeight: 700,
                      color: "var(--teal-900, #0f4a56)",
                    }}
                  >
                    {nameTrimmed}
                  </span>
                  <button
                    type="button"
                    onClick={() => setNameEditing(true)}
                    style={{
                      fontSize: 10.5,
                      fontWeight: 700,
                      letterSpacing: "0.08em",
                      textTransform: "uppercase",
                      color: "var(--teal-700, #1d6c7b)",
                      background: "transparent",
                      border: "none",
                      padding: 0,
                      cursor: "pointer",
                    }}
                  >
                    {tr("Change")}
                  </button>
                </div>
              ) : (
                <input
                  type="text"
                  value={row.customName ?? ""}
                  onChange={(e) => onUpdate({ customName: e.target.value })}
                  onBlur={() => {
                    // Collapse back to pill on blur if the field has a
                    // value. Otherwise leave the input open so the rep
                    // doesn't lose the field.
                    if ((row.customName ?? "").trim() !== "") {
                      setNameEditing(false);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      if ((row.customName ?? "").trim() !== "") {
                        setNameEditing(false);
                      }
                    }
                  }}
                  placeholder="e.g. Citric Acid 50% sol"
                  className="pricing__input"
                  autoComplete="off"
                  autoFocus
                />
              )}
            </div>
            {/* Overage % cell — mirror ingredient-row layout so the
                column widths line up. Solutions can't be claim-sourced
                so this always renders an em-dash. Only present in the
                Secondary Blend subsection. */}
            {showOverageCell ? (
              <div
                style={{
                  textAlign: "right",
                  padding: "0 12px",
                  color: "var(--ink-3, #8a9498)",
                }}
              >
                —
              </div>
            ) : null}
            {/* Grams cell — mirrors BTd padding "8px 12px" so the input
                sits at the same X-coordinate as the grams input in
                ingredient rows above/below. */}
            <div
              style={{
                textAlign: "right",
                padding: "0 12px",
              }}
            >
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                }}
              >
                {/* Uses the same GramsInput as ingredient rows so the
                    section's decimal chevron controls every grams cell
                    in the table — ingredient rows, solution rows, and
                    the section total all share one precision. */}
                <GramsInput
                  grams={row.grams}
                  factor={unitFactor}
                  decimals={decimals}
                  onCommit={(nextGrams) => onUpdate({ grams: nextGrams })}
                />
                <span
                  style={{
                    fontSize: 12,
                    color: "var(--ink-3, #8a9498)",
                  }}
                >
                  {sectionUnit}
                </span>
              </div>
            </div>
            {/* % of finished product cell — mirrors BTd padding
                "8px 12px" so the value sits at the same X as the
                ingredient rows' % cell above/below. Only rendered
                when the outer table has the extra % column. */}
            {showPctCell ? (
              <div
                style={{
                  textAlign: "right",
                  padding: "0 12px",
                  fontVariantNumeric: "tabular-nums",
                  whiteSpace: "nowrap",
                }}
              >
                <span>{pctOfFinishedText}</span>
                <span
                  style={{
                    fontSize: 12,
                    color: "var(--ink-3, #8a9498)",
                  }}
                >
                  %
                </span>
              </div>
            ) : null}
            {/* Residual Moisture % cell — mirrors the % of finished
                cell's layout. residualMoistureText is empty when the
                solution has no water content, in which case the cell
                just holds column width without rendering digits. */}
            {showResidualCell ? (
              <div
                style={{
                  textAlign: "right",
                  padding: "0 12px",
                  fontVariantNumeric: "tabular-nums",
                  whiteSpace: "nowrap",
                }}
              >
                {residualMoistureText ? (
                  <>
                    <span>{residualMoistureText}</span>
                    <span
                      style={{
                        fontSize: 12,
                        color: "var(--ink-3, #8a9498)",
                      }}
                    >
                      %
                    </span>
                  </>
                ) : null}
              </div>
            ) : null}
            <button
              type="button"
              onClick={onRemove}
              title="Remove solution"
              aria-label="Remove solution"
              style={{
                background: "transparent",
                border: "none",
                color: "var(--ink-3, #8a9498)",
                cursor: "pointer",
                fontSize: 16,
                lineHeight: 1,
                padding: 4,
                opacity: hover ? 1 : 0,
                transition: "opacity 80ms ease",
              }}
            >
              ×
            </button>
          </div>

          {/* Composition — collapsible sub-section. Header (Composition
              label + running total + chevron) is always visible; the
              component list only renders when expanded. Kept visually
              quiet with just a thin left rule when open.
              paddingLeft/Right 12 mirrors the outer BTd horizontal
              padding so this sub-section still lines up with the
              ingredient columns above. */}
          <div style={{ display: "flex", flexDirection: "column", gap: 4, padding: "0 12px" }}>
            <button
              type="button"
              onClick={() => setExpanded((s) => !s)}
              aria-expanded={expanded}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                width: "100%",
                padding: "4px 6px",
                background: "transparent",
                border: "none",
                cursor: "pointer",
                textAlign: "left",
                color: "var(--teal-900, #0f4a56)",
              }}
            >
              {/* All composition-summary bits sit inline on the left:
                  chevron → "Composition" label → "N components" hint →
                  "Total: %" pill. Keeps the running total right next to
                  the count instead of pushed to the far right edge. */}
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <span
                  aria-hidden="true"
                  style={{
                    fontSize: 9,
                    color: "var(--ink-3, #8a9498)",
                    transform: expanded ? "rotate(90deg)" : "rotate(0deg)",
                    transition: "transform 120ms ease",
                    display: "inline-block",
                    width: 9,
                  }}
                >
                  ▶
                </span>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    letterSpacing: "0.09em",
                    textTransform: "uppercase",
                    color: "var(--ink-3, #8a9498)",
                  }}
                >
                  {tr("Composition")}
                </span>
                <span
                  style={{
                    fontSize: 12,
                    color: "var(--ink-3, #8a9498)",
                  }}
                >
                  {components.length === 0
                    ? tr("empty")
                    : `${components.length} ${tr(components.length === 1 ? "component" : "components")}`}
                </span>
                <span
                  style={{
                    fontSize: 12,
                    fontVariantNumeric: "tabular-nums",
                    color:
                      Math.abs(totalPct - 100) < 0.01
                        ? "var(--teal-700, #1d6c7b)"
                        : "#8b2f2f",
                    fontWeight: 700,
                  }}
                  title="Component percentages should sum to 100%"
                >
                  {tr("Total: ")}{Format.pct(totalPct)}%
                </span>
              </span>
            </button>
            {expanded ? (
              <div
                style={{
                  padding: "4px 0 4px 12px",
                  marginLeft: 8,
                  borderLeft: "2px solid var(--line-2, #efe9da)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                {components.length === 0 ? (
                  <div
                    style={{
                      padding: "6px 0",
                      fontSize: 11.5,
                      color: "var(--ink-3, #8a9498)",
                    }}
                  >
                    No components. Add at least two ingredients.
                  </div>
                ) : (
                  components.map((c) => (
                    <SolutionComponentRow
                      key={c.id}
                      component={c}
                      rawMaterials={rawMaterials}
                      onUpdate={(patch) => updateComponent(c.id, patch)}
                      onRemove={() => removeComponent(c.id)}
                    />
                  ))
                )}
                <button
                  type="button"
                  onClick={addComponent}
                  style={{
                    alignSelf: "flex-start",
                    marginTop: 2,
                    padding: "4px 10px",
                    background: "transparent",
                    color: "var(--teal-900, #0f4a56)",
                    border: "1px dashed var(--line, #e3dcc9)",
                    borderRadius: 6,
                    fontSize: 11.5,
                    fontWeight: 700,
                    cursor: "pointer",
                  }}
                >
                  {tr("+ Add component")}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </td>
    </tr>
  );
}

// -----------------------------------------------------------------------------
// SolutionComponentRow — a single ingredient inside a SolutionRow. Picker
// + % input + delete-on-hover. Reuses IngredientPicker for the picker so
// the same type-to-search flow (curated raw_materials, Fishbowl PC-RW,
// custom "Not in FB") works inside solutions too.
// -----------------------------------------------------------------------------
function SolutionComponentRow({
  component,
  rawMaterials,
  onUpdate,
  onRemove,
}: {
  component: SolutionComponent;
  rawMaterials: RawMaterialOption[];
  onUpdate: (patch: Partial<SolutionComponent>) => void;
  onRemove: () => void;
}) {
  const [hover, setHover] = useState(false);

  const resolved: RawMaterialOption | null = (() => {
    if (component.rawMaterialId) {
      const hit = rawMaterials.find((r) => r.id === component.rawMaterialId);
      if (hit) return hit;
    }
    if (component.rawMaterialFpCode) {
      const q = component.rawMaterialFpCode.toUpperCase();
      const hit = rawMaterials.find(
        (r) => (r.fpCode ?? "").toUpperCase() === q,
      );
      if (hit) return hit;
    }
    return null;
  })();

  return (
    <div
      className="fe-solution-component-row"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: "grid",
        gridTemplateColumns: "1fr 90px 32px",
        gap: 8,
        alignItems: "center",
      }}
    >
      <IngredientPicker
        row={{
          rawMaterialId: component.rawMaterialId,
          rawMaterialFpCode: component.rawMaterialFpCode ?? null,
          customName: component.customName ?? null,
        }}
        resolved={resolved}
        rawMaterials={rawMaterials}
        onPick={(opt) =>
          onUpdate(
            opt.source === "fishbowl"
              ? {
                  rawMaterialId: null,
                  rawMaterialFpCode: opt.fpCode,
                  customName: null,
                }
              : {
                  rawMaterialId: opt.id,
                  rawMaterialFpCode: opt.fpCode,
                  customName: null,
                },
          )
        }
        onPickCustom={(name) =>
          onUpdate({
            rawMaterialId: null,
            rawMaterialFpCode: null,
            customName: name,
          })
        }
        onClear={() =>
          onUpdate({
            rawMaterialId: null,
            rawMaterialFpCode: null,
            customName: null,
          })
        }
      />
      <div className="fe-solution-component-pct" style={{ display: "flex", alignItems: "center", gap: 4 }}>
        <input
          type="number"
                onFocus={(e) => {
                  // Chrome's <input type="number"> doesn't select on
                  // focus synchronously — defer one frame so the
                  // digits are highlighted and any keystroke replaces
                  // the placeholder 0 instead of prepending to it.
                  const el = e.currentTarget;
                  setTimeout(() => {
                    try { el.select(); } catch {}
                  }, 0);
                }}
          value={Number.isFinite(component.pct) ? component.pct : 0}
          onChange={(e) => {
            const n = Number(e.target.value);
            onUpdate({ pct: Number.isFinite(n) ? n : 0 });
          }}
          step="0.1"
          min={0}
          max={100}
          className="pricing__input"
          style={{
            width: "100%",
            textAlign: "right",
            fontVariantNumeric: "tabular-nums",
          }}
        />
        <span style={{ fontSize: 12, color: "var(--ink-3, #8a9498)" }}>%</span>
      </div>
      <button
        type="button"
        onClick={onRemove}
        title="Remove component"
        aria-label="Remove component"
        style={{
          background: "transparent",
          border: "none",
          color: "var(--ink-3, #8a9498)",
          cursor: "pointer",
          fontSize: 14,
          lineHeight: 1,
          padding: 4,
          opacity: hover ? 1 : 0,
          transition: "opacity 80ms ease",
        }}
      >
        ×
      </button>
    </div>
  );
}

// -----------------------------------------------------------------------------
// LabelClaimRow — grid row for a single label claim, with delete affordance
// hidden until hover (matches BlendIngredientRow). Expects three children
// (picker, amount input, unit select) plus the standard row grid.
// -----------------------------------------------------------------------------
// Shared grid template for the Label Claims table — used by both the
// header strip and each data row so columns line up perfectly.
//   [ingredient picker] [claim amt] [unit] [overage %] [input] [×]
// Ingredient column flexes; numeric columns are fixed so the digits
// column-align across every row. Kept in one constant so the header
// and row can't drift out of sync when we tweak widths.
const LABEL_CLAIM_GRID_TEMPLATE = "1fr 90px 70px 110px 90px 100px 32px";

function LabelClaimRow({
  onRemove,
  children,
  dnd,
}: {
  onRemove: () => void;
  children: React.ReactNode;
  /** v71: drag-to-reorder wiring from LabelClaimsSection. */
  dnd?: {
    dragging: boolean;
    dropTarget: boolean;
    onDragStart: (e: React.DragEvent) => void;
    onDragEnd: () => void;
    onDragOver: (e: React.DragEvent) => void;
    onDragLeave: (e: React.DragEvent) => void;
    onDrop: (e: React.DragEvent) => void;
  };
}) {
  const [hover, setHover] = useState(false);
  return (
    <div
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onDragOver={dnd?.onDragOver}
      onDragLeave={dnd?.onDragLeave}
      onDrop={dnd?.onDrop}
      style={{
        display: "grid",
        gridTemplateColumns: LABEL_CLAIM_GRID_TEMPLATE,
        gap: 8,
        alignItems: "center",
        position: "relative",
        opacity: dnd?.dragging ? 0.4 : 1,
        outline: dnd?.dropTarget
          ? "2px dashed var(--teal-700, #1d6c7b)"
          : "none",
        outlineOffset: 2,
        borderRadius: 6,
      }}
    >
      {dnd ? (
        <span
          draggable
          aria-label="Drag to reorder"
          title="Drag to reorder — the Secondary Blend follows this order"
          onDragStart={dnd.onDragStart}
          onDragEnd={dnd.onDragEnd}
          style={{
            position: "absolute",
            left: -16,
            top: "50%",
            transform: "translateY(-50%)",
            cursor: "grab",
            color: "var(--ink-3, #8a9498)",
            fontSize: 12,
            letterSpacing: "-1px",
            userSelect: "none",
            opacity: hover ? 0.9 : 0.25,
            transition: "opacity 80ms ease",
          }}
        >
          ⋮⋮
        </span>
      ) : null}
      {children}
      <button
        type="button"
        onClick={onRemove}
        title="Remove claim"
        aria-label="Remove label claim"
        style={{
          width: 28,
          height: 28,
          background: "transparent",
          border: "1px solid var(--line, #e3dcc9)",
          borderRadius: 6,
          color: "var(--ink-3, #8a9498)",
          fontSize: 14,
          fontWeight: 700,
          cursor: "pointer",
          lineHeight: 1,
          opacity: hover ? 1 : 0,
          transition: "opacity 80ms ease",
        }}
      >
        ×
      </button>
    </div>
  );
}

// -----------------------------------------------------------------------------
// IngredientPicker — type-to-search dropdown for picking a raw material
// (curated raw_materials row OR Fishbowl-only PC-RW product). Mirrors the
// Product Code picker on the identity header: shows a compact pill when a
// pick is committed, expands into a text input + filtered results list
// when the rep hits Change (or the row is empty).
// -----------------------------------------------------------------------------
function IngredientPicker({
  row,
  resolved,
  rawMaterials,
  onPick,
  onPickCustom,
  onRenameCustom,
  onClear,
}: {
  // Minimal shape so both GummyFormulaIngredient and LabelClaim rows can
  // share this picker — both carry the same rawMaterialId /
  // rawMaterialFpCode / customName fields.
  row: {
    rawMaterialId: string | null;
    rawMaterialFpCode?: string | null;
    customName?: string | null;
  };
  resolved: RawMaterialOption | null;
  rawMaterials: RawMaterialOption[];
  onPick: (opt: RawMaterialOption) => void;
  // Called when the rep chooses to add whatever they've typed as a custom
  // (not-in-Fishbowl, not-in-raw_materials) ingredient. Parent stores the
  // name on the row and clears rawMaterialId / rawMaterialFpCode.
  onPickCustom: (name: string) => void;
  /** Optional in-place rename path for a row whose identity is ALREADY the
   *  custom name (F0018's "Sagextra" → "SageXtra"). Falls back to
   *  onPickCustom when absent. Kept separate so blend rows can preserve
   *  their cost/solids overrides on a pure rename — the picker's
   *  onPickCustom resets them, which is right for a pick and wrong for a
   *  typo fix. Only offered when the identity is a customName; curated and
   *  Fishbowl names come from the catalog and stay read-only. */
  onRenameCustom?: (name: string) => void;
  onClear: () => void;
}) {
  const tr = makeTr(useLang());
  const [search, setSearch] = useState("");
  // Consider the row "picked" (collapsed pill state) whenever it resolves
  // to a raw material OR carries a custom name.
  const hasCustom = !resolved && !!row.customName && row.customName.trim() !== "";
  const [editing, setEditing] = useState<boolean>(!resolved && !hasCustom);
  // Non-null while the rep is renaming a custom ingredient in place —
  // carries the draft text. Enter/blur commits, Escape cancels, an empty
  // or unchanged draft commits nothing.
  const [renameDraft, setRenameDraft] = useState<string | null>(null);

  // Auto-collapse to picked state if the row already carries a resolved
  // raw material AND we're not mid-edit.
  useEffect(() => {
    if (resolved && editing && search === "") {
      // Don't force-close; let the rep still change until they blur.
    }
  }, [resolved, editing, search]);

  const results = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    return rawMaterials
      .filter(
        (r) =>
          (r.fpCode ?? "").toLowerCase().includes(q) ||
          r.name.toLowerCase().includes(q),
      )
      .slice(0, 10);
  }, [search, rawMaterials]);

  if ((resolved || hasCustom) && !editing) {
    const customLabel = row.customName ?? "";
    // In-place rename: swap the pill for a bare text input pre-filled with
    // the current name. This does NOT open the search dropdown — renaming
    // is not re-picking, so no suggestion list, no custom-add option.
    if (hasCustom && renameDraft !== null) {
      const commit = () => {
        const next = renameDraft.trim();
        setRenameDraft(null);
        if (next !== "" && next !== customLabel)
          (onRenameCustom ?? onPickCustom)(next);
      };
      return (
        <input
          type="text"
          value={renameDraft}
          autoFocus
          onChange={(e) => setRenameDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setRenameDraft(null);
            }
          }}
          className="pricing__input"
          aria-label="Rename custom ingredient"
          style={{ width: "100%" }}
        />
      );
    }
    return (
      <div
        className="pricing__input"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
        }}
        title={resolved?.name ?? customLabel}
      >
        <span
          onDoubleClick={
            hasCustom ? () => setRenameDraft(customLabel) : undefined
          }
          style={{
            flex: 1,
            minWidth: 0,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {resolved ? (
            resolved.fpCode ? (
              <>
                <code style={{ fontWeight: 700, color: "var(--teal-900, #0f4a56)" }}>
                  {resolved.fpCode}
                </code>{" "}
                <span style={{ color: "var(--ink-2, #415056)" }}>· {resolved.name}</span>
              </>
            ) : (
              resolved.name
            )
          ) : (
            <span style={{ color: "var(--ink-2, #415056)" }}>{customLabel}</span>
          )}
        </span>
        {/* Rename pencil — custom identities only. Curated / Fishbowl
            names come from the catalog and are corrected there, not here.
            Double-clicking the name does the same thing. */}
        {hasCustom ? (
          <button
            type="button"
            onClick={() => setRenameDraft(customLabel)}
            title={tr("Rename")}
            aria-label="Rename custom ingredient"
            style={{
              fontSize: 13,
              lineHeight: 1,
              color: "var(--teal-700, #1d6c7b)",
              background: "transparent",
              border: "none",
              padding: 0,
              cursor: "pointer",
              opacity: 0.45,
            }}
          >
            ✎
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => {
            setEditing(true);
            setSearch("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setEditing(true);
              setSearch("");
            }
          }}
          style={{
            fontSize: 10.5,
            fontWeight: 700,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: "var(--teal-700, #1d6c7b)",
            background: "transparent",
            border: "none",
            padding: 0,
            cursor: "pointer",
          }}
        >
          {tr("Change")}
        </button>
      </div>
    );
  }

  return (
    <div style={{ position: "relative" }}>
      <input
        type="text"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="Type to search PC-RW products or raw materials…"
        className="pricing__input"
        autoComplete="off"
        autoFocus={!!resolved}
        style={{ width: "100%" }}
      />
      {search.trim().length > 0 && results.length > 0 ? (
        <ul
          className="fe-search-pop"
          style={{
            position: "absolute",
            top: "calc(100% + 2px)",
            left: 0,
            right: 0,
            zIndex: 20,
            margin: 0,
            padding: 0,
            listStyle: "none",
            background: "#fff",
            border: "1px solid var(--line, #e3dcc9)",
            borderRadius: 6,
            boxShadow: "0 4px 12px rgba(15,74,86,0.12)",
            maxHeight: 280,
            overflow: "auto",
          }}
        >
          {/* Custom-add option — always available at the top of the
              results list so the rep can skip the picklist entirely for
              ingredients that aren't in Fishbowl yet. */}
          <li>
            <button
              type="button"
              onClick={() => {
                onPickCustom(search.trim());
                setEditing(false);
                setSearch("");
              }}
              style={{
                display: "block",
                width: "100%",
                textAlign: "left",
                padding: "8px 10px",
                background: "var(--cream-soft, #fbf6ec)",
                border: "none",
                borderBottom: "1px solid var(--line-2, #efe9da)",
                cursor: "pointer",
                fontSize: 12,
                color: "var(--teal-900, #0f4a56)",
                fontWeight: 700,
              }}
              title="Add this text as a custom ingredient (not tied to Fishbowl or raw_materials)"
            >
              + Add &ldquo;{search.trim()}&rdquo; as custom ingredient
            </button>
          </li>
          {results.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                onClick={() => {
                  onPick(r);
                  setEditing(false);
                  setSearch("");
                }}
                style={{
                  display: "block",
                  width: "100%",
                  textAlign: "left",
                  padding: "8px 10px",
                  background: "transparent",
                  border: "none",
                  borderBottom: "1px solid var(--line-2, #efe9da)",
                  cursor: "pointer",
                  fontSize: 12,
                }}
                onMouseEnter={(e) =>
                  (e.currentTarget.style.background = "var(--cream-soft, #fbf6ec)")
                }
                onMouseLeave={(e) =>
                  (e.currentTarget.style.background = "transparent")
                }
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <div>
                    {r.fpCode ? (
                      <code
                        style={{
                          fontWeight: 700,
                          color: "var(--teal-900, #0f4a56)",
                        }}
                      >
                        {r.fpCode}
                      </code>
                    ) : null}
                    <div style={{ color: "var(--ink-2, #415056)", marginTop: 2 }}>
                      {r.name}
                    </div>
                  </div>
                  {r.source === "fishbowl" ? (
                    <span
                      title="From Fishbowl; cost not yet imported to raw_materials"
                      style={{
                        fontSize: 10,
                        fontWeight: 700,
                        letterSpacing: "0.08em",
                        textTransform: "uppercase",
                        color: "var(--ink-3, #8a9498)",
                        border: "1px dashed var(--line, #e3dcc9)",
                        borderRadius: 999,
                        padding: "1px 6px",
                      }}
                    >
                      Fishbowl
                    </span>
                  ) : r.source === "builtin" ? (
                    <span
                      title="Built-in ingredient — always available regardless of Fishbowl/raw_materials"
                      style={{
                        fontSize: 10,
                        fontWeight: 700,
                        letterSpacing: "0.08em",
                        textTransform: "uppercase",
                        color: "var(--teal-700, #1d6c7b)",
                        border: "1px dashed var(--teal-700, #1d6c7b)",
                        borderRadius: 999,
                        padding: "1px 6px",
                      }}
                    >
                      Built-in
                    </span>
                  ) : null}
                </div>
              </button>
            </li>
          ))}
        </ul>
      ) : search.trim().length > 0 ? (
        <div
          className="fe-search-pop"
          style={{
            position: "absolute",
            top: "calc(100% + 2px)",
            left: 0,
            right: 0,
            zIndex: 20,
            background: "#fff",
            border: "1px solid var(--line, #e3dcc9)",
            borderRadius: 6,
            boxShadow: "0 4px 12px rgba(15,74,86,0.12)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "8px 10px",
              fontSize: 11,
              color: "var(--ink-3, #8a9498)",
              borderBottom: "1px solid var(--line-2, #efe9da)",
            }}
          >
            No raw materials matched &ldquo;{search.trim()}&rdquo;.
          </div>
          <button
            type="button"
            onClick={() => {
              onPickCustom(search.trim());
              setEditing(false);
              setSearch("");
            }}
            style={{
              display: "block",
              width: "100%",
              textAlign: "left",
              padding: "8px 10px",
              background: "var(--cream-soft, #fbf6ec)",
              border: "none",
              cursor: "pointer",
              fontSize: 12,
              color: "var(--teal-900, #0f4a56)",
              fontWeight: 700,
            }}
          >
            + Add &ldquo;{search.trim()}&rdquo; as custom ingredient
          </button>
        </div>
      ) : null}
      {row.rawMaterialId || row.rawMaterialFpCode || row.customName ? (
        <button
          type="button"
          onClick={() => {
            onClear();
            setEditing(true);
            setSearch("");
          }}
          style={{
            marginTop: 4,
            background: "transparent",
            border: "none",
            fontSize: 10.5,
            fontWeight: 700,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: "var(--ink-3, #8a9498)",
            cursor: "pointer",
            padding: 0,
          }}
        >
          Clear selection
        </button>
      ) : null}
    </div>
  );
}

// -----------------------------------------------------------------------------
// AuditTimeline — chronological log of every save event for this formula.
// One row per audit entry with author, time, one-line summary, and an
// expandable "what changed" panel with the structured diff.
// -----------------------------------------------------------------------------

function AuditTimeline({
  events,
  loading,
  forceExpanded = false,
}: {
  events: GummyFormulaAuditRecord[];
  loading: boolean;
  forceExpanded?: boolean;
}) {
  // Activity is auxiliary — the audit log is useful when investigating a
  // change but noisy the rest of the time. Collapsed by default; the
  // header is a click target that toggles the events list open.
  // `forceExpanded` mirrors NotesCard: the print pipeline temporarily
  // forces every history event visible without stomping user state.
  const [expandedState, setExpanded] = useState(false);
  const expanded = forceExpanded || expandedState;
  const countLabel = loading
    ? "loading…"
    : events.length === 0
      ? "no events yet"
      : `${events.length} event${events.length === 1 ? "" : "s"}`;

  return (
    <section
      style={{
        marginTop: 24,
        border: "1px solid var(--line, #e3dcc9)",
        borderRadius: 8,
        background: "var(--paper, #fffdf8)",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        onClick={() => setExpanded((s) => !s)}
        aria-expanded={expanded}
        style={{
          width: "100%",
          padding: "10px 14px",
          background: "var(--cream, #f6efe3)",
          borderTop: "none",
          borderLeft: "none",
          borderRight: "none",
          borderBottom: expanded
            ? "1.5px solid var(--teal-700, #1d6c7b)"
            : "none",
          display: "flex",
          alignItems: "center",
          gap: 8,
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <span
          aria-hidden="true"
          style={{
            fontSize: 10,
            color: "var(--teal-900, #0f4a56)",
            transform: expanded ? "rotate(90deg)" : "rotate(0deg)",
            transition: "transform 120ms ease",
            display: "inline-block",
            width: 10,
          }}
        >
          ▶
        </span>
        <span
          style={{
            fontSize: 10.5,
            fontWeight: 700,
            letterSpacing: "0.14em",
            textTransform: "uppercase",
            color: "var(--teal-900, #0f4a56)",
          }}
        >
          Activity
        </span>
        <span
          style={{
            fontSize: 11,
            color: "var(--ink-3, #8a9498)",
          }}
        >
          {countLabel}
        </span>
        <span style={{ flex: 1 }} />
        <span
          style={{
            fontSize: 10.5,
            fontWeight: 700,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: "var(--teal-700, #1d6c7b)",
          }}
        >
          {expanded ? "Hide" : "Show"}
        </span>
      </button>
      {expanded ? (
        events.length === 0 && !loading ? (
          <div
            style={{
              padding: 18,
              fontSize: 12,
              color: "var(--ink-3, #8a9498)",
              textAlign: "center",
            }}
          >
            No changes recorded yet.
          </div>
        ) : (
          <ol style={{ margin: 0, padding: 0, listStyle: "none" }}>
            {events.map((ev) => (
              <AuditRow key={ev.id} event={ev} />
            ))}
          </ol>
        )
      ) : null}
    </section>
  );
}

function AuditRow({ event }: { event: GummyFormulaAuditRecord }) {
  const [expanded, setExpanded] = useState(false);
  const at = new Date(event.at);
  const when = at.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const who = event.byDisplay || event.byEmail || "Unknown";
  const kindLabel = {
    created: "Created",
    identity: "Identity edit",
    // v54: saves cut internal revisions; official numbers come from
    // 'issued' events.
    version: `Saved rev ${event.versionNum ?? "?"}`,
    issued: `Issued v${event.versionNum ?? "?"}`,
  }[event.kind];
  const kindColor = {
    created: "var(--sage-700, #5f8e3a)",
    identity: "var(--teal-500, #3a8d9c)",
    version: "var(--teal-900, #0f4a56)",
    issued: "var(--sage-700, #5f8e3a)",
  }[event.kind];

  const hasDiff = event.kind !== "created";

  return (
    <li
      style={{
        padding: "10px 14px",
        borderTop: "1px solid var(--line-2, #efe9da)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <span
          style={{
            display: "inline-block",
            padding: "1px 8px",
            background: "#fff",
            border: `1px solid ${kindColor}`,
            borderRadius: 999,
            fontSize: 10.5,
            fontWeight: 700,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: kindColor,
            flexShrink: 0,
          }}
        >
          {kindLabel}
        </span>
        <div style={{ flex: 1, minWidth: 240 }}>
          <div style={{ fontSize: 12.5, color: "var(--ink, #1f2a2d)" }}>
            {event.summary}
          </div>
          <div
            style={{
              marginTop: 3,
              fontSize: 11,
              color: "var(--ink-3, #8a9498)",
            }}
          >
            {when} · by <strong>{who}</strong>
          </div>
        </div>
        {hasDiff ? (
          <button
            type="button"
            onClick={() => setExpanded((s) => !s)}
            style={{
              padding: "4px 10px",
              background: "transparent",
              border: "1px solid var(--line, #e3dcc9)",
              borderRadius: 6,
              fontSize: 11,
              fontWeight: 700,
              color: "var(--teal-900, #0f4a56)",
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            {expanded ? "Hide details" : "Details"}
          </button>
        ) : null}
      </div>
      {expanded && hasDiff ? <AuditDiffPanel event={event} /> : null}
    </li>
  );
}

function AuditDiffPanel({ event }: { event: GummyFormulaAuditRecord }) {
  if (event.kind === "identity") {
    const d = event.diff as IdentityDiff;
    if (!d?.changes || d.changes.length === 0) return null;
    return (
      <div
        style={{
          marginTop: 8,
          padding: "8px 12px",
          background: "var(--cream-soft, #fbf6ec)",
          borderRadius: 6,
          fontSize: 12,
        }}
      >
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <tbody>
            {d.changes.map((c, i) => (
              <tr key={i}>
                <td
                  style={{
                    padding: "3px 8px",
                    fontWeight: 700,
                    color: "var(--ink-3, #8a9498)",
                    textTransform: "capitalize",
                    width: 120,
                  }}
                >
                  {c.field}
                </td>
                <td style={{ padding: "3px 8px", color: "var(--ink-2, #415056)" }}>
                  <code style={{ background: "#fff", padding: "1px 6px", borderRadius: 4 }}>
                    {formatDiffValue(c.from)}
                  </code>{" "}
                  →{" "}
                  <code style={{ background: "#fff", padding: "1px 6px", borderRadius: 4 }}>
                    {formatDiffValue(c.to)}
                  </code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  if (event.kind === "version") {
    const d = event.diff as VersionDiff;
    return (
      <div
        style={{
          marginTop: 8,
          padding: "8px 12px",
          background: "var(--cream-soft, #fbf6ec)",
          borderRadius: 6,
          fontSize: 12,
        }}
      >
        {d.paramChanges?.length > 0 ? (
          <>
            <div
              style={{
                fontSize: 10.5,
                fontWeight: 700,
                letterSpacing: "0.1em",
                textTransform: "uppercase",
                color: "var(--ink-3, #8a9498)",
                marginBottom: 4,
              }}
            >
              Batch parameters
            </div>
            <ul style={{ margin: "0 0 8px 20px", padding: 0 }}>
              {d.paramChanges.map((c, i) => (
                <li key={i} style={{ marginBottom: 2 }}>
                  <strong style={{ color: "var(--teal-900, #0f4a56)" }}>{c.field}</strong>:{" "}
                  <code style={{ background: "#fff", padding: "1px 6px", borderRadius: 4 }}>
                    {c.from}
                  </code>{" "}
                  →{" "}
                  <code style={{ background: "#fff", padding: "1px 6px", borderRadius: 4 }}>
                    {c.to}
                  </code>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {d.added?.length > 0 ? (
          <>
            <div
              style={{
                fontSize: 10.5,
                fontWeight: 700,
                letterSpacing: "0.1em",
                textTransform: "uppercase",
                color: "var(--sage-700, #5f8e3a)",
                marginBottom: 4,
              }}
            >
              Added ({d.added.length})
            </div>
            <ul style={{ margin: "0 0 8px 20px", padding: 0 }}>
              {d.added.map((r, i) => (
                <li key={i}>
                  {r.rawMaterialId ? r.rawMaterialId.slice(0, 8) + "…" : "(custom)"} @{" "}
                  {r.pctInFinished}%
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {d.removed?.length > 0 ? (
          <>
            <div
              style={{
                fontSize: 10.5,
                fontWeight: 700,
                letterSpacing: "0.1em",
                textTransform: "uppercase",
                color: "#8b2f2f",
                marginBottom: 4,
              }}
            >
              Removed ({d.removed.length})
            </div>
            <ul style={{ margin: "0 0 8px 20px", padding: 0 }}>
              {d.removed.map((r, i) => (
                <li key={i}>
                  {r.rawMaterialId ? r.rawMaterialId.slice(0, 8) + "…" : "(custom)"} @{" "}
                  {r.pctInFinished}%
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {d.modified?.length > 0 ? (
          <>
            <div
              style={{
                fontSize: 10.5,
                fontWeight: 700,
                letterSpacing: "0.1em",
                textTransform: "uppercase",
                color: "var(--teal-500, #3a8d9c)",
                marginBottom: 4,
              }}
            >
              Modified ({d.modified.length})
            </div>
            <ul style={{ margin: "0 0 8px 20px", padding: 0 }}>
              {d.modified.map((r, i) => (
                <li key={i} style={{ marginBottom: 4 }}>
                  <strong>
                    {r.rawMaterialId ? r.rawMaterialId.slice(0, 8) + "…" : "(custom)"}
                  </strong>
                  <ul style={{ margin: "2px 0 0 16px", padding: 0 }}>
                    {r.changes.map((c, j) => (
                      <li key={j} style={{ fontSize: 11 }}>
                        {String(c.field)}:{" "}
                        <code style={{ background: "#fff", padding: "1px 6px", borderRadius: 4 }}>
                          {formatDiffValue(c.from)}
                        </code>{" "}
                        →{" "}
                        <code style={{ background: "#fff", padding: "1px 6px", borderRadius: 4 }}>
                          {formatDiffValue(c.to)}
                        </code>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
    );
  }
  return null;
}

function formatDiffValue(v: unknown): string {
  if (v === null || v === undefined) return "∅";
  if (v === "") return "(empty)";
  if (typeof v === "boolean") return v ? "true" : "false";
  return String(v);
}

// -----------------------------------------------------------------------------
// NotesCard — free-form user notes attached to a formula. Mirrors the
// AuditTimeline card visually (same border, same heading treatment, same
// expand/collapse chrome) but the payload is a textarea + a list of
// author-attributed notes rather than structured audit rows.
// -----------------------------------------------------------------------------

function NotesCard({
  notes,
  loading,
  draft,
  onDraftChange,
  onSubmit,
  submitting,
  currentUserEmail,
  onEdit,
  onDelete,
  forceExpanded = false,
  hideComposer = false,
}: {
  notes: GummyFormulaNote[];
  loading: boolean;
  draft: string;
  onDraftChange: (v: string) => void;
  onSubmit: () => void;
  submitting: boolean;
  currentUserEmail: string;
  onEdit: (noteId: string, body: string) => Promise<boolean>;
  onDelete: (noteId: string) => Promise<boolean>;
  forceExpanded?: boolean;
  hideComposer?: boolean;
}) {
  const [expandedState, setExpanded] = useState(false);
  // `forceExpanded` overrides the user's collapse state so the print
  // pipeline can render every note without the operator manually opening
  // the card. Doesn't stomp on the state — the card returns to whatever
  // the user left it at once the print flow flips the flag back off.
  const expanded = forceExpanded || expandedState;
  const countLabel = loading
    ? "loading…"
    : notes.length === 0
      ? "no notes yet"
      : `${notes.length} note${notes.length === 1 ? "" : "s"}`;
  const canSubmit = draft.trim().length > 0 && !submitting;

  return (
    <section
      style={{
        marginTop: 24,
        border: "1px solid var(--line, #e3dcc9)",
        borderRadius: 8,
        background: "var(--paper, #fffdf8)",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        onClick={() => setExpanded((s) => !s)}
        aria-expanded={expanded}
        style={{
          width: "100%",
          padding: "10px 14px",
          background: "var(--cream, #f6efe3)",
          borderTop: "none",
          borderLeft: "none",
          borderRight: "none",
          borderBottom: expanded
            ? "1.5px solid var(--teal-700, #1d6c7b)"
            : "none",
          display: "flex",
          alignItems: "center",
          gap: 8,
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <span
          aria-hidden="true"
          style={{
            fontSize: 10,
            color: "var(--teal-900, #0f4a56)",
            transform: expanded ? "rotate(90deg)" : "rotate(0deg)",
            transition: "transform 120ms ease",
            display: "inline-block",
            width: 10,
          }}
        >
          ▶
        </span>
        <span
          style={{
            fontSize: 10.5,
            fontWeight: 700,
            letterSpacing: "0.14em",
            textTransform: "uppercase",
            color: "var(--teal-900, #0f4a56)",
          }}
        >
          Notes
        </span>
        <span
          style={{
            fontSize: 11,
            color: "var(--ink-3, #8a9498)",
          }}
        >
          {countLabel}
        </span>
        <span style={{ flex: 1 }} />
        <span
          style={{
            fontSize: 10.5,
            fontWeight: 700,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: "var(--teal-700, #1d6c7b)",
          }}
        >
          {expanded ? "Hide" : "Show"}
        </span>
      </button>
      {expanded ? (
        <div>
          {/* Compose row — small textarea + submit button. Ctrl/Cmd+Enter
              also submits so keyboard-heavy operators can flow without
              reaching for the mouse. Hidden when hideComposer is true
              (used by the print flow — a printed spec sheet shouldn't
              show an "Add a note…" prompt). */}
          {hideComposer ? null : (
          <div
            style={{
              padding: "12px 14px",
              borderBottom: "1px solid var(--line-2, #efe9da)",
              display: "flex",
              alignItems: "flex-start",
              gap: 10,
            }}
          >
            <textarea
              value={draft}
              onChange={(e) => onDraftChange(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                  e.preventDefault();
                  if (canSubmit) onSubmit();
                }
              }}
              placeholder="Add a note…"
              rows={2}
              className="pricing__input"
              style={{
                flex: 1,
                resize: "vertical",
                fontSize: 13,
                lineHeight: 1.4,
                padding: "6px 8px",
                minHeight: 44,
              }}
              disabled={submitting}
            />
            <button
              type="button"
              onClick={onSubmit}
              disabled={!canSubmit}
              style={{
                padding: "6px 14px",
                background: canSubmit
                  ? "var(--teal-700, #1d6c7b)"
                  : "var(--line, #e3dcc9)",
                color: canSubmit ? "#fff" : "var(--ink-3, #8a9498)",
                border: "none",
                borderRadius: 6,
                fontSize: 11.5,
                fontWeight: 700,
                letterSpacing: "0.06em",
                textTransform: "uppercase",
                cursor: canSubmit ? "pointer" : "not-allowed",
                flexShrink: 0,
                alignSelf: "stretch",
              }}
            >
              {submitting ? "Adding…" : "Add note"}
            </button>
          </div>
          )}

          {/* Notes timeline. Server returns newest first. */}
          {notes.length === 0 && !loading ? (
            <div
              style={{
                padding: 18,
                fontSize: 12,
                color: "var(--ink-3, #8a9498)",
                textAlign: "center",
              }}
            >
              No notes yet.
            </div>
          ) : (
            <ol style={{ margin: 0, padding: 0, listStyle: "none" }}>
              {notes.map((n) => (
                <NoteRow
                  key={n.id}
                  note={n}
                  isAuthor={n.authorEmail === currentUserEmail}
                  onEdit={onEdit}
                  onDelete={onDelete}
                />
              ))}
            </ol>
          )}
        </div>
      ) : null}
    </section>
  );
}

function NoteRow({
  note,
  isAuthor,
  onEdit,
  onDelete,
}: {
  note: GummyFormulaNote;
  isAuthor: boolean;
  onEdit: (noteId: string, body: string) => Promise<boolean>;
  onDelete: (noteId: string) => Promise<boolean>;
}) {
  const at = new Date(note.createdAt);
  const when = at.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const who = note.authorDisplayName || note.authorEmail;

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note.body);
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  async function handleSave() {
    if (!draft.trim() || saving) return;
    setSaving(true);
    const ok = await onEdit(note.id, draft);
    setSaving(false);
    if (ok) {
      setEditing(false);
    }
  }

  async function handleDelete() {
    if (deleting) return;
    setDeleting(true);
    const ok = await onDelete(note.id);
    if (!ok) {
      // Failure — reset so the operator can retry.
      setDeleting(false);
      setConfirmingDelete(false);
    }
    // On success the row unmounts, so no state cleanup needed.
  }

  return (
    <li
      className="fe-note-row"
      style={{
        padding: "10px 14px",
        borderTop: "1px solid var(--line-2, #efe9da)",
      }}
    >
      {editing ? (
        <div>
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                handleSave();
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDraft(note.body);
                setEditing(false);
              }
            }}
            rows={3}
            className="pricing__input"
            style={{
              width: "100%",
              fontSize: 13,
              lineHeight: 1.4,
              padding: "6px 8px",
              resize: "vertical",
            }}
            disabled={saving}
            autoFocus
          />
          <div
            style={{
              marginTop: 6,
              display: "flex",
              gap: 8,
              alignItems: "center",
            }}
          >
            <button
              type="button"
              onClick={handleSave}
              disabled={!draft.trim() || saving}
              style={{
                padding: "4px 12px",
                background:
                  !draft.trim() || saving
                    ? "var(--line, #e3dcc9)"
                    : "var(--teal-700, #1d6c7b)",
                color:
                  !draft.trim() || saving
                    ? "var(--ink-3, #8a9498)"
                    : "#fff",
                border: "none",
                borderRadius: 6,
                fontSize: 11,
                fontWeight: 700,
                letterSpacing: "0.06em",
                textTransform: "uppercase",
                cursor: !draft.trim() || saving ? "not-allowed" : "pointer",
              }}
            >
              {saving ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              onClick={() => {
                setDraft(note.body);
                setEditing(false);
              }}
              disabled={saving}
              style={{
                padding: "4px 10px",
                background: "transparent",
                border: "1px solid var(--line, #e3dcc9)",
                borderRadius: 6,
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: "0.06em",
                textTransform: "uppercase",
                color: "var(--ink-2, #4a5c60)",
                cursor: saving ? "not-allowed" : "pointer",
              }}
            >
              Cancel
            </button>
            <span
              style={{
                marginLeft: "auto",
                fontSize: 10.5,
                color: "var(--ink-3, #8a9498)",
              }}
            >
              Ctrl/⌘+Enter to save, Esc to cancel
            </span>
          </div>
        </div>
      ) : (
        <>
          <div
            style={{
              fontSize: 12.5,
              color: "var(--ink, #1f2a2d)",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
            }}
          >
            {note.body}
          </div>
          <div
            style={{
              marginTop: 4,
              display: "flex",
              alignItems: "center",
              gap: 8,
              fontSize: 11,
              color: "var(--ink-3, #8a9498)",
            }}
          >
            <span>
              — <strong>{who}</strong> · {when}
            </span>
            {isAuthor ? (
              <span
                className="fe-note-row__actions"
                style={{
                  marginLeft: "auto",
                  display: "flex",
                  gap: 6,
                  alignItems: "center",
                }}
              >
                {confirmingDelete ? (
                  <>
                    <span style={{ color: "var(--ink-2, #4a5c60)" }}>
                      Delete this note?
                    </span>
                    <button
                      type="button"
                      onClick={handleDelete}
                      disabled={deleting}
                      style={{
                        padding: "2px 8px",
                        background: "#a13a2a",
                        color: "#fff",
                        border: "none",
                        borderRadius: 4,
                        fontSize: 10.5,
                        fontWeight: 700,
                        letterSpacing: "0.04em",
                        textTransform: "uppercase",
                        cursor: deleting ? "not-allowed" : "pointer",
                      }}
                    >
                      {deleting ? "…" : "Delete"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmingDelete(false)}
                      disabled={deleting}
                      style={{
                        padding: "2px 8px",
                        background: "transparent",
                        color: "var(--ink-2, #4a5c60)",
                        border: "1px solid var(--line, #e3dcc9)",
                        borderRadius: 4,
                        fontSize: 10.5,
                        fontWeight: 600,
                        cursor: deleting ? "not-allowed" : "pointer",
                      }}
                    >
                      Keep
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setDraft(note.body);
                        setEditing(true);
                      }}
                      style={{
                        padding: "1px 6px",
                        background: "transparent",
                        color: "var(--teal-700, #1d6c7b)",
                        border: "none",
                        fontSize: 11,
                        fontWeight: 700,
                        letterSpacing: "0.04em",
                        textTransform: "uppercase",
                        cursor: "pointer",
                      }}
                    >
                      Edit
                    </button>
                    <span aria-hidden="true">·</span>
                    <button
                      type="button"
                      onClick={() => setConfirmingDelete(true)}
                      style={{
                        padding: "1px 6px",
                        background: "transparent",
                        color: "#a13a2a",
                        border: "none",
                        fontSize: 11,
                        fontWeight: 700,
                        letterSpacing: "0.04em",
                        textTransform: "uppercase",
                        cursor: "pointer",
                      }}
                    >
                      Delete
                    </button>
                  </>
                )}
              </span>
            ) : null}
          </div>
        </>
      )}
    </li>
  );
}
