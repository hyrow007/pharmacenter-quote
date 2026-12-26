"use client";

// The blister tooling library: every format in the shop's master tooling
// list, searchable, each card drawn to scale. Read-only, local state only.
// The blister dieline builder comes later, once cavity layouts are logged.

import { useEffect, useMemo, useState } from "react";
import type { Lang } from "@/lib/i18n/dict";
import { makeDT, type DKey } from "../_lib/i18n";
import {
  BLISTER_FORMATS,
  PART_KEYS,
  TOOLING_LIST_DATE,
  type BlisterFormat,
  type PartKey,
  type ToolingStatus,
} from "../_lib/blisterTooling";
import { downloadToolingPdf, downloadToolingXlsx, printToolingPdf } from "../_lib/blisterExport";
import s from "../dielines.module.css";

type FormGroup = "all" | "tablet" | "capsule" | "softgel" | "other";

/** The sheet spells forms several ways ("Tablets", "Capsule: 00", "Sotgel"). */
function formGroup(form: string): Exclude<FormGroup, "all"> {
  const f = form.toLowerCase();
  if (f.startsWith("tab")) return "tablet";
  if (f.startsWith("cap")) return "capsule";
  if (f.startsWith("soft") || f.startsWith("sotg")) return "softgel";
  return "other";
}

const PART_LABEL: Record<PartKey, DKey> = {
  forming: "blPartForming",
  topForming: "blPartTopForming",
  guide: "blPartGuide",
  sealing: "blPartSealing",
  topSealing: "blPartTopSealing",
  preCut: "blPartPreCut",
  embossing: "blPartEmbossing",
  preCutEmbossing: "blPartPreCutEmbossing",
  tGuide: "blPartTGuide",
  cutFemale: "blPartCutFemale",
  cutterMale: "blPartCutterMale",
};

const STATUS_LABEL: Record<ToolingStatus, DKey> = {
  active: "blStatusActive",
  customer: "blStatusCustomer",
  replaced: "blStatusReplaced",
};

const inch = (mm: number) => (mm / 25.4).toFixed(2) + '"';
const n = (v: number | null) => (v === null ? "—" : String(v));

// Every card is drawn in the same frame, so their sizes compare at a glance.
const FRAME_W = 240;
const FRAME_H = 200;

function CardOutline({ f }: { f: BlisterFormat }) {
  if (f.a === null || f.b === null) {
    return <div className={s.toolNoSize}>—</div>;
  }
  const x = (FRAME_W - f.a) / 2;
  const y = (FRAME_H - f.b) / 2;
  return (
    <svg className={s.toolSvg} viewBox={`0 0 ${FRAME_W} ${FRAME_H}`} role="img" aria-label={f.size}>
      <rect x={x} y={y} width={f.a} height={f.b} rx={3} className={s.toolRect} />
      <text x={FRAME_W / 2} y={FRAME_H / 2} textAnchor="middle" dominantBaseline="central" className={s.toolRectText}>
        {f.a} × {f.b}
      </text>
    </svg>
  );
}

function partClass(v: string) {
  const u = v.toUpperCase();
  if (u.startsWith("YES")) return s.partYes;
  if (u.startsWith("NO")) return s.partNo;
  if (u.startsWith("DAMAGE")) return s.partBad;
  if (u.startsWith("IDEM")) return s.partShared;
  if (!v) return s.partNone;
  return s.partOther;
}

