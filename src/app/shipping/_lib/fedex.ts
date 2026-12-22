// FedEx REST client: OAuth, address validation, rates, create, cancel.
// Server only. Raw fetch, like the rest of this repo.
//
// The live gate: SHIPPING_LIVE=1 selects https://apis.fedex.com; anything else
// uses the sandbox. FedEx issues separate credentials for each, so going live
// is: put the production FEDEX_CLIENT_ID / FEDEX_CLIENT_SECRET in Vercel and
// set SHIPPING_LIVE=1. Nothing else about the code path changes.
//
// Verified against developer.fedex.com 2026-11-04: OAuth client_credentials
// (form-encoded, token ~3600 s), POST /rate/v1/rates/quotes with the total at
// output.rateReplyDetails[].ratedShipmentDetails[].totalNetCharge,
// POST /ship/v1/shipments, PUT /ship/v1/shipments/cancel,
// POST /address/v1/addresses/resolve, and "no non-ASCII in Create Shipment".
// NOT verified from FedEx's pages (behind their interactive reference): the
// label spec enum values and the create-shipment response paths. Those are
// read defensively below and must be confirmed on the first sandbox run --
// see claude/shipping.md.

import "server-only";
import type { Draft, DraftRecipient, DraftPackage } from "./draft";
import { CUSTOMS_ITEMS, splitValue, type Customs } from "./customs";
import { SHIPPER } from "./shipper";

export const LIVE = process.env.SHIPPING_LIVE === "1";
export const ENVIRONMENT: "live" | "sandbox" = LIVE ? "live" : "sandbox";
const BASE = LIVE ? "https://apis.fedex.com" : "https://apis-sandbox.fedex.com";

export type FedexError = { ok: false; error: string; detail?: string };

/** Where calls go and with which keys. Normally the app's own (live or test, per SHIPPING_LIVE). */
export type Conn = { base: string; id: string; secret: string; account: string };

function creds(): Conn | null {
  const id = process.env.FEDEX_CLIENT_ID;
  const secret = process.env.FEDEX_CLIENT_SECRET;
  const account = process.env.FEDEX_ACCOUNT_NUMBER;
  if (!id || !secret || !account) return null;
  return { base: BASE, id, secret, account };
}

/**
 * FedEx's test environment, for making label-validation samples while the app
 * itself runs live (FedEx certifies each label format from test labels).
 * Set FEDEX_SANDBOX_CLIENT_ID / _SECRET / _ACCOUNT in Vercel to use it.
 */
export function sandboxConn(): Conn | null {
  const id = process.env.FEDEX_SANDBOX_CLIENT_ID;
  const secret = process.env.FEDEX_SANDBOX_CLIENT_SECRET;
  const account = process.env.FEDEX_SANDBOX_ACCOUNT;
  if (!id || !secret || !account) return null;
  return { base: "https://apis-sandbox.fedex.com", id, secret, account };
}

// ---------------------------------------------------------------- label stock
//
// LETTER: PAPER_85X11_TOP_HALF_LABEL, laser printer (certified 2026-11-13).
// 4X6: the Zebra ZP 505 thermal printer, via the print queue. FedEx requires
// thermal labels as ZPLII (PDF is for laser only), on our actual stock:
// 4x6.75 fanfold with a 0.75 in doc tab that feeds first (part 156148-434),
// so FedEx's own ZPL places the label below the tab. The Pi prints it raw.
// Domestic labels switch to 4X6 when SHIPPING_LABEL_STOCK=4X6 -- set it only
// after FedEx approves the thermal samples (domestic approved 2026-12-22,
// case 27898216). International labels go on the Zebra only with
// SHIPPING_LABEL_STOCK_INTL=4X6, after FedEx approves international thermal
// samples; their commercial invoice is always the app's letter-paper one.
export type LabelStock = "LETTER" | "4X6";
export function labelStockFor(international: boolean): LabelStock {
  const on = international ? process.env.SHIPPING_LABEL_STOCK_INTL : process.env.SHIPPING_LABEL_STOCK;
  return on === "4X6" ? "4X6" : "LETTER";
}
const STOCK_TYPE: Record<LabelStock, string> = { LETTER: "PAPER_85X11_TOP_HALF_LABEL", "4X6": "STOCK_4X675_LEADING_DOC_TAB" };
const IMAGE_TYPE: Record<LabelStock, string> = { LETTER: "PDF", "4X6": "ZPLII" };
/** Stored label file for a stock: extension + content type. */
export const LABEL_FILE: Record<LabelStock, { ext: string; contentType: string }> = {
  LETTER: { ext: "pdf", contentType: "application/pdf" },
  "4X6": { ext: "zpl", contentType: "text/plain" },
};

