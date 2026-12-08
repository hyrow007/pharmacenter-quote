"use client";

// The directory screen: People (cards grouped by department, plus the AI
// agents and the shared lines) and the Org chart, with a search that filters
// both. Admins get Edit / Add / Mark as left.

import { useMemo, useState, useTransition } from "react";
import type { Lang } from "@/lib/i18n/dict";
import { DEPT_ORDER, deptLabel, makeDT, type DT } from "../_lib/i18n";
import { byOrder, isSharedExtension, type DirectoryEntry } from "../_lib/entries";
import { markLeft, saveEntry, type SaveResult } from "../actions";
import styles from "../directory.module.css";

type Props = { entries: DirectoryEntry[]; lang: Lang; admin: boolean };

function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function matches(e: DirectoryEntry, q: string, lang: Lang): boolean {
  if (!q) return true;
  const hay = fold(
    [e.display_name, e.title, e.department, deptLabel(e.department, lang), e.extension, e.email, e.phone]
      .filter(Boolean)
      .join(" "),
  );
  return fold(q)
    .split(/\s+/)
    .filter(Boolean)
    .every((tok) => hay.includes(tok));
}

export default function DirectoryView({ entries, lang, admin }: Props) {
  const t = makeDT(lang);
  const [tab, setTab] = useState<"people" | "chart">("people");
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState<DirectoryEntry | "new" | null>(null);

  const byId = useMemo(() => new Map(entries.map((e) => [e.id, e])), [entries]);
  const visible = entries.filter((e) => matches(e, q.trim(), lang));
  const people = visible.filter((e) => e.kind === "person");
  const agents = visible.filter((e) => e.kind === "agent");
  const shared = visible.filter((e) => e.kind === "shared");

  const depts = new Map<string, DirectoryEntry[]>();
  for (const p of people) {
    const d = p.department ?? "—";
    if (!depts.has(d)) depts.set(d, []);
    depts.get(d)!.push(p);
  }
  const deptKeys = [...depts.keys()].sort((a, b) => {
    const ia = DEPT_ORDER.indexOf(a);
    const ib = DEPT_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });

  const card = (e: DirectoryEntry) => (
    <Card key={e.id} e={e} t={t} manager={e.manager_id ? byId.get(e.manager_id) : undefined} admin={admin} onEdit={() => setEditing(e)} />
  );

  return (
    <div>
      <div className={styles.toolbar}>
        <div className={styles.tabs} role="tablist">
          <button role="tab" aria-selected={tab === "people"} className={tab === "people" ? styles.tabOn : styles.tab} onClick={() => setTab("people")}>
            {t("tabPeople")}
          </button>
          <button role="tab" aria-selected={tab === "chart"} className={tab === "chart" ? styles.tabOn : styles.tab} onClick={() => setTab("chart")}>
            {t("tabChart")}
          </button>
        </div>
        <input className={styles.search} type="search" value={q} onChange={(ev) => setQ(ev.target.value)} placeholder={t("search")} aria-label={t("search")} />
      </div>

      {admin ? (
        <div className={styles.adminBar}>
          <span>{t("adminNote")}</span>
          <button className={styles.btn} onClick={() => setEditing("new")}>
            + {t("add")}
          </button>
        </div>
      ) : null}

      {editing ? (
        <EditForm entry={editing === "new" ? null : editing} all={entries} t={t} lang={lang} onDone={() => setEditing(null)} />
      ) : null}

      {visible.length === 0 ? <p className={styles.empty}>{t("noMatch", { q })}</p> : null}

      {tab === "people" ? (
        <>
          {deptKeys.map((d) => (
            <section key={d} className={styles.section}>
              <h2 className={styles.sectionTitle}>
                {deptLabel(d, lang)} <span className={styles.count}>{t("peopleCount", { n: depts.get(d)!.length })}</span>
              </h2>
              <div className={styles.grid}>{depts.get(d)!.map(card)}</div>
            </section>
          ))}
          {agents.length ? (
            <section className={styles.section}>
              <h2 className={styles.sectionTitle}>{t("agentsTitle")}</h2>
              <p className={styles.note}>{t("agentsLede")}</p>
              <div className={styles.grid}>{agents.map(card)}</div>
            </section>
          ) : null}
          {shared.length ? (
            <section className={styles.section}>
              <h2 className={styles.sectionTitle}>{t("sharedTitle")}</h2>
              <div className={styles.grid}>{shared.map(card)}</div>
            </section>
          ) : null}
        </>
      ) : (
        <OrgChart entries={entries} highlight={q.trim() ? new Set(people.map((p) => p.id)) : null} t={t} />
      )}
    </div>
  );
}

