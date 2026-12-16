// The print agent reports how a job it took went: { id, ok, error? }.
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { agentFromRequest } from "@/app/shipping/_lib/printQueue";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return NextResponse.json({ error: "server_misconfigured" }, { status: 500 });
  const sb = createClient(url, key, { auth: { persistSession: false } });
  const printer = await agentFromRequest(sb, req);
  if (!printer) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const b = (await req.json().catch(() => ({}))) as { id?: unknown; ok?: unknown; error?: unknown };
  const id = typeof b.id === "string" && /^[0-9a-f-]{36}$/i.test(b.id) ? b.id : null;
  if (!id) return NextResponse.json({ error: "bad_id" }, { status: 400 });
  const { data } = await sb
    .from("shipping_print_jobs")
    .update({
      status: b.ok === true ? "printed" : "failed",
      error: b.ok === true ? null : String(b.error ?? "print failed").slice(0, 300),
      finished_at: new Date().toISOString(),
    })
    .eq("id", id)
    .eq("printer_id", printer.id)
    .eq("status", "sent")
    .select("id");
  return NextResponse.json({ updated: (data ?? []).length });
}
