// The Zebra print queue: jobs the app adds and the Raspberry Pi agent takes.
// Server only. See pharmacenter-db 20261215160000_shipping_print_queue.sql and
// /api/shipping/print-agent/*. The agent never touches the database: it asks
// the app for the next job with its key, prints, and reports back.

import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

export const DEFAULT_PRINTER = "zebra-1";
/** The agent polls every few seconds; quieter than this means it is off. */
export const ONLINE_WINDOW_MS = 30_000;

export type PrinterInfo = {
  id: string;
  name: string;
  auto_print: boolean;
  last_seen_at: string | null;
  last_status: string | null;
  agent_version: string | null;
};
export const PRINTER_COLS = "id, name, auto_print, last_seen_at, last_status, agent_version";

export type PrintJobInfo = {
  id: string;
  label_id: string | null;
  status: "queued" | "sent" | "printed" | "failed" | "cancelled";
  requested_at: string;
  finished_at: string | null;
  error: string | null;
};
export const JOB_COLS = "id, label_id, status, requested_at, finished_at, error";

export function online(p: Pick<PrinterInfo, "last_seen_at"> | null): boolean {
  return !!p?.last_seen_at && Date.now() - new Date(p.last_seen_at).getTime() < ONLINE_WINDOW_MS;
}

export async function enqueue(
  service: SupabaseClient,
  job: { labelId: string | null; filePath: string; title: string; by: string; printerId?: string; payload?: unknown },
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const { data, error } = await service
    .from("shipping_print_jobs")
    .insert({
      printer_id: job.printerId ?? DEFAULT_PRINTER,
      label_id: job.labelId,
      file_path: job.filePath,
      title: job.title.slice(0, 120),
      requested_by: job.by,
      ...(job.payload !== undefined ? { payload: job.payload } : {}),
    })
    .select("id")
    .single();
  if (error || !data) return { ok: false, error: error?.message ?? "queue_failed" };
  return { ok: true, id: String((data as { id: string }).id) };
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** A new agent key: returned once, only its hash is kept. */
export function newAgentKey(): { key: string; hash: string } {
  const key = `pca_${randomBytes(24).toString("base64url")}`;
  return { key, hash: sha256(key) };
}

/** Which printer this bearer key belongs to, or null. */
export async function agentFromRequest(service: SupabaseClient, req: Request): Promise<PrinterInfo | null> {
  const auth = req.headers.get("authorization") ?? "";
  const key = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const printerId = (req.headers.get("x-printer-id") ?? DEFAULT_PRINTER).trim();
  if (!key || key.length > 200 || !/^[\w-]{1,40}$/.test(printerId)) return null;
  const { data } = await service
    .from("shipping_printers")
    .select(`${PRINTER_COLS}, agent_key_hash`)
    .eq("id", printerId)
    .maybeSingle();
  const row = data as (PrinterInfo & { agent_key_hash: string | null }) | null;
  if (!row?.agent_key_hash) return null;
  const a = Buffer.from(sha256(key), "hex");
  const b = Buffer.from(row.agent_key_hash, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const { agent_key_hash: _h, ...printer } = row;
  return printer;
}
