// The Raspberry Pi print agent's poll: "I'm alive (and here is what CUPS
// says); is there a job?" Bearer agent key + X-Printer-Id. Claims at most one
// job and returns its PDF inline (labels are well under 1 MB).
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { agentFromRequest } from "@/app/shipping/_lib/printQueue";

export const dynamic = "force-dynamic";

const BUCKET = "shipping-labels";

function service() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return url && key ? createClient(url, key, { auth: { persistSession: false } }) : null;
}

export async function POST(req: Request) {
  const sb = service();
  if (!sb) return NextResponse.json({ error: "server_misconfigured" }, { status: 500 });
  const printer = await agentFromRequest(sb, req);
  if (!printer) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as { status?: unknown; version?: unknown };
  await sb
    .from("shipping_printers")
    .update({
      last_seen_at: new Date().toISOString(),
      last_status: typeof body.status === "string" ? body.status.slice(0, 200) : null,
      agent_version: typeof body.version === "string" ? body.version.slice(0, 40) : null,
    })
    .eq("id", printer.id);

  const { data: jobs, error } = await sb.rpc("shipping_claim_print_job", { p_printer: printer.id });
  if (error) return NextResponse.json({ error: "claim_failed", detail: error.message }, { status: 500 });
  const job = (jobs as { id: string; file_path: string; title: string | null; attempts: number }[] | null)?.[0];
  if (!job) return NextResponse.json({ job: null });

  const file = await sb.storage.from(BUCKET).download(job.file_path);
  if (file.error || !file.data) {
    await sb
      .from("shipping_print_jobs")
      .update({ status: "failed", error: "label file missing", finished_at: new Date().toISOString() })
      .eq("id", job.id);
    return NextResponse.json({ job: null });
  }
  const pdf = Buffer.from(await file.data.arrayBuffer()).toString("base64");
  return NextResponse.json({ job: { id: job.id, title: job.title, attempt: job.attempts }, pdf });
}
