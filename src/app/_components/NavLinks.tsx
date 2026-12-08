"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffectiveAdmin } from "@/lib/access";
import { makeT, type Lang } from "@/lib/i18n/dict";

// Client-side child of <AppHeader/>. Pulls the current pathname so we can
// underline the active nav link. Kept tiny on purpose — the rest of the
// header stays a server component so user data doesn't have to hop the
// client boundary.
//
// The Admin link is gated on effectiveAdmin so:
//   - Non-admin users never see it (they wouldn't be allowed past the
//     /admin page guard anyway).
//   - Admins in "viewing as user" mode also lose it, which is what we
//     want — the toggle is a way for the admin to verify what a normal
//     user sees, so the Admin link should disappear with everything else.
// The AdminToggle pill itself stays visible in the user-row of AppHeader,
// so an admin can always flip back to admin view.

// v48.7: `onFormulaHost` comes from AppHeader (server-side host read).
// The formula site hides the Workflows link, the quote site hides the
// Formulas link — each subdomain presents as its own product.
export default function NavLinks({
  adminHref,
  onFormulaHost,
  onMeetingHost,
  onOrderHost,
  onYieldHost,
  onDielineHost,
  onShipHost,
  onKpiHost,
  onOpportunityHost,
  onIssueHost,
  onDirectoryHost,
  onAdminHost,
  appContext,
  lang,
}: {
  /** Absolute URL of the hub's /admin, resolved server-side so it stays on
   *  whichever hub domain the visitor is signed in to. Admin is one screen
   *  for the whole ecosystem now; it used to be per-host. */
  adminHref: string;
  onFormulaHost: boolean;
  onMeetingHost: boolean;
  onOrderHost?: boolean;
  onYieldHost?: boolean;
  onDielineHost?: boolean;
  onShipHost?: boolean;
  onKpiHost?: boolean;
  onOpportunityHost?: boolean;
  onIssueHost?: boolean;
  onDirectoryHost?: boolean;
  onAdminHost?: boolean;
  appContext:
    | "quote"
    | "formulas"
    | "packing-list"
    | "meetings"
    | "orders"
    | "yields"
    | "dielines"
    | "shipping"
    | "kpi"
    | "opportunities"
    | "issues"
    | "directory"
    | "admin"
    | "hub";
  lang: Lang;
}) {
  const pathname = usePathname() || "";
  const { effectiveAdmin } = useEffectiveAdmin();
  const t = makeT(lang);

  const isWorkflows =
    pathname === "/workflows" || pathname.startsWith("/workflow/") || pathname === "/start";
  const isFormulas = pathname.startsWith("/formulas");
  const isMeetings = pathname.startsWith("/meetings");
  const isFeedback = pathname.startsWith("/feedback");
  // usePathname() gives the browser's path, not the rewritten one: on
  // admin.<domain>/users it reads "/users". Without the host flag the admin
  // link would quietly stop reading as active on its own host.
  const isAdmin = pathname.startsWith("/admin") || !!onAdminHost;
  const isRoadmap = pathname.startsWith("/roadmap");

  return (
    <nav className="app-nav__links" aria-label="Primary">
      {/* v49.2: the primary link matches the app the visitor is in or
          arrived from — quote gets Workflows, formulas gets Formulas,
          packing list gets Lists. */}
      {appContext === "quote" ? (
        <Link
          href="/workflows"
          className={`app-nav__link${isWorkflows ? " app-nav__link--active" : ""}`}
        >
          {t("navWorkflows")}
        </Link>
      ) : null}
      {appContext === "formulas" ? (
        <Link
          href={onFormulaHost ? "/formulas" : "https://formula.pharmacenter.app/formulas"}
          className={`app-nav__link${isFormulas ? " app-nav__link--active" : ""}`}
        >
          {t("navFormulas")}
        </Link>
      ) : null}
      {appContext === "packing-list" ? (
        <a href="https://packing.pharmacenter.app/lists" className="app-nav__link">
          {t("navLists")}
        </a>
      ) : null}
      {appContext === "meetings" ? (
        <Link
          // The meetings hub is retired; this lands on the orders board,
          // which is what "Meetings" meant in practice.
          href={onOrderHost ? "/" : "https://orders.pharmacenter.app/"}
          className={`app-nav__link${isMeetings ? " app-nav__link--active" : ""}`}
        >
          {t("navMeetings")}
        </Link>
      ) : null}
      {appContext === "orders" ? (
        <Link
          href={onOrderHost ? "/" : "https://orders.pharmacenter.app/"}
          className={`app-nav__link${pathname === "/orders" || pathname.startsWith("/orders/") ? " app-nav__link--active" : ""}`}
        >
          {t("navOrders")}
        </Link>
      ) : null}
      {appContext === "yields" ? (
        <>
          {/* On the yield host "/" is the log and "/history" rewrites to
              /yields/history; elsewhere the full paths are used. */}
          <Link
            href={onYieldHost ? "/" : "/yields"}
            className={`app-nav__link${pathname === "/yields" || pathname === "/" ? " app-nav__link--active" : ""}`}
          >
            {t("navYieldsLog")}
          </Link>
          <Link
            href={onYieldHost ? "/history" : "/yields/history"}
            className={`app-nav__link${pathname.endsWith("/history") ? " app-nav__link--active" : ""}`}
          >
            {t("navYieldsHistory")}
          </Link>
        </>
      ) : null}
      {appContext === "kpi" ? (
        <>
          {/* On the kpi host "/" is the overview and "/sales" etc. rewrite to
              /kpi/sales; elsewhere the full /kpi paths are used. */}
          {(
            [
              ["/", "navKpiOverview"],
              ["/history", "navKpiHistory"],
              ["/sales", "navKpiSales"],
              ["/capacity", "navKpiCapacity"],
            ] as const
          ).map(([path, key]) => {
            const full = path === "/" ? "/kpi" : `/kpi${path}`;
            const active = path === "/" ? pathname === "/" || pathname === "/kpi" : pathname === path || pathname === full;
            return (
              <Link
                key={path}
                href={onKpiHost ? path : full}
                className={`app-nav__link${active ? " app-nav__link--active" : ""}`}
              >
                {t(key)}
              </Link>
            );
          })}
        </>
      ) : null}
      {appContext === "opportunities" ? (
        <Link
          href={onOpportunityHost ? "/" : "/opportunities"}
          className={`app-nav__link${pathname === "/" || pathname === "/opportunities" ? " app-nav__link--active" : ""}`}
        >
          {t("navOppFollowUps")}
        </Link>
      ) : null}
      {appContext === "issues" ? (
        <Link
          href={onIssueHost ? "/" : "/issues"}
          className={`app-nav__link${pathname === "/" || pathname === "/issues" ? " app-nav__link--active" : ""}`}
        >
          {t("navIssues")}
        </Link>
      ) : null}
      {appContext === "directory" ? (
        <Link
          href={onDirectoryHost ? "/" : "/directory"}
          className={`app-nav__link${pathname === "/" || pathname === "/directory" ? " app-nav__link--active" : ""}`}
        >
          {t("navDirectory")}
        </Link>
      ) : null}
      {/* v49: Feedback and Admin are canonical on the quote host and
          shared by all PharmaCenter apps (packing list links here too).
          From the formula subdomain they're absolute URLs — a relative
          /feedback there would get rewritten into /formulas/feedback. */}
      <Link
        href={
          onFormulaHost || onMeetingHost || onOrderHost || onYieldHost || onDielineHost || onShipHost || onKpiHost || onOpportunityHost || onIssueHost || onDirectoryHost || onAdminHost
            ? `https://quote.pharmacenter.app/feedback?from=${appContext}`
            : appContext === "quote"
              ? "/feedback"
              : `/feedback?from=${appContext}`
        }
        className={`app-nav__link${isFeedback ? " app-nav__link--active" : ""}`}
      >
        {t("navFeedback")}
      </Link>
      {/* Roadmap: hub only, admins only. Relative href on purpose -- the hub
          is served on pharmacenter.app AND pharmacenter.tools, and a sign-in
          on one does not carry to the other, so the link must stay on
          whichever host the admin is already signed in to. */}
      {appContext === "hub" && effectiveAdmin ? (
        <Link
          href="/roadmap"
          className={`app-nav__link${isRoadmap ? " app-nav__link--active" : ""}`}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="currentColor"
            aria-hidden="true"
            style={{ marginRight: 4, verticalAlign: "-1px" }}
          >
            <path d="M12 2l2.9 6.9L22 10l-5.5 4.8L18.2 22 12 18.3 5.8 22l1.7-7.2L2 10l7.1-1.1L12 2z" />
          </svg>
          {t("navRoadmap")}
        </Link>
      ) : null}
      {effectiveAdmin ? (
        <a
          href={adminHref}
          className={`app-nav__link${isAdmin ? " app-nav__link--active" : ""}`}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="currentColor"
            aria-hidden="true"
            style={{ marginRight: 4, verticalAlign: "-1px" }}
          >
            <path d="M12 2l2.9 6.9L22 10l-5.5 4.8L18.2 22 12 18.3 5.8 22l1.7-7.2L2 10l7.1-1.1L12 2z" />
          </svg>
          {t("navAdmin")}
        </a>
      ) : null}
    </nav>
  );
}
