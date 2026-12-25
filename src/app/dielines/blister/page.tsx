import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { createClient } from "@/lib/supabase/server";
import AppHeader from "../../_components/AppHeader";
import { getLangFromCookie } from "@/lib/i18n/server";
import { makeDT } from "../_lib/i18n";
import BlisterLibrary from "../_components/BlisterLibrary";

// /dielines/blister -- the blister tooling library (v1). Served at
// dieline.pharmacenter.app/blister by the host rewrite in middleware.ts, and
// at /dielines/blister on the quote host. A blister dieline builder will
// follow once cavity layouts are logged per format.

export const dynamic = "force-dynamic";
export const metadata = { title: "Blister tooling" };

export default async function BlisterPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const host = (await headers()).get("host") ?? "";
  const onDielineHost = host.startsWith("dieline.") || host.startsWith("dielines.");
  if (!user || !user.email?.endsWith("@pharmacenterusa.com")) {
    redirect(onDielineHost ? "/?showSignIn=1" : "/");
  }

  const lang = await getLangFromCookie();
  const t = makeDT(lang);
  const home = onDielineHost ? "/" : "/dielines";

  return (
    <div className="app-shell">
      <AppHeader user={{ email: user.email! }} appContext="dielines" />
      <main className="page">
        <div className="page__inner">
          <div style={{ marginBottom: 20 }}>
            <a href={home} className="eyebrow" style={{ display: "inline-block", marginBottom: 10, color: "var(--teal-700)", textDecoration: "none" }}>
              ← {t("allDielines")}
            </a>
            <p className="eyebrow" style={{ marginBottom: 6 }}>{t("eyebrow")}</p>
            <h1 className="page-header__title" style={{ marginBottom: 6 }}>{t("blTitle")}</h1>
            <p className="lede" style={{ marginTop: 4, marginBottom: 0 }}>{t("blLede")}</p>
          </div>
          <BlisterLibrary lang={lang} />
        </div>
      </main>
    </div>
  );
}
