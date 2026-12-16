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

/** A fresh key for the Pi agent. Shown once; the old key stops working. */
export async function issueAgentKey(): Promise<PrintResult> {
  const g = await shipGate();
  if (!g.ok) return { ok: false, error: g.error };
  if (!g.admin) return { ok: false, error: "not_admin" };
  const { key, hash } = newAgentKey();
  const { error } = await g.service.from("shipping_printers").update({ agent_key_hash: hash }).eq("id", DEFAULT_PRINTER);
  if (error) return { ok: false, error: "db_failed", detail: error.message };
  return { ok: true, key };
}

export async function printTestPage(): Promise<PrintResult> {
  const g = await shipGate();
  if (!g.ok) return { ok: false, error: g.error };
  // A label already on file is the best test: the same PDF path a real print takes.
  const { data } = await g.service
    .from("shipping_labels")
    .select("label_path")
    .eq("label_stock", "4X6")
    .not("label_path", "is", null)
    .order("created_label_at", { ascending: false })
    .limit(1);
  const path = (data as { label_path: string }[] | null)?.[0]?.label_path ?? "sandbox/validation-4x6/FEDEX_GROUND.pdf";
  const q = await enqueue(g.service, { labelId: null, filePath: path, title: "Test print", by: g.email });
  if (!q.ok) return { ok: false, error: "queue_failed", detail: q.error };
  revalidatePath("/shipping");
  return { ok: true, jobId: q.id };
}

// FedEx certifies each label format from TEST labels: these are made in
// FedEx's sandbox (FEDEX_SANDBOX_* in Vercel; the Ground-enabled test account
// 740561073), saved as sandbox/validation-4x6/<service>.pdf, and queued to the
// Zebra so they come out exactly as live ones will. Print, scan at 600 DPI,
// submit through the developer portal's Ship API -> Validate form.
const SAMPLE_SERVICES: { service: string; residential: boolean }[] = [
  { service: "FEDEX_GROUND", residential: false },
  { service: "GROUND_HOME_DELIVERY", residential: true },
  { service: "FEDEX_EXPRESS_SAVER", residential: false },
  { service: "FEDEX_2_DAY", residential: false },
  { service: "STANDARD_OVERNIGHT", residential: false },
  { service: "PRIORITY_OVERNIGHT", residential: false },
];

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
    const path = `sandbox/validation-4x6/${s.service}.pdf`;
    const up = await g.service.storage
      .from("shipping-labels")
      .upload(path, out.labelPdf, { contentType: "application/pdf", upsert: true });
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
