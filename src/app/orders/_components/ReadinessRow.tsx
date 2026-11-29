"use client";

import { useState } from "react";

// The five marks the Tuesday meeting sets live on each sales order.
//
// Three states per mark, not two: green ✓, red ✗, and unmarked. Unmarked is
// the one that earns its place -- sixty orders start with nothing set, and
// "nobody has looked" is a different answer from "this is fine". A default of
// green would assert sixty checks nobody made.
//
// Clicking cycles unmarked → ✓ → ✗ → unmarked, because during a meeting the
// fastest control is the one you can hit without aiming at a second target.
//
// A mark carries who set it and when, and FADES as it ages. A green check
// from three weeks ago reads as "fine" when it means "nobody has looked
// since", and that is the same quiet-wrong-answer failure as a stale key
// point. Hovering any mark says who set it and when.

export type ReadinessItem =
  | "materials_ca"
  | "materials_pc"
  | "financial"
  | "quality"
  | "warehouse";

export type ReadinessMark = {
  item: ReadinessItem;
  state: "ok" | "blocked";
  set_by_name: string | null;
  set_by: string;
  set_at: string;
};

const ORDER: ReadinessItem[] = [
  "materials_ca",
  "materials_pc",
  "financial",
  "quality",
  "warehouse",
];

// Past this, a mark is shown faded: older than the weekly cadence that
// produces it, so it has survived at least one meeting without confirmation.
const FADE_AFTER_DAYS = 10;

type State = "ok" | "blocked" | "unset";

export default function ReadinessRow({
  so,
  initial,
  labels,
  hint,
}: {
  so: string;
  initial: ReadinessMark[];
  labels: Record<ReadinessItem, string>;
  hint: { never: string; by: string; saving: string; failed: string };
}) {
  const [marks, setMarks] = useState<Record<string, ReadinessMark | undefined>>(
    () => Object.fromEntries(initial.map((m) => [m.item, m])),
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  function next(state: State): State {
    return state === "unset" ? "ok" : state === "ok" ? "blocked" : "unset";
  }

  async function cycle(item: ReadinessItem) {
    const current: State = marks[item]?.state ?? "unset";
    const want = next(current);
    const before = marks[item];

    // Optimistic: in a meeting the click has to feel instant. If the write
    // fails the mark goes back to what it was and says so, rather than
    // leaving a green check that was never saved.
    setMarks((m) => ({
      ...m,
      [item]:
        want === "unset"
          ? undefined
          : {
              item,
              state: want,
              set_by: "",
              set_by_name: null,
              set_at: new Date().toISOString(),
            },
    }));
    setBusy(item);
    setFailed(null);
    try {
      const res = await fetch(
        `/api/orders/${encodeURIComponent(so)}/readiness`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ item, state: want }),
        },
      );
      const j = (await res.json()) as {
        ok?: boolean;
        set_at?: string;
        by?: string;
      };
      if (!res.ok || !j.ok) throw new Error("write failed");
      if (want !== "unset" && j.set_at) {
        setMarks((m) => ({
          ...m,
          [item]: {
            item,
            state: want,
            set_by: j.by ?? "",
            set_by_name: j.by ?? null,
            set_at: j.set_at as string,
          },
        }));
      }
    } catch {
      setMarks((m) => ({ ...m, [item]: before }));
      setFailed(item);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: 8,
        marginBottom: 18,
      }}
    >
      {ORDER.map((item) => {
        const mark = marks[item];
        const state: State = mark?.state ?? "unset";
        const ageDays = mark
          ? (Date.now() - new Date(mark.set_at).getTime()) / 86400000
          : null;
        const faded = ageDays != null && ageDays > FADE_AFTER_DAYS;
        const title =
          failed === item
            ? hint.failed
            : mark
              ? `${hint.by} ${mark.set_by_name ?? mark.set_by} · ${new Date(
                  mark.set_at,
                ).toLocaleDateString()}`
              : hint.never;

        const bg =
          state === "ok" ? "#e7f0d8" : state === "blocked" ? "#fae3de" : "var(--cream-soft, #fbf6ec)";
        const border =
          state === "ok"
            ? "#9dba77"
            : state === "blocked"
              ? "#d3988f"
              : "var(--stone, #e3dcc9)";
        const glyph = state === "ok" ? "✓" : state === "blocked" ? "✗" : "–";
        const glyphColor =
          state === "ok" ? "#3f6b1f" : state === "blocked" ? "#a33a28" : "var(--ink-3, #8a9498)";

        return (
          <button
            key={item}
            type="button"
            onClick={() => cycle(item)}
            disabled={busy === item}
            title={title}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 8,
              padding: "6px 12px",
              borderRadius: 999,
              background: bg,
              border: `1px solid ${border}`,
              cursor: busy === item ? "wait" : "pointer",
              opacity: faded ? 0.55 : 1,
              font: "inherit",
            }}
          >
            <span
              aria-hidden="true"
              style={{ fontWeight: 800, color: glyphColor, fontSize: 14 }}
            >
              {glyph}
            </span>
            <span
              style={{
                fontSize: 11,
                fontWeight: 700,
                letterSpacing: "0.08em",
                textTransform: "uppercase",
                color: "var(--ink-2, #415056)",
              }}
            >
              {labels[item]}
            </span>
          </button>
        );
      })}
      {failed ? (
        <span style={{ alignSelf: "center", fontSize: 11, color: "#a33a28" }}>
          {hint.failed}
        </span>
      ) : null}
    </div>
  );
}
