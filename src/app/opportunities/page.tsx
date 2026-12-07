import { redirect } from "next/navigation";
import { headers } from "next/headers";
import AppHeader from "../_components/AppHeader";
import { createClient } from "@/lib/supabase/server";
import { getLangFromCookie } from "@/lib/i18n/server";
import { makeT, type Lang } from "@/lib/i18n/dict";
import { describeFreshness } from "@/lib/freshness";
import { easternDate } from "@/app/admin/monday/_lib/plan";
import { serviceClient } from "@/app/kpi/_lib/service";
import { itemUrl, type BoardItem } from "./_lib/board";
import { pullOpportunities } from "./_lib/pull";
import { makeOT, type OT } from "./_lib/i18n";
import s from "./opportunities.module.css";

// /opportunities -- served at opportunity.pharmacenter.app/ by the host rewrite
// in middleware.ts. A read-only lens over the Monday `Oportunites` board.
//
// The first screen is the follow-up that didn't happen: overdue Next Follow-up
// dates, grouped by owner. Every row opens its Monday item, because the board
// is where people work -- nothing here edits anything.
//
// The board is read live on every view (and the read is recorded, see
// _lib/pull.ts). If Monday cannot be read, the last stored copy is shown under
// a banner that says so, with its age. A failed read must never look like a
// quiet pipeline.

export const dynamic = "force-dynamic";
export const metadata = { title: "Opportunities" };

// Groups that are not live pipeline. Left out of every list.
const NOPE_GROUP = "group_mm16m8w6";
const CLOSED_GROUP = "group_mm16hhwc";

// Business Development Projects: any group whose title says so. Matched by
// title, not id, because the group does not exist on the board yet -- the
// section appears the moment someone creates it, with no deploy.
const isBdGroup = (title: string | null) => !!title && /business\s*development/i.test(title);

type Row = BoardItem;

function fmtDay(iso: string, lang: Lang): string {
  return new Intl.DateTimeFormat(lang === "es" ? "es-US" : "en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(
    new Date(`${iso}T12:00:00Z`),
  );
}

function fmtWhen(iso: string, lang: Lang): string {
  return new Intl.DateTimeFormat(lang === "es" ? "es-US" : "en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
  }).format(new Date(iso));
}

/** Whole days from a to b, both YYYY-MM-DD. */
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
}

