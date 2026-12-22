"use server";

// Zebra print queue, the people's side: print a label, turn auto-print on or
// off, issue the Pi agent's key, make the 4x6 samples FedEx needs to approve
// thermal labels. The agent's side is /api/shipping/print-agent/*.

import { revalidatePath } from "next/cache";
import { shipGate } from "./_lib/gate";
import { DEFAULT_PRINTER, enqueue, newAgentKey } from "./_lib/printQueue";
import { createShipment, sandboxConn, type Conn } from "./_lib/fedex";
import type { Draft } from "./_lib/draft";

export type PrintResult = { ok: true; jobId?: string; key?: string; made?: string[] } | { ok: false; error: string; detail?: string };

export async function printLabelOnZebra(labelId: string): Promise<PrintResult> {
  const g = await shipGate();
  if (!g.ok) return { ok: false, error: g.error };
  const { data } = await g.service
    .from("shipping_labels")
    .select("id, status, label_path, label_stock, tracking_number, recipient_snapshot")
    .eq("id", labelId)
    .maybeSingle();
  const r = data as {
    id: string;
    status: string;
    label_path: string | null;
    label_stock: string;
    tracking_number: string | null;
    recipient_snapshot: { company?: string | null; contactName?: string | null };
  } | null;
  if (!r || r.status !== "created" || !r.label_path) return { ok: false, error: "changed" };
  if (r.label_stock !== "4X6") return { ok: false, error: "not_4x6" };
  // One click is one print: a job still waiting for the printer is not doubled.
  const { data: open } = await g.service
    .from("shipping_print_jobs")
    .select("id")
    .eq("label_id", labelId)
    .in("status", ["queued", "sent"])
    .limit(1);
  if (open?.length) return { ok: true, jobId: String((open[0] as { id: string }).id) };
  const who = r.recipient_snapshot?.company ?? r.recipient_snapshot?.contactName ?? "";
  const q = await enqueue(g.service, {
    labelId,
    filePath: r.label_path,
    title: `${r.tracking_number ?? ""} ${who}`.trim(),
    by: g.email,
  });
  if (!q.ok) return { ok: false, error: "queue_failed", detail: q.error };
  revalidatePath("/shipping");
  return { ok: true, jobId: q.id };
}

export async function setAutoPrint(on: boolean): Promise<PrintResult> {
  const g = await shipGate();
  if (!g.ok) return { ok: false, error: g.error };
  if (!g.admin) return { ok: false, error: "not_admin" };
  const { error } = await g.service.from("shipping_printers").update({ auto_print: on }).eq("id", DEFAULT_PRINTER);
  if (error) return { ok: false, error: "db_failed", detail: error.message };
  revalidatePath("/shipping");
  return { ok: true };
}

/** A fresh key for the Pi agent. Shown once; the old key stops working.
 *  One agent on the Pi serves every printer (Zebra + DYMO), so all rows get it. */
export async function issueAgentKey(): Promise<PrintResult> {
  const g = await shipGate();
  if (!g.ok) return { ok: false, error: g.error };
  if (!g.admin) return { ok: false, error: "not_admin" };
  const { key, hash } = newAgentKey();
  const { error } = await g.service.from("shipping_printers").update({ agent_key_hash: hash }).in("id", [DEFAULT_PRINTER, "dymo-1"]);
  if (error) return { ok: false, error: "db_failed", detail: error.message };
  return { ok: true, key };
}

export async function printTestPage(): Promise<PrintResult> {
  const g = await shipGate();
  if (!g.ok) return { ok: false, error: g.error };
  // A one-page 4x6 test label made here, so the test works before any real
  // 4x6 label exists. Same path as a real print: storage -> queue -> Pi -> CUPS.
  const when = new Date().toLocaleString("en-US", { timeZone: "America/New_York" });
  const path = "test/zebra-test-4x6.pdf";
  const up = await g.service.storage
    .from("shipping-labels")
    .upload(path, testLabelPdf(["PharmaCenter", "Zebra test print", when, `by ${g.email.split("@")[0]}`]), {
      contentType: "application/pdf",
      upsert: true,
    });
  if (up.error) return { ok: false, error: "storage_failed", detail: up.error.message };
  const q = await enqueue(g.service, { labelId: null, filePath: path, title: "Test print", by: g.email });
  if (!q.ok) return { ok: false, error: "queue_failed", detail: q.error };
  revalidatePath("/shipping");
  return { ok: true, jobId: q.id };
}

