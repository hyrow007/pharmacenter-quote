import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import AppHeader from "../_components/AppHeader";
import { getLangFromCookie } from "@/lib/i18n/server";
import { makeT, type DictKey } from "@/lib/i18n/dict";

// The apex landing: pharmacenter.app.
//
// Replaces a Wix page that had been the front door since 2023 and listed
// Google Drive folders by department. That page now lives at
// old.pharmacenter.app; this one lists the apps instead (Meetings is hidden
// until it is built out -- see the `hidden` flag below).
//
// Signed-in only, like every other surface. There is no redirect loop to worry
// about: an unauthenticated visitor never reaches this page, because the apex
// "/" is src/app/page.tsx, which renders the sign-in card and only sends a
// signed-in user here. That is also why this needs no middleware rewrite --
// the apex simply isn't a vanity host and falls through to the app.
//
// Tile titles have their own dictionary keys, not the nav ones. A nav label is
// read underneath a wordmark that already names the product -- "Lists" is fine
// there. Standing alone in a list of five tools it is not, which is exactly
// what went wrong the first time this page was written.

// The apex inherited the root layout's title, so every hub tab read "Quotes".
// Deliberately not translated: the other per-route titles are not either, and
// this one is the company name.
export const metadata = { title: "PharmaCenter" };

export const dynamic = "force-dynamic";

type Tool = {
  key: string;
  href: string;
  titleKey: DictKey;
  descKey: DictKey;
  icon: React.ReactNode;
  // Which section the tile sits in. See GROUPS below -- a group with no live
  // tiles does not render, so a group can be declared before it has anything
  // in it.
  group: "sales" | "production" | "fulfillment" | "performance" | "people";
  // Built, named and translated, but not ready to be handed to anyone yet.
  // Kept in the array rather than deleted so restoring it is one word, and so
  // the tile, its icon and its two dictionary keys never drift apart while it
  // waits. Filtered out at render -- see VISIBLE_TOOLS.
  hidden?: boolean;
  // Announced but not built. Renders as a dimmed, unclickable tile with a
  // "Coming soon" badge instead of "Open". Deliberately NOT a link to a stub
  // page: a tile that opens an empty screen is worse than one that says it is
  // not ready, because the reader has to click to find that out.
  comingSoon?: boolean;
};

// Stroke icons rather than glyphs or emoji: they take currentColor, so each
// one picks up the tile's ink in light and dark, and they hold their weight at
// the 26px they render at. Same visual family as the star in NavLinks.
const ICON = {
  strokeWidth: 1.6,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  fill: "none",
  stroke: "currentColor",
  width: 26,
  height: 26,
  viewBox: "0 0 24 24",
  "aria-hidden": true,
};