function Card({
  e,
  t,
  manager,
  admin,
  onEdit,
}: {
  e: DirectoryEntry;
  t: DT;
  manager?: DirectoryEntry;
  admin: boolean;
  onEdit: () => void;
}) {
  const hasContact = e.extension || e.email || e.phone;
  return (
    <article className={e.kind === "agent" ? `${styles.card} ${styles.cardAgent}` : styles.card}>
      <div className={styles.cardHead}>
        <h3 className={styles.name}>{e.display_name}</h3>
        {admin ? (
          <button className={styles.linkBtn} onClick={onEdit}>
            {t("edit")}
          </button>
        ) : null}
      </div>
      {e.title ? <p className={styles.role}>{e.title}</p> : null}
      {e.kind === "person" && manager ? <p className={styles.meta}>{t("reportsTo", { name: manager.display_name })}</p> : null}
      {e.kind === "person" && e.on_board ? <p className={styles.badge}>{t("board")}</p> : null}
      <ul className={styles.contact}>
        {e.extension ? (
          <li>
            <span className={styles.mono}>{t("ext", { n: e.extension })}</span>
            {e.kind === "person" && isSharedExtension(e.extension) ? <span className={styles.meta}> · {t("sharedLine")}</span> : null}
          </li>
        ) : null}
        {e.email ? (
          <li>
            <a href={`mailto:${e.email}`}>{e.email}</a>
          </li>
        ) : null}
        {e.phone ? (
          <li>
            {t("text")}: <a className={styles.mono} href={`sms:${e.phone.replace(/[^\d+]/g, "")}`}>{e.phone}</a>
          </li>
        ) : null}
        {e.toll_free ? (
          <li>
            {t("tollFree")}: <a className={styles.mono} href={`tel:${e.toll_free.replace(/[^\d+]/g, "")}`}>{e.toll_free}</a>
          </li>
        ) : null}
        {!hasContact ? <li className={styles.meta}>{t("noContact")}</li> : null}
      </ul>
    </article>
  );
}

function OrgChart({ entries, highlight, t }: { entries: DirectoryEntry[]; highlight: Set<string> | null; t: DT }) {
  const people = entries.filter((e) => e.kind === "person");
  const kids = new Map<string | null, DirectoryEntry[]>();
  for (const p of people) {
    const k = p.manager_id && people.some((x) => x.id === p.manager_id) ? p.manager_id : null;
    if (!kids.has(k)) kids.set(k, []);
    kids.get(k)!.push(p);
  }
  for (const list of kids.values()) list.sort(byOrder);
  const board = people.filter((p) => p.on_board).sort(byOrder);
  const roots = kids.get(null) ?? [];

  const node = (p: DirectoryEntry, depth: number): React.ReactNode => {
    const children = kids.get(p.id) ?? [];
    const hit = highlight?.has(p.id);
    return (
      <li key={p.id}>
        <div className={`${styles.node}${hit ? ` ${styles.nodeHit}` : ""}${highlight && !hit ? ` ${styles.nodeDim}` : ""}`}>
          <span className={styles.nodeTitle}>{p.title ?? "—"}</span>
          <span className={styles.nodeName}>{p.display_name}</span>
        </div>
        {children.length && depth < 8 ? <ul>{children.map((c) => node(c, depth + 1))}</ul> : null}
      </li>
    );
  };

  return (
    <div className={styles.chartWrap}>
      <div className={styles.chart}>
        <div className={`${styles.node} ${styles.nodeBoard}`}>
          <span className={styles.nodeTitle}>{t("board")}</span>
          <span className={styles.nodeName}>{board.map((b) => b.display_name).join(" · ")}</span>
        </div>
        <ul className={styles.tree}>{roots.map((r) => node(r, 0))}</ul>
      </div>
    </div>
  );
}

