"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { Lang } from "@/lib/i18n/dict";
import { printLabelOnZebra } from "../printActions";
import s from "../shipping.module.css";

// "Print on Zebra" for one 4x6 label: queues it for the Pi agent next to the
// ZP 505, from any computer. Shows the last job's state as given by the page.

export type JobState = "queued" | "sent" | "printed" | "failed" | "cancelled" | null;

const W = {
  en: { btn: "Zebra", again: "Zebra again", queued: "Sent to Zebra…", sent: "Printing…", printed: "Printed ✓", failed: "Zebra failed", offline: "Zebra offline — it will print when it's back", err: "Could not send: {e}" },
  es: { btn: "Zebra", again: "Zebra otra vez", queued: "Enviada a la Zebra…", sent: "Imprimiendo…", printed: "Impresa ✓", failed: "Falló en la Zebra", offline: "Zebra apagada — imprime cuando vuelva", err: "No se pudo enviar: {e}" },
} as const;

export default function ZebraButton({
  lang,
  labelId,
  state,
  error,
  printerOnline,
}: {
  lang: Lang;
  labelId: string;
  state: JobState;
  error?: string | null;
  printerOnline: boolean;
}) {
  const w = W[lang === "es" ? "es" : "en"];
  const router = useRouter();
  const [busy, start] = useTransition();
  const [local, setLocal] = useState<JobState>(null);
  const [err, setErr] = useState<string | null>(null);
  const st = local ?? state;
  const pending = st === "queued" || st === "sent";

  const go = () =>
    start(async () => {
      setErr(null);
      const r = await printLabelOnZebra(labelId);
      if (!r.ok) return setErr(w.err.replace("{e}", r.error));
      setLocal("queued");
      router.refresh();
    });

  return (
    <span style={{ display: "inline-flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }}>
      <button type="button" className={s.ghostSm} disabled={busy || pending} onClick={go} title={printerOnline ? undefined : w.offline}>
        🖨 {st === "printed" || st === "failed" ? w.again : w.btn}
      </button>
      {st && st !== "cancelled" ? (
        <span className={s.muted} style={{ fontSize: 12 }} title={st === "failed" && error ? error : undefined}>
          {w[st]}
          {pending && !printerOnline ? ` · ${w.offline}` : ""}
        </span>
      ) : null}
      {err ? <span className={s.muted} style={{ fontSize: 12, color: "#8a2a1c" }}>{err}</span> : null}
    </span>
  );
}
