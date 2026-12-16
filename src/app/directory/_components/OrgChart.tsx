"use client";

// The org chart, drawn for the screen rather than copied from the PDF.
//
// The PDF lays everything out as one wide tree: Andrea alone has seven
// reports side by side, so the chart ran ~15 boxes wide and needed a
// scrollbar. Here the top two tiers stay horizontal (Board, then the
// President with the CTO beside him, then the department heads in one row)
// and everyone below a head STACKS in a column under them. Seven columns,
// one screen.
//
// Every card in a tier is the same width and height. Titles wrap to two
// lines and stop; a box never grows to fit its words. That uniformity is
// what makes the connectors line up, and it is most of what makes the chart
// read as designed rather than accumulated.
//
// Brand: PharmaCenter teal (#0f4a56) carries authority -- the Board band and
// the executive cards. Sage (#7fb04f) marks the department heads. Names at
// the top are in the serif (Cormorant Garamond via var(--serif)); everything
// else is the sans. Extensions are in the mono, like every number in the
// ecosystem.
//
// Below ~1000px the row of heads cannot fit, so the layout stops pretending
// and becomes stacked sections, one per department.

import { useLayoutEffect, useRef, useState } from "react";
import type { Lang } from "@/lib/i18n/dict";
import { deptLabel, type DT } from "../_lib/i18n";
import { byOrder, isSharedExtension, type DirectoryEntry } from "../_lib/entries";
import s from "./OrgChart.module.css";

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0][0] ?? "";
  const last = parts.length > 1 ? parts[parts.length - 1][0] ?? "" : "";
  return (first + last).toUpperCase();
}

type Props = {
  entries: DirectoryEntry[];
  highlight: Set<string> | null;
  t: DT;
  lang: Lang;
};

export default function OrgChart({ entries, highlight, t, lang }: Props) {
  const people = entries.filter((e) => e.kind === "person");
  const ids = new Set(people.map((p) => p.id));
  const kids = new Map<string | null, DirectoryEntry[]>();
  for (const p of people) {
    const k = p.manager_id && ids.has(p.manager_id) ? p.manager_id : null;
    if (!kids.has(k)) kids.set(k, []);
    kids.get(k)!.push(p);
  }
  for (const list of kids.values()) list.sort(byOrder);

  const countUnder = (id: string): number =>
    (kids.get(id) ?? []).reduce((n, c) => n + 1 + countUnder(c.id), 0);

  const board = people.filter((p) => p.on_board).sort(byOrder);
  const roots = kids.get(null) ?? [];
  // The President is the root with the most people under them; any other
  // root (the CTO) sits beside him, under the Board.
  const primary = [...roots].sort((a, b) => countUnder(b.id) - countUnder(a.id) || a.sort_order - b.sort_order)[0];
  const beside = roots.filter((r) => r.id !== primary?.id);
  const heads = primary ? kids.get(primary.id) ?? [] : [];

  // Everyone under a head, depth-first, with their depth for indenting.
  const teamOf = (id: string, depth = 1): Array<{ e: DirectoryEntry; depth: number }> =>
    (kids.get(id) ?? []).flatMap((c) => [{ e: c, depth }, ...teamOf(c.id, depth + 1)]);

  const state = (id: string) => (!highlight ? "" : highlight.has(id) ? s.hit : s.dim);

  // Fit to width: measure the chart at its natural size and scale it down
  // when the window is narrower, so it is never scrolled sideways.
  const wrapRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<{ scale: number; height: number | null }>({ scale: 1, height: null });
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const inner = innerRef.current;
    if (!wrap || !inner) return;
    const measure = () => {
      if (window.innerWidth < 1000) return setFit({ scale: 1, height: null });
      const natural = inner.scrollWidth;
      const scale = Math.min(1, wrap.clientWidth / natural);
      setFit({ scale, height: inner.offsetHeight * scale });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(wrap);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [entries.length]);

  if (!primary) return null;

  return (
    <div className={s.bleed}>
      <div ref={wrapRef} className={s.wrap} style={fit.height ? { height: fit.height } : undefined}>
        <div
          ref={innerRef}
          className={s.chart}
          style={fit.scale < 1 ? { transform: `scale(${fit.scale})` } : undefined}
        >
          {/* Board of Directors */}
          <div className={s.board}>
            <span className={s.boardLabel}>{t("board")}</span>
            <span className={s.boardNames}>
              {board.map((b, i) => (
                <span key={b.id} className={state(b.id)}>
                  {i > 0 ? <span className={s.dot} aria-hidden="true">·</span> : null}
                  {b.display_name}
                </span>
              ))}
            </span>
          </div>

          {/* President, with the CTO beside him */}
          <div className={s.execRow}>
            <ExecCard e={primary} className={state(primary.id)} t={t} />
            {beside.map((b) => (
              <div key={b.id} className={s.beside}>
                <ExecCard e={b} className={state(b.id)} t={t} small />
              </div>
            ))}
          </div>

          {/* Department heads, each with their team stacked underneath */}
          <div className={s.heads} style={{ ["--cols" as string]: heads.length }}>
            {heads.map((h) => {
              const team = teamOf(h.id);
              return (
                <section key={h.id} className={s.col}>
                  <article className={`${s.head} ${state(h.id)}`}>
                    <span className={s.dept}>{deptLabel(h.department, lang)}</span>
                    <span className={s.avatarHead} aria-hidden="true">{initials(h.display_name)}</span>
                    <span className={s.headName}>{h.display_name}</span>
                    <span className={s.headTitle}>{h.title ?? "—"}</span>
                    {h.extension ? (
                      <span className={s.ext}>
                        {t("ext", { n: h.extension })}
                        {isSharedExtension(h.extension) ? ` · ${t("sharedLine")}` : ""}
                      </span>
                    ) : null}
                  </article>
                  {team.length ? (
                    <ul className={s.team}>
                      {team.map(({ e, depth }) => (
                        <li key={e.id} className={`${s.member} ${state(e.id)}`} style={depth > 1 ? { marginLeft: (depth - 1) * 14 } : undefined}>
                          <span className={s.avatar} aria-hidden="true">{initials(e.display_name)}</span>
                          <span className={s.memberText}>
                            <span className={s.memberName}>{e.display_name}</span>
                            <span className={s.memberTitle}>{e.title ?? "—"}</span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </section>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function ExecCard({ e, className, t, small }: { e: DirectoryEntry; className: string; t: DT; small?: boolean }) {
  return (
    <article className={`${small ? s.execSmall : s.exec} ${className}`}>
      <span className={s.avatarExec} aria-hidden="true">{initials(e.display_name)}</span>
      <span className={s.execText}>
        <span className={s.execName}>{e.display_name}</span>
        <span className={s.execTitle}>{e.title ?? "—"}</span>
        {e.extension ? <span className={s.execExt}>{t("ext", { n: e.extension })}</span> : null}
      </span>
    </article>
  );
}
