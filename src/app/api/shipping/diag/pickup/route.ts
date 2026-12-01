// TEMPORARY: admin-only. Tries Pickup Availability request shapes against
// live FedEx and returns each reply, to find the one FedEx accepts. Read-only
// at FedEx (availability books nothing). Delete once pickups work.
import { NextResponse } from "next/server";
import { shipGate } from "@/app/shipping/_lib/gate";
import { fedexDiagPost } from "@/app/shipping/_lib/fedex";
import { SHIPPER } from "@/app/shipping/_lib/shipper";

export const dynamic = "force-dynamic";

export async function GET() {
  const g = await shipGate();
  if (!g.ok || !g.admin) return NextResponse.json({ error: "admin only" }, { status: 403 });
  const acct = process.env.FEDEX_ACCOUNT_NUMBER ?? "";
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const zip = { postalCode: SHIPPER.postalCode, countryCode: "US" };
  const full = { streetLines: SHIPPER.streetLines, city: SHIPPER.city, stateOrProvinceCode: SHIPPER.stateProvince, ...zip };
  const variants: Record<string, unknown> = {
    g_min: { pickupAddress: zip, pickupRequestType: ["FUTURE_DAY"], carriers: ["FDXG"], countryRelationship: "DOMESTIC" },
    g_acct: { associatedAccountNumber: { value: acct }, pickupAddress: zip, pickupRequestType: ["FUTURE_DAY"], carriers: ["FDXG"], countryRelationship: "DOMESTIC" },
    g_full_date: { pickupAddress: full, dispatchDate: today, pickupRequestType: ["FUTURE_DAY"], carriers: ["FDXG"], countryRelationship: "DOMESTIC" },
    e_min_same: { pickupAddress: zip, pickupRequestType: ["SAME_DAY"], carriers: ["FDXE"], countryRelationship: "DOMESTIC" },
    e_full_same: { pickupAddress: full, dispatchDate: today, packageReadyTime: "12:00:00", customerCloseTime: "17:00:00", pickupRequestType: ["SAME_DAY"], carriers: ["FDXE"], countryRelationship: "DOMESTIC" },
    e_acct_type: { associatedAccountNumber: { value: acct }, associatedAccountNumberType: "FEDEX_EXPRESS", pickupAddress: full, dispatchDate: today, packageReadyTime: "12:00:00", customerCloseTime: "17:00:00", pickupRequestType: ["SAME_DAY"], carriers: ["FDXE"], countryRelationship: "DOMESTIC", pickupType: "ON_CALL" },
  };
  const out: Record<string, unknown> = {};
  for (const [k, body] of Object.entries(variants)) {
    const r = await fedexDiagPost("/pickup/v1/pickups/availabilities", body);
    out[k] = r.ok ? r.json?.output ?? r.json : r;
  }
  return NextResponse.json(out);
}
