import { NextResponse } from "next/server";
import { gate, cleanSo } from "../../_lib/gate";

// POST /api/orders/<so>/readiness   { item, state }
//
// The five marks the Tuesday meeting sets by hand on each order: customer
// materials, PharmaCenter materials, financial, quality, warehouse. Nothing
// infers them -- no system at PharmaCenter knows whether a deposit cleared or
// quality is holding a lot, so the people in the room are the source.
//
// state "unset" DELETES the row rather than storing a third value. Absence is
// the unset state everywhere: no row means nobody has looked, which is a
// different answer from "fine" and from "blocked". Keeping that as the
// absence of a record means a new order cannot accidentally inherit one.
//
// Writes go through the service-role client: so_readiness is readable by any
// signed-in user but not writable by them, same as the assistant's tables.
//
// Response: { ok, item, state, set_at } or { ok, item, state: "unset" }.

export const runtime = "nodejs";

type Params = { params: Promise<{ so: string }> };

const ITEMS = new Set([
  "materials_ca",
  "materials_pc",
  "financial",
  "quality",
  "warehouse",
]);
const STATES = new Set(["ok", "blocked", "unset"]);

export async function POST(request: Request, { params }: Params) {
  const g = await gate();
  if (g.error) return g.error;

  const p = await params;
  const so = cleanSo(p.so);
  if (!so)
    return NextResponse.json({ ok: false, error: "bad_so" }, { status: 400 });

  let body: { item?: unknown; state?: unknown; note?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ ok: false, error: "bad_json" }, { status: 400 });
  }

  const item = typeof body.item === "string" ? body.item : "";
  const state = typeof body.state === "string" ? body.state : "";
  if (!ITEMS.has(item))
    return NextResponse.json({ ok: false, error: "bad_item" }, { status: 400 });
  if (!STATES.has(state))
    return NextResponse.json({ ok: false, error: "bad_state" }, { status: 400 });

  if (state === "unset") {
    const { error } = await g.admin
      .from("so_readiness")
      .delete()
      .eq("so_number", so)
      .eq("item", item);
    if (error) {
      console.error("so_readiness delete failed:", error.message);
      return NextResponse.json(
        { ok: false, error: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, item, state: "unset" });
  }

  const set_at = new Date().toISOString();
  const { error } = await g.admin.from("so_readiness").upsert(
    {
      so_number: so,
      item,
      state,
      note: typeof body.note === "string" && body.note.trim() ? body.note.trim() : null,
      set_by: g.email,
      set_by_name: g.name,
      set_at,
    },
    { onConflict: "so_number,item" },
  );
  if (error) {
    console.error("so_readiness upsert failed:", error.message);
    return NextResponse.json(
      { ok: false, error: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, item, state, set_at, by: g.name ?? g.email });
}
