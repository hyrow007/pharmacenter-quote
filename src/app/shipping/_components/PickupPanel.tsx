"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { Lang } from "@/lib/i18n/dict";
import {
  getPickupOptions,
  requestPickup,
  cancelLabelPickup,
  type PickupInfo,
  type PickupOptionsResult,
} from "../pickupActions";
import s from "../shipping.module.css";

// "Request pickup" for one label: FedEx's own available days and times for
// PharmaCenter's dock, a ready time and a latest time, then the confirmation
// number. If a pickup for that carrier and day is already booked, the box
// joins it. Shown under a new label and behind "Pickup" in the log.

const W = {
  en: {
    title: "FedEx pickup",
    loading: "Checking FedEx pickup times…",
    day: "Day",
    ready: "Ready at",
    latest: "Someone here until",
    note: "Note for the driver (optional)",
    book: "Request pickup",
    booking: "Requesting…",
    today: "Today",
    cutoff: "FedEx needs it booked ready by {t}",
    access: "allow at least {m} min between ready and latest",
    already: "Already booked: {carrier} pickup {date}, {ready}–{close} (confirmation {code}). This box will go with it.",
    joinBtn: "Add this box to it",
    booked: "Pickup booked: {carrier} on {date}, ready {ready}, someone here until {close}. Confirmation {code}.",
    joined: "This box goes with the {carrier} pickup on {date} ({ready}–{close}), confirmation {code}.",
    cancel: "Cancel pickup",
    cancelConfirm: "Cancel this pickup? If other boxes are on it, only this box is taken off.",
    cancelled: "Pickup cancelled.",
    groundNote: "Times below are FedEx's own for our address. FedEx may charge a pickup fee.",
    expressNote: "Times below are FedEx's own for our address. FedEx may charge a pickup fee.",
    errAccess: "FedEx needs at least {m} min between ready and latest time.",
    fallback: "FedEx didn't return pickup times ({e}). You can still request one.",
    express: "FedEx Express",
    ground: "FedEx Ground",
    err: "Could not book the pickup: {e}",
    errTime: "The latest time has to be after the ready time.",
  },
  es: {
    title: "Recolección de FedEx",
    loading: "Consultando horarios de recolección de FedEx…",
    day: "Día",
    ready: "Listo a las",
    latest: "Hay alguien hasta las",
    note: "Nota para el chofer (opcional)",
    book: "Pedir recolección",
    booking: "Pidiendo…",
    today: "Hoy",
    cutoff: "FedEx acepta listo a más tardar a las {t}",
    access: "deje al menos {m} min entre listo y la hora límite",
    already: "Ya hay una: recolección {carrier} el {date}, {ready}–{close} (confirmación {code}). Esta caja va con ella.",
    joinBtn: "Agregar esta caja",
    booked: "Recolección pedida: {carrier} el {date}, lista a las {ready}, hay alguien hasta las {close}. Confirmación {code}.",
    joined: "Esta caja va con la recolección {carrier} del {date} ({ready}–{close}), confirmación {code}.",
    cancel: "Cancelar recolección",
    cancelConfirm: "¿Cancelar esta recolección? Si hay otras cajas en ella, solo se quita esta caja.",
    cancelled: "Recolección cancelada.",
    groundNote: "Los horarios son los de FedEx para nuestra dirección. FedEx puede cobrar la recolección.",
    expressNote: "Los horarios son los de FedEx para nuestra dirección. FedEx puede cobrar la recolección.",
    errAccess: "FedEx necesita al menos {m} min entre la hora en que está listo y la hora límite.",
    fallback: "FedEx no devolvió horarios ({e}). Igual puede pedirla.",
    express: "FedEx Express",
    ground: "FedEx Ground",
    err: "No se pudo pedir la recolección: {e}",
    errTime: "La hora límite tiene que ser después de la hora en que está listo.",
  },
} as const;

const hm = (t: string) => t.slice(0, 5);
const nice = (t: string, lang: Lang) => {
  const [h, m] = t.split(":").map(Number);
  return new Date(2000, 0, 1, h, m).toLocaleTimeString(lang === "es" ? "es-US" : "en-US", { hour: "numeric", minute: "2-digit" });
};
const niceDate = (d: string, lang: Lang) =>
  new Date(`${d}T12:00:00`).toLocaleDateString(lang === "es" ? "es-US" : "en-US", { weekday: "short", month: "short", day: "numeric" });

const toMin = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
};
/** The ready time to start with: FedEx's first option not already past (today), else its default. */
function pickReady(o: { date: string; readyOptions?: string[]; readyDefault?: string | null }, today: string) {
  const opts = (o.readyOptions ?? []).map(hm);
  if (o.date === today) {
    const soon = nowPlus30ET();
    return opts.find((x) => x >= soon) ?? (opts.length ? opts[opts.length - 1] : soon);
  }
  return hm(o.readyDefault ?? opts[0] ?? "10:00:00");
}

