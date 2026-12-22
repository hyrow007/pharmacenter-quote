"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { Lang } from "@/lib/i18n/dict";
import { setAutoPrint, issueAgentKey, printTestPage, makeZebraValidationSamples, makeZebraIntlValidationSamples } from "../printActions";
import s from "../shipping.module.css";

// The Zebra ZP 505's status line, and for admins its switches: auto-print,
// a test print, the Pi agent's key (shown once) and FedEx's 4x6 samples.

export type PanelPrinter = {
  name: string;
  auto_print: boolean;
  last_seen_at: string | null;
  last_status: string | null;
  online: boolean;
};

const W = {
  en: {
    online: "online",
    offline: "offline",
    never: "not set up yet",
    seen: "last seen {t}",
    auto: "Auto-print new 4×6 labels",
    test: "Test print",
    key: "New agent key",
    keyConfirm: "Make a new key for the Raspberry Pi? The current key stops working until the Pi has the new one.",
    keyShown: "Agent key (shown once — copy it into the Pi's setup):",
    samples: "Make FedEx 4×6 samples",
    samplesConfirm: "Make the 4×6 validation labels in FedEx's test environment and send them to the Zebra?",
    queued: "Sent to the Zebra.",
    letter: "Labels are on letter paper until FedEx approves 4×6 (SHIPPING_LABEL_STOCK=4X6).",
    err: "Could not: {e}",
  },
  es: {
    online: "en línea",
    offline: "apagada",
    never: "sin configurar",
    seen: "vista por última vez {t}",
    auto: "Imprimir solas las etiquetas 4×6 nuevas",
    test: "Prueba",
    key: "Nueva clave del agente",
    keyConfirm: "¿Crear una clave nueva para la Raspberry Pi? La actual deja de funcionar hasta que la Pi tenga la nueva.",
    keyShown: "Clave del agente (se muestra una vez — cópiela en la configuración de la Pi):",
    samples: "Hacer muestras 4×6 de FedEx",
    samplesConfirm: "¿Hacer las etiquetas 4×6 de validación en el entorno de prueba de FedEx y mandarlas a la Zebra?",
    queued: "Enviado a la Zebra.",
    letter: "Las etiquetas salen en hoja carta hasta que FedEx apruebe 4×6 (SHIPPING_LABEL_STOCK=4X6).",
    err: "No se pudo: {e}",
  },
} as const;

export default function ZebraPanel({
  lang,
  admin,
  printer,
  thermal,
  thermalIntl = false,
}: {
  lang: Lang;
  admin: boolean;
  printer: PanelPrinter | null;
  thermal: boolean;
  thermalIntl?: boolean;
}) {
  const w = W[lang === "es" ? "es" : "en"];
  const router = useRouter();
  const [busy, start] = useTransition();
  const [msg, setMsg] = useState<string | null>(null);
  const [key, setKey] = useState<string | null>(null);
  if (!printer) return null;

  const when = printer.last_seen_at
    ? new Date(printer.last_seen_at).toLocaleString(lang === "es" ? "es-US" : "en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : null;
  const run = (fn: () => Promise<{ ok: boolean; error?: string; detail?: string; key?: string; made?: string[] }>, okMsg?: string) =>
    start(async () => {
      setMsg(null);
      const r = await fn();
      if (!r.ok) return setMsg(w.err.replace("{e}", `${r.error}${r.detail ? ` — ${r.detail}` : ""}`));
      if (r.key) setKey(r.key);
      setMsg(r.made ? r.made.join(" · ") : (okMsg ?? null));
      router.refresh();
    });

  const dot = printer.online ? "#2f7d4f" : "#a8a29e";
  return (
    <div className={s.muted} style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", margin: "0 0 10px", fontSize: 13 }}>
      <span>
        <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: 4, background: dot, marginRight: 6 }} />
        <b>{printer.name}</b> · {printer.online ? w.online : printer.last_seen_at ? w.offline : w.never}
        {!printer.online && when ? ` · ${w.seen.replace("{t}", when)}` : ""}
        {printer.online && printer.last_status ? ` · ${printer.last_status}` : ""}
      </span>
      {admin ? (
        <>
          <label style={{ display: "inline-flex", gap: 5, alignItems: "center" }}>
            <input type="checkbox" checked={printer.auto_print} disabled={busy} onChange={(e) => run(() => setAutoPrint(e.target.checked))} />
            {w.auto}
          </label>
          <button type="button" className={s.ghostSm} disabled={busy} onClick={() => run(printTestPage, w.queued)}>{w.test}</button>
          <button type="button" className={s.ghostSm} disabled={busy} onClick={() => window.confirm(w.keyConfirm) && run(issueAgentKey)}>{w.key}</button>
          {thermal ? null : (
            <button type="button" className={s.ghostSm} disabled={busy} onClick={() => window.confirm(w.samplesConfirm) && run(makeZebraValidationSamples)}>{w.samples}</button>
          )}
          {thermal && !thermalIntl ? (
            <button
              type="button"
              className={s.ghostSm}
              disabled={busy}
              onClick={() =>
                window.confirm("Make 3 FedEx TEST international labels (sandbox, not billed) and print them on the Zebra, for FedEx's international thermal approval?") &&
                run(makeZebraIntlValidationSamples)
              }
            >
              Make FedEx international 4×6 samples
            </button>
          ) : null}
        </>
      ) : null}
      {thermal ? null : <span style={{ flexBasis: "100%" }}>{w.letter}</span>}
      {key ? (
        <span style={{ flexBasis: "100%" }}>
          {w.keyShown} <code style={{ userSelect: "all", background: "var(--stone-2, #eee)", padding: "2px 6px", borderRadius: 4 }}>{key}</code>
        </span>
      ) : null}
      {msg ? <span style={{ flexBasis: "100%" }}>{msg}</span> : null}
    </div>
  );
}
