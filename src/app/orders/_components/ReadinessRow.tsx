"use client";

import { useEffect, useRef, useState } from "react";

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
  | "warehouse"
  | "production";

export type ReadinessMark = {
  item: ReadinessItem;
  state: "ok" | "blocked";
  note: string | null;
  /** Spanish of note. NULL means untranslated -- fall back to note. */
  note_es?: string | null;
  set_by_name: string | null;
  set_by: string;
  set_at: string;
};

// Roughly the order an order moves through: both sides of the materials,
// then money, then quality, then what is physically in the building, then
// whether it is actually running.
const ORDER: ReadinessItem[] = [
  "materials_ca",
  "materials_pc",
  "financial",
  "quality",
  "warehouse",
  "production",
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
  lang,
}: {
  so: string;
  initial: ReadinessMark[];
  labels: Record<ReadinessItem, string>;
  hint: { never: string; by: string; saving: string; failed: string };
  lang: "en" | "es";
}) {
  // Falls back to the English note when there is no Spanish one: these rows
  // predate note_es and nothing was backfilled, so an older reason shows in
  // the language it was written in rather than vanishing.
  const noteFor = (m: ReadinessMark | undefined): string | null =>
    m ? (lang === "es" ? (m.note_es ?? m.note) : m.note) : null;
  const [marks, setMarks] = useState<Record<string, ReadinessMark | undefined>>(
    () => Object.fromEntries(initial.map((m) => [m.item, m])),
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  // Take the server's word for it when the page refreshes.
  //
  // These marks can change from two places: a click here, and the assistant's
  // set_readiness tool. After the assistant writes one, SoChat calls
  // router.refresh(), the server re-renders and hands this component a new
  // `initial` -- but a useState INITIALIZER only runs on mount, so without
  // this the row kept showing the state it was born with. The reason the
  // assistant had just written never appeared, and the row still named
  // whoever set the mark before. It looked like the assistant had claimed a
  // change it never made; it had made it, and this component was not
  // listening.
  //
  // Skipped while one of our own writes is in flight, so a refresh landing
  // mid-click cannot stomp the optimistic mark; `busy` is in the deps, so the
  // sync happens as soon as that write settles.
  const signature = JSON.stringify(initial);
  const appliedSignature = useRef(signature);
  useEffect(() => {
    if (busy) return;
    if (appliedSignature.current === signature) return;
    appliedSignature.current = signature;
    setMarks(Object.fromEntries(initial.map((m) => [m.item, m])));
  }, [signature, initial, busy]);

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
              note: before?.note ?? null,
              note_es: before?.note_es ?? null,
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
        note?: string | null;
        note_es?: string | null;
      };
      if (!res.ok || !j.ok) throw new Error("write failed");
      if (want !== "unset" && j.set_at) {
        setMarks((m) => ({
          ...m,
          [item]: {
            item,
            state: want,
            // The route echoes the notes it kept, so a click that was only
            // meant to change the mark cannot drop the reason off the row.
            note: j.note !== undefined ? j.note : (before?.note ?? null),
            note_es: j.note_es !== undefined ? j.note_es : (before?.note_es ?? null),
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
        display: "grid",
        gap: 4,
        marginBottom: 18,
        border: "1px solid var(--stone, #e3dcc9)",
        borderRadius: 10,
        padding: "8px 10px",
        background: "var(--paper, #fffdf8)",
      }}
    >
      {ORDER.map((item) => {
        const mark = marks[item];
        const state: State = mark?.state ?? "unset";
        const ageDays = mark
          ? (Date.now() - new Date(mark.set_at).getTime()) / 86400000
          : null;
        const faded = ageDays != null && ageDays > FADE_AFTER_DAYS;

        const glyph = state === "ok" ? "✓" : state === "blocked" ? "✗" : "–";
        const glyphColor =
          state === "ok"
            ? "#3f6b1f"
            : state === "blocked"
              ? "#a33a28"
              : "var(--ink-3, #8a9498)";
        const glyphBg =
          state === "ok"
            ? "#e7f0d8"
            : state === "blocked"
              ? "#fae3de"
              : "var(--cream-soft, #fbf6ec)";
        const glyphBorder =
          state === "ok"
            ? "#9dba77"
            : state === "blocked"
              ? "#d3988f"
              : "var(--stone, #e3dcc9)";

        // The reason is the point of the row. A bare ✗ says an order is
        // stuck without saying on what, which is exactly the question the
        // meeting is trying to answer -- so the note sits beside the mark
        // rather than hidden in a tooltip.
        const reason =
          failed === item
            ? hint.failed
            : (noteFor(mark) ?? (mark ? "" : hint.never));

        return (
          <button
            key={item}
            type="button"
            onClick={() => cycle(item)}
            disabled={busy === item}
            style={{
              display: "grid",
              gridTemplateColumns: "26px 250px 1fr auto",
              alignItems: "baseline",
              gap: 10,
              width: "100%",
              textAlign: "left",
              padding: "6px 6px",
              borderRadius: 8,
              border: "1px solid transparent",
              background: "transparent",
              cursor: busy === item ? "wait" : "pointer",
              font: "inherit",
              opacity: faded ? 0.6 : 1,
            }}
          >
            <span
              aria-hidden="true"
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                width: 22,
                height: 22,
                borderRadius: 999,
                background: glyphBg,
                border: `1px solid ${glyphBorder}`,
                color: glyphColor,
                fontWeight: 800,
                fontSize: 13,
                alignSelf: "center",
              }}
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
            <span
              style={{
                fontSize: 12.5,
                color:
                  failed === item
                    ? "#a33a28"
                    : noteFor(mark)
                      ? "var(--ink-2, #415056)"
                      : "var(--ink-3, #8a9498)",
              }}
            >
              {reason}
            </span>
            <span
              style={{
                fontSize: 11,
                color: "var(--ink-3, #8a9498)",
                whiteSpace: "nowrap",
              }}
            >
              {mark
                ? `${mark.set_by_name ?? mark.set_by} · ${new Date(
                    mark.set_at,
                  ).toLocaleDateString()}`
                : ""}
            </span>
          </button>
        );
      })}
    </div>
  );
}