/** A minimal 4x6 in (288x432 pt) PDF: a border, a few lines of text, and a 1-in square to check scale. */
function testLabelPdf(lines: string[]): Buffer {
  const esc = (t: string) => t.replace(/[^\x20-\x7E]/g, "").replace(/([\\()])/g, "\\$1");
  const text = lines
    .map((l, i) => `BT /F1 ${i === 0 ? 28 : 16} Tf 24 ${380 - i * 34} Td (${esc(l)}) Tj ET`)
    .join("\n");
  const content = `4 w 8 8 272 416 re S\n2 w 24 40 72 72 re S\nBT /F1 10 Tf 104 70 Td (this square = 1 inch) Tj ET\n${text}`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 288 432] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
  ];
  let out = "%PDF-1.4\n";
  const offs: number[] = [];
  objs.forEach((o, i) => {
    offs.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

// FedEx certifies each label format from TEST labels: these are made in
// FedEx's sandbox (FEDEX_SANDBOX_* in Vercel; the Ground-enabled test account
// 740561073), saved as sandbox/validation-4x6/<service>.zpl (ZPLII, as FedEx requires
// for thermal printers), and queued to the
// Zebra so they come out exactly as live ones will. Print, stick on letter paper, scan at 600 DPI,
// email with the Label Cover Sheet to label@fedex.com.
const SAMPLE_SERVICES: { service: string; residential: boolean }[] = [
  { service: "FEDEX_GROUND", residential: false },
  { service: "GROUND_HOME_DELIVERY", residential: true },
  { service: "FEDEX_EXPRESS_SAVER", residential: false },
  { service: "FEDEX_2_DAY", residential: false },
  { service: "STANDARD_OVERNIGHT", residential: false },
  { service: "PRIORITY_OVERNIGHT", residential: false },
];

// International thermal samples (FedEx approved domestic thermal only, 12/22):
// the same services as the letter-paper approval in November, to Mexico City,
// with a small declared sample. Saved as sandbox/validation-4x6-intl/<svc>.zpl.
const INTL_SAMPLES: { service: string }[] = [
  { service: "INTERNATIONAL_PRIORITY" },
  { service: "INTERNATIONAL_ECONOMY" },
  { service: "FEDEX_INTERNATIONAL_CONNECT_PLUS" },
];

export async function makeZebraIntlValidationSamples(): Promise<PrintResult> {
  const g = await shipGate();
  if (!g.ok) return { ok: false, error: g.error };
  if (!g.admin) return { ok: false, error: "not_admin" };
  const conn: Conn | null = sandboxConn();
  if (!conn) return { ok: false, error: "sandbox_not_configured", detail: "FEDEX_SANDBOX_CLIENT_ID / _SECRET / _ACCOUNT" };
  const made: string[] = [];
  for (const s of INTL_SAMPLES) {
    const draft: Draft = {
      inbound: false,
      recipientId: null,
      recipient: {
        kind: "other",
        company: "Validation Sample Co",
        contactName: "Label Validation",
        phone: "5255555555",
        email: null,
        streetLines: ["Paseo de la Reforma 222"],
        city: "Ciudad de Mexico",
        stateProvince: "CMX",
        postalCode: "06600",
        countryCode: "MX",
        residential: false,
        validated: true,
        acceptUnverified: false,
      },
      purpose: "other",
      purposeNote: "FedEx 4x6 international label validation",
      customerId: null,
      vendorId: null,
      soNumber: null,
      contents: "Validation sample",
      packages: [{ weightLb: 2, lengthIn: 8, widthIn: 5, heightIn: 3, presetId: null }],
      serviceType: s.service,
      serviceName: null,
      payer: "shipper",
      payerAccount: null,
      signatureRequired: false,
      saturdayDelivery: false,
      quotedCost: null,
      quotedCurrency: null,
      customs: {
        documentsOnly: false,
        lines: [{ item: "supplement_finished", quantity: 1, note: "Sample, no commercial value" }],
        declaredValue: 25,
        recipientTaxId: null,
      },
    };
    const out = await createShipment(draft, { stock: "4X6", conn });
    if (!out.ok) {
      made.push(`${s.service}: ${out.error}${out.detail ? ` — ${out.detail}` : ""}`);
      continue;
    }
    const path = `sandbox/validation-4x6-intl/${s.service}.zpl`;
    const up = await g.service.storage
      .from("shipping-labels")
      .upload(path, out.labelPdf, { contentType: "text/plain", upsert: true });
    if (up.error) {
      made.push(`${s.service}: ${out.trackingNumber} (not saved: ${up.error.message})`);
      continue;
    }
    await enqueue(g.service, { labelId: null, filePath: path, title: `Validation intl ${s.service} ${out.trackingNumber}`, by: g.email });
    const labels = (out.labelPdf.toString("latin1").match(/\^XA/g) ?? []).length;
    made.push(`${s.service}: ${out.trackingNumber} (${labels} label${labels === 1 ? "" : "s"})`);
  }
  revalidatePath("/shipping");
  return { ok: true, made };
}

export async function makeZebraValidationSamples(): Promise<PrintResult> {
  const g = await shipGate();
  if (!g.ok) return { ok: false, error: g.error };
  if (!g.admin) return { ok: false, error: "not_admin" };
  const conn: Conn | null = sandboxConn();
  if (!conn) return { ok: false, error: "sandbox_not_configured", detail: "FEDEX_SANDBOX_CLIENT_ID / _SECRET / _ACCOUNT" };
  const made: string[] = [];
  for (const s of SAMPLE_SERVICES) {
    const draft: Draft = {
      inbound: false,
      recipientId: null,
      recipient: {
        kind: "other",
        company: s.residential ? null : "Validation Sample Co",
        contactName: "Label Validation",
        phone: "9015551234",
        email: null,
        streetLines: s.residential ? ["1043 N Easy St"] : ["10 FedEx Pkwy"],
        city: "Collierville",
        stateProvince: "TN",
        postalCode: "38017",
        countryCode: "US",
        residential: s.residential,
        validated: true,
        acceptUnverified: false,
      },
      purpose: "other",
      purposeNote: "FedEx 4x6 label validation",
      customerId: null,
      vendorId: null,
      soNumber: null,
      contents: "Validation sample",
      packages: [{ weightLb: 2, lengthIn: 8, widthIn: 5, heightIn: 3, presetId: null }],
      serviceType: s.service,
      serviceName: null,
      payer: "shipper",
      payerAccount: null,
      signatureRequired: false,
      saturdayDelivery: false,
      quotedCost: null,
      quotedCurrency: null,
      customs: null,
    };
    const out = await createShipment(draft, { stock: "4X6", conn });
    if (!out.ok) {
      made.push(`${s.service}: ${out.error}${out.detail ? ` — ${out.detail}` : ""}`);
      continue;
    }
    const path = `sandbox/validation-4x6/${s.service}.zpl`;
    const up = await g.service.storage
      .from("shipping-labels")
      .upload(path, out.labelPdf, { contentType: "text/plain", upsert: true });
    if (up.error) {
      made.push(`${s.service}: ${out.trackingNumber} (not saved: ${up.error.message})`);
      continue;
    }
    await enqueue(g.service, { labelId: null, filePath: path, title: `Validation ${s.service} ${out.trackingNumber}`, by: g.email });
    made.push(`${s.service}: ${out.trackingNumber}`);
  }
  revalidatePath("/shipping");
  return { ok: true, made };
}
