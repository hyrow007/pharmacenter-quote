import "server-only";
import { gql, mondayToken } from "@/app/admin/monday/_lib/load";

// The Monday board this app is a lens over. Spelled `Oportunites` on Monday --
// a name search for "Opportunities" finds nothing. Main workspace.
export const BOARD_ID = 18402939575;
export const ACCOUNT = "https://pharmacenterusa-squad.monday.com";
export const itemUrl = (id: number | string) => `${ACCOUNT}/boards/${BOARD_ID}/pulses/${id}`;

// Column ids, from the 2026-11-29 audit (claude/opportunities.md). Email and
// phone are deliberately not read: the app has no use for them.
const COL = {
  number: "text_mm16xgm6", //       Opportunity Number -- TEXT, a label not a key
  contactDate: "text_mm16e48y", //  Contact Date -- free text, not a date
  contact: "text_mm16epk6",
  owners: "multiple_person_mm93m96h", // Lead Owner -- can hold two people
  classification: "color_mm16rme1", // Hot / Warm / Cold / Nope
  source: "color_mm16wwet",
  company: "text_mm16pfz2",
  lastInteraction: "date_mm16rhy4",
  nextFollowUp: "date_mm93ye0j",
  // Added by the board's owner 2026-11-29.
  outcome: "color_mm9jcayc", //       Won / Lost / No response / Not a fit
  outcomeReason: "text_mm9jxss2",
  quoteNumbers: "text_mm9jjm01", //  "Q0123, Q0124"
  // Added 2026-12-07 with the Business Development Projects group.
  brief: "link_mm9tf0xp", //          link to the project brief
} as const;
const COL_IDS = Object.values(COL);

export type BoardItem = {
  item_id: number;
  name: string;
  group_id: string | null;
  group_title: string | null;
  opportunity_number: string | null;
  company: string | null;
  contact: string | null;
  owners: string[];
  classification: string | null;
  source_type: string | null;
  contact_date_text: string | null;
  last_interaction: string | null; // YYYY-MM-DD
  next_follow_up: string | null; //  YYYY-MM-DD
  quote_numbers: string[];
  /** Where quote_numbers came from: the Quote Numbers column, or parsed from the name. */
  quote_source: "column" | "name" | null;
  outcome: string | null;
  outcome_reason: string | null;
  update_count: number;
  last_update_at: string | null;
  last_update_by: string | null;
  monday_created_at: string | null;
  monday_updated_at: string | null;
  /** Link column "Brief". Read live for display; not stored (no column for it). */
  brief_url: string | null;
  /** The latest update's text. Read live for display; NEVER written to the database. */
  latest_update_text: string | null;
};

type RawItem = {
  id: string;
  name: string;
  created_at: string | null;
  updated_at: string | null;
  group: { id: string; title: string } | null;
  column_values: { id: string; text: string | null }[];
  // Newest first. Monday ignores a second, differently-limited alias of the
  // same field (checked 2026-11-29), so one list serves count and latest.
  updates: { created_at: string | null; text_body: string | null; creator: { name: string } | null }[];
};
type RawPage = { cursor: string | null; items: RawItem[] };

const ITEM_FIELDS = `cursor items {
  id name created_at updated_at
  group { id title }
  column_values(ids: $cols) { id text }
  updates(limit: 100) { created_at text_body creator { name } }
}`;

const clean = (s: string | null | undefined): string | null => {
  const v = (s ?? "").trim();
  return v === "" ? null : v;
};
const isoDate = (s: string | null | undefined): string | null => {
  const v = clean(s);
  return v && /^\d{4}-\d{2}-\d{2}$/.test(v.slice(0, 10)) ? v.slice(0, 10) : null;
};

/**
 * Quote numbers embedded in an item name: "(Q0071)", "(Q0012, Q0014)".
 * Strict on purpose -- a Q followed by exactly four digits, on word
 * boundaries. Anything looser starts matching product codes.
 */
export function parseQuoteNumbers(name: string): string[] {
  const out = new Set<string>();
  for (const m of name.matchAll(/\bQ(\d{4})\b/gi)) out.add(`Q${m[1]}`);
  return [...out].sort();
}

/**
 * The Quote Numbers column wins when it has anything in it; the item name is
 * the fallback for items nobody has filled in yet. Same strict pattern for
 * both, so "q123" or "Q-0123" is ignored rather than guessed at.
 */
function quoteNumbers(column: string | null | undefined, name: string): Pick<BoardItem, "quote_numbers" | "quote_source"> {
  const fromColumn = parseQuoteNumbers(column ?? "");
  if (fromColumn.length) return { quote_numbers: fromColumn, quote_source: "column" };
  const fromName = parseQuoteNumbers(name);
  return { quote_numbers: fromName, quote_source: fromName.length ? "name" : null };
}

function toItem(r: RawItem): BoardItem {
  const cv: Record<string, string | null> = {};
  for (const c of r.column_values) cv[c.id] = c.text;
  const owners = (clean(cv[COL.owners]) ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
  const latest = r.updates[0] ?? null;
  return {
    item_id: Number(r.id),
    name: r.name,
    group_id: r.group?.id ?? null,
    group_title: r.group?.title ?? null,
    opportunity_number: clean(cv[COL.number]),
    company: clean(cv[COL.company]),
    contact: clean(cv[COL.contact]),
    owners,
    classification: clean(cv[COL.classification]),
    source_type: clean(cv[COL.source]),
    contact_date_text: clean(cv[COL.contactDate]),
    last_interaction: isoDate(cv[COL.lastInteraction]),
    next_follow_up: isoDate(cv[COL.nextFollowUp]),
    ...quoteNumbers(cv[COL.quoteNumbers], r.name),
    outcome: clean(cv[COL.outcome]),
    outcome_reason: clean(cv[COL.outcomeReason]),
    // A link column's text reads "label - https://...": take the URL.
    brief_url: (clean(cv[COL.brief]) ?? "").match(/https?:\/\/\S+/)?.[0] ?? null,
    update_count: r.updates.length,
    last_update_at: latest?.created_at ?? null,
    last_update_by: latest?.creator?.name ?? null,
    monday_created_at: r.created_at,
    monday_updated_at: r.updated_at,
    latest_update_text: clean(latest?.text_body),
  };
}

/** Every item on the board, read live. Throws on any API failure. */
export async function readBoard(): Promise<BoardItem[]> {
  const token = mondayToken();
  const first = await gql<{ boards: { items_page: RawPage }[] }>(
    token,
    `query ($b: [ID!], $cols: [String!]) { boards(ids: $b) { items_page(limit: 200) { ${ITEM_FIELDS} } } }`,
    { b: [String(BOARD_ID)], cols: COL_IDS },
  );
  const board = first.boards[0];
  if (!board) throw new Error(`Monday board ${BOARD_ID} not found, or the token cannot see it`);
  const raw: RawItem[] = [...board.items_page.items];
  let cursor = board.items_page.cursor;
  while (cursor) {
    const next = await gql<{ next_items_page: RawPage }>(
      token,
      `query ($c: String!, $cols: [String!]) { next_items_page(cursor: $c, limit: 200) { ${ITEM_FIELDS} } }`,
      { c: cursor, cols: COL_IDS },
    );
    raw.push(...next.next_items_page.items);
    cursor = next.next_items_page.cursor;
  }
  return raw.map(toItem);
}
