import { notFound, redirect } from "next/navigation";
import { headers } from "next/headers";
import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import AppHeader from "../../_components/AppHeader";
import IssueChat from "../_components/IssueChat";
import IssueActions from "../_components/IssueActions";
import { loadIssue, loadPartFacts } from "../_lib/issueContext";
import { getLangFromCookie } from "@/lib/i18n/server";
import { makeT } from "@/lib/i18n/dict";

// /issues/[id] -- one part issue.
//
// The issue itself, who is exposed to it right now (every open order carrying
// the part), the activity log, and the chat it is discussed in. Anyone signed
// in can resolve it; the log is what makes that safe.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Params = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Params) {
  const { id } = await params;
  if (!UUID_RE.test(id)) return { title: "Part Issues" };
  const supabase = await createClient();
  const { data } = await supabase.from("part_issues").select("part_num, title").eq("id", id).maybeSingle();
  const row = data as { part_num: string; title: string } | null;
  return { title: row ? `${row.part_num} — ${row.title}` : "Part Issues" };
}

function fmtStamp(iso: string, lang: string): string {
  return new Date(iso).toLocaleString(lang === "es" ? "es" : "en-US", {
    month: "numeric",
    day: "numeric",
    year: "2-digit",
    hour: "numeric",
    minute: "2-digit",
  });
}

function fmtDate(iso: string | null, lang: string): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString(lang === "es" ? "es" : "en-US", {
    month: "numeric",
    day: "numeric",
    year: "2-digit",
    timeZone: "UTC",
  });
}