function todayET() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}
function nowPlus30ET() {
  const d = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }));
  d.setMinutes(d.getMinutes() + 30);
  d.setMinutes(Math.ceil(d.getMinutes() / 15) * 15, 0, 0);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
/** Next business day after `from` (YYYY-MM-DD), Mon–Fri. */
function nextBusinessDay(from: string) {
  const d = new Date(`${from}T12:00:00`);
  do d.setDate(d.getDate() + 1);
  while (d.getDay() === 0 || d.getDay() === 6);
  return d.toISOString().slice(0, 10);
}

export default function PickupPanel({
  lang,
  labelId,
  pickup: initial,
}: {
  lang: Lang;
  labelId: string;
  pickup?: PickupInfo | null;
}) {
  const w = W[lang === "es" ? "es" : "en"];
  const f = (x: string, v: Record<string, string | number>) => Object.entries(v).reduce((a, [k, val]) => a.split(`{${k}}`).join(String(val)), x);
  const router = useRouter();
  const [pickup, setPickup] = useState<PickupInfo | null>(initial && !initial.cancelledAt ? initial : null);
  const [opts, setOpts] = useState<PickupOptionsResult | null>(null);
  const [date, setDate] = useState("");
  const [ready, setReady] = useState("");
  const [close, setClose] = useState("17:00");
  const [remarks, setRemarks] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, start] = useTransition();

  useEffect(() => {
    if (pickup) return;
    let live = true;
    getPickupOptions(labelId).then((o) => {
      if (!live) return;
      setOpts(o);
      if (!o.ok) return;
      const today = todayET();
      const days = o.options.length
        ? o.options
        : o.carrier === "FDXE"
          ? [{ date: today, sameDay: true, cutOff: null, accessMinutes: null, readyDefault: null, latestDefault: null, readyOptions: [] as string[], latestOptions: [] as string[] }, { date: nextBusinessDay(today), sameDay: false, cutOff: null, accessMinutes: null, readyDefault: null, latestDefault: null, readyOptions: [] as string[], latestOptions: [] as string[] }]
          : [{ date: nextBusinessDay(today), sameDay: false, cutOff: null, accessMinutes: null, readyDefault: null, latestDefault: null, readyOptions: [] as string[], latestOptions: [] as string[] }];
      const first = days[0];
      setDate(first.date);
      setReady(pickReady(first, today));
      setClose(hm(first.latestDefault ?? "17:00:00"));
    });
    return () => {
      live = false;
    };
  }, [labelId, pickup]);

  const carrierName = (c: string) => (c === "FDXG" ? w.ground : w.express);
  const describe = (p: PickupInfo, tpl: string) =>
    f(tpl, { carrier: carrierName(p.carrier), date: niceDate(p.date, lang), ready: nice(p.ready, lang), close: nice(p.close, lang), code: p.code });

  const book = () => {
    setErr(null);
    if (close <= ready) return setErr(w.errTime);
    const need = (opts?.ok && opts.options.find((d) => d.date === date)?.accessMinutes) || 0;
    if (!(opts?.ok && opts.booked.some((p) => p.date === date)) && need && toMin(close) - toMin(ready) < need) return setErr(f(w.errAccess, { m: need }));
    start(async () => {
      const r = await requestPickup(labelId, { date, ready, close, remarks });
      if (!r.ok) return setErr(f(w.err, { e: `${r.error}${r.detail ? ` — ${r.detail}` : ""}` }));
      setPickup(r.pickup);
      setMsg(null);
      router.refresh();
    });
  };
  const cancel = () => {
    if (!window.confirm(w.cancelConfirm)) return;
    setErr(null);
    start(async () => {
      const r = await cancelLabelPickup(labelId);
      if (!r.ok) return setErr(f(w.err, { e: `${r.error}${r.detail ? ` — ${r.detail}` : ""}` }));
      setPickup(null);
      setOpts(null);
      setMsg(w.cancelled);
      router.refresh();
    });
  };

  const box: React.CSSProperties = { marginTop: 10, padding: "10px 12px", border: "1px solid var(--line, #ddd)", borderRadius: 8, background: "var(--paper, #fff)", color: "var(--ink-1, inherit)" };
  const field: React.CSSProperties = { display: "flex", flexDirection: "column", gap: 3, fontSize: 13 };
  const input: React.CSSProperties = { padding: "5px 7px", border: "1px solid var(--line, #ccc)", borderRadius: 6, font: "inherit", fontSize: 14 };

  if (pickup) {
    return (
      <div style={box}>
        <b>{w.title}</b>
        <p style={{ margin: "6px 0" }}>{describe(pickup, pickup.joined ? w.joined : w.booked)}</p>
        <button type="button" className={s.ghostSm} disabled={busy} onClick={cancel}>
          {w.cancel}
        </button>
        {err ? <p className={s.warn} style={{ marginTop: 8 }}>{err}</p> : null}
      </div>
    );
  }

  if (!opts) return <div style={box}><span className={s.muted}>{w.loading}</span></div>;
  if (!opts.ok) return <div style={box}><p className={s.warn} style={{ margin: 0 }}>{f(w.err, { e: opts.error })}</p></div>;

  const today = todayET();
  const days = opts.options.length
    ? opts.options
    : opts.carrier === "FDXE"
      ? [{ date: today, cutOff: null, accessMinutes: null, readyOptions: [] as string[], latestOptions: [] as string[], readyDefault: null }, { date: nextBusinessDay(today), cutOff: null, accessMinutes: null, readyOptions: [] as string[], latestOptions: [] as string[], readyDefault: null }]
      : [{ date: nextBusinessDay(today), cutOff: null, accessMinutes: null, readyOptions: [] as string[], latestOptions: [] as string[], readyDefault: null }];
  const chosen = days.find((d) => d.date === date) ?? days[0];
  const existing = opts.booked.find((p) => p.date === date);

  return (
    <div style={box}>
      <b>{w.title}</b> <span className={s.muted}>· {carrierName(opts.carrier)}</span>
      <p className={s.muted} style={{ margin: "4px 0 8px" }}>
        {opts.carrier === "FDXG" ? w.groundNote : w.expressNote}
      </p>
      {opts.fedexError ? <p className={s.muted} style={{ margin: "0 0 8px" }}>{f(w.fallback, { e: opts.fedexError })}</p> : null}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "flex-end" }}>
        <label style={field}>
          {w.day}
          <select
            style={input}
            value={date}
            onChange={(e) => {
              setDate(e.target.value);
              const d = days.find((x) => x.date === e.target.value);
              if (d) {
                setReady(pickReady(d, today));
                if ((d as { latestDefault?: string | null }).latestDefault) setClose(hm((d as { latestDefault: string }).latestDefault));
              }
            }}
          >
            {days.map((d) => (
              <option key={d.date} value={d.date}>
                {d.date === today ? `${w.today} · ` : ""}
                {niceDate(d.date, lang)}
              </option>
            ))}
          </select>
        </label>
        {existing ? null : (
          <>
            <label style={field}>
              {w.ready}
              {chosen.readyOptions.length ? (
                <select style={input} value={ready} onChange={(e) => setReady(e.target.value)}>
                  {chosen.readyOptions
                    .map(hm)
                    .filter((x) => chosen.date !== today || x >= nowPlus30ET() || x === ready)
                    .map((x) => (
                      <option key={x} value={x}>{nice(x, lang)}</option>
                    ))}
                </select>
              ) : (
                <input style={input} type="time" step={900} value={ready} onChange={(e) => setReady(e.target.value)} />
              )}
            </label>
            <label style={field}>
              {w.latest}
              {chosen.latestOptions.length ? (
                <select style={input} value={close} onChange={(e) => setClose(e.target.value)}>
                  {chosen.latestOptions
                    .map(hm)
                    .filter((x) => !chosen.accessMinutes || toMin(x) - toMin(ready) >= chosen.accessMinutes || x === close)
                    .map((x) => (
                      <option key={x} value={x}>{nice(x, lang)}</option>
                    ))}
                </select>
              ) : (
                <input style={input} type="time" step={900} value={close} onChange={(e) => setClose(e.target.value)} />
              )}
            </label>
            <label style={{ ...field, flex: "1 1 180px" }}>
              {w.note}
              <input style={input} maxLength={60} value={remarks} onChange={(e) => setRemarks(e.target.value)} />
            </label>
          </>
        )}
        <button type="button" className={s.primarySm} disabled={busy || !date || (!existing && !ready)} onClick={book}>
          {busy ? w.booking : existing ? w.joinBtn : w.book}
        </button>
      </div>
      {existing ? (
        <p style={{ margin: "8px 0 0", fontSize: 14 }}>{describe(existing, w.already)}</p>
      ) : chosen.cutOff || chosen.accessMinutes ? (
        <p className={s.muted} style={{ margin: "8px 0 0" }}>
          {[chosen.cutOff ? f(w.cutoff, { t: nice(chosen.cutOff, lang) }) : null, chosen.accessMinutes ? f(w.access, { m: chosen.accessMinutes }) : null]
            .filter(Boolean)
            .join(" · ")}
        </p>
      ) : null}
      {msg ? <p className={s.muted} style={{ marginTop: 8 }}>{msg}</p> : null}
      {err ? <p className={s.warn} style={{ marginTop: 8, marginBottom: 0 }}>{err}</p> : null}
    </div>
  );
}