const TOOLS: Tool[] = [
  {
    key: "quote",
    group: "sales",
    href: "https://quote.pharmacenter.app/workflows",
    titleKey: "hubQuoteName",
    descKey: "hubQuoteDesc",
    // A branching flow: one node splitting into two.
    icon: (
      <svg {...ICON}>
        <circle cx="5" cy="12" r="2.2" />
        <circle cx="19" cy="6" r="2.2" />
        <circle cx="19" cy="18" r="2.2" />
        <path d="M7.2 11 17 6.8M7.2 13 17 17.2" />
      </svg>
    ),
  },
  {
    key: "lists",
    group: "fulfillment",
    href: "https://packing.pharmacenter.app/lists",
    titleKey: "hubListsName",
    descKey: "hubListsDesc",
    // A shipping carton, seam down the middle.
    icon: (
      <svg {...ICON}>
        <path d="M3 8.2 12 4l9 4.2v7.6L12 20l-9-4.2V8.2Z" />
        <path d="M3 8.2 12 12.4l9-4.2M12 12.4V20" />
      </svg>
    ),
  },
  {
    key: "formulas",
    group: "production",
    href: "https://formula.pharmacenter.app/formulas",
    titleKey: "hubFormulasName",
    descKey: "hubFormulasDesc",
    // A lab flask with a fill line.
    icon: (
      <svg {...ICON}>
        <path d="M10 3h4M10.8 3v6.1L5.4 17.6A2 2 0 0 0 7.1 20.7h9.8a2 2 0 0 0 1.7-3.1L13.2 9.1V3" />
        <path d="M7.9 14.5h8.2" />
      </svg>
    ),
  },
  {
    key: "orders",
    group: "sales",
    href: "https://orders.pharmacenter.app/",
    titleKey: "hubOrdersName",
    descKey: "hubOrdersDesc",
    // A clipboard with a checked line — order tracking, not a generic doc.
    icon: (
      <svg {...ICON}>
        <path d="M9 4.5H7.6A1.6 1.6 0 0 0 6 6.1v13.3A1.6 1.6 0 0 0 7.6 21h8.8a1.6 1.6 0 0 0 1.6-1.6V6.1A1.6 1.6 0 0 0 16.4 4.5H15" />
        <rect x="9" y="3" width="6" height="3" rx="1" />
        <path d="M9.2 12.4l1.7 1.7 3.9-3.9" />
      </svg>
    ),
  },
  {
    key: "meetings",
    group: "sales",
    href: "https://meeting.pharmacenter.app/meetings",
    titleKey: "hubMeetingsName",
    descKey: "hubMeetingsDesc",
    // Hidden 2026-09-20: Meetings is not built out. Set this to false (or
    // delete the line) to put the tile back.
    hidden: true,
    // Two overlapping speech bubbles — a recurring conversation, not a date.
    icon: (
      <svg {...ICON}>
        <path d="M14.5 13.2a1.8 1.8 0 0 1-1.8 1.8H7.4L4.3 17.7V6.3a1.8 1.8 0 0 1 1.8-1.8h6.6a1.8 1.8 0 0 1 1.8 1.8Z" />
        <path d="M17.2 8.6h.7a1.8 1.8 0 0 1 1.8 1.8v9.3l-2.8-2.4h-4.3" />
      </svg>
    ),
  },
  {
    key: "dielines",
    group: "production",
    href: "https://dieline.pharmacenter.app/",
    titleKey: "hubDielinesName",
    descKey: "hubDielinesDesc",
    // A sachet with its height and width called out, the way a dieline is
    // actually drawn. The first attempt was an unfolded carton and read as a
    // crate at 26px -- the dimension lines are what say "this is a spec, not
    // a box".
    icon: (
      <svg {...ICON}>
        {/* sachet body and its top seal */}
        <path d="M7.8 4.2h12v13.6h-12z" />
        <path d="M7.8 7.4h12" />
        {/* height, called out on the left */}
        <path d="M4.8 4.2v13.6M3.8 4.2h2M3.8 17.8h2" />
        {/* width, called out underneath */}
        <path d="M7.8 20.6h12M7.8 19.6v2M19.8 19.6v2" />
      </svg>
    ),
  },
  {
    key: "yields",
    // Moved out of production on 2026-12-04, when KPIs went live, for the
    // reason recorded at GROUPS below: a one-tile section is not worth a
    // heading, and "what each run packed" is "how the business is doing" at a
    // tighter zoom.
    group: "performance",
    // Live 2026-10-13: yield. and yields.pharmacenter.app both serve /yields
    // (middleware rewrite; Vercel domains, Wix CNAMEs and Supabase redirect
    // URLs in place for both spellings).
    href: "https://yield.pharmacenter.app/",
    titleKey: "hubYieldsName",
    descKey: "hubYieldsDesc",
    // Bars of uneven height: a yield is a measurement that varies, not a
    // number that climbs. A tidy ascending chart would be a small lie.
    icon: (
      <svg {...ICON}>
        <path d="M4 19.5h16" />
        <path d="M7.5 19.5V14" />
        <path d="M12 19.5V8.5" />
        <path d="M16.5 19.5V11.5" />
      </svg>
    ),
  },
  {
    key: "kpi",
    group: "performance",
    // Live 2026-12-04. The host was already provisioned and serving real
    // figures before the tile was flipped -- checked in the browser, not
    // assumed, because a live tile pointing at an unprovisioned host is
    // exactly how admin.pharmacenter.app sat broken for a month.
    href: "https://kpi.pharmacenter.app/",
    titleKey: "hubKpiName",
    descKey: "hubKpiDesc",
    // A gauge, not another bar chart. Yields already owns bars, and this tile
    // sits two along from it; at 26px two bar charts read as the same tool.
    // A gauge also says the right thing -- a reading against a range, rather
    // than a quantity.
    icon: (
      <svg {...ICON}>
        <path d="M4.5 17.5a7.5 7.5 0 0 1 15 0" />
        <path d="M12 17.5l4.6-4.1" />
        <circle cx="12" cy="17.5" r="0.9" />
      </svg>
    ),
  },
  {
    key: "opportunity",
    group: "sales",
    // Host wired 2026-11-29 (Vercel, Wix, Supabase allowlist). Dimmed until
    // Master flips it live, the same way KPIs and Pallets wait.
    href: "https://opportunity.pharmacenter.app/",
    titleKey: "hubOpportunityName",
    descKey: "hubOpportunityDesc",
    comingSoon: true,
    // A flag on a pole: a lead someone has planted and has to come back to.
    icon: (
      <svg {...ICON}>
        <path d="M6 21V4" />
        <path d="M6 4.5h11l-2.5 3.5L17 11.5H6" />
      </svg>
    ),
  },
  {
    key: "issues",
    group: "production",
    href: "https://issues.pharmacenter.app/",
    titleKey: "hubIssuesName",
    descKey: "hubIssuesDesc",
    // The app is live at quote.pharmacenter.app/issues the moment this
    // deploys; the tile stays dimmed until issues.pharmacenter.app itself is
    // provisioned (Vercel domain, Wix CNAME, Supabase redirect allowlist),
    // the same way Opportunities waited.
    comingSoon: true,
    // A part with a flag on it. Not a warning triangle -- every app has one
    // of those for something transient, and this is the opposite: a problem
    // that stays attached to a part until somebody closes it out.
    icon: (
      <svg {...ICON}>
        <rect x="3.5" y="9" width="9" height="9" rx="1" />
        <path d="M16.5 20V5" />
        <path d="M16.5 5.5h4.5l-1.4 2.2 1.4 2.3h-4.5" />
      </svg>
    ),
  },
  {
    key: "directory",
    group: "people",
    href: "https://directory.pharmacenter.app/",
    titleKey: "hubDirectoryName",
    descKey: "hubDirectoryDesc",
    // Live 2026-12-07. Host on Vercel and in the Supabase allowlist
    // 2026-12-05; Wix CNAMEs for directory./directories. added at go-live.
    // Two heads, one behind the other: people, plural, without being the
    // generic single-user glyph every sign-in button already uses.
    icon: (
      <svg {...ICON}>
        <circle cx="9" cy="8.5" r="3" />
        <path d="M3.5 19a5.5 5.5 0 0 1 11 0" />
        <circle cx="16.5" cy="9.5" r="2.4" />
        <path d="M15 14.2a4.6 4.6 0 0 1 5.5 4.8" />
      </svg>
    ),
  },
  {
    key: "pallet",
    group: "fulfillment",
    // Host not provisioned yet; set it alongside dropping comingSoon.
    href: "https://pallet.pharmacenter.app/",
    titleKey: "hubPalletName",
    descKey: "hubPalletDesc",
    comingSoon: true,
    // Deck plus three blocks, so it reads as a pallet and not a table. The two
    // stacks are deliberately uneven -- the tool answers what FITS, and a tidy
    // matched pair would promise the opposite. Same reasoning as the Yields bars.
    icon: (
      <svg {...ICON}>
        <rect x="5" y="11.5" width="6" height="6" rx="1" />
        <rect x="13" y="9.5" width="6" height="8" rx="1" />
        <path d="M3 17.5h18" />
        <path d="M6 17.5v2.5" />
        <path d="M12 17.5v2.5" />
        <path d="M18 17.5v2.5" />
      </svg>
    ),
  },
  {
    key: "shipping",
    group: "fulfillment",
    // Live on real FedEx credentials since 2026-11-13.
    href: "https://ship.pharmacenter.app/",
    titleKey: "hubShippingName",
    descKey: "hubShippingDesc",
    // One address line over a barcode: a label, not a document. It has to sit
    // near the Packing Lists box and the Dielines sachet without reading as
    // either of them.
    icon: (
      <svg {...ICON}>
        <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
        <path d="M7 8.5h7" />
        <path d="M7 13v4" />
        <path d="M9.5 13v4" />
        <path d="M12 13v4" />
        <path d="M15 13v4" />
        <path d="M17 13v4" />
      </svg>
    ),
  },
];

