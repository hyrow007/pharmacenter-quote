# Blister tooling formats

PharmaCenter's blister machine tooling (change part) formats. Reference only --
nothing here is served by the site. The future Dielines blister module will read
its card sizes, counts and web widths from here.

## Master list

- `master-blister-tooling-2025-02-07.xlsx` -- the shop's "MASTER BLISTER TOOLING
  LIST" exactly as received (Version 2023, last updated 02/07/2025). **Out of
  date**: formats have been added since (user, 2026-12-25). Keep it as the
  original; put corrections in the CSV.
- `master-blister-tooling-2025-02-07.csv` -- the same 82 formats, one row each,
  in plain columns:
  - `code` tooling code (e.g. B578); `card_size` as written, plus `card_a_mm` /
    `card_b_mm` parsed from it (order as written, not sorted)
  - `dosage_form`, `dosage_shape`, `quantity` (sets on hand)
  - `pvc_width_mm`, `foil_width_mm` -- film widths for the format
  - `cards_per_stroke` ("cortes por formato": cards cut per machine cycle),
    `count_per_blister` ("conteo/blister": units per card)
  - one column per change part: forming station, top forming, guide 2 or 3,
    sealing station, top sealing, pre-cut, embossing, pre-cut & embossing,
    T-guide, receive cut (female), cutter (male). Values as in the sheet:
    YES / NO / DAMAGED / WITH DETAILS / "IDEM X" (= the part is shared with
    format X) / blank = not recorded
  - `customer_or_product` ("Laboratory" column) and `note`
  - `list_status`, from the sheet's color key: *in list* (70),
    *customer-owned, in warehouse* (10: 259, 290, 291, 292, AA629–AA632, D220,
    D221) or *repeated or replaced (damage)* (2: 845, 969)

Things in the sheet worth checking when it's updated (left as written in both
files): 303 sealing "ES" (likely YES); 969 has no card size; spellings
"Sotgel" (303) and "Obval" (F084); H275 PVC 230 / foil 248 (foil wider than
PVC); AA749 PVC 250 / foil 228 and 406 / 845 PVC 245 / foil 228 (unusual
gaps); O79 may be 079; 052 and B579 are the same card and share parts.

Links: format **B578** (80 × 57 mm, 10 tablets, oblong) is the blister in the
IFC carton reference `../cartons/IFC_Dieline_blister_Format_B578_-_30ct.pdf`.

## Tooling drawings

One file per format, named `<maker>-<machine>_<card size>_<cavities>_<cavity>_<drawing date>.pdf`.

| # | File | Machine | Card | Layout | Cavity | Tablet | Web | Drawing date |
|---|---|---|---|---|---|---|---|---|
| 1 | `Hoping-DPP260T1_50x50mm_4cav_D12.2_2026-07-08.pdf` | Zhejiang Hoping Machinery DPP260T1, Alu/PVC | 50 × 50 mm, R5 corners | 2 × 2 cavities per card (24.5 mm pitch), perforated between cavities; 4 cards across the web (50 + 5 mm gaps) | Ø12.2 mm round, 85° wall, ~7.2 mm deep (read from the drawing) | round, about Ø10.8 mm × 6.83 ±0.1 mm | 225 mm; PVC 0.25–0.35 mm, Alu foil 0.024–0.030 mm, cores 76 mm ID / 300 mm OD | 26.07.08 |

Notes for #1: dot sealing pattern 0.8 × 0.8 mm; disc-brush feeder; medicine
name left blank on the drawing; no tooling code on it, and no 50 × 50 card in
the 2025 master list -- likely one of the newer formats. Figures were read off
the PDF and should be checked against the tooling before anyone builds on them.