export function fedexConfigured(): { ok: boolean; missing: string[] } {
  const missing = ["FEDEX_CLIENT_ID", "FEDEX_CLIENT_SECRET", "FEDEX_ACCOUNT_NUMBER"].filter(
    (k) => !process.env[k],
  );
  if (!SHIPPER.streetLines.length) missing.push("shipper address (src/app/shipping/_lib/shipper.ts)");
  return { ok: missing.length === 0, missing };
}

// One token per warm function instance and key, refreshed a minute early.
const tokens = new Map<string, { value: string; until: number }>();

async function getToken(conn?: Conn): Promise<string | FedexError> {
  const c = conn ?? creds();
  if (!c) return { ok: false, error: "fedex_not_configured" };
  const key = `${c.base}|${c.id}`;
  const hit = tokens.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  const res = await fetch(`${c.base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: c.id, client_secret: c.secret }),
    cache: "no-store",
  }).catch(() => null);
  if (!res) return { ok: false, error: "fedex_unreachable" };
  const j = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
  if (!res.ok || !j.access_token) return { ok: false, error: `fedex_auth_${res.status}` };
  tokens.set(key, { value: j.access_token, until: Date.now() + ((j.expires_in ?? 3600) - 60) * 1000 });
  return j.access_token;
}

async function call(method: "POST" | "PUT", path: string, body: unknown, conn?: Conn): Promise<{ ok: true; json: any } | FedexError> {
  const t = await getToken(conn);
  if (typeof t !== "string") return t;
  const res = await fetch(`${(conn ?? creds())?.base ?? BASE}${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${t}`, "x-locale": "en_US" },
    body: JSON.stringify(body),
    cache: "no-store",
  }).catch(() => null);
  if (!res) return { ok: false, error: "fedex_unreachable" };
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errs = Array.isArray(json?.errors) ? json.errors : [];
    // 422s name the offending field in parameterList; keep it so the error says which.
    const detail = errs
      .map((e: any) => {
        const params = Array.isArray(e.parameterList)
          ? e.parameterList.map((x: any) => `${x?.key ?? ""}${x?.value != null ? `=${x.value}` : ""}`).filter(Boolean).join(",")
          : "";
        return `${e.code ?? ""} ${e.message ?? ""}${params ? ` [${params}]` : ""}`.trim();
      })
      .join("; ");
    return { ok: false, error: `fedex_${res.status}`, detail: detail.slice(0, 500) || undefined };
  }
  return { ok: true, json };
}

// FedEx rejects non-ASCII in Create Shipment. The address book keeps the real
// spelling ("María Núñez"); only what is sent is folded ("Maria Nunez").
export function ascii(s: string | null | undefined): string {
  if (!s) return "";
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ß/g, "ss")
    .replace(/[æÆ]/g, "ae")
    .replace(/[øØ]/g, "o")
    .replace(/[^\x20-\x7E]/g, "")
    .trim();
}

function fxAddress(r: Pick<DraftRecipient, "streetLines" | "city" | "stateProvince" | "postalCode" | "countryCode">) {
  return {
    streetLines: r.streetLines.map(ascii).filter(Boolean),
    city: ascii(r.city),
    ...(r.stateProvince ? { stateOrProvinceCode: ascii(r.stateProvince) } : {}),
    ...(r.postalCode ? { postalCode: ascii(r.postalCode) } : {}),
    countryCode: r.countryCode,
  };
}

function fxPackages(pkgs: DraftPackage[]) {
  return pkgs.map((p, i) => ({
    sequenceNumber: i + 1,
    weight: { units: "LB", value: Math.max(0.1, Math.round(p.weightLb * 10) / 10) },
    ...(p.lengthIn && p.widthIn && p.heightIn
      ? {
          dimensions: {
            length: Math.ceil(p.lengthIn),
            width: Math.ceil(p.widthIn),
            height: Math.ceil(p.heightIn),
            units: "IN",
          },
        }
      : {}),
  }));
}

const shipperBlock = () => ({
  contact: {
    personName: ascii(SHIPPER.contactName),
    companyName: ascii(SHIPPER.company),
    phoneNumber: SHIPPER.phone.replace(/\D/g, ""),
  },
  address: fxAddress(SHIPPER),
});

/** The other party as a FedEx contact + address (the shipper on an inbound label). */
const partyBlock = (r: DraftRecipient) => ({
  contact: {
    personName: ascii(r.contactName ?? r.company),
    ...(r.company ? { companyName: ascii(r.company) } : {}),
    phoneNumber: (r.phone ?? "").replace(/[^\d+]/g, ""),
    ...(r.email ? { emailAddress: r.email } : {}),
  },
  address: fxAddress(r),
});

// ---------------------------------------------------------------- validate

export type Validated = {
  ok: true;
  resolved: boolean;
  classification: string | null;
  residential: boolean | null;
  suggestion: { streetLines: string[]; city: string; stateProvince: string | null; postalCode: string | null; countryCode: string } | null;
  notes: string[];
};

export async function validateAddress(
  r: Pick<DraftRecipient, "streetLines" | "city" | "stateProvince" | "postalCode" | "countryCode">,
): Promise<Validated | FedexError> {
  const out = await call("POST", "/address/v1/addresses/resolve", {
    addressesToValidate: [{ address: fxAddress(r) }],
  });
  if (!out.ok) return out;
  const a = out.json?.output?.resolvedAddresses?.[0];
  if (!a) return { ok: true, resolved: false, classification: null, residential: null, suggestion: null, notes: ["no_result"] };
  const attr = (a.attributes ?? {}) as Record<string, unknown>;
  const yes = (k: string) => attr[k] === true || attr[k] === "true";
  const resolved = yes("Resolved") && !yes("InterpolatedStreetAddress") && (r.countryCode !== "US" || yes("DPV"));
  const classification = typeof a.classification === "string" ? a.classification : null;
  const lines = Array.isArray(a.streetLinesToken) ? a.streetLinesToken : Array.isArray(a.streetLines) ? a.streetLines : [];
  const notes = Array.isArray(a.customerMessages) ? a.customerMessages.map((m: any) => String(m?.code ?? m)) : [];
  return {
    ok: true,
    resolved,
    classification,
    residential: classification === "RESIDENTIAL" ? true : classification === "BUSINESS" ? false : null,
    suggestion: lines.length
      ? {
          streetLines: lines.map(String),
          city: String(a.city ?? r.city),
          stateProvince: a.stateOrProvinceCode ? String(a.stateOrProvinceCode) : r.stateProvince,
          postalCode: a.postalCode ? String(a.postalCode) : r.postalCode,
          countryCode: String(a.countryCode ?? r.countryCode),
        }
      : null,
    notes,
  };
}

// ---------------------------------------------------------------- customs

/**
 * The customsClearanceDetail block. Duties are billed to PharmaCenter
 * (SENDER), origin is the US, purpose is a sample, and the shipment's one
 * declared value is spread across the lines in whole cents.
 */
// US export paperwork (EEI). Under $2,500 per HS line no EEI is filed; the
// shipment must instead CITE the Foreign Trade Regulations exemption. Live
// FedEx refused a China shipment on 2026-11-17 without one ("SHIPMENTVALIDATION
// .EEIEDIT.ERROR The FTR Exemption or AES Citation you provided is not valid
// for EEI"); the sandbox had filled "NO EEI 30.37(a)" in by itself. So we
// state it: 30.37(a) = low value; Canada has its own, 30.36. The app refuses
// anything over $2,500 (customs.ts), so a filed EEI never applies here.
function eeiExemption(countryCode: string): string {
  return countryCode === "CA" ? "30.36" : "30.37(a)";
}

function fxCustoms(c: Customs, packages: DraftPackage[], countryCode: string) {
  const total = Math.max(0.01, c.declaredValue);
  const money = (amount: number) => ({ amount, currency: "USD" });
  const totalLb = packages.reduce((a, p) => a + p.weightLb, 0) || 1;
  const lines = c.documentsOnly
    ? [{ description: "Business documents", quantity: 1, weight: totalLb, hs: null as string | null }]
    : c.lines.map((l, i, all) => ({
        description: ascii(CUSTOMS_ITEMS[l.item].description).slice(0, 450),
        quantity: l.quantity,
        weight: Math.max(0.1, Math.round((totalLb / all.length) * 10) / 10),
        hs: CUSTOMS_ITEMS[l.item].hs as string | null,
      }));
  const values = splitValue(total, lines.length);
  return {
    dutiesPayment: { paymentType: "SENDER" },
    isDocumentOnly: c.documentsOnly,
    commercialInvoice: { shipmentPurpose: "SAMPLE" },
    exportDetail: { exportComplianceStatement: eeiExemption(countryCode) },
    totalCustomsValue: money(total),
    commodities: lines.map((l, i) => ({
      description: l.description,
      countryOfManufacture: "US",
      quantity: l.quantity,
      quantityUnits: "PCS",
      numberOfPieces: 1,
      unitPrice: money(Math.round((values[i] / l.quantity) * 10000) / 10000),
      customsValue: money(values[i]),
      weight: { units: "LB", value: l.weight },
      ...(l.hs ? { harmonizedCode: l.hs } : {}),
    })),
  };
}

// The ship date FedEx is told. Ground and Home Delivery do not move on a
// weekend, and FedEx answers a Saturday/Sunday Ground request with
// "REQUESTEDSHIPMENT.SERVICETYPE.REQUIRED -- Service type is missing or
// invalid" (first seen live 2026-11-14, a Saturday). So a label made on a
// weekend is dated the next Monday -- it is dropped off then anyway. Rates are
// asked for the same date so the quote and the label agree. Express Saturday
// pickups are not something PharmaCenter does.
export function shipDate(now = new Date()): string {
  const et = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const dow = et.getDay(); // 0 Sun .. 6 Sat
  const add = dow === 6 ? 2 : dow === 0 ? 1 : 0;
  et.setDate(et.getDate() + add);
  const y = et.getFullYear();
  const m = String(et.getMonth() + 1).padStart(2, "0");
  const d = String(et.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// ---------------------------------------------------------------- rate

export type Rate = { serviceType: string; serviceName: string | null; cost: number; currency: string; transitDays: string | null };

export async function getRates(
  d: Pick<Draft, "recipient" | "packages"> & { serviceType?: string | null; customs?: Customs | null; inbound?: boolean },
): Promise<{ ok: true; rates: Rate[] } | FedexError> {
  const c = creds();
  if (!c) return { ok: false, error: "fedex_not_configured" };
  const out = await call("POST", "/rate/v1/rates/quotes", {
    accountNumber: { value: c.account },
    requestedShipment: {
      // Inbound: the other party ships TO PharmaCenter on PharmaCenter's account.
      ...(d.inbound
        ? {
            shipper: { address: fxAddress(d.recipient) },
            recipient: { address: { ...fxAddress(SHIPPER), residential: false } },
          }
        : {
            shipper: { address: fxAddress(SHIPPER) },
            recipient: { address: { ...fxAddress(d.recipient), residential: d.recipient.residential === true } },
          }),
      pickupType: "DROPOFF_AT_FEDEX_LOCATION",
      shipDateStamp: shipDate(),
      ...(d.serviceType ? { serviceType: d.serviceType } : {}),
      rateRequestType: ["ACCOUNT"],
      // International rates can come back in the destination's currency (a
      // Mexico quote arrived in EUR on 2026-11-07). Ask for dollars.
      preferredCurrency: "USD",
      ...(d.customs ? { customsClearanceDetail: fxCustoms(d.customs, d.packages, d.recipient.countryCode) } : {}),
      requestedPackageLineItems: fxPackages(d.packages),
    },
  });
  if (!out.ok) return out;
  const rows = Array.isArray(out.json?.output?.rateReplyDetails) ? out.json.output.rateReplyDetails : [];
  const rates: Rate[] = [];
  for (const r of rows) {
    const details = Array.isArray(r.ratedShipmentDetails) ? r.ratedShipmentDetails : [];
    // Prefer the account rate in USD, then any USD rate, then the account
    // rate, then whatever came first. The $150 rule is in dollars, so a
    // non-USD rate is flagged and treated as needing approval.
    const usd = (x: any) => String(x?.currency ?? "").toUpperCase() === "USD";
    const pick =
      details.find((x: any) => x.rateType === "ACCOUNT" && usd(x)) ??
      details.find(usd) ??
      details.find((x: any) => x.rateType === "ACCOUNT") ??
      details[0];
    const cost = Number(pick?.totalNetCharge);
    if (!Number.isFinite(cost)) continue;
    rates.push({
      serviceType: String(r.serviceType),
      serviceName: r.serviceName ? String(r.serviceName) : null,
      cost,
      currency: String(pick?.currency ?? "USD"),
      transitDays: r.commit?.transitDays?.description
        ? String(r.commit.transitDays.description)
        : r.operationalDetail?.transitTime
          ? String(r.operationalDetail.transitTime)
          : null,
    });
  }
  rates.sort((a, b) => a.cost - b.cost);
  return { ok: true, rates };
}

// ---------------------------------------------------------------- ship

export type Created = {
  ok: true;
  trackingNumber: string;
  labelPdf: Buffer;
  /** The FedEx-generated commercial invoice, international only. */
  invoicePdf: Buffer | null;
  netCharge: number | null;
  raw: unknown;
};

export async function createShipment(
  d: Draft,
  opts: { stock?: LabelStock; conn?: Conn } = {},
): Promise<Created | FedexError> {
  const c = opts.conn ?? creds();
  const stock = opts.stock ?? "LETTER";
  if (!c) return { ok: false, error: "fedex_not_configured" };
  const r = d.recipient;
  const specials: string[] = [];
  if (d.saturdayDelivery) specials.push("SATURDAY_DELIVERY");
  const out = await call("POST", "/ship/v1/shipments", {
    labelResponseOptions: "LABEL",
    accountNumber: { value: c.account },
    requestedShipment: {
      // Inbound (d.inbound): the other party is the shipper and PharmaCenter
      // the recipient; still billed to PharmaCenter's account (SENDER = the
      // accountNumber above, as fedex.com's "bill my account" does).
      shipper: d.inbound ? partyBlock(r) : shipperBlock(),
      recipients: d.inbound ? [{ ...shipperBlock(), address: { ...fxAddress(SHIPPER), residential: false } }] : [
        {
          contact: {
            personName: ascii(r.contactName ?? r.company),
            ...(r.company ? { companyName: ascii(r.company) } : {}),
            phoneNumber: (r.phone ?? "").replace(/[^\d+]/g, ""),
            ...(r.email ? { emailAddress: r.email } : {}),
          },
          address: { ...fxAddress(r), residential: r.residential === true },
          ...(d.customs?.recipientTaxId
            ? { tins: [{ number: ascii(d.customs.recipientTaxId), tinType: "BUSINESS_NATIONAL" }] }
            : {}),
        },
      ],
      shipDatestamp: shipDate(),
      serviceType: d.serviceType,
      packagingType: "YOUR_PACKAGING",
      pickupType: "DROPOFF_AT_FEDEX_LOCATION",
      shippingChargesPayment:
        d.payer === "recipient"
          ? { paymentType: "RECIPIENT", payor: { responsibleParty: { accountNumber: { value: d.payerAccount } } } }
          : { paymentType: "SENDER" },
      ...(specials.length ? { shipmentSpecialServices: { specialServiceTypes: specials } } : {}),
      labelSpecification: {
        imageType: IMAGE_TYPE[stock],
        labelStockType: STOCK_TYPE[stock],
      },
      ...(d.customs
        ? {
            customsClearanceDetail: fxCustoms(d.customs, d.packages, d.recipient.countryCode),
            shippingDocumentSpecification: {
              shippingDocumentTypes: ["COMMERCIAL_INVOICE"],
              commercialInvoiceDetail: { documentFormat: { stockType: "PAPER_LETTER", docType: "PDF" } },
            },
          }
        : {}),
      requestedPackageLineItems: fxPackages(d.packages).map((p) => ({
        ...p,
        ...(d.signatureRequired
          ? { packageSpecialServices: { specialServiceTypes: ["SIGNATURE_OPTION"], signatureOptionType: "DIRECT" } }
          : {}),
        customerReferences: [{ customerReferenceType: "CUSTOMER_REFERENCE", value: ascii(d.soNumber ? `SO ${d.soNumber}` : d.purpose).slice(0, 30) }],
      })),
    },
  }, opts.conn);
  if (!out.ok) return out;
  // Read defensively: confirm these paths on the first sandbox run.
  const ts = out.json?.output?.transactionShipments?.[0];
  const piece = ts?.pieceResponses?.[0];
  const doc =
    (Array.isArray(piece?.packageDocuments) ? piece.packageDocuments : []).find((x: any) => x?.encodedLabel) ??
    (Array.isArray(ts?.shipmentDocuments) ? ts.shipmentDocuments : []).find((x: any) => x?.encodedLabel);
  const tracking = String(ts?.masterTrackingNumber ?? piece?.trackingNumber ?? "");
  if (!tracking || !doc?.encodedLabel) {
    return { ok: false, error: "fedex_unexpected_response", detail: JSON.stringify(out.json).slice(0, 500) };
  }
  // The commercial invoice usually comes back among the shipment documents,
  // but look everywhere FedEx returns documents: an Ecuador shipment on
  // 2026-11-07 came back without one where the Mexico ones had it.
  const shipDocs = Array.isArray(ts?.shipmentDocuments) ? ts.shipmentDocuments : [];
  const pieceDocs = (Array.isArray(ts?.pieceResponses) ? ts.pieceResponses : []).flatMap((p: any) =>
    Array.isArray(p?.packageDocuments) ? p.packageDocuments : [],
  );
  const allDocs = [...shipDocs, ...pieceDocs];
  const kind = (x: any) => String(x?.contentType ?? x?.docType ?? x?.type ?? "");
  const inv = allDocs.find((x: any) => /INVOICE/i.test(kind(x)) && x?.encodedLabel);
  const docTypes = allDocs.map((x: any) => `${kind(x) || "?"}${x?.encodedLabel ? "" : "(no data)"}`);
  const net = Number(
    ts?.completedShipmentDetail?.shipmentRating?.shipmentRateDetails?.[0]?.totalNetCharge ??
      piece?.netChargeAmount,
  );
  // Thermal: FedEx may return more than one label document (an international
  // label plus its copies); one ZPL file holds them all, printed in order.
  const labelDocs =
    stock === "4X6"
      ? pieceDocs.filter((x: any) => x?.encodedLabel && !/INVOICE/i.test(kind(x)))
      : [];
  const labelBuf =
    labelDocs.length > 1
      ? Buffer.concat(labelDocs.map((x: any) => Buffer.from(String(x.encodedLabel), "base64")))
      : Buffer.from(String(doc.encodedLabel), "base64");
  return {
    ok: true,
    trackingNumber: tracking,
    labelPdf: labelBuf,
    invoicePdf: inv ? Buffer.from(String(inv.encodedLabel), "base64") : null,
    netCharge: Number.isFinite(net) ? net : null,
    raw: {
      serviceType: ts?.serviceType,
      shipDatestamp: ts?.shipDatestamp,
      alerts: ts?.alerts ?? out.json?.output?.alerts,
      documents: docTypes,
    },
  };
}

export async function cancelShipment(trackingNumber: string): Promise<{ ok: true; cancelled: boolean; message: string | null } | FedexError> {
  const c = creds();
  if (!c) return { ok: false, error: "fedex_not_configured" };
  const out = await call("PUT", "/ship/v1/shipments/cancel", {
    accountNumber: { value: c.account },
    trackingNumber,
    deletionControl: "DELETE_ALL_PACKAGES",
  });
  if (!out.ok) return out;
  const o = out.json?.output ?? {};
  return {
    ok: true,
    cancelled: o.cancelledShipment === true || o.cancelledShipment === "true",
    message: o.message ? String(o.message) : null,
  };
}

// ---------------------------------------------------------------- pickup
//
// Pickup API v1 (developer.fedex.com Pickup-Resource.json, read 2026-12-01):
// POST /pickup/v1/pickups/availabilities, POST /pickup/v1/pickups,
// PUT /pickup/v1/pickups/cancel. Times are LOCAL to the pickup ZIP, no zone:
// readyDateTimestamp "YYYY-MM-DDTHH:MM:SS", customerCloseTime "HH:MM:SS".
// Express and Ground are separate pickups (carrierCode FDXE / FDXG). Express:
// today or the next business day. Ground: the next business day onward,
// cancellable only 24 h after booking. FedEx asks for one pickup per carrier
// per day, so the app reuses one already booked (see pickupActions.ts).

export type PickupCarrier = "FDXE" | "FDXG";

export function pickupCarrier(serviceType: string | null | undefined): PickupCarrier {
  return /GROUND|HOME_DELIVERY/.test(serviceType ?? "") ? "FDXG" : "FDXE";
}

export type PickupOption = {
  date: string; // YYYY-MM-DD
  sameDay: boolean;
  cutOff: string | null; // latest ready time FedEx accepts, HH:MM:SS
  accessMinutes: number | null; // the driver needs this long between ready and close
  readyDefault: string | null;
  latestDefault: string | null;
  readyOptions: string[];
  latestOptions: string[];
};

function pickupAddress() {
  return {
    streetLines: SHIPPER.streetLines.map((l) => ascii(l)),
    city: SHIPPER.city,
    stateOrProvinceCode: SHIPPER.stateProvince,
    postalCode: SHIPPER.postalCode,
    countryCode: SHIPPER.countryCode,
  };
}

/** Today in Davie (YYYY-MM-DD). */
export function todayET(now = new Date()): string {
  return now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

const hms = (v: unknown): string | null => {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(v ?? ""));
  return m ? `${m[1].padStart(2, "0")}:${m[2]}:${m[3] ?? "00"}` : null;
};

export async function pickupAvailability(
  carrier: PickupCarrier,
  international: boolean,
): Promise<{ ok: true; options: PickupOption[] } | FedexError> {
  const c = creds();
  if (!c) return { ok: false, error: "fedex_not_configured" };
  // Verified live 2026-12-01 (diag route): the ZIP + country form works and
  // the reply lists today and the next two business days. Adding
  // associatedAccountNumber makes FedEx answer 422 INVALID.INPUT.EXCEPTION, so
  // it is left out. Ground offers same-day too (cutoff 2 PM, 5 h access).
  const replies = [
    await call("POST", "/pickup/v1/pickups/availabilities", {
      pickupAddress: { postalCode: SHIPPER.postalCode, countryCode: SHIPPER.countryCode },
      pickupRequestType: [carrier === "FDXE" ? "SAME_DAY" : "FUTURE_DAY"],
      carriers: [carrier],
      countryRelationship: international ? "INTERNATIONAL" : "DOMESTIC",
    }),
  ];
  if (replies.every((r) => !r.ok)) return replies[0] as FedexError;
  const rows = replies.flatMap((r) => (r.ok && Array.isArray(r.json?.output?.options) ? r.json.output.options : []));
  const options: PickupOption[] = [];
  for (const o of rows) {
    if (o?.available === false || o?.available === "false") continue;
    if (o?.carrier && o.carrier !== carrier) continue;
    const date = String(o?.pickupDate ?? "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || options.some((x) => x.date === date)) continue;
    const at = o?.accessTime ?? {};
    const mins = Number(at.hours ?? 0) * 60 + Number(at.minutes ?? 0);
    options.push({
      date,
      sameDay: o?.scheduleDay === "SAME_DAY" || date === todayET(),
      cutOff: hms(o?.cutOffTime),
      accessMinutes: Number.isFinite(mins) && mins > 0 ? mins : null,
      readyDefault: hms(o?.defaultReadyTime),
      latestDefault: hms(Array.isArray(o?.defaultLatestTimeOptions) ? o.defaultLatestTimeOptions[0] : o?.defaultLatestTimeOptions),
      readyOptions: (Array.isArray(o?.readyTimeOptions) ? o.readyTimeOptions : []).map(hms).filter(Boolean) as string[],
      latestOptions: (Array.isArray(o?.latestTimeOptions) ? o.latestTimeOptions : []).map(hms).filter(Boolean) as string[],
    });
  }
  options.sort((a, b) => a.date.localeCompare(b.date));
  return { ok: true, options };
}

export async function createPickup(p: {
  carrier: PickupCarrier;
  date: string;
  readyTime: string; // HH:MM:SS local
  closeTime: string; // HH:MM:SS local
  packageCount: number;
  weightLb: number;
  international: boolean;
  contactName: string;
  remarks: string | null;
}): Promise<{ ok: true; code: string; location: string | null } | FedexError> {
  const c = creds();
  if (!c) return { ok: false, error: "fedex_not_configured" };
  const out = await call("POST", "/pickup/v1/pickups", {
    associatedAccountNumber: { value: c.account },
    originDetail: {
      pickupLocation: {
        contact: { companyName: SHIPPER.company, personName: ascii(p.contactName).slice(0, 35) || SHIPPER.contactName, phoneNumber: SHIPPER.phone },
        address: pickupAddress(),
      },
      readyDateTimestamp: `${p.date}T${p.readyTime}`,
      customerCloseTime: p.closeTime,
      pickupDateType: p.date === todayET() ? "SAME_DAY" : "FUTURE_DAY",
      packageLocation: "FRONT",
    },
    totalWeight: { units: "LB", value: Math.max(1, Math.ceil(p.weightLb)) },
    packageCount: Math.max(1, p.packageCount),
    carrierCode: p.carrier,
    countryRelationships: p.international ? "INTERNATIONAL" : "DOMESTIC",
    ...(p.remarks ? { remarks: ascii(p.remarks).slice(0, 60) } : {}),
  });
  if (!out.ok) return out;
  const o = out.json?.output ?? {};
  const code = o.pickupConfirmationCode ? String(o.pickupConfirmationCode) : "";
  if (!code) return { ok: false, error: "fedex_unexpected_response", detail: JSON.stringify(out.json).slice(0, 500) };
  return { ok: true, code, location: o.location ? String(o.location) : null };
}

export async function cancelPickup(p: {
  carrier: PickupCarrier;
  code: string;
  date: string;
  location: string | null;
}): Promise<{ ok: true; message: string | null } | FedexError> {
  const c = creds();
  if (!c) return { ok: false, error: "fedex_not_configured" };
  const out = await call("PUT", "/pickup/v1/pickups/cancel", {
    associatedAccountNumber: { value: c.account },
    pickupConfirmationCode: p.code,
    carrierCode: p.carrier,
    scheduledDate: p.date,
    ...(p.carrier === "FDXE" && p.location ? { location: p.location } : {}),
  });
  if (!out.ok) return out;
  const o = out.json?.output ?? {};
  return { ok: true, message: o.cancelConfirmationMessage ? String(o.cancelConfirmationMessage) : null };
}

