import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { createClient } from "@/lib/supabase/server";
import AppHeader from "../_components/AppHeader";
import { isAdmin } from "@/lib/workflows";
import { getLangFromCookie } from "@/lib/i18n/server";
import DirectoryView from "./_components/DirectoryView";
import { DIRECTORY_COLS, byOrder, type DirectoryEntry } from "./_lib/entries";
import { makeDT } from "./_lib/i18n";
import styles from "./directory.module.css";

// /directory -- the company directory (directory.pharmacenter.app).
//
// Who works here, what they do, how to reach them, and who they report to.
// Reads public.directory_entries through the signed-in session; RLS allows
// SELECT for @pharmacenterusa.com and nothing else. Edits are HR and admins
// only, through ./actions.ts.
//
// Deliberately NOT read here: labor_rates or directory_payroll_roster. Pay
// sits one column over from the names in that table, and the browser never
// needs payroll to show a directory.

export const metadata = { title: "Directory" };
export const dynamic = "force-dynamic";

export default async function DirectoryPage() {
  const lang = await getLangFromCookie();
  const t = makeDT(lang);
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user || !user.email?.endsWith("@pharmacenterusa.com")) {
    const hostHeader = (await headers()).get("host") ?? "";
    const branded = hostHeader.startsWith("directory.") || hostHeader.startsWith("directories.");
    redirect(branded ? "/?showSignIn=1" : "/");
  }

  const [entriesRes, admin] = await Promise.all([
    supabase.from("directory_entries").select(DIRECTORY_COLS).is("left_at", null),
    isAdmin(supabase, user.email),
  ]);
  const entries = ((entriesRes.data ?? []) as unknown as DirectoryEntry[]).sort(byOrder);

  return (
    <>
      <AppHeader user={{ email: user.email! }} appContext="directory" />
      <main className={styles.main}>
        <p className={styles.eyebrow}>{t("eyebrow")}</p>
        <h1 className={styles.title}>{t("title")}</h1>
        <p className={styles.lede}>{t("lede")}</p>
        {entriesRes.error ? (
          <p className={styles.alert}>{entriesRes.error.message}</p>
        ) : (
          <DirectoryView entries={entries} lang={lang} admin={admin} />
        )}
      </main>
    </>
  );
}