function addDays(iso: string, n: number): string {
  return new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Group rows by owner. An item with two owners appears under both. */
function byOwner(rows: Row[], noOwner: string): [string, Row[]][] {
  const m = new Map<string, Row[]>();
  for (const r of rows) {
    const keys = r.owners.length ? r.owners : [noOwner];
    for (const k of keys) m.set(k, [...(m.get(k) ?? []), r]);
  }
  // Most rows first; "No owner" last regardless.
  return [...m.entries()].sort((a, b) =>
    a[0] === noOwner ? 1 : b[0] === noOwner ? -1 : b[1].length - a[1].length || a[0].localeCompare(b[0]),
  );
}

function OppRow({
  r,
  today,
  quotes,
  t,
  lang,
}: {
  r: Row;
  today: string;
  quotes: Map<string, string>;
  t: OT;
  lang: Lang;
}) {
  const due = r.next_follow_up;
  const d = due ? daysBetween(due, today) : 0; // positive = late
  return (
    <div className={s.row}>
      <div className={s.rowMain}>
        <div className={s.name}>
          <a href={itemUrl(r.item_id)} target="_blank" rel="noopener noreferrer" title={t("openInMonday")}>
            {r.name}
          </a>
          {r.quote_numbers.map((q) =>
            quotes.has(q) ? (
              <a key={q} className={s.chip} href={`https://quote.pharmacenter.app/workflow/${quotes.get(q)}`} target="_blank" rel="noopener noreferrer">
                {q}
              </a>
            ) : (
              <span key={q} className={`${s.chip} ${s.chipMissing}`} title={t("quoteNotFound", { q })}>
                {q}
              </span>
            ),
          )}
          {r.brief_url ? (
            <a className={s.chip} href={r.brief_url} target="_blank" rel="noopener noreferrer">
              {t("brief")}
            </a>
          ) : null}
          {r.company && r.company !== r.name ? <div className={s.company}>{r.company}</div> : null}
        </div>
        <div className={`${s.dim} ${s.hideNarrow}`}>{r.classification ?? "—"}</div>
        {due ? (
          <div className={d > 0 ? s.late : s.soon}>
            {fmtDay(due, lang)} · {d > 0 ? t("daysLate", { n: d }) : d === 0 ? t("today") : t("inDays", { n: -d })}
          </div>
        ) : (
          <div className={s.dim}>{t("noFollowUp")}</div>
        )}
        <div className={`${s.dim} ${s.hideNarrow}`}>{r.last_interaction ? fmtDay(r.last_interaction, lang) : "—"}</div>
      </div>
      <details className={s.details}>
        <summary>
          {r.last_update_at
            ? t("latestUpdate", { who: r.last_update_by ?? "—", when: fmtWhen(r.last_update_at, lang) })
            : t("noUpdates")}
        </summary>
        {r.latest_update_text ? <p className={s.update}>{r.latest_update_text}</p> : null}
        {r.update_count > 1 ? <p className={s.note}>{t("updatesCount", { n: r.update_count })}</p> : null}
      </details>
    </div>
  );
}

function OwnerPanels({
  rows,
  today,
  quotes,
  t,
  lang,
  countKey,
  countClass,
}: {
  rows: Row[];
  today: string;
  quotes: Map<string, string>;
  t: OT;
  lang: Lang;
  countKey: "nOverdue" | "nDue" | "nProjects";
  countClass: string;
}) {
  return (
    <>
      {byOwner(rows, t("noOwner")).map(([owner, list]) => (
        <div key={owner} className={s.panel}>
          <div className={s.panelHead}>
            <span className={s.owner}>{owner}</span>
            <span className={countClass}>{t(countKey, { n: list.length })}</span>
          </div>
          <div className={`${s.rowMain} ${s.head}`}>
            <div>{t("colOpportunity")}</div>
            <div className={s.hideNarrow}>{t("colClass")}</div>
            <div>{t("colDue")}</div>
            <div className={s.hideNarrow}>{t("colLastTouch")}</div>
          </div>
          {list.map((r) => (
            <OppRow key={r.item_id} r={r} today={today} quotes={quotes} t={t} lang={lang} />
          ))}
        </div>
      ))}
    </>
  );
}

export default async function OpportunitiesPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const host = (await headers()).get("host") ?? "";
  const onHost = host.startsWith("opportunity.") || host.startsWith("opportunities.");
  if (!user || !user.email?.endsWith("@pharmacenterusa.com")) {
    redirect(onHost ? "/?showSignIn=1" : "/");
  }
  const lang = await getLangFromCookie();
  const t = makeOT(lang);
  const dt = makeT(lang);

  // Live read (and record). On failure, fall back to the stored copy.
  const pull = await pullOpportunities(serviceClient(), "view");
  let items: Row[] = [];
  let banner: string | null = null;
  let readAt: string | null = null;
  if (pull.ok) {
    items = pull.items;
    readAt = pull.at;
    if (pull.recordError) banner = t("recordFailed", { err: pull.recordError });
  } else {
    const [{ data: stored }, { data: lastOk }] = await Promise.all([
      supabase.from("opportunity_items").select("*").is("removed_at", null),
      supabase.from("opportunity_pulls").select("started_at").eq("ok", true).order("started_at", { ascending: false }).limit(1),
    ]);
    items = ((stored ?? []) as Row[]).map((r) => ({
      ...r,
      owners: r.owners ?? [],
      quote_numbers: r.quote_numbers ?? [],
      quote_source: r.quote_source ?? null,
      outcome: r.outcome ?? null,
      outcome_reason: r.outcome_reason ?? null,
      brief_url: null,
      latest_update_text: null,
    }));
    readAt = (lastOk?.[0] as { started_at: string } | undefined)?.started_at ?? null;
    banner = readAt
      ? t("liveFailed", { err: pull.error, when: describeFreshness(readAt, dt, lang).relative })
      : t("liveFailedNoCopy", { err: pull.error });
  }

  // The quote bridge: Q-numbers parsed from item names, checked against real
  // quotes so a typo shows as a struck-through chip instead of a dead link.
  const qnums = [...new Set(items.flatMap((i) => i.quote_numbers))];
  const quotes = new Map<string, string>();
  if (qnums.length) {
    const { data } = await supabase
      .from("workflows")
      .select("id, quote_number")
      .in("quote_number", qnums.map((q) => Number(q.slice(1))));
    for (const w of (data ?? []) as { id: string; quote_number: number }[]) {
      quotes.set(`Q${String(w.quote_number).padStart(4, "0")}`, String(w.id));
    }
  }

  const today = easternDate(new Date().toISOString());
  const weekOut = addDays(today, 7);
  // Live pipeline: not in the Nope or Closed groups, not classified Nope (two
  // items carry that classification outside the Nope group), and no Outcome --
  // an item with an outcome has ended, wherever it sits.
  const live = items.filter(
    (i) => i.group_id !== NOPE_GROUP && i.group_id !== CLOSED_GROUP && i.classification !== "Nope" && !i.outcome,
  );
  const byDue = (a: Row, b: Row) => (a.next_follow_up! < b.next_follow_up! ? -1 : 1);
  const overdue = live.filter((i) => i.next_follow_up && i.next_follow_up < today).sort(byDue);
  const dueSoon = live.filter((i) => i.next_follow_up && i.next_follow_up >= today && i.next_follow_up <= weekOut).sort(byDue);
  // BD projects are not leads: Classification (Hot/Warm/Cold) does not apply.
  const unclassified = live.filter((i) => !i.classification && !isBdGroup(i.group_title));
  const noOwner = live.filter((i) => i.owners.length === 0);
  // Every live BD project, follow-up date or not -- soonest due first, undated last.
  const bdGroupExists = items.some((i) => isBdGroup(i.group_title));
  const bd = live
    .filter((i) => isBdGroup(i.group_title))
    .sort((a, b) => (a.next_follow_up ?? "9999") < (b.next_follow_up ?? "9999") ? -1 : 1);

  return (
    <div className="app-shell">
      <AppHeader user={{ email: user!.email! }} appContext="opportunities" />
      <main className="page">
        <div className="page__inner">
          <div style={{ marginBottom: 20 }}>
            <p className="eyebrow" style={{ marginBottom: 6 }}>{t("eyebrow")}</p>
            <h1 className="page-header__title" style={{ marginBottom: 6 }}>{t("title")}</h1>
            <p className="lede" style={{ marginTop: 4, marginBottom: 0 }}>{t("lede")}</p>
            {pull.ok ? (
              <p className={s.meta}>{t("readNow", { when: describeFreshness(readAt, dt, lang).relative, n: items.length })}</p>
            ) : null}
          </div>

          {banner ? (
            <p className={s.alert} role="alert">
              {banner}
            </p>
          ) : null}

          <div className={s.stats}>
            <div className={`${s.stat} ${overdue.length ? s.statBad : ""}`}>
              <div className={s.statLabel}>{t("statOverdue")}</div>
              <div className={s.statValue}>{overdue.length}</div>
            </div>
            <div className={s.stat}>
              <div className={s.statLabel}>{t("statDueWeek")}</div>
              <div className={s.statValue}>{dueSoon.length}</div>
            </div>
            <div className={`${s.stat} ${unclassified.length ? s.statWarn : ""}`}>
              <div className={s.statLabel}>{t("statUnclassified")}</div>
              <div className={s.statValue}>{unclassified.length}</div>
            </div>
            <div className={`${s.stat} ${noOwner.length ? s.statWarn : ""}`}>
              <div className={s.statLabel}>{t("statNoOwner")}</div>
              <div className={s.statValue}>{noOwner.length}</div>
            </div>
          </div>

          <section className={s.section} aria-labelledby="overdue">
            <h2 id="overdue" className={s.sectionTitle}>{t("overdueTitle")}</h2>
            {overdue.length ? (
              <OwnerPanels rows={overdue} today={today} quotes={quotes} t={t} lang={lang} countKey="nOverdue" countClass={s.countBad} />
            ) : (
              <p className={s.empty}>{t("overdueNone")}</p>
            )}
          </section>

          <section className={s.section} aria-labelledby="due">
            <h2 id="due" className={s.sectionTitle}>{t("dueTitle")}</h2>
            {dueSoon.length ? (
              <OwnerPanels rows={dueSoon} today={today} quotes={quotes} t={t} lang={lang} countKey="nDue" countClass={s.countDue} />
            ) : (
              <p className={s.empty}>{t("dueNone")}</p>
            )}
          </section>

          <section className={s.section} aria-labelledby="bd">
            <h2 id="bd" className={s.sectionTitle}>{t("bdTitle")}</h2>
            {bd.length ? (
              <OwnerPanels rows={bd} today={today} quotes={quotes} t={t} lang={lang} countKey="nProjects" countClass={s.countDue} />
            ) : (
              <p className={s.empty}>{bdGroupExists ? t("bdNone") : t("bdNoGroup")}</p>
            )}
          </section>

          <section className={s.section} aria-labelledby="triage">
            <h2 id="triage" className={s.sectionTitle}>{t("triageTitle")}</h2>
            <div className={`${s.panel} ${s.triage}`}>
              <details>
                <summary>{t("unclassifiedTitle", { n: unclassified.length })}</summary>
                {unclassified.length ? (
                  <ul>
                    {unclassified.map((r) => (
                      <li key={r.item_id}>
                        <a href={itemUrl(r.item_id)} target="_blank" rel="noopener noreferrer">{r.name}</a>
                        {r.owners.length ? ` — ${r.owners.join(", ")}` : ""}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className={s.empty}>{t("triageNone")}</p>
                )}
              </details>
              <details>
                <summary>{t("noOwnerTitle", { n: noOwner.length })}</summary>
                {noOwner.length ? (
                  <ul>
                    {noOwner.map((r) => (
                      <li key={r.item_id}>
                        <a href={itemUrl(r.item_id)} target="_blank" rel="noopener noreferrer">{r.name}</a>
                        {r.last_interaction ? ` — ${fmtDay(r.last_interaction, lang)}` : ""}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className={s.empty}>{t("triageNone")}</p>
                )}
              </details>
            </div>
            <p className={s.note}>{t("excludedNote")}</p>
            <p className={s.note}>{t("outcomesNote")}</p>
          </section>
        </div>
      </main>
    </div>
  );
}
