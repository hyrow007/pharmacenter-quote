"use server";

// Directory edits. HR and admins only (decided with the user 2026-12-05).
//
// There are no write policies on directory_entries: RLS gives signed-in staff
// SELECT and nothing else. These actions check public.admins (Melissa, HR, is
// one) and then write with the service role. That keeps the permission in one
// place a person can read, instead of split between a policy and the UI.
//
// Nobody is deleted. "Mark as left" sets left_at, which hides the card and
// keeps the row, so the desk and the reporting line can still say who used to
// be there.

import { revalidatePath } from "next/cache";
import { createClient as createServiceClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { isAdmin } from "@/lib/workflows";

export type SaveResult = { ok: true } | { ok: false; error: "not_admin" | "name" | "cycle" | "save"; detail?: string };

async function adminGate() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user?.email || !user.email.endsWith("@pharmacenterusa.com")) return null;
  if (!(await isAdmin(supabase, user.email))) return null;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return { email: user.email, service: createServiceClient(url, key, { auth: { persistSession: false } }) };
}

function clean(v: FormDataEntryValue | null): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s : null;
}

function slugify(name: string): string {
  const base = name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `${base || "entry"}-${Math.random().toString(36).slice(2, 7)}`;
}

export async function saveEntry(formData: FormData): Promise<SaveResult> {
  const gate = await adminGate();
  if (!gate) return { ok: false, error: "not_admin" };

  const id = clean(formData.get("id"));
  const display_name = clean(formData.get("display_name"));
  if (!display_name) return { ok: false, error: "name" };

  const kindRaw = clean(formData.get("kind"));
  const kind = kindRaw === "agent" || kindRaw === "shared" ? kindRaw : "person";
  const manager_id = clean(formData.get("manager_id"));
  const sortRaw = Number(clean(formData.get("sort_order")) ?? "100");

  // A manager chain must end at the Board. Walk up from the proposed manager;
  // if we meet this entry, the edit would create a loop.
  if (id && manager_id) {
    if (manager_id === id) return { ok: false, error: "cycle" };
    const { data: all } = await gate.service.from("directory_entries").select("id, manager_id");
    const parent = new Map((all ?? []).map((r) => [r.id as string, r.manager_id as string | null]));
    let cur: string | null = manager_id;
    for (let i = 0; cur && i < 50; i++) {
      if (cur === id) return { ok: false, error: "cycle" };
      cur = parent.get(cur) ?? null;
    }
  }

  const row = {
    display_name,
    kind,
    title: clean(formData.get("title")),
    department: clean(formData.get("department")),
    extension: clean(formData.get("extension")),
    email: clean(formData.get("email"))?.toLowerCase() ?? null,
    phone: clean(formData.get("phone")),
    toll_free: clean(formData.get("toll_free")),
    manager_id,
    on_board: formData.get("on_board") === "on",
    sort_order: Number.isFinite(sortRaw) ? Math.round(sortRaw) : 100,
    updated_at: new Date().toISOString(),
    updated_by: gate.email,
  };

  const { error } = id
    ? await gate.service.from("directory_entries").update(row).eq("id", id)
    : await gate.service.from("directory_entries").insert({ ...row, slug: slugify(display_name) });
  if (error) return { ok: false, error: "save", detail: error.message };

  revalidatePath("/directory");
  return { ok: true };
}

export async function markLeft(id: string): Promise<SaveResult> {
  const gate = await adminGate();
  if (!gate) return { ok: false, error: "not_admin" };
  const { error } = await gate.service
    .from("directory_entries")
    .update({ left_at: new Date().toISOString(), updated_at: new Date().toISOString(), updated_by: gate.email })
    .eq("id", id);
  if (error) return { ok: false, error: "save", detail: error.message };
  revalidatePath("/directory");
  return { ok: true };
}
