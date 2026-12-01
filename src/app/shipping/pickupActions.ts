"use server";

// FedEx pickups for labels the app made: see what FedEx offers, book one,
// cancel one. A pickup is per carrier per day at PharmaCenter's dock, not per
// box -- so when a pickup for that carrier and day is already booked, a new
// label joins it instead of booking a second one (FedEx asks for one a day).
// The booking is kept on each label's `pickup` column.

import { revalidatePath } from "next/cache";
import { shipGate } from "./_lib/gate";
import {
  pickupAvailability,
  pickupCarrier,
  createPickup,
  cancelPickup,
  todayET,
  ENVIRONMENT,
  LIVE,
  type PickupCarrier,
  type PickupOption,
} from "./_lib/fedex";

export type PickupInfo = {
  code: string;
  carrier: PickupCarrier;
  date: string;
  ready: string;
  close: string;
  location: string | null;
  by: string;
  at: string;
  joined?: boolean; // added to a pickup another label booked
  cancelledAt?: string;
  cancelledBy?: string;
};

export type PickupResult =
  | { ok: true; pickup: PickupInfo | null; joined?: boolean }
  | { ok: false; error: string; detail?: string };

export type PickupOptionsResult =
  | { ok: true; carrier: PickupCarrier; options: PickupOption[]; booked: PickupInfo[]; fedexError?: string }
  | { ok: false; error: string; detail?: string };

const COLS = "id, environment, status, service_type, international, packages, requested_by, pickup";
type Row = {
  id: string;
  environment: string;
  status: string;
  service_type: string;
  international: boolean | null;
  packages: { weightLb?: number }[] | null;
  requested_by: string;
  pickup: PickupInfo | null;
};

const active = (p: PickupInfo | null | undefined): p is PickupInfo => !!p && !p.cancelledAt;

async function load(id: string) {
  const g = await shipGate();
  if (!g.ok) return { g, error: g.error } as const;
  const { data } = await g.service.from("shipping_labels").select(COLS).eq("id", id).maybeSingle();
  const r = data as Row | null;
  if (!r || r.status !== "created") return { g, error: "changed" } as const;
  if (r.environment !== ENVIRONMENT || !LIVE) return { g, error: "pickup_live_only" } as const;
  if (r.requested_by !== g.email && !g.admin) return { g, error: "not_admin" } as const;
  return { g, r } as const;
}

/** Pickups already booked (not cancelled) for this carrier, today onward. */
async function bookedFor(service: import("@supabase/supabase-js").SupabaseClient, carrier: PickupCarrier) {
  const since = new Date(Date.now() - 20 * 86400000).toISOString();
  const { data } = await service
    .from("shipping_labels")
    .select("pickup")
    .eq("environment", ENVIRONMENT)
    .eq("status", "created")
    .not("pickup", "is", null)
    .gte("requested_at", since)
    .limit(200);
  const today = todayET();
  const seen = new Map<string, PickupInfo>();
  for (const x of (data ?? []) as { pickup: PickupInfo | null }[]) {
    const p = x.pickup;
    if (active(p) && p.carrier === carrier && p.date >= today && !seen.has(p.code)) seen.set(p.code, p);
  }
  return [...seen.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export async function getPickupOptions(id: string): Promise<PickupOptionsResult> {
  const l = await load(id);
  if ("error" in l) return { ok: false, error: l.error! };
  const carrier = pickupCarrier(l.r.service_type);
  const booked = await bookedFor(l.g.service, carrier);
  const a = await pickupAvailability(carrier, !!l.r.international);
  if (!a.ok) return { ok: true, carrier, options: [], booked, fedexError: `${a.error}${a.detail ? ` — ${a.detail}` : ""}` };
  return { ok: true, carrier, options: a.options, booked };
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
const sec = (t: string) => (t.length === 5 ? `${t}:00` : t);

export async function requestPickup(
  id: string,
  input: { date: string; ready: string; close: string; remarks?: string | null },
): Promise<PickupResult> {
  const l = await load(id);
  if ("error" in l) return { ok: false, error: l.error! };
  const { g, r } = l;
  if (active(r.pickup)) return { ok: true, pickup: r.pickup };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || input.date < todayET()) return { ok: false, error: "pickup_bad_date" };
  if (!TIME.test(input.ready) || !TIME.test(input.close) || sec(input.close) <= sec(input.ready))
    return { ok: false, error: "pickup_bad_time" };
  const carrier = pickupCarrier(r.service_type);
  const now = new Date().toISOString();

  // Already a pickup for this carrier that day: this box goes with it.
  const same = (await bookedFor(g.service, carrier)).find((p) => p.date === input.date);
  if (same) {
    const pickup: PickupInfo = { ...same, joined: true, by: g.email, at: now };
    const { error } = await g.service.from("shipping_labels").update({ pickup }).eq("id", id);
    if (error) return { ok: false, error: "db_failed", detail: error.message };
    revalidatePath("/shipping");
    return { ok: true, pickup, joined: true };
  }

  const pk = Array.isArray(r.packages) ? r.packages : [];
  const made = await createPickup({
    carrier,
    date: input.date,
    readyTime: sec(input.ready),
    closeTime: sec(input.close),
    packageCount: pk.length || 1,
    weightLb: pk.reduce((a, p) => a + (Number(p.weightLb) || 0), 0) || 1,
    international: !!r.international,
    contactName: g.name ?? g.email.split("@")[0],
    remarks: input.remarks?.trim() || null,
  });
  if (!made.ok) return { ok: false, error: made.error, detail: made.detail };
  const pickup: PickupInfo = {
    code: made.code,
    carrier,
    date: input.date,
    ready: sec(input.ready),
    close: sec(input.close),
    location: made.location,
    by: g.email,
    at: now,
  };
  const { error } = await g.service.from("shipping_labels").update({ pickup }).eq("id", id);
  if (error) return { ok: false, error: "booked_at_fedex_but_db_failed", detail: `${made.code}: ${error.message}` };
  revalidatePath("/shipping");
  return { ok: true, pickup };
}

/**
 * Take this label off its pickup. If no other label is still riding on that
 * pickup, cancel it at FedEx; otherwise the pickup stays for the other boxes.
 */
export async function cancelLabelPickup(id: string): Promise<PickupResult> {
  const l = await load(id);
  if ("error" in l) return { ok: false, error: l.error! };
  const { g, r } = l;
  const p = r.pickup;
  if (!active(p)) return { ok: true, pickup: null };
  const { data: others } = await g.service
    .from("shipping_labels")
    .select("id, pickup")
    .eq("environment", ENVIRONMENT)
    .eq("status", "created")
    .neq("id", id)
    .eq("pickup->>code", p.code)
    .limit(50);
  const stillUsing = ((others ?? []) as { pickup: PickupInfo | null }[]).some((o) => active(o.pickup));
  if (!stillUsing) {
    const c = await cancelPickup({ carrier: p.carrier, code: p.code, date: p.date, location: p.location });
    if (!c.ok) return { ok: false, error: c.error, detail: c.detail };
  }
  const pickup: PickupInfo = { ...p, cancelledAt: new Date().toISOString(), cancelledBy: g.email };
  const { error } = await g.service.from("shipping_labels").update({ pickup }).eq("id", id);
  if (error) return { ok: false, error: "db_failed", detail: error.message };
  revalidatePath("/shipping");
  return { ok: true, pickup: null };
}