function EditForm({ entry, all, t, lang, onDone }: { entry: DirectoryEntry | null; all: DirectoryEntry[]; t: DT; lang: Lang; onDone: () => void }) {
  const [pending, start] = useTransition();
  const [err, setErr] = useState<string | null>(null);
  const [confirmLeft, setConfirmLeft] = useState(false);
  const managers = all.filter((e) => e.kind === "person" && e.id !== entry?.id).sort((a, b) => a.display_name.localeCompare(b.display_name));
  const depts = [...new Set([...DEPT_ORDER, ...all.map((e) => e.department).filter((d): d is string => !!d)])];

  const explain = (r: SaveResult) => {
    if (r.ok) return null;
    if (r.error === "not_admin") return t("errNotAdmin");
    if (r.error === "name") return t("errName");
    if (r.error === "cycle") return t("errCycle");
    return t("errSave", { err: r.detail ?? "" });
  };

  return (
    <form
      className={styles.form}
      action={(fd) =>
        start(async () => {
          const r = await saveEntry(fd);
          if (r.ok) onDone();
          else setErr(explain(r));
        })
      }
    >
      {entry ? <input type="hidden" name="id" value={entry.id} /> : null}
      <div className={styles.formGrid}>
        <label>
          {t("fName")}
          <input name="display_name" defaultValue={entry?.display_name ?? ""} required />
        </label>
        <label>
          {t("fTitle")}
          <input name="title" defaultValue={entry?.title ?? ""} />
        </label>
        <label>
          {t("fDept")}
          <input name="department" list="dir-depts" defaultValue={entry?.department ?? ""} />
          <datalist id="dir-depts">
            {depts.map((d) => (
              <option key={d} value={d}>
                {deptLabel(d, lang)}
              </option>
            ))}
          </datalist>
        </label>
        <label>
          {t("fKind")}
          <select name="kind" defaultValue={entry?.kind ?? "person"}>
            <option value="person">{t("kindPerson")}</option>
            <option value="agent">{t("kindAgent")}</option>
            <option value="shared">{t("kindShared")}</option>
          </select>
        </label>
        <label>
          {t("fExt")}
          <input name="extension" defaultValue={entry?.extension ?? ""} inputMode="numeric" />
        </label>
        <label>
          {t("fEmail")}
          <input name="email" type="email" defaultValue={entry?.email ?? ""} />
        </label>
        <label>
          {t("fPhone")}
          <input name="phone" defaultValue={entry?.phone ?? ""} />
        </label>
        <label>
          {t("fTollFree")}
          <input name="toll_free" defaultValue={entry?.toll_free ?? ""} />
        </label>
        <label>
          {t("fManager")}
          <select name="manager_id" defaultValue={entry?.manager_id ?? ""}>
            <option value="">{t("fManagerNone")}</option>
            {managers.map((m) => (
              <option key={m.id} value={m.id}>
                {m.display_name}
                {m.title ? ` — ${m.title}` : ""}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("fOrder")}
          <input name="sort_order" type="number" defaultValue={entry?.sort_order ?? 100} />
        </label>
        <label className={styles.check}>
          <input name="on_board" type="checkbox" defaultChecked={entry?.on_board ?? false} />
          {t("fBoard")}
        </label>
      </div>
      {err ? <p className={styles.alert}>{err}</p> : null}
      <div className={styles.formActions}>
        <button className={styles.btn} type="submit" disabled={pending}>
          {pending ? t("saving") : t("save")}
        </button>
        <button className={styles.btnGhost} type="button" onClick={onDone} disabled={pending}>
          {t("cancel")}
        </button>
        {entry ? (
          <button
            className={styles.btnDanger}
            type="button"
            disabled={pending}
            onClick={() => {
              if (!confirmLeft) return setConfirmLeft(true);
              start(async () => {
                const r = await markLeft(entry.id);
                if (r.ok) onDone();
                else setErr(explain(r));
              });
            }}
          >
            {confirmLeft ? t("archiveConfirm") : t("archive")}
          </button>
        ) : null}
      </div>
    </form>
  );
}
