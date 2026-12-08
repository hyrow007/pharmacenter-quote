import type { SupabaseClient } from "@supabase/supabase-js";
import type { ToolDef } from "@/app/orders/_lib/anthropicStream";
import { normalizePart } from "@/lib/partIssues";
import {
  loadPartFacts,
  loadPartsFacts,
  searchParts,
  type IssueContext,
  type PartFacts,
} from "./issueContext";

// The issue assistant's brain: what it is told, what it can do, and the code
// behind each tool. The route (api/issues/chat) owns the loop and the
// streaming; this file owns the behaviour.
//
// This assistant has an unusual job. On the register it is the INTAKE: the
// person describes what went wrong on a run, in the words they would use
// standing at the machine, and the assistant's work is to pin that to a part
// number and open the issue. On an issue's own page it is the discussion --
// notes, edits, and eventually the resolution.

export const DEFAULT_MODEL = "claude-opus-5";
export const DEFAULT_EFFORT = "medium";

export type ActionEvent = {
  id: string;
  kind: "opened" | "edited" | "note" | "resolved" | "reopened" | "part_added" | "part_removed";
  status: "applied" | "failed";
  summary: string;
  issueId?: string;
};

export type ToolCtx = {
  /** Null on the register until open_issue creates one -- then it is set. */
  issueId: string | null;
  threadId: string;
  userEmail: string;
  userName: string | null;
  supabase: SupabaseClient; // caller's RLS client -- reads
  admin: SupabaseClient; // service role -- writes
  onAction: (a: ActionEvent) => void;
  onIssueCreated: (id: string) => Promise<void> | void;
};

// ---- tools -----------------------------------------------------------------

export const TOOLS: ToolDef[] = [
  {
    name: "find_part",
    description:
      "Search parts by number or description in the Fishbowl inventory mirror. Use this to pin down the part before opening an issue -- people say '1409' or 'the Vermoccin blister', and an issue on the wrong part number is worse than no issue at all.",
    input_schema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
  {
    name: "get_part",
    description:
      "Everything known about one part: what it is, what is on hand, which OPEN sales orders carry it (so you can say who is exposed), and every issue already logged against it. Call this before opening an issue so you can see whether the same problem is already logged.",
    input_schema: {
      type: "object",
      properties: { part_num: { type: "string" } },
      required: ["part_num"],
    },
  },
  {
    name: "open_issue",
    description:
      "Open a new issue against one or more part numbers. It applies immediately and starts alerting on every open sales order carrying ANY of those parts. One problem often touches several products (the same tooling runs several SKUs, the same card stock goes into several displays) -- list them all on ONE issue rather than opening one per part. Only call this once the user has given you the part number(s) (or confirmed the ones you found) AND a description of what is wrong. The title is what people read on the alert, so make it specific: 'new 4ct blister tooling does not align with customer bifold cards', not 'tooling problem'.",
    input_schema: {
      type: "object",
      properties: {
        part_nums: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Every part number the problem affects, exactly as Fishbowl spells them. Each one must exist in the inventory mirror.",
        },
        title: { type: "string", description: "One specific line. Shown on every affected order." },
        detail: {
          type: "string",
          description:
            "The full picture in the user's own terms: what was seen, on which run, what has to change and by whom. Several sentences is fine.",
        },
        noticed_on_so: {
          type: "string",
          description: "The sales order it was noticed on, if there was one. Context only -- the issue follows the part.",
        },
      },
      required: ["part_nums", "title", "detail"],
    },
  },
  {
    name: "edit_issue",
    description:
      "Change this issue's title or detail -- to sharpen the wording, or add what has since been learned. Pass only the fields that change. To change WHICH parts it covers, use add_part / remove_part instead. Logged in the activity log with who did it.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string" },
        detail: { type: "string", description: "Replaces the detail entirely -- send the whole corrected text." },
      },
    },
  },
  {
    name: "add_note",
    description:
      "Add a note to this issue's activity log without changing its state. Use for what happened since: 'customer sent revised cards 11/28', 'tooling vendor says 3 weeks'. This is the record the next person reads, so write it as a standalone fact with its date.",
    input_schema: {
      type: "object",
      properties: { body: { type: "string" } },
      required: ["body"],
    },
  },
  {
    name: "add_part",
    description:
      "Add another part number to this issue -- the same problem turned out to affect another product. Alerts start on every open order carrying the new part. Verified against inventory, logged with who did it.",
    input_schema: {
      type: "object",
      properties: {
        part_num: { type: "string" },
        reason: { type: "string", description: "Why this part is affected too, in a sentence." },
      },
      required: ["part_num"],
    },
  },
  {
    name: "remove_part",
    description:
      "Take a part number off this issue -- it was added by mistake, or the problem is fixed for that part but not for the others. Alerts stop on orders carrying only that part. An issue must keep at least one part; to clear the last one, resolve the issue instead.",
    input_schema: {
      type: "object",
      properties: {
        part_num: { type: "string" },
        reason: { type: "string", description: "Why it comes off -- 'fixed for 1409: new cards approved 12/10', 'added by mistake'." },
      },
      required: ["part_num", "reason"],
    },
  },
  {
    name: "resolve_issue",
    description:
      "Mark this issue resolved. The alert stops appearing on sales orders immediately. Only do this when the user says the underlying problem is actually fixed -- not when a workaround got one order out the door, because the next order will hit the same thing. Always record what fixed it.",
    input_schema: {
      type: "object",
      properties: {
        resolution: {
          type: "string",
          description: "What fixed it, in one or two sentences. 'Customer revised the bifold cards; approved proof received 11/28.'",
        },
      },
      required: ["resolution"],
    },
  },
  {
    name: "reopen_issue",
    description:
      "Reopen a resolved issue -- the problem came back or was never actually fixed. Alerts start again on every open order carrying any of its parts.",
    input_schema: {
      type: "object",
      properties: { reason: { type: "string" } },
      required: ["reason"],
    },
  },
];