export default async function IssuePage({ params }: Params) {
  const lang = await getLangFromCookie();
  const t = makeT(lang);
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const hostHeader = (await headers()).get("host") ?? "";
  const onIssueHost = hostHeader.startsWith("issue.") || hostHeader.startsWith("issues.");
  if (!user || !user.email?.endsWith("@pharmacenterusa.com")) {
    redirect(onIssueHost ? "/?showSignIn=1" : "/");
  }

  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();

  const issue = await loadIssue(supabase, id);
  if (!issue) notFound();
  const part = await loadPartFacts(supabase, issue.part_num);

  // Sales orders live on the orders host. From the issues host a relative
  // /meetings/... link would be rewritten into /issues/meetings/... and 404,
  // so cross-app links go out absolute.
  const soHref = (so: string) =>
    onIssueHost
      ? `https://orders.pharmacenter.app/meetings/sales-orders/orders/${so}`
      : `/meetings/sales-orders/orders/${so}`;

  const resolved = Boolean(issue.resolved_at);
  const line = "1px solid var(--stone-2, #efe9da)";
  const accent = resolved ? "#4a7c59" : "#b4442f";

  const EVENT_LABEL: Record<string, string> = {
    opened: t("issueEvtOpened"),
    edited: t("issueEvtEdited"),
    note: t("issueEvtNote"),
    resolved: t("issueEvtResolved"),
    reopened: t("issueEvtReopened"),
  };

  return (
    <>
      <AppHeader user={{ email: user.email! }} appContext="issues" />
      <main style={{ maxWidth: 940, margin: "0 auto", padding: "20px 20px 64px" }}>
        <Link
          href={onIssueHost ? "/" : "/issues"}
          style={{ fontSize: 12, color: "var(--teal-700, #1d6c7b)", textDecoration: "none" }}
        >
          ← {t("issuesBack")}
        </Link>

        <header style={{ margin: "12px 0 18px" }}>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <span
              style={{
                fontSize: 11,
                fontWeight: 800,
                letterSpacing: 0.4,
                textTransform: "uppercase",
                color: "#fff",
                background: accent,
                borderRadius: 999,
                padding: "4px 11px",
              }}
            >
              {resolved ? t("issueStateResolved") : t("issueStateOpen")}
            </span>
            <span
              style={{
                fontSize: 15,
                fontWeight: 800,
                color: "var(--teal-900, #0f4a56)",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {issue.part_num}
            </span>
            {part.description ? (
              <span style={{ fontSize: 13, color: "var(--ink-3, #8a9498)" }}>{part.description}</span>
            ) : null}
          </div>
          <h1
            style={{
              fontFamily: "var(--serif, 'Cormorant Garamond', Georgia, serif)",
              fontSize: 30,
              fontWeight: 600,
              color: "var(--teal-900, #0f4a56)",
              margin: "8px 0 6px",
              lineHeight: 1.25,
            }}
          >
            {issue.title}
          </h1>
          <div style={{ fontSize: 11.5, color: "var(--ink-3, #8a9498)" }}>
            {t("issueOpenedBy", {
              who: issue.opened_by_name ?? issue.opened_by,
              when: fmtDate(issue.opened_at, lang),
            })}
            {issue.noticed_on_so ? (
              <>
                {" · "}
                <a
                  href={soHref(issue.noticed_on_so)}
                  style={{ color: "var(--teal-700, #1d6c7b)", textDecoration: "none" }}
                >
                  {t("issueNoticedOn", { so: issue.noticed_on_so })}
                </a>
              </>
            ) : null}
          </div>
        </header>

        {issue.detail ? (
          <section
            style={{
              border: line,
              borderRadius: 12,
              background: "#fff",
              padding: "14px 16px",
              marginBottom: 16,
              whiteSpace: "pre-wrap",
              fontSize: 14,
              lineHeight: 1.6,
              color: "var(--ink-1, #1f2a2d)",
            }}
          >
            {issue.detail}
          </section>
        ) : null}

        {resolved && issue.resolution ? (
          <section
            style={{
              border: "1px solid #cfe0d4",
              borderRadius: 12,
              background: "#f4f9f5",
              padding: "12px 16px",
              marginBottom: 16,
            }}
          >
            <div style={{ fontSize: 11, fontWeight: 800, color: "#4a7c59", textTransform: "uppercase", letterSpacing: 0.4 }}>
              {t("issueResolutionTitle")}
            </div>
            <div style={{ fontSize: 13.5, lineHeight: 1.55, color: "var(--ink-1, #1f2a2d)", marginTop: 4 }}>
              {issue.resolution}
            </div>
            <div style={{ fontSize: 11, color: "var(--ink-3, #8a9498)", marginTop: 5 }}>
              {t("issueResolvedBy", {
                who: issue.resolved_by_name ?? issue.resolved_by ?? "—",
                when: fmtDate(issue.resolved_at, lang),
              })}
            </div>
          </section>
        ) : null}

        <section style={{ marginBottom: 22 }}>
          <h2 style={{ fontSize: 13, fontWeight: 700, color: "var(--ink-2, #415056)", margin: "0 0 8px" }}>
            {resolved ? t("issueOrdersWereTitle") : t("issueOrdersTitle")}
          </h2>
          {part.open_orders.length === 0 ? (
            <p style={{ fontSize: 13, color: "var(--ink-3, #8a9498)", margin: 0 }}>
              {t("issueAffectingNoneLong")}
            </p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
              {part.open_orders.map((o) => (
                <a
                  key={o.so_number}
                  href={soHref(o.so_number)}
                  style={{
                    border: line,
                    borderRadius: 10,
                    background: resolved ? "#fcfbf7" : "#fdf6f4",
                    padding: "9px 13px",
                    textDecoration: "none",
                    display: "flex",
                    gap: 10,
                    alignItems: "baseline",
                    flexWrap: "wrap",
                  }}
                >
                  <span
                    style={{
                      fontSize: 13,
                      fontWeight: 800,
                      color: "var(--teal-900, #0f4a56)",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {o.so_number}
                  </span>
                  <span style={{ fontSize: 13, color: "var(--ink-2, #415056)", flex: 1 }}>
                    {o.customer_name ?? "—"}
                  </span>
                  {o.qty_ordered != null ? (
                    <span style={{ fontSize: 11.5, color: "var(--ink-3, #8a9498)" }}>
                      {o.qty_ordered.toLocaleString()} {part.uom ?? ""}
                    </span>
                  ) : null}
                  <span style={{ fontSize: 11.5, color: "var(--ink-3, #8a9498)" }}>
                    {t("issueShips", { when: fmtDate(o.date_first_ship, lang) })}
                  </span>
                </a>
              ))}
            </div>
          )}
        </section>

        <section style={{ marginBottom: 22 }}>
          <IssueActions issueId={issue.id} resolved={resolved} lang={lang} />
        </section>

        <section style={{ marginBottom: 26 }}>
          <h2 style={{ fontSize: 13, fontWeight: 700, color: "var(--ink-2, #415056)", margin: "0 0 10px" }}>
            {t("issueLogTitle")}
          </h2>
          <div style={{ display: "flex", flexDirection: "column", gap: 0 }}>
            {issue.events.map((e, idx) => (
              <div
                key={e.id}
                style={{
                  display: "grid",
                  gridTemplateColumns: "118px 1fr",
                  gap: 12,
                  padding: "9px 0",
                  borderTop: idx === 0 ? "none" : line,
                  alignItems: "baseline",
                }}
              >
                <div style={{ fontSize: 11, color: "var(--ink-3, #8a9498)", fontVariantNumeric: "tabular-nums" }}>
                  {fmtStamp(e.created_at, lang)}
                </div>
                <div>
                  <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink-2, #415056)" }}>
                    {EVENT_LABEL[e.kind] ?? e.kind}
                    {" · "}
                    <span style={{ fontWeight: 500, color: "var(--ink-3, #8a9498)" }}>
                      {e.actor_name ?? e.actor_email}
                      {e.source === "chat" ? ` · ${t("issueViaChat")}` : ""}
                    </span>
                  </div>
                  {e.body ? (
                    <div
                      style={{
                        fontSize: 13,
                        lineHeight: 1.55,
                        color: "var(--ink-1, #1f2a2d)",
                        whiteSpace: "pre-wrap",
                        marginTop: 2,
                      }}
                    >
                      {e.body}
                    </div>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section>
          <h2 style={{ fontSize: 13, fontWeight: 700, color: "var(--ink-2, #415056)", margin: "0 0 8px" }}>
            {t("issueChatTitle")}
          </h2>
          <IssueChat issueId={issue.id} lang={lang} me={user.email!} />
        </section>
      </main>
    </>
  );
}
