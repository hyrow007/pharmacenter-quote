// Sample-bottle labels for the DYMO LabelWriter 4XL: DYMO 30334 stock,
// 2.25 x 1.25 in. The label is read upright (1.25 in wide, 2.25 in tall, like
// the DYMO software's portrait layout), but it feeds with its 2.25 in side
// across the print head, so the PDF page is the stock as fed (162 x 90 pt,
// CUPS PageSize w162h90) with the text turned 90 degrees.
// One page per copy. Plain Helvetica, each line centred and shrunk to fit.

import "server-only";

export const SAMPLE_STOCK = { wIn: 1.25, hIn: 2.25, media: "w162h90" } as const;

// Helvetica advance widths (1/1000 em), ASCII 32..126, from the standard AFM.
const HW = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833,
  722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556,
  556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334,
  260, 334, 584,
];
const ascii = (t: string) =>
  t
    .normalize("NFKD")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[^\x20-\x7E]/g, "");
const widthPt = (t: string, size: number) => [...t].reduce((n, c) => n + (HW[c.charCodeAt(0) - 32] ?? 556), 0) * (size / 1000);
const esc = (t: string) => t.replace(/([\\()])/g, "\\$1");

export const MAX_SAMPLE_LINES = 12;
export const MAX_SAMPLE_COPIES = 100;

/** Portrait label content: lines (blank lines kept as gaps), centred. */
// Along-the-feed nudge in pt (+ moves the print toward the label's start).
// The first test on 12/21 printed ~0.4 in late; set SAMPLE_LABEL_SHIFT_PT in
// Vercel to tune without a code change.
const SHIFT = Number(process.env.SAMPLE_LABEL_SHIFT_PT ?? "0") || 0;

/** "#calibrate": the label's outline, centre lines and an arrow, to measure offsets. */
function calibrateContent(rotateCw: boolean): string {
  const W = 90;
  const H = 162;
  return [
    rotateCw ? "0 -1 1 0 0 90 cm" : "0 1 -1 0 162 0 cm",
    `1 0 0 1 ${SHIFT} 0 cm`,
    "1 w 2 2 86 158 re S",
    `0.5 w ${W / 2} 6 m ${W / 2} ${H - 6} l S 6 ${H / 2} m ${W - 6} ${H / 2} l S`,
    `BT /F1 9 Tf 30 ${H - 20} Td (TOP) Tj ET`,
    `BT /F1 7 Tf 12 ${H / 2 + 6} Td (LEFT) Tj ET`,
    `BT /F1 7 Tf 58 ${H / 2 + 6} Td (RIGHT) Tj ET`,
    `BT /F1 7 Tf 22 14 Td (shift ${SHIFT}) Tj ET`,
  ].join("\n");
}

function pageContent(lines: string[], rotateCw: boolean): string {
  if (lines.length === 1 && lines[0].trim().toLowerCase() === "#calibrate") return calibrateContent(rotateCw);
  const W = 90; // portrait width, pt (1.25 in)
  const H = 162; // portrait height, pt (2.25 in)
  const margin = 7;
  const usable = W - margin * 2;
  const clean = lines.map((l) => ascii(l).trim());
  // One base size for all lines, as big as fits vertically (max 10 pt).
  const n = Math.max(clean.length, 1);
  let base = Math.min(10, (H - margin * 2) / (n * 1.18));
  base = Math.max(base, 5);
  const lineH = base * 1.18;
  const blockH = n * lineH;
  let y = (H + blockH) / 2 - base; // first baseline
  const ops: string[] = [];
  // Rotate the page so the portrait label reads upright on the 162 x 90 stock.
  ops.push(rotateCw ? "0 -1 1 0 0 90 cm" : "0 1 -1 0 162 0 cm");
  if (SHIFT) ops.push(`1 0 0 1 ${SHIFT} 0 cm`);
  for (const l of clean) {
    if (l) {
      let size = base;
      const w0 = widthPt(l, size);
      if (w0 > usable) size = Math.max(4, (size * usable) / w0);
      const w = widthPt(l, size);
      const x = (W - w) / 2;
      ops.push(`BT /F1 ${size.toFixed(2)} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${esc(l)}) Tj ET`);
    }
    y -= lineH;
  }
  return ops.join("\n");
}

export function sampleLabelPdf(lines: string[], copies: number, rotateCw = process.env.SAMPLE_LABEL_ROTATE === "cw"): Buffer {
  const c = Math.min(Math.max(1, Math.floor(copies) || 1), MAX_SAMPLE_COPIES);
  const content = pageContent(lines.slice(0, MAX_SAMPLE_LINES), rotateCw);
  // Objects: 1 catalog, 2 pages, 3 font, 4 content (shared), 5.. pages.
  const kids = Array.from({ length: c }, (_, i) => `${5 + i} 0 R`).join(" ");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${c} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    ...Array.from(
      { length: c },
      () => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 162 90] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>",
    ),
  ];
  let out = "%PDF-1.4\n";
  const offs: number[] = [];
  objs.forEach((o, i) => {
    offs.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((x) => `${String(x).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