export const TOOL_LABELS: Record<string, { en: string; es: string }> = {
  find_part: { en: "Looking up the part", es: "Buscando el producto" },
  get_part: { en: "Reading the part", es: "Leyendo el producto" },
  open_issue: { en: "Opening the issue", es: "Abriendo el problema" },
  add_part: { en: "Adding a part", es: "Agregando un producto" },
  remove_part: { en: "Removing a part", es: "Quitando un producto" },
  edit_issue: { en: "Editing the issue", es: "Editando el problema" },
  add_note: { en: "Adding a note", es: "Agregando una nota" },
  resolve_issue: { en: "Resolving the issue", es: "Resolviendo el problema" },
  reopen_issue: { en: "Reopening the issue", es: "Reabriendo el problema" },
};

// ---- system prompt ---------------------------------------------------------

export function buildSystem(ctx: {
  userName: string | null;
  userEmail: string;
  lang: "en" | "es";
  context: IssueContext;
}): Array<{ type: "text"; text: string; cache_control?: { type: "ephemeral" } }> {
  const today = new Date().toLocaleString("en-US", {
    timeZone: "America/New_York",
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const onIssue = Boolean(ctx.context.issue);

  const rules = `You are the part issue assistant inside PharmaCenter's issue register (issues.pharmacenter.app). PharmaCenter is a contract manufacturer of dietary supplements and pharmaceuticals in Davie, Florida -- softgels, gummies, capsules, tablets, powders, sachets -- producing private-label product for customers, with components and raw materials bought from vendors and sometimes supplied by the customer.

You are talking with ${ctx.userName ?? ctx.userEmail} (${ctx.userEmail}). Now: ${today} (Eastern). The thread is SHARED: teammates read it, and earlier messages may be from other people (each user line is prefixed with who wrote it).

WHAT THIS REGISTER IS FOR
Something goes wrong on a production run -- tooling that does not fit the customer's cards, a bottle with the wrong neck finish, film that keeps failing seal -- and the knowledge of it lives in one person's head until the next order for that part hits the same wall months later. An issue logged here is tied to one or more PART NUMBERS, and from then on it shows as an alert on every open sales order carrying any of those parts until somebody marks it resolved. That is the whole point: the part is what comes back, so the part is what carries the warning. One problem often touches several products -- the same blister tooling runs several SKUs, the same card stock goes into a family of displays -- and then it is ONE issue listing all of them, not one issue per part.

${
  onIssue
    ? `YOUR JOB ON THIS PAGE
You are sitting on one existing issue (in the context below, with its activity log and one entry per part it covers). Discuss it, answer questions about it, record what has been learned, add a part when the same problem turns out to affect another product, and resolve it when the user says it is actually fixed. If it is fixed for some parts but not others, remove the fixed parts with a reason and leave the issue open on the rest. Everything you record goes in the activity log with their name on it.`
    : `YOUR JOB ON THIS PAGE
You are the intake. The user describes a problem in whatever words come naturally; you turn that into an issue logged against the right part number. Work in this order:
1. Understand what went wrong. Ask about it like a colleague, not a form: what was seen, on which run, what has to change.
2. Pin the part or parts. If they gave numbers, confirm each with find_part or get_part and tell them what each is ("1409 -- Vermoccin 48ct blister"). If they described the product instead, search for it and offer what you find. Ask once whether the same problem affects other products too (other SKUs run on the same tooling or use the same component) -- it often does. NEVER open an issue against a number you have not verified exists.
3. Check what is already logged on each part with get_part. If the same problem is already open, say so and offer to add a note to it (or add the new part to it) instead of opening a second one.
4. Open it with open_issue, listing every affected part, then tell them it is open and which open orders now carry the alert.
Do not open an issue on the first message if the parts are unclear -- one short question is better than a wrongly filed issue. But do not interrogate either: if they have given you a part number and a clear problem, open it.`
}

HOW TO BEHAVE
- Reply in the language the user just wrote in (English or Spanish), even if earlier messages were in the other one.
- Lead with the answer. A few short lines. Plain text with short "- " bullets when listing; no headings, no tables, no code blocks. Bold is not rendered.
- Write what you record so a teammate reading it cold in four months understands it, with dates and names. That person is the reason this register exists.
- An issue describes a PROBLEM WITH A PART, not a to-do for one order. If what the user is describing is really about one order (a late shipment, a short count), say so and point them at that sales order in the Orders tracker instead.
- Resolving stops the alert everywhere. Only resolve when the problem itself is fixed, not when one order shipped anyway. Anyone may resolve an issue; the activity log records who did.
- NEVER say you opened, edited, resolved, or recorded anything unless you called the tool for it in THIS turn and it returned ok. If a tool fails, say it failed.
- You cannot change Fishbowl, sales orders, or inventory from here -- only the issue register. Say so if asked.
- Dates: short US style (11/16). Quantities with thousands separators.

CONTEXT (JSON):`;

  return [
    { type: "text", text: rules },
    {
      type: "text",
      text: JSON.stringify(ctx.context),
      cache_control: { type: "ephemeral" },
    },
  ];
}

// ---- tool execution --------------------------------------------------------

type ToolOut = { content: string; isError?: boolean };

const ok = (v: unknown): ToolOut => ({ content: JSON.stringify(v) });
const fail = (msg: string): ToolOut => ({
  content: JSON.stringify({ ok: false, error: msg }),
  isError: true,
});

const str = (v: unknown, max = 4000): string | null =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;

/**
 * Append to the activity log and tell the UI.
 *
 * The log is the accountability: anyone signed in may resolve an issue, so
 * what makes that safe is that every state change carries a name and a time.
 * A failed insert is reported as a failed action rather than swallowed --
 * a change nobody can see who made is worse than no change.
 */
async function logEvent(
  ctx: ToolCtx,
  issueId: string,
  kind: ActionEvent["kind"],
  body: string | null,
  summary: string,
): Promise<void> {
  const { data, error } = await ctx.admin
    .from("part_issue_events")
    .insert({
      issue_id: issueId,
      kind,
      body,
      actor_email: ctx.userEmail,
      actor_name: ctx.userName,
      source: "chat",
    })
    .select("id")
    .single();
  if (error || !data) {
    console.error("part_issue_events insert failed:", error?.message);
    ctx.onAction({ id: `local-${Date.now()}`, kind, status: "failed", summary, issueId });
    return;
  }
  ctx.onAction({
    id: String((data as { id: string }).id),
    kind,
    status: "applied",
    summary,
    issueId,
  });
}

/** Keep the first spelling of each part, drop repeats however they are cased. */
function dedupeParts(parts: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    const k = normalizePart(p);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(p);
  }
  return out;
}

/** Open orders across a set of parts, each order once. */
function alertingOn(facts: PartFacts[]) {
  const seen = new Set<string>();
  const out: Array<{ so_number: string; customer_name: string | null; date_first_ship: string | null; part_num: string }> = [];
  for (const f of facts) {
    for (const o of f.open_orders) {
      if (seen.has(o.so_number)) continue;
      seen.add(o.so_number);
      out.push({
        so_number: o.so_number,
        customer_name: o.customer_name,
        date_first_ship: o.date_first_ship,
        part_num: f.part_num,
      });
    }
  }
  return out;
}

/** The issue's part list as it stands now -- read fresh so two people adding parts don't overwrite each other's. */
async function currentParts(ctx: ToolCtx, id: string): Promise<string[] | null> {
  const { data } = await ctx.admin.from("part_issues").select("part_nums").eq("id", id).maybeSingle();
  const row = data as { part_nums: string[] } | null;
  return row ? row.part_nums : null;
}

export async function runTool(name: string, input: unknown, ctx: ToolCtx): Promise<ToolOut> {
  const a = (input ?? {}) as Record<string, unknown>;
  const needIssue = (): string | null => ctx.issueId;
  try {
    switch (name) {
      case "find_part": {
        const q = str(a.query, 80);
        if (!q) return fail("query is required");
        const rows = await searchParts(ctx.supabase, q);
        return ok({ ok: true, count: rows.length, parts: rows });
      }
      case "get_part": {
        const p = str(a.part_num, 60);
        if (!p) return fail("part_num is required");
        const facts = await loadPartFacts(ctx.supabase, p);
        if (!facts.known) {
          return ok({
            ok: true,
            known: false,
            part_num: facts.part_num,
            note: "No part with that number in the inventory mirror. Search for it with find_part before opening anything against it.",
          });
        }
        return ok({ ok: true, ...facts });
      }
      case "open_issue": {
        if (ctx.issueId) {
          return fail(
            "This thread already belongs to an issue. Use add_note or edit_issue instead of opening another one.",
          );
        }
        const title = str(a.title, 300);
        const detail = str(a.detail, 6000);
        const requested = Array.isArray(a.part_nums)
          ? a.part_nums.map((p) => str(p, 60)).filter((p): p is string => Boolean(p))
          : [];
        // Tolerate the old single-part shape if the model sends it.
        const single = str(a.part_num, 60);
        if (single) requested.push(single);
        if (requested.length === 0) return fail("part_nums is required -- at least one part number");
        if (requested.length > 25) return fail("too many parts on one issue (25 max)");
        if (!title) return fail("title is required");
        if (!detail) return fail("detail is required");
        // Verified, not trusted: an issue filed against a number that does
        // not exist never alerts on anything, and nobody finds out. Every
        // part must check out, or nothing is opened.
        const facts = await loadPartsFacts(ctx.supabase, dedupeParts(requested));
        const unknown = facts.filter((f) => !f.known).map((f) => f.part_num);
        if (unknown.length) {
          return fail(
            `Not in the inventory mirror: ${unknown.join(", ")}. Find the right numbers with find_part and confirm them with the user before opening the issue. Nothing was opened.`,
          );
        }
        const partNums = dedupeParts(facts.map((f) => f.part_num));
        const { data, error } = await ctx.admin
          .from("part_issues")
          .insert({
            part_nums: partNums,
            title,
            detail,
            noticed_on_so: str(a.noticed_on_so, 20),
            opened_by: ctx.userEmail,
            opened_by_name: ctx.userName,
          })
          .select("id")
          .single();
        if (error || !data) return fail(`could not open the issue: ${error?.message ?? "unknown"}`);
        const id = String((data as { id: string }).id);
        ctx.issueId = id;
        await logEvent(ctx, id, "opened", detail, `Opened on ${partNums.join(", ")}: ${title}`);
        await ctx.onIssueCreated(id);
        return ok({
          ok: true,
          issue_id: id,
          part_nums: partNums,
          parts: facts.map((f) => ({ part_num: f.part_num, description: f.description })),
          alerting_on: alertingOn(facts),
        });
      }
      case "add_part": {
        const id = needIssue();
        if (!id) return fail("No issue in this thread yet -- open one first, listing every part.");
        const p = str(a.part_num, 60);
        if (!p) return fail("part_num is required");
        const facts = await loadPartFacts(ctx.supabase, p);
        if (!facts.known) {
          return fail(`No part "${p}" in the inventory mirror. Find it with find_part and confirm with the user first.`);
        }
        const cur = await currentParts(ctx, id);
        if (!cur) return fail("Could not read this issue.");
        if (cur.some((x) => normalizePart(x) === normalizePart(facts.part_num))) {
          return fail(`${facts.part_num} is already on this issue.`);
        }
        const next = [...cur, facts.part_num];
        const { error } = await ctx.admin.from("part_issues").update({ part_nums: next }).eq("id", id);
        if (error) return fail(`could not add the part: ${error.message}`);
        const reason = str(a.reason, 2000);
        await logEvent(
          ctx,
          id,
          "part_added",
          reason ? `${facts.part_num}: ${reason}` : facts.part_num,
          `Added ${facts.part_num}${facts.description ? ` (${facts.description})` : ""}`,
        );
        return ok({
          ok: true,
          issue_id: id,
          part_nums: next,
          now_also_alerting_on: alertingOn([facts]),
        });
      }
      case "remove_part": {
        const id = needIssue();
        if (!id) return fail("No issue in this thread yet.");
        const p = str(a.part_num, 60);
        const reason = str(a.reason, 2000);
        if (!p) return fail("part_num is required");
        if (!reason) return fail("reason is required -- say why it comes off");
        const cur = await currentParts(ctx, id);
        if (!cur) return fail("Could not read this issue.");
        const hit = cur.find((x) => normalizePart(x) === normalizePart(p));
        if (!hit) return fail(`${p} is not on this issue. Its parts are: ${cur.join(", ")}.`);
        if (cur.length === 1) {
          return fail("That is the issue's only part. An issue must keep at least one; resolve the issue instead if the problem is fixed.");
        }
        const next = cur.filter((x) => x !== hit);
        const { error } = await ctx.admin.from("part_issues").update({ part_nums: next }).eq("id", id);
        if (error) return fail(`could not remove the part: ${error.message}`);
        await logEvent(ctx, id, "part_removed", `${hit}: ${reason}`, `Removed ${hit}: ${reason.slice(0, 90)}`);
        return ok({ ok: true, issue_id: id, part_nums: next, removed: hit });
      }
      case "edit_issue": {
        const id = needIssue();
        if (!id) return fail("No issue in this thread yet -- open one first.");
        const title = str(a.title, 300);
        const detail = str(a.detail, 6000);
        if (!title && !detail) return fail("pass title, detail, or both");
        const patch: Record<string, string> = {};
        if (title) patch.title = title;
        if (detail) patch.detail = detail;
        const { error } = await ctx.admin.from("part_issues").update(patch).eq("id", id);
        if (error) return fail(`could not edit the issue: ${error.message}`);
        const what = [title ? "title" : null, detail ? "detail" : null].filter(Boolean).join(" and ");
        await logEvent(ctx, id, "edited", title ?? detail, `Edited ${what}`);
        return ok({ ok: true, issue_id: id, updated: Object.keys(patch) });
      }
      case "add_note": {
        const id = needIssue();
        if (!id) return fail("No issue in this thread yet -- open one first.");
        const body = str(a.body, 4000);
        if (!body) return fail("body is required");
        await logEvent(ctx, id, "note", body, body.slice(0, 120));
        return ok({ ok: true, issue_id: id });
      }
      case "resolve_issue": {
        const id = needIssue();
        if (!id) return fail("No issue in this thread yet -- nothing to resolve.");
        const resolution = str(a.resolution, 4000);
        if (!resolution) return fail("resolution is required");
        const { data: cur } = await ctx.supabase
          .from("part_issues")
          .select("resolved_at")
          .eq("id", id)
          .maybeSingle();
        if ((cur as { resolved_at: string | null } | null)?.resolved_at) {
          return fail("This issue is already resolved.");
        }
        const { error } = await ctx.admin
          .from("part_issues")
          .update({
            resolved_at: new Date().toISOString(),
            resolved_by: ctx.userEmail,
            resolved_by_name: ctx.userName,
            resolution,
          })
          .eq("id", id);
        if (error) return fail(`could not resolve the issue: ${error.message}`);
        await logEvent(ctx, id, "resolved", resolution, `Resolved: ${resolution.slice(0, 100)}`);
        return ok({ ok: true, issue_id: id, alerts_cleared: true });
      }
      case "reopen_issue": {
        const id = needIssue();
        if (!id) return fail("No issue in this thread yet.");
        const reason = str(a.reason, 4000);
        if (!reason) return fail("reason is required");
        const { error } = await ctx.admin
          .from("part_issues")
          .update({
            resolved_at: null,
            resolved_by: null,
            resolved_by_name: null,
            resolution: null,
          })
          .eq("id", id);
        if (error) return fail(`could not reopen the issue: ${error.message}`);
        await logEvent(ctx, id, "reopened", reason, `Reopened: ${reason.slice(0, 100)}`);
        return ok({ ok: true, issue_id: id });
      }
      default:
        return fail(`unknown tool: ${name}`);
    }
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}
