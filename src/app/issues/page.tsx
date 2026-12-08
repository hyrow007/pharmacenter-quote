import { redirect } from "next/navigation";
import { headers } from "next/headers";
import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import AppHeader from "../_components/AppHeader";
import IssueChat from "./_components/IssueChat";
import { PART_ISSUE_COLS, normalizeCustomer, normalizePart, type PartIssue } from "@/lib/partIssues";
import { getLangFromCookie } from "@/lib/i18n/server";
import { makeT } from "@/lib/i18n/dict";

// /issues -- the part issue register (issues.pharmacenter.app).
//
// Production problems logged against a part number. An open issue alerts on
// every open sales order carrying that part until someone resolves it, which
// is why this is keyed on the part and not on an order: the part is what
// comes back months later, so the part is what has to carry the warning.
//
// Raising one starts as a conversation. People describe what they saw at the
// machine, not what a form wants, so the intake is the assistant: it pins the
// part number, checks what is already logged against it, and opens the issue.

export const metadata = { title: "Part Issues" };

const RESOLVED_SHOWN = 25;

type SoLite = {
  so_number: string;
  customer_name: string | null;
  date_first_ship: string | null;
  items: Array<{ type_id?: number | null; product_num?: string | null }> | null;
};

function fmtDate(iso: string | null, lang: string): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString(lang === "es" ? "es" : "en-US", {
    month: "numeric",
    day: "numeric",
    year: "2-digit",
    timeZone: "UTC",
  });
}