// The sections, in the order the work happens: what we sold, what we make,
// what goes out the door, how it went. A group with no live tiles renders
// nothing. That is what let "performance" sit here holding only a dimmed KPIs
// tile until 2026-12-04 -- the question of where it belongs got answered once,
// here, rather than being rediscovered on the day it shipped.
//
// Yields sat in production until KPIs went live, then moved here with it:
// "what each run packed" and "how the business is doing" are the same question
// at two zoom levels, and a one-tile section is not worth a heading.
const GROUPS: { key: Tool["group"]; titleKey: DictKey }[] = [
  { key: "sales", titleKey: "hubGroupSales" },
  { key: "production", titleKey: "hubGroupProduction" },
  { key: "fulfillment", titleKey: "hubGroupFulfillment" },
  { key: "performance", titleKey: "hubGroupPerformance" },
  // Who works here. Fits none of the four above -- it is not a stage of the
  // work but the people doing it. Added for Directory, 2026-12-05.
  { key: "people", titleKey: "hubGroupPeople" },
];

const VISIBLE_TOOLS = TOOLS.filter((tool) => !tool.hidden);

// Coming-soon tiles leave their group and collect at the bottom. Scattered
// through the live ones they cost more than they look like they do: Shipping
// has been live on real FedEx credentials since 13 November and was rendering
// LAST, behind all three dimmed tiles, which reads as "least important thing
// here".
const LIVE_TOOLS = VISIBLE_TOOLS.filter((tool) => !tool.comingSoon);
const SOON_TOOLS = VISIBLE_TOOLS.filter((tool) => tool.comingSoon);