export default function BlisterLibrary({ lang }: { lang: Lang }) {
  const t = useMemo(() => makeDT(lang), [lang]);
  const [q, setQ] = useState("");
  const [group, setGroup] = useState<FormGroup>("all");
  const [showAll, setShowAll] = useState(false);
  const [busy, setBusy] = useState<"pdf" | "print" | null>(null);
  // Cards or a compact table; remembered per browser, cards by default.
  const [view, setView] = useState<"cards" | "list">("cards");
  useEffect(() => {
    try {
      if (localStorage.getItem("dl-blister-view") === "list") setView("list");
    } catch {
      // storage blocked -- stay on cards
    }
  }, []);
  const pickView = (v: "cards" | "list") => {
    setView(v);
    try {
      localStorage.setItem("dl-blister-view", v);
    } catch {
      // not remembered, still switched
    }
  };
  const [fileError, setFileError] = useState(false);

  const partValue = (v: string) => {
    if (!v) return t("blPartNotRecorded");
    const m = v.match(/^IDEM\s*(.*)$/i);
    if (m) return m[1] ? t("blPartSharedWith", { c: m[1] }) : t("blPartShared");
    const u = v.toUpperCase().trim();
    if (u.startsWith("YES")) return u === "YES" ? t("blYes") : `${t("blYes")} ${u.slice(3).trim()}`;
    if (u === "NO") return t("blNo");
    if (u.startsWith("DAMAGE")) return t("blDamaged");
    if (u === "WITH DETAILS") return t("blWithDetails");
    return v;
  };

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return BLISTER_FORMATS.filter((f) => {
      if (!showAll && f.status !== "active") return false;
      if (group !== "all" && formGroup(f.form) !== group) return false;
      if (!needle) return true;
      return [f.code, f.customer, f.size, f.form, f.shape].some((x) => x.toLowerCase().includes(needle));
    });
  }, [q, group, showAll]);

  const groups: FormGroup[] = ["all", "tablet", "capsule", "softgel", "other"];
  const hidden = BLISTER_FORMATS.filter((f) => f.status !== "active").length;

  return (
    <div className={s.libWrap}>
      <section className={`${s.controls} ${s.libTools}`} aria-label={t("blSearch")}>
        <div className={s.field}>
          <label className={s.label} htmlFor="bl-search">{t("blSearch")}</label>
          <input
            id="bl-search" type="search" className={s.searchBox} value={q}
            placeholder={t("blSearchHint")} onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <div className={s.field}>
          <span className={s.label}>{t("blForm")}</span>
          <div className={s.seg} role="group" aria-label={t("blForm")}>
            {groups.map((g) => (
              <button key={g} type="button" aria-pressed={group === g} onClick={() => setGroup(g)}>
                {t(`blForm_${g}` as DKey)}
              </button>
            ))}
          </div>
        </div>
        <div className={s.field}>
          <span className={s.label}>{t("blView")}</span>
          <div className={s.seg} role="group" aria-label={t("blView")}>
            <button type="button" aria-pressed={view === "cards"} onClick={() => pickView("cards")}>{t("blViewCards")}</button>
            <button type="button" aria-pressed={view === "list"} onClick={() => pickView("list")}>{t("blViewList")}</button>
          </div>
        </div>
        <div className={s.field}>
          <span className={s.label}>{t("blShow")}</span>
          <div className={s.seg} role="group" aria-label={t("blShow")}>
            <button type="button" aria-pressed={!showAll} onClick={() => setShowAll(false)}>{t("blShowActive")}</button>
            <button type="button" aria-pressed={showAll} onClick={() => setShowAll(true)}>
              {t("blShowAll")}<small>+{hidden}</small>
            </button>
          </div>
        </div>
        <div className={s.libFoot}>
          <p className={s.hint}>
            {t("blCount", { n: list.length, total: BLISTER_FORMATS.length })} · {t("blListDate", { d: TOOLING_LIST_DATE })}
          </p>
          <div className={s.libActions}>
            <button
              type="button" className={s.chip} disabled={busy !== null || list.length === 0}
              onClick={async () => {
                setBusy("print"); setFileError(false);
                try { await printToolingPdf(list, BLISTER_FORMATS.length, lang); } catch { setFileError(true); } finally { setBusy(null); }
              }}
            >
              {busy === "print" ? t("generating") : t("blPrint")}
            </button>
            <button
              type="button" className={s.chip} disabled={busy !== null || list.length === 0}
              onClick={async () => {
                setBusy("pdf"); setFileError(false);
                try { await downloadToolingPdf(list, BLISTER_FORMATS.length, lang); } catch { setFileError(true); } finally { setBusy(null); }
              }}
            >
              {busy === "pdf" ? t("generating") : t("blDownloadPdf")}
            </button>
            <button
              type="button" className={s.chip} disabled={busy !== null || list.length === 0}
              onClick={() => {
                setFileError(false);
                try { downloadToolingXlsx(list, lang); } catch { setFileError(true); }
              }}
            >
              {t("blDownloadXlsx")}
            </button>
          </div>
          {fileError ? <p className={s.error} role="alert">{t("generateError")}</p> : null}
          <p className={s.hint}>{t("blExportHint")}</p>
        </div>
      </section>

      {list.length === 0 ? (
        <p className={s.hint}>{t("blNone")}</p>
      ) : view === "list" ? (
        <div className={s.toolTableWrap}>
          <table className={s.toolTable}>
            <thead>
              <tr>
                <th>{t("blColCode")}</th>
                <th>{t("blCard")} (mm)</th>
                <th>{t("blCard")} (in)</th>
                <th>{t("blDosage")}</th>
                <th className={s.toolNum}>{t("blPerCard")}</th>
                <th className={s.toolNum}>{t("blPerStroke")}</th>
                <th className={s.toolNum}>PVC</th>
                <th className={s.toolNum}>{t("blFoilCol")}</th>
                <th>{t("blCustomer")}</th>
                <th>{t("blColStatus")}</th>
              </tr>
            </thead>
            <tbody>
              {list.map((f) => (
                <tr key={f.code}>
                  <td className={s.toolTableCode}>{f.code}</td>
                  <td>{f.a !== null && f.b !== null ? `${f.a} × ${f.b}` : "—"}</td>
                  <td>{f.a !== null && f.b !== null ? `${inch(f.a)} × ${inch(f.b)}` : "—"}</td>
                  <td>{[f.form, f.shape].filter(Boolean).join(" · ") || "—"}</td>
                  <td className={s.toolNum}>{n(f.count)}</td>
                  <td className={s.toolNum}>{n(f.perStroke)}</td>
                  <td className={s.toolNum}>{n(f.pvc)}</td>
                  <td className={s.toolNum}>{n(f.foil)}</td>
                  <td>{f.customer || "—"}</td>
                  <td>
                    {f.status === "active" ? t(STATUS_LABEL[f.status]) : (
                      <span className={`${s.toolBadge} ${f.status === "replaced" ? s.toolBadgeWarn : ""}`}>{t(STATUS_LABEL[f.status])}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className={s.hint}>{t("blListPartsHint")}</p>
        </div>
      ) : (
        <ul className={s.toolGrid}>
          {list.map((f) => (
            <li key={f.code} className={s.toolCard}>
              <div className={s.toolHead}>
                <span className={s.toolCode}>{f.code}</span>
                {f.status !== "active" ? (
                  <span className={`${s.toolBadge} ${f.status === "replaced" ? s.toolBadgeWarn : ""}`}>{t(STATUS_LABEL[f.status])}</span>
                ) : null}
              </div>
              <CardOutline f={f} />
              <dl className={s.toolSpecs}>
                <div><dt>{t("blCard")}</dt><dd>{f.a !== null && f.b !== null ? `${f.a} × ${f.b} mm · ${inch(f.a)} × ${inch(f.b)}` : "—"}</dd></div>
                <div><dt>{t("blDosage")}</dt><dd>{[f.form, f.shape].filter(Boolean).join(" · ") || "—"}</dd></div>
                <div><dt>{t("blPerCard")}</dt><dd>{n(f.count)}</dd></div>
                <div><dt>{t("blPerStroke")}</dt><dd>{n(f.perStroke)}</dd></div>
                <div><dt>{t("blFilm")}</dt><dd>{f.pvc !== null || f.foil !== null ? `PVC ${n(f.pvc)} · ${t("blFoil")} ${n(f.foil)} mm` : "—"}</dd></div>
                {f.customer ? <div><dt>{t("blCustomer")}</dt><dd>{f.customer}</dd></div> : null}
                {f.note ? <div><dt>{t("blNote")}</dt><dd>{f.note}</dd></div> : null}
              </dl>
              <details className={s.toolParts}>
                <summary>{t("blParts")}</summary>
                <ul>
                  {PART_KEYS.map((k, i) => (
                    <li key={k}>
                      <span>{t(PART_LABEL[k])}</span>
                      <span className={partClass(f.parts[i] ?? "")}>{partValue(f.parts[i] ?? "")}</span>
                    </li>
                  ))}
                </ul>
              </details>
            </li>
          ))}
        </ul>
      )}

      <p className={s.foot}>{t("blFoot")}</p>
    </div>
  );
}