export default async function IssuesPage() {
  const lang = await getLangFromCookie();
  const t = makeT(lang);
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !user.email?.endsWith("@pharmacenterusa.com")) {
    const hostHeader = (await headers()).get("host") ?? "";
    const branded = hostHeader.startsWith("issue.") || hostHeader.startsWith("issues.");
    redirect(branded ? "/?showSignIn=1" : "/");
  }

  const [issuesRes, soRes] = await Promise.all([
    supabase
      .from("part_issues")
      .select(PART_ISSUE_COLS)
      .order("opened_at", { ascending: false })
      .limit(400),
    // Open orders (Fishbowl 10 Estimate / 20 Issued / 25 In Progress). Lines
    // live as JSON on the order, so the part match happens here in memory
    // over a few hundred rows rather than as a JSONB predicate per issue.
    supabase
      .from("fishbowl_sales_orders")
      .select("so_number, customer_name, date_first_ship, items")
      .in("status_id", [10, 20, 25])
      .limit(1000),
  ]);

  const issues = (issuesRes.data ?? []) as unknown as PartIssue[];
  const orders = (soRes.data ?? []) as unknown as SoLite[];

  // part -> the open orders carrying it.
  const ordersByPart = new Map<string, SoLite[]>();
  for (const o of orders) {
    const seen = new Set<string>();
    for (const it of o.items ?? []) {
      const type = it?.type_id;
      if (type !== 10 && type !== 30) continue;
      const key = normalizePart(it?.product_num);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      ordersByPart.set(key, [...(ordersByPart.get(key) ?? []), o]);
    }
  }

  // customer -> their open orders.
  const ordersByCustomer = new Map<string, SoLite[]>();
  for (const o of orders) {
    const key = normalizeCustomer(o.customer_name);
    if (!key) continue;
    ordersByCustomer.set(key, [...(ordersByCustomer.get(key) ?? []), o]);
  }

  const parts = Array.from(new Set(issues.flatMap((i) => i.part_nums)));
  const descByPart = new Map<string, string>();
  if (parts.length) {
    const { data: inv } = await supabase
      .from("fishbowl_part_inventory")
      .select("part_num, description")
      .in("part_num", parts);
    for (const r of (inv ?? []) as Array<{ part_num: string; description: string | null }>) {
      if (r.description) descByPart.set(normalizePart(r.part_num), r.description);
    }
  }

  const open = issues.filter((i) => !i.resolved_at);
  const resolved = issues.filter((i) => i.resolved_at).slice(0, RESOLVED_SHOWN);

  const line = "1px solid var(--stone-2, #efe9da)";

  return (
    <>
      <AppHeader user={{ email: user.email! }} appContext="issues" />
      <main style={{ maxWidth: 940, margin: "0 auto", padding: "24px 20px 64px" }}>
        <h1
          style={{
            fontFamily: "var(--serif, 'Cormorant Garamond', Georgia, serif)",
            fontSize: 34,
            fontWeight: 600,
            color: "var(--teal-900, #0f4a56)",
            margin: "0 0 4px",
          }}
        >
          {t("issuesTitle")}
        </h1>
        <p
          style={{
            fontSize: 13.5,
            lineHeight: 1.6,
            color: "var(--ink-2, #415056)",
            margin: "0 0 22px",
            maxWidth: 620,
          }}
        >
          {t("issuesIntro")}
        </p>

        <section style={{ marginBottom: 30 }}>
          <h2 style={{ fontSize: 13, fontWeight: 700, color: "var(--ink-2, #415056)", margin: "0 0 8px" }}>
            {t("issuesRaiseTitle")}
          </h2>
          <IssueChat
            lang={lang}
            me={user.email!}
            suggestions={[t("issuesSuggest1"), t("issuesSuggest2")]}
          />
        </section>

        <section>
          <h2
            style={{
              fontSize: 13,
              fontWeight: 700,
              color: "var(--ink-2, #415056)",
              margin: "0 0 10px",
              display: "flex",
              alignItems: "center",
              gap: 8,
            }}
          >
            {t("issuesOpenTitle")}
            <span style={{ color: "var(--ink-3, #8a9498)", fontWeight: 600 }}>{open.length}</span>
          </h2>

          {open.length === 0 ? (
            <p style={{ fontSize: 13, color: "var(--ink-3, #8a9498)" }}>{t("issuesNoneOpen")}</p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {open.map((i) => {
                // Every open order carrying any of the issue's parts or
                // belonging to any of its customers, once each.
                const affectedBySo = new Map<string, SoLite>();
                for (const p of i.part_nums) {
                  for (const o of ordersByPart.get(normalizePart(p)) ?? []) affectedBySo.set(o.so_number, o);
                }
                for (const c of i.customer_names ?? []) {
                  for (const o of ordersByCustomer.get(normalizeCustomer(c)) ?? []) affectedBySo.set(o.so_number, o);
                }
                const affected = Array.from(affectedBySo.values());
                return (
                  <Link
                    key={i.id}
                    href={`/issues/${i.id}`}
                    style={{
                      border: line,
                      borderLeft: "4px solid #b4442f",
                      borderRadius: 12,
                      background: "#fff",
                      padding: "13px 16px",
                      textDecoration: "none",
                      display: "block",
                    }}
                  >
                    {i.part_nums.map((p) => (
                      <div key={p} style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
                        <span
                          style={{
                            fontSize: 13,
                            fontWeight: 800,
                            color: "#b4442f",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          {p}
                        </span>
                        <span style={{ fontSize: 12, color: "var(--ink-3, #8a9498)" }}>
                          {descByPart.get(normalizePart(p)) ?? ""}
                        </span>
                      </div>
                    ))}
                    {(i.customer_names ?? []).map((c) => (
                      <div key={c} style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
                        <span style={{ fontSize: 13, fontWeight: 800, color: "#b4442f" }}>{c}</span>
                        <span style={{ fontSize: 12, color: "var(--ink-3, #8a9498)" }}>
                          {t("issueAllCustomerOrders")}
                        </span>
                      </div>
                    ))}
                    <div
                      style={{
                        fontSize: 14.5,
                        fontWeight: 600,
                        color: "var(--ink-1, #1f2a2d)",
                        margin: "3px 0 6px",
                        lineHeight: 1.4,
                      }}
                    >
                      {i.title}
                    </div>
                    <div style={{ fontSize: 11.5, color: "var(--ink-3, #8a9498)" }}>
                      {t("issueOpenedBy", {
                        who: i.opened_by_name ?? i.opened_by,
                        when: fmtDate(i.opened_at, lang),
                      })}
                      {i.noticed_on_so ? ` · ${t("issueNoticedOn", { so: i.noticed_on_so })}` : ""}
                    </div>
                    <div
                      style={{
                        marginTop: 7,
                        fontSize: 12,
                        fontWeight: 700,
                        color: affected.length ? "#8a4b1f" : "var(--ink-3, #8a9498)",
                      }}
                    >
                      {affected.length
                        ? t("issueAffecting", {
                            n: String(affected.length),
                            sos: affected
                              .slice(0, 6)
                              .map((o) => o.so_number)
                              .join(", "),
                          })
                        : t("issueAffectingNone")}
                    </div>
                  </Link>
                );
              })}
            </div>
          )}
        </section>

        {resolved.length ? (
          <section style={{ marginTop: 32 }}>
            <h2 style={{ fontSize: 13, fontWeight: 700, color: "var(--ink-2, #415056)", margin: "0 0 10px" }}>
              {t("issuesResolvedTitle")}
            </h2>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {resolved.map((i) => (
                <Link
                  key={i.id}
                  href={`/issues/${i.id}`}
                  style={{
                    border: line,
                    borderRadius: 10,
                    background: "#fcfbf7",
                    padding: "9px 14px",
                    textDecoration: "none",
                    display: "flex",
                    gap: 10,
                    alignItems: "baseline",
                    flexWrap: "wrap",
                  }}
                >
                  <span style={{ fontSize: 12, fontWeight: 800, color: "var(--ink-3, #8a9498)" }}>
                    {[...i.part_nums, ...(i.customer_names ?? [])].join(", ")}
                  </span>
                  <span style={{ fontSize: 13, color: "var(--ink-2, #415056)", flex: 1 }}>{i.title}</span>
                  <span style={{ fontSize: 11, color: "var(--ink-3, #8a9498)" }}>
                    {t("issueResolvedBy", {
                      who: i.resolved_by_name ?? i.resolved_by ?? "—",
                      when: fmtDate(i.resolved_at, lang),
                    })}
                  </span>
                </Link>
              ))}
            </div>
          </section>
        ) : null}
      </main>
    </>
  );
}
