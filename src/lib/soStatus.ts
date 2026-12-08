import type { makeT } from "@/lib/i18n/dict";

// Fishbowl status names, in the reader's language.
//
// The mirror stores Fishbowl's own English strings ("Issued", "In Progress",
// …) because that is what Fishbowl has. Every surface that shows one has to
// map it, and for a while only the Orders board did -- so a Spanish SO page
// read "Issued" under the label "ESTADO", which is the kind of half-translated
// page that makes a reader distrust the rest of it.
//
// Lives in src/lib rather than beside the board that first needed it: three
// pages show a status now (the board, the SO page, and the work-order and
// purchase-order strips on it), and a copy per page is how they drift.
//
// Unknown statuses fall back to the raw string. Fishbowl can add one, and a
// status shown in English beats a status shown as blank.
export function translateStatus(
  status: string | null | undefined,
  t: ReturnType<typeof makeT>,
): string {
  if (!status) return "";
  const map: Record<string, string> = {
    "estimate": t("statusEstimate"),
    "issued": t("statusIssued"),
    "in progress": t("statusInProgress"),
    "fulfilled": t("statusFulfilled"),
    "in process": t("statusInProcess"),
    "unfulfilled": t("statusUnfulfilled"),
    "partial": t("statusPartial"),
    "closed short": t("statusClosedShort"),
    "void": t("statusVoid"),
    "cancelled": t("statusCancelled"),
    "canceled": t("statusCancelled"),
  };
  return map[status.trim().toLowerCase()] ?? status;
}