// One tile, both states. This was duplicated inline before; the two copies
// had already drifted once in review, which is the usual fate of a block of
// markup written twice.
function renderTile(tool: Tool, t: ReturnType<typeof makeT>) {
  const inner = (
    <>
      <span className="hub-tile__icon">{tool.icon}</span>
      <span className="hub-tile__body">
        <span className="hub-tile__name">{t(tool.titleKey)}</span>
        <span className="hub-tile__desc">{t(tool.descKey)}</span>
      </span>
      {tool.comingSoon ? (
        <span className="hub-tile__soon">{t("hubComingSoon")}</span>
      ) : (
        <span className="hub-tile__go" aria-hidden="true">
          {t("hubOpen")} &rarr;
        </span>
      )}
    </>
  );
  /* A div, not a disabled link: there is nowhere to go, and a link that goes
     nowhere is still focusable and still reads as clickable to a screen
     reader. The live tile is a link whose target is the whole card, rather
     than a word inside it. */
  return tool.comingSoon ? (
    <div className="hub-tile hub-tile--soon">{inner}</div>
  ) : (
    <a className="hub-tile" href={tool.href}>
      {inner}
    </a>
  );
}

export default async function HubPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/");

  const lang = await getLangFromCookie();
  const t = makeT(lang);

  return (
    <div className="app-shell">
      <AppHeader user={{ email: user.email! }} appContext="hub" />
      <main className="page">
        <div className="page__inner">
          <div style={{ marginBottom: 28 }}>
            <p className="eyebrow" style={{ marginBottom: 6 }}>
              {t("hubEyebrow")}
            </p>
            <h1 className="page-header__title" style={{ marginBottom: 6 }}>
              {t("hubTitle")}
            </h1>
            <p className="lede" style={{ marginTop: 4 }}>
              {t("hubLede")}
            </p>
          </div>

          {GROUPS.map((group) => {
            const tools = LIVE_TOOLS.filter((tool) => tool.group === group.key);
            if (tools.length === 0) return null;
            return (
              <section className="hub-section" key={group.key}>
                <h2 className="hub-section__title">{t(group.titleKey)}</h2>
                <ul className="hub-grid">
                  {tools.map((tool) => (
                    <li key={tool.key}>{renderTile(tool, t)}</li>
                  ))}
                </ul>
              </section>
            );
          })}

          {SOON_TOOLS.length > 0 && (
            <section className="hub-section">
              <h2 className="hub-section__title">{t("hubGroupSoon")}</h2>
              <ul className="hub-grid">
                {SOON_TOOLS.map((tool) => (
                  <li key={tool.key}>{renderTile(tool, t)}</li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </main>
    </div>
  );
}
