// Downloads for the blister tooling library: an Excel file with every column,
// and a branded PDF table (also used for Print). Both take the formats the
// page is showing, so a filtered view exports as filtered.

import { PART_KEYS, TOOLING_LIST_DATE, type BlisterFormat } from "./blisterTooling";
import { PageCanvas, buildPdf, gray, hex, textWidth } from "./pdf";
import { loadImage, toJpeg } from "./dielinePdf";
import { buildXlsx } from "./xlsx";

type Lang = "en" | "es";

const TEAL = hex("#0f4a56");
const TEAL_2 = hex("#1d6c7b");
const SAGE = hex("#7fb04f");
const ROW_TINT = hex("#f6efe3");
const LOGO_RATIO = 991 / 252;

const TX = {
  en: {
    title: "Blister tooling library",
    sub: (n: number, total: number, d: string) => `${n} of ${total} formats · from the master tooling list of ${d}`,
    cols: ["Code", "Card (mm)", "Dosage form", "Shape", "Per card", "Per stroke", "PVC mm", "Foil mm", "Customer / product", "Status"],
    status: { active: "In use", customer: "Customer's, in warehouse", replaced: "Repeated / replaced" },
    parts: ["Forming station", "Top forming", "Guide 2 or 3", "Sealing station", "Top sealing", "Pre-cut", "Embossing", "Pre-cut & embossing", "T-guide", "Receive cut (female)", "Cutter (male)"],
    sets: "Sets", note: "Note", card: "Card size (as written)", a: "Card A mm", b: "Card B mm",
    page: (i: number, n: number) => `Page ${i} of ${n}`,
    generated: (d: string) => `Generated ${d} by the PharmaCenter dieline builder · internal`,
    sheet: "Blister tooling",
  },
  es: {
    title: "Biblioteca de formatos de blíster",
    sub: (n: number, total: number, d: string) => `${n} de ${total} formatos · de la lista maestra de formatos del ${d}`,
    cols: ["Código", "Tarjeta (mm)", "Forma", "Figura", "Por tarjeta", "Por corte", "PVC mm", "Alu mm", "Cliente / producto", "Estado"],
    status: { active: "En uso", customer: "Del cliente, en depósito", replaced: "Repetido / sustituido" },
    parts: ["Estación de formado", "Formado superior", "Guía 2 o 3", "Estación de sellado", "Sellado superior", "Precorte", "Grabado", "Precorte y grabado", "Guía T", "Corte receptor (hembra)", "Cuchilla (macho)"],
    sets: "Juegos", note: "Nota", card: "Tamaño de tarjeta (como está escrito)", a: "Tarjeta A mm", b: "Tarjeta B mm",
    page: (i: number, n: number) => `Página ${i} de ${n}`,
    generated: (d: string) => `Generado el ${d} por el constructor de troqueles de PharmaCenter · uso interno`,
    sheet: "Formatos de blíster",
  },
};

const today = () => new Date().toISOString().slice(0, 10);
const fileBase = () => `PharmaCenter-Blister-Tooling-${today()}`;

