"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { makeT, type Lang } from "@/lib/i18n/dict";

// Resolve / reopen / note, without going through the chat.
//
// Anyone signed in can resolve an issue -- that was a deliberate choice, and
// what makes it safe is that every one of these writes an activity-log row
// with a name on it. So none of the three is a bare button: each asks for a
// line of text first, because "resolved" with no explanation is the exact
// failure this register exists to prevent.

type Mode = "resolve" | "reopen" | "note";

export default function IssueActions({
  issueId,
  resolved,
  lang,
}: {
  issueId: string;
  resolved: boolean;
  lang: Lang;
}) {
  const t = makeT(lang);
  const router = useRouter();
  const [mode, setMode] = useState<Mode | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const line = "1px solid var(--stone-2, #efe9da)";

  const submit = async () => {
    if (!text.trim() || !mode || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/issues/${issueId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: mode, body: text.trim() }),
      });
      const json = (await res.json()) as { ok: boolean; error?: string };
      if (!json.ok) throw new Error(json.error ?? `http ${res.status}`);
      setMode(null);
      setText("");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const chip = (active: boolean): React.CSSProperties => ({
    border: active ? "1px solid var(--teal-700, #1d6c7b)" : line,
    background: active ? "#e6f1f3" : "#fff",
    color: active ? "var(--teal-900, #0f4a56)" : "var(--ink-2, #415056)",
    borderRadius: 999,
    padding: "7px 14px",
    fontSize: 12.5,
    fontWeight: 700,
    cursor: "pointer",
  });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" style={chip(mode === "note")} onClick={() => setMode(mode === "note" ? null : "note")}>
          {t("issueAddNote")}
        </button>
        {resolved ? (
          <button
            type="button"
            style={chip(mode === "reopen")}
            onClick={() => setMode(mode === "reopen" ? null : "reopen")}
          >
            {t("issueReopen")}
          </button>
        ) : (
          <button
            type="button"
            style={chip(mode === "resolve")}
            onClick={() => setMode(mode === "resolve" ? null : "resolve")}
          >
            {t("issueResolve")}
          </button>
        )}
      </div>

      {mode ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <textarea
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={2}
            placeholder={
              mode === "resolve"
                ? t("issueResolvePrompt")
                : mode === "reopen"
                  ? t("issueReopenPrompt")
                  : t("issueNotePrompt")
            }
            style={{
              border: line,
              borderRadius: 10,
              padding: "10px 12px",
              fontSize: 13.5,
              lineHeight: 1.5,
              fontFamily: "inherit",
              resize: "vertical",
              color: "var(--ink-1, #1f2a2d)",
            }}
          />
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <button
              type="button"
              disabled={busy || !text.trim()}
              onClick={() => void submit()}
              style={{
                border: "1px solid var(--teal-700, #1d6c7b)",
                background: busy || !text.trim() ? "#f1efe8" : "var(--teal-700, #1d6c7b)",
                color: busy || !text.trim() ? "var(--ink-3, #8a9498)" : "#fff",
                borderRadius: 10,
                padding: "8px 16px",
                fontSize: 12.5,
                fontWeight: 700,
                cursor: busy || !text.trim() ? "default" : "pointer",
              }}
            >
              {busy ? "…" : t("issueSave")}
            </button>
            {error ? (
              <span style={{ fontSize: 11.5, color: "#8b2f2f" }}>{error}</span>
            ) : mode === "resolve" ? (
              <span style={{ fontSize: 11.5, color: "var(--ink-3, #8a9498)" }}>
                {t("issueResolveWarn")}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
