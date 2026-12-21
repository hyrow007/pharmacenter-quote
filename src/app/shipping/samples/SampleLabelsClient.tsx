"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { Lang } from "@/lib/i18n/dict";
import { printSampleLabels, reprintSample } from "./actions";
import s from "../shipping.module.css";

export type SampleJob = {
  id: string;
  title: string | null;
  status: "queued" | "sent" | "printed" | "failed" | "cancelled";
  error: string | null;
  requested_by: string;
  requested_at: string;
  payload: { text?: string; copies?: number } | null;
};

const TEMPLATE = "Omega 3\n1,000 mg\n18/12 Softgels\n\nLot: \n\nFor Testing\nPurposes Only";

const T = {
  en: {
    text: "Label text (one line per line, blank lines leave a gap)",
    copies: "Copies",
    print: "Print on DYMO",
    preview: "Preview (actual size 1.25 × 2.25 in)",
    online: "DYMO LabelWriter 4XL · online",
    offline: "DYMO LabelWriter 4XL · offline — labels print when it's back",
    notSetUp: "DYMO LabelWriter 4XL · not set up on the Pi yet",
    sent: "Sent to the DYMO ✓",
    empty: "Type the label text first.",
    err: "Could not send: {e}",
    recent: "Recent sample labels",
    again: "Print again",
    loaded: "Loaded into the editor — change anything, then Print on DYMO.",
    reset: "Start from the example",
    st: { queued: "queued", sent: "printing", printed: "printed", failed: "failed", cancelled: "cancelled" },
  },
  es: {
    text: "Texto de la etiqueta (una línea por renglón; las líneas vacías dejan espacio)",
    copies: "Copias",
    print: "Imprimir en la DYMO",
    preview: "Vista previa (tamaño real 1.25 × 2.25 in)",
    online: "DYMO LabelWriter 4XL · en línea",
    offline: "DYMO LabelWriter 4XL · apagada — imprime cuando vuelva",
    notSetUp: "DYMO LabelWriter 4XL · aún no está configurada en la Pi",
    sent: "Enviada a la DYMO ✓",
    empty: "Escribe primero el texto.",
    err: "No se pudo enviar: {e}",
    recent: "Etiquetas de muestra recientes",
    again: "Imprimir otra vez",
    loaded: "Cargada en el editor — cambia lo que quieras y luego Imprimir en la DYMO.",
    reset: "Usar el ejemplo",
    st: { queued: "en cola", sent: "imprimiendo", printed: "impresa", failed: "falló", cancelled: "cancelada" },
  },
} as const;

export default function SampleLabelsClient({
  lang,
  printer,
  jobs,
}: {
  lang: Lang;
  printer: { online: boolean; status: string | null; seen: string | null } | null;
  jobs: SampleJob[];
}) {
  const t = T[lang === "es" ? "es" : "en"];
  const router = useRouter();
  const [text, setText] = useState(TEMPLATE);
  const [copies, setCopies] = useState(1);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const lines = text.replace(/\r/g, "").split("\n").slice(0, 12);

  const go = () =>
    start(async () => {
      setMsg(null);
      if (!text.trim()) return setMsg(t.empty);
      const r = await printSampleLabels(text, copies);
      setMsg(r.ok ? t.sent : t.err.replace("{e}", r.detail ?? r.error));
      router.refresh();
    });
  // "Print again": put the earlier label back in the editor to tweak and print.
  // Jobs from before the editor saved its text (12/21 tests) reprint as they were.
  const again = (j: SampleJob) => {
    if (j.payload?.text) {
      setText(j.payload.text);
      setCopies(Math.min(100, Math.max(1, Number(j.payload.copies) || 1)));
      setMsg(t.loaded);
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    reprint(j.id);
  };
  const reprint = (id: string) =>
    start(async () => {
      const r = await reprintSample(id);
      setMsg(r.ok ? t.sent : t.err.replace("{e}", r.detail ?? r.error));
      router.refresh();
    });

  // Preview at 96 px per inch, the label upright (1.25 in wide, 2.25 in tall).
  const n = Math.max(lines.length, 1);
  const basePt = Math.max(5, Math.min(10, 148 / (n * 1.18)));

  return (
    <>
      <p className={s.muted} style={{ marginBottom: 14 }}>
        {printer ? (printer.seen ? (printer.online ? t.online : t.offline) : t.notSetUp) : t.notSetUp}
      </p>
      <div style={{ display: "flex", gap: 28, flexWrap: "wrap", alignItems: "flex-start" }}>
        <div style={{ flex: "1 1 320px", maxWidth: 460 }}>
          <label className={s.muted} style={{ display: "block", marginBottom: 6 }}>{t.text}</label>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={10}
            style={{ width: "100%", fontFamily: "inherit", fontSize: 15, padding: 10, borderRadius: 8 }}
          />
          <div style={{ display: "flex", gap: 12, alignItems: "center", marginTop: 10, flexWrap: "wrap" }}>
            <label>
              {t.copies}{" "}
              <input
                type="number"
                min={1}
                max={100}
                value={copies}
                onChange={(e) => setCopies(Math.min(100, Math.max(1, Number(e.target.value) || 1)))}
                style={{ width: 70, padding: 6 }}
              />
            </label>
            <button className={s.primary} onClick={go} disabled={busy}>
              🏷 {t.print}
            </button>
            <button className={s.ghostSm} onClick={() => setText(TEMPLATE)} disabled={busy}>
              {t.reset}
            </button>
          </div>
          {msg ? <p className={s.muted} style={{ marginTop: 10 }}>{msg}</p> : null}
        </div>
        <div>
          <p className={s.muted} style={{ marginBottom: 6 }}>{t.preview}</p>
          <div
            style={{
              width: 120,
              height: 216,
              border: "1px solid #ccc",
              borderRadius: 10,
              background: "#fff",
              color: "#000",
              display: "flex",
              flexDirection: "column",
              justifyContent: "center",
              alignItems: "center",
              fontFamily: "Helvetica, Arial, sans-serif",
              fontSize: `${(basePt * 96) / 72}px`,
              lineHeight: 1.18,
              padding: "0 9px",
              overflow: "hidden",
              textAlign: "center",
              whiteSpace: "nowrap",
            }}
          >
            {lines.map((l, i) => (
              <div key={i} style={{ minHeight: "1.18em", maxWidth: "100%", overflow: "hidden", textOverflow: "clip" }}>
                {l}
              </div>
            ))}
          </div>
        </div>
      </div>
      {jobs.length ? (
        <>
          <h2 style={{ fontSize: 17, marginTop: 28, marginBottom: 8 }}>{t.recent}</h2>
          <table className={s.table}>
            <tbody>
              {jobs.map((j) => (
                <tr key={j.id}>
                  <td>{new Date(j.requested_at).toLocaleString(lang === "es" ? "es-US" : "en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</td>
                  <td>{j.title}</td>
                  <td>{j.requested_by.split("@")[0]}</td>
                  <td title={j.error ?? undefined}>{t.st[j.status]}</td>
                  <td>
                    <button className={s.ghostSm} onClick={() => again(j)} disabled={busy}>
                      {t.again}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
    </>
  );
}