function save(bytes: Uint8Array, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// ---- Excel: every column, as in the master list ----
export function downloadToolingXlsx(list: BlisterFormat[], lang: Lang) {
  const T = TX[lang];
  const header = [
    T.cols[0], T.card, T.a, T.b, T.cols[2], T.cols[3], T.sets, T.cols[6], T.cols[7], T.cols[5], T.cols[4],
    ...T.parts, T.cols[8], T.note, T.cols[9],
  ];
  const rows = list.map((f) => [
    f.code, f.size, f.a, f.b, f.form, f.shape, f.qty, f.pvc, f.foil, f.perStroke, f.count,
    ...PART_KEYS.map((_, i) => f.parts[i] ?? ""), f.customer, f.note, T.status[f.status],
  ]);
  const widths = [10, 18, 10, 10, 14, 10, 7, 9, 9, 10, 10, ...PART_KEYS.map(() => 14), 30, 24, 22];
  save(buildXlsx(T.sheet, [header, ...rows], widths), `${fileBase()}.xlsx`, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
}

// ---- PDF: a branded table, landscape letter ----
function fit(s: string, w: number, size: number) {
  if (textWidth(s, size, "regular") <= w) return s;
  let t = s;
  while (t.length > 1 && textWidth(t + "…", size, "regular") > w) t = t.slice(0, -1);
  return t + "…";
}

async function toolingPdf(list: BlisterFormat[], total: number, lang: Lang) {
  const T = TX[lang];
  const jpegs: { name: string; width: number; height: number; bytes: Uint8Array }[] = [];
  let hasLogo = false;
  try {
    const logo = await loadImage("/logo.png");
    jpegs.push({ name: "Logo", ...(await toJpeg(logo, logo.naturalWidth, logo.naturalHeight)) });
    hasLogo = true;
  } catch {
    // title alone
  }
  const W = 279.4, H = 215.9, L = 12, R = W - 12;
  const widths = [18, 30, 34, 20, 15, 16, 15, 16, 60, 31]; // = 255
  const rowH = 5.4, top = 44, bottom = H - 16;
  const perPage = Math.floor((bottom - top) / rowH);
  const pageCount = Math.max(1, Math.ceil(list.length / perPage));
  const layer = T.sheet;
  const pages: PageCanvas[] = [];
  for (let pi = 0; pi < pageCount; pi++) {
    const p = new PageCanvas(W, H);
    p.layer(layer, () => {
      let tx = L;
      if (hasLogo) {
        const lh = 9;
        p.image("Logo", L, 10, lh * LOGO_RATIO, lh);
        tx = L + lh * LOGO_RATIO + 6;
      }
      p.text(tx, 17, T.title, { color: TEAL, size: 5.2, font: "bold" });
      p.rect(tx, 19, 16, 0.7, { fill: SAGE });
      p.text(R, 17, today(), { color: TEAL_2, size: 2.8, align: "right" });
      p.text(L, 28, T.sub(list.length, total, TOOLING_LIST_DATE), { color: gray(0.4), size: 2.6 });
      p.rect(L, 31, R - L, 0.6, { fill: TEAL });
      // header row
      let x = L;
      T.cols.forEach((c, i) => {
        p.text(x + 1, 38.5, fit(c, widths[i] - 2, 2.4), { color: TEAL, size: 2.4, font: "bold" });
        x += widths[i];
      });
      p.rect(L, 40.5, R - L, 0.3, { fill: TEAL_2 });
      const slice = list.slice(pi * perPage, (pi + 1) * perPage);
      slice.forEach((f, ri) => {
        const y = top + ri * rowH;
        if (ri % 2 === 1) p.rect(L, y - 3.7, R - L, rowH, { fill: ROW_TINT });
        const cells = [
          f.code,
          f.a !== null && f.b !== null ? `${f.a} × ${f.b}` : "—",
          f.form || "—",
          f.shape || "—",
          f.count === null ? "—" : String(f.count),
          f.perStroke === null ? "—" : String(f.perStroke),
          f.pvc === null ? "—" : String(f.pvc),
          f.foil === null ? "—" : String(f.foil),
          f.customer || "",
          T.status[f.status],
        ];
        let cx = L;
        cells.forEach((c, i) => {
          const bold = i === 0;
          const color = i === 9 && f.status !== "active" ? hex(f.status === "replaced" ? "#9b2c2c" : "#1d6c7b") : gray(0.15);
          p.text(cx + 1, y, fit(c, widths[i] - 2, 2.4), { color, size: 2.4, font: bold ? "bold" : "regular" });
          cx += widths[i];
        });
      });
      const fy = H - 8;
      p.rect(L, fy - 4, R - L, 0.3, { fill: TEAL });
      p.text(L, fy, T.generated(today()), { color: gray(0.5), size: 2.2 });
      p.text(R, fy, T.page(pi + 1, pageCount), { color: TEAL_2, size: 2.2, align: "right" });
    });
    pages.push(p);
  }
  return buildPdf({ title: T.title, pages, layers: [layer], jpegs });
}

export async function downloadToolingPdf(list: BlisterFormat[], total: number, lang: Lang) {
  save(await toolingPdf(list, total, lang), `${fileBase()}.pdf`, "application/pdf");
}

/** Open the PDF in a new tab to print it. The tab is opened first, inside the
 *  click, so pop-up blockers allow it; the PDF is put into it when ready. */
export async function printToolingPdf(list: BlisterFormat[], total: number, lang: Lang) {
  const win = window.open("", "_blank");
  const bytes = await toolingPdf(list, total, lang);
  const url = URL.createObjectURL(new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], { type: "application/pdf" }));
  if (win) win.location.href = url;
  else save(bytes, `${fileBase()}.pdf`, "application/pdf");
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
