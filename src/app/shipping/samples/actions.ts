"use server";

// Sample-bottle labels on the DYMO LabelWriter 4XL next to the Zebra. Any
// signed-in employee can print, from any computer: the label is made here as a
// PDF (one page per copy), stored, and queued for the Pi agent's 'dymo-1'.

import { revalidatePath } from "next/cache";
import { randomUUID } from "crypto";
import { shipGate } from "../_lib/gate";
import { enqueue } from "../_lib/printQueue";
import { sampleLabelPdf, MAX_SAMPLE_COPIES, MAX_SAMPLE_LINES } from "../_lib/sampleLabelPdf";

const DYMO_PRINTER = "dymo-1";

export type SampleResult = { ok: true; jobId: string } | { ok: false; error: string; detail?: string };

export async function printSampleLabels(text: string, copies: number): Promise<SampleResult> {
  const g = await shipGate();
  if (!g.ok) return { ok: false, error: g.error };
  const lines = String(text ?? "").replace(/\r/g, "").split("\n").slice(0, MAX_SAMPLE_LINES);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  while (lines.length && !lines[0].trim()) lines.shift();
  if (!lines.length) return { ok: false, error: "empty" };
  const n = Math.min(Math.max(1, Math.floor(Number(copies)) || 1), MAX_SAMPLE_COPIES);
  const path = `samples/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.pdf`;
  const up = await g.service.storage
    .from("shipping-labels")
    .upload(path, sampleLabelPdf(lines, n), { contentType: "application/pdf", upsert: false });
  if (up.error) return { ok: false, error: "storage_failed", detail: up.error.message };
  const lot = lines.find((l) => /lot/i.test(l))?.trim();
  const title = `${lines[0].trim()}${lot ? ` · ${lot}` : ""} ×${n}`;
  const q = await enqueue(g.service, {
    labelId: null,
    filePath: path,
    title,
    by: g.email,
    printerId: DYMO_PRINTER,
    payload: { text: lines.join("\n"), copies: n },
  });
  if (!q.ok) return { ok: false, error: "queue_failed", detail: q.error };
  revalidatePath("/shipping/samples");
  return { ok: true, jobId: q.id };
}

/** Print an earlier sample job again (same file, same copies). */
export async function reprintSample(jobId: string): Promise<SampleResult> {
  const g = await shipGate();
  if (!g.ok) return { ok: false, error: g.error };
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) return { ok: false, error: "bad_id" };
  const { data } = await g.service
    .from("shipping_print_jobs")
    .select("file_path, title, printer_id")
    .eq("id", jobId)
    .maybeSingle();
  const j = data as { file_path: string; title: string | null; printer_id: string } | null;
  if (!j || j.printer_id !== DYMO_PRINTER) return { ok: false, error: "not_found" };
  const q = await enqueue(g.service, { labelId: null, filePath: j.file_path, title: j.title ?? "Sample labels", by: g.email, printerId: DYMO_PRINTER });
  if (!q.ok) return { ok: false, error: "queue_failed", detail: q.error };
  revalidatePath("/shipping/samples");
  return { ok: true, jobId: q.id };
}
