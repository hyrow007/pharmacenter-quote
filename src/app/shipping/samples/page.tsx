import { redirect } from "next/navigation";
import { headers } from "next/headers";
import AppHeader from "../../_components/AppHeader";
import { getLangFromCookie } from "@/lib/i18n/server";
import { shipGate } from "../_lib/gate";
import { PRINTER_COLS, online, type PrinterInfo } from "../_lib/printQueue";
import SampleLabelsClient, { type SampleJob } from "./SampleLabelsClient";
import s from "../shipping.module.css";

// /shipping/samples -- ship.pharmacenter.app/samples. Small labels for sample
// bottles (DYMO 30334, 2.25 x 1.25 in) printed on the DYMO LabelWriter 4XL
// plugged into the Raspberry Pi, from any computer.

export const dynamic = "force-dynamic";
export const metadata = { title: "Shipping · Sample labels" };

export default async function SamplesPage() {
  const g = await shipGate();
  const host = (await headers()).get("host") ?? "";
  const onShipHost = host.startsWith("ship.") || host.startsWith("shipping.");
  if (!g.ok) redirect(onShipHost ? "/?showSignIn=1" : "/");
  const lang = await getLangFromCookie();
  const es = lang === "es";
  const [pr, jobs] = await Promise.all([
    g.service.from("shipping_printers").select(PRINTER_COLS).eq("id", "dymo-1").maybeSingle(),
    g.service
      .from("shipping_print_jobs")
      .select("id, title, status, error, requested_by, requested_at, payload")
      .eq("printer_id", "dymo-1")
      .order("requested_at", { ascending: false })
      .limit(15),
  ]);
  const printer = pr.data as PrinterInfo | null;

  return (
    <div className="app-shell">
      <AppHeader user={{ email: g.email }} appContext="shipping" />
      <main className="page">
        <div className="page__inner">
          <div className={s.head}>
            <div>
              <p className="eyebrow" style={{ marginBottom: 6 }}>
                <a href={onShipHost ? "/" : "/shipping"} className={s.crumb}>{es ? "Envíos" : "Shipping"}</a>
              </p>
              <h1 className="page-header__title" style={{ marginBottom: 6 }}>
                {es ? "Etiquetas de muestras" : "Sample labels"}
              </h1>
              <p className="lede" style={{ marginTop: 4, marginBottom: 0 }}>
                {es
                  ? "Etiquetas pequeñas para frascos de muestra, impresas en la DYMO desde cualquier computadora."
                  : "Small labels for sample bottles, printed on the DYMO from any computer."}
              </p>
            </div>
          </div>
          <SampleLabelsClient
            lang={lang}
            printer={printer ? { online: online(printer), status: printer.last_status, seen: printer.last_seen_at } : null}
            jobs={(jobs.data ?? []) as SampleJob[]}
          />
        </div>
      </main>
    </div>
  );
}
