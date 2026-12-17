import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { Html5Qrcode } from "html5-qrcode";
import { useIsFetching, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "./standalone-ui";
import { FIELDS } from "./fields.generated";
import { api, type ApiResponse } from "./api";
import {
CAMPAIGN_CATEGORIES,
EVENT_CATEGORIES,
VOTING_CATEGORIES,
timeLeft,
IMAGE_OPTIONS,
ProgressBar,
QrCode,
daysUntil,
downloadTicketCalendarFile,
downloadWalletPassImage,
formatEventDate,
formatInstant,
formatShortDate,
imageFor,
money,
} from "./lib";
import {
directionsUrl,
eventPlace,
mountVenueMap,
placeSearchUrl,
type MapHandle,
type PlaceRef,
} from "./maps";
import heroStadiumImg from "./assets/hero-stadium.webp";
import gospelChoirImg from "./assets/gospel-choir.webp";
import comedyNightImg from "./assets/comedy-night.webp";
import galaImg from "./assets/gala-fundraiser.webp";
import ticketzilaMarkImg from "./assets/ticketzila-mark.png";


type EventItem = ApiResponse<typeof api, "listEvents">["events"][number];
type CampaignItem = ApiResponse<typeof api, "listCampaigns">["campaigns"][number];
type ContestItem = ApiResponse<typeof api, "listContests">["contests"][number];
type TicketItem = ApiResponse<typeof api, "findTickets">["tickets"][number];
type DonationResult = ApiResponse<typeof api, "donate">;
type PlaceItem = ApiResponse<typeof api, "searchLocations">["places"][number];

type Tab = "home" | "events" | "fundraisers" | "voting" | "leaderboards" | "tickets" | "door" | "dashboard" | "tools" | "account" | "faq" | "terms";

type AccountItem = ApiResponse<typeof api, "loginAccount">["account"];

const ACCOUNT_KEY = "showfund_account";
function loadStoredAccount(): AccountItem | null {
  try {
    const raw = localStorage.getItem(ACCOUNT_KEY);
    return raw ? (JSON.parse(raw) as AccountItem) : null;
  } catch { return null; }
}
function storeAccount(a: AccountItem | null) {
  try {
    if (a) localStorage.setItem(ACCOUNT_KEY, JSON.stringify(a));
    else localStorage.removeItem(ACCOUNT_KEY);
  } catch { /* storage unavailable */ }
}
const STAFF_KEY = "showfund_staff";
type StaffSession = { staffId: number; staffName: string; eventId: number; eventTitle: string; accessCode: string };
function loadStaffSession(): StaffSession | null {
  try {
    const raw = localStorage.getItem(STAFF_KEY);
    return raw ? (JSON.parse(raw) as StaffSession) : null;
  } catch { return null; }
}
function storeStaffSession(s: StaffSession | null) {
  try {
    if (s) localStorage.setItem(STAFF_KEY, JSON.stringify(s));
    else localStorage.removeItem(STAFF_KEY);
  } catch { /* storage unavailable */ }
}
// One unified account can do both: roles is the capability list chosen at
// sign-up and changeable later in settings. Older stored accounts only
// have `role`, so fall back to that.
function canDo(a: AccountItem | null | undefined, role: "promoter" | "organiser"): a is AccountItem {
  if (!a) return false;
  if (isAdmin(a)) return true;
  const roles = (a as { roles?: string[] }).roles;
  if (Array.isArray(roles) && roles.length > 0) return roles.includes(role);
  return a.role === role;
}
// The pre-made admin test account: no registration, straight to sign-in
// from the Account page. The server marks it with the isAdmin flag — the
// admin credential itself is never sent to or shown in the client.
function isAdmin(a: AccountItem | null | undefined): boolean {
  if (!a) return false;
  return (a as { isAdmin?: boolean }).isAdmin === true;
}
function roleLabel(a: AccountItem): string {
  if (isAdmin(a)) return "Admin · Test everything";
  const p = canDo(a, "promoter");
  const o = canDo(a, "organiser");
  if (p && o) return "Sell tickets + Raise funds + Voting";
  if (p) return "Sell tickets";
  if (o) return "Raise funds + Voting";
  return "Account";
}

type Route =
  | { name: "home" }
  | { name: "event"; id: number }
  | { name: "campaign"; id: number }
  | { name: "contest"; id: number }
  | { name: "createEvent"; mode?: "ticketed" | "publicity" }
  | { name: "createCampaign" }
  | { name: "createContest" }
  | { name: "bought"; orderId: number; tickets: TicketItem[] }
  | { name: "receipt"; result: DonationResult };

// ---- Client-side routing: one URL per page ----
// The app is a single-page app, so every "page" used to share the same
// URL — nothing could be bookmarked, shared or opened directly. Each
// tab/route now has a clean path, kept in step with the address bar via
// the History API (pushState on navigation, popstate for Back/Forward).
// The server already serves the app shell for any unknown path (the SPA
// fallback in server/src/index.ts), so a deep link loads the app and the
// client restores the right page from the URL on load.
const TAB_PATHS: Record<Tab, string> = {
  home: "/",
  events: "/events",
  fundraisers: "/fundraisers",
  voting: "/voting",
  leaderboards: "/leaderboards",
  tickets: "/my-tickets",
  door: "/door-check-in",
  dashboard: "/dashboard",
  tools: "/planner-tools",
  account: "/account",
  faq: "/help",
  terms: "/terms",
};

function pathFor(tab: Tab, route: Route, category: string, dashboardSection: "events" | "fundraisers" | "voting"): string {
  switch (route.name) {
    case "event": return `/events/${route.id}`;
    case "campaign": return `/fundraisers/${route.id}`;
    case "contest": return `/voting/${route.id}`;
    case "createEvent": return route.mode === "publicity" ? "/list-free-entry" : "/sell-tickets";
    case "createCampaign": return "/start-fundraiser";
    case "createContest": return "/start-voting";
    case "bought": return `/my-tickets/bought/${route.orderId}`;
    case "receipt": return `/fundraisers/receipt/${route.result.donation.receiptCode}`;
    case "home": {
      const base = TAB_PATHS[tab];
      if (tab === "events" && category) return `${base}?category=${encodeURIComponent(category)}`;
      if (tab === "dashboard" && dashboardSection !== "events") return `${base}?section=${dashboardSection}`;
      return base;
    }
  }
}

type ParsedPath = { tab: Tab; route: Route; category: string; dashboardSection?: "events" | "fundraisers" | "voting" };
function parsePath(): ParsedPath {
  const home: ParsedPath = { tab: "home", route: { name: "home" }, category: "" };
  if (typeof window === "undefined") return home;
  const parts = window.location.pathname.split("/").filter(Boolean);
  const params = new URLSearchParams(window.location.search);
  const num = (s: string | undefined) => {
    const n = Number(s);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  if (parts.length === 0) return home;
  const [first, second] = parts;
  // Create flows have their own URLs, so a footer or shared link opens
  // the flow itself — not a list page. /events/new, /fundraisers/new and
  // /voting/new still work as aliases and are canonicalised to these.
  if (first === "sell-tickets") return { tab: "events", route: { name: "createEvent", mode: "ticketed" }, category: "" };
  if (first === "list-free-entry") return { tab: "events", route: { name: "createEvent", mode: "publicity" }, category: "" };
  if (first === "start-fundraiser") return { tab: "fundraisers", route: { name: "createCampaign" }, category: "" };
  if (first === "start-voting") return { tab: "voting", route: { name: "createContest" }, category: "" };
  if (first === "events") {
    if (second === "new") return { tab: "events", route: { name: "createEvent", mode: "ticketed" }, category: "" };
    const id = num(second);
    if (id !== null) return { tab: "events", route: { name: "event", id }, category: "" };
    return { tab: "events", route: { name: "home" }, category: params.get("category") ?? "" };
  }
  if (first === "fundraisers") {
    if (second === "new") return { tab: "fundraisers", route: { name: "createCampaign" }, category: "" };
    // A receipt's data lives only in memory — a reload (or Forward) to a
    // receipt URL lands on the fundraisers list instead of a blank receipt.
    if (second === "receipt") return { tab: "fundraisers", route: { name: "home" }, category: "" };
    const id = num(second);
    if (id !== null) return { tab: "fundraisers", route: { name: "campaign", id }, category: "" };
    return { tab: "fundraisers", route: { name: "home" }, category: "" };
  }
  if (first === "voting") {
    if (second === "new") return { tab: "voting", route: { name: "createContest" }, category: "" };
    const id = num(second);
    if (id !== null) return { tab: "voting", route: { name: "contest", id }, category: "" };
    return { tab: "voting", route: { name: "home" }, category: "" };
  }
  if (first === "my-tickets") {
    // Bought tickets live only in memory — a reload (or Forward) to a
    // bought URL lands on My tickets instead of an empty confirmation.
    return { tab: "tickets", route: { name: "home" }, category: "" };
  }
  if (parts.length === 1) {
    const byPath = (Object.keys(TAB_PATHS) as Tab[]).find((t) => TAB_PATHS[t] === `/${first}`);
    if (byPath) {
      // The dashboard's three sub-sections (My events / My fundraisers /
      // My voting) are separate views, so they get their own URL too:
      // /dashboard, /dashboard?section=fundraisers, /dashboard?section=voting.
      const sectionParam = params.get("section");
      const dashboardSection = byPath === "dashboard" && (sectionParam === "fundraisers" || sectionParam === "voting") ? sectionParam : undefined;
      return { tab: byPath, route: { name: "home" }, category: "", dashboardSection };
    }
  }
  return home; // Unknown path — land on Home; the sync effect fixes the URL to /.
}

const HELP_FAQS: { q: string; a: string }[] = [
  {
    q: "How do I buy tickets and get in?",
    a: "Open an event, pick your tickets (Early Bird, General Admission, VIP — whichever tiers the promoter offers) and check out. Each ticket gets its own QR code and entry code: show the QR at the door and it is scanned once — a second scan of the same ticket is refused. You can check any ticket's authenticity first with the Locate event checker on the home page.",
  },
  {
    q: "Where do I find my tickets?",
    a: "In My tickets. From there you can save a Wallet-style pass, add the show to your calendar with a 2-hour reminder, set a reminder before the show, and get directions to the venue.",
  },
  {
    q: "Can I transfer a ticket or get a refund?",
    a: "Yes — in My tickets you can transfer a valid ticket to a friend by changing the holder name, or refund the whole order. A refund voids every unused ticket on that order, so those QR codes will no longer get anyone in.",
  },
  {
    q: "How does door check-in work?",
    a: "Door staff use the Door check-in section: scan the ticket's QR code with the camera, or type the entry code if scanning isn't working. Promoters invite doormen from their dashboard with a one-event DOOR code — a doorman can only scan tickets for that one event and never sees money or the promoter's account.",
  },
  {
    q: "How do I sell tickets, start a fundraiser or run a vote?",
    a: "You need one Ticketzila account. At sign-up you choose what you want to do — Sell tickets, Raise funds, or both — and you can add or change either later in Account settings without registering again. Voting contests live on the organiser side, alongside fundraisers. Signed-in promoters and organisers go straight from the home page buttons to listing; new people are taken to open an account first, then continue automatically.",
  },
  {
    q: "What does Ticketzila charge?",
    a: "Every section offers the same two ways to list. Pay As You Earn — nothing upfront, Ticketzila takes a cut of the money that comes in: 2% of ticket sales (3% altogether if you Promote an event — not 2% + 3%), 5% of donations on a Share the Raise fundraiser, or 10% of vote payments on a Paid vote contest. Prepay & Keep It All — pay a one-off fee upfront and keep 100% of what comes in: a Free entry event listing (£15 Listed, £35 Boosted or £75 Headline), a Prepaid in Full fundraiser (£10 Starter, £25 Standard or £50 Premium), or a Free vote contest (£10 Starter, £25 Standard or £50 Premium, voters pay nothing).",
  },
  {
    q: "How do donations and receipts work?",
    a: "Open a fundraiser and donate from its page. Your donation adds to the total raised straight away, the progress bar and the Highest fund raised this week leaderboard update from real donations, and you get a printable receipt with its own receipt code.",
  },
  {
    q: "What is a free-entry event?",
    a: "An event with no tickets to sell — a wedding, a party, a church service, an open day. The organiser lists it the Prepay & Keep It All way: they prepay a one-off listing fee (£15 Listed, £35 Boosted or £75 Headline) and guests simply turn up on the day. Free-entry events appear on the Events page with a “Free entry” badge, and visitors can filter the list to free-entry events only.",
  },
  {
    q: "How does voting work — and who can vote?",
    a: "Open the Voting section and pick a contest. Each contest shows its rules, its contestants with live vote counters, and exactly who is allowed to vote: some contests are open to everyone, some allow one vote per email address, some need a voting code from the organiser, and some are limited to a registered voters list the organiser provides — only emails on that list can vote, once each. Every contest has opening and closing times set by the organiser and closes automatically when the time is up. Contests use Ticketzila's two ways to list: a Free vote contest is Prepay & Keep It All (the organiser prepays a one-off fee, voters pay nothing, one vote per email) and a Paid vote contest is Pay As You Earn (no upfront fee; voters pay per vote and Ticketzila takes 10% of vote payments) — the contest page and the leaderboards always show which.",
  },
  {
    q: "Is there an admin sign-in for testing?",
    a: "Yes — for the site owner testing this test version. On the Account page, the Admin sign in card needs no registration: the owner signs straight in with the admin email and password given to them separately (they are never shown on the site). The admin account can sell tickets, raise funds and run voting contests, and its dashboard shows every event, fundraiser and contest on Ticketzila so everything can be checked in one place.",
  },
  {
    q: "What payment methods can I use?",
    a: "Card — Visa, Mastercard, Amex, Diners, Discover and JCB are recognised by the card form. Apple Pay and Google Pay are not set up in this test version. Card details are validated in your browser only and are never sent to or stored on Ticketzila.",
  },
  {
    q: "Is checkout taking real money?",
    a: "Not in this test version. Checkout is a labelled demo: card details are checked in your browser only and are never sent to or stored on Ticketzila, and no real payment is taken or refunded. Live payments will be handled by a PCI-DSS provider such as Stripe.",
  },
];

const SECTIONS: { tab: Tab; label: string; detail: string }[] = [
  { tab: "home", label: "Home", detail: "Featured shows, fundraisers and live voting" },
  { tab: "events", label: "Events", detail: "Paid tickets and free-entry events — gigs, games, weddings and more" },
  { tab: "fundraisers", label: "Fundraisers", detail: "Browse every cause raising money now" },
  { tab: "voting", label: "Voting", detail: "Live contests — vote for contestants before time runs out" },
  { tab: "leaderboards", label: "Leaderboards", detail: "Top fundraisers, trending events and live voting" },
  { tab: "tickets", label: "My tickets", detail: "Your QR tickets, wallet passes and reminders" },
  { tab: "door", label: "Door check-in", detail: "Scan or type a ticket code at the door" },
  { tab: "dashboard", label: "My dashboard", detail: "Your events, fundraisers, voting contests, sales and door staff" },
  { tab: "tools", label: "Planner tools", detail: "Weather forecasts and live currency conversion" },
  { tab: "account", label: "Account", detail: "Sign in, register and manage what you can do" },
  { tab: "faq", label: "Help & FAQ", detail: "Answers about tickets, refunds, fees, payments and more" },
];

export function App() {
  // Start on the page the URL names (deep link, refresh, shared link),
  // not always on Home.
  const [initialPage] = useState<ParsedPath>(parsePath);
  const [tab, setTab] = useState<Tab>(initialPage.tab);
  // Category chosen from the home page chips — carried into the Events page.
  const [eventCategory, setEventCategory] = useState(initialPage.category);
  const [route, setRoute] = useState<Route>(initialPage.route);
  // Dashboard sub-section (My events / My fundraisers / My voting) —
  // lifted here so it has its own URL (?section=) and survives remounts.
  const [dashboardSection, setDashboardSection] = useState<"events" | "fundraisers" | "voting">(initialPage.dashboardSection ?? "events");
  const [sectionsOpen, setSectionsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  // "Create" heart in the header: the three listing actions (Sell tickets,
  // Start a fundraiser, Start a vote) fan out from one pulsating heart
  // instead of taking up three pill buttons in the header.
  const [createOpen, setCreateOpen] = useState(false);
  // The panel stays mounted for ~260ms after closing so the buttons can
  // slide back into the heart instead of vanishing instantly.
  const [createRendered, setCreateRendered] = useState(false);
  const createCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const createRef = useRef<HTMLDivElement | null>(null);
  const openCreate = () => {
    if (createCloseTimerRef.current !== null) { clearTimeout(createCloseTimerRef.current); createCloseTimerRef.current = null; }
    setCreateRendered(true);
    // Mount hidden first, then flip open on the next frame so the
    // slide-in transition actually plays.
    requestAnimationFrame(() => requestAnimationFrame(() => setCreateOpen(true)));
  };
  const closeCreate = () => {
    setCreateOpen(false);
    if (createCloseTimerRef.current !== null) clearTimeout(createCloseTimerRef.current);
    createCloseTimerRef.current = setTimeout(() => { setCreateRendered(false); createCloseTimerRef.current = null; }, 260);
  };
  useEffect(() => () => {
    if (createCloseTimerRef.current !== null) clearTimeout(createCloseTimerRef.current);
  }, []);
  // Close the fan-out on Escape or on a click/tap anywhere outside it.
  useEffect(() => {
    if (!createOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (createRef.current && !createRef.current.contains(e.target as Node)) closeCreate();
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") closeCreate();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
    // closeCreate is stable enough for this effect's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createOpen]);
  const [printNode, setPrintNode] = useState<ReactNode>(null);
  const [account, setAccount] = useState<AccountItem | null>(() => loadStoredAccount());
  const updateAccount = (a: AccountItem | null) => { setAccount(a); storeAccount(a); };
  type PendingFlow = "createEvent" | "createEventPublicity" | "createCampaign" | "createContest";
  const [pendingFlow, setPendingFlow] = useState<PendingFlow | null>(null);
  // Home-page start buttons lead to accounts first: signed-in promoters /
  // organisers go straight to their listing flow; anyone else is taken to
  // open the right account first, then continues to the flow automatically.
  // The free-entry link opens the same event form pre-set to a free-entry
  // listing — and the pending flow remembers that choice through sign-in.
  const startSellTickets = (mode: "ticketed" | "publicity" = "ticketed") => {
    const flow: PendingFlow = mode === "publicity" ? "createEventPublicity" : "createEvent";
    if (canDo(account, "promoter")) { setPendingFlow(null); setRoute({ name: "createEvent", mode }); }
    else { setPendingFlow(flow); goTab("account"); }
  };
  const startFundraiser = () => {
    if (canDo(account, "organiser")) { setPendingFlow(null); setRoute({ name: "createCampaign" }); }
    else { setPendingFlow("createCampaign"); goTab("account"); }
  };
  const startVote = () => {
    if (canDo(account, "organiser")) { setPendingFlow(null); setRoute({ name: "createContest" }); }
    else { setPendingFlow("createContest"); goTab("account"); }
  };

  const goTab = (t: Tab) => {
    setTab(t);
    setRoute({ name: "home" });
    setSectionsOpen(false);
  };

  // ---- Page navigation: scroll to top + loading bar + enter transition ----
  // The app is a single-page app: every "page" (tab, event/fundraiser/
  // contest detail, create form, bought/receipt screens) is a change of
  // `tab`/`route` state, and before this change the window simply stayed
  // wherever it was scrolled to while the new content popped in with no
  // feedback — clicking a card at the bottom of the home page could open
  // a detail page the visitor never saw. A page is identified by this
  // key; everything below keys off it.
  const pageKey = `${tab}:${route.name}:${"id" in route ? route.id : ""}${"orderId" in route ? route.orderId : ""}`;
  // Scroll to the top of the new page before it paints (layout effect,
  // not a normal effect, so there is no flash of the new page at the old
  // scroll position). Back navigation also lands at the top of the page
  // it returns to: that is the predictable multi-page behaviour — the
  // visitor asked for a different page, not to resume mid-list.
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [pageKey]);

  // ---- Keep the address bar in step with the page ----
  // Every navigation in the app is a change of `tab`/`route` state (all
  // 27 call sites flow through setTab/setRoute/goTab), so one effect here
  // keeps the URL right everywhere — Sections panel, header, masthead
  // chips, search results, footer, "See all", card clicks, create-flow
  // redirects and back buttons — with no per-call-site changes. A new
  // page pushes a history entry, so Back/Forward work; only a filter
  // change (same path, new ?category=) replaces, so Back doesn't step
  // through every category chip tap. The first run fixes the bar without
  // adding an entry (deep link, or an unknown path that parsePath sent
  // home). popstate sets the flag below so restoring a page from the URL
  // doesn't push the same URL back on top of it.
  const skipUrlSyncRef = useRef(false);
  const lastUrlRef = useRef<string | null>(null);
  useEffect(() => {
    const target = pathFor(tab, route, eventCategory, dashboardSection);
    const current = window.location.pathname + window.location.search;
    if (skipUrlSyncRef.current) {
      skipUrlSyncRef.current = false;
      lastUrlRef.current = current;
      return;
    }
    if (target === current) {
      lastUrlRef.current = target;
      return;
    }
    if (lastUrlRef.current === null || target.split("?")[0] === window.location.pathname) {
      window.history.replaceState(null, "", target);
    } else {
      window.history.pushState(null, "", target);
    }
    lastUrlRef.current = target;
  }, [tab, route, eventCategory, dashboardSection]);

  // Browser Back/Forward: restore the page from the URL.
  useEffect(() => {
    const onPopState = () => {
      skipUrlSyncRef.current = true;
      const p = parsePath();
      setEventCategory(p.category);
      setDashboardSection(p.dashboardSection ?? "events");
      setTab(p.tab);
      setRoute(p.route);
      setSectionsOpen(false);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  // Top progress bar, driven by real data loading: it counts only queries
  // that have never returned data yet (status "pending"). Background
  // refetches — the 15-second leaderboard/dashboard polls, refetch-on-
  // mount of already-cached lists — have status "success", so they never
  // flash the bar.
  const firstLoadFetching = useIsFetching({
    predicate: (q) => q.state.status === "pending",
  });
  const firstLoadFetchingRef = useRef(firstLoadFetching);
  firstLoadFetchingRef.current = firstLoadFetching;
  const [showFetchBar, setShowFetchBar] = useState(false);
  useEffect(() => {
    if (firstLoadFetching === 0) { setShowFetchBar(false); return; }
    const t = setTimeout(() => setShowFetchBar(true), 120);
    return () => clearTimeout(t);
  }, [firstLoadFetching]);

  // ---- Minimum visible loading on every navigation ----
  // Why pages used to pop in instantly: the data for most pages is
  // small and already in the React Query cache, so a navigation
  // resolved in a few milliseconds — the progress bar (only shown
  // after 120ms of real fetching) and the skeletons never got a
  // chance to appear. The owner wants the loading to be seen, like
  // on a big website, so every page change now holds the loading
  // state — top progress bar + skeleton — for at least 600ms, even
  // when the data is already cached. The data itself is still
  // fetched as fast as possible; nothing is slowed down, only the
  // reveal waits. If the real first load is still running after
  // 600ms, the skeleton stays until it arrives, so the page never
  // flashes half-loaded. This runs only on page changes (pageKey):
  // background polls and in-page actions (voting, buying, filters,
  // dashboard section switches) never trigger it. The first paint
  // of the site is not a navigation and is left alone.
  const MIN_PAGE_LOAD_MS = 600;
  const [pageLoading, setPageLoading] = useState(false);
  const pageLoadingSinceRef = useRef(0);
  const pageLoadingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isFirstPageRef = useRef(true);
  useEffect(() => {
    if (isFirstPageRef.current) {
      isFirstPageRef.current = false;
      return;
    }
    pageLoadingSinceRef.current = Date.now();
    setPageLoading(true);
    if (pageLoadingTimerRef.current !== null) {
      clearTimeout(pageLoadingTimerRef.current);
    }
    // Reveal once both the minimum time has passed AND the page's
    // first data has arrived; re-check every 100ms if data is late.
    const tick = () => {
      const waited = Date.now() - pageLoadingSinceRef.current;
      if (waited >= MIN_PAGE_LOAD_MS && firstLoadFetchingRef.current === 0) {
        setPageLoading(false);
        pageLoadingTimerRef.current = null;
        return;
      }
      pageLoadingTimerRef.current = setTimeout(tick, 100);
    };
    pageLoadingTimerRef.current = setTimeout(tick, MIN_PAGE_LOAD_MS);
    return () => {
      if (pageLoadingTimerRef.current !== null) {
        clearTimeout(pageLoadingTimerRef.current);
        pageLoadingTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageKey]);
  const showPageBar = pageLoading || showFetchBar;

  // Side panel: close on Escape and keep the page from scrolling behind it.
  useEffect(() => {
    if (!sectionsOpen) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setSectionsOpen(false);
    };
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [sectionsOpen]);

  // Help panel: close on Escape like the sections panel.
  useEffect(() => {
    if (!helpOpen) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setHelpOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [helpOpen]);

  const printReceipt = (node: ReactNode) => {
    setPrintNode(node);
    // Give React a tick to render the print root before opening print.
    setTimeout(() => window.print(), 60);
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      {/* Top progress bar while a new page's data is actually loading. */}
      {showPageBar && (
        <div className="page-progress" role="progressbar" aria-label="Loading page">
          <span className="page-progress-bar" />
        </div>
      )}
      <SafeAreaTopScrim backgroundColor="var(--bg)" />

      {/* Top bar: wordmark + the two ways to start collecting money */}
      <header className="glass-bar sticky top-0 z-30 border-b border-[var(--border)] pt-safe shadow-[0_1px_0_rgba(22,19,15,0.04)]">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3 px-4 pt-3.5">
          <button
            type="button"
            onClick={() => setSectionsOpen(true)}
            className="btn-ink flex shrink-0 items-center gap-2 rounded-full px-3.5 py-2 text-sm font-bold"
            aria-label="Open all sections"
            aria-expanded={sectionsOpen}
            aria-controls="sections-panel"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden><path d="M4 7h16M4 12h16M4 17h10" /></svg>
            <span className="hidden min-[420px]:inline">Sections</span>
          </button>
          <button
            type="button"
            onClick={() => goTab("home")}
            className="flex items-center gap-2.5 text-left"
            aria-label="Ticketzila home"
          >
            <img src={ticketzilaMarkImg} alt="" aria-hidden className="h-9 w-9 shrink-0 rounded-xl object-cover shadow-[var(--shadow-card)] ring-1 ring-black/10" />
            <span className="font-display text-[22px] font-extrabold leading-none tracking-tight">
              Ticket<span className="text-[var(--accent)]">zila</span>
            </span>
          </button>
          <nav aria-label="Main" className="ml-4 hidden items-center gap-5 text-sm font-bold lg:flex">
            {([["events", "Events"], ["fundraisers", "Fundraisers"], ["voting", "Voting"], ["leaderboards", "Leaderboards"]] as const).map(([t, label]) => (
              <button key={t} type="button" onClick={() => goTab(t)} className="tz-navlink py-1" aria-current={tab === t ? "page" : undefined}>{label}</button>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={() => goTab("account")}
              className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-sm font-bold shadow-[var(--shadow-card)]"
              aria-label={account ? `Account: ${account.displayName} (${roleLabel(account)})` : "Sign in or create an account"}
            >
              {account ? `${isAdmin(account) ? "🛡️" : "👤"} ${account.displayName.split(" ")[0]} · ${roleLabel(account)}` : "Sign in / Register"}
            </button>
            {/* One pulsating heart fans out the three listing actions
                (Sell tickets / Start a fundraiser / Start a vote) in a
                vertical column to the LEFT of the heart — each button
                slides in from the heart towards the left, staggered, and
                slides back into it when closed. Click the heart again,
                press Escape, or tap elsewhere to retract them. Sign in /
                Register stays as its own button. */}
            <div ref={createRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => (createOpen ? closeCreate() : openCreate())}
                className={`sf-heart ${createOpen ? "sf-heart-open" : ""} flex h-10 w-10 items-center justify-center rounded-full text-white shadow-[var(--shadow-card)]`}
                aria-label="Create — sell tickets, start a fundraiser, or start a vote"
                aria-expanded={createOpen}
                aria-controls="create-fanout"
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                  <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
                </svg>
              </button>
              {createRendered && (
                <div
                  id="create-fanout"
                  data-open={createOpen}
                  className="create-fanout absolute z-40 rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-2 shadow-[var(--shadow-lift)]"
                >
                  <button
                    type="button"
                    onClick={() => { closeCreate(); startSellTickets(); }}
                    className="fanout-btn btn-accent mb-1.5 block w-full rounded-full px-4 py-2.5 text-left text-sm font-bold"
                    style={{ transitionDelay: createOpen ? "0ms" : "140ms" }}
                    aria-label={canDo(account, "promoter") ? "Sell tickets — list a show from your account" : "Sell tickets — set up your account first"}
                  >
                    Sell tickets
                  </button>
                  <button
                    type="button"
                    onClick={() => { closeCreate(); startFundraiser(); }}
                    className="fanout-btn btn-gold mb-1.5 block w-full rounded-full px-4 py-2.5 text-left text-sm font-bold"
                    style={{ transitionDelay: createOpen ? "70ms" : "70ms" }}
                    aria-label={canDo(account, "organiser") ? "Start a fundraiser from your account" : "Start a fundraiser — set up your account first"}
                  >
                    Start a fundraiser
                  </button>
                  <button
                    type="button"
                    onClick={() => { closeCreate(); startVote(); }}
                    className="fanout-btn btn-ink block w-full rounded-full px-4 py-2.5 text-left text-sm font-bold"
                    style={{ transitionDelay: createOpen ? "140ms" : "0ms" }}
                    aria-label={canDo(account, "organiser") ? "Start a voting contest from your account" : "Start a voting contest — set up your account first"}
                  >
                    Start a vote
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
        <div className="mx-auto max-w-6xl px-4 pb-3.5 pt-3">
          <GlobalSearch
            onOpenEvent={(id) => setRoute({ name: "event", id })}
            onOpenCampaign={(id) => setRoute({ name: "campaign", id })}
            onOpenContest={(id) => setRoute({ name: "contest", id })}
            onGoTab={goTab}
            onCreateEvent={startSellTickets}
            onCreateCampaign={startFundraiser}
            onCreateContest={startVote}
          />
        </div>
      </header>

      {/* All sections live in this side panel, called out by the Sections
          button in the header — nothing is listed in the header itself. */}
      {sectionsOpen && (
        <div className="fixed inset-0 z-50" role="presentation">
          <button
            type="button"
            aria-label="Close sections"
            onClick={() => setSectionsOpen(false)}
            className="sections-backdrop absolute inset-0 h-full w-full cursor-default bg-black/55"
          />
          <aside
            id="sections-panel"
            role="dialog"
            aria-modal="true"
            aria-label="All sections"
            className="sections-panel absolute inset-y-0 left-0 flex w-[86vw] max-w-xs flex-col overflow-y-auto border-r border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-lift)]"
          >
            <div className="flex items-center gap-2.5 border-b border-[var(--border)] px-4 py-4 pt-safe">
              <img src={ticketzilaMarkImg} alt="" aria-hidden className="h-9 w-9 shrink-0 rounded-xl object-cover shadow-[var(--shadow-card)] ring-1 ring-black/10" />
              <div className="min-w-0">
                <p className="font-display text-lg font-extrabold leading-none tracking-tight">
                  Ticket<span className="text-[var(--accent)]">zila</span>
                </p>
                <p className="mt-1 text-xs font-semibold text-[var(--dim)]">All sections</p>
              </div>
              <button
                type="button"
                onClick={() => setSectionsOpen(false)}
                className="chip-btn ml-auto flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-lg font-bold"
                aria-label="Close sections panel"
              >
                ✕
              </button>
            </div>
            <nav aria-label="All sections" className="flex-1 px-3 py-3">
              <ul className="grid gap-1">
                {SECTIONS.map(({ tab: t, label, detail }) => {
                  const active = tab === t && route.name === "home";
                  return (
                    <li key={t}>
                      <button
                        type="button"
                        onClick={() => goTab(t)}
                        aria-current={active ? "page" : undefined}
                        className={`flex w-full items-center gap-3 rounded-2xl px-3.5 py-3 text-left ${
                          active
                            ? "bg-[var(--ink)] text-[var(--on-ink)] shadow-[var(--shadow-card)]"
                            : "text-[var(--text)] hover:bg-[var(--surface-alt)]"
                        }`}
                      >
                        <span className="min-w-0">
                          <span className="block text-[15px] font-bold leading-tight">{label}</span>
                          <span className={`mt-0.5 block text-xs leading-snug ${active ? "text-[var(--on-ink-dim)]" : "text-[var(--dim)]"}`}>{detail}</span>
                        </span>
                        <span className="ml-auto shrink-0 text-base" aria-hidden>{active ? "•" : "›"}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </nav>
            <div className="grid gap-2 border-t border-[var(--border)] px-4 py-4">
              <button
                type="button"
                onClick={() => { setSectionsOpen(false); startSellTickets(); }}
                className="btn-accent w-full rounded-full px-4 py-2.5 text-sm font-bold"
                aria-label={canDo(account, "promoter") ? "Sell tickets — list a show from your account" : "Sell tickets — set up your account first"}
              >
                Sell tickets
              </button>
              <button
                type="button"
                onClick={() => { setSectionsOpen(false); startFundraiser(); }}
                className="btn-gold w-full rounded-full px-4 py-2.5 text-sm font-bold"
                aria-label={canDo(account, "organiser") ? "Start a fundraiser from your account" : "Start a fundraiser — set up your account first"}
              >
                Start a fundraiser
              </button>
              <button
                type="button"
                onClick={() => { setSectionsOpen(false); startVote(); }}
                className="btn-ink w-full rounded-full px-4 py-2.5 text-sm font-bold"
                aria-label={canDo(account, "organiser") ? "Start a voting contest from your account" : "Start a voting contest — set up your account first"}
              >
                Start a vote
              </button>
              {!account && (
                <button
                  type="button"
                  onClick={() => goTab("account")}
                  className="w-full rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-sm font-bold shadow-[var(--shadow-card)]"
                  aria-label="Admin sign in — for testing, no registration needed"
                >
                  🛡️ Admin sign in (testing)
                </button>
              )}
              {account && (
                <p className="pt-1 text-center text-xs font-semibold text-[var(--dim)]">
                  Signed in as {account.displayName} · {roleLabel(account)}
                </p>
              )}
            </div>
          </aside>
        </div>
      )}

      <main className="mx-auto max-w-6xl px-4 pb-16">
        {/* Keyed by page so every navigation remounts the page content
            and replays the short page-enter transition (fade + slight
            rise, ~260ms) instead of the new page just popping in. */}
        <div key={pageKey} className="page-enter">
        {pageLoading ? (
          <PageLoadingSkeleton
            detail={route.name === "event" || route.name === "campaign" || route.name === "contest"}
            list={route.name === "home" && (tab === "home" || tab === "events" || tab === "fundraisers" || tab === "voting" || tab === "leaderboards")}
          />
        ) : (
          <>
        {route.name === "event" && (
          <EventDetail
            id={route.id}
            onBack={() => setRoute({ name: "home" })}
            onBought={(orderId, tickets) =>
              setRoute({ name: "bought", orderId, tickets })
            }
            onPrint={printReceipt}
          />
        )}
        {route.name === "campaign" && (
          <CampaignDetail
            id={route.id}
            onBack={() => setRoute({ name: "home" })}
            onDonated={(result) => setRoute({ name: "receipt", result })}
          />
        )}
        {route.name === "contest" && (
          <ContestDetail
            id={route.id}
            onBack={() => { setTab("voting"); setRoute({ name: "home" }); }}
          />
        )}
        {route.name === "createEvent" && (
          <CreateEventForm
            account={account}
            initialListingType={route.mode === "publicity" ? "publicity" : "ticketed"}
            onListingTypeChange={(t) => setRoute({ name: "createEvent", mode: t === "publicity" ? "publicity" : "ticketed" })}
            onNeedAccount={() => goTab("account")}
            onDone={(id) => setRoute({ name: "event", id })}
            onCancel={() => setRoute({ name: "home" })}
          />
        )}
        {route.name === "createCampaign" && (
          <CreateCampaignForm
            account={account}
            onNeedAccount={() => goTab("account")}
            onDone={(id) => setRoute({ name: "campaign", id })}
            onCancel={() => setRoute({ name: "home" })}
          />
        )}
        {route.name === "createContest" && (
          <CreateContestForm
            account={account}
            onNeedAccount={() => goTab("account")}
            onDone={(id) => setRoute({ name: "contest", id })}
            onCancel={() => setRoute({ name: "home" })}
          />
        )}
        {route.name === "bought" && (
          <BoughtScreen
            tickets={route.tickets}
            onPrint={printReceipt}
            onWallet={() => goTab("tickets")}
            onMore={() => goTab("events")}
          />
        )}
        {route.name === "receipt" && (
          <ReceiptScreen
            result={route.result}
            onPrint={printReceipt}
            onBack={() => setRoute({ name: "campaign", id: 0 })}
            onBrowse={() => goTab("fundraisers")}
          />
        )}
        {route.name === "home" && tab === "home" && (
          <HomePage onOpen={(id) => setRoute({ name: "event", id })} onOpenCampaign={(id) => setRoute({ name: "campaign", id })} onOpenContest={(id) => setRoute({ name: "contest", id })} onGoTab={goTab} onPickCategory={(c) => { setEventCategory(c); goTab("events"); }} />
        )}
        {route.name === "home" && tab === "events" && (
          <EventsHome onOpen={(id) => setRoute({ name: "event", id })} category={eventCategory} onPickCategory={setEventCategory} />
        )}
        {route.name === "home" && tab === "leaderboards" && (
          <Leaderboards onOpenEvent={(id) => setRoute({ name: "event", id })} onOpenCampaign={(id) => setRoute({ name: "campaign", id })} onOpenContest={(id) => setRoute({ name: "contest", id })} />
        )}
        {route.name === "home" && tab === "fundraisers" && (
          <CampaignsHome onOpen={(id) => setRoute({ name: "campaign", id })} />
        )}
        {route.name === "home" && tab === "voting" && (
          <VotingHome onOpen={(id) => setRoute({ name: "contest", id })} onStartVote={startVote} />
        )}
        {route.name === "home" && tab === "tickets" && <MyTickets />}
        {route.name === "home" && tab === "door" && <DoorCheckIn account={account} onNeedAccount={() => goTab("account")} />}
        {route.name === "home" && tab === "dashboard" && (
          <PromoterDashboard account={account} section={dashboardSection} onSectionChange={setDashboardSection} onAccountChange={updateAccount} onNeedAccount={() => goTab("account")} onOpen={(id) => setRoute({ name: "event", id })} onOpenContest={(id) => setRoute({ name: "contest", id })} onStartVote={startVote} />
        )}
        {route.name === "home" && tab === "faq" && (
          <FaqSection onGoTab={goTab} onSellTickets={startSellTickets} onStartFundraiser={startFundraiser} />
        )}
        {route.name === "home" && tab === "terms" && (
          <TermsSection onGoTab={goTab} />
        )}
        {route.name === "home" && tab === "tools" && <PlannerTools />}
        {route.name === "home" && tab === "account" && (
          <AccountHome account={account} pendingFlow={pendingFlow} onAccountChange={updateAccount} onGoDashboard={() => goTab("dashboard")} onGoTerms={() => goTab("terms")} onFlowReady={(flow) => { setPendingFlow(null); if (flow === "createEvent") setRoute({ name: "createEvent", mode: "ticketed" }); else if (flow === "createEventPublicity") setRoute({ name: "createEvent", mode: "publicity" }); else if (flow === "createContest") setRoute({ name: "createContest" }); else setRoute({ name: "createCampaign" }); }} onStartFlow={(flow) => { if (flow === "createEvent" || flow === "createEventPublicity") startSellTickets(flow === "createEventPublicity" ? "publicity" : "ticketed"); else if (flow === "createContest") startVote(); else startFundraiser(); }} />
        )}
          </>
        )}
        </div>
      </main>

      <footer className="mt-4 text-[var(--on-ink)]" style={{ background: "var(--grad-ink)" }}>
        <div className="mx-auto grid max-w-6xl gap-8 px-4 py-10 sm:grid-cols-[1.4fr_1fr_1fr]">
          <div>
            <p className="flex items-center gap-2.5 font-display text-2xl font-extrabold tracking-tight">
              <img src={ticketzilaMarkImg} alt="" aria-hidden className="h-8 w-8 rounded-lg object-cover ring-1 ring-white/20" />
              Ticket<span className="text-[var(--gold-bright)]">zila</span>
            </p>
            <p className="mt-2 max-w-sm text-sm leading-relaxed text-[var(--on-ink-dim)]">
              Tickets, fundraising and voting built for promoters and
              organisers of every size — from a first gig in a pub back room
              to a stadium tour, and for causes big and small. List an event
              in minutes, scan QR codes at the door, run a live vote with a
              closing time, and keep more of every sale.
            </p>
          </div>
          <nav aria-label="Explore">
            <p className="text-xs font-bold uppercase tracking-[0.14em] text-[var(--on-ink-dim)]">Explore</p>
            <ul className="mt-3 grid gap-2 text-sm font-medium">
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={() => goTab("home")}>Home</button></li>
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={() => goTab("events")}>Events near you</button></li>
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={() => goTab("leaderboards")}>Leaderboards</button></li>
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={() => goTab("fundraisers")}>Fundraisers</button></li>
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={() => goTab("voting")}>Voting contests</button></li>
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={() => goTab("tickets")}>My tickets</button></li>
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={() => goTab("door")}>Door check-in</button></li>
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={() => goTab("tools")}>Weather &amp; currency tools</button></li>
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={() => goTab("faq")}>Help &amp; FAQ</button></li>
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={() => goTab("terms")}>Terms &amp; Conditions</button></li>
            </ul>
          </nav>
          <nav aria-label="Start selling or raising">
            <p className="text-xs font-bold uppercase tracking-[0.14em] text-[var(--on-ink-dim)]">Get started</p>
            <ul className="mt-3 grid gap-2 text-sm font-medium">
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={() => startSellTickets()}>Sell tickets to a show</button></li>
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={() => startSellTickets("publicity")}>List a free-entry event</button></li>
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={startFundraiser}>Start a fundraiser</button></li>
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={startVote}>Start a voting contest</button></li>
              <li><button type="button" className="hover:text-[var(--gold-bright)]" onClick={() => goTab("dashboard")}>My dashboard</button></li>
            </ul>
          </nav>
        </div>
        <div className="overflow-hidden px-4" aria-hidden>
          <p className="font-display mx-auto max-w-6xl select-none whitespace-nowrap text-center text-[19vw] font-extrabold leading-[0.82] tracking-tight text-white/[0.07] lg:text-[220px]">TICKETZILA</p>
        </div>
        <div className="border-t border-white/10">
          <p className="mx-auto max-w-6xl px-4 py-4 text-xs text-[var(--on-ink-dim)]">
            Ticketzila is running as a test: card details are validated in your
            browser only and are never sent to or stored on Ticketzila's servers.
            Checkout is a demo and no real payment is taken or refunded — live
            payments will be handled by a PCI-DSS provider such as Stripe.
          </p>
        </div>
      </footer>

      {/* Floating help: an icon-only button fixed to the corner of every
          page — no visible text, just a chat-bubble medallion with a
          pulsing halo ring and a gold "?" badge so it still reads as help.
          Its accessible name keeps the "How can I help you?" wording for
          screen readers. It opens a customer-care / FAQ panel whose
          answers describe what Ticketzila actually does, with shortcuts
          into the section that solves each problem. There is no support
          inbox in this test version, so none is invented here. */}
      <button
        type="button"
        onClick={() => setHelpOpen((v) => !v)}
        aria-expanded={helpOpen}
        aria-controls="help-panel"
        aria-label={helpOpen ? "Close help — How can I help you?" : "Open help — How can I help you?"}
        title="How can I help you?"
        className="btn-accent help-fab fixed right-4 z-40 flex h-14 w-14 items-center justify-center rounded-full"
        style={{ bottom: "calc(1rem + env(safe-area-inset-bottom, 0px))" }}
      >
        {!helpOpen && <span className="help-fab-ring" aria-hidden />}
        <span className="relative flex items-center justify-center" aria-hidden>
          {helpOpen ? (
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"><path d="M5 5l14 14M19 5L5 19" /></svg>
          ) : (
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5c-1.3 0-2.6-.3-3.7-.8L3 21l1.8-5.8A8.5 8.5 0 1 1 21 11.5Z" /><path d="M8.2 10.2h.01M12 10.2h.01M15.8 10.2h.01" strokeWidth="3" /></svg>
          )}
        </span>
        {!helpOpen && (
          <span
            aria-hidden
            className="absolute -right-0.5 -top-0.5 flex h-5 w-5 items-center justify-center rounded-full border-2 border-[var(--bg)] bg-[var(--gold)] font-display text-[11px] font-extrabold leading-none text-[#1b140e] shadow-[var(--shadow-gold)]"
          >
            ?
          </span>
        )}
      </button>

      {helpOpen && (
        <section
          id="help-panel"
          role="dialog"
          aria-label="Help and frequently asked questions"
          className="help-panel fixed inset-x-4 z-50 flex max-h-[72vh] flex-col overflow-hidden rounded-[22px] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-lift)] sm:left-auto sm:w-[384px]"
          style={{ bottom: "calc(5rem + env(safe-area-inset-bottom, 0px))", right: "1rem" }}
        >
          <div className="flex items-start gap-3 border-b border-[var(--border)] px-5 py-4">
            <span className="btn-accent flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl" aria-hidden>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5c-1.3 0-2.6-.3-3.7-.8L3 21l1.8-5.8A8.5 8.5 0 1 1 21 11.5Z" /><path d="M8.2 10.2h.01M12 10.2h.01M15.8 10.2h.01" strokeWidth="3" /></svg>
            </span>
            <div className="min-w-0">
              <h2 className="font-display text-lg font-extrabold leading-tight tracking-tight">How can I help you?</h2>
              <p className="mt-0.5 text-[13px] leading-snug text-[var(--dim)]">Quick answers about tickets, fundraisers, voting and your account — and a shortcut to the right place for each one.</p>
            </div>
            <button
              type="button"
              onClick={() => setHelpOpen(false)}
              className="chip-btn ml-auto flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-base font-bold"
              aria-label="Close help panel"
              autoFocus
            >
              ✕
            </button>
          </div>

          <div className="overflow-y-auto px-5 py-4">
            <p className="text-xs font-bold uppercase tracking-[0.14em] text-[var(--dim)]">Take me to…</p>
            <ul className="mt-2.5 grid gap-1.5">
              {([
                { label: "My tickets & wallet passes", run: () => goTab("tickets") },
                { label: "Check a ticket — Locate event", run: () => goTab("events") },
                { label: "Door check-in & doorman codes", run: () => goTab("door") },
                { label: "My dashboard, fees & door staff", run: () => goTab("dashboard") },
                { label: "Sell tickets", run: startSellTickets },
                { label: "Start a fundraiser", run: startFundraiser },
                { label: "Voting contests — vote or start one", run: () => goTab("voting") },
                { label: "Weather & currency tools", run: () => goTab("tools") },
                { label: "Account — sign in or change what I can do", run: () => goTab("account") },
              ] as const).map((item) => (
                <li key={item.label}>
                  <button
                    type="button"
                    onClick={() => { setHelpOpen(false); item.run(); }}
                    className="chip-btn flex w-full items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-left text-sm font-bold shadow-[var(--shadow-card)]"
                  >
                    <span className="min-w-0 flex-1">{item.label}</span>
                    <span aria-hidden className="shrink-0 text-[var(--accent)]">›</span>
                  </button>
                </li>
              ))}
            </ul>

            <button
              type="button"
              onClick={() => { setHelpOpen(false); goTab("faq"); }}
              className="btn-ink mt-4 w-full rounded-full px-4 py-2.5 text-sm font-bold"
              aria-label="Open the full FAQ section"
            >
              See the full FAQ section
            </button>

            <p className="mt-5 text-xs font-bold uppercase tracking-[0.14em] text-[var(--dim)]">Frequently asked questions</p>
            <div className="mt-2.5 grid gap-1.5">
              {HELP_FAQS.map((faq) => (
                <details key={faq.q} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 shadow-[var(--shadow-card)]">
                  <summary className="cursor-pointer text-sm font-bold leading-snug">{faq.q}</summary>
                  <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">{faq.a}</p>
                </details>
              ))}
            </div>

            <div className="mt-5 rounded-2xl bg-[var(--accent-soft)] px-4 py-3.5">
              <p className="font-display text-sm font-extrabold">Still stuck?</p>
              <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                This test version of Ticketzila has no separate customer-care inbox, so the fastest help is in the section your question is about: tickets live in My tickets, sales, door staff and contest results in My dashboard, voting in the Voting section, and sign-in problems in Account. The answers above cover the questions people ask most.
              </p>
              <button
                type="button"
                onClick={() => { setHelpOpen(false); goTab("terms"); }}
                className="mt-2.5 text-sm font-bold underline underline-offset-2"
                aria-label="Read the Ticketzila Terms and Conditions"
              >
                Read the Terms &amp; Conditions
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Print-only root: receipts and tickets render here for paper. */}
      <div id="print-root" className="hidden">
        {printNode}
      </div>
    </div>
  );
}

// ---------- FAQ section (its own page, and the bottom of the home page) ----------
//
// Every question is written out with its answer on the page — grouped by
// topic so visitors can scan. The answers describe only what Ticketzila
// actually does today, including the honest limits of this test version.

const FAQ_GROUPS: { title: string; qas: { q: string; a: string }[] }[] = [
  {
    title: "Buying tickets",
    qas: [
      { q: "How do I buy a ticket?", a: "Open any event, choose a tier — Early Bird, General Admission and VIP are the usual options, each with its own price and number available — enter your name and card details, and check out. Your tickets appear straight away on the confirmation screen and in My tickets." },
      { q: "Can I buy tickets for someone else?", a: "Yes. Each ticket carries a holder name, and you can change it later with a transfer in My tickets, so buying for a friend is fine." },
      { q: "What if an event sells out or a tier runs out?", a: "Each tier has a fixed quantity set by the promoter. When a tier is gone it can't be bought — try another tier, or check whether the promoter adds more." },
    ],
  },
  {
    title: "QR codes & Apple Wallet",
    qas: [
      { q: "How does the QR code work?", a: "Every ticket has its own unique QR code and entry code. At the door, staff scan the QR (or type the code), the ticket is marked used, and it can never be scanned in again — so a screenshot shared with someone else won't get two people in." },
      { q: "How do I add my ticket to Apple Wallet?", a: "Tap Add to Apple Wallet on the ticket (on the confirmation screen or in My tickets). You will see a Wallet-style pass with the event, date, venue, your name, tier and QR code, and Save wallet pass downloads a high-resolution pass image to keep in Photos or Files — it scans at the door exactly like the in-app ticket. A true one-tap Apple Wallet .pkpass file has to be signed with an Apple Developer certificate, which is not connected to this test version yet, so no unsigned pass is faked." },
      { q: "Can I check a ticket is genuine before I travel?", a: "Yes — use Locate event on the home page. Scan the QR or type the entry code and Ticketzila confirms whether it issued the ticket, and shows the event, date, venue, tier, holder and whether it has already been used. A code Ticketzila never issued is clearly flagged as not a Ticketzila ticket." },
      { q: "Can I add the show to my calendar?", a: "Yes — tickets offer Add show to Calendar, which downloads a calendar file with the entry code in the notes and a reminder 2 hours before the show. You can also switch on Remind me before the show in My tickets." },
    ],
  },
  {
    title: "Refunds & transfers",
    qas: [
      { q: "How do I transfer a ticket to a friend?", a: "In My tickets, open the ticket, choose Transfer to a friend and enter their name. The ticket, its QR code and entry code stay the same — only the holder name changes." },
      { q: "How do refunds work?", a: "In My tickets you can refund the whole order. Every unused ticket on that order becomes void straight away, so those QR codes will no longer admit anyone. In this test version refunds are demo refunds — no real money moves." },
      { q: "Can I refund just one ticket from an order?", a: "Refunds apply to the whole order, not single tickets. If only one person can't come, transfer that ticket to a friend instead." },
    ],
  },
  {
    title: "Door check-in",
    qas: [
      { q: "How do door staff check people in?", a: "In Door check-in, staff scan the ticket's QR code with the camera scanner, or type the entry code if scanning isn't working. A valid ticket is checked in with one tap; an already-used, refunded or unknown code is refused with the reason shown." },
      { q: "I'm a doorman — do I use the promoter's account?", a: "No. The promoter invites you from their dashboard and you get your own DOOR code for that one event. Signing in with it lets you scan only that event's tickets — tickets for other events are refused — and you never see takings, payouts or the promoter's account." },
    ],
  },
  {
    title: "Listing an event",
    qas: [
      { q: "What do I need to list an event?", a: "A Ticketzila account with Sell tickets switched on. Listing takes a few minutes: title, category (Concerts, Comedy, Sports, Community, Theatre & Festivals), venue and city, date and time, a description, and — for a paid-tickets event — your ticket tiers with prices and quantities. You can also drop a pin on the exact location with Add location from map, which helps you sell and gives buyers directions." },
      { q: "What are the two ways to list an event?", a: "Paid tickets (Pay As You Earn): you sell tickets with QR codes for the door and pay nothing upfront — Ticketzila takes a cut of the ticket money instead, 2% of sales on a standard listing or 3% altogether on a promoted one. Free entry (Prepay & Keep It All): no tickets at all — for a wedding, party, service or open day, you prepay a one-off listing fee and guests just turn up. On the Events page you can filter between Paid tickets and Free entry." },
      { q: "What does it cost to sell tickets?", a: "Paid-tickets events are Pay As You Earn: Ticketzila takes 2% of ticket sales on a standard listing — no hidden service charges — or 3% altogether if the event is promoted. Your dashboard shows, per event, what was taken, the fee, and what you keep." },
      { q: "Can buyers find the venue easily?", a: "Yes. If you dropped a map pin, the event page and the checkout show a Venue & directions block with a mini map and a Get directions button (driving, walking or public transport) before the buyer pays, and the same directions are on their ticket." },
      { q: "Can I end ticket sales early?", a: "Yes — from My events in your dashboard, press “End sales now” and confirm. No new tickets can be bought after that, and the event page says sales have ended. Tickets already sold stay valid and still scan at the door, and the event stays visible with its sales history. Ending sales can't be undone." },
    ],
  },
  {
    title: "Free entry listings",
    qas: [
      { q: "What is a free-entry listing?", a: "An event listing with no tickets sold through Ticketzila — the way to list a wedding, a birthday party, a church service, a school fete, an open day, anything people simply turn up to. You are paying to be listed and found; guests just arrive on the day and any arrangements at the door are yours. Free-entry events appear in the Free entry section of the Events page, and in search, with a “Free entry” badge." },
      { q: "How much does a free-entry listing cost?", a: "One flat one-off fee, prepaid when you list — Prepay & Keep It All: £15 Listed, £35 Boosted or £75 Headline. There is no commission on top, because no tickets are sold and no money comes in through Ticketzila." },
      { q: "Can I switch a free-entry event to paid tickets later?", a: "Not in place — the two kinds are listed differently. List a new paid-tickets event for the ticketed version; your free-entry listing stays as it is." },
    ],
  },
  {
    title: "Promoting an event",
    qas: [
      { q: "What does Promote do?", a: "Promoted events get a labelled Promoted spotlight at the top of the Events page with bigger cards, sit at the top of the events list and higher in search, and carry a ★ Promoted badge so buyers can see they are promoted. You can switch promotion on when you list, or later from your dashboard, and stop it the same way." },
      { q: "How much does promotion cost?", a: "The fee on a promoted event is 3% of ticket sales altogether — not 2% + 3%. Standard listings pay 2%; promoted listings pay 3% total, and that is the whole fee." },
    ],
  },
  {
    title: "Fundraising & donations",
    qas: [
      { q: "How do I start a fundraiser?", a: "You need a Ticketzila account with Raise funds switched on. Create the fundraiser with its title, category (Medical & Health, Community, Education, Emergency Relief, Animals, Other Causes), who the money is for, a one-line cause summary, your story and a goal amount — and pick how it is paid for: Share the Raise or Prepaid in Full." },
      { q: "What does it cost to run a fundraiser?", a: "Fundraisers use the same two ways to list as everything on Ticketzila. Share the Raise (Pay As You Earn): nothing to pay upfront, and Ticketzila takes 5% of the donations as they come in — your dashboard shows the amount raised, the 5% fee and what you receive. Prepaid in Full (Prepay & Keep It All): you prepay a one-off listing fee when you start — £10 Starter, £25 Standard or £50 Premium — and keep 100% of every donation." },
      { q: "How do I donate?", a: "Open the fundraiser, enter an amount and your card details, and donate. Your donation adds to the total raised straight away. You can donate anonymously, and you can leave a message for the organiser." },
      { q: "How do I know a fundraiser is progressing?", a: "Every fundraiser shows a progress bar of raised versus goal, a top-donors list, and updates posted by the organiser. The Leaderboards page also runs a Highest fund raised this week leaderboard, updated live from real donations." },
      { q: "Can I end a fundraiser early?", a: "Yes — from My fundraisers in your dashboard, press “End fundraiser now” and confirm. Donations close straight away and the fundraiser finishes at the amount raised so far, which stays shown as its final total. Ending a fundraiser can't be undone." },
    ],
  },
  {
    title: "Voting contests",
    qas: [
      { q: "How do I vote?", a: "Open the Voting section, pick a contest that is open, choose your contestant, and enter your name and email. We then email you a 6-digit code — enter it on the contest page to prove the email is yours, and your vote is counted. Some contests also ask for a voting code from the organiser, and registered-voter contests only accept emails on the organiser's list. The counters and bars on the contest page and on the Leaderboards page move as votes come in." },
      { q: "Why do I have to give an email to vote?", a: "Your email is your voter ID on Ticketzila: it is how the one-vote-per-person rule is enforced, in every contest. The same email cannot vote twice in the same contest, whichever contestant it picks. We also email you a 6-digit code before your vote counts, to prove the email is really yours — a made-up address can't vote, and neither can a new made-up address each time." },
      { q: "Who is allowed to vote in a contest?", a: "The organiser chooses when they create the contest, and the contest page states it plainly: Open to everyone (one vote per email), One vote per email address, Voting code required (the organiser shares a code with their voters), or Registered voters only (the organiser uploads a list of voter emails — the closest equivalent of an electoral roll — and only those emails can vote, once each)." },
      { q: "Could Ticketzila run a real country election?", a: "Not as it stands — and it should not be used for a binding national or local government election. A real election needs checks Ticketzila does not do: verifying each voter against the official electoral register, checking government-issued photo ID and eligibility (citizenship, age, address) through a certified identity provider, issuing a unique voter credential tied to the person's official voter record, and independent auditing and certification of the result. Ticketzila's registered-voters list plus one-vote-per-email is designed for talent shows, awards, school and community votes — the organiser's own list is the register for those. For an official election you would need the electoral authority's register and ID verification connected and the process legally approved first." },
      { q: "When does voting close?", a: "The organiser sets an opening and a closing time when creating the contest. Voting opens and closes at those times automatically — after the closing time the vote form switches off, late votes are refused by the server as well, and the standings at that moment are final. The organiser can also close their contest early from their dashboard. Every open contest shows a live countdown." },
      { q: "What does it cost to run a contest?", a: "It depends on the vote type the organiser picks at listing — Ticketzila's two ways to list — and the contest page always shows which one applies. FREE vote (Prepay & Keep It All): the organiser prepays a one-off contest fee before the contest can open — £10 Starter, £25 Standard or £50 Premium — and voting costs voters nothing. PAID vote (Pay As You Earn): there is no upfront fee; voters pay the per-vote price set by the organiser (for example £1 per vote) before their votes count, and Ticketzila takes 10% of the vote payments while the organiser keeps 90%. Both are explained again at listing and in the organiser's dashboard." },
      { q: "Can I change my vote?", a: "No — one email, one vote, and it counts for the contestant you picked. Check the standings and the rules on the contest page before you confirm." },
    ],
  },
  {
    title: "Receipts",
    qas: [
      { q: "Do I get a receipt for a donation?", a: "Yes. After donating you get a receipt you can print or save, with your name, the amount, the fundraiser and its own receipt code, worded for the cause you supported — for example, “I have just been part of raising the funds to cure his cancer — happy to help.”" },
      { q: "Can I print my tickets?", a: "Yes — tickets can be printed from the confirmation screen, and the QR code on paper scans at the door just like the one on your phone." },
    ],
  },
  {
    title: "Accounts",
    qas: [
      { q: "Do I need an account to buy a ticket or donate?", a: "No — buying and donating don't need an account. You only need one to sell tickets or start a fundraiser, so your listings, takings and door staff are tied to you." },
      { q: "Can one account both sell tickets and raise funds?", a: "Yes. Ticketzila uses one unified account: at sign-up you choose Sell tickets, Raise funds, or both, and your dashboard is built from that choice — My events, My fundraisers and My voting contests in one place (voting contests sit on the organiser side, with fundraisers). It is never locked in: you can add or remove either in Account settings without registering again." },
      { q: "How do I sign in?", a: "With the email and PIN you registered with. Keep your PIN private — anyone with it can sign in as you. Your payout details can be added or updated from your dashboard." },
      { q: "Is there an admin sign-in for testing everything?", a: "Yes. The Account page has an Admin sign in card for the site owner: no registration is needed — the admin account is already made, and the owner signs straight in with the admin email and password given to them separately when this test version was set up. Those credentials are never displayed on the site. The admin account can sell tickets, raise funds and run voting contests, and its dashboard shows every event, fundraiser and voting contest on Ticketzila (not just its own), so the owner can test and check everything in one place." },
    ],
  },
  {
    title: "Payment methods",
    qas: [
      { q: "Which cards can I pay with?", a: "The card form accepts Visa, Mastercard, American Express, Diners Club, Discover and JCB, and checks the number, expiry and security code as you type, with a live preview of the card." },
      { q: "Can I pay with Apple Pay or Google Pay?", a: "Not in this test version — card is the payment method offered at checkout, for buying tickets, donating and prepaying a listing or contest fee." },
      { q: "Are my card details stored?", a: "No. Card details are validated in your browser only and are never sent to or stored on Ticketzila's servers. Checkout in this test version is a labelled demo and no real payment is taken or refunded; live payments will be handled by a PCI-DSS Level 1 provider such as Stripe." },
    ],
  },
];

function FaqSection({
  embedded = false,
  onGoTab,
  onSellTickets,
  onStartFundraiser,
}: {
  embedded?: boolean;
  onGoTab: (t: Tab) => void;
  onSellTickets: () => void;
  onStartFundraiser: () => void;
}) {
  // On the home page this section is embedded at the bottom and must stay
  // collapsed until the visitor clicks to open it — it should not load
  // fully on page load. The dedicated Help & FAQ page (embedded = false)
  // is already the result of a click, so it opens expanded.
  const [open, setOpen] = useState(!embedded);
  const contentId = useId();

  if (embedded && !open) {
    return (
      <section aria-label="Help and frequently asked questions" id={contentId}>
        <div className="card-elev flex flex-col gap-4 rounded-[var(--radius)] p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
          <div>
            <p className="text-xs font-bold uppercase tracking-[0.14em] text-[var(--accent)]">Customer care</p>
            <h2 className="font-display mt-1.5 text-2xl font-extrabold tracking-tight sm:text-3xl">Help &amp; FAQ</h2>
            <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
              Answers about tickets, refunds, fundraising, voting and payments — open customer care when you need it.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setOpen(true)}
            aria-expanded={false}
            aria-controls={contentId}
            aria-label="Open Help and FAQ — customer care"
            className="btn-accent shrink-0 rounded-full px-5 py-3 font-display text-sm font-bold"
          >
            Open Help &amp; FAQ
          </button>
        </div>
      </section>
    );
  }

  return (
    <section aria-label="Help and frequently asked questions" className={embedded ? "" : "pt-8"} id={embedded ? contentId : undefined}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.14em] text-[var(--accent)]">Customer care</p>
          <h2 className="font-display mt-1.5 text-3xl font-extrabold tracking-tight">Help &amp; FAQ</h2>
        </div>
        {embedded && (
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-expanded={true}
            aria-controls={contentId}
            aria-label="Hide Help and FAQ — customer care"
            className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-bold shadow-[var(--shadow-card)]"
          >
            Hide Help &amp; FAQ
          </button>
        )}
      </div>
      <p className="mt-2 max-w-2xl text-[15px] leading-relaxed text-[var(--dim)]">
        Every common question about Ticketzila, written out and answered — buying tickets, QR codes and
        Apple Wallet, refunds, listing and promoting events (paid tickets or prepaid free-entry listings),
        fundraising (Share the Raise or Prepaid in Full), voting contests (free and paid
        votes, who can vote, prepaid fees, the 10% paid-vote cut, opening and closing times), receipts,
        accounts and payments. Every section offers the same two ways to list: Pay As You Earn, where
        Ticketzila takes a cut of the money that comes in, or Prepay &amp; Keep It All, where you pay a
        one-off fee upfront and keep 100%.
        This test version has no separate customer-care inbox, so if your answer is not below, the section
        your question belongs to is the fastest place to sort it: My tickets for tickets, My dashboard for
        sales, door staff and contest results, Voting for contests, Account for sign-in.
      </p>
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" onClick={() => onGoTab("tickets")} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-bold shadow-[var(--shadow-card)]">My tickets</button>
        <button type="button" onClick={() => onGoTab("dashboard")} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-bold shadow-[var(--shadow-card)]">My dashboard</button>
        <button type="button" onClick={onSellTickets} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-bold shadow-[var(--shadow-card)]">Sell tickets</button>
        <button type="button" onClick={onStartFundraiser} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-bold shadow-[var(--shadow-card)]">Start a fundraiser</button>
        <button type="button" onClick={() => onGoTab("voting")} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-bold shadow-[var(--shadow-card)]">Voting contests</button>
        <button type="button" onClick={() => onGoTab("terms")} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-bold shadow-[var(--shadow-card)]">Terms &amp; Conditions</button>
      </div>

      <div className="mt-8 grid gap-8">
        {FAQ_GROUPS.map((group) => (
          <div key={group.title}>
            <h3 className="font-display text-xl font-extrabold tracking-tight">{group.title}</h3>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              {group.qas.map((qa) => (
                <article key={qa.q} className="card-elev rounded-[var(--radius)] p-4">
                  <h4 className="text-[15px] font-bold leading-snug">{qa.q}</h4>
                  <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">{qa.a}</p>
                </article>
              ))}
            </div>
          </div>
        ))}
      </div>

      <p className="mt-8 text-sm text-[var(--dim)]">
        Using Ticketzila means accepting the{" "}
        <button type="button" onClick={() => onGoTab("terms")} className="font-bold text-[var(--text)] underline underline-offset-2" aria-label="Read the Ticketzila Terms and Conditions">
          Terms &amp; Conditions
        </button>
        .
      </p>
    </section>
  );
}

// ---------- Terms & Conditions page ----------

const TERMS_SECTIONS: { title: string; body: string[] }[] = [
  {
    title: "1. About Ticketzila",
    body: [
      "Ticketzila is a platform with three sections: Tickets, where promoters sell tickets to events of every size — from a 50-cap room to a 50,000-seat stadium; Fundraising, where organisers raise money for causes; and Voting, where organisers run contests with contestants, published rules, eligibility controls and set opening and closing times. Every section offers the same two ways to list: Pay As You Earn, where nothing is paid upfront and Ticketzila takes a cut of the money that comes in (ticket sales, donations or vote payments), and Prepay & Keep It All, where the organiser prepays a one-off fee before the listing opens and keeps 100% of what comes in. Ticketzila is currently running as a test version: checkout is a demo, no real payment is taken or refunded, and features may change as testing continues. By using the site you accept these terms.",
    ],
  },
  {
    title: "2. Using the site",
    body: [
      "You may browse events, fundraisers and voting contests, buy tickets, donate and vote without an account. You must give accurate information when you buy, donate, vote, list or register, and you must not misuse the site — including attempting to enter an event with a ticket that is not yours or has been used, refunded or forged, interfering with check-in, voting more than a contest's rules allow or with an email that is not yours, or listing events, fundraisers or contests that are unlawful, misleading or not yours to run.",
      "Event dates and times are shown exactly as the promoter entered them, in the promoter's local time.",
    ],
  },
  {
    title: "3. Ticket purchases",
    body: [
      "When you buy, an order is created and each ticket is issued with its own unique QR code and entry code, in the holder name given. Ticket tiers (such as Early Bird, General Admission and VIP), prices and quantities are set by the promoter, and a tier cannot be sold beyond its quantity.",
      "A ticket admits one person, once, to the named event. Ticketzila records ticket sales for the promoter; the contract for the event itself — including whether it goes ahead — is between you and the promoter.",
    ],
  },
  {
    title: "4. QR code check-in",
    body: [
      "Entry is controlled by the ticket's QR code or entry code. Door staff scan or type the code; a valid ticket is marked used at check-in and cannot be used again. Tickets that have been refunded are void and will not admit anyone.",
      "The Locate event checker on the home page is read-only: it confirms whether Ticketzila issued a ticket and shows its event details and status, but it never checks a ticket in.",
      "Wallet-style pass images saved from a ticket carry the same QR code and are equivalent to the in-app ticket at the door. A signed Apple Wallet .pkpass is not yet offered, because it requires an Apple Developer certificate that is not connected to this test version.",
    ],
  },
  {
    title: "5. Refunds and transfers",
    body: [
      "A buyer may refund a whole order from My tickets; every unused ticket on the order then becomes void. Individual tickets are not refunded separately. A valid ticket may be transferred to another person by changing its holder name in My tickets; the QR code and entry code do not change, so a transferred ticket must not also be kept or used by the original holder.",
      "In this test version all refunds are demo refunds recorded in Ticketzila's ledger — no real money moves. When live payments are connected, refunds will be made to the original payment method through the payment provider.",
    ],
  },
  {
    title: "6. Promoter and organiser accounts",
    body: [
      "Listing an event requires an account with Sell tickets enabled; starting a fundraiser requires Raise funds. One account can hold both, chosen at sign-up and changeable in Account settings. You are responsible for activity under your account and for keeping your sign-in PIN private.",
      "Promoters and organisers are responsible for the accuracy of their listings — dates, venues, prices, goals and descriptions — and for running the events and causes they list. Payout details you save are used only to record where your takings should go; in this test version no payouts are made.",
      "This test version also provides a pre-made admin test account for the site owner, signed into from the Account page with no registration, using credentials held server-side and given to the owner separately — they are not published on the site. It can use every organiser feature and its dashboard shows all listings on the site, purely so the owner can test the service. Admin test activity carries no special rights over other users' listings outside this test version.",
    ],
  },
  {
    title: "7. Door staff",
    body: [
      "A promoter may invite door staff for a specific event. Each member of door staff receives their own access code, which works only for that event: they can verify and check in that event's tickets, and cannot see takings, edit listings or access the promoter's account. The promoter may remove a door staff member at any time, which immediately ends that code's access.",
    ],
  },
  {
    title: "8. Paid tickets, free entry listings and promotion fees",
    body: [
      "Events are listed one of two ways. Paid tickets (Pay As You Earn): the promoter sells tickets through Ticketzila and pays nothing upfront; Ticketzila's fee is 2% of ticket sales for a standard listing, taken from the takings. Free entry (Prepay & Keep It All): no tickets are sold — the listing is for an event guests simply turn up to, such as a wedding, party, service or open day. The promoter prepays one flat listing fee when listing — £15 (Listed), £35 (Boosted) or £75 (Headline) — keeps 100% of anything they take themselves, and entry on the day is the promoter's responsibility. Free-entry listings are labelled “Free entry” and appear on the Events page, where visitors can filter to them.",
      "A promoted listing pays 3% in total (not 2% + 3%). Promoted events are always labelled as promoted wherever they appear, including the home-page Promoted section and search. Fees are shown in the promoter's dashboard per event before and after promotion is switched on.",
      "A promoter may end ticket sales for a paid-tickets event early from their dashboard (End sales now). After that no new tickets can be bought, and the event page says sales have ended; tickets already sold stay valid and can still be checked in at the door, and the event stays visible with its sales history. Ending sales is irreversible. Free-entry listings have no tickets, so there are no ticket sales to end.",
    ],
  },
  {
    title: "9. Fundraising and donations",
    body: [
      "Organisers describe their cause, beneficiary and goal when creating a fundraiser, and are responsible for the truth of what they publish and for using donations for the stated cause. Donations add to the fundraiser's total immediately and are shown with the donor's name (or as Anonymous) unless the donor chooses otherwise.",
      "Fundraisers are listed one of two ways, chosen when the fundraiser is created; the organiser's dashboard shows the plan and the running fee totals. Share the Raise (Pay As You Earn): nothing is paid upfront and Ticketzila takes 5% of donations as they come in; the organiser's dashboard shows the amount raised, the fee and the amount the organiser receives. Prepaid in Full (Prepay & Keep It All): the organiser prepays a one-off listing fee — £10 (Starter), £25 (Standard) or £50 (Premium) in this test version, a demo payment — and keeps 100% of donations. The fee plan cannot be changed once donations have been received.",
      "Organisers may post updates to their fundraiser page; updates must relate to the cause. Leaderboards on the Leaderboards page, including Highest fund raised this week, are calculated from recorded donations and ticket sales and may change as new donations and sales arrive.",
      "An organiser may end a fundraiser early from their dashboard (End fundraiser now). After that no new donations can be made and the fundraiser closes at the amount raised so far, shown as its final total. Ending a fundraiser is irreversible.",
      "In this test version donations are demo donations — no real money is collected or paid out.",
    ],
  },
  {
    title: "10. Receipts",
    body: [
      "Every donation produces a receipt with its own receipt code, showing the donor, amount and fundraiser; it can be printed or saved from the confirmation screen. Ticket confirmations and tickets can likewise be printed. Keep your receipt code and ticket codes safe — they identify your donation or ticket.",
    ],
  },
  {
    title: "11. Payments",
    body: [
      "Checkout accepts card payment details (Visa, Mastercard, American Express, Diners Club, Discover and JCB). Card details are validated in your browser only and are never sent to or stored on Ticketzila's servers. Apple Pay and Google Pay are not offered in this test version.",
      "No real payment is taken, held or refunded by this test version. Live payments, when connected, will be processed by a PCI-DSS Level 1 provider such as Stripe, and card details will be handled by that provider, not by Ticketzila.",
    ],
  },
  {
    title: "12. Availability and changes",
    body: [
      "Ticketzila is provided as a test service and may change, pause or close without notice; listings, tickets and donations recorded during testing may not carry over to a live version. These terms may be updated, and the version on this page at the time you use the site is the one that applies.",
    ],
  },
  {
    title: "13. Voting contests",
    body: [
      "Voting contests are run by their organisers, who set the contestants, the rules, who is eligible to vote, and the opening and closing times. The fee model depends on the vote type chosen at listing — Ticketzila's two ways to list: for a FREE vote contest (Prepay & Keep It All) the organiser prepays a one-off contest fee (£10, £25 or £50 in this test version — a demo payment, no real money taken) before the contest can open, and voters pay nothing; for a PAID vote contest (Pay As You Earn) there is no upfront fee, voters pay the organiser's per-vote price before their votes count, and Ticketzila takes 10% of the vote payments with the organiser keeping 90%. Voting opens and closes at the set times automatically; votes attempted after closing are refused, and the organiser may close a contest early, after which the standings are final.",
      "In a free contest each person may vote once, enforced by email address: before a vote counts, a 6-digit code is emailed to the address given and must be entered on the contest page. The code is single-use, expires after 10 minutes, and only works for that contest and that email, so a made-up address cannot vote. In a paid contest a voter may buy several votes in one purchase and may buy again; each purchase is charged per vote. Depending on the contest's eligibility rule, voters may also need the organiser's voting code, or their email must appear on the organiser's registered voters list. Votes cannot be changed or withdrawn. Vote counts and standings shown on the site are calculated from recorded votes and update live.",
      "Ticketzila voting is for talent shows, awards, school, community and similar contests. It is not an official electoral system: it does not verify voters against a government electoral register or check government-issued ID, and results on Ticketzila must not be presented as the outcome of a binding public election.",
    ],
  },
];

function TermsSection({ onGoTab }: { onGoTab: (t: Tab) => void }) {
  return (
    <section aria-label="Terms and Conditions" className="pt-8">
      <p className="text-xs font-bold uppercase tracking-[0.14em] text-[var(--accent)]">The small print, in plain words</p>
      <h2 className="font-display mt-1.5 text-3xl font-extrabold tracking-tight">Terms &amp; Conditions</h2>
      <p className="mt-2 max-w-2xl text-[15px] leading-relaxed text-[var(--dim)]">
        Last updated 1 December 2026. These terms cover buying tickets, refunds and transfers, QR code
        check-in, promoter and organiser accounts, door staff, paid tickets, free entry listings and promotion fees,
        fundraising and donations, voting contests, receipts, payments, and use of the site.
      </p>
      <div className="mt-8 grid max-w-3xl gap-7">
        {TERMS_SECTIONS.map((s) => (
          <div key={s.title}>
            <h3 className="font-display text-lg font-extrabold tracking-tight">{s.title}</h3>
            {s.body.map((p) => (
              <p key={p.slice(0, 32)} className="mt-2 text-sm leading-relaxed text-[var(--dim)]">{p}</p>
            ))}
          </div>
        ))}
      </div>
      <p className="mt-10 text-sm text-[var(--dim)]">
        Questions about these terms? Start with the{" "}
        <button type="button" onClick={() => onGoTab("faq")} className="font-bold text-[var(--text)] underline underline-offset-2" aria-label="Open the Help and FAQ section">
          Help &amp; FAQ
        </button>{" "}
        section.
      </p>
    </section>
  );
}

// ---------- global search: "What are you looking for?" ----------
//
// One search box for the whole site, in the header on every page. As the
// visitor types it suggests matching events and fundraisers (tapping one
// opens it), plus links to the site's sections and the two "start" flows.
// When nothing on the site matches, it says so and offers category
// suggestions and the option to list the thing themselves.

type SearchTarget =
  | { kind: "event"; id: number }
  | { kind: "campaign"; id: number }
  | { kind: "contest"; id: number }
  | { kind: "tab"; tab: Tab }
  | { kind: "createEvent" }
  | { kind: "createCampaign" }
  | { kind: "createContest" };

type SearchSuggestion = {
  key: string;
  label: string;
  detail: string;
  badge: string;
  target: SearchTarget;
};

const SECTION_SUGGESTIONS: {
  label: string;
  detail: string;
  badge: string;
  keywords: string;
  target: SearchTarget;
}[] = [
  {
    label: "Home",
    detail: "Featured shows, fundraisers and live voting",
    badge: "Section",
    keywords: "home start front page featured",
    target: { kind: "tab", tab: "home" },
  },
  {
    label: "Leaderboards",
    detail: "Top fundraisers, trending events and live voting",
    badge: "Section",
    keywords: "leaderboards trending top live rankings charts",
    target: { kind: "tab", tab: "leaderboards" },
  },
  {
    label: "Events",
    detail: "Browse every show, gig and game on sale",
    badge: "Section",
    keywords: "events shows gigs concerts tickets browse all upcoming live",
    target: { kind: "tab", tab: "events" },
  },
  {
    label: "Fundraisers",
    detail: "Browse every cause raising money now",
    badge: "Section",
    keywords: "fundraisers causes charity donate donations raising appeal",
    target: { kind: "tab", tab: "fundraisers" },
  },
  {
    label: "My tickets",
    detail: "Your QR tickets, wallet passes and reminders",
    badge: "Section",
    keywords: "my tickets wallet pass qr bought orders apple wallet reminder",
    target: { kind: "tab", tab: "tickets" },
  },
  {
    label: "Door check-in",
    detail: "Scan or type a ticket code at the door",
    badge: "Section",
    keywords: "door check-in check in scan scanner qr code entry staff verify",
    target: { kind: "tab", tab: "door" },
  },
  {
    label: "My dashboard",
    detail: "Your events, fundraisers and voting contests, sales, donations and door staff",
    badge: "Section",
    keywords: "promoter dashboard my listings sales refunds manage earnings voting contests results",
    target: { kind: "tab", tab: "dashboard" },
  },
  {
    label: "Planner tools",
    detail: "Event weather forecast and live currency converter",
    badge: "Section",
    keywords: "planner tools weather forecast currency converter exchange rates naira pounds euros dollars convert",
    target: { kind: "tab", tab: "tools" },
  },
  {
    label: "Help & FAQ",
    detail: "Answers about tickets, refunds, fees, payments and customer care",
    badge: "Section",
    keywords: "faq help questions customer care support answers how do i refund wallet payment",
    target: { kind: "tab", tab: "faq" },
  },
  {
    label: "Terms & Conditions",
    detail: "The rules for tickets, refunds, fees, donations and payments",
    badge: "Section",
    keywords: "terms conditions rules legal refund policy fees small print",
    target: { kind: "tab", tab: "terms" },
  },
  {
    label: "Sell tickets",
    detail: "List an event — paid tickets, or a free-entry listing",
    badge: "Start",
    keywords: "sell tickets list a show create event promoter publicity free entry wedding party add",
    target: { kind: "createEvent" },
  },
  {
    label: "Start a fundraiser",
    detail: "Raise money for a cause",
    badge: "Start",
    keywords: "start fundraiser create campaign raise money charity cause add",
    target: { kind: "createCampaign" },
  },
  {
    label: "Voting",
    detail: "Live voting contests — vote before the closing time",
    badge: "Section",
    keywords: "voting vote contest contestants election poll talent show award registered voters",
    target: { kind: "tab", tab: "voting" },
  },
  {
    label: "Start a voting contest",
    detail: "Free or paid votes — contestants, rules and voting times",
    badge: "Start",
    keywords: "start voting contest create vote election poll contestants add organise",
    target: { kind: "createContest" },
  },
];

function GlobalSearch({
  onOpenEvent,
  onOpenCampaign,
  onOpenContest,
  onGoTab,
  onCreateEvent,
  onCreateCampaign,
  onCreateContest,
}: {
  onOpenEvent: (id: number) => void;
  onOpenCampaign: (id: number) => void;
  onOpenContest: (id: number) => void;
  onGoTab: (t: Tab) => void;
  onCreateEvent: () => void;
  onCreateCampaign: () => void;
  onCreateContest: () => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Same query keys the Events / Fundraisers tabs use, so the lists are
  // shared from the cache and filtering below is instant as you type.
  const events = useQuery({
    queryKey: ["events", { query: "", category: "" }],
    queryFn: () => api.listEvents({ query: "", category: "" }),
    enabled: open,
  });
  const campaigns = useQuery({
    queryKey: ["campaigns", { query: "", category: "" }],
    queryFn: () => api.listCampaigns({ query: "", category: "" }),
    enabled: open,
  });
  const contests = useQuery({
    queryKey: ["contests", { query: "", category: "" }],
    queryFn: () => api.listContests({ query: "", category: "" }),
    enabled: open,
  });

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open ]);

  const q = query.trim().toLowerCase();

  const groups = useMemo<{ heading: string; items: SearchSuggestion[] }[]>(() => {
    const sectionItems = SECTION_SUGGESTIONS.filter(
      (s) => !q || s.label.toLowerCase().includes(q) || s.keywords.includes(q),
    ).map<SearchSuggestion>((s) => ({
      key: `section-${s.label}`,
      label: s.label,
      detail: s.detail,
      badge: s.badge,
      target: s.target,
    }));
    const eventItems = (events.data?.events ?? [])
      .filter(
        (e) =>
          !q ||
          `${e.title} ${e.venue} ${e.city} ${e.promoterName} ${e.category}`
            .toLowerCase()
            .includes(q),
      )
      .slice(0, 5)
      .map<SearchSuggestion>((e) => ({
        key: `event-${e.id}`,
        label: e.title,
        detail: `${formatEventDate(e.eventDate, e.eventTime)} · ${e.venue}, ${e.city}`,
        badge: e.listingType === "publicity" ? "Free entry" : "Paid tickets",
        target: { kind: "event", id: e.id },
      }));
    const campaignItems = (campaigns.data?.campaigns ?? [])
      .filter(
        (c) =>
          !q ||
          `${c.title} ${c.causeLine} ${c.organiserName} ${c.category}`
            .toLowerCase()
            .includes(q),
      )
      .slice(0, 5)
      .map<SearchSuggestion>((c) => ({
        key: `campaign-${c.id}`,
        label: c.title,
        detail: `${c.category} · ${money(c.raisedPence)} raised of ${money(c.goalPence)} goal`,
        badge: "Fundraiser",
        target: { kind: "campaign", id: c.id },
      }));
    const contestItems = (contests.data?.contests ?? [])
      .filter(
        (c) =>
          !q ||
          `${c.title} ${c.organiserName} ${c.category} ${c.description} ${c.contestants.map((x) => x.name).join(" ")}`
            .toLowerCase()
            .includes(q),
      )
      .slice(0, 5)
      .map<SearchSuggestion>((c) => ({
        key: `contest-${c.id}`,
        label: c.title,
        detail: `${c.category} · ${c.totalVotes} votes · ${c.status === "open" ? "Voting open now" : c.status === "scheduled" ? "Opens soon" : "Voting closed"}`,
        badge: "Voting",
        target: { kind: "contest", id: c.id },
      }));
    const out: { heading: string; items: SearchSuggestion[] }[] = [];
    if (sectionItems.length > 0) {
      out.push({
        heading: q ? "Sections & actions" : "Jump to a section",
        items: sectionItems,
      });
    }
    if (eventItems.length > 0) out.push({ heading: "Events", items: eventItems });
    if (campaignItems.length > 0) {
      out.push({ heading: "Fundraisers", items: campaignItems });
    }
    if (contestItems.length > 0) {
      out.push({ heading: "Voting contests", items: contestItems });
    }
    return out;
  }, [q, events.data, campaigns.data, contests.data]);

  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const loaded = events.isSuccess && campaigns.isSuccess && contests.isSuccess;
  const searching = open && q.length > 0 && !loaded;
  const noMatches = q.length > 0 && loaded && flat.length === 0;
  const showPanel = open && (flat.length > 0 || noMatches || searching);

  useEffect(() => {
    setActive(0);
  }, [query]);

  const choose = (item: SearchSuggestion | undefined) => {
    if (!item) return;
    const t = item.target;
    if (t.kind === "event") onOpenEvent(t.id);
    else if (t.kind === "campaign") onOpenCampaign(t.id);
    else if (t.kind === "contest") onOpenContest(t.id);
    else if (t.kind === "tab") onGoTab(t.tab);
    else if (t.kind === "createEvent") onCreateEvent();
    else if (t.kind === "createContest") onCreateContest();
    else onCreateCampaign();
    setQuery("");
    setOpen(false);
    inputRef.current?.blur();
  };

  const goBrowse = (t: Tab) => {
    onGoTab(t);
    setQuery("");
    setOpen(false);
    inputRef.current?.blur();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setActive((a) => (flat.length > 0 ? (a + 1) % flat.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) =>
        flat.length > 0 ? (a - 1 + flat.length) % flat.length : 0,
      );
    } else if (e.key === "Enter") {
      if (open && flat.length > 0) {
        e.preventDefault();
        choose(flat[active]);
      }
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  };

  const badgeCls = (badge: string) =>
    badge === "Event"
      ? "bg-[var(--accent-soft)] text-[var(--accent-deep)]"
      : badge === "Fundraiser"
        ? "bg-[var(--gold-soft)] text-[var(--gold)]"
        : badge === "Voting"
          ? "bg-[var(--green-soft)] text-[var(--green)]"
          : "bg-[var(--surface-alt)] text-[var(--dim)]";

  let optionIndex = -1;

  return (
    <div ref={rootRef} className="relative">
      <label className="relative block">
        <span className="sr-only">What are you looking for?</span>
        <svg
          className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-[var(--dim)]"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          aria-hidden
        >
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-expanded={showPanel}
          aria-controls="site-search-listbox"
          aria-activedescendant={
            showPanel && flat.length > 0
              ? `site-search-option-${active}`
              : undefined
          }
          aria-label="Search Ticketzila — what are you looking for?"
          className="field w-full rounded-full border border-[var(--border)] bg-[var(--surface)] py-3 pl-11 pr-11 text-base shadow-[var(--shadow-card)]"
          placeholder="What are you looking for?"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
        />
        {query && (
          <button
            type="button"
            aria-label="Clear search"
            className="absolute right-2.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--surface-alt)] hover:text-[var(--text)]"
            onMouseDown={(e) => {
              e.preventDefault();
              setQuery("");
              inputRef.current?.focus();
            }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden>
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        )}
      </label>

      {showPanel && (
        <div
          id="site-search-listbox"
          role="listbox"
          aria-label="Search suggestions"
          className="absolute inset-x-0 top-full z-40 mt-2 max-h-[70vh] overflow-y-auto rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-2 shadow-[var(--shadow-lift)]"
        >
          {searching && (
            <p className="px-3 py-3 text-sm text-[var(--dim)]">
              Searching Ticketzila…
            </p>
          )}

          {!searching &&
            groups.map((group) => (
              <div key={group.heading} className="mt-1 first:mt-0">
                <p className="px-3 pb-1 pt-2 text-[11px] font-extrabold uppercase tracking-[0.12em] text-[var(--dim)]">
                  {group.heading}
                </p>
                <ul>
                  {group.items.map((item) => {
                    optionIndex += 1;
                    const idx = optionIndex;
                    const isActive = idx === active;
                    return (
                      <li
                        key={item.key}
                        role="option"
                        id={`site-search-option-${idx}`}
                        aria-selected={isActive}
                      >
                        <button
                          type="button"
                          className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left ${
                            isActive ? "bg-[var(--surface-alt)]" : ""
                          }`}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            choose(item);
                          }}
                          onMouseEnter={() => setActive(idx)}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-display text-[15px] font-bold leading-snug">
                              {item.label}
                            </span>
                            <span className="block truncate text-[13px] text-[var(--dim)]">
                              {item.detail}
                            </span>
                          </span>
                          <span
                            className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-extrabold uppercase tracking-[0.08em] ${badgeCls(item.badge)}`}
                          >
                            {item.badge}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}

          {noMatches && (
            <div className="px-3 py-3">
              <p className="font-display text-base font-extrabold">
                Nothing on Ticketzila matches “{query.trim()}” yet
              </p>
              <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                It may not have been listed. Try one of these instead — or be
                the first to add it yourself.
              </p>
              <p className="mt-4 text-[11px] font-extrabold uppercase tracking-[0.12em] text-[var(--dim)]">
                Browse event categories
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {EVENT_CATEGORIES.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-sm font-semibold shadow-[var(--shadow-card)]"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      goBrowse("events");
                    }}
                  >
                    {c}
                  </button>
                ))}
              </div>
              <p className="mt-4 text-[11px] font-extrabold uppercase tracking-[0.12em] text-[var(--dim)]">
                Browse fundraiser categories
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {CAMPAIGN_CATEGORIES.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-sm font-semibold shadow-[var(--shadow-card)]"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      goBrowse("fundraisers");
                    }}
                  >
                    {c}
                  </button>
                ))}
              </div>
              <div className="mt-5 flex flex-wrap gap-2.5">
                <button
                  type="button"
                  className="btn-accent rounded-full px-5 py-2.5 text-sm font-bold"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    choose({
                      key: "create-event",
                      label: "Sell tickets",
                      detail: "",
                      badge: "Start",
                      target: { kind: "createEvent" },
                    });
                  }}
                >
                  Sell tickets to it
                </button>
                <button
                  type="button"
                  className="btn-gold rounded-full px-5 py-2.5 text-sm font-bold"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    choose({
                      key: "create-campaign",
                      label: "Start a fundraiser",
                      detail: "",
                      badge: "Start",
                      target: { kind: "createCampaign" },
                    });
                  }}
                >
                  Start a fundraiser for it
                </button>
                <button
                  type="button"
                  className="btn-ink rounded-full px-5 py-2.5 text-sm font-bold"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    choose({
                      key: "create-contest",
                      label: "Start a voting contest",
                      detail: "",
                      badge: "Start",
                      target: { kind: "createContest" },
                    });
                  }}
                >
                  Run a vote on it
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------- shared bits ----------

function ListingImage({
  imageKey,
  title,
  className,
}: {
  imageKey: string;
  title: string;
  className: string;
}) {
  const src = imageFor(imageKey);
  if (src) {
    return <img src={src} alt={title} className={className} loading="lazy" />;
  }
  return (
    <div
      aria-hidden
      className={`${className} flex items-center justify-center font-display text-5xl font-extrabold text-[var(--on-ink)]`}
      style={{ background: "var(--grad-ink)" }}
    >
      {title.slice(0, 1)}
    </div>
  );
}

function TicketStatusChip({ status }: { status: string }) {
  if (status === "valid") {
    return (
      <span className="rounded-full bg-[var(--green-soft)] px-2.5 py-1 text-xs font-bold text-[var(--green)]">
        Valid — show at the door
      </span>
    );
  }
  if (status === "used") {
    return (
      <span className="rounded-full bg-[var(--surface-alt)] px-2.5 py-1 text-xs font-bold text-[var(--dim)]">
        Used at the door
      </span>
    );
  }
  return (
    <span className="rounded-full bg-[var(--red-soft)] px-2.5 py-1 text-xs font-bold text-[var(--accent)]">
      Void — refunded
    </span>
  );
}

function AppleLogo({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M17.05 12.54c-.03-2.89 2.36-4.27 2.47-4.34-1.35-1.97-3.44-2.24-4.18-2.27-1.78-.18-3.47 1.05-4.37 1.05-.9 0-2.29-1.02-3.77-1-1.94.03-3.72 1.13-4.72 2.86-2.01 3.49-.51 8.66 1.45 11.5.96 1.39 2.1 2.95 3.6 2.89 1.45-.06 2-.93 3.74-.93s2.24.93 3.77.9c1.56-.02 2.55-1.41 3.5-2.8 1.1-1.61 1.56-3.17 1.58-3.25-.03-.01-3.04-1.17-3.07-4.61ZM14.16 4.06c.8-.97 1.34-2.31 1.19-3.65-1.15.05-2.55.77-3.38 1.73-.74.86-1.39 2.23-1.22 3.55 1.29.1 2.6-.65 3.41-1.63Z" />
    </svg>
  );
}

// ---------- venue maps & directions ----------
// Maps render with Meta's map control (HatchMaps). Google Maps is used
// only for the outbound "Get directions" handoff, so buyers land in the
// Google Maps app/website for turn-by-turn directions to the exact pin.

function PinIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  );
}

function InteractiveMap({
  places,
  selectedIndex,
  onSelect,
  height = 260,
  label,
}: {
  places: PlaceRef[];
  selectedIndex?: number | null;
  onSelect?: (index: number | null) => void;
  height?: number;
  label: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<MapHandle | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const [unavailable, setUnavailable] = useState(false);
  const placesKey = places
    .map((p) => `${p.lat ?? ""},${p.lng ?? ""}:${p.label}`)
    .join("|");

  useEffect(() => {
    const el = containerRef.current;
    if (!el || places.length === 0) return;
    let live = true;
    setUnavailable(false);
    const handle = mountVenueMap(
      el,
      places,
      () => {
        if (live) setUnavailable(true);
      },
      (index) => onSelectRef.current?.(index),
    );
    handleRef.current = handle;
    if (!handle) setUnavailable(true);
    return () => {
      live = false;
      handle?.destroy();
      handleRef.current = null;
    };
    // placesKey captures the place identities; `places` identity changes
    // every render, so the key is the dependency on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placesKey]);

  useEffect(() => {
    if (selectedIndex !== undefined) {
      handleRef.current?.selectPlace(selectedIndex);
    }
  }, [selectedIndex, placesKey]);

  if (places.length === 0) return null;
  if (unavailable) {
    return (
      <div
        className="rounded-[18px] border border-[var(--border)] bg-[var(--surface-alt)]/60 px-4 py-3 text-sm text-[var(--dim)]"
        role="note"
      >
        Map preview isn't available on this device — the address and the
        directions buttons are exact, and the pin is saved with the listing.
      </div>
    );
  }
  return (
    <div className="map-wrap shadow-[var(--shadow-card)]" style={{ height }} role="img" aria-label={label}>
      <div ref={containerRef} style={{ height }} />
    </div>
  );
}

function DirectionsBlock({
  place,
  hasPin,
  addressLine,
  compact,
}: {
  place: PlaceRef;
  hasPin: boolean;
  addressLine: string;
  compact?: boolean;
}) {
  const dir = directionsUrl(place);
  const search = placeSearchUrl(place);
  if (!dir) return null;
  return (
    <div>
      <p className="flex items-start gap-1.5 text-sm leading-relaxed">
        <span className="mt-0.5 shrink-0 text-[var(--accent)]"><PinIcon size={15} /></span>
        <span>
          <strong>{place.label}</strong>
          {addressLine && <span className="block text-[var(--dim)]">{addressLine}</span>}
        </span>
      </p>
      <p className="mt-1.5 text-xs leading-relaxed text-[var(--dim)]">
        {hasPin
          ? "Exact location — the promoter dropped a pin on this spot. Check it before you pay."
          : "The promoter hasn't dropped a map pin for this one yet — directions open from the venue name and address."}
      </p>
      <a
        href={dir}
        target="_blank"
        rel="noopener"
        className="btn-ink mt-3 flex w-full items-center justify-center gap-2 rounded-full px-5 py-3 font-display text-[15px] font-bold"
        aria-label={`Get directions to ${place.label} in Google Maps`}
      >
        <PinIcon size={17} />
        Get directions
      </a>
      {!compact && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs font-semibold">
          <span className="text-[var(--dim)]">Travel:</span>
          {(
            [
              ["driving", "Driving"],
              ["walking", "Walking"],
              ["transit", "Public transport"],
            ] as const
          ).map(([mode, labelText]) => {
            const href = directionsUrl(place, mode);
            return href ? (
              <a
                key={mode}
                href={href}
                target="_blank"
                rel="noopener"
                className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 shadow-[var(--shadow-card)]"
              >
                {labelText}
              </a>
            ) : null;
          })}
          {search && (
            <a
              href={search}
              target="_blank"
              rel="noopener"
              className="ml-auto underline decoration-dotted underline-offset-2"
            >
              Open in Google Maps
            </a>
          )}
        </div>
      )}
      {compact && search && (
        <p className="mt-2 text-center text-xs font-semibold">
          <a href={search} target="_blank" rel="noopener" className="underline decoration-dotted underline-offset-2">
            Open in Google Maps
          </a>
        </p>
      )}
    </div>
  );
}

// ---------- direct card payment ----------
// Card details are validated in the browser only. The full card number and
// CVC are NEVER sent to or stored on Ticketzila's servers — when live payments
// are switched on, a PCI-DSS Level 1 provider (e.g. Stripe) will collect and
// tokenise them instead. This test build checks format/Luhn/expiry locally
// and then completes the existing demo checkout (no real charge).

export type CardPaymentState = {
  cardNumber: string;
  cardExpiry: string;
  cardCvc: string;
  cardholderName: string;
};

export const emptyCardPayment = (): CardPaymentState => ({
  cardNumber: "",
  cardExpiry: "",
  cardCvc: "",
  cardholderName: "",
});

export function cardDigits(value: string): string {
  return value.replace(/\D/g, "");
}

export type CardBrand = {
  name: string;
  lengths: number[];
  cvcLength: number;
};

export function detectCardBrand(digits: string): CardBrand {
  if (/^4/.test(digits)) return { name: "Visa", lengths: [13, 16, 19], cvcLength: 3 };
  if (/^(5[1-5]|2[2-7])/.test(digits)) return { name: "Mastercard", lengths: [16], cvcLength: 3 };
  if (/^3[47]/.test(digits)) return { name: "American Express", lengths: [15], cvcLength: 4 };
  if (/^3(0[0-5]|[68])/.test(digits)) return { name: "Diners Club", lengths: [14], cvcLength: 3 };
  if (/^6(011|5|4[4-9])/.test(digits)) return { name: "Discover", lengths: [16, 19], cvcLength: 3 };
  if (/^35/.test(digits)) return { name: "JCB", lengths: [16, 17, 18, 19], cvcLength: 3 };
  return { name: "Card", lengths: [15, 16, 19], cvcLength: 3 };
}

export function luhnValid(digits: string): boolean {
  if (digits.length < 12) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i] ?? 0);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

export function formatCardNumberInput(raw: string): string {
  const digits = cardDigits(raw).slice(0, 19);
  const brand = detectCardBrand(digits);
  if (brand.name === "American Express") {
    // 4-6-5 grouping
    const parts: string[] = [];
    if (digits.length > 0) parts.push(digits.slice(0, 4));
    if (digits.length > 4) parts.push(digits.slice(4, 10));
    if (digits.length > 10) parts.push(digits.slice(10, 15));
    return parts.join(" ");
  }
  return digits.replace(/(\d{4})(?=\d)/g, "$1 ");
}

export function formatExpiryInput(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 4);
  if (digits.length === 0) return "";
  if (digits.length <= 2) return digits;
  return `${digits.slice(0, 2)}/${digits.slice(2)}`;
}

export type CardErrors = {
  cardNumber?: string;
  cardExpiry?: string;
  cardCvc?: string;
  cardholderName?: string;
};

export function validateCardPayment(state: CardPaymentState): CardErrors {
  const errors: CardErrors = {};
  const digits = cardDigits(state.cardNumber);
  const brand = detectCardBrand(digits);
  if (!digits) {
    errors.cardNumber = "Enter your card number.";
  } else if (digits.length < 12) {
    errors.cardNumber = "Card number is too short — check the digits and try again.";
  } else if (!brand.lengths.includes(digits.length) && digits.length !== 16 && digits.length !== 15 && digits.length !== 19) {
    errors.cardNumber = `This ${brand.name} number should be ${brand.lengths.join(" or ")} digits.`;
  } else if (!luhnValid(digits)) {
    errors.cardNumber = "This card number doesn't look right — check it and try again.";
  }

  const exp = state.cardExpiry.trim();
  if (!exp) {
    errors.cardExpiry = "Enter the expiry date.";
  } else {
    const m = exp.match(/^(\d{2})\/(\d{2})$/);
    if (!m) {
      errors.cardExpiry = "Use MM/YY, e.g. 12/28.";
    } else {
      const month = Number(m[1]);
      const year = 2000 + Number(m[2]);
      if (month < 1 || month > 12) {
        errors.cardExpiry = "Expiry month must be 01–12.";
      } else {
        const now = new Date();
        const expEnd = new Date(year, month, 0, 23, 59, 59);
        if (expEnd < now) errors.cardExpiry = "This card has expired — use a card that's still in date.";
      }
    }
  }

  const cvcDigits = cardDigits(state.cardCvc);
  const expectedCvc = brand.name === "American Express" ? 4 : 3;
  if (!cvcDigits) {
    errors.cardCvc = "Enter the security code on the back of the card.";
  } else if (brand.name === "American Express" ? (cvcDigits.length !== 3 && cvcDigits.length !== 4) : cvcDigits.length !== expectedCvc) {
    errors.cardCvc = brand.name === "American Express" ? "Amex uses a 4-digit code on the front (3 on the back is also accepted)." : `Security code should be ${expectedCvc} digits.`;
  }

  if (!state.cardholderName.trim()) {
    errors.cardholderName = "Enter the name on the card.";
  } else if (state.cardholderName.trim().length < 2) {
    errors.cardholderName = "Name on card looks too short.";
  }
  return errors;
}

export function isCardPaymentValid(state: CardPaymentState): boolean {
  return Object.keys(validateCardPayment(state)).length === 0;
}

function CardPaymentFields({
  value,
  onChange,
  idPrefix,
  submitted,
}: {
  value: CardPaymentState;
  onChange: (next: CardPaymentState) => void;
  idPrefix: string;
  submitted?: boolean;
}) {
  const [touched, setTouched] = useState<{ cardNumber?: boolean; cardExpiry?: boolean; cardCvc?: boolean; cardholderName?: boolean }>({});
  const errors = validateCardPayment(value);
  const digits = cardDigits(value.cardNumber);
  const brand = detectCardBrand(digits);
  const last4 = digits.slice(-4);
  const showError = (field: keyof CardErrors) => (submitted || touched[field]) && errors[field];

  const set = (patch: Partial<CardPaymentState>) => onChange({ ...value, ...patch });

  const fieldCls = (hasError: boolean) =>
    `field w-full rounded-xl border bg-[var(--surface-alt)]/60 px-3.5 py-2.5 ${hasError ? "border-[var(--accent)]" : "border-[var(--border)]"}`;

  return (
    <fieldset className="mt-4">
      <legend className="font-display text-base font-extrabold tracking-tight">Pay by card</legend>

      {/* Visual card preview */}
      <div
        aria-hidden
        className="mt-3 overflow-hidden rounded-2xl p-4 text-white shadow-[var(--shadow-card)]"
        style={{ background: "linear-gradient(135deg, #221d17 0%, #16130f 55%, #2a1a12 100%)" }}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-white/60">Ticketzila · Secure payment</p>
            <p className="mt-2 font-mono text-[17px] font-bold tracking-[0.08em] leading-none">
              {value.cardNumber ? value.cardNumber : "•••• •••• •••• ••••"}
            </p>
          </div>
          <span className="rounded-md bg-white/12 px-2 py-1 text-[11px] font-extrabold uppercase tracking-wide backdrop-blur">
            {digits ? brand.name : "Card"}
          </span>
        </div>
        <div className="mt-4 flex items-end justify-between gap-3 text-[12px]">
          <div className="min-w-0">
            <p className="text-[9px] font-bold uppercase tracking-[0.14em] text-white/50">Name on card</p>
            <p className="mt-0.5 truncate font-semibold uppercase tracking-wide">{value.cardholderName || "YOUR NAME"}</p>
          </div>
          <div className="shrink-0 text-right">
            <p className="text-[9px] font-bold uppercase tracking-[0.14em] text-white/50">Expires</p>
            <p className="mt-0.5 font-mono font-bold">{value.cardExpiry || "MM/YY"}</p>
          </div>
          <div className="shrink-0 text-right">
            <p className="text-[9px] font-bold uppercase tracking-[0.14em] text-white/50">Last 4</p>
            <p className="mt-0.5 font-mono font-bold">{last4 ? `•••• ${last4}` : "••••"}</p>
          </div>
        </div>
      </div>

      <div className="mt-3 grid gap-3">
        <label className="grid gap-1 text-sm font-medium" htmlFor={`${idPrefix}-number`}>
          Card number
          <input
            id={`${idPrefix}-number`}
            aria-label="Card number"
            aria-invalid={!!showError("cardNumber")}
            aria-describedby={showError("cardNumber") ? `${idPrefix}-number-error` : undefined}
            autoComplete="cc-number"
            inputMode="numeric"
            className={fieldCls(!!showError("cardNumber"))}
            value={value.cardNumber}
            onChange={(e) => set({ cardNumber: formatCardNumberInput(e.target.value) })}
            onBlur={() => setTouched((t) => ({ ...t, cardNumber: true }))}
            placeholder="4242 4242 4242 4242"
          />
          {digits.length >= 2 && (
            <span className="text-xs font-semibold text-[var(--dim)]">{brand.name} detected{brand.name === "American Express" ? " — 4-6-5 format" : ""}</span>
          )}
          {showError("cardNumber") && <span id={`${idPrefix}-number-error`} role="alert" className="text-xs font-semibold text-[var(--accent)]">{errors.cardNumber}</span>}
        </label>

        <label className="grid gap-1 text-sm font-medium" htmlFor={`${idPrefix}-name`}>
          Name on card
          <input
            id={`${idPrefix}-name`}
            aria-label="Name on card"
            aria-invalid={!!showError("cardholderName")}
            aria-describedby={showError("cardholderName") ? `${idPrefix}-name-error` : undefined}
            autoComplete="cc-name"
            className={fieldCls(!!showError("cardholderName"))}
            value={value.cardholderName}
            onChange={(e) => set({ cardholderName: e.target.value })}
            onBlur={() => setTouched((t) => ({ ...t, cardholderName: true }))}
            placeholder="Name as printed on the card"
          />
          {showError("cardholderName") && <span id={`${idPrefix}-name-error`} role="alert" className="text-xs font-semibold text-[var(--accent)]">{errors.cardholderName}</span>}
        </label>

        <div className="grid grid-cols-2 gap-3">
          <label className="grid gap-1 text-sm font-medium" htmlFor={`${idPrefix}-expiry`}>
            Expiry date
            <input
              id={`${idPrefix}-expiry`}
              aria-label="Card expiry date"
              aria-invalid={!!showError("cardExpiry")}
              aria-describedby={showError("cardExpiry") ? `${idPrefix}-expiry-error` : undefined}
              autoComplete="cc-exp"
              inputMode="numeric"
              className={fieldCls(!!showError("cardExpiry"))}
              value={value.cardExpiry}
              onChange={(e) => set({ cardExpiry: formatExpiryInput(e.target.value) })}
              onBlur={() => setTouched((t) => ({ ...t, cardExpiry: true }))}
              placeholder="MM/YY"
            />
            {showError("cardExpiry") && <span id={`${idPrefix}-expiry-error`} role="alert" className="text-xs font-semibold text-[var(--accent)]">{errors.cardExpiry}</span>}
          </label>
          <label className="grid gap-1 text-sm font-medium" htmlFor={`${idPrefix}-cvc`}>
            Security code (CVC)
            <input
              id={`${idPrefix}-cvc`}
              aria-label="Card security code CVC"
              aria-invalid={!!showError("cardCvc")}
              aria-describedby={showError("cardCvc") ? `${idPrefix}-cvc-error` : `${idPrefix}-cvc-hint`}
              autoComplete="cc-csc"
              inputMode="numeric"
              className={fieldCls(!!showError("cardCvc"))}
              value={value.cardCvc}
              onChange={(e) => set({ cardCvc: cardDigits(e.target.value).slice(0, 4) })}
              onBlur={() => setTouched((t) => ({ ...t, cardCvc: true }))}
              placeholder={brand.name === "American Express" ? "4 digits" : "3 digits"}
            />
            <span id={`${idPrefix}-cvc-hint`} className="text-[11px] leading-snug text-[var(--dim)]">Last 3 digits on the back{brand.name === "American Express" ? ", or 4 on the front for Amex" : ""}.</span>
            {showError("cardCvc") && <span id={`${idPrefix}-cvc-error`} role="alert" className="text-xs font-semibold text-[var(--accent)]">{errors.cardCvc}</span>}
          </label>
        </div>
      </div>

      <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/50 px-3.5 py-3">
        <p className="flex items-start gap-2 text-xs leading-relaxed text-[var(--dim)]">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="mt-0.5 shrink-0" aria-hidden><rect x="4" y="10" width="16" height="10" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></svg>
          <span>
            <strong className="text-[var(--text)]">Secure &amp; private:</strong> your full card number and security code are checked in your browser only and are <strong className="text-[var(--text)]">never sent to or stored on Ticketzila's servers</strong>. When live payments are switched on, a PCI-DSS Level 1 provider such as Stripe will handle and tokenise card details — Ticketzila will still never store them.
          </span>
        </p>
        <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
          <strong className="text-[var(--text)]">Test card:</strong> use <span className="font-mono font-bold text-[var(--text)]">4242 4242 4242 4242</span>, any future expiry (e.g. 12/34) and any CVC (e.g. 424). This is a test checkout — no real money is taken.
        </p>
      </div>
    </fieldset>
  );
}

function WalletPassPreview({ ticket }: { ticket: TicketItem }) {
  return (
    <div className="wallet-pass overflow-hidden rounded-[22px]" aria-label={`Apple Wallet pass preview for ${ticket.eventTitle}`}>
      <div className="h-1.5 w-full" style={{ background: "var(--grad-accent)" }} aria-hidden />
      <div className="p-5">
        <div className="flex items-center justify-between gap-3">
          <p className="font-display text-[15px] font-extrabold tracking-tight">
            Ticket<span style={{ color: "var(--gold-bright)" }}>zila</span>
          </p>
          <p className="text-[11px] font-bold uppercase tracking-[0.14em]" style={{ color: "var(--gold-bright)" }}>
            {ticket.tierName}
          </p>
        </div>
        <p className="font-display mt-3 text-[22px] font-extrabold leading-tight tracking-tight">
          {ticket.eventTitle}
        </p>
        <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 text-left">
          <div>
            <dt className="text-[10px] font-bold uppercase tracking-[0.14em] text-[var(--on-ink-dim)]">Date</dt>
            <dd className="mt-0.5 text-sm font-semibold leading-snug">{formatEventDate(ticket.eventDate, ticket.eventTime)}</dd>
          </div>
          <div>
            <dt className="text-[10px] font-bold uppercase tracking-[0.14em] text-[var(--on-ink-dim)]">Venue</dt>
            <dd className="mt-0.5 text-sm font-semibold leading-snug">{ticket.venue}, {ticket.city}</dd>
          </div>
          <div>
            <dt className="text-[10px] font-bold uppercase tracking-[0.14em] text-[var(--on-ink-dim)]">Name on ticket</dt>
            <dd className="mt-0.5 text-sm font-semibold">{ticket.holderName}</dd>
          </div>
          <div>
            <dt className="text-[10px] font-bold uppercase tracking-[0.14em] text-[var(--on-ink-dim)]">Paid</dt>
            <dd className="mt-0.5 text-sm font-semibold">{money(ticket.pricePence)}</dd>
          </div>
        </dl>
        <div className="mt-5 flex flex-col items-center">
          <span className="rounded-2xl bg-white p-2.5 leading-none">
            <QrCode value={ticket.code} size={168} />
          </span>
          <p className="mt-3 break-all text-center font-mono text-sm font-bold tracking-wide">{ticket.code}</p>
          <p className="mt-1 text-center text-xs text-[var(--on-ink-dim)]">Show this pass at the door · One use only</p>
        </div>
      </div>
    </div>
  );
}

function TicketCard({
  ticket,
  onPrint,
  showActions,
}: {
  ticket: TicketItem;
  onPrint?: (node: ReactNode) => void;
  showActions?: boolean;
}) {
  const queryClient = useQueryClient();
  const [transferOpen, setTransferOpen] = useState(false);
  const [friendName, setFriendName] = useState("");
  const [confirmRefund, setConfirmRefund] = useState(false);
  const [notice, setNotice] = useState("");
  const [walletOpen, setWalletOpen] = useState(false);
  const [walletNotice, setWalletNotice] = useState("");

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["my-tickets"] });
    queryClient.invalidateQueries({ queryKey: ["events"] });
  };

  const reminder = useMutation({
    mutationFn: async (on: boolean) =>
      await api.setReminder({ ticketId: ticket.id, on }),
    onSuccess: (_d, on) => {
      setNotice(on ? "Reminder set — see you before the show." : "Reminder off.");
      invalidate();
    },
    onError: (e) => setNotice(e.message),
  });

  const transfer = useMutation({
    mutationFn: async () =>
      await api.transferTicket({
        ticketId: ticket.id,
        newHolderName: friendName.trim(),
      }),
    onSuccess: () => {
      setNotice(`Ticket transferred to ${friendName.trim()}.`);
      setTransferOpen(false);
      setFriendName("");
      invalidate();
    },
    onError: (e) => setNotice(e.message),
  });

  const refund = useMutation({
    mutationFn: async () => await api.refundOrder({ orderId: ticket.orderId }),
    onSuccess: (d) => {
      setNotice(`Order refunded: ${money(d.refundedPence)} (demo refund).`);
      setConfirmRefund(false);
      invalidate();
    },
    onError: (e) => setNotice(e.message),
  });

  const addToWallet = useMutation({
    mutationFn: async () => {
      // Validates the ticket and returns its Apple event-ticket pass fields.
      // A signed .pkpass needs Ticketzila's Apple Developer certificate (not
      // configured in this test build), so the working save today is the
      // Wallet-style pass image carrying the same QR code.
      await api.getWalletPass({ ticketId: ticket.id });
      await downloadWalletPassImage(ticket);
      return await api.markWalletAdded({ ticketId: ticket.id });
    },
    onSuccess: () => {
      setWalletNotice(
        "Saved — your wallet pass image has downloaded. On iPhone, open it from Files and save it to Photos (favourite it) so it's one tap away at the door. It scans exactly like this ticket.",
      );
      invalidate();
    },
    onError: (e) => setWalletNotice(e.message),
  });

  const days = daysUntil(ticket.eventDate);
  const comingUp =
    ticket.status === "valid" && days >= 0 && days <= 7;

  return (
    <article className="card-elev overflow-hidden rounded-[22px]">
      <div className="h-1.5 w-full" style={{ background: ticket.status === "valid" ? "var(--grad-accent)" : "var(--border)" }} aria-hidden />
      <div className="p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="font-display text-xl font-bold leading-tight tracking-tight">
              {ticket.eventTitle}
            </h3>
            <p className="mt-0.5 text-sm text-[var(--dim)]">
              {formatEventDate(ticket.eventDate, ticket.eventTime)}
            </p>
            <p className="text-sm text-[var(--dim)]">
              {ticket.venue}, {ticket.city}
            </p>
            {ticket.status !== "void" && directionsUrl(eventPlace(ticket)) && (
              <a
                href={directionsUrl(eventPlace(ticket)) ?? undefined}
                target="_blank"
                rel="noopener"
                className="mt-1.5 inline-flex items-center gap-1 text-sm font-bold text-[var(--accent)] underline decoration-dotted underline-offset-2"
                aria-label={`Get directions to ${ticket.venue} in Google Maps`}
              >
                <PinIcon size={14} />
                Get directions
                {ticket.latitude != null ? " to the exact pin" : ""}
              </a>
            )}
          </div>
          <TicketStatusChip status={ticket.status} />
        </div>
        {comingUp && (
          <p className="mt-3 rounded-lg bg-[var(--gold-soft)] px-3 py-2 text-sm font-semibold">
            {days === 0
              ? "Your show is today — have your QR code ready."
              : days === 1
                ? "Your show is tomorrow — have your QR code ready."
                : `Your show is in ${days} days.`}
            {ticket.reminderSet ? " Reminder is on." : ""}
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm">
          <span>
            <span className="text-[var(--dim)]">Ticket type </span>
            <strong>{ticket.tierName}</strong>
          </span>
          <span>
            <span className="text-[var(--dim)]">Name on ticket </span>
            <strong>{ticket.holderName}</strong>
          </span>
          <span>
            <span className="text-[var(--dim)]">Paid </span>
            <strong>{money(ticket.pricePence)}</strong>
          </span>
        </div>
      </div>

      <div className="stub-edge mx-4" aria-hidden />

      <div className="flex items-center gap-4 p-5">
        <span className="qr-frame shrink-0">
          <QrCode value={ticket.code} size={124} />
        </span>
        <div className="min-w-0">
          <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-[var(--dim)]">
            Entry code
          </p>
          <p className="break-all font-mono text-base font-bold tracking-wide">{ticket.code}</p>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Show this QR code at the door. It can only be used once.
          </p>
          {onPrint && ticket.status === "valid" && (
            <button
              type="button"
              className="mt-2 chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-sm font-semibold shadow-[var(--shadow-card)]"
              onClick={() =>
                onPrint(
                  <PrintableTicket ticket={ticket} />,
                )
              }
            >
              Print ticket
            </button>
          )}
        </div>
      </div>

      {ticket.status === "valid" && (
        <div className="border-t border-[var(--border)] px-5 pb-5 pt-4">
          <button
            type="button"
            aria-expanded={walletOpen}
            aria-label={ticket.walletAdded ? `Apple Wallet pass for ${ticket.eventTitle} — saved, tap to view or save again` : `Add ticket for ${ticket.eventTitle} to Apple Wallet`}
            className="btn-wallet flex w-full items-center justify-center gap-2 rounded-full px-5 py-3 font-display text-[15px] font-bold"
            onClick={() => setWalletOpen((v) => !v)}
          >
            <AppleLogo size={19} />
            {ticket.walletAdded ? "In Wallet — view pass" : "Add to Apple Wallet"}
            {ticket.walletAdded && (
              <span className="rounded-full bg-white/20 px-2 py-0.5 text-[11px] font-bold">Saved ✓</span>
            )}
          </button>
          <p className="mt-2 text-center text-xs leading-relaxed text-[var(--dim)]">
            Keep this ticket safe on your phone — pull it up in seconds at the door, even without signal.
          </p>

          {walletOpen && (
            <div className="mt-4 grid gap-4">
              <WalletPassPreview ticket={ticket} />
              <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface-alt)]/50 p-4 text-sm leading-relaxed">
                <p className="font-display font-extrabold">How this works on iPhone</p>
                <p className="mt-1 text-[var(--dim)]">
                  Tap <strong className="text-[var(--text)]">Save wallet pass</strong> and the pass
                  above downloads as an image with the same QR code — open it in
                  Files, save it to Photos and favourite it, and it's ready to
                  show at the door. A true one-tap Apple Wallet pass has to be
                  signed with Ticketzila's Apple Developer certificate; that
                  certificate isn't connected to this test build yet, so this
                  button saves the pass image today — and the moment the
                  certificate is added, this same button will install the real
                  Wallet pass instead, with no change for you.
                </p>
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    disabled={addToWallet.isPending}
                    onClick={() => addToWallet.mutate()}
                    className="btn-wallet flex items-center justify-center gap-2 rounded-full px-4 py-2.5 text-sm font-bold disabled:opacity-50"
                  >
                    <AppleLogo size={16} />
                    {addToWallet.isPending ? "Preparing pass…" : ticket.walletAdded ? "Save wallet pass again" : "Save wallet pass"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      downloadTicketCalendarFile(ticket);
                      setWalletNotice("Calendar file downloaded — open it to add the show to your calendar, with the entry code in the notes and a reminder 2 hours before.");
                    }}
                    className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-sm font-semibold shadow-[var(--shadow-card)]"
                  >
                    Add show to Calendar
                  </button>
                </div>
                {walletNotice && (
                  <p role="status" className="mt-3 font-medium text-[var(--text)]">{walletNotice}</p>
                )}
                {!ticket.walletAdded && !walletNotice && (
                  <p className="mt-2 text-xs text-[var(--dim)]">
                    Not on iPhone? The same pass image works from any phone's photos or files — the QR code is what the door scans.
                  </p>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {showActions && ticket.status === "valid" && (
        <div className="border-t border-[var(--border)] p-4">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              aria-pressed={ticket.reminderSet}
              className={`rounded-full px-3.5 py-2 text-sm font-semibold ${
                ticket.reminderSet
                  ? "btn-gold"
                  : "border border-[var(--border)] bg-[var(--surface)]"
              }`}
              onClick={() => reminder.mutate(!ticket.reminderSet)}
            >
              {ticket.reminderSet ? "Reminder on" : "Remind me before the show"}
            </button>
            <button
              type="button"
              className="rounded-full border border-[var(--border)] px-3.5 py-2 text-sm font-semibold"
              onClick={() => setTransferOpen((v) => !v)}
            >
              Transfer to a friend
            </button>
            {ticket.orderStatus === "paid" && (
              <button
                type="button"
                className="rounded-full border border-[var(--border)] px-3.5 py-2 text-sm font-semibold text-[var(--accent)]"
                onClick={() => setConfirmRefund((v) => !v)}
              >
                Refund order
              </button>
            )}
          </div>

          {transferOpen && (
            <form
              className="mt-3 flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (friendName.trim()) transfer.mutate();
                else setNotice("Type your friend's name first.");
              }}
            >
              <label className="grid gap-1 text-sm font-medium">
                Friend's name
                <input
                  {...FIELDS.transferTicket.newHolderName}
                  aria-label="Friend's name for the transfer"
                  className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2"
                  value={friendName}
                  onChange={(e) => setFriendName(e.target.value)}
                  placeholder="e.g. Adaeze Okafor"
                />
              </label>
              <button
                type="submit"
                disabled={transfer.isPending}
                className="btn-ink rounded-full px-4 py-2 text-sm font-bold disabled:opacity-50"
              >
                {transfer.isPending ? "Transferring…" : "Transfer ticket"}
              </button>
            </form>
          )}

          {confirmRefund && ticket.orderStatus === "paid" && (
            <div className="mt-3 rounded-lg bg-[var(--red-soft)] p-3 text-sm">
              <p>
                Refund the whole order (order #{ticket.orderId})? Every unused
                ticket in it becomes void and can't be used at the door. This
                is a demo refund — no real money moves.
              </p>
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  disabled={refund.isPending}
                  className="rounded-full bg-[var(--accent)] px-4 py-2 font-bold text-white disabled:opacity-50"
                  onClick={() => refund.mutate()}
                >
                  {refund.isPending ? "Refunding…" : "Yes, refund order"}
                </button>
                <button
                  type="button"
                  className="rounded-full border border-[var(--border)] px-4 py-2 font-semibold"
                  onClick={() => setConfirmRefund(false)}
                >
                  Keep my tickets
                </button>
              </div>
            </div>
          )}
          {notice && (
            <p role="status" className="mt-2 text-sm font-medium">
              {notice}
            </p>
          )}
        </div>
      )}
    </article>
  );
}

function PrintableTicket({ ticket }: { ticket: TicketItem }) {
  return (
    <div style={{ fontFamily: "system-ui, sans-serif", maxWidth: 520 }}>
      <h1 style={{ fontSize: 26, margin: "0 0 4px" }}>{ticket.eventTitle}</h1>
      <p style={{ margin: "0 0 2px" }}>
        {formatEventDate(ticket.eventDate, ticket.eventTime)}
      </p>
      <p style={{ margin: "0 0 12px" }}>
        {ticket.venue}, {ticket.city}
        {ticket.venueAddress && (
          <>
            <br />
            {ticket.venueAddress}
          </>
        )}
      </p>
      <QrCode value={ticket.code} size={200} />
      <p style={{ fontFamily: "monospace", fontWeight: 700, marginTop: 8 }}>
        {ticket.code}
      </p>
      <p style={{ margin: "2px 0" }}>
        {ticket.tierName} · Name on ticket: {ticket.holderName} · Paid{" "}
        {money(ticket.pricePence)}
      </p>
      <p style={{ color: "#555" }}>
        Show this ticket at the door. Each code can only be used once.
      </p>
    </div>
  );
}

// ---------- events ----------

// Landing motion graphics: small, self-contained animated pieces used
// only in the hero / ticker on the landing page. All animation lives in
// theme.css (.motion-*) and stops under prefers-reduced-motion.

function EqualizerBars({ className = "" }: { className?: string }) {
  return (
    <span className={`motion-eq ${className}`} aria-hidden>
      <span /><span /><span /><span /><span />
    </span>
  );
}

// "Locate event": the landing hero's ticket card, now functional. Anyone
// can scan a ticket's QR code or type its code to check authenticity —
// a genuine Ticketzila ticket comes back with its event details and whether
// it has already been used; anything else is clearly called out as not
// issued by Ticketzila. Checking never checks the ticket in (that's door
// staff's job, in Door check-in).
function LocateEvent({ className = "", onOpen }: { className?: string; onOpen?: (id: number) => void }) {
  const [code, setCode] = useState("");
  const [result, setResult] = useState<TicketItem | null>(null);
  const [searched, setSearched] = useState(false);
  const [notice, setNotice] = useState("");
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState("");
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const reactId = useId().replace(/[^a-zA-Z0-9]/g, "");
  const readerId = `locate-qr-reader-${reactId}`;

  const verify = useMutation({
    mutationFn: async (c: string) => await api.verifyTicket({ code: c }),
    onSuccess: (d) => {
      setResult(d.ticket);
      setSearched(true);
      setNotice("");
    },
    onError: (e) => setNotice(e.message),
  });
  const verifyWith = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) { setNotice("Scan the QR code or type the ticket code first."); return; }
    verify.mutate(trimmed);
  };
  const stopScanner = async () => {
    const scanner = scannerRef.current;
    scannerRef.current = null;
    if (scanner) {
      try { if (scanner.isScanning) await scanner.stop(); } catch { /* already stopped */ }
      try { scanner.clear(); } catch { /* element gone */ }
    }
    setScanning(false);
  };
  useEffect(() => {
    if (!scanning) return;
    let cancelled = false;
    (async () => {
      try {
        const { Html5Qrcode: Scanner } = await import("html5-qrcode");
        if (cancelled) return;
        const scanner = new Scanner(readerId);
        scannerRef.current = scanner;
        await scanner.start(
          { facingMode: "environment" },
          { fps: 10, qrbox: { width: 220, height: 220 } },
          (decodedText) => {
            const scanned = decodedText.trim().toUpperCase();
            void stopScanner();
            setCode(scanned);
            verifyWith(scanned);
          },
          () => { /* frames without a code are expected */ },
        );
      } catch {
        if (!cancelled) {
          scannerRef.current = null;
          setScanning(false);
          setScanError("The camera couldn't be opened — allow camera access, or type the ticket code instead.");
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanning]);
  useEffect(() => () => {
    const scanner = scannerRef.current;
    if (scanner?.isScanning) scanner.stop().catch(() => {});
  }, []);

  return (
    <div className={`w-[300px] max-w-[86vw] rounded-[22px] bg-white p-4 text-[#16130f] shadow-[0_24px_48px_-16px_rgba(0,0,0,0.55)] ${className}`} role="group" aria-label="Locate event — check a ticket">
      <div className="flex items-center justify-between">
        <span className="font-display text-[11px] font-extrabold uppercase tracking-[0.14em]">Locate event</span>
        <span className="inline-flex items-center gap-1 rounded-full bg-[#e2f3e9] px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide text-[#178a52]"><span className="pulse-dot inline-block h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden /> Ticket checker</span>
      </div>
      <p className="font-display mt-1.5 text-[17px] font-extrabold leading-tight">Is this ticket genuine?</p>
      <p className="text-[12px] font-medium leading-snug text-[#6e655c]">Scan any ticket's QR code — or type the code under it — and we'll check it against every ticket Ticketzila has issued.</p>

      {scanning ? (
        <div className="mt-3">
          <div id={readerId} className="overflow-hidden rounded-xl bg-black [&_video]:w-full" aria-label="Camera view for scanning a ticket QR code" />
          <button type="button" onClick={() => void stopScanner()} className="mt-2 w-full rounded-full border border-[#e6dfd3] px-4 py-2 text-sm font-bold">Close scanner</button>
          <p className="mt-1.5 text-center text-xs text-[#6e655c]" role="status">Hold the QR code steady in the frame…</p>
        </div>
      ) : (
        <button type="button" onClick={() => { setScanError(""); setScanning(true); }} className="btn-accent mt-3 flex w-full items-center justify-center gap-2 rounded-full px-4 py-2.5 font-display text-sm font-bold">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><path d="M14 14h3v3h-3zM21 14v.01M14 21v.01M18 18h3v3h-3z" /></svg>
          Scan ticket QR
        </button>
      )}
      {scanError && <p role="alert" className="mt-2 text-xs font-semibold text-[#c22a12]">{scanError}</p>}

      <form className="mt-2.5 flex gap-1.5" onSubmit={(e) => { e.preventDefault(); verifyWith(code); }}>
        <label className="sr-only" htmlFor={`${readerId}-code`}>Ticket code</label>
        <input {...FIELDS.verifyTicket.code} id={`${readerId}-code`} aria-label="Ticket code to check" className="field min-w-0 flex-1 rounded-full border border-[#e6dfd3] bg-[#f6f4f0] px-3.5 py-2 font-mono text-[13px] uppercase" value={code} onChange={(e) => setCode(e.target.value)} placeholder="TKT-XXXXX-XXXXX" />
        <button type="submit" disabled={verify.isPending} className="btn-ink shrink-0 rounded-full px-4 py-2 text-sm font-bold disabled:opacity-50">{verify.isPending ? "Checking…" : "Check"}</button>
      </form>
      {notice && <p role="alert" className="mt-2 text-xs font-semibold text-[#c22a12]">{notice}</p>}

      {searched && result && (
        <div className="mt-3 rounded-2xl border-2 border-[#178a52]/40 bg-[#e2f3e9] p-3.5" role="status">
          <p className="font-display flex items-center gap-1.5 text-[15px] font-extrabold text-[#146c3e]">✓ Genuine Ticketzila ticket</p>
          <dl className="mt-2 grid gap-1 text-[13px] leading-snug">
            <div className="flex justify-between gap-2"><dt className="text-[#6e655c]">Event</dt><dd className="text-right font-bold">{result.eventTitle}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-[#6e655c]">When</dt><dd className="text-right font-semibold">{formatEventDate(result.eventDate, result.eventTime)}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-[#6e655c]">Where</dt><dd className="text-right font-semibold">{result.venue}, {result.city}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-[#6e655c]">Ticket</dt><dd className="text-right font-semibold">{result.tierName} · {money(result.pricePence)}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-[#6e655c]">Holder</dt><dd className="text-right font-semibold">{result.holderName}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-[#6e655c]">Status</dt><dd className="text-right font-bold">{result.status === "valid" ? "Valid — not used yet" : result.status === "used" ? "Already used at the door" : "Void — order was refunded"}</dd></div>
          </dl>
          {result.status === "used" && <p className="mt-2 text-xs font-semibold text-[#c22a12]">This ticket has already been through the door — it can't be used again.</p>}
          {result.status === "void" && <p className="mt-2 text-xs font-semibold text-[#c22a12]">This ticket was voided when its order was refunded — it won't get anyone in.</p>}
          {onOpen && <button type="button" onClick={() => onOpen(result.eventId)} className="btn-ink mt-3 w-full rounded-full px-4 py-2 text-sm font-bold">Open {result.eventTitle}</button>}
          <p className="mt-2 text-center text-[11px] text-[#6e655c]">Checking doesn't check the ticket in — door staff do that on the night.</p>
        </div>
      )}
      {searched && !result && !verify.isPending && (
        <div className="mt-3 rounded-2xl border-2 border-[#c22a12]/40 bg-[#fdeae7] p-3.5" role="alert">
          <p className="font-display text-[15px] font-extrabold text-[#c22a12]">✕ Not a Ticketzila ticket</p>
          <p className="mt-1 text-[13px] leading-snug">No ticket with that code was issued by Ticketzila. It may be fake, mistyped, or from another seller — don't rely on it for entry. Check the code carefully and try again if you copied it by hand.</p>
        </div>
      )}
    </div>
  );
}

function AccountHome({ account, pendingFlow, onAccountChange, onGoDashboard, onGoTerms, onFlowReady, onStartFlow }: { account: AccountItem | null; pendingFlow: "createEvent" | "createEventPublicity" | "createCampaign" | "createContest" | null; onAccountChange: (a: AccountItem | null) => void; onGoDashboard: () => void; onGoTerms: () => void; onFlowReady: (flow: "createEvent" | "createEventPublicity" | "createCampaign" | "createContest") => void; onStartFlow: (flow: "createEvent" | "createEventPublicity" | "createCampaign" | "createContest") => void }) {
  const wantedRole = pendingFlow === "createCampaign" || pendingFlow === "createContest" ? "organiser" as const : pendingFlow === "createEvent" || pendingFlow === "createEventPublicity" ? "promoter" as const : null;
  // The sign-up draft is saved to sessionStorage (name, email, payout
  // note, role choices, agreement — never the PIN) so that tapping the
  // "Terms and Conditions" link, which navigates to the /terms page and
  // unmounts this form, doesn't lose what the person already typed.
  // Coming back restores it; a successful registration clears it.
  const REGISTER_DRAFT_KEY = "showfund_register_draft";
  const readRegisterDraft = (): { displayName: string; email: string; payout: string; wantSell: boolean; wantRaise: boolean; agreedToTerms: boolean } => {
    try {
      const raw = sessionStorage.getItem(REGISTER_DRAFT_KEY);
      if (!raw) return { displayName: "", email: "", payout: "", wantSell: wantedRole !== "organiser", wantRaise: wantedRole === "organiser", agreedToTerms: false };
      const d = JSON.parse(raw) as Partial<{ displayName: string; email: string; payout: string; wantSell: boolean; wantRaise: boolean; agreedToTerms: boolean }>;
      return { displayName: typeof d.displayName === "string" ? d.displayName : "", email: typeof d.email === "string" ? d.email : "", payout: typeof d.payout === "string" ? d.payout : "", wantSell: typeof d.wantSell === "boolean" ? d.wantSell : wantedRole !== "organiser", wantRaise: typeof d.wantRaise === "boolean" ? d.wantRaise : wantedRole === "organiser", agreedToTerms: d.agreedToTerms === true };
    } catch {
      return { displayName: "", email: "", payout: "", wantSell: wantedRole !== "organiser", wantRaise: wantedRole === "organiser", agreedToTerms: false };
    }
  };
  const [registerDraft] = useState(readRegisterDraft);
  const [mode, setMode] = useState<"login" | "register">("register");
  const [displayName, setDisplayName] = useState(registerDraft.displayName);
  const [email, setEmail] = useState(registerDraft.email);
  // Sign-up asks what they want to do — sell tickets, raise funds, or both.
  const [wantSell, setWantSell] = useState(registerDraft.wantSell);
  const [wantRaise, setWantRaise] = useState(registerDraft.wantRaise);
  // "I agree to the Terms and Conditions" — required before an account
  // can be created, client-side and server-side.
  const [agreedToTerms, setAgreedToTerms] = useState(registerDraft.agreedToTerms);
  useEffect(() => {
    if (wantedRole === "promoter") { setWantSell(true); }
    if (wantedRole === "organiser") { setWantRaise(true); }
  }, [wantedRole]);
  const chosenRoles = (): ("promoter" | "organiser")[] => {
    const out: ("promoter" | "organiser")[] = [];
    if (wantSell) out.push("promoter");
    if (wantRaise) out.push("organiser");
    return out;
  };
  const afterAuth = (a: AccountItem) => {
    try { sessionStorage.removeItem(REGISTER_DRAFT_KEY); } catch { /* ignore */ }
    onAccountChange(a); setError("");
    if (pendingFlow && canDo(a, (pendingFlow === "createEvent" || pendingFlow === "createEventPublicity") ? "promoter" : "organiser")) {
      onFlowReady(pendingFlow);
    }
  };
  const [pin, setPin] = useState("");
  const [payout, setPayout] = useState(registerDraft.payout);
  // Keep the sign-up draft saved while the person types, so a trip to
  // the Terms page doesn't lose it (see above).
  useEffect(() => {
    try {
      sessionStorage.setItem(REGISTER_DRAFT_KEY, JSON.stringify({ displayName, email, payout, wantSell, wantRaise, agreedToTerms }));
    } catch {
      // Storage unavailable (private mode, etc.) — the form still works,
      // the draft just won't survive a trip to the Terms page.
    }
  }, [displayName, email, payout, wantSell, wantRaise, agreedToTerms]);
  const [error, setError] = useState("");
  const [payoutDraft, setPayoutDraft] = useState(account?.payoutDetails ?? "");
  const [payoutSaved, setPayoutSaved] = useState(false);
  // Settings: change what the SAME account can do, no re-registering.
  const [setSell, setSetSell] = useState(canDo(account, "promoter"));
  const [setRaise, setSetRaise] = useState(canDo(account, "organiser"));
  const [rolesSaved, setRolesSaved] = useState(false);
  useEffect(() => { setSetSell(canDo(account, "promoter")); setSetRaise(canDo(account, "organiser")); }, [account]);

  const register = useMutation({
    mutationFn: async () => await api.registerAccount({ displayName: displayName.trim(), email: email.trim(), roles: chosenRoles(), pin: pin.trim(), payoutDetails: payout.trim(), agreedToTerms }),
    onSuccess: (d) => afterAuth(d.account),
    onError: (e) => setError(e.message),
  });
  const login = useMutation({
    mutationFn: async () => await api.loginAccount({ email: email.trim(), pin: pin.trim() }),
    onSuccess: (d) => afterAuth(d.account),
    onError: (e) => setError(e.message),
  });
  // Admin sign-in: no registration — the admin test account is already
  // made, and the owner signs straight in with the admin email and
  // password given to them separately. The credential is checked
  // server-side only and is never shown anywhere in the client.
  const [adminEmail, setAdminEmail] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [adminError, setAdminError] = useState("");
  const adminLogin = useMutation({
    mutationFn: async () => await api.adminLogin({ email: adminEmail.trim(), password: adminPassword }),
    onSuccess: (d) => { setAdminError(""); afterAuth(d.account); },
    onError: (e) => setAdminError(e.message),
  });
  const savePayout = useMutation({
    mutationFn: async () => await api.updatePayoutDetails({ accountId: account?.id ?? 0, payoutDetails: payoutDraft.trim() }),
    onSuccess: (d) => { onAccountChange(d.account); setPayoutSaved(true); },
    onError: (e) => setError(e.message),
  });
  const saveRoles = useMutation({
    mutationFn: async () => {
      const roles: ("promoter" | "organiser")[] = [];
      if (setSell) roles.push("promoter");
      if (setRaise) roles.push("organiser");
      return await api.updateAccountRoles({ accountId: account?.id ?? 0, roles });
    },
    onSuccess: (d) => {
      onAccountChange(d.account); setRolesSaved(true); setError("");
      if (pendingFlow && canDo(d.account, (pendingFlow === "createEvent" || pendingFlow === "createEventPublicity") ? "promoter" : "organiser")) onFlowReady(pendingFlow);
    },
    onError: (e) => setError(e.message),
  });

  if (account) {
    const missingWanted = pendingFlow != null && wantedRole != null && !canDo(account, wantedRole);
    return (
      <div className="mx-auto mt-6 max-w-2xl">
        <div className="rounded-[26px] p-6 text-[var(--on-ink)] shadow-[var(--shadow-lift)] sm:p-8" style={{ background: "var(--grad-ink)" }}>
          <p className="text-[11px] font-extrabold uppercase tracking-[0.14em] text-[var(--gold-bright)]">{isAdmin(account) ? "🛡️ Admin account · Test everything" : `One account · ${roleLabel(account)}`}</p>
          <h1 className="font-display mt-2 text-4xl font-extrabold tracking-tight">{account.displayName}</h1>
          <p className="mt-1 text-[var(--on-ink-dim)]">{account.email} · Member since {formatInstant(account.createdAt)}</p>
          {isAdmin(account) && (
            <p role="status" className="mt-4 rounded-2xl bg-white/10 p-3.5 text-sm leading-relaxed">
              <strong>You're signed in as Admin for testing.</strong> You can sell tickets, raise funds and run voting contests from the buttons below — and your dashboard shows <strong>every</strong> event, fundraiser and voting contest on Ticketzila, not just yours, so you can check everything in one place. You can also promote any event, invite door staff for any event, and close any contest.
            </p>
          )}
          {missingWanted && (
            <p role="alert" className="mt-4 rounded-2xl bg-white/10 p-3.5 text-sm leading-relaxed">Almost there — {pendingFlow === "createEvent" ? "selling tickets" : pendingFlow === "createEventPublicity" ? "listing a free-entry event" : pendingFlow === "createContest" ? "running voting contests (the organiser side)" : "raising funds"} isn't switched on for your account yet. Switch it on in <strong>Settings</strong> below (same account, no registering again) and you'll go straight to it.</p>
          )}
          <div className="mt-5 flex flex-wrap gap-2">
            {canDo(account, "promoter") && (
              <button type="button" onClick={() => onStartFlow("createEvent")} className="btn-accent rounded-full px-5 py-2.5 font-display text-sm font-bold">Sell tickets — list a show</button>
            )}
            {canDo(account, "organiser") && (
              <button type="button" onClick={() => onStartFlow("createCampaign")} className="btn-gold rounded-full px-5 py-2.5 font-display text-sm font-bold">Start a fundraiser</button>
            )}
            {canDo(account, "organiser") && (
              <button type="button" onClick={() => onStartFlow("createContest")} className="rounded-full border border-white/25 px-5 py-2.5 font-display text-sm font-bold text-white">Start a voting contest</button>
            )}
            <button type="button" onClick={onGoDashboard} className="btn-gold rounded-full px-5 py-2.5 font-display text-sm font-bold">Open my dashboard</button>
            <button type="button" onClick={() => onAccountChange(null)} className="rounded-full border border-white/25 px-5 py-2.5 text-sm font-bold text-white">Sign out</button>
          </div>
        </div>

        <section className="card-elev mt-5 rounded-[22px] p-6" aria-labelledby="account-settings">
          <h2 id="account-settings" className="font-display text-xl font-extrabold">Settings — what you can do</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">One account, both options. Switch either on or off any time — a fundraiser can add “Sell tickets”, a promoter can add “Raise funds”, and nothing needs registering again. Your existing events and fundraisers stay tied to you either way.</p>
          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            <label className={`flex cursor-pointer items-start gap-3 rounded-2xl border-2 p-4 ${setSell ? "border-[var(--accent)] bg-[var(--accent-soft)]" : "border-[var(--border)]"}`}>
              <input type="checkbox" aria-label="Sell tickets in settings" className="mt-1 h-5 w-5 shrink-0 accent-[var(--accent)]" checked={setSell} onChange={(e) => { setSetSell(e.target.checked); setRolesSaved(false); }} />
              <span><span className="font-display block font-extrabold">🎟️ Sell tickets</span><span className="mt-0.5 block text-sm text-[var(--dim)]">List events — paid tickets or prepaid free-entry listings — promote them, invite door staff. Shows under “My events” in your dashboard.</span></span>
            </label>
            <label className={`flex cursor-pointer items-start gap-3 rounded-2xl border-2 p-4 ${setRaise ? "border-[var(--gold)] bg-[var(--gold-soft)]" : "border-[var(--border)]"}`}>
              <input type="checkbox" aria-label="Raise funds in settings" className="mt-1 h-5 w-5 shrink-0 accent-[var(--gold)]" checked={setRaise} onChange={(e) => { setSetRaise(e.target.checked); setRolesSaved(false); }} />
              <span><span className="font-display block font-extrabold">💛 Raise funds + Voting</span><span className="mt-0.5 block text-sm text-[var(--dim)]">Start fundraisers (Share the Raise or Prepaid in Full), post updates, track donors — and run voting contests with live results. Shows under “My fundraisers” and “My voting” in your dashboard.</span></span>
            </label>
          </div>
          {!setSell && !setRaise && <p role="alert" className="mt-3 text-sm font-medium text-[var(--accent)]">Keep at least one switched on.</p>}
          {rolesSaved && <p role="status" className="mt-3 text-sm font-bold text-[var(--green)]">Saved — your dashboard now matches what you can do.</p>}
          <button type="button" disabled={saveRoles.isPending || (!setSell && !setRaise)} onClick={() => saveRoles.mutate()} className="btn-ink mt-4 rounded-full px-5 py-2.5 font-bold disabled:opacity-50">{saveRoles.isPending ? "Saving…" : "Save what I can do"}</button>
        </section>

        <section className="card-elev mt-5 rounded-[22px] p-6">
          <h2 className="font-display text-xl font-extrabold">Payout details</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">Where Ticketzila should pay you — shared by your events and your fundraisers. In this test build, add a note like “Barclays ····4821” — never type a full bank account or card number here. Live payouts will use a verified provider.</p>
          <label className="mt-3 grid gap-1 text-sm font-medium">Payout note
            <input {...FIELDS.updatePayoutDetails.payoutDetails} aria-label="Payout details" className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5" value={payoutDraft} onChange={(e) => { setPayoutDraft(e.target.value); setPayoutSaved(false); }} placeholder="e.g. Barclays ····4821" />
          </label>
          {error && <p role="alert" className="mt-3 text-sm font-medium text-[var(--accent)]">{error}</p>}
          {payoutSaved && <p role="status" className="mt-3 text-sm font-bold text-[var(--green)]">Payout details saved.</p>}
          <button type="button" disabled={savePayout.isPending} onClick={() => savePayout.mutate()} className="btn-ink mt-4 rounded-full px-5 py-2.5 font-bold disabled:opacity-50">{savePayout.isPending ? "Saving…" : "Save payout details"}</button>
        </section>

        <section className="card-elev mt-5 rounded-[22px] p-6">
          <h2 className="font-display text-xl font-extrabold">What your account unlocks</h2>
          <ul className="mt-2 grid gap-2 text-sm leading-relaxed text-[var(--dim)]">
            <li>• One dashboard with three sections — <strong>My events</strong>, <strong>My fundraisers</strong> and <strong>My voting contests</strong> — switch between them any time.</li>
            {canDo(account, "promoter") && <li>• Events: tickets sold, money taken, Ticketzila fee (2% standard · 3% total if promoted), what you keep, promote toggles and per-event door staff with their own DOOR codes.</li>}
            {canDo(account, "organiser") && <li>• Fundraisers: amount raised, donors, updates posted and payout details — donors can see a real organiser behind the cause.</li>}
            {canDo(account, "organiser") && <li>• Voting contests: live standings, closing times (automatic, or close early), prepaid free-contest fees, and for paid contests the vote payments taken, Ticketzila's 10% and what you keep.</li>}
            <li>• Changed your mind about what you want to do? Change it in Settings above — same account, same listings.</li>
          </ul>
        </section>
      </div>
    );
  }

  return (
    <div className="mx-auto mt-6 max-w-2xl">
      <h1 className="font-display text-4xl font-extrabold tracking-tight">Your Ticketzila account</h1>
      <p className="mt-1 text-[var(--dim)]">One account for everything. Tell us what you want to do and we'll set up your dashboard from that — and it's never locked in: you can add the other option later in settings, without registering again. Your listings stay on the public pages for everyone.</p>
      {pendingFlow && (
        <p role="status" className="mt-3 rounded-2xl border border-[var(--accent)]/30 bg-[var(--accent-soft)] p-4 text-sm font-medium">
          {pendingFlow === "createEvent"
            ? "One step first: set up your account with “Sell tickets” switched on and you'll go straight to listing your show."
            : pendingFlow === "createEventPublicity"
              ? "One step first: set up your account with “Sell tickets” switched on and you'll go straight to listing your free-entry event."
              : pendingFlow === "createContest"
              ? "One step first: set up your account with the organiser side (“Raise funds”) switched on and you'll go straight to your voting contest form."
              : "One step first: set up your account with “Raise funds” switched on and you'll go straight to your fundraiser form."}
        </p>
      )}
      {/* Admin sign-in: a pre-made account for the owner to test
          everything — no registration, straight to sign-in. */}
      <section aria-labelledby="admin-signin" className="mt-5 overflow-hidden rounded-[26px] p-6 text-[var(--on-ink)] shadow-[var(--shadow-lift)] sm:p-7" style={{ background: "var(--grad-ink)" }}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="btn-gold inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.12em]">🛡️ Admin · For testing</span>
          <span className="rounded-full bg-white/10 px-3 py-1 text-[11px] font-bold uppercase tracking-[0.12em]">No registration needed</span>
        </div>
        <h2 id="admin-signin" className="font-display mt-3 text-2xl font-extrabold tracking-tight sm:text-3xl">Admin sign in</h2>
        <p className="mt-1.5 text-sm leading-relaxed text-[var(--on-ink-dim)]">
          For the site owner testing Ticketzila: your admin account is already made — no registration, just sign straight in with the admin email and password given to you when this test version was set up. As Admin you can sell tickets, raise funds and run voting contests, and your dashboard shows <strong className="text-[var(--on-ink)]">every</strong> event, fundraiser and contest on Ticketzila, so you can test all of it in one place.
        </p>
        <form
          className="mt-4 grid gap-2.5"
          onSubmit={(e) => { e.preventDefault(); setAdminError(""); if (!adminEmail.trim() || !adminPassword) { setAdminError("Enter the admin email and password given to the site owner."); return; } adminLogin.mutate(); }}
        >
          <label className="grid gap-1 text-sm font-medium">
            Admin email
            <input {...FIELDS.adminLogin.email} type="email" autoComplete="username" aria-label="Admin email" className="field w-full rounded-full border border-white/20 bg-white/[0.08] px-5 py-3 text-[var(--on-ink)] placeholder:text-[var(--on-ink-dim)]" value={adminEmail} onChange={(e) => setAdminEmail(e.target.value)} placeholder="Admin email" />
          </label>
          <label className="grid gap-1 text-sm font-medium">
            Admin password
            <input {...FIELDS.adminLogin.password} type="password" autoComplete="current-password" aria-label="Admin password" className="field w-full rounded-full border border-white/20 bg-white/[0.08] px-5 py-3 text-[var(--on-ink)] placeholder:text-[var(--on-ink-dim)]" value={adminPassword} onChange={(e) => setAdminPassword(e.target.value)} placeholder="Admin password" />
          </label>
          <button type="submit" disabled={adminLogin.isPending} className="btn-gold mt-1 rounded-full px-6 py-3 font-display text-base font-bold disabled:opacity-50" aria-label="Sign in as Admin — no registration needed">
            {adminLogin.isPending ? "Signing in…" : "Sign in as Admin →"}
          </button>
        </form>
        {adminError && <p role="alert" className="mt-3 text-sm font-medium text-[#ffb4a2]">{adminError}</p>}
        <p className="mt-3 text-xs leading-relaxed text-[var(--on-ink-dim)]">
          The admin credentials are checked on the server and are never shown on the site — keep them private, like any password.
        </p>
      </section>

      <div className="mt-6 grid grid-cols-2 gap-2" role="group" aria-label="Sign in or register">
        {(["register", "login"] as const).map((m) => (
          <button key={m} type="button" aria-pressed={mode === m} onClick={() => { setMode(m); setError(""); }} className={`rounded-full px-4 py-2.5 font-display text-sm font-bold ${mode === m ? "btn-ink" : "border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]"}`}>{m === "register" ? "Create account" : "Sign in"}</button>
        ))}
      </div>
      <form className="card-elev mt-4 rounded-[26px] p-6 shadow-[var(--shadow-lift)] sm:p-8" onSubmit={(e) => { e.preventDefault(); setError(""); if (mode === "register") { if (!displayName.trim() || !email.trim() || !/^\d{4,6}$/.test(pin.trim())) { setError("Add your name, email and a 4–6 digit PIN."); return; } if (!wantSell && !wantRaise) { setError("Pick at least one — sell tickets, raise funds, or both. You can change it later."); return; } if (!agreedToTerms) { setError("Tick the box to agree to the Terms and Conditions before creating your account."); return; } register.mutate(); } else { if (!email.trim() || !pin.trim()) { setError("Add your email and PIN."); return; } login.mutate(); } }}>
        {mode === "register" && (<>
          <label className="grid gap-1 text-sm font-medium">Your name / company name
            <input {...FIELDS.registerAccount.displayName} aria-label="Display name" className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="e.g. Tyne Live Promotions" />
          </label>
          <fieldset className="mt-5">
            <legend className="font-display text-base font-extrabold">What do you want to do?</legend>
            <p className="mt-0.5 text-sm text-[var(--dim)]">Pick one or both — your dashboard is built from this, and you can change it later in settings.</p>
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <label className={`flex cursor-pointer items-start gap-3 rounded-2xl border-2 p-4 ${wantSell ? "border-[var(--accent)] bg-[var(--accent-soft)]" : "border-[var(--border)]"}`}>
                <input type="checkbox" aria-label="I want to sell tickets" className="mt-1 h-5 w-5 shrink-0 accent-[var(--accent)]" checked={wantSell} onChange={(e) => setWantSell(e.target.checked)} />
                <span><span className="font-display block font-extrabold">🎟️ Sell tickets</span><span className="mt-0.5 block text-sm text-[var(--dim)]">List events — paid tickets (Ticketzila takes a cut of sales) or free-entry listings like weddings (prepaid) — promote shows, invite door staff.</span></span>
              </label>
              <label className={`flex cursor-pointer items-start gap-3 rounded-2xl border-2 p-4 ${wantRaise ? "border-[var(--gold)] bg-[var(--gold-soft)]" : "border-[var(--border)]"}`}>
                <input type="checkbox" aria-label="I want to raise funds" className="mt-1 h-5 w-5 shrink-0 accent-[var(--gold)]" checked={wantRaise} onChange={(e) => setWantRaise(e.target.checked)} />
                <span><span className="font-display block font-extrabold">💛 Raise funds + Voting</span><span className="mt-0.5 block text-sm text-[var(--dim)]">Start fundraisers — Share the Raise (5% of donations) or Prepaid in Full (keep 100%) — post updates, track donations and donors, and run voting contests (free votes prepaid by you, or paid votes with a 10% Ticketzila cut).</span></span>
              </label>
            </div>
            {wantSell && wantRaise && <p role="status" className="mt-2 text-sm font-semibold text-[var(--green)]">Both — one account, one dashboard with My events, My fundraisers and My voting contests.</p>}
          </fieldset>
        </>)}
        <label className="mt-4 grid gap-1 text-sm font-medium">Email
          <input {...FIELDS.loginAccount.email} type="email" aria-label="Email address" className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
        </label>
        <label className="mt-3 grid gap-1 text-sm font-medium">PIN (4–6 digits)
          <input {...FIELDS.loginAccount.pin} inputMode="numeric" aria-label="Account PIN" className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="e.g. 2468" />
          <span className="text-xs font-normal text-[var(--dim)]">Test-build sign-in: your PIN is stored hashed, never in plain text. Live Ticketzila will use full email + password / magic-link sign-in.</span>
        </label>
        {mode === "register" && (
          <label className="mt-3 grid gap-1 text-sm font-medium">Payout note (optional)
            <input {...FIELDS.registerAccount.payoutDetails} aria-label="Payout note" className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5" value={payout} onChange={(e) => setPayout(e.target.value)} placeholder="e.g. Barclays ····4821 — never a full account number" />
          </label>
        )}
        {mode === "register" && (
          <div className="mt-5 flex items-start gap-3 rounded-2xl border border-[var(--border)] bg-[var(--surface-alt)]/60 p-4">
            <input id="agree-terms" type="checkbox" aria-label="I agree to the Terms and Conditions" className="mt-0.5 h-5 w-5 shrink-0 cursor-pointer accent-[var(--accent)]" checked={agreedToTerms} onChange={(e) => setAgreedToTerms(e.target.checked)} />
            <span className="text-sm leading-relaxed"><label htmlFor="agree-terms" className="cursor-pointer">I agree to the</label>{" "}
              <button type="button" onClick={onGoTerms} className="font-bold text-[var(--accent)] underline underline-offset-2" aria-label="Read the Ticketzila Terms and Conditions">Terms and Conditions</button>
              . <span className="text-[var(--dim)]">What you've typed so far is kept while you read them.</span>
            </span>
          </div>
        )}
        {error && <p role="alert" className="mt-3 text-sm font-medium text-[var(--accent)]">{error}</p>}
        <button type="submit" disabled={register.isPending || login.isPending || (mode === "register" && !agreedToTerms)} className="btn-accent mt-5 w-full rounded-full py-3.5 font-display text-base font-bold disabled:opacity-50">{register.isPending || login.isPending ? "Please wait…" : mode === "register" ? "Create my account" : "Sign in"}</button>
        {mode === "register" && !agreedToTerms && <p className="mt-2 text-center text-xs text-[var(--dim)]">Tick the box above to create your account.</p>}
      </form>
    </div>
  );
}

function Leaderboards({ onOpenEvent, onOpenCampaign, onOpenContest }: { onOpenEvent: (id: number) => void; onOpenCampaign: (id: number) => void; onOpenContest: (id: number) => void }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  const [prevRanks, setPrevRanks] = useState<Map<string, number>>(new Map());
  const lb = useQuery({
    queryKey: ["leaderboards"],
    queryFn: () => api.getLeaderboards({}),
    refetchInterval: 15_000,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: "always",
  });
  const data = lb.data;
  useEffect(() => {
    if (!data) return;
    const next = new Map<string, number>();
    data.topFundraisers.forEach((f, i) => next.set(`f-${f.campaignId}`, i));
    data.viralEvents.forEach((v, i) => next.set(`v-${v.eventId}`, i));
    // Keep previous ranks one cycle so movement arrows can show, then update.
    const t = setTimeout(() => setPrevRanks(next), 400);
    return () => clearTimeout(t);
  }, [data]);
  const moveFor = (key: string, idx: number) => {
    const prev = prevRanks.get(key);
    if (prev == null || prev === idx) return null;
    return prev > idx ? "up" as const : "down" as const;
  };
  const medals = ["🥇", "🥈", "🥉"];
  const maxFund = data?.topFundraisers[0]?.raisedThisWeekPence ?? 1;
  const maxViral = data?.viralEvents[0]?.score ?? 1;

  return (
    <section aria-label="Live leaderboards" className="mt-10">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="font-display flex items-center gap-2.5 text-[28px] font-extrabold leading-none tracking-tight">
            Leaderboards
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--green-soft)] px-2.5 py-1 text-[11px] font-extrabold uppercase tracking-[0.1em] text-[var(--green)]"><span className="pulse-dot inline-block h-2 w-2 rounded-full bg-emerald-500" aria-hidden /> Live</span>
          </h2>
          <p className="mt-1.5 text-sm text-[var(--dim)]">Updates every 15 seconds as tickets sell, donations land and votes come in — rankings and vote bars move in real time.{data ? ` Last updated ${formatClock(data.asOf)}.` : ""}</p>
        </div>
        <button type="button" onClick={() => lb.refetch()} disabled={lb.isFetching} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold shadow-[var(--shadow-card)] disabled:opacity-60">{lb.isFetching ? "Updating…" : "↻ Update now"}</button>
      </div>

      <div className="mt-4 grid gap-5 lg:grid-cols-2">
        <div className="relative overflow-hidden rounded-[26px] p-5 shadow-[var(--shadow-lift)] sm:p-6" style={{ background: "var(--grad-ink)" }}>
          <div className="motion-orb right-[-30px] top-[-50px] h-40 w-40 bg-[#10b981]/30" aria-hidden />
          <div className="relative text-[var(--on-ink)]">
            <p className="flex items-center gap-2 font-display text-lg font-extrabold">🏆 Highest fund raised this week</p>
            <p className="mt-0.5 text-[13px] text-[var(--on-ink-dim)]">Top fundraisers by money raised in the last 7 days — the board resets as the week rolls on, so new causes can climb it.</p>
            {lb.isPending && <p className="mt-4 text-sm text-[var(--on-ink-dim)]">Loading the board…</p>}
            {data && data.topFundraisers.length === 0 && <p className="mt-4 rounded-2xl border border-white/15 bg-white/[0.06] p-4 text-sm text-[var(--on-ink-dim)]">No donations in the last 7 days yet — the first donation this week takes the #1 spot.</p>}
            <ol className="mt-4 grid gap-2.5">
              {data?.topFundraisers.map((f, i) => {
                const move = moveFor(`f-${f.campaignId}`, i);
                return (
                  <li key={f.campaignId} className="motion-card-in" style={{ animationDelay: `${i * 0.08}s` }}>
                    <button type="button" onClick={() => onOpenCampaign(f.campaignId)} className="w-full rounded-2xl border border-white/12 bg-white/[0.07] p-3.5 text-left backdrop-blur transition hover:bg-white/[0.12]" aria-label={`Open fundraiser ${f.title}, ranked ${i + 1} this week`}>
                      <span className="flex items-center gap-3">
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/10 font-display text-lg" aria-hidden>{medals[i] ?? `#${i + 1}`}</span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-display font-bold leading-tight">{f.title}</span>
                          <span className="block truncate text-xs text-[var(--on-ink-dim)]">by {f.organiserName} · {f.donorsThisWeek} donor{f.donorsThisWeek === 1 ? "" : "s"} this week · {f.pctOfGoal}% of goal</span>
                        </span>
                        {move && <span className={`shrink-0 text-sm font-black ${move === "up" ? "text-emerald-400" : "text-red-400"}`} aria-label={move === "up" ? "Moved up the board" : "Moved down the board"}>{move === "up" ? "▲" : "▼"}</span>}
                        <span className="shrink-0 text-right"><span className="block font-display text-lg font-black text-[var(--gold-bright)]">{money(f.raisedThisWeekPence)}</span><span className="block text-[10px] font-bold uppercase tracking-wide text-[var(--on-ink-dim)]">this week</span></span>
                      </span>
                      <span className="progress-track mt-2.5 block h-2 overflow-hidden rounded-full bg-white/15"><span className="progress-fill block h-full rounded-full" style={{ width: `${Math.max(4, Math.round((f.raisedThisWeekPence / maxFund) * 100))}%` }} /></span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </div>
        </div>

        <div className="card-elev relative overflow-hidden rounded-[26px] p-5 shadow-[var(--shadow-lift)] sm:p-6">
          <div className="motion-orb left-[55%] top-[-60px] h-40 w-40 bg-[#0d9488]/20" aria-hidden />
          <div className="relative">
            <p className="flex items-center gap-2 font-display text-lg font-extrabold">🔥 Viral events — trending now</p>
            <p className="mt-0.5 text-[13px] text-[var(--dim)]">Shows with the most tickets sold this week and the most eyes on them. Sell fast, climb fast.</p>
            {lb.isPending && <p className="mt-4 text-sm text-[var(--dim)]">Loading what's trending…</p>}
            {data && data.viralEvents.length === 0 && <p className="mt-4 rounded-2xl border-2 border-dashed border-[var(--border-strong)] p-4 text-sm text-[var(--dim)]">Nothing is trending yet — views and ticket sales this week put a show on this board.</p>}
            <ol className="mt-4 grid gap-2.5">
              {data?.viralEvents.map((v, i) => {
                const move = moveFor(`v-${v.eventId}`, i);
                return (
                  <li key={v.eventId} className="motion-card-in" style={{ animationDelay: `${i * 0.08}s` }}>
                    <button type="button" onClick={() => onOpenEvent(v.eventId)} className="card-hover w-full rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-3.5 text-left shadow-[var(--shadow-card)]" aria-label={`Open event ${v.title}, trending ${i + 1}`}>
                      <span className="flex items-center gap-3">
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] font-display text-lg" aria-hidden>{medals[i] ?? `#${i + 1}`}</span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-display font-bold leading-tight">{v.title} {v.promoted && <span className="ml-1 rounded-full bg-[var(--accent)] px-2 py-0.5 align-middle text-[10px] font-extrabold uppercase tracking-wide text-white">Promoted</span>}</span>
                          <span className="block truncate text-xs text-[var(--dim)]">{v.venue}, {v.city} · {formatShortDate(v.eventDate)} · {v.viewCount} views</span>
                        </span>
                        {move && <span className={`shrink-0 text-sm font-black ${move === "up" ? "text-emerald-600" : "text-red-500"}`} aria-label={move === "up" ? "Moved up the board" : "Moved down the board"}>{move === "up" ? "▲" : "▼"}</span>}
                        <span className="shrink-0 text-right"><span className="block font-display text-lg font-black text-[var(--accent)]">{v.ticketsThisWeek}</span><span className="block text-[10px] font-bold uppercase tracking-wide text-[var(--dim)]">tickets this week</span></span>
                      </span>
                      <span className="progress-track mt-2.5 block h-2 overflow-hidden rounded-full"><span className="block h-full rounded-full" style={{ width: `${Math.max(4, Math.round((v.score / maxViral) * 100))}%`, background: "var(--grad-accent)" }} /></span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </div>
        </div>
      </div>

      {/* Live voting: ongoing contests with a numeric counter in front of
          every contestant and a bar that moves as votes land (the board
          polls every 15 seconds and the bars animate to their new width). */}
      <div className="relative mt-5 overflow-hidden rounded-[26px] p-5 shadow-[var(--shadow-lift)] sm:p-6" style={{ background: "var(--grad-ink)" }}>
        <div className="motion-orb right-[-40px] top-[-60px] h-44 w-44 bg-[#178a52]/30" aria-hidden />
        <div className="relative text-[var(--on-ink)]">
          <div className="flex flex-wrap items-center gap-2.5">
            <p className="font-display text-lg font-extrabold">🗳️ Live voting — happening now</p>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-extrabold uppercase tracking-[0.1em]"><span className="pulse-dot inline-block h-2 w-2 rounded-full bg-emerald-400" aria-hidden /> Live</span>
          </div>
          <p className="mt-0.5 text-[13px] text-[var(--on-ink-dim)]">Contests open right now. The number in front of each contestant is their live vote count — watch the bars move as votes come in. Tap a contest to vote.</p>
          {lb.isPending && <p className="mt-4 text-sm text-[var(--on-ink-dim)]">Loading live contests…</p>}
          {data && data.liveContests.length === 0 && <p className="mt-4 rounded-2xl border border-white/15 bg-white/[0.06] p-4 text-sm text-[var(--on-ink-dim)]">No contest is open this minute — when an organiser's voting window opens, it appears here live with its counters running.</p>}
          <div className="mt-4 grid gap-4 lg:grid-cols-3">
            {data?.liveContests.map((c) => {
              const leaderVotes = c.contestants[0]?.votes ?? 0;
              return (
                <article key={c.contestId} className="motion-card-in rounded-2xl border border-white/12 bg-white/[0.07] p-4 backdrop-blur">
                  <button type="button" onClick={() => onOpenContest(c.contestId)} className="block w-full text-left" aria-label={`Open live contest ${c.title} and vote`}>
                    <span className="flex items-start justify-between gap-2">
                      <span className="font-display text-base font-extrabold leading-tight">{c.title}</span>
                      <span className="shrink-0 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[11px] font-extrabold text-emerald-300">{timeLeft(c.closesAt, nowMs)}</span>
                    </span>
                    <span className="mt-0.5 block text-xs text-[var(--on-ink-dim)]">{c.category} · by {c.organiserName} · {c.totalVotes} vote{c.totalVotes === 1 ? "" : "s"} so far</span>
                    <span className={`mt-1.5 inline-block rounded-full px-2.5 py-0.5 text-[11px] font-extrabold uppercase tracking-wide ${c.voteType === "paid" ? "bg-[var(--gold)] text-[#1b140e]" : "bg-emerald-500/25 text-emerald-200"}`}>{c.voteType === "paid" ? `Paid vote · ${money(c.votePricePence)} per vote` : "Free vote"}</span>
                  </button>
                  <ol className="mt-3 grid gap-2.5">
                    {c.contestants.slice(0, 5).map((ct, i) => (
                      <li key={ct.id}>
                        <div className="flex items-baseline gap-2.5">
                          <span className="font-display w-12 shrink-0 text-right text-lg font-black tabular-nums text-[var(--gold-bright)]" aria-label={`${ct.votes} votes`}>{ct.votes}</span>
                          <span className="min-w-0 flex-1 truncate text-sm font-bold">{i === 0 && c.totalVotes > 0 ? "👑 " : ""}{ct.name}</span>
                          <span className="shrink-0 text-xs font-bold text-[var(--on-ink-dim)]">{ct.pct}%</span>
                        </div>
                        <div className="progress-track ml-[58px] mt-1 h-2 overflow-hidden rounded-full bg-white/15" role="progressbar" aria-valuenow={Math.round(ct.pct)} aria-valuemin={0} aria-valuemax={100} aria-label={`${ct.name} share of votes`}>
                          <span className="block h-full rounded-full" style={{ width: `${leaderVotes > 0 ? Math.max(3, Math.round((ct.votes / leaderVotes) * 100)) : 0}%`, background: "linear-gradient(90deg,#4cc084,#178a52)", transition: "width 0.8s cubic-bezier(0.22,1,0.36,1)" }} />
                        </div>
                      </li>
                    ))}
                  </ol>
                  <button type="button" onClick={() => onOpenContest(c.contestId)} className="btn-accent mt-3.5 w-full rounded-full px-4 py-2 text-sm font-bold" aria-label={`Vote now in ${c.title}`}>Vote now</button>
                </article>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}

// Time-of-day greeting for the home masthead. Deliberately name-free —
// the greeting never carries a personal name.
function timeGreeting(): string {
  const h = new Date().getHours();
  if (h < 5) return "Up late";
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

// Scroll-reveal wrapper (90/100 redesign): fades/rises content in when it
// enters the viewport. Honours prefers-reduced-motion via CSS.
function Reveal({ children, variant = "", delay = 0, className = "" }: { children: ReactNode; variant?: "" | "l" | "r"; delay?: number; className?: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { setSeen(true); io.disconnect(); } }, { threshold: 0.12 });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return <div ref={ref} className={`tz-reveal${variant ? `-${variant}` : ""} ${seen ? "in" : ""} ${className}`} style={{ transitionDelay: `${delay}ms` }}>{children}</div>;
}
function SectionHead({ eyebrow, title, action }: { eyebrow: string; title: ReactNode; action?: ReactNode }) {
  return (
    <Reveal>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="tz-eyebrow">{eyebrow}</p>
          <h2 className="font-display mt-2 text-[34px] font-extrabold leading-[0.98] tracking-tight sm:text-[44px]">{title}</h2>
        </div>
        {action}
      </div>
    </Reveal>
  );
}

// The home page masthead: a full-bleed cinematic festival-at-sunset photo
// carrying a large time-of-day greeting, the "What do you want to do
// today?" prompt with frosted-glass pill chips (the three sections plus
// the event categories), and frosted-glass spotlight cards on the right —
// the featured show and a live contest or top fundraiser — each with a
// white pill action button. Ticketzila's own sections all continue below it
// unchanged; this is the polished front door, not a new layout.
function HomeWelcome({
  hero,
  topCampaign,
  liveContest,
  category,
  onPickCategory,
  onOpen,
  onOpenCampaign,
  onOpenContest,
  onGoTab,
}: {
  hero: EventItem | undefined;
  topCampaign: CampaignItem | undefined;
  liveContest: ContestItem | undefined;
  category: string;
  onPickCategory: (c: string) => void;
  onOpen: (id: number) => void;
  onOpenCampaign: (id: number) => void;
  onOpenContest: (id: number) => void;
  onGoTab: (t: Tab) => void;
}) {
  const campaignPct = topCampaign && topCampaign.goalPence > 0
    ? Math.min(100, Math.round((topCampaign.raisedPence / topCampaign.goalPence) * 100))
    : 0;

  return (
    <section aria-label="Welcome to Ticketzila" className="tz-grain relative mt-5 overflow-hidden rounded-[32px] shadow-[var(--shadow-lift)] ring-1 ring-black/20">
      <img
        src={heroStadiumImg}
        alt="A stadium crowd at an Afrobeats concert under emerald lasers and gold confetti"
        className="motion-hero-img absolute inset-0 h-full w-full object-cover"
      />
      <div className="hero-shade-cine absolute inset-0" aria-hidden />
      <div className="motion-beam left-[38%]" aria-hidden />
      <div className="motion-beam motion-beam-alt right-[30%]" aria-hidden />

      <div className="relative grid gap-8 p-6 text-white sm:p-10 lg:min-h-[580px] lg:grid-cols-[minmax(0,1fr)_330px] lg:gap-10">
        {/* Greeting + what-do-you-want chips */}
        <div className="flex flex-col justify-center py-4 lg:py-10">
          <span className="motion-reveal flex h-12 w-12 items-center justify-center rounded-full border border-white/30 bg-white/15 shadow-[inset_0_1px_0_rgba(255,255,255,0.3)] backdrop-blur" aria-hidden>
            <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 9V7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a2.5 2.5 0 0 0 0 5v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2.5 2.5 0 0 0 0-5Z" /><path d="M13 5v2M13 11v2M13 17v2" strokeDasharray="1 3" /></svg>
          </span>
          <h1 className="motion-reveal motion-reveal-1 font-display mt-5 text-[42px] font-extrabold leading-[1.02] tracking-tight [text-shadow:0_2px_30px_rgba(5,4,10,0.45)] sm:text-[64px] lg:text-[72px]">
            Every seat.<br />Every cause.<br /><span className="font-serif-i tz-grad-text pr-2">Every vote.</span>
          </h1>
          <p className="motion-reveal motion-reveal-2 mt-4 max-w-lg text-lg font-medium leading-relaxed text-white/80">
            {timeGreeting()} — tickets, fundraising and live voting in one
            place, from a 50-cap room to a 50,000-seat stadium. Promoters
            keep more of every sale.
          </p>
          <div className="motion-reveal motion-reveal-3 mt-5 flex max-w-xl flex-wrap gap-2" role="group" aria-label="Jump to a section or category">
            <button type="button" onClick={() => onPickCategory("")} className="glass-chip rounded-full px-4.5 py-2.5 text-sm font-bold" aria-label="Browse tickets — go to upcoming events">
              Tickets
            </button>
            <button type="button" onClick={() => onGoTab("fundraisers")} className="glass-chip rounded-full px-4.5 py-2.5 text-sm font-bold" aria-label="Go to Fundraising">
              Fundraising
            </button>
            <button type="button" onClick={() => onGoTab("voting")} className="glass-chip rounded-full px-4.5 py-2.5 text-sm font-bold" aria-label="Go to Voting">
              Voting
            </button>
            <button type="button" onClick={() => onGoTab("tickets")} className="glass-chip rounded-full px-4.5 py-2.5 text-sm font-bold" aria-label="Go to My tickets">
              My tickets
            </button>
            {EVENT_CATEGORIES.map((c) => (
              <button
                key={c}
                type="button"
                aria-pressed={category === c}
                aria-label={`Show ${c} events`}
                onClick={() => onPickCategory(c)}
                className={`glass-chip rounded-full px-4.5 py-2.5 text-sm font-bold ${category === c ? "glass-chip-on" : ""}`}
              >
                {c}
              </button>
            ))}
          </div>
          <dl className="motion-reveal motion-reveal-4 mt-8 grid max-w-xl grid-cols-3 gap-4 border-t border-white/20 pt-5">
            {[
              { k: "2%", v: "ticket fee — keep 98%" },
              { k: "QR", v: "door check-in included" },
              { k: "Live", v: "votes & leaderboards" },
            ].map((x) => (
              <div key={x.v}>
                <dt className="sr-only">{x.v}</dt>
                <dd className="font-display text-3xl font-extrabold leading-none">{x.k}</dd>
                <dd className="mt-1 text-[12px] font-semibold leading-snug text-white/70">{x.v}</dd>
              </div>
            ))}
          </dl>
        </div>

        {/* Frosted-glass spotlight cards */}
        <div className="flex flex-col justify-center gap-4">
          {hero && (
            <article className="glass-card motion-reveal motion-reveal-2 rounded-[22px] p-4" aria-label={`Featured show: ${hero.title}`}>
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-white/20 px-2.5 py-1 text-[10px] font-extrabold uppercase tracking-[0.12em]">
                  <EqualizerBars />
                  Featured show
                </span>
                <span className="rounded-full bg-black/25 px-2.5 py-1 text-[10px] font-bold uppercase tracking-[0.12em]">{hero.category}</span>
                {hero.listingType === "publicity" && (
                  <span className="rounded-full bg-black/25 px-2.5 py-1 text-[10px] font-bold uppercase tracking-[0.12em]">Free entry</span>
                )}
              </div>
              <div className="mt-3 flex items-start gap-3">
                <ListingImage imageKey={hero.imageKey || "concert"} title={hero.title} className="h-16 w-16 shrink-0 rounded-2xl object-cover ring-1 ring-white/30" />
                <div className="min-w-0">
                  <h2 className="font-display text-xl font-extrabold leading-tight tracking-tight">{hero.title}</h2>
                  <p className="mt-0.5 text-[13px] font-medium leading-snug text-white/80">
                    {formatEventDate(hero.eventDate, hero.eventTime)} · {hero.venue}, {hero.city}
                    {hero.fromPricePence != null && <> · from <span className="font-bold text-[var(--gold-bright)]">{money(hero.fromPricePence)}</span></>}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onOpen(hero.id)}
                className="btn-white mt-3.5 w-full rounded-full px-5 py-2.5 font-display text-sm font-bold"
                aria-label={hero.listingType === "publicity" ? `See the details for ${hero.title}` : `Get tickets for ${hero.title}`}
              >
                {hero.listingType === "publicity" ? "See the details" : "Get tickets"}
              </button>
            </article>
          )}

          {liveContest ? (
            <article className="glass-card motion-reveal motion-reveal-3 rounded-[22px] p-4" aria-label={`Live voting contest: ${liveContest.title}`}>
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-400/25 px-2.5 py-1 text-[10px] font-extrabold uppercase tracking-[0.12em] text-emerald-100">
                  <span className="pulse-dot inline-block h-1.5 w-1.5 rounded-full bg-emerald-300" aria-hidden />
                  Live voting
                </span>
                <span className="rounded-full bg-black/25 px-2.5 py-1 text-[10px] font-bold uppercase tracking-[0.12em]">{liveContest.category}</span>
              </div>
              <h2 className="font-display mt-3 text-xl font-extrabold leading-tight tracking-tight">{liveContest.title}</h2>
              <p className="mt-0.5 text-[13px] font-medium leading-snug text-white/80">
                {liveContest.totalVotes} vote{liveContest.totalVotes === 1 ? "" : "s"} so far · {liveContest.voteType === "paid" ? `${money(liveContest.votePricePence)} per vote` : "Free to vote"} · by {liveContest.organiserName}
              </p>
              <button
                type="button"
                onClick={() => onOpenContest(liveContest.id)}
                className="btn-white mt-3.5 w-full rounded-full px-5 py-2.5 font-display text-sm font-bold"
                aria-label={`Vote now in ${liveContest.title}`}
              >
                Vote now
              </button>
            </article>
          ) : topCampaign ? (
            <article className="glass-card motion-reveal motion-reveal-3 rounded-[22px] p-4" aria-label={`Top fundraiser: ${topCampaign.title}`}>
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-white/20 px-2.5 py-1 text-[10px] font-extrabold uppercase tracking-[0.12em]">
                  Top fundraiser
                </span>
                <span className="rounded-full bg-black/25 px-2.5 py-1 text-[10px] font-bold uppercase tracking-[0.12em]">{topCampaign.category}</span>
              </div>
              <div className="mt-3 flex items-start gap-3">
                <ListingImage imageKey={topCampaign.imageKey} title={topCampaign.title} className="h-16 w-16 shrink-0 rounded-2xl object-cover ring-1 ring-white/30" />
                <div className="min-w-0">
                  <h2 className="font-display text-xl font-extrabold leading-tight tracking-tight">{topCampaign.title}</h2>
                  <p className="mt-0.5 text-[13px] font-medium leading-snug text-white/80">{topCampaign.causeLine}</p>
                </div>
              </div>
              <div className="mt-3 h-2 overflow-hidden rounded-full bg-white/20" role="progressbar" aria-valuenow={campaignPct} aria-valuemin={0} aria-valuemax={100} aria-label={`${campaignPct}% of goal raised`}>
                <span className="progress-fill block h-full rounded-full" style={{ width: `${Math.max(campaignPct, topCampaign.raisedPence > 0 ? 3 : 0)}%` }} />
              </div>
              <p className="mt-1.5 text-[13px] font-semibold text-white/85">{money(topCampaign.raisedPence)} raised of {money(topCampaign.goalPence)} goal</p>
              <button
                type="button"
                onClick={() => onOpenCampaign(topCampaign.id)}
                className="btn-white mt-3 w-full rounded-full px-5 py-2.5 font-display text-sm font-bold"
                aria-label={`Donate to ${topCampaign.title}`}
              >
                Donate
              </button>
            </article>
          ) : null}

          <LocateEvent onOpen={onOpen} className="motion-reveal motion-reveal-4 hidden lg:block" />
        </div>
      </div>
    </section>
  );
}

// ---------- Home page ----------
//
// Short and clean, like a standard site: the masthead, one featured show,
// three "explore" cards, and a small preview of each section (3 items)
// with a "See all" that loads the full page. Everything else lives on its
// own page behind a click — leaderboards, the full event list, fundraisers
// and voting are NOT stacked here any more.
function HomePage({ onOpen, onOpenCampaign, onOpenContest, onGoTab, onPickCategory }: { onOpen: (id: number) => void; onOpenCampaign: (id: number) => void; onOpenContest: (id: number) => void; onGoTab: (t: Tab) => void; onPickCategory: (c: string) => void }) {
  const [category, setCategory] = useState("");
  const railRef = useRef<HTMLDivElement | null>(null);
  const eventsQ = useQuery({
    queryKey: ["events", { query: "", category: "" }],
    queryFn: () => api.listEvents({ query: "", category: "" }),
  });
  const campaignsQ = useQuery({
    queryKey: ["campaigns", { query: "", category: "" }],
    queryFn: () => api.listCampaigns({ query: "", category: "" }),
  });
  const contestsQ = useQuery({
    queryKey: ["contests", { query: "", category: "" }],
    queryFn: () => api.listContests({ query: "", category: "" }),
  });
  const allEvents = eventsQ.data?.events ?? [];
  const hero = allEvents.find((e) => e.promoted) ?? allEvents[0];
  const topCampaign = [...(campaignsQ.data?.campaigns ?? [])].sort((a, b) => b.raisedPence - a.raisedPence)[0];
  const liveContest = contestsQ.data?.contests.find((c) => c.status === "open");
  const trending = [...allEvents].sort((a, b) => (b.viewCount ?? 0) + b.ticketsSold * 3 - ((a.viewCount ?? 0) + a.ticketsSold * 3)).slice(0, 8);
  const previewEvents = allEvents.slice(0, 6);
  const previewCampaigns = [...(campaignsQ.data?.campaigns ?? [])].sort((a, b) => b.raisedPence - a.raisedPence).slice(0, 3);
  const previewContests = (contestsQ.data?.contests ?? []).filter((c) => c.status === "open").slice(0, 3);
  const totalRaised = (campaignsQ.data?.campaigns ?? []).reduce((n, c) => n + c.raisedPence, 0);
  const totalVotes = (contestsQ.data?.contests ?? []).reduce((n, c) => n + c.totalVotes, 0);
  const scrollRail = (dir: 1 | -1) => railRef.current?.scrollBy({ left: dir * 360, behavior: "smooth" });

  return (
    <div>
      <HomeWelcome
        hero={hero}
        topCampaign={topCampaign}
        liveContest={liveContest}
        category={category}
        onPickCategory={(c) => { setCategory(c); onPickCategory(c); }}
        onOpen={onOpen}
        onOpenCampaign={onOpenCampaign}
        onOpenContest={onOpenContest}
        onGoTab={onGoTab}
      />

      {/* Giant editorial marquee */}
      <div className="tz-marquee-big mt-10 select-none" aria-hidden>
        <div className="tz-marquee-big-track font-display text-[64px] font-extrabold uppercase leading-none tracking-tight sm:text-[92px]">
          {[0, 1].map((r) => (
            <span key={r} className="flex shrink-0 items-center">
              <span className="px-4">Tickets</span><span className="text-[var(--accent)]">✦</span>
              <span className="tz-outline-text px-4">Fundraising</span><span className="text-[var(--gold)]">✦</span>
              <span className="px-4">Voting</span><span className="text-[var(--accent)]">✦</span>
              <span className="font-serif-i px-4 normal-case">live</span><span className="text-[var(--gold)]">✦</span>
            </span>
          ))}
        </div>
      </div>

      {/* Live pulse strip — real numbers from the platform right now */}
      <Reveal className="mt-8">
        <section aria-label="Ticketzila live pulse" className="tz-glass-dark tz-grain relative overflow-hidden rounded-[26px] p-5 text-white sm:p-7" style={{ background: "linear-gradient(120deg,#06231d,#0b3d33 55%,#123524)" }}>
          <div className="relative flex flex-wrap items-center gap-x-10 gap-y-5">
            <p className="flex items-center gap-2.5 font-display text-lg font-extrabold">
              <span className="tz-live-dot inline-block h-2.5 w-2.5 rounded-full bg-emerald-300" aria-hidden />
              Live on Ticketzila
            </p>
            {[
              { k: String(allEvents.length), v: "events listed" },
              { k: money(totalRaised), v: "raised for causes" },
              { k: totalVotes.toLocaleString("en-GB"), v: "votes cast" },
              { k: String(previewContests.length), v: "contests open now" },
            ].map((x) => (
              <div key={x.v}>
                <p className="font-display text-[28px] font-extrabold leading-none">{x.k}</p>
                <p className="mt-1 text-[12px] font-semibold uppercase tracking-[0.12em] text-white/60">{x.v}</p>
              </div>
            ))}
            <button type="button" onClick={() => onGoTab("leaderboards")} className="btn-white ml-auto rounded-full px-5 py-2.5 font-display text-sm font-bold">
              See leaderboards →
            </button>
          </div>
        </section>
      </Reveal>

      {/* Trending rail */}
      {trending.length > 0 && (
        <section aria-label="Trending events" className="mt-16">
          <SectionHead
            eyebrow="Trending now"
            title={<>Everyone's <span className="font-serif-i text-[var(--accent)]">going</span></>}
            action={(
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => scrollRail(-1)} aria-label="Scroll trending events back" className="chip-btn flex h-10 w-10 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] font-bold shadow-[var(--shadow-card)]">←</button>
                <button type="button" onClick={() => scrollRail(1)} aria-label="Scroll trending events forward" className="chip-btn flex h-10 w-10 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] font-bold shadow-[var(--shadow-card)]">→</button>
                <button type="button" onClick={() => onGoTab("events")} className="ml-1 text-sm font-bold text-[var(--accent)]">See all events →</button>
              </div>
            )}
          />
          <Reveal delay={120}>
            <div ref={railRef} className="tz-rail -mx-4 mt-6 px-4">
              {trending.map((event, i) => (
                <div key={event.id} className="w-[82vw] max-w-[380px] shrink-0 sm:w-[360px]">
                  <EventCard event={event} index={i} onOpen={onOpen} />
                </div>
              ))}
            </div>
          </Reveal>
        </section>
      )}
      {eventsQ.isPending && <ListSkeleton />}

      {/* Category worlds — image tiles */}
      <section aria-label="Browse by world" className="mt-20">
        <SectionHead eyebrow="Pick your world" title={<>What are you <span className="font-serif-i text-[var(--accent)]">in the mood</span> for?</>} />
        <div className="mt-7 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[
            { label: "Concerts", img: heroStadiumImg, alt: "Stadium concert crowd under emerald lasers", run: () => onPickCategory("Concerts") },
            { label: "Community", img: gospelChoirImg, alt: "Gospel choir concert in a modern church auditorium", run: () => onPickCategory("Community") },
            { label: "Comedy", img: comedyNightImg, alt: "Comedy night in an intimate theatre", run: () => onPickCategory("Comedy") },
            { label: "Fundraisers", img: galaImg, alt: "Community fundraising gala dinner", run: () => onGoTab("fundraisers") },
          ].map((t, i) => (
            <Reveal key={t.label} delay={i * 90} variant={i % 2 ? "r" : "l"}>
              <button type="button" onClick={t.run} className="tz-tile block h-64 w-full text-left shadow-[var(--shadow-lift)] sm:h-80" aria-label={`Browse ${t.label}`}>
                <img src={t.img} alt={t.alt} loading="lazy" className="absolute inset-0 h-full w-full object-cover" />
                <span className="tz-tile-body inset-x-0 bottom-0 p-5 text-white">
                  <span className="font-display block text-[28px] font-extrabold leading-none tracking-tight">{t.label}</span>
                  <span className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-white/15 px-3 py-1 text-[12px] font-bold backdrop-blur">Explore <span aria-hidden>→</span></span>
                </span>
              </button>
            </Reveal>
          ))}
        </div>
      </section>

      {/* Upcoming grid */}
      {previewEvents.length > 0 && (
        <section aria-label="Upcoming events preview" className="mt-20">
          <SectionHead
            eyebrow="On sale & free entry"
            title={<>Upcoming <span className="font-serif-i text-[var(--accent)]">events</span></>}
            action={<button type="button" onClick={() => onGoTab("events")} className="text-sm font-bold text-[var(--accent)]">See all events →</button>}
          />
          <div className="mt-7 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {previewEvents.map((event, i) => (
              <Reveal key={event.id} delay={(i % 3) * 90}>
                <EventCard event={event} index={i} onOpen={onOpen} />
              </Reveal>
            ))}
          </div>
        </section>
      )}

      {/* Fundraisers */}
      {previewCampaigns.length > 0 && (
        <section aria-label="Top fundraisers preview" className="mt-20">
          <SectionHead
            eyebrow="Causes moving people"
            title={<>Top <span className="font-serif-i text-[var(--accent)]">fundraisers</span></>}
            action={<button type="button" onClick={() => onGoTab("fundraisers")} className="text-sm font-bold text-[var(--accent)]">See all fundraisers →</button>}
          />
          <div className="mt-7 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {previewCampaigns.map((campaign, i) => (
              <Reveal key={campaign.id} delay={i * 90}>
                <CampaignCard campaign={campaign} onOpen={onOpenCampaign} />
              </Reveal>
            ))}
          </div>
        </section>
      )}

      {/* Live voting */}
      {previewContests.length > 0 && (
        <section aria-label="Live voting preview" className="mt-20">
          <SectionHead
            eyebrow="Counters moving now"
            title={<>Live <span className="font-serif-i text-[var(--accent)]">voting</span></>}
            action={<button type="button" onClick={() => onGoTab("voting")} className="text-sm font-bold text-[var(--accent)]">See all contests →</button>}
          />
          <div className="mt-7 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {previewContests.map((contest, i) => (
              <Reveal key={contest.id} delay={i * 90}>
                <ContestCard contest={contest} onOpen={onOpenContest} />
              </Reveal>
            ))}
          </div>
        </section>
      )}

      {/* For promoters — how it works */}
      <section aria-label="How Ticketzila works for promoters and organisers" className="tz-grain relative mt-24 overflow-hidden rounded-[32px] text-white shadow-[var(--shadow-lift)]" style={{ background: "linear-gradient(140deg,#071a15,#0b3d33 60%,#0f2e1f)" }}>
        <img src={gospelChoirImg} alt="" aria-hidden loading="lazy" className="absolute inset-0 h-full w-full object-cover opacity-25" />
        <div className="absolute inset-0" style={{ background: "linear-gradient(100deg,rgba(4,20,16,.94) 30%,rgba(4,20,16,.55))" }} aria-hidden />
        <div className="relative grid gap-10 p-6 sm:p-12 lg:grid-cols-[1.05fr_1fr]">
          <Reveal variant="l">
            <p className="tz-eyebrow !text-emerald-300">For promoters & organisers</p>
            <h2 className="font-display mt-3 text-[40px] font-extrabold leading-[0.98] tracking-tight sm:text-[56px]">
              Sell the show.<br />Keep <span className="font-serif-i tz-grad-text pr-2">98%.</span>
            </h2>
            <p className="mt-4 max-w-md text-base leading-relaxed text-white/75">
              List in minutes, sell with QR tickets, scan at the door with
              your own door staff, and watch sales, donations and votes move
              live in one dashboard. No upfront cost to start.
            </p>
            <div className="mt-7 flex flex-wrap gap-2.5">
              <button type="button" onClick={() => onGoTab("account")} className="btn-white rounded-full px-6 py-3 font-display text-sm font-bold">Start selling — it's free</button>
              <button type="button" onClick={() => onGoTab("dashboard")} className="glass-chip rounded-full px-6 py-3 font-display text-sm font-bold">See the dashboard</button>
            </div>
          </Reveal>
          <div className="grid content-center gap-3">
            {[
              { n: "01", t: "List it", b: "Tickets, a fundraiser or a voting contest — photos, tiers, venue map and weather included." },
              { n: "02", t: "Share it", b: "One link for WhatsApp, Instagram and posters. Promote for a bigger spotlight, always labelled." },
              { n: "03", t: "Run the night", b: "QR check-in with locked door-staff codes, live counters, and a dashboard that shows what you keep." },
            ].map((s, i) => (
              <Reveal key={s.n} variant="r" delay={i * 110}>
                <div className="glass-card flex gap-4 rounded-[22px] p-5">
                  <span className="font-display text-2xl font-extrabold text-emerald-300">{s.n}</span>
                  <span>
                    <span className="font-display block text-lg font-extrabold leading-tight">{s.t}</span>
                    <span className="mt-1 block text-sm leading-relaxed text-white/70">{s.b}</span>
                  </span>
                </div>
              </Reveal>
            ))}
          </div>
        </div>
      </section>

      {/* Pricing — two ways to list */}
      <section aria-label="Ticketzila pricing" className="mt-24">
        <SectionHead eyebrow="Honest pricing" title={<>Two ways to list. <span className="font-serif-i text-[var(--accent)]">No surprises.</span></>} />
        <div className="mt-8 grid gap-5 lg:grid-cols-2">
          <Reveal variant="l">
            <article className="card-elev card-hover h-full rounded-[28px] p-7 sm:p-9">
              <p className="tz-eyebrow">Pay as you earn</p>
              <p className="font-display mt-3 text-[56px] font-extrabold leading-none tracking-tight">2%<span className="ml-2 align-middle text-base font-bold text-[var(--dim)]">of ticket sales</span></p>
              <ul className="mt-6 grid gap-2.5 text-[15px] leading-relaxed text-[var(--dim)]">
                <li>✓ Nothing upfront — list free, pay only when you sell</li>
                <li>✓ Promoted spotlight: 3% total, never 2% + 3%</li>
                <li>✓ Fundraisers: 5% of donations · Paid votes: 10%</li>
                <li>✓ QR tickets, door staff, dashboard & leaderboards included</li>
              </ul>
              <button type="button" onClick={() => onGoTab("account")} className="btn-accent mt-7 rounded-full px-6 py-3 font-display text-sm font-bold">Start with Pay As You Earn</button>
            </article>
          </Reveal>
          <Reveal variant="r" delay={120}>
            <article className="relative h-full overflow-hidden rounded-[28px] p-7 text-white shadow-[var(--shadow-lift)] sm:p-9" style={{ background: "linear-gradient(140deg,#0b3d33,#071a15)" }}>
              <p className="tz-eyebrow !text-emerald-300">Prepay & keep it all</p>
              <p className="font-display mt-3 text-[56px] font-extrabold leading-none tracking-tight">100%<span className="ml-2 align-middle text-base font-bold text-white/60">yours to keep</span></p>
              <ul className="mt-6 grid gap-2.5 text-[15px] leading-relaxed text-white/75">
                <li>✓ Free-entry listings from £15 one-off</li>
                <li>✓ Fundraisers & free votes from £10 one-off</li>
                <li>✓ Weddings, church services, open days, community awards</li>
                <li>✓ Every donation and vote stays with your cause</li>
              </ul>
              <button type="button" onClick={() => onGoTab("faq")} className="btn-white mt-7 rounded-full px-6 py-3 font-display text-sm font-bold">Compare the plans</button>
            </article>
          </Reveal>
        </div>
        <p className="mt-4 text-center text-[13px] font-medium text-[var(--dim)]">Ticketzila is in test mode — checkout is a demo and no real payment is taken yet.</p>
      </section>

      {/* Moments / social proof scenarios */}
      <section aria-label="Made for moments like these" className="mt-24">
        <SectionHead eyebrow="Made for moments" title={<>From back rooms to <span className="font-serif-i text-[var(--accent)]">stadiums</span></>} />
        <div className="mt-8 grid gap-5 md:grid-cols-3">
          {[
            { img: comedyNightImg, alt: "Comedy night audience laughing", q: "A 50-cap comedy night that sells out by Thursday — QR codes at the door, no spreadsheet, no queue chaos.", who: "The intimate gig" },
            { img: gospelChoirImg, alt: "Gospel choir in full voice", q: "A church concert and community awards night — free-entry listing, live voting, results on the big screen.", who: "The community night" },
            { img: galaImg, alt: "Fundraising gala guests celebrating", q: "A gala raising real money — progress bar climbing through dinner, donors receipted before dessert.", who: "The big cause" },
          ].map((m, i) => (
            <Reveal key={m.who} delay={i * 100}>
              <article className="card-elev card-hover overflow-hidden rounded-[26px]">
                <div className="relative h-48 overflow-hidden">
                  <img src={m.img} alt={m.alt} loading="lazy" className="card-img h-full w-full object-cover" />
                  <span className="absolute bottom-3 left-3 rounded-full bg-black/55 px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.12em] text-white backdrop-blur">{m.who}</span>
                </div>
                <p className="p-6 text-[16px] font-medium leading-relaxed">“{m.q}”</p>
              </article>
            </Reveal>
          ))}
        </div>
      </section>

      {/* Final CTA */}
      <Reveal className="mt-24">
        <section aria-label="Start on Ticketzila" className="tz-grain relative overflow-hidden rounded-[32px] text-center text-white shadow-[var(--shadow-lift)]">
          <img src={heroStadiumImg} alt="" aria-hidden loading="lazy" className="absolute inset-0 h-full w-full object-cover" />
          <div className="absolute inset-0" style={{ background: "linear-gradient(to top,rgba(4,16,12,.94),rgba(4,16,12,.45) 60%,rgba(4,16,12,.25))" }} aria-hidden />
          <div className="relative px-6 py-16 sm:py-24">
            <p className="tz-eyebrow !text-emerald-300">Your crowd is waiting</p>
            <h2 className="font-display mx-auto mt-4 max-w-3xl text-[44px] font-extrabold leading-[0.98] tracking-tight sm:text-[68px]">
              Put your night <span className="font-serif-i tz-grad-text pr-2">on sale</span> today.
            </h2>
            <div className="mt-8 flex flex-wrap justify-center gap-2.5">
              <button type="button" onClick={() => onGoTab("account")} className="btn-white rounded-full px-7 py-3.5 font-display text-base font-bold">Sell tickets</button>
              <button type="button" onClick={() => onGoTab("fundraisers")} className="glass-chip rounded-full px-7 py-3.5 font-display text-base font-bold">Start a fundraiser</button>
              <button type="button" onClick={() => onGoTab("voting")} className="glass-chip rounded-full px-7 py-3.5 font-display text-base font-bold">Run a vote</button>
            </div>
          </div>
        </section>
      </Reveal>

      <section aria-label="Locate event — check any ticket" className="mt-14">
        <LocateEvent onOpen={onOpen} className="mx-auto w-full max-w-md shadow-[var(--shadow-lift)] ring-1 ring-[var(--border)]" />
      </section>
    </div>
  );
}

function EventsHome({ onOpen, category, onPickCategory }: { onOpen: (id: number) => void; category: string; onPickCategory: (c: string) => void }) {
  const [query, setQuery] = useState("");
  // Visitor filter only: do I need a ticket, or is it free entry? It says
  // nothing about how the listing was paid for — that is between the
  // organiser and Ticketzila.
  const [typeFilter, setTypeFilter] = useState<"all" | "ticketed" | "publicity">("all");
  const [visible, setVisible] = useState(9);
  const events = useQuery({
    queryKey: ["events", { query, category }],
    queryFn: () => api.listEvents({ query, category }),
  });
  useEffect(() => { setVisible(9); }, [query, category, typeFilter]);
  const list = events.data?.events ?? [];
  const promotedList = list.filter((e) => e.promoted).slice(0, 2);
  const filtered = list.filter((e) =>
    typeFilter === "all" ? true : typeFilter === "ticketed" ? e.listingType !== "publicity" : e.listingType === "publicity",
  );
  const shown = filtered.slice(0, visible);

  return (
    <div>
      <section className="tz-grain relative mt-5 overflow-hidden rounded-[30px] text-white shadow-[var(--shadow-lift)]">
        <img src={heroStadiumImg} alt="" aria-hidden className="motion-hero-img absolute inset-0 h-full w-full object-cover" />
        <div className="absolute inset-0" style={{ background: "linear-gradient(96deg,rgba(4,16,12,.92) 25%,rgba(4,16,12,.35))" }} aria-hidden />
        <div className="relative p-6 sm:p-12">
          <p className="tz-eyebrow !text-emerald-300">Events</p>
          <h1 className="font-display mt-3 max-w-2xl text-[44px] font-extrabold leading-[0.95] tracking-tight sm:text-[64px]">Find your <span className="font-serif-i tz-grad-text pr-2">night.</span></h1>
          <p className="mt-3 max-w-xl text-base leading-relaxed text-white/75">Shows of every size — intimate gigs to stadium nights — listed by the promoters themselves.</p>
        </div>
      </section>

      <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-end">
        <label className="relative sm:ml-auto">
          <span className="sr-only">Search events</span>
          <svg className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-[var(--dim)]" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
          <input
            {...FIELDS.listEvents.query}
            aria-label="Search events"
            className="field w-full rounded-full border border-[var(--border)] bg-[var(--surface)] py-2.5 pl-10 pr-4 shadow-[var(--shadow-card)] sm:w-80"
            placeholder="Search shows, venues, cities…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>

      <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label="Event categories">
        {["", ...EVENT_CATEGORIES].map((c) => (
          <button
            key={c || "all"}
            type="button"
            aria-pressed={category === c}
            onClick={() => onPickCategory(c)}
            className={`chip-btn rounded-full px-4 py-2 text-sm font-semibold ${
              category === c
                ? "btn-accent"
                : "border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]"
            }`}
          >
            {c || "All events"}
          </button>
        ))}
      </div>

      <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Ticket or free entry">
        {([
          { key: "all", label: "All" },
          { key: "ticketed", label: "Paid tickets" },
          { key: "publicity", label: "Free entry" },
        ] as const).map((f) => (
          <button
            key={f.key}
            type="button"
            aria-pressed={typeFilter === f.key}
            onClick={() => setTypeFilter(f.key)}
            className={`chip-btn rounded-full px-4 py-2 text-sm font-semibold ${
              typeFilter === f.key
                ? "btn-ink"
                : "border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {promotedList.length > 0 && typeFilter === "all" && !query && (
        <section aria-label="Promoted events" className="mt-10">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="font-display text-[28px] font-extrabold leading-none tracking-tight">Promoted</h2>
            <span className="btn-accent rounded-full px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.12em]">Promoted</span>
          </div>
          <p className="mt-1.5 text-sm text-[var(--dim)]">Promoted events get a spotlight here — bigger cards, top of the list and top of search. Always labelled, never hidden advertising.</p>
          <div className="mt-4 grid gap-6 lg:grid-cols-2">
            {promotedList.map((event, i) => (
              <EventCard key={event.id} event={event} index={i} onOpen={onOpen} large />
            ))}
          </div>
        </section>
      )}

      {events.isPending && <ListSkeleton />}
      {events.isError && (
        <p className="mt-8 font-medium text-[var(--accent)]">
          Events couldn't load. Pull to retry in a moment.
        </p>
      )}
      {events.isSuccess && filtered.length === 0 && (
        <div className="mt-8 rounded-[22px] border-2 border-dashed border-[var(--border-strong)] bg-[var(--surface)]/60 p-8 text-center">
          <p className="font-display text-lg font-extrabold">
            Nothing on yet{category ? ` in ${category}` : ""}
            {query ? ` matching “${query}”` : ""}
          </p>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Promoters add shows with the “Sell tickets” button above — paid
            tickets, or a free-entry listing — the first listing takes
            about a minute.
          </p>
        </div>
      )}

      {events.isSuccess && filtered.length > 0 && (
        <>
          <div className="mt-8 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {shown.map((event, i) => (
              <EventCard key={event.id} event={event} index={i} onOpen={onOpen} />
            ))}
          </div>
          {filtered.length > visible && (
            <div className="mt-8 text-center">
              <button type="button" onClick={() => setVisible((v) => v + 9)} className="btn-ink rounded-full px-6 py-3 font-display text-base font-bold">
                Show more events ({filtered.length - visible} more)
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function EventCard({
  event,
  index = 0,
  onOpen,
  large = false,
}: {
  event: EventItem;
  index?: number;
  onOpen: (id: number) => void;
  large?: boolean;
}) {
  const publicity = event.listingType === "publicity";
  const soldOut =
    !publicity && event.tiers.length > 0 && event.tiers.every((t) => t.remaining === 0);
  return (
    <article
      className="card-elev card-hover motion-card-in overflow-hidden rounded-[22px]"
      style={{ animationDelay: `${Math.min(index, 8) * 0.07}s` }}
    >
      <button
        type="button"
        onClick={() => onOpen(event.id)}
        className="block w-full text-left"
        aria-label={`View ${event.title}`}
      >
        <div className="relative overflow-hidden">
          <ListingImage
            imageKey={event.imageKey}
            title={event.title}
            className={`card-img w-full object-cover ${large ? "h-64" : "h-48"}`}
          />
          <div className="absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/45 to-transparent" aria-hidden />
          {event.promoted && (
            <span className="btn-accent motion-shine absolute left-3 top-16 rounded-full px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.1em]">★ Promoted</span>
          )}
          <span className="absolute left-3 top-3 rounded-xl bg-white/95 px-2.5 py-1.5 text-center text-[#16130f] shadow-lg backdrop-blur">
            <span className="block font-display text-lg font-extrabold leading-none">
              {formatShortDate(event.eventDate).split(" ")[0]}
            </span>
            <span className="block text-[10px] font-bold uppercase tracking-[0.14em] text-[#6e655c]">
              {formatShortDate(event.eventDate).split(" ")[1]}
            </span>
          </span>
          <span className="absolute bottom-3 left-3 rounded-full bg-black/55 px-2.5 py-1 text-[11px] font-bold uppercase tracking-[0.1em] text-white backdrop-blur">
            {event.category}
          </span>
          {soldOut && (
            <span className="btn-accent absolute right-3 top-3 rounded-full px-3 py-1 text-xs font-bold">
              Sold out
            </span>
          )}
          {event.endedAt && !publicity && (
            <span className="absolute right-3 top-3 rounded-full bg-black/55 px-3 py-1 text-xs font-bold text-white backdrop-blur">
              Sales ended
            </span>
          )}
          {publicity && (
            <span className="btn-gold absolute right-3 top-3 rounded-full px-3 py-1 text-xs font-extrabold">
              Free entry
            </span>
          )}
        </div>
        <div className={large ? "p-6" : "p-5"}>
          <h3 className={`font-display font-bold leading-tight tracking-tight ${large ? "text-[26px]" : "text-[21px]"}`}>
            {event.title}
          </h3>
          <p className="mt-1.5 text-sm font-medium">
            {formatEventDate(event.eventDate, event.eventTime)}
          </p>
          <p className="text-sm text-[var(--dim)]">
            {event.venue}, {event.city} · by {event.promoterName}
          </p>
          {event.latitude != null && (
            <p className="mt-1 flex items-center gap-1 text-xs font-bold text-[var(--green)]">
              <PinIcon size={12} />
              Exact location pinned — directions on the event page
            </p>
          )}
          <div className="mt-4 flex items-center justify-between border-t border-[var(--border)] pt-3.5">
            <span className="font-display text-lg font-extrabold">
              {publicity
                ? <span className="text-[15px] font-bold text-[var(--dim)]">Free entry — just turn up</span>
                : event.endedAt
                  ? <span className="text-[15px] font-bold text-[var(--dim)]">Sales ended — {event.ticketsSold} sold</span>
                : event.fromPricePence != null
                  ? <>{money(event.fromPricePence)}<span className="ml-1 text-[13px] font-semibold text-[var(--dim)]">onwards</span></>
                  : "Tickets available"}
            </span>
            <span className="btn-ink inline-flex items-center gap-1 rounded-full px-3.5 py-1.5 text-[13px] font-bold">
              {publicity ? "Details" : "Tickets"}
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 12h14M13 6l6 6-6 6" /></svg>
            </span>
          </div>
        </div>
      </button>
    </article>
  );
}

function EventDetail({
  id,
  onBack,
  onBought,
  onPrint,
}: {
  id: number;
  onBack: () => void;
  onBought: (orderId: number, tickets: TicketItem[]) => void;
  onPrint: (node: ReactNode) => void;
}) {
  void onPrint;
  // Single-event fetch (getEvent), not the cached events list: the list
  // snapshot from before the event was created does not contain it, and
  // rendering "could not be found" from that stale snapshot was the
  // post-create redirect bug. isPending is the only loading state, so
  // "could not be found" only shows after the fetch has settled.
  const queryClient = useQueryClient();
  const eventQuery = useQuery({
    queryKey: ["event", id],
    queryFn: () => api.getEvent({ id }),
    refetchOnMount: "always",
  });
  const event = eventQuery.data?.event;
  const viewedRef = useRef(0);
  useEffect(() => {
    if (viewedRef.current === id) return;
    viewedRef.current = id;
    api.recordEventView({ eventId: id }).catch(() => { /* views are best-effort for the trending board */ });
  }, [id]);

  const [tierId, setTierId] = useState<number>(0);
  const [quantity, setQuantity] = useState(2);
  const [buyerName, setBuyerName] = useState("");
  const [buyerEmail, setBuyerEmail] = useState("");
  const [ticketName, setTicketName] = useState("");
  const [cardPayment, setCardPayment] = useState<CardPaymentState>(emptyCardPayment());
  const [cardSubmitted, setCardSubmitted] = useState(false);
  const [formError, setFormError] = useState("");

  const chosenTier = useMemo(
    () => event?.tiers.find((t) => t.id === tierId) ?? event?.tiers[0],
    [event, tierId],
  );

  const buy = useMutation({
    mutationFn: async () => {
      if (!event || !chosenTier) throw new Error("Pick a ticket type first.");
      return await api.buyTickets({
        eventId: event.id,
        tierId: chosenTier.id,
        quantity,
        buyerName: buyerName.trim(),
        buyerEmail: buyerEmail.trim(),
        holderNames: ticketName.trim() ? [ticketName.trim()] : [],
      });
    },
    onSuccess: (d) => {
      // A purchase changes the dashboard totals, the event's sold counts
      // and the leaderboards — drop those cached snapshots now so the
      // dashboard the buyer visits next is computed fresh, not from the
      // pre-purchase cache.
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      queryClient.invalidateQueries({ queryKey: ["events"] });
      queryClient.invalidateQueries({ queryKey: ["event", id] });
      queryClient.invalidateQueries({ queryKey: ["leaderboards"] });
      onBought(d.orderId, d.tickets);
    },
    onError: (e) => setFormError(e.message),
  });

  if (eventQuery.isPending) return <PageSkeleton onBack={onBack} />;
  if (!event) {
    return (
      <div className="mt-10">
        <p className="font-medium">That event could not be found.</p>
        <BackButton onBack={onBack} />
      </div>
    );
  }

  const total = chosenTier ? chosenTier.pricePence * quantity : 0;

  return (
    <div className="mt-4">
      <BackButton onBack={onBack} />
      <div className="relative mt-3 overflow-hidden rounded-[26px] shadow-[var(--shadow-lift)] ring-1 ring-black/10">
        <ListingImage
          imageKey={event.imageKey || "concert"}
          title={event.title}
          className="h-60 w-full object-cover sm:h-80"
        />
        <div className="hero-shade absolute inset-0" />
        <div className="absolute inset-x-0 bottom-0 p-5 text-white sm:p-7">
          <div className="flex flex-wrap gap-2">
            <span className="rounded-full bg-white/15 px-3 py-1 text-[11px] font-bold uppercase tracking-[0.12em] backdrop-blur">{event.category}</span>
            <span className="rounded-full bg-white/15 px-3 py-1 text-[11px] font-bold uppercase tracking-[0.12em] backdrop-blur">by {event.promoterName}</span>
            {event.listingType === "publicity" && (
              <span className="btn-gold rounded-full px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.12em]">Free entry — no tickets</span>
            )}
            {event.promoted && (
              <span className="btn-accent rounded-full px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.12em]">★ Promoted</span>
            )}
            {event.endedAt && (
              <span className="rounded-full bg-white/15 px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.12em] backdrop-blur">Ticket sales ended</span>
            )}
          </div>
          <h1 className="font-display mt-3 text-4xl font-extrabold leading-[0.98] tracking-tight sm:text-5xl">
            {event.title}
          </h1>
          <p className="mt-2 font-medium text-white/90">
            {formatEventDate(event.eventDate, event.eventTime)} · {event.venue},{" "}
            {event.city}
          </p>
        </div>
      </div>

      <div className="mt-6 grid gap-8 lg:grid-cols-[1fr_380px]">
        <div>
          {event.description && (
            <p className="whitespace-pre-wrap text-base leading-relaxed">
              {event.description}
            </p>
          )}
          {event.listingType === "publicity" ? (
            <>
              <h2 className="font-display mt-8 text-[22px] font-bold tracking-tight">
                Good to know
              </h2>
              <div className="card-elev mt-3 rounded-2xl p-5">
                <p className="leading-relaxed">
                  This is a free-entry event — no tickets are sold for it
                  here. There's nothing to buy and no QR code: just turn up
                  at {event.venue}, {event.city} on{" "}
                  {formatEventDate(event.eventDate, event.eventTime)}. Any
                  arrangements on the day are handled by the organiser at the
                  venue.
                </p>
              </div>
            </>
          ) : (
          <>
          <h2 className="font-display mt-8 text-[22px] font-bold tracking-tight">
            Ticket types
          </h2>
          <div className="mt-3 grid gap-3">
            {event.tiers.map((tier) => (
              <div
                key={tier.id}
                className="card-elev flex items-center justify-between rounded-2xl p-4"
              >
                <div>
                  <p className="font-display text-lg font-extrabold">{tier.name}</p>
                  <p className="text-sm text-[var(--dim)]">
                    {tier.remaining > 0
                      ? `${tier.remaining} left of ${tier.quantity}`
                      : "Sold out"}
                    {tier.sold > 0 && ` · ${tier.sold} sold`}
                  </p>
                </div>
                <p className="font-display text-xl font-black">
                  {tier.pricePence === 0 ? "Free" : money(tier.pricePence)}
                </p>
              </div>
            ))}
          </div>
          <p className="mt-4 text-sm text-[var(--dim)]">
            {event.ticketsSold} ticket{event.ticketsSold === 1 ? "" : "s"} sold
            so far.
          </p>
          </>
          )}
          <h2 className="font-display mt-10 text-[22px] font-bold tracking-tight">
            Where it is
          </h2>
          <p className="mt-1 text-sm text-[var(--dim)]">
            {event.latitude != null
              ? "The promoter dropped a pin on the exact location — check it on the map and get directions before you pay."
              : "Find the venue and get directions before you pay."}
          </p>
          {event.latitude != null && event.longitude != null && (
            <div className="mt-3">
              <InteractiveMap
                places={[eventPlace(event)]}
                height={280}
                label={`Map showing the exact location of ${event.venue}, ${event.city}`}
              />
              <p className="mt-1.5 text-right text-[11px] text-[var(--dim)]">
                Map data © OpenStreetMap contributors
              </p>
            </div>
          )}
          <div className="card-elev mt-3 rounded-2xl p-5">
            <DirectionsBlock
              place={eventPlace(event)}
              hasPin={event.latitude != null}
              addressLine={event.venueAddress || `${event.venue}, ${event.city}`}
            />
          </div>

          <h2 className="font-display mt-10 text-[22px] font-bold tracking-tight">
            Weather for the day
          </h2>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Live forecast for {event.city}, from today up to the event — handy
            for planning an outdoor show.
          </p>
          <div className="mt-3">
            <WeatherPanel city={event.city} date={event.eventDate} />
          </div>
        </div>

        {event.listingType === "publicity" ? (
          <aside className="card-elev h-fit rounded-[22px] p-6 shadow-[var(--shadow-lift)] lg:sticky lg:top-32">
            <span className="btn-gold inline-block rounded-full px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.12em]">
              Free entry listing
            </span>
            <h2 className="font-display mt-3 text-[22px] font-bold tracking-tight">
              No tickets for this one
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
              {event.promoterName} listed this event as free entry, so there's
              no checkout and no QR ticket. Put
              the date in your diary and head to the venue — any entry details
              are sorted out there.
            </p>
            <dl className="mt-4 grid gap-2.5 border-t border-[var(--border)] pt-4 text-sm">
              <div className="flex justify-between gap-3">
                <dt className="text-[var(--dim)]">When</dt>
                <dd className="text-right font-semibold">{formatEventDate(event.eventDate, event.eventTime)}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-[var(--dim)]">Where</dt>
                <dd className="text-right font-semibold">{event.venue}, {event.city}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-[var(--dim)]">Promoter</dt>
                <dd className="text-right font-semibold">{event.promoterName}</dd>
              </div>
            </dl>
            <div className="mt-4 border-t border-[var(--border)] pt-4">
              <DirectionsBlock
                place={eventPlace(event)}
                hasPin={event.latitude != null}
                addressLine={event.venueAddress || `${event.venue}, ${event.city}`}
                compact
              />
            </div>
          </aside>
        ) : event.endedAt ? (
        <aside className="card-elev h-fit rounded-[22px] p-6 shadow-[var(--shadow-lift)] lg:sticky lg:top-32">
          <span className="inline-block rounded-full bg-[var(--surface-alt)] px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.12em] text-[var(--dim)]">
            Ticket sales ended
          </span>
          <h2 className="font-display mt-3 text-[22px] font-bold tracking-tight">
            Sales have ended for this event
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
            The promoter ended ticket sales early{event.endedAt ? ` on ${formatInstant(event.endedAt)}` : ""}, so no new
            tickets can be bought here. Tickets already sold are still valid —
            if you have one, bring its QR code to the door as normal.
          </p>
          <p className="mt-3 text-sm font-medium">
            {event.ticketsSold} ticket{event.ticketsSold === 1 ? "" : "s"} sold in total.
          </p>
        </aside>
        ) : (
        <form
          className="card-elev h-fit rounded-[22px] p-6 shadow-[var(--shadow-lift)] lg:sticky lg:top-32"
          onSubmit={(e) => {
            e.preventDefault();
            setFormError("");
            setCardSubmitted(true);
            if (!buyerName.trim()) {
              setFormError("Add your name — it goes on the order and the tickets.");
              return;
            }
            if (!isCardPaymentValid(cardPayment)) {
              setFormError("Check your card details — the fields highlighted above need fixing before you pay.");
              return;
            }
            buy.mutate();
          }}
        >
          <h2 className="font-display text-[22px] font-bold tracking-tight">Buy tickets</h2>
          <label className="mt-4 grid gap-1 text-sm font-medium">
            Ticket type
            <select
              aria-label="Ticket type"
              className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5"
              value={chosenTier?.id ?? ""}
              onChange={(e) => setTierId(Number(e.target.value))}
            >
              {event.tiers.map((tier) => (
                <option key={tier.id} value={tier.id} disabled={tier.remaining === 0}>
                  {tier.name} — {tier.pricePence === 0 ? "Free" : money(tier.pricePence)}
                  {tier.remaining === 0 ? " (sold out)" : ""}
                </option>
              ))}
            </select>
          </label>
          <label className="mt-3 grid gap-1 text-sm font-medium">
            How many?
            <select
              aria-label="Number of tickets"
              className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5"
              value={quantity}
              onChange={(e) => setQuantity(Number(e.target.value))}
            >
              {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                <option key={n} value={n}>
                  {n} ticket{n === 1 ? "" : "s"}
                </option>
              ))}
            </select>
          </label>
          <label className="mt-3 grid gap-1 text-sm font-medium">
            Your name
            <input
              {...FIELDS.buyTickets.buyerName}
              aria-label="Your name"
              className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5"
              value={buyerName}
              onChange={(e) => setBuyerName(e.target.value)}
              placeholder="Your full name"
            />
          </label>
          <label className="mt-3 grid gap-1 text-sm font-medium">
            Name on the first ticket (optional)
            <input
              aria-label="Name on the first ticket"
              className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5"
              value={ticketName}
              onChange={(e) => setTicketName(e.target.value)}
              placeholder="Leave blank to use your name"
            />
          </label>
          <label className="mt-3 grid gap-1 text-sm font-medium">
            Email (optional)
            <input
              {...FIELDS.buyTickets.buyerEmail}
              type="email"
              aria-label="Email"
              className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5"
              value={buyerEmail}
              onChange={(e) => setBuyerEmail(e.target.value)}
              placeholder="you@example.com"
            />
          </label>
          <div className="mt-5 rounded-2xl border border-[var(--border)] bg-[var(--surface-alt)]/50 p-4">
            <p className="font-display text-base font-extrabold tracking-tight">
              Venue &amp; directions
            </p>
            <p className="mb-3 mt-0.5 text-xs text-[var(--dim)]">
              See the exact location before you pay.
            </p>
            {event.latitude != null && event.longitude != null && (
              <div className="mb-3">
                <InteractiveMap
                  places={[eventPlace(event)]}
                  height={170}
                  label={`Map showing the exact location of ${event.venue}, ${event.city}`}
                />
              </div>
            )}
            <DirectionsBlock
              place={eventPlace(event)}
              hasPin={event.latitude != null}
              addressLine={event.venueAddress || `${event.venue}, ${event.city}`}
              compact
            />
          </div>
          <CardPaymentFields idPrefix="buy-card" value={cardPayment} onChange={setCardPayment} submitted={cardSubmitted} />
          <p className="mt-2 text-xs text-[var(--dim)]">
            Test checkout: no real payment is taken. Your tickets and QR codes
            are issued straight away once the card format checks pass.
          </p>
          {formError && (
            <p role="alert" className="mt-3 text-sm font-medium text-[var(--accent)]">
              {formError}
            </p>
          )}
          <button
            type="submit"
            disabled={buy.isPending || !chosenTier || chosenTier.remaining === 0}
            className="btn-accent mt-5 w-full rounded-full py-3.5 font-display text-base font-bold disabled:opacity-50"
          >
            {buy.isPending ? "Issuing tickets…" : `Pay ${money(total)} · Get my QR tickets`}
          </button>
        </form>
        )}
      </div>
    </div>
  );
}

// Loading skeletons for page navigation: a detail page or a list that is
// still fetching its first data shows shaped placeholders (with the top
// progress bar) instead of a bare "Loading…" line or an empty page that
// then pops into view. animate-pulse is Tailwind's built-in pulse; the
// shapes mirror the real layout (hero image, title lines, cards) so the
// page does not jump when the content arrives.
function PageSkeleton({ onBack }: { onBack?: () => void }) {
  return (
    <div className="mt-4" aria-label="Loading page" aria-busy="true">
      {onBack && <BackButton onBack={onBack} />}
      <div className="mt-3 h-60 w-full animate-pulse rounded-[26px] bg-[var(--surface-alt)] sm:h-80" />
      <div className="mt-6 grid gap-8 lg:grid-cols-[1fr_380px]">
        <div>
          <div className="h-7 w-3/4 animate-pulse rounded-full bg-[var(--surface-alt)]" />
          <div className="mt-3 h-4 w-full animate-pulse rounded-full bg-[var(--surface-alt)]" />
          <div className="mt-2 h-4 w-5/6 animate-pulse rounded-full bg-[var(--surface-alt)]" />
          <div className="mt-2 h-4 w-2/3 animate-pulse rounded-full bg-[var(--surface-alt)]" />
        </div>
        <div className="h-64 animate-pulse rounded-[22px] bg-[var(--surface-alt)]" />
      </div>
    </div>
  );
}

function ListSkeleton({ count = 6 }: { count?: number }) {
  return (
    <div className="mt-8 grid gap-5 sm:grid-cols-2 lg:grid-cols-3" aria-label="Loading list" aria-busy="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="overflow-hidden rounded-[22px] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]">
          <div className="h-40 w-full animate-pulse bg-[var(--surface-alt)]" />
          <div className="p-4">
            <div className="h-5 w-3/4 animate-pulse rounded-full bg-[var(--surface-alt)]" />
            <div className="mt-3 h-3.5 w-1/2 animate-pulse rounded-full bg-[var(--surface-alt)]" />
            <div className="mt-4 h-9 w-full animate-pulse rounded-full bg-[var(--surface-alt)]" />
          </div>
        </div>
      ))}
    </div>
  );
}

// The skeleton held up for the minimum page-load time on every
// navigation (see App): detail pages get the detail skeleton, list
// pages get a hero-shaped placeholder plus the card grid, and
// everything else (forms, account, dashboard, help) gets the detail
// skeleton — so the visitor always sees the shape of the page they
// asked for loading, never a blank screen.
function PageLoadingSkeleton({ detail, list }: { detail: boolean; list: boolean }) {
  if (detail) return <PageSkeleton />;
  if (list) {
    return (
      <div aria-label="Loading page" aria-busy="true">
        <div className="mt-4 h-56 w-full animate-pulse rounded-[26px] bg-[var(--surface-alt)] sm:h-72" />
        <div className="mt-5 h-6 w-1/2 animate-pulse rounded-full bg-[var(--surface-alt)]" />
        <ListSkeleton />
      </div>
    );
  }
  return <PageSkeleton />;
}

function BackButton({ onBack }: { onBack: () => void }) {
  return (
    <button
      type="button"
      onClick={onBack}
      className="mt-2 chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold shadow-[var(--shadow-card)]"
    >
      ← Back
    </button>
  );
}

function BoughtScreen({
  tickets,
  onPrint,
  onWallet,
  onMore,
}: {
  tickets: TicketItem[];
  onPrint: (node: ReactNode) => void;
  onWallet: () => void;
  onMore: () => void;
}) {
  const first = tickets[0];
  return (
    <div className="mx-auto mt-8 max-w-2xl">
      <div className="rounded-[22px] border border-[var(--green)]/25 bg-[var(--green-soft)] p-6 text-center shadow-[var(--shadow-card)]">
        <p className="font-display text-3xl font-extrabold tracking-tight text-[var(--green)]">
          You're in!
        </p>
        <p className="mt-1">
          {tickets.length} ticket{tickets.length === 1 ? "" : "s"}
          {first && (
            <>
              {" "}
              for <strong>{first.eventTitle}</strong> —{" "}
              {formatEventDate(first.eventDate, first.eventTime)} at{" "}
              {first.venue}, {first.city}.
            </>
          )}{" "}
          Show a QR code at the door — tap <strong>Add to Apple Wallet</strong> on
          each ticket below to keep it safe on your phone.
        </p>
      </div>
      <div className="mt-5 grid gap-5">
        {tickets.map((t) => (
          <TicketCard key={t.id} ticket={t} onPrint={onPrint} />
        ))}
      </div>
      <div className="mt-6 flex flex-wrap justify-center gap-2">
        <button
          type="button"
          onClick={onWallet}
          className="btn-ink rounded-full px-5 py-2.5 font-bold"
        >
          Open My tickets
        </button>
        <button
          type="button"
          onClick={onMore}
          className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-5 py-2.5 font-semibold shadow-[var(--shadow-card)]"
        >
          Browse more events
        </button>
      </div>
    </div>
  );
}

// ---------- fundraisers ----------

function CampaignsHome({ onOpen }: { onOpen: (id: number) => void }) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [visible, setVisible] = useState(9);
  const campaigns = useQuery({
    queryKey: ["campaigns", { query, category }],
    queryFn: () => api.listCampaigns({ query, category }),
  });
  useEffect(() => { setVisible(9); }, [query, category]);
  const list = campaigns.data?.campaigns ?? [];
  const shown = list.slice(0, visible);

  return (
    <div>
      <section className="relative mt-5 overflow-hidden rounded-[26px] shadow-[var(--shadow-lift)]" style={{ background: "var(--grad-ink)" }}>
        <div className="dot-grid absolute inset-0" aria-hidden />
        <div className="relative grid items-center gap-6 p-6 text-[var(--on-ink)] sm:p-10 lg:grid-cols-[1.2fr_1fr]">
          <div>
            <span className="btn-gold inline-block rounded-full px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.12em]">
              Community fundraising
            </span>
            <h1 className="font-display mt-4 text-4xl font-extrabold leading-[0.98] tracking-tight sm:text-5xl">
              Small gifts, big <span className="font-serif-i tz-grad-text pr-1">turning points</span>
            </h1>
            <p className="mt-3 max-w-md text-base leading-relaxed text-[var(--on-ink-dim)]">
              Every donation is recorded on the page it supports, with a live
              progress bar — and every donor gets a printable receipt to keep.
            </p>
          </div>
          <div className="hidden overflow-hidden rounded-2xl ring-1 ring-white/20 lg:block">
            <img src={galaImg} alt="Community fundraising gala guests celebrating" className="h-52 w-full object-cover" />
          </div>
        </div>
      </section>

      <div className="mt-10 flex flex-col gap-3 sm:flex-row sm:items-end">
        <div>
          <h2 className="font-display text-[28px] font-extrabold leading-none tracking-tight">Fundraisers</h2>
          <p className="mt-1.5 text-sm text-[var(--dim)]">Real causes, started by people in the community.</p>
        </div>
        <label className="relative sm:ml-auto">
          <span className="sr-only">Search fundraisers</span>
          <svg className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-[var(--dim)]" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
          <input
            {...FIELDS.listCampaigns.query}
            aria-label="Search fundraisers"
            className="field w-full rounded-full border border-[var(--border)] bg-[var(--surface)] py-2.5 pl-10 pr-4 shadow-[var(--shadow-card)] sm:w-80"
            placeholder="Search causes, names, organisers…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>

      <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label="Fundraiser categories">
        {["", ...CAMPAIGN_CATEGORIES].map((c) => (
          <button
            key={c || "all"}
            type="button"
            aria-pressed={category === c}
            onClick={() => setCategory(c)}
            className={`chip-btn rounded-full px-4 py-2 text-sm font-semibold ${
              category === c
                ? "btn-gold"
                : "border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]"
            }`}
          >
            {c || "All causes"}
          </button>
        ))}
      </div>

      {campaigns.isPending && <ListSkeleton />}
      {campaigns.isError && (
        <p className="mt-8 font-medium text-[var(--accent)]">
          Fundraisers couldn't load. Try again in a moment.
        </p>
      )}
      {campaigns.isSuccess && list.length === 0 && (
        <div className="mt-8 rounded-[22px] border-2 border-dashed border-[var(--border-strong)] bg-[var(--surface)]/60 p-8 text-center">
          <p className="font-display text-lg font-extrabold">
            No fundraisers yet{category ? ` in ${category}` : ""}
            {query ? ` matching “${query}”` : ""}
          </p>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Anyone can start one with the “Start a fundraiser” button above —
            for treatment, a community project, a school, any cause.
          </p>
        </div>
      )}

      {campaigns.isSuccess && list.length > 0 && (
        <>
          <div className="mt-8 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {shown.map((campaign) => (
              <CampaignCard key={campaign.id} campaign={campaign} onOpen={onOpen} />
            ))}
          </div>
          {list.length > visible && (
            <div className="mt-8 text-center">
              <button type="button" onClick={() => setVisible((v) => v + 9)} className="btn-ink rounded-full px-6 py-3 font-display text-base font-bold">
                Show more fundraisers ({list.length - visible} more)
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function CampaignCard({
  campaign,
  onOpen,
}: {
  campaign: CampaignItem;
  onOpen: (id: number) => void;
}) {
  return (
    <article className="card-elev card-hover overflow-hidden rounded-[22px]">
      <button
        type="button"
        onClick={() => onOpen(campaign.id)}
        className="block w-full text-left"
        aria-label={`View fundraiser ${campaign.title}`}
      >
        <div className="relative overflow-hidden">
          <ListingImage
            imageKey={campaign.imageKey}
            title={campaign.title}
            className="card-img h-48 w-full object-cover"
          />
          <span className="absolute left-3 top-3 rounded-full bg-black/55 px-2.5 py-1 text-[11px] font-bold uppercase tracking-[0.1em] text-white backdrop-blur">
            {campaign.category}
          </span>
          {campaign.endedAt && (
            <span className="absolute right-3 top-3 rounded-full bg-black/55 px-2.5 py-1 text-[11px] font-extrabold text-white backdrop-blur">
              Ended — final total {money(campaign.raisedPence)}
            </span>
          )}
          {campaign.donorCount > 0 && !campaign.endedAt && (
            <span className="btn-gold absolute right-3 top-3 rounded-full px-2.5 py-1 text-[11px] font-extrabold">
              {campaign.donorCount} donor{campaign.donorCount === 1 ? "" : "s"}
            </span>
          )}
        </div>
        <div className="p-5">
          <h3 className="font-display text-[21px] font-bold leading-tight tracking-tight">
            {campaign.title}
          </h3>
          <p className="mt-1.5 line-clamp-2 text-sm text-[var(--dim)]">
            {campaign.causeLine}
          </p>
           <div className="mt-4">
            <ProgressBar
              raisedPence={campaign.raisedPence}
              goalPence={campaign.goalPence}
            />
          </div>
          <div className="mt-4 flex items-center justify-between border-t border-[var(--border)] pt-3.5 text-sm">
            <span className="text-[var(--dim)]">by {campaign.organiserName}</span>
            <span className="btn-gold inline-flex items-center gap-1 rounded-full px-3.5 py-1.5 text-[13px] font-bold">
              Donate
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 12h14M13 6l6 6-6 6" /></svg>
            </span>
          </div>
        </div>
      </button>
    </article>
  );
}

function CampaignDetail({
  id,
  onBack,
  onDonated,
}: {
  id: number;
  onBack: () => void;
  onDonated: (result: DonationResult) => void;
}) {
  const campaign = useQuery({
    queryKey: ["campaign", id],
    queryFn: () => api.getCampaign({ id }),
  });
  const data = campaign.data?.campaign;

  const [amount, setAmount] = useState("20");
  const [donorName, setDonorName] = useState("");
  const [message, setMessage] = useState("");
  const [anonymous, setAnonymous] = useState(false);
  const [cardPayment, setCardPayment] = useState<CardPaymentState>(emptyCardPayment());
  const [cardSubmitted, setCardSubmitted] = useState(false);
  const [formError, setFormError] = useState("");

  const [updateTitle, setUpdateTitle] = useState("");
  const [updateBody, setUpdateBody] = useState("");
  const [updateNotice, setUpdateNotice] = useState("");

  const queryClient = useQueryClient();
  const donate = useMutation({
    mutationFn: async () =>
      await api.donate({
        campaignId: id,
        donorName: donorName.trim(),
        amountPence: Math.round(Number(amount) * 100),
        message: message.trim(),
        anonymous,
      }),
    onSuccess: (d) => onDonated(d),
    onError: (e) => setFormError(e.message),
  });

  const postUpdate = useMutation({
    mutationFn: async () =>
      await api.postCampaignUpdate({
        campaignId: id,
        title: updateTitle.trim(),
        body: updateBody.trim(),
      }),
    onSuccess: () => {
      setUpdateTitle("");
      setUpdateBody("");
      setUpdateNotice("Update posted — supporters can see it below.");
      queryClient.invalidateQueries({ queryKey: ["campaign", id] });
    },
    onError: (e) => setUpdateNotice(e.message),
  });

  if (campaign.isPending) return <PageSkeleton onBack={onBack} />;
  if (!data) {
    return (
      <div className="mt-10">
        <p className="font-medium">That fundraiser could not be found.</p>
        <BackButton onBack={onBack} />
      </div>
    );
  }

  return (
    <div className="mt-4">
      <BackButton onBack={onBack} />
      <div className="card-elev mt-3 overflow-hidden rounded-[26px] shadow-[var(--shadow-lift)]">
        <ListingImage
          imageKey={data.imageKey}
          title={data.title}
          className="h-56 w-full object-cover sm:h-72"
        />
        <div className="p-5">
          <p className="text-xs font-bold uppercase tracking-widest text-[var(--gold)]">
            {data.category} · organised by {data.organiserName}
          </p>
          <h1 className="font-display mt-1 text-3xl font-black leading-tight">
            {data.title}
          </h1>
          <p className="mt-2 text-lg font-medium">{data.causeLine}</p>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Raising for {data.beneficiary}
          </p>
          <p className="mt-3 text-sm text-[var(--dim)]">
            Every donation goes to the cause it supports.
          </p>
          <div className="mt-4 max-w-xl">
            <ProgressBar raisedPence={data.raisedPence} goalPence={data.goalPence} />
          </div>
        </div>
      </div>

      <div className="mt-6 grid gap-8 lg:grid-cols-[1fr_380px]">
        <div>
          {data.story && (
            <>
              <h2 className="font-display text-[22px] font-bold tracking-tight">The story</h2>
              <p className="mt-2 whitespace-pre-wrap leading-relaxed">{data.story}</p>
            </>
          )}

          <h2 className="font-display mt-10 text-[22px] font-bold tracking-tight">
            Top donors
          </h2>
          {data.topDonors.length === 0 ? (
            <p className="mt-2 text-sm text-[var(--dim)]">
              No donations yet — the first gift sets the pace.
            </p>
          ) : (
            <ol className="mt-3 grid gap-2">
              {data.topDonors.map((d, i) => (
                <li
                  key={d.id}
                  className="flex items-center justify-between card-elev rounded-xl px-4 py-3"
                >
                  <span className="font-medium">
                    <span className="mr-2 font-display font-black text-[var(--gold)]">
                      {i + 1}
                    </span>
                    {d.donorName}
                  </span>
                  <span className="font-display font-extrabold">
                    {money(d.amountPence)}
                  </span>
                </li>
              ))}
            </ol>
          )}

          <h2 className="font-display mt-10 text-[22px] font-bold tracking-tight">
            Recent supporters
          </h2>
          {data.donations.length === 0 ? (
            <p className="mt-2 text-sm text-[var(--dim)]">No donations yet.</p>
          ) : (
            <ul className="mt-3 grid gap-3">
              {data.donations.map((d) => (
                <li
                  key={d.id}
                  className="card-elev rounded-xl px-4 py-3.5"
                >
                  <p className="flex flex-wrap items-baseline justify-between gap-2">
                    <strong>{d.donorName}</strong>
                    <span className="font-display font-extrabold">
                      {money(d.amountPence)}
                    </span>
                  </p>
                  {d.message && <p className="mt-1 text-sm">“{d.message}”</p>}
                  <p className="mt-1 text-xs text-[var(--dim)]">
                    {formatInstant(d.createdAt)}
                  </p>
                </li>
              ))}
            </ul>
          )}

          <h2 className="font-display mt-10 text-[22px] font-bold tracking-tight">
            Updates from {data.organiserName}
          </h2>
          {data.updates.length === 0 ? (
            <p className="mt-2 text-sm text-[var(--dim)]">
              No updates yet — organisers post news here as the fundraiser
              progresses.
            </p>
          ) : (
            <ul className="mt-3 grid gap-3">
              {data.updates.map((u) => (
                <li
                  key={u.id}
                  className="rounded-xl border border-[var(--gold)]/25 bg-[var(--gold-soft)] px-4 py-3.5"
                >
                  <p className="font-display font-extrabold">{u.title}</p>
                  <p className="mt-1 whitespace-pre-wrap text-sm">{u.body}</p>
                  <p className="mt-1 text-xs text-[var(--dim)]">
                    {formatInstant(u.createdAt)}
                  </p>
                </li>
              ))}
            </ul>
          )}

          <form
            className="card-elev mt-6 rounded-[22px] border-dashed p-5"
            onSubmit={(e) => {
              e.preventDefault();
              if (updateTitle.trim() && updateBody.trim()) postUpdate.mutate();
              else setUpdateNotice("Add a headline and a few words for the update.");
            }}
          >
            <h3 className="font-display font-extrabold">
              Organiser? Post an update
            </h3>
            <label className="mt-3 grid gap-1 text-sm font-medium">
              Headline
              <input
                {...FIELDS.postCampaignUpdate.title}
                aria-label="Update headline"
                className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2"
                value={updateTitle}
                onChange={(e) => setUpdateTitle(e.target.value)}
                placeholder="e.g. Halfway there — thank you!"
              />
            </label>
            <label className="mt-2 grid gap-1 text-sm font-medium">
              Update
              <textarea
                {...FIELDS.postCampaignUpdate.body}
                aria-label="Update text"
                className="min-h-20 field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2"
                value={updateBody}
                onChange={(e) => setUpdateBody(e.target.value)}
                placeholder="Tell supporters how it's going and what the money is doing."
              />
            </label>
            {updateNotice && (
              <p role="status" className="mt-2 text-sm font-medium">
                {updateNotice}
              </p>
            )}
            <button
              type="submit"
              disabled={postUpdate.isPending}
              className="btn-ink mt-3 rounded-full px-4 py-2 text-sm font-bold disabled:opacity-50"
            >
              {postUpdate.isPending ? "Posting…" : "Post update"}
            </button>
          </form>
        </div>

        {data.endedAt ? (
          <aside className="card-elev h-fit rounded-[22px] p-6 shadow-[var(--shadow-lift)] lg:sticky lg:top-32">
            <span className="inline-block rounded-full bg-[var(--surface-alt)] px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.12em] text-[var(--dim)]">
              Fundraiser ended
            </span>
            <h2 className="font-display mt-3 text-[22px] font-bold tracking-tight">
              This fundraiser has ended
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
              The organiser ended this fundraiser early{data.endedAt ? ` on ${formatInstant(data.endedAt)}` : ""}, so
              donations are closed. It finished at <strong className="text-[var(--text)]">{money(data.raisedPence)}</strong> raised
              from {data.donorCount} donor{data.donorCount === 1 ? "" : "s"} — that final total stands.
            </p>
          </aside>
        ) : (
        <form
          className="card-elev h-fit rounded-[22px] p-6 shadow-[var(--shadow-lift)] lg:sticky lg:top-32"
          onSubmit={(e) => {
            e.preventDefault();
            setFormError("");
            setCardSubmitted(true);
            if (!donorName.trim()) {
              setFormError("Add your name — it goes on your receipt.");
              return;
            }
            const pounds = Number(amount);
            if (!Number.isFinite(pounds) || pounds < 1) {
              setFormError("Donations start at £1.");
              return;
            }
            if (!isCardPaymentValid(cardPayment)) {
              setFormError("Check your card details — the fields highlighted above need fixing before you donate.");
              return;
            }
            donate.mutate();
          }}
        >
          <h2 className="font-display text-[22px] font-bold tracking-tight">Donate</h2>
          <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label="Quick amounts">
            {["5", "10", "20", "50", "100"].map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={amount === v}
                onClick={() => setAmount(v)}
                className={`chip-btn rounded-full px-4 py-2 font-display font-extrabold ${
                  amount === v
                    ? "btn-gold"
                    : "border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]"
                }`}
              >
                £{v}
              </button>
            ))}
          </div>
          <label className="mt-3 grid gap-1 text-sm font-medium">
            Amount (£)
            <input
              aria-label="Donation amount in pounds"
              inputMode="decimal"
              className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </label>
          <label className="mt-3 grid gap-1 text-sm font-medium">
            Your name
            <input
              {...FIELDS.donate.donorName}
              aria-label="Your name"
              className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5"
              value={donorName}
              onChange={(e) => setDonorName(e.target.value)}
              placeholder="Your full name"
            />
          </label>
          <label className="mt-3 grid gap-1 text-sm font-medium">
            Message of support (optional)
            <input
              {...FIELDS.donate.message}
              aria-label="Message of support"
              className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="Thinking of you — keep going."
            />
          </label>
          <label className="mt-3 flex min-h-9 items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
                className="h-5 w-5"
              checked={anonymous}
              onChange={(e) => setAnonymous(e.target.checked)}
            />
            Donate anonymously (name hidden on the page, still on my receipt)
          </label>
          <CardPaymentFields idPrefix="donate-card" value={cardPayment} onChange={setCardPayment} submitted={cardSubmitted} />
          <p className="mt-2 text-xs text-[var(--dim)]">
            Test checkout: no real payment is taken. You'll get a printable
            receipt straight away once the card format checks pass.
          </p>
          {formError && (
            <p role="alert" className="mt-3 text-sm font-medium text-[var(--accent)]">
              {formError}
            </p>
          )}
          <button
            type="submit"
            disabled={donate.isPending}
            className="btn-gold mt-5 w-full rounded-full py-3.5 font-display text-base font-bold disabled:opacity-50"
          >
            {donate.isPending
              ? "Recording donation…"
              : `Donate ${amount ? money(Math.round(Number(amount) * 100) || 0) : ""}`}
          </button>
        </form>
        )}
      </div>
    </div>
  );
}

function ReceiptScreen({
  result,
  onPrint,
  onBrowse,
}: {
  result: DonationResult;
  onPrint: (node: ReactNode) => void;
  onBack?: () => void;
  onBrowse: () => void;
}) {
  const d = result.donation;
  return (
    <div className="mx-auto mt-8 max-w-2xl">
      <div className="card-elev rounded-[26px] border-2 border-dashed border-[var(--gold)] p-8 text-center shadow-[var(--shadow-lift)]">
        <p className="text-xs font-bold uppercase tracking-widest text-[var(--gold)]">
          Official donation receipt
        </p>
        <h1 className="font-display mt-2 text-3xl font-black leading-tight">
          Thank you, {d.donorName === "Anonymous" ? "friend" : d.donorName}!
        </h1>
        <p className="mx-auto mt-3 max-w-md text-lg leading-relaxed">
          “I have just been part of {result.causeLine} — happy to help.”
        </p>
        <p className="mt-4 font-display text-4xl font-black">
          {money(d.amountPence)}
        </p>
        <p className="mt-1 text-sm text-[var(--dim)]">
          donated to <strong className="text-[var(--text)]">{result.campaignTitle}</strong>
          <br />
          for {result.beneficiary} · {formatInstant(d.createdAt)}
        </p>
        <div className="mx-auto mt-4 max-w-sm text-left">
          <ProgressBar raisedPence={result.raisedPence} goalPence={result.goalPence} />
        </div>
        <p className="mt-4 font-mono text-sm font-bold">
          Receipt {d.receiptCode}
        </p>
        <p className="text-xs text-[var(--dim)]">
          Demo receipt — no real payment was taken.
        </p>
      </div>
      <div className="mt-5 flex flex-wrap justify-center gap-2">
        <button
          type="button"
          onClick={() => onPrint(<PrintableReceipt result={result} />)}
          className="btn-gold rounded-full px-5 py-2.5 font-bold"
        >
          Print my receipt
        </button>
        <button
          type="button"
          onClick={onBrowse}
          className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-5 py-2.5 font-semibold shadow-[var(--shadow-card)]"
        >
          Browse more fundraisers
        </button>
      </div>
    </div>
  );
}

function PrintableReceipt({ result }: { result: DonationResult }) {
  const d = result.donation;
  return (
    <div style={{ fontFamily: "system-ui, sans-serif", maxWidth: 560 }}>
      <p
        style={{
          letterSpacing: 2,
          textTransform: "uppercase",
          fontSize: 12,
          fontWeight: 700,
          color: "#b97a17",
          margin: 0,
        }}
      >
        Official donation receipt · Ticketzila
      </p>
      <h1 style={{ fontSize: 30, margin: "8px 0" }}>
        Thank you, {d.donorName === "Anonymous" ? "friend" : d.donorName}!
      </h1>
      <p style={{ fontSize: 18, lineHeight: 1.5 }}>
        “I have just been part of {result.causeLine} — happy to help.”
      </p>
      <p style={{ fontSize: 34, fontWeight: 800, margin: "12px 0 4px" }}>
        {money(d.amountPence)}
      </p>
      <p style={{ margin: "2px 0" }}>
        Donated to <strong>{result.campaignTitle}</strong> for{" "}
        {result.beneficiary}
      </p>
      <p style={{ margin: "2px 0", color: "#555" }}>
        {formatInstant(d.createdAt)} · Receipt {d.receiptCode}
      </p>
      <p style={{ margin: "2px 0", color: "#555" }}>
        {money(result.raisedPence)} raised of {money(result.goalPence)} goal so
        far.
      </p>
      <p style={{ marginTop: 16, color: "#555", fontSize: 13 }}>
        Demo receipt — no real payment was taken.
      </p>
    </div>
  );
}

// ---------- create forms ----------

function ImagePicker({
  value,
  onChange,
}: {
  value: string;
  onChange: (key: string) => void;
}) {
  return (
    <fieldset className="mt-3">
      <legend className="text-sm font-medium">Photo</legend>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          aria-pressed={value === ""}
          onClick={() => onChange("")}
          className={`flex h-16 w-24 items-center justify-center rounded-lg border text-xs font-semibold ${
            value === ""
              ? "border-[var(--accent)] bg-[var(--red-soft)]"
              : "border-[var(--border)]"
          }`}
        >
          No photo
        </button>
        {IMAGE_OPTIONS.map((o) => (
          <button
            key={o.key}
            type="button"
            aria-pressed={value === o.key}
            aria-label={`Use photo: ${o.label}`}
            onClick={() => onChange(o.key)}
            className={`h-16 w-24 overflow-hidden rounded-lg border-2 ${
              value === o.key ? "border-[var(--accent)]" : "border-transparent"
            }`}
          >
            <img src={o.src} alt={o.label} className="h-full w-full object-cover" />
          </button>
        ))}
      </div>
    </fieldset>
  );
}

const inputCls =
  "field w-full rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5 placeholder:text-[var(--dim)]/70";

function defaultEventDate(): string {
  const d = new Date(Date.now() + 14 * 86_400_000);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

type TierDraft = { name: string; price: string; quantity: string };

const PUBLICITY_PACKAGES = [
  {
    pence: 1500,
    name: "Listed",
    blurb: "Your event appears in the listings and search for its category and city.",
  },
  {
    pence: 3500,
    name: "Boosted",
    blurb: "Everything in Listed, plus a “Free entry” badge that stands out in the grid.",
  },
  {
    pence: 7500,
    name: "Headline",
    blurb: "Everything in Boosted, plus first pick for the featured spot at the top of the page.",
  },
] as const;

// Fundraising's two ways to list mirror voting's: Share the Raise is
// Pay As You Earn (Ticketzila takes FUNDRAISER_CUT_PCT of donations, nothing
// upfront); Prepaid in Full is Prepay & Keep It All (one of these one-off
// packages is prepaid and the organiser keeps 100% of donations).
export const FUNDRAISER_CUT_PCT = 5;

const FUNDRAISER_PACKAGES = [
  {
    pence: 1000,
    name: "Starter",
    blurb: "For a first fundraiser or a small local cause. Prepaid before the fundraiser opens.",
  },
  {
    pence: 2500,
    name: "Standard",
    blurb: "For community causes expecting a wider reach. Prepaid before the fundraiser opens.",
  },
  {
    pence: 5000,
    name: "Premium",
    blurb: "For big appeals and headline campaigns. Prepaid before the fundraiser opens.",
  },
] as const;

/** The fundraiser's fee plan, badged wherever the fundraiser appears. */
function CampaignPlanBadge({ campaign }: { campaign: { feeModel: string } }) {
  if (campaign.feeModel === "prepaid") {
    return <span className="inline-flex rounded-full bg-[var(--green-soft)] px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.1em] text-[var(--green)]">Prepaid in Full · 0% fees</span>;
  }
  return <span className="inline-flex rounded-full bg-[var(--gold-soft)] px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.1em] text-[var(--gold)]">Share the Raise · {FUNDRAISER_CUT_PCT}% fee</span>;
}

// ---------- promoter map location picker ----------
// "Add location from map": opens the map, lets the promoter search a real
// venue / street / postcode, drops a pin on the exact spot (search result,
// map tap, their current location, or fine-tuned coordinates), and saves
// the pin + full address with the event so buyers can get directions.

function LocationPicker({
  pinned,
  onPin,
  suggestedQuery,
}: {
  pinned: PlaceItem | null;
  onPin: (place: PlaceItem | null) => void;
  suggestedQuery: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PlaceItem[]>([]);
  const [draft, setDraft] = useState<PlaceItem | null>(null);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [fineLat, setFineLat] = useState("");
  const [fineLng, setFineLng] = useState("");
  const [notice, setNotice] = useState("");

  const applyDraft = (place: PlaceItem | null) => {
    setDraft(place);
    setFineLat(place ? String(place.lat) : "");
    setFineLng(place ? String(place.lng) : "");
  };

  const search = useMutation({
    mutationFn: async (q: string) => await api.searchLocations({ query: q }),
    onSuccess: (d) => {
      setResults(d.places);
      setSelectedIndex(null);
      if (d.places.length === 0) {
        setNotice("No places matched that search — try the venue name plus the town, or a postcode.");
      } else {
        setNotice(`${d.places.length} place${d.places.length === 1 ? "" : "s"} found — tap one to drop the pin on it.`);
      }
    },
    onError: (e) => setNotice(e.message),
  });

  const reverse = useMutation({
    mutationFn: async (coords: { lat: number; lng: number }) =>
      await api.reverseLocation(coords),
    onSuccess: (d, coords) => {
      if (d.place) {
        const place = { ...d.place, lat: coords.lat, lng: coords.lng };
        setResults([place]);
        setSelectedIndex(0);
        applyDraft(place);
        setNotice("Pin dropped at your current location — check the address, then tap “Use this location”.");
      } else {
        setNotice("We found your position but no address there — try searching instead.");
      }
    },
    onError: (e) => setNotice(e.message),
  });

  const openPicker = () => {
    setOpen(true);
    setNotice("");
    setResults(pinned ? [pinned] : []);
    setSelectedIndex(pinned ? 0 : null);
    applyDraft(pinned);
    if (!query && suggestedQuery.trim()) setQuery(suggestedQuery.trim());
  };

  const pickResult = (place: PlaceItem, index: number) => {
    setSelectedIndex(index);
    applyDraft(place);
    setNotice(`Pin dropped on ${place.label} — nudge the coordinates if the entrance is on a side street, then tap “Use this location”.`);
  };

  const mapPlaces: PlaceRef[] = (results.length > 0 ? results : draft ? [draft] : []).map(
    (p) => ({
      label: p.label,
      address: p.displayName,
      locality: p.city,
      lat: p.lat,
      lng: p.lng,
    }),
  );

  const fineTune = (latText: string, lngText: string) => {
    setFineLat(latText);
    setFineLng(lngText);
    const lat = Number(latText);
    const lng = Number(lngText);
    if (
      draft &&
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      lat >= -90 &&
      lat <= 90 &&
      lng >= -180 &&
      lng <= 180
    ) {
      setDraft({ ...draft, lat, lng });
    }
  };

  if (!open) {
    return (
      <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface-alt)]/50 p-4">
        {pinned ? (
          <div>
            <p className="flex items-start gap-1.5 text-sm leading-relaxed">
              <span className="mt-0.5 shrink-0 text-[var(--accent)]"><PinIcon size={16} /></span>
              <span>
                <strong>Map pin set:</strong> {pinned.label}
                <span className="block text-[var(--dim)]">{pinned.displayName}</span>
                <span className="block text-xs text-[var(--dim)]">
                  {pinned.lat.toFixed(5)}, {pinned.lng.toFixed(5)} · Buyers will see this exact spot and a “Get directions” button before they pay.
                </span>
              </span>
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={openPicker} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold shadow-[var(--shadow-card)]">
                Change pin on map
              </button>
              <button type="button" onClick={() => onPin(null)} className="rounded-full px-3 py-2 text-sm font-semibold text-[var(--accent)]">
                Remove pin
              </button>
            </div>
          </div>
        ) : (
          <div>
            <p className="text-sm leading-relaxed">
              <strong>Exact location helps you sell.</strong> Drop a pin on the
              venue and buyers can see exactly where it is — and tap “Get
              directions” — before they pay.
            </p>
            <button
              type="button"
              onClick={openPicker}
              className="btn-ink mt-3 flex items-center gap-2 rounded-full px-5 py-2.5 font-display text-sm font-bold"
              aria-label="Add location from map"
            >
              <PinIcon size={16} />
              Add location from map
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-2xl border-2 border-[var(--ink)] bg-[var(--surface)] p-4 shadow-[var(--shadow-card)]">
      <div className="flex items-center justify-between gap-3">
        <p className="font-display text-base font-extrabold tracking-tight">Add location from map</p>
        <button type="button" onClick={() => setOpen(false)} className="chip-btn rounded-full border border-[var(--border)] px-3 py-1.5 text-sm font-semibold" aria-label="Close the map picker">
          Close map
        </button>
      </div>
      <p className="mt-1 text-sm text-[var(--dim)]">
        Search for the venue, street or postcode, then tap the right result to
        drop the pin on the exact location.
      </p>

      <div className="mt-3 flex gap-2">
        <label className="sr-only" htmlFor="map-search-input">Search for the venue or address</label>
        <input
          {...FIELDS.searchLocations.query}
          id="map-search-input"
          aria-label="Search for the venue or address"
          className="field min-w-0 flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (query.trim().length >= 2) search.mutate(query.trim());
              else setNotice("Type at least a couple of characters — the venue name plus town works best.");
            }
          }}
          placeholder="e.g. The Fire Station, Sunderland"
        />
        <button
          type="button"
          disabled={search.isPending}
          onClick={() => {
            if (query.trim().length >= 2) search.mutate(query.trim());
            else setNotice("Type at least a couple of characters — the venue name plus town works best.");
          }}
          className="btn-accent shrink-0 rounded-full px-5 py-2.5 font-display text-sm font-bold disabled:opacity-50"
        >
          {search.isPending ? "Searching…" : "Search"}
        </button>
      </div>
      <button
        type="button"
        disabled={reverse.isPending}
        className="mt-2 text-sm font-semibold underline decoration-dotted underline-offset-2 disabled:opacity-50"
        onClick={() => {
          if (!("geolocation" in navigator)) {
            setNotice("This device can't share its location — search for the venue instead.");
            return;
          }
          setNotice("Finding your location…");
          navigator.geolocation.getCurrentPosition(
            (pos) => reverse.mutate({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
            () => setNotice("Location wasn't shared — search for the venue instead."),
            { enableHighAccuracy: true, timeout: 10000 },
          );
        }}
      >
        {reverse.isPending ? "Locating…" : "Or drop the pin at my current location"}
      </button>

      {mapPlaces.length > 0 && (
        <div className="mt-3">
          <InteractiveMap
            places={mapPlaces}
            selectedIndex={selectedIndex}
            onSelect={(index) => {
              if (index != null) {
                const place = (results.length > 0 ? results : draft ? [draft] : [])[index];
                if (place) pickResult(place, index);
              } else {
                setSelectedIndex(null);
              }
            }}
            height={280}
            label="Map of the search results — tap a pin to choose that exact location"
          />
          <p className="mt-1.5 text-right text-[11px] text-[var(--dim)]">
            Map data © OpenStreetMap contributors
          </p>
        </div>
      )}

      {results.length > 0 && (
        <ul className="mt-3 grid gap-2" aria-label="Search results — tap one to drop the pin">
          {results.map((place, i) => (
            <li key={`${place.lat},${place.lng},${i}`}>
              <button
                type="button"
                onClick={() => pickResult(place, i)}
                aria-pressed={selectedIndex === i}
                className={`w-full rounded-xl border px-3.5 py-2.5 text-left text-sm transition ${
                  selectedIndex === i
                    ? "map-selected border-[var(--accent)]"
                    : "border-[var(--border)] bg-[var(--surface)]"
                }`}
              >
                <span className="flex items-start gap-2">
                  <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-extrabold ${selectedIndex === i ? "bg-[var(--accent)] text-white" : "bg-[var(--ink)] text-[var(--on-ink)]"}`}>
                    {i + 1}
                  </span>
                  <span>
                    <strong>{place.label}</strong>
                    <span className="block text-[var(--dim)]">{place.displayName}</span>
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {draft && (
        <div className="mt-3 rounded-xl bg-[var(--green-soft)] px-3.5 py-3 text-sm">
          <p className="flex items-start gap-1.5 leading-relaxed">
            <span className="mt-0.5 shrink-0 text-[var(--green)]"><PinIcon size={15} /></span>
            <span>
              <strong>Pin:</strong> {draft.label}
              <span className="block text-[var(--dim)]">{draft.displayName}</span>
            </span>
          </p>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <label className="grid gap-1 text-xs font-semibold">
              Pin latitude
              <input
                {...FIELDS.reverseLocation.lat}
                aria-label="Pin latitude"
                inputMode="decimal"
                className="field rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 font-mono text-sm"
                value={fineLat}
                onChange={(e) => fineTune(e.target.value, fineLng)}
              />
            </label>
            <label className="grid gap-1 text-xs font-semibold">
              Pin longitude
              <input
                {...FIELDS.reverseLocation.lng}
                aria-label="Pin longitude"
                inputMode="decimal"
                className="field rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 font-mono text-sm"
                value={fineLng}
                onChange={(e) => fineTune(fineLat, e.target.value)}
              />
            </label>
          </div>
          <p className="mt-1.5 text-xs text-[var(--dim)]">
            Nudge these numbers if the entrance is on a side street — the pin
            moves to exactly these coordinates.
          </p>
        </div>
      )}

      {notice && (
        <p role="status" className="mt-3 text-sm font-medium">{notice}</p>
      )}

      <div className="mt-4 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={!draft}
          onClick={() => {
            if (draft) {
              onPin(draft);
              setOpen(false);
            }
          }}
          className="btn-accent rounded-full px-6 py-2.5 font-display text-sm font-bold disabled:opacity-50"
        >
          Use this location
        </button>
        <button type="button" onClick={() => setOpen(false)} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-sm font-semibold shadow-[var(--shadow-card)]">
          Cancel
        </button>
      </div>
    </div>
  );
}

function CreateEventForm({
  account,
  initialListingType = "ticketed",
  onListingTypeChange,
  onNeedAccount,
  onDone,
  onCancel,
}: {
  account: AccountItem | null;
  initialListingType?: "ticketed" | "publicity";
  onListingTypeChange?: (t: "ticketed" | "publicity") => void;
  onNeedAccount: () => void;
  onDone: (id: number) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState("");
  const [promoterName, setPromoterName] = useState(canDo(account, "promoter") ? (account?.displayName ?? "") : "");
  const [promoted, setPromoted] = useState(false);
  const [category, setCategory] = useState<string>("Concerts");
  const [venue, setVenue] = useState("");
  const [city, setCity] = useState("");
  const [eventDate, setEventDate] = useState(defaultEventDate());
  const [eventTime, setEventTime] = useState("19:30");
  const [description, setDescription] = useState("");
  const [imageKey, setImageKey] = useState("concert");
  const [tiers, setTiers] = useState<TierDraft[]>([
    { name: "Early Bird", price: "15", quantity: "50" },
    { name: "General Admission", price: "25", quantity: "200" },
    { name: "VIP", price: "60", quantity: "40" },
  ]);
  const [pinned, setPinned] = useState<PlaceItem | null>(null);
  const [listingType, setListingType] = useState<"ticketed" | "publicity">(initialListingType);
  // Opening /list-free-entry (or switching to it while the form is open)
  // pre-selects the free-entry side; the rest of the form is untouched.
  useEffect(() => { setListingType(initialListingType); }, [initialListingType]);
  // The Paid/Free toggle inside the form also moves the URL
  // (/sell-tickets ↔ /list-free-entry) so the address bar never lies
  // about which listing the form is making.
  const pickListingType = (t: "ticketed" | "publicity") => {
    setListingType(t);
    onListingTypeChange?.(t);
  };
  const [feePence, setFeePence] = useState<number>(3500);
  const [feeCardPayment, setFeeCardPayment] = useState<CardPaymentState>(emptyCardPayment());
  const [feeCardSubmitted, setFeeCardSubmitted] = useState(false);
  const [formError, setFormError] = useState("");
  const queryClient = useQueryClient();

  const create = useMutation({
    mutationFn: async () =>
      await api.createEvent({
        title: title.trim(),
        promoterName: promoterName.trim(),
        promoterAccountId: canDo(account, "promoter") ? (account?.id ?? null) : null,
        promoted,
        listingType,
        publicityFeePence: listingType === "publicity" ? feePence : 0,
        category: category as (typeof EVENT_CATEGORIES)[number],
        venue: venue.trim(),
        city: city.trim(),
        venueAddress: pinned?.displayName ?? "",
        latitude: pinned?.lat ?? null,
        longitude: pinned?.lng ?? null,
        eventDate,
        eventTime,
        description: description.trim(),
        imageKey,
        tiers:
          listingType === "ticketed"
            ? tiers.map((t) => ({
                name: t.name.trim(),
                pricePence: Math.round(Number(t.price) * 100),
                quantity: Math.round(Number(t.quantity)),
              }))
            : [],
      }),
    onSuccess: (d) => {
      // Drop the cached events list before navigating: the event page
      // must not render from the pre-create snapshot.
      queryClient.invalidateQueries({ queryKey: ["events"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      onDone(d.id);
    },
    onError: (e) => setFormError(e.message),
  });

  const setTier = (i: number, patch: Partial<TierDraft>) =>
    setTiers((prev) => prev.map((t, j) => (j === i ? { ...t, ...patch } : t)));

  return (
    <form
      className="card-elev mx-auto mt-6 max-w-2xl rounded-[26px] p-6 shadow-[var(--shadow-lift)] sm:p-8"
      onSubmit={(e) => {
        e.preventDefault();
        setFormError("");
        if (!canDo(account, "promoter")) {
          setFormError("Set up your account with “Sell tickets” switched on first — use the button at the top of this form, then come back to list.");
          return;
        }
        if (!title.trim() || !promoterName.trim() || !venue.trim() || !city.trim()) {
          setFormError("Fill in the show title, your promoter name, venue and city.");
          return;
        }
        if (listingType === "publicity") {
          setFeeCardSubmitted(true);
          if (!isCardPaymentValid(feeCardPayment)) {
            setFormError("Check your card details — the fields highlighted above need fixing to prepay the listing fee.");
            return;
          }
          create.mutate();
          return;
        }
        const bad = tiers.find(
          (t) =>
            !t.name.trim() ||
            !Number.isFinite(Number(t.price)) ||
            Number(t.price) < 0 ||
            !Number.isFinite(Number(t.quantity)) ||
            Number(t.quantity) < 1,
        );
        if (bad) {
          setFormError(
            "Every ticket type needs a name, a price of £0 or more, and at least 1 ticket.",
          );
          return;
        }
        create.mutate();
      }}
    >
      <h1 className="font-display text-4xl font-extrabold tracking-tight">
        {listingType === "publicity" ? "List your free-entry event" : "Sell tickets to your show"}
      </h1>
      <p className="mt-1 text-[var(--dim)]">
        {listingType === "publicity"
          ? "No tickets to sell — a wedding, a party, a service, an open day? Prepay a one-off listing fee and people can find it here. Guests just turn up on the day — entry is sorted at the venue."
          : "List the show, set your ticket types and prices, and start collecting money. Every buyer gets a QR-code ticket for the door. You pay nothing upfront — Ticketzila takes a small cut of sales."}
      </p>
      {canDo(account, "promoter") ? (
        <p role="status" className="mt-3 rounded-2xl bg-[var(--green-soft)] px-4 py-3 text-sm font-medium text-[var(--green)]">Listing as <strong>{account.displayName}</strong> — this event will be tied to your account and appear under My events in your dashboard.</p>
      ) : (
        <div className="mt-3 rounded-2xl border border-[var(--gold)]/40 bg-[var(--gold-soft)] px-4 py-3 text-sm">
          <strong>Your account comes first, with “Sell tickets” on.</strong> Events are tied to your account so only you can promote them, see the money and invite door staff. Already have an account without it? Just switch it on in settings — no registering again.
          <button type="button" onClick={onNeedAccount} className="btn-accent ml-0 mt-2 block rounded-full px-4 py-2 font-display text-sm font-bold sm:ml-2 sm:mt-0 sm:inline-block">Set up / open my account</button>
        </div>
      )}

      <fieldset className="mt-5 rounded-2xl border-2 border-[var(--accent)]/30 bg-[var(--accent-soft)]/50 p-4" disabled={!canDo(account, "promoter")}>
        <legend className="px-1 font-display text-base font-extrabold">⭐ Promote this event?</legend>
        <label className="flex cursor-pointer items-start gap-3">
          <input type="checkbox" aria-label="Promote this event" className="mt-1 h-5 w-5 shrink-0 accent-[var(--accent)]" checked={promoted} onChange={(e) => setPromoted(e.target.checked)} />
          <span className="text-sm leading-relaxed">
            <strong>Yes — Promote it.</strong> Your event gets the big card in the homepage <strong>Promoted</strong> section, sits higher in listings and search, and carries a clear “Promoted” label.
            <span className="mt-1 block text-[var(--dim)]">The fee is <strong className="text-[var(--text)]">3% altogether</strong> on tickets sold — not 2% + 3%. Standard listings pay 2%; promoted listings pay 3% total, and that's the whole fee. You can switch promotion on or off later from your dashboard.</span>
          </span>
        </label>
      </fieldset>

      <div className="mt-5 grid gap-2 sm:grid-cols-2" role="group" aria-label="Listing type">
        <button
          type="button"
          aria-pressed={listingType === "ticketed"}
          onClick={() => pickListingType("ticketed")}
          className={`rounded-2xl border-2 p-4 text-left transition ${
            listingType === "ticketed"
              ? "border-[var(--accent)] bg-[var(--accent-soft)]"
              : "border-[var(--border)] bg-[var(--surface)]"
          }`}
        >
          <span className="font-display text-base font-extrabold">🎟️ Paid tickets</span>
          <span className="mt-0.5 block text-sm font-bold text-[var(--accent)]">Pay As You Earn</span>
          <span className="mt-0.5 block text-sm text-[var(--dim)]">
            Ticket types, prices and QR codes for the door. Nothing to pay upfront — Ticketzila takes <strong className="text-[var(--text)]">2% of ticket sales</strong> (3% total if promoted) and you keep the rest.
          </span>
        </button>
        <button
          type="button"
          aria-pressed={listingType === "publicity"}
          onClick={() => pickListingType("publicity")}
          className={`rounded-2xl border-2 p-4 text-left transition ${
            listingType === "publicity"
              ? "border-[var(--gold)] bg-[var(--gold-soft)]"
              : "border-[var(--border)] bg-[var(--surface)]"
          }`}
        >
          <span className="font-display text-base font-extrabold">💍 Free entry</span>
          <span className="mt-0.5 block text-sm font-bold text-[var(--gold)]">Prepay &amp; Keep It All</span>
          <span className="mt-0.5 block text-sm text-[var(--dim)]">
            No tickets to sell — a wedding, party, service or open day. You <strong className="text-[var(--text)]">prepay a one-off listing fee</strong> below and guests just turn up.
          </span>
        </button>
      </div>

      <div className="mt-5 grid gap-3">
        <label className="grid gap-1 text-sm font-medium">
          Show title
          <input {...FIELDS.createEvent.title} aria-label="Show title" className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. North East Soul Weekender" />
        </label>
        <label className="grid gap-1 text-sm font-medium">
          Promoter name (you or your company)
          <input {...FIELDS.createEvent.promoterName} aria-label="Promoter name" className={inputCls} value={promoterName} onChange={(e) => setPromoterName(e.target.value)} placeholder="e.g. Tyne Live Promotions" disabled={canDo(account, "promoter")} />
          {canDo(account, "promoter") && <span className="text-xs font-normal text-[var(--dim)]">Taken from your account so the event stays tied to you.</span>}
        </label>
        <label className="grid gap-1 text-sm font-medium">
          Category
          <select aria-label="Event category" className={inputCls} value={category} onChange={(e) => setCategory(e.target.value)}>
            {EVENT_CATEGORIES.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-sm font-medium">
            Venue
            <input {...FIELDS.createEvent.venue} aria-label="Venue" className={inputCls} value={venue} onChange={(e) => setVenue(e.target.value)} placeholder="e.g. The Fire Station" />
          </label>
          <label className="grid gap-1 text-sm font-medium">
            City
            <input {...FIELDS.createEvent.city} aria-label="City" className={inputCls} value={city} onChange={(e) => setCity(e.target.value)} placeholder="e.g. Sunderland" />
          </label>
          <label className="grid gap-1 text-sm font-medium">
            Date
            <input type="date" aria-label="Event date" className={inputCls} value={eventDate} onChange={(e) => setEventDate(e.target.value)} />
          </label>
          <label className="grid gap-1 text-sm font-medium">
            Start time
            <input type="time" aria-label="Event start time" className={inputCls} value={eventTime} onChange={(e) => setEventTime(e.target.value)} />
          </label>
        </div>
        <div>
          <p className="mb-1.5 text-sm font-medium">Exact location</p>
          <LocationPicker
            pinned={pinned}
            suggestedQuery={[venue, city].filter((s) => s.trim()).join(", ")}
            onPin={(place) => {
              setPinned(place);
              if (place) {
                if (!venue.trim()) setVenue(place.label);
                if (!city.trim() && place.city) setCity(place.city);
              }
            }}
          />
        </div>
        <label className="grid gap-1 text-sm font-medium">
          About the show
          <textarea {...FIELDS.createEvent.description} aria-label="About the show" className={`${inputCls} min-h-24`} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Line-up, doors, age limits, anything fans should know." />
        </label>
        <ImagePicker value={imageKey} onChange={setImageKey} />
      </div>

      {listingType === "ticketed" ? (
      <>
      <h2 className="font-display mt-8 text-[22px] font-bold tracking-tight">Ticket types</h2>
      <p className="text-sm text-[var(--dim)]">
        Different prices for different fans — early birds, general admission,
        VIP, or your own names.
      </p>
      <div className="mt-3 grid gap-3">
        {tiers.map((tier, i) => (
          <div key={i} className="grid grid-cols-[1fr_92px_92px_auto] items-end gap-2">
            <label className="grid gap-1 text-sm font-medium">
              Type name
              <input aria-label={`Ticket type ${i + 1} name`} className={inputCls} value={tier.name} onChange={(e) => setTier(i, { name: e.target.value })} />
            </label>
            <label className="grid gap-1 text-sm font-medium">
              Price (£)
              <input aria-label={`Ticket type ${i + 1} price in pounds`} inputMode="decimal" className={inputCls} value={tier.price} onChange={(e) => setTier(i, { price: e.target.value })} />
            </label>
            <label className="grid gap-1 text-sm font-medium">
              How many
              <input aria-label={`Ticket type ${i + 1} quantity`} inputMode="numeric" className={inputCls} value={tier.quantity} onChange={(e) => setTier(i, { quantity: e.target.value })} />
            </label>
            <button
              type="button"
              aria-label={`Remove ticket type ${i + 1}`}
              disabled={tiers.length <= 1}
              className="rounded-lg border border-[var(--border)] px-3 py-2.5 text-sm font-semibold disabled:opacity-40"
              onClick={() => setTiers((prev) => prev.filter((_, j) => j !== i))}
            >
              Remove
            </button>
          </div>
        ))}
      </div>
      {tiers.length < 6 && (
        <button
          type="button"
          className="mt-3 chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold shadow-[var(--shadow-card)]"
          onClick={() => setTiers((prev) => [...prev, { name: "", price: "", quantity: "50" }])}
        >
          + Add a ticket type
        </button>
      )}
      </>
      ) : (
      <>
      <h2 className="font-display mt-8 text-[22px] font-bold tracking-tight">Listing fee — Prepay &amp; Keep It All</h2>
      <p className="text-sm text-[var(--dim)]">
        One flat fee for the listing, prepaid now — no commission, no ticket
        sales, nothing more to pay. Pick how much presence you want.
      </p>
      <div className="mt-3 grid gap-2" role="radiogroup" aria-label="Free entry listing package">
        {PUBLICITY_PACKAGES.map((pkg) => (
          <button
            key={pkg.pence}
            type="button"
            role="radio"
            aria-checked={feePence === pkg.pence}
            onClick={() => setFeePence(pkg.pence)}
            className={`flex items-start justify-between gap-3 rounded-2xl border-2 p-4 text-left transition ${
              feePence === pkg.pence
                ? "border-[var(--gold)] bg-[var(--gold-soft)]"
                : "border-[var(--border)] bg-[var(--surface)]"
            }`}
          >
            <span>
              <span className="font-display text-base font-extrabold">{pkg.name}</span>
              <span className="mt-0.5 block text-sm text-[var(--dim)]">{pkg.blurb}</span>
            </span>
            <span className="font-display text-xl font-black">{money(pkg.pence)}</span>
          </button>
        ))}
      </div>
      <div className="mt-2">
        <p className="text-sm font-medium">Prepay the {money(feePence)} listing fee by card</p>
        <CardPaymentFields idPrefix="fee-card" value={feeCardPayment} onChange={setFeeCardPayment} submitted={feeCardSubmitted} />
      </div>
      <p className="mt-2 text-xs text-[var(--dim)]">
        Test checkout: no real payment is taken. The fee is recorded on your
        listing and in your promoter dashboard once the card format checks pass.
      </p>
      </>
      )}

      {formError && (
        <p role="alert" className="mt-4 text-sm font-medium text-[var(--accent)]">{formError}</p>
      )}
      <div className="mt-6 flex gap-2">
        <button type="submit" disabled={create.isPending} className="btn-accent rounded-full px-7 py-3 font-display text-base font-bold disabled:opacity-50">
          {create.isPending
            ? "Listing…"
            : listingType === "publicity"
              ? `Prepay ${money(feePence)} · List my event`
              : "List my show"}
        </button>
        <button type="button" onClick={onCancel} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-5 py-3 font-semibold shadow-[var(--shadow-card)]">
          Cancel
        </button>
      </div>
    </form>
  );
}

function CreateCampaignForm({
  account,
  onNeedAccount,
  onDone,
  onCancel,
}: {
  account: AccountItem | null;
  onNeedAccount: () => void;
  onDone: (id: number) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState("");
  const [organiserName, setOrganiserName] = useState(canDo(account, "organiser") ? (account?.displayName ?? "") : "");
  const [category, setCategory] = useState<string>("Medical & Health");
  const [beneficiary, setBeneficiary] = useState("");
  const [causeLine, setCauseLine] = useState("");
  const [story, setStory] = useState("");
  const [goal, setGoal] = useState("5000");
  const [imageKey, setImageKey] = useState("medical");
  const [feeModel, setFeeModel] = useState<"share" | "prepaid">("share");
  const [feePence, setFeePence] = useState<number>(2500);
  const [feeCardPayment, setFeeCardPayment] = useState<CardPaymentState>(emptyCardPayment());
  const [feeCardSubmitted, setFeeCardSubmitted] = useState(false);
  const [formError, setFormError] = useState("");

  const create = useMutation({
    mutationFn: async () =>
      await api.createCampaign({
        title: title.trim(),
        organiserName: organiserName.trim(),
        organiserAccountId: canDo(account, "organiser") ? (account?.id ?? null) : null,
        feeModel,
        listingFeePence: feeModel === "prepaid" ? feePence : 0,
        category: category as (typeof CAMPAIGN_CATEGORIES)[number],
        beneficiary: beneficiary.trim(),
        causeLine: causeLine.trim(),
        story: story.trim(),
        goalPence: Math.round(Number(goal) * 100),
        imageKey,
      }),
    onSuccess: (d) => onDone(d.id),
    onError: (e) => setFormError(e.message),
  });

  return (
    <form
      className="card-elev mx-auto mt-6 max-w-2xl rounded-[26px] p-6 shadow-[var(--shadow-lift)] sm:p-8"
      onSubmit={(e) => {
        e.preventDefault();
        setFormError("");
        if (!canDo(account, "organiser")) {
          setFormError("Set up your account with “Raise funds” switched on first — use the button at the top of this form, then come back to start.");
          return;
        }
        if (!title.trim() || !organiserName.trim() || !beneficiary.trim() || !causeLine.trim()) {
          setFormError("Fill in the title, your name, who it's for, and the cause line.");
          return;
        }
        if (!Number.isFinite(Number(goal)) || Number(goal) < 1) {
          setFormError("Set a goal of at least £1.");
          return;
        }
        if (feeModel === "prepaid") {
          setFeeCardSubmitted(true);
          if (!isCardPaymentValid(feeCardPayment)) {
            setFormError("Check your card details — the fields highlighted above need fixing to prepay the listing fee.");
            return;
          }
        }
        create.mutate();
      }}
    >
      <h1 className="font-display text-4xl font-extrabold tracking-tight">Start a fundraiser</h1>
      <p className="mt-1 text-[var(--dim)]">
        Raise money for a person, a treatment, a project — any cause. Donors
        get a printable receipt, and you can post updates as it grows.
      </p>
      {canDo(account, "organiser") ? (
        <p role="status" className="mt-3 rounded-2xl bg-[var(--green-soft)] px-4 py-3 text-sm font-medium text-[var(--green)]">Starting as <strong>{account.displayName}</strong> — this fundraiser will be tied to your account and appear under My fundraisers in your dashboard, with its donors, updates and payout details.</p>
      ) : (
        <div className="mt-3 rounded-2xl border border-[var(--gold)]/40 bg-[var(--gold-soft)] px-4 py-3 text-sm">
          <strong>Your account comes first, with “Raise funds” on.</strong> Fundraisers are tied to your account so donors can trust who's behind the cause, and so your dashboard tracks its donations and updates. Already have an account without it? Just switch it on in settings — no registering again.
          <button type="button" onClick={onNeedAccount} className="btn-gold ml-0 mt-2 block rounded-full px-4 py-2 font-display text-sm font-bold sm:ml-2 sm:mt-0 sm:inline-block">Set up / open my account</button>
        </div>
      )}
      <h2 className="font-display mt-6 text-[22px] font-bold tracking-tight">How is it paid for?</h2>
      <p className="text-sm text-[var(--dim)]">Fundraisers use Ticketzila's two ways to list. Your choice is badged on the fundraiser page, so donors can see it before they give.</p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2" role="group" aria-label="Fundraiser fee plan">
        <button
          type="button"
          aria-pressed={feeModel === "share"}
          onClick={() => setFeeModel("share")}
          className={`rounded-2xl border-2 p-4 text-left transition ${feeModel === "share" ? "border-[var(--gold)] bg-[var(--gold-soft)]" : "border-[var(--border)] bg-[var(--surface)]"}`}
        >
          <span className="font-display text-base font-extrabold">🤝 Share the Raise</span>
          <span className="mt-0.5 block text-sm font-bold text-[var(--gold)]">Pay As You Earn</span>
          <span className="mt-0.5 block text-sm text-[var(--dim)]"><strong className="text-[var(--text)]">Nothing to pay upfront.</strong> Ticketzila takes <strong className="text-[var(--text)]">{FUNDRAISER_CUT_PCT}% of the donations</strong> as they come in — you receive the rest. Best when you're not sure how much you'll raise.</span>
        </button>
        <button
          type="button"
          aria-pressed={feeModel === "prepaid"}
          onClick={() => setFeeModel("prepaid")}
          className={`rounded-2xl border-2 p-4 text-left transition ${feeModel === "prepaid" ? "border-[var(--green)] bg-[var(--green-soft)]" : "border-[var(--border)] bg-[var(--surface)]"}`}
        >
          <span className="font-display text-base font-extrabold">💚 Prepaid in Full</span>
          <span className="mt-0.5 block text-sm font-bold text-[var(--green)]">Prepay &amp; Keep It All</span>
          <span className="mt-0.5 block text-sm text-[var(--dim)]">You <strong className="text-[var(--text)]">prepay a one-off listing fee</strong> below, and <strong className="text-[var(--text)]">keep 100% of every donation</strong> — no percentage is ever taken. Best when you expect to raise a lot.</span>
        </button>
      </div>

      <div className="mt-5 grid gap-3">
        <label className="grid gap-1 text-sm font-medium">
          Fundraiser title
          <input {...FIELDS.createCampaign.title} aria-label="Fundraiser title" className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Help Mr Ade Get His Cancer Treatment" />
        </label>
        <label className="grid gap-1 text-sm font-medium">
          Your name (organiser)
          <input {...FIELDS.createCampaign.organiserName} aria-label="Organiser name" className={inputCls} value={organiserName} onChange={(e) => setOrganiserName(e.target.value)} placeholder="Your full name" disabled={canDo(account, "organiser")} />
          {canDo(account, "organiser") && <span className="text-xs font-normal text-[var(--dim)]">Taken from your account so the fundraiser stays tied to you.</span>}
        </label>
        <label className="grid gap-1 text-sm font-medium">
          Category
          <select aria-label="Fundraiser category" className={inputCls} value={category} onChange={(e) => setCategory(e.target.value)}>
            {CAMPAIGN_CATEGORIES.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm font-medium">
          Who is the money for?
          <input {...FIELDS.createCampaign.beneficiary} aria-label="Who the money is for" className={inputCls} value={beneficiary} onChange={(e) => setBeneficiary(e.target.value)} placeholder="e.g. Mr Ade, our neighbour in Sunderland" />
        </label>
        <label className="grid gap-1 text-sm font-medium">
          Cause line — finishes the sentence on every donor's receipt:
          “I have just been part of …”
          <input {...FIELDS.createCampaign.causeLine} aria-label="Cause line for receipts" className={inputCls} value={causeLine} onChange={(e) => setCauseLine(e.target.value)} placeholder="e.g. raising the funds to cure his cancer" />
        </label>
        <label className="grid gap-1 text-sm font-medium">
          Goal (£)
          <input aria-label="Fundraising goal in pounds" inputMode="decimal" className={inputCls} value={goal} onChange={(e) => setGoal(e.target.value)} />
        </label>
        <label className="grid gap-1 text-sm font-medium">
          The story
          <textarea {...FIELDS.createCampaign.story} aria-label="The story" className={`${inputCls} min-h-28`} value={story} onChange={(e) => setStory(e.target.value)} placeholder="Tell people what's happened, what the money will do, and why it matters." />
        </label>
        <ImagePicker value={imageKey} onChange={setImageKey} />
      </div>
      {feeModel === "prepaid" ? (
        <>
          <h2 className="font-display mt-8 text-[22px] font-bold tracking-tight">Prepay the listing fee</h2>
          <p className="text-sm text-[var(--dim)]">Prepaid in Full fundraisers are only listed once this one-off fee is paid. After that, every donation is yours — Ticketzila takes nothing from what you raise.</p>
          <div className="mt-3 grid gap-2" role="radiogroup" aria-label="Prepaid in Full package">
            {FUNDRAISER_PACKAGES.map((pkg) => (
              <button
                key={pkg.pence}
                type="button"
                role="radio"
                aria-checked={feePence === pkg.pence}
                onClick={() => setFeePence(pkg.pence)}
                className={`flex items-start justify-between gap-3 rounded-2xl border-2 p-4 text-left transition ${feePence === pkg.pence ? "border-[var(--gold)] bg-[var(--gold-soft)]" : "border-[var(--border)] bg-[var(--surface)]"}`}
              >
                <span>
                  <span className="font-display text-base font-extrabold">{pkg.name}</span>
                  <span className="mt-0.5 block text-sm text-[var(--dim)]">{pkg.blurb}</span>
                </span>
                <span className="font-display text-xl font-black">{money(pkg.pence)}</span>
              </button>
            ))}
          </div>
          <div className="mt-2">
            <p className="text-sm font-medium">Prepay the {money(feePence)} listing fee by card</p>
            <CardPaymentFields idPrefix="campaign-fee-card" value={feeCardPayment} onChange={setFeeCardPayment} submitted={feeCardSubmitted} />
          </div>
          <p className="mt-2 text-xs text-[var(--dim)]">Test checkout: no real payment is taken. The prepaid fee is recorded on your fundraiser and in your dashboard once the card format checks pass.</p>
        </>
      ) : (
        <div className="mt-8 rounded-2xl border border-[var(--gold)]/40 bg-[var(--gold-soft)] p-5">
          <h2 className="font-display text-lg font-extrabold">No upfront fee on Share the Raise</h2>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            You pay nothing now. As donations come in, Ticketzila takes {FUNDRAISER_CUT_PCT}% of each one and you receive the rest — on a {money(Math.round(Number(goal || 0) * 100))} goal fully raised, that's {money(Math.round(Number(goal || 0) * 100 * FUNDRAISER_CUT_PCT / 100))} in fees and {money(Math.round(Number(goal || 0) * 100 * (100 - FUNDRAISER_CUT_PCT) / 100))} to your cause. Your dashboard shows the running totals. (Test version: donations are demo donations, no real money moves.)
          </p>
        </div>
      )}
      {formError && (
        <p role="alert" className="mt-4 text-sm font-medium text-[var(--accent)]">{formError}</p>
      )}
      <div className="mt-6 flex gap-2">
        <button type="submit" disabled={create.isPending} className="btn-gold rounded-full px-7 py-3 font-display text-base font-bold disabled:opacity-50">
          {create.isPending ? "Starting…" : feeModel === "prepaid" ? `Prepay ${money(feePence)} · Start fundraising` : "Start fundraising — no upfront fee"}
        </button>
        <button type="button" onClick={onCancel} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-5 py-3 font-semibold shadow-[var(--shadow-card)]">
          Cancel
        </button>
      </div>
    </form>
  );
}

// ---------- voting ----------

const CONTEST_FEE_PACKAGES = [
  { pence: 1000, name: "Starter", blurb: "For small contests — a class, a club, a team vote. Prepaid before voting opens." },
  { pence: 2500, name: "Standard", blurb: "For community awards and talent shows expecting a bigger turnout. Prepaid before voting opens." },
  { pence: 5000, name: "Premium", blurb: "For large contests and headline votes. Prepaid before voting opens." },
];

export const PAID_VOTE_COMMISSION_PCT = 10;

const ELIGIBILITY_OPTIONS: { mode: "open" | "email" | "access_code" | "registered"; title: string; blurb: string }[] = [
  { mode: "open", title: "Open to everyone", blurb: "Anyone can vote. We still take each voter's email and allow one vote per email in free contests, so one person can't quietly vote again and again." },
  { mode: "email", title: "One vote per email address", blurb: "The voter's email is their voter ID: one email, one vote. Best for most talent shows, awards and community votes." },
  { mode: "access_code", title: "Voting code required", blurb: "You set a code and share it only with your voters — members, students, staff. Voters enter the code plus their email; still one vote per email in free contests." },
  { mode: "registered", title: "Registered voters only", blurb: "You provide the list of voter emails in advance — your electoral roll. Only emails on the list can vote, once each. Best for AGMs, unions, schools and any vote where the electorate is fixed." },
];

function VoteTypeBadge({ contest, dark = false }: { contest: { voteType: string; votePricePence: number }; dark?: boolean }) {
  if (contest.voteType === "paid") {
    return <span className="btn-gold inline-flex rounded-full px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.1em]">Paid vote · {money(contest.votePricePence)} per vote</span>;
  }
  return <span className={`inline-flex rounded-full px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.1em] ${dark ? "bg-emerald-500/25 text-emerald-200" : "bg-[var(--green-soft)] text-[var(--green)]"}`}>Free vote</span>;
}

function ContestStatusBadge({ status }: { status: string }) {
  if (status === "open") return <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--green-soft)] px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.1em] text-[var(--green)]"><span className="pulse-dot inline-block h-2 w-2 rounded-full bg-emerald-500" aria-hidden /> Voting open</span>;
  if (status === "scheduled") return <span className="inline-flex rounded-full bg-[var(--gold-soft)] px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.1em] text-[var(--gold)]">Opens soon</span>;
  return <span className="inline-flex rounded-full bg-[var(--surface-alt)] px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.1em] text-[var(--dim)]">Closed</span>;
}

/** The plain-English answer to "how do we restrict who can vote?" — shown
 *  on the Voting home page and inside the create-contest form. */
function EligibilityGuide() {
  return (
    <section aria-label="Who can vote, and what a real election would need" className="card-elev mt-10 rounded-[26px] p-6 sm:p-8">
      <h2 className="font-display text-2xl font-extrabold tracking-tight">Who can vote? Restricting voters, explained</h2>
      <p className="mt-2 max-w-3xl text-[15px] leading-relaxed text-[var(--dim)]">
        Every Ticketzila contest states its rule on its page, and the rule is enforced when a vote is cast — not just written down.
        The organiser picks one of four levels when listing:
      </p>
      <div className="mt-4 grid gap-3 md:grid-cols-2">
        {ELIGIBILITY_OPTIONS.map((o) => (
          <div key={o.mode} className="rounded-2xl border border-[var(--border)] bg-[var(--surface-alt)]/50 p-4">
            <p className="font-display text-[15px] font-extrabold">{o.title}</p>
            <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">{o.blurb}</p>
          </div>
        ))}
      </div>
      <div className="mt-5 rounded-2xl border border-[var(--gold)]/40 bg-[var(--gold-soft)] p-5">
        <p className="font-display text-base font-extrabold">What about a real country election?</p>
        <div className="mt-2 grid gap-4 text-sm leading-relaxed text-[var(--dim)] md:grid-cols-2">
          <div>
            <p className="font-bold text-[var(--text)]">What you would need</p>
            <ul className="mt-1.5 grid gap-1.5">
              <li>• The <strong>official electoral register</strong> for the area — the legal list of who is entitled to vote, supplied or checked by the electoral authority, not typed in by an organiser.</li>
              <li>• <strong>Government ID verification</strong> for each voter — passport or driving licence checked through a certified identity provider, proving the person is who they claim to be.</li>
              <li>• <strong>Eligibility checks</strong> — citizenship, age (18+), and address within the constituency, taken from the register.</li>
              <li>• A <strong>unique voter credential</strong> tied to the person's official voter record, so one person gets exactly one vote even across devices.</li>
              <li>• <strong>Independent audit and certification</strong> of the count, plus a legal basis for running the election at all.</li>
            </ul>
          </div>
          <div>
            <p className="font-bold text-[var(--text)]">Where Ticketzila stands</p>
            <p className="mt-1.5">
              Ticketzila's <strong>Registered voters only</strong> mode is the same shape — a fixed list, one vote per person on it — but the list is the organiser's own,
              and Ticketzila does not check government ID or any official register. That is right for talent shows, awards, school, club and community votes.
              It is <strong>not</strong> a system for a binding national or local government election: for that, the electoral authority's register and certified ID
              verification would have to be connected and the process legally approved first.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

function VotingHome({ onOpen, onStartVote }: { onOpen: (id: number) => void; onStartVote: () => void }) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [visible, setVisible] = useState(9);
  const contests = useQuery({
    queryKey: ["contests", { query, category }],
    queryFn: () => api.listContests({ query, category }),
    refetchInterval: 15_000,
  });
  useEffect(() => { setVisible(9); }, [query, category]);
  const list = contests.data?.contests ?? [];
  const openCount = list.filter((c) => c.status === "open").length;
  // One list, open contests first — visitors only need to know whether
  // a contest is open and whether voting costs them anything (the
  // "Free vote" / "Paid vote · £X per vote" badge on each card). How the
  // organiser paid for the listing is not shown here.
  const statusRank = (c: { status: string }) => (c.status === "open" ? 0 : c.status === "scheduled" ? 1 : 2);
  const sorted = [...list].sort((a, b) => statusRank(a) - statusRank(b));
  const shown = sorted.slice(0, visible);

  return (
    <div>
      <section className="relative mt-5 overflow-hidden rounded-[26px] shadow-[var(--shadow-lift)]" style={{ background: "var(--grad-ink)" }}>
        <div className="dot-grid absolute inset-0" aria-hidden />
        <div className="motion-orb right-[-40px] top-[-60px] h-52 w-52 bg-[#178a52]/30" aria-hidden />
        <div className="relative p-6 text-[var(--on-ink)] sm:p-10">
          <span className="inline-flex items-center gap-2 rounded-full bg-emerald-500/25 px-3 py-1 text-[11px] font-extrabold uppercase tracking-[0.12em] text-emerald-200">
            <span className="pulse-dot inline-block h-2 w-2 rounded-full bg-emerald-400" aria-hidden />
            Voting · {openCount} contest{openCount === 1 ? "" : "s"} open now
          </span>
          <h1 className="font-display mt-4 max-w-2xl text-4xl font-extrabold leading-[0.98] tracking-tight sm:text-5xl">
            Your vote, counted <span className="font-serif-i tz-grad-text pr-1">live.</span>
          </h1>
          <p className="mt-3 max-w-xl text-base leading-relaxed text-[var(--on-ink-dim)]">
            Talent shows, awards, school and community votes — every contest shows its rules, who is allowed to vote,
            a live counter in front of every contestant, and a closing time. When the time is up, voting closes by itself.
          </p>
          <button type="button" onClick={onStartVote} className="btn-gold mt-6 rounded-full px-6 py-3 font-display text-base font-bold">
            Start a voting contest
          </button>
        </div>
      </section>

      <div className="mt-10 flex flex-col gap-3 sm:flex-row sm:items-end">
        <div>
          <h2 className="font-display text-[28px] font-extrabold leading-none tracking-tight">Voting contests</h2>
          <p className="mt-1.5 text-sm text-[var(--dim)]">Open contests first. Counters update every few seconds while voting is live.</p>
        </div>
        <label className="relative sm:ml-auto">
          <span className="sr-only">Search voting contests</span>
          <svg className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-[var(--dim)]" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
          <input
            {...FIELDS.listContests.query}
            aria-label="Search voting contests"
            className="field w-full rounded-full border border-[var(--border)] bg-[var(--surface)] py-2.5 pl-10 pr-4 shadow-[var(--shadow-card)] sm:w-80"
            placeholder="Search contests, contestants, organisers…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>

      <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label="Voting categories">
        {["", ...VOTING_CATEGORIES].map((c) => (
          <button
            key={c || "all"}
            type="button"
            aria-pressed={category === c}
            onClick={() => setCategory(c)}
            className={`chip-btn rounded-full px-4 py-2 text-sm font-semibold ${category === c ? "btn-ink" : "border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]"}`}
          >
            {c || "All contests"}
          </button>
        ))}
      </div>

      {contests.isPending && <ListSkeleton />}
      {contests.isError && <p className="mt-8 font-medium text-[var(--accent)]">Contests couldn't load. Try again in a moment.</p>}
      {contests.isSuccess && list.length === 0 && (
        <div className="mt-8 rounded-[22px] border-2 border-dashed border-[var(--border-strong)] bg-[var(--surface)]/60 p-8 text-center">
          <p className="font-display text-lg font-extrabold">No contests yet{category ? ` in ${category}` : ""}{query ? ` matching “${query}”` : ""}</p>
          <p className="mt-1 text-sm text-[var(--dim)]">Organisers start one with the “Start a voting contest” button — list the contestants, set the rules and the times, and choose whether voters pay per vote or vote free.</p>
        </div>
      )}

      {contests.isSuccess && list.length > 0 && (
        <>
          <div className="mt-8 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {shown.map((contest) => (
              <ContestCard key={contest.id} contest={contest} onOpen={onOpen} />
            ))}
          </div>
          {sorted.length > visible && (
            <div className="mt-8 text-center">
              <button type="button" onClick={() => setVisible((v) => v + 9)} className="btn-ink rounded-full px-6 py-3 font-display text-base font-bold">
                Show more contests ({sorted.length - visible} more)
              </button>
            </div>
          )}
        </>
      )}

      <EligibilityGuide />
    </div>
  );
}

function ContestCard({ contest, onOpen }: { contest: ContestItem; onOpen: (id: number) => void }) {
  const leader = contest.contestants[0];
  return (
    <article className="card-elev card-hover overflow-hidden rounded-[22px]">
      <button type="button" onClick={() => onOpen(contest.id)} className="block w-full text-left" aria-label={`View voting contest ${contest.title}`}>
        <div className="relative overflow-hidden">
          <ListingImage imageKey={contest.imageKey} title={contest.title} className="card-img h-44 w-full object-cover" />
          <span className="absolute left-3 top-3 rounded-full bg-black/55 px-2.5 py-1 text-[11px] font-bold uppercase tracking-[0.1em] text-white backdrop-blur">{contest.category}</span>
          <span className="absolute right-3 top-3"><VoteTypeBadge contest={contest} /></span>
        </div>
        <div className="p-5">
          <div className="flex flex-wrap items-center gap-2">
            <ContestStatusBadge status={contest.status} />
            {contest.status === "open" && <span className="text-xs font-bold text-[var(--dim)]">{timeLeft(contest.closesAt, Date.now())}</span>}
            {contest.status === "scheduled" && <span className="text-xs font-bold text-[var(--dim)]">Opens {formatInstant(contest.opensAt)}</span>}
            {contest.status === "closed" && <span className="text-xs font-bold text-[var(--dim)]">Closed {formatInstant(contest.closesAt)}</span>}
          </div>
          <h3 className="font-display mt-2.5 text-[21px] font-bold leading-tight tracking-tight">{contest.title}</h3>
          <p className="mt-1 text-[13px] font-medium text-[var(--dim)]">{contest.eligibilityLabel}</p>
          {leader && contest.totalVotes > 0 ? (
            <p className="mt-3 flex items-baseline gap-2 text-sm">
              <span className="font-display text-2xl font-black tabular-nums text-[var(--accent)]">{leader.votes}</span>
              <span className="min-w-0"><span className="block truncate font-bold leading-tight">👑 {leader.name} leads</span><span className="text-xs text-[var(--dim)]">{contest.totalVotes} vote{contest.totalVotes === 1 ? "" : "s"} cast · {contest.contestants.length} contestants</span></span>
            </p>
          ) : (
            <p className="mt-3 text-sm text-[var(--dim)]">{contest.contestants.length} contestants · no votes yet — be the first.</p>
          )}
          <div className="mt-4 flex items-center justify-between border-t border-[var(--border)] pt-3.5 text-sm">
            <span className="text-[var(--dim)]">by {contest.organiserName}</span>
            <span className="btn-ink inline-flex items-center gap-1 rounded-full px-3.5 py-1.5 text-[13px] font-bold">{contest.status === "open" ? "Vote now" : "View contest"}</span>
          </div>
        </div>
      </button>
    </article>
  );
}

function ContestDetail({ id, onBack }: { id: number; onBack: () => void }) {
  const queryClient = useQueryClient();
  const contestQuery = useQuery({
    queryKey: ["contest", id],
    queryFn: () => api.getContest({ id }),
    refetchInterval: 10_000,
  });
  const contest = contestQuery.data?.contest;
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const [selected, setSelected] = useState<number | null>(null);
  const [voterName, setVoterName] = useState("");
  const [voterEmail, setVoterEmail] = useState("");
  const [accessCode, setAccessCode] = useState("");
  const [quantity, setQuantity] = useState(1);
  const [cardPayment, setCardPayment] = useState<CardPaymentState>(emptyCardPayment());
  const [cardSubmitted, setCardSubmitted] = useState(false);
  const [formError, setFormError] = useState("");
  const [votedMsg, setVotedMsg] = useState("");
  // Two-step voting: step 1 collects who is voting; step 2 verifies the
  // email with the 6-digit code we emailed (requestVoteCode) before the
  // vote — or, for paid votes, the card payment — can happen. The code
  // is never shown in the UI beyond the input the voter types into.
  const [voteStep, setVoteStep] = useState<"details" | "code">("details");
  const [verificationCode, setVerificationCode] = useState("");
  const [codeSentAt, setCodeSentAt] = useState<number | null>(null);
  useEffect(() => {
    if (selected == null && contest && contest.contestants.length > 0) {
      setSelected(contest.contestants[0]?.id ?? null);
    }
  }, [contest, selected]);

  const vote = useMutation({
    mutationFn: async () =>
      await api.castVote({
        contestId: id,
        contestantId: selected ?? 0,
        voterName: voterName.trim(),
        voterEmail: voterEmail.trim(),
        accessCode: accessCode.trim(),
        verificationCode: verificationCode.trim(),
        quantity: contest?.voteType === "paid" ? quantity : 1,
      }),
    onSuccess: (d) => {
      setFormError("");
      setVotedMsg(
        d.votesCast > 1
          ? `Done — ${d.votesCast} paid votes counted (${money(d.totalPaidPence)} in this demo checkout). The counters above have moved.`
          : "Done — your vote is counted. The counters above have moved.",
      );
      setVoteStep("details");
      setVerificationCode("");
      setCodeSentAt(null);
      queryClient.invalidateQueries({ queryKey: ["contest", id] });
      queryClient.invalidateQueries({ queryKey: ["leaderboards"] });
    },
    onError: (e) => setFormError(e.message),
  });

  const requestCode = useMutation({
    mutationFn: async () =>
      await api.requestVoteCode({
        contestId: id,
        voterEmail: voterEmail.trim(),
        accessCode: accessCode.trim(),
      }),
    onSuccess: () => {
      setFormError("");
      setCodeSentAt(Date.now());
      setVoteStep("code");
    },
    onError: (e) => setFormError(e.message),
  });

  if (contestQuery.isPending) return <PageSkeleton onBack={onBack} />;
  if (!contest) return <div className="mx-auto mt-10 max-w-3xl"><BackButton onBack={onBack} /><p className="mt-6 font-medium text-[var(--accent)]">That contest could not be found.</p></div>;

  const closesMs = new Date(contest.closesAt).getTime();
  const effectiveStatus = contest.status === "open" && nowMs >= closesMs ? "closed" : contest.status;
  const secsLeft = Math.max(0, Math.floor((closesMs - nowMs) / 1000));
  const countdown = effectiveStatus === "open"
    ? `${Math.floor(secsLeft / 3600)}h ${String(Math.floor((secsLeft % 3600) / 60)).padStart(2, "0")}m ${String(secsLeft % 60).padStart(2, "0")}s left`
    : effectiveStatus === "scheduled"
      ? `Opens ${formatInstant(contest.opensAt)}`
      : "Voting is closed";
  const leaderVotes = contest.contestants[0]?.votes ?? 0;
  const isPaid = contest.voteType === "paid";
  // Verification-code timing, ticking on the same 1-second clock as the
  // voting countdown above: the code expires 10 minutes after it was
  // sent, and a new one can't be requested for 60 seconds.
  const codeExpiresMs = codeSentAt == null ? null : codeSentAt + 10 * 60_000;
  const codeSecsLeft = codeExpiresMs == null ? 0 : Math.max(0, Math.floor((codeExpiresMs - nowMs) / 1000));
  const codeCountdown =
    codeExpiresMs == null
      ? ""
      : codeSecsLeft > 0
        ? `Code expires in ${Math.floor(codeSecsLeft / 60)}:${String(codeSecsLeft % 60).padStart(2, "0")}`
        : "That code has expired — request a new one.";
  const resendWaitSecs = codeSentAt == null ? 0 : Math.max(0, Math.ceil((60_000 - (nowMs - codeSentAt)) / 1000));
  const selectedContestant = contest.contestants.find((ct) => ct.id === selected) ?? null;

  return (
    <div className="mx-auto mt-6 max-w-4xl">
      <BackButton onBack={onBack} />
      <div className="relative mt-4 overflow-hidden rounded-[26px] shadow-[var(--shadow-lift)]">
        <ListingImage imageKey={contest.imageKey || "concert"} title={contest.title} className="h-52 w-full object-cover sm:h-64" />
        <div className="hero-shade absolute inset-0" />
        <div className="absolute inset-x-0 bottom-0 p-5 text-white sm:p-7">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full bg-white/15 px-3 py-1 text-[11px] font-bold uppercase tracking-[0.12em] backdrop-blur">{contest.category}</span>
            <VoteTypeBadge contest={contest} dark />
            <span className="rounded-full bg-white/15 px-3 py-1 text-[11px] font-bold uppercase tracking-[0.12em] backdrop-blur">{contest.totalVotes} votes cast</span>
          </div>
          <h1 className="font-display mt-2.5 text-3xl font-extrabold leading-[0.98] tracking-tight sm:text-5xl">{contest.title}</h1>
          <p className="mt-1.5 text-sm font-medium text-white/90">by {contest.organiserName}</p>
        </div>
      </div>

      <div className="mt-5 grid gap-5 lg:grid-cols-[1.5fr_1fr]">
        <div>
          <section aria-label="Live standings" className="card-elev rounded-[26px] p-5 sm:p-6">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="font-display text-xl font-extrabold tracking-tight">Live standings</h2>
              <ContestStatusBadge status={effectiveStatus} />
              <span className="ml-auto font-display text-sm font-extrabold tabular-nums" aria-live="off">{countdown}</span>
            </div>
            <p className="mt-1 text-[13px] text-[var(--dim)]">
              {effectiveStatus === "open" ? "Updating every 10 seconds as votes come in — the number in front of each contestant is their live vote count." : effectiveStatus === "scheduled" ? `Voting opens ${formatInstant(contest.opensAt)} and closes automatically at ${formatInstant(contest.closesAt)}.` : `Voting closed at ${formatInstant(contest.closesAt)} — these are the final standings.`}
            </p>
            <ol className="mt-4 grid gap-3">
              {contest.contestants.map((ct, i) => (
                <li key={ct.id} className="motion-card-in" style={{ animationDelay: `${i * 0.06}s` }}>
                  <div className="flex items-baseline gap-3">
                    <span className="font-display w-14 shrink-0 text-right text-[26px] font-black tabular-nums leading-none text-[var(--accent)]" aria-label={`${ct.votes} votes`}>{ct.votes}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-display text-base font-bold leading-tight">{i === 0 && contest.totalVotes > 0 ? "👑 " : ""}{ct.name}</span>
                      {ct.bio && <span className="block truncate text-xs text-[var(--dim)]">{ct.bio}</span>}
                    </span>
                    <span className="shrink-0 text-sm font-extrabold tabular-nums">{ct.pct}%</span>
                  </div>
                  <div className="progress-track ml-[68px] mt-1.5 h-2.5 overflow-hidden rounded-full" role="progressbar" aria-valuenow={Math.round(ct.pct)} aria-valuemin={0} aria-valuemax={100} aria-label={`${ct.name} share of the vote`}>
                    <span className="block h-full rounded-full" style={{ width: `${leaderVotes > 0 ? Math.max(3, Math.round((ct.votes / leaderVotes) * 100)) : 0}%`, background: "linear-gradient(90deg,#4cc084,#178a52)", transition: "width 0.8s cubic-bezier(0.22,1,0.36,1)" }} />
                  </div>
                </li>
              ))}
            </ol>
          </section>

          {contest.description && (
            <section className="card-elev mt-5 rounded-[26px] p-5 sm:p-6" aria-label="About this contest">
              <h2 className="font-display text-lg font-extrabold">About this contest</h2>
              <p className="mt-1.5 whitespace-pre-line text-[15px] leading-relaxed text-[var(--dim)]">{contest.description}</p>
            </section>
          )}

          <section className="card-elev mt-5 rounded-[26px] p-5 sm:p-6" aria-label="Rules and who can vote">
            <h2 className="font-display text-lg font-extrabold">Rules &amp; who can vote</h2>
            <p className="mt-2 inline-flex rounded-full bg-[var(--green-soft)] px-3 py-1 text-xs font-extrabold text-[var(--green)]">🗳️ {contest.eligibilityLabel}</p>
            <p className="mt-1 inline-flex rounded-full bg-[var(--surface-alt)] px-3 py-1 text-xs font-extrabold">{isPaid ? `Paid vote — ${money(contest.votePricePence)} per vote · buy up to 100 at a time` : "Free vote — one vote per person, counted by verified email"}</p>
            <p className="mt-3 whitespace-pre-line text-[15px] leading-relaxed text-[var(--dim)]">{contest.rules}</p>
            <ul className="mt-3 grid gap-1.5 text-sm text-[var(--dim)]">
              <li>• Voting window: {formatInstant(contest.opensAt)} → {formatInstant(contest.closesAt)} — it closes automatically when the time is up; late votes are refused.</li>
              <li>• Before your vote counts, we email a 6-digit code to the address you give — enter it to prove the email is yours. A made-up address can't vote, and the code only works for this contest, expires after 10 minutes, and can't be reused.</li>
              <li>• Opens/closes are enforced by the server clock, not your device.</li>
              {contest.eligibilityMode === "registered" && <li>• Your email must be on the organiser's registered voters list — if it isn't, the vote is refused and the organiser is the person to ask.</li>}
              {contest.eligibilityMode === "access_code" && <li>• You need the voting code the organiser shared with their voters.</li>}
            </ul>
          </section>
        </div>

        <aside className="card-elev h-fit rounded-[26px] p-5 shadow-[var(--shadow-lift)] sm:p-6 lg:sticky lg:top-40" aria-label="Cast your vote">
          <h2 className="font-display text-xl font-extrabold tracking-tight">{effectiveStatus === "open" ? "Cast your vote" : effectiveStatus === "scheduled" ? "Voting hasn't opened yet" : "Voting has closed"}</h2>
          {effectiveStatus === "open" ? (
            <form
              className="mt-3 grid gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                setFormError("");
                setVotedMsg("");
                if (voteStep === "details") {
                  if (selected == null) { setFormError("Pick a contestant first."); return; }
                  if (!voterName.trim()) { setFormError("Add your name so the organiser can see who voted."); return; }
                  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(voterEmail.trim())) { setFormError("Enter a valid email address — we'll send your voting code there."); return; }
                  if (contest.eligibilityMode === "access_code" && !accessCode.trim()) { setFormError("This contest needs its voting code — the organiser shares it with their voters."); return; }
                  requestCode.mutate();
                  return;
                }
                if (!/^\d{6}$/.test(verificationCode.trim())) { setFormError("Enter the 6-digit code from the email we sent you."); return; }
                if (isPaid) {
                  setCardSubmitted(true);
                  if (!isCardPaymentValid(cardPayment)) { setFormError(`Check your card details — paid votes are charged ${money(contest.votePricePence)} per vote before they count.`); return; }
                }
                vote.mutate();
              }}
            >
              {voteStep === "details" ? (
                <>
                  <fieldset>
                    <legend className="text-sm font-medium">Your contestant</legend>
                    <div className="mt-1.5 grid gap-1.5" role="radiogroup" aria-label="Choose a contestant">
                      {contest.contestants.map((ct) => (
                        <label key={ct.id} className={`flex cursor-pointer items-center gap-2.5 rounded-xl border-2 px-3.5 py-2.5 ${selected === ct.id ? "border-[var(--green)] bg-[var(--green-soft)]" : "border-[var(--border)]"}`}>
                          <input type="radio" name="contestant" aria-label={`Vote for ${ct.name}`} className="h-4 w-4 shrink-0 accent-emerald-600" checked={selected === ct.id} onChange={() => setSelected(ct.id)} />
                          <span className="min-w-0 flex-1 truncate text-sm font-bold">{ct.name}</span>
                          <span className="shrink-0 font-display text-sm font-black tabular-nums">{ct.votes}</span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                  <label className="grid gap-1 text-sm font-medium">Your name
                    <input {...FIELDS.castVote.voterName} aria-label="Your name" className={inputCls} value={voterName} onChange={(e) => setVoterName(e.target.value)} placeholder="e.g. Adaeze Okafor" />
                  </label>
                  <label className="grid gap-1 text-sm font-medium">Your email — your voter ID
                    <input {...FIELDS.castVote.voterEmail} type="email" aria-label="Your email address" className={inputCls} value={voterEmail} onChange={(e) => setVoterEmail(e.target.value)} placeholder="you@example.com" />
                    <span className="text-xs font-normal text-[var(--dim)]">{contest.eligibilityMode === "registered" ? "Must match the email on the organiser's registered voters list." : isPaid ? "Recorded with your paid votes so the organiser can audit the count." : "One free vote per email — this email can't vote again in this contest."}</span>
                  </label>
                  {contest.eligibilityMode === "access_code" && (
                    <label className="grid gap-1 text-sm font-medium">Voting code
                      <input {...FIELDS.castVote.accessCode} aria-label="Voting code" className={inputCls} value={accessCode} onChange={(e) => setAccessCode(e.target.value)} placeholder="Code from the organiser" />
                    </label>
                  )}
                  {isPaid && (
                    <label className="grid gap-1 text-sm font-medium">How many votes?
                      <span className="flex items-center gap-2">
                        <button type="button" aria-label="One fewer vote" className="chip-btn flex h-10 w-10 items-center justify-center rounded-full border border-[var(--border)] text-lg font-bold" onClick={() => setQuantity((q) => Math.max(1, q - 1))}>−</button>
                        <input {...FIELDS.castVote.quantity} aria-label="Number of votes to buy" inputMode="numeric" className={`${inputCls} text-center font-display text-lg font-extrabold`} value={quantity} onChange={(e) => { const n = Math.round(Number(e.target.value)); setQuantity(Number.isFinite(n) ? Math.min(100, Math.max(1, n)) : 1); }} />
                        <button type="button" aria-label="One more vote" className="chip-btn flex h-10 w-10 items-center justify-center rounded-full border border-[var(--border)] text-lg font-bold" onClick={() => setQuantity((q) => Math.min(100, q + 1))}>+</button>
                      </span>
                      <span className="text-xs font-normal text-[var(--dim)]">{quantity} vote{quantity === 1 ? "" : "s"} × {money(contest.votePricePence)} = <strong className="text-[var(--text)]">{money(quantity * contest.votePricePence)}</strong>.</span>
                    </label>
                  )}
                  <p className="text-sm leading-relaxed text-[var(--dim)]">We email you a 6-digit code to prove this email is yours — a made-up address can't vote, and neither can the same address twice in a free contest.</p>
                </>
              ) : (
                <>
                  <div className="rounded-2xl bg-[var(--green-soft)] px-4 py-3 text-sm font-medium text-[var(--green)]" role="status">
                    Code sent to <strong>{voterEmail.trim()}</strong>
                    {selectedContestant ? <> — voting for <strong>{selectedContestant.name}</strong></> : null}
                    {isPaid ? <> — {quantity} vote{quantity === 1 ? "" : "s"} ({money(quantity * contest.votePricePence)})</> : null}.
                    Enter it below to confirm this email is yours.
                  </div>
                  <label className="grid gap-1 text-sm font-medium">Verification code
                    <input {...FIELDS.castVote.verificationCode} aria-label="6-digit verification code" inputMode="numeric" autoComplete="one-time-code" className={`${inputCls} text-center font-display text-2xl font-black tracking-[0.35em]`} value={verificationCode} onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="••••••" />
                    <span className="text-xs font-normal text-[var(--dim)]">{codeCountdown} Check your inbox (and spam folder) — the code is single-use and only works for this contest and this email.</span>
                  </label>
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <button
                      type="button"
                      disabled={requestCode.isPending || resendWaitSecs > 0}
                      className="font-bold text-[var(--accent)] underline disabled:opacity-50"
                      onClick={() => { setFormError(""); requestCode.mutate(); }}
                    >
                      {requestCode.isPending ? "Sending…" : resendWaitSecs > 0 ? `Resend code (${resendWaitSecs}s)` : "Resend code"}
                    </button>
                    <button
                      type="button"
                      className="font-bold text-[var(--dim)] underline"
                      onClick={() => { setVoteStep("details"); setVerificationCode(""); setFormError(""); }}
                    >
                      Use a different email
                    </button>
                  </div>
                  {isPaid && (
                    <div>
                      <p className="text-sm font-medium">Pay for your votes by card</p>
                      <CardPaymentFields idPrefix="vote-card" value={cardPayment} onChange={setCardPayment} submitted={cardSubmitted} />
                      <p className="mt-1.5 text-xs text-[var(--dim)]">Test checkout: card details are checked in your browser only, never sent to or stored on Ticketzila, and no real payment is taken. Your votes count as soon as the checks pass.</p>
                    </div>
                  )}
                </>
              )}
              {formError && <p role="alert" className="text-sm font-medium text-[var(--accent)]">{formError}</p>}
              {votedMsg && <p role="status" className="rounded-xl bg-[var(--green-soft)] px-3.5 py-2.5 text-sm font-bold text-[var(--green)]">{votedMsg}</p>}
              <button
                type="submit"
                disabled={voteStep === "details" ? requestCode.isPending : vote.isPending}
                className="btn-ink w-full rounded-full py-3.5 font-display text-base font-bold disabled:opacity-50"
              >
                {voteStep === "details"
                  ? requestCode.isPending
                    ? "Sending code…"
                    : "Send verification code"
                  : vote.isPending
                    ? "Counting…"
                    : isPaid
                      ? `Pay ${money(quantity * contest.votePricePence)} · Cast ${quantity} vote${quantity === 1 ? "" : "s"}`
                      : "Verify & cast my vote"}
              </button>
              <p className="text-center font-display text-xs font-bold tabular-nums text-[var(--dim)]" aria-label="Time left to vote">{countdown}</p>
            </form>
          ) : (
            <div className="mt-3">
              <p className="text-sm leading-relaxed text-[var(--dim)]">
                {effectiveStatus === "scheduled"
                  ? `This contest opens at ${formatInstant(contest.opensAt)}. The standings above are ready — come back when the window opens to vote.`
                  : `This contest closed at ${formatInstant(contest.closesAt)}. The final standings are on the left — the organiser has the full results in their dashboard.`}
              </p>
              {votedMsg && <p role="status" className="mt-3 rounded-xl bg-[var(--green-soft)] px-3.5 py-2.5 text-sm font-bold text-[var(--green)]">{votedMsg}</p>}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

const CONTEST_OPEN_DEFAULT = () => {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
};
const CONTEST_CLOSE_DEFAULT = () => {
  const d = new Date(Date.now() + 7 * 86_400_000);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
};

type ContestantDraft = { name: string; bio: string };

function CreateContestForm({
  account,
  onNeedAccount,
  onDone,
  onCancel,
}: {
  account: AccountItem | null;
  onNeedAccount: () => void;
  onDone: (id: number) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState("");
  const [organiserName, setOrganiserName] = useState(canDo(account, "organiser") ? (account?.displayName ?? "") : "");
  const [category, setCategory] = useState<string>("Talent Show");
  const [description, setDescription] = useState("");
  const [rules, setRules] = useState("One vote per person. The contestant with the most votes when voting closes wins. The organiser's decision on any dispute is final.");
  const [voteType, setVoteType] = useState<"free" | "paid">("free");
  const [votePrice, setVotePrice] = useState("1");
  const [feePence, setFeePence] = useState<number>(2500);
  const [eligibilityMode, setEligibilityMode] = useState<"open" | "email" | "access_code" | "registered">("email");
  const [accessCode, setAccessCode] = useState("");
  const [registeredVoters, setRegisteredVoters] = useState("");
  const [opensAt, setOpensAt] = useState(CONTEST_OPEN_DEFAULT());
  const [closesAt, setClosesAt] = useState(CONTEST_CLOSE_DEFAULT());
  const [imageKey, setImageKey] = useState("concert");
  const [contestants, setContestants] = useState<ContestantDraft[]>([
    { name: "", bio: "" },
    { name: "", bio: "" },
    { name: "", bio: "" },
  ]);
  const [feeCardPayment, setFeeCardPayment] = useState<CardPaymentState>(emptyCardPayment());
  const [feeCardSubmitted, setFeeCardSubmitted] = useState(false);
  const [formError, setFormError] = useState("");

  const registeredCount = registeredVoters.split(/[\s,;]+/).filter((s) => s.includes("@")).length;

  const create = useMutation({
    mutationFn: async () =>
      await api.createContest({
        title: title.trim(),
        organiserName: organiserName.trim(),
        organiserAccountId: canDo(account, "organiser") ? (account?.id ?? null) : null,
        category: category as (typeof VOTING_CATEGORIES)[number],
        description: description.trim(),
        rules: rules.trim(),
        eligibilityMode,
        accessCode: accessCode.trim(),
        registeredVoters,
        feePence: voteType === "free" ? feePence : 0,
        voteType,
        votePricePence: voteType === "paid" ? Math.round(Number(votePrice) * 100) : 0,
        opensAt: new Date(opensAt).toISOString(),
        closesAt: new Date(closesAt).toISOString(),
        imageKey,
        contestants: contestants
          .filter((c) => c.name.trim())
          .map((c) => ({ name: c.name.trim(), bio: c.bio.trim() })),
      }),
    onSuccess: (d) => onDone(d.id),
    onError: (e) => setFormError(e.message),
  });

  const setContestant = (i: number, patch: Partial<ContestantDraft>) =>
    setContestants((prev) => prev.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  return (
    <form
      className="card-elev mx-auto mt-6 max-w-2xl rounded-[26px] p-6 shadow-[var(--shadow-lift)] sm:p-8"
      onSubmit={(e) => {
        e.preventDefault();
        setFormError("");
        if (!canDo(account, "organiser")) {
          setFormError("Set up your account with the organiser side switched on first — voting contests live on the same side as fundraisers. Use the button at the top of this form, then come back.");
          return;
        }
        if (!title.trim() || !organiserName.trim()) { setFormError("Fill in the contest title and your organiser name."); return; }
        if (!rules.trim()) { setFormError("Write the voting rules — voters see them on the contest page before they vote."); return; }
        const named = contestants.filter((c) => c.name.trim());
        if (named.length < 2) { setFormError("List at least two contestants."); return; }
        if (!opensAt || !closesAt || new Date(closesAt) <= new Date(opensAt)) { setFormError("Voting must close after it opens — check the opening and closing times."); return; }
        if (eligibilityMode === "access_code" && accessCode.trim().length < 4) { setFormError("Set a voting code of at least 4 characters — you'll share it only with your voters."); return; }
        if (eligibilityMode === "registered" && registeredCount === 0) { setFormError("Add at least one registered voter's email — only people on that list will be able to vote."); return; }
        if (voteType === "paid") {
          if (!Number.isFinite(Number(votePrice)) || Number(votePrice) < 0.1) { setFormError("Set a price per vote of at least £0.10 — or switch to a free vote."); return; }
          create.mutate();
          return;
        }
        setFeeCardSubmitted(true);
        if (!isCardPaymentValid(feeCardPayment)) { setFormError("Free contests are prepaid — check your card details to pay the contest fee before voting can open."); return; }
        create.mutate();
      }}
    >
      <h1 className="font-display text-4xl font-extrabold tracking-tight">Start a voting contest</h1>
      <p className="mt-1 text-[var(--dim)]">
        List your contestants, publish the rules, decide who is allowed to vote, and set the times — voting opens and
        closes automatically, and the counters run live on the contest page and the Leaderboards page.
      </p>
      {canDo(account, "organiser") ? (
        <p role="status" className="mt-3 rounded-2xl bg-[var(--green-soft)] px-4 py-3 text-sm font-medium text-[var(--green)]">Listing as <strong>{account.displayName}</strong> — this contest will be tied to your account and appear under My voting contests in your dashboard, with its live results and earnings.</p>
      ) : (
        <div className="mt-3 rounded-2xl border border-[var(--gold)]/40 bg-[var(--gold-soft)] px-4 py-3 text-sm">
          <strong>Your account comes first, with the organiser side on.</strong> Voting contests sit on the same side of your unified account as fundraisers. Already have an account without it? Just switch “Raise funds” on in settings — no registering again.
          <button type="button" onClick={onNeedAccount} className="btn-gold ml-0 mt-2 block rounded-full px-4 py-2 font-display text-sm font-bold sm:ml-2 sm:mt-0 sm:inline-block">Set up / open my account</button>
        </div>
      )}

      <div className="mt-5 grid gap-3">
        <label className="grid gap-1 text-sm font-medium">
          Contest title
          <input {...FIELDS.createContest.title} aria-label="Contest title" className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Sunderland's Got Talent — Final Vote" />
        </label>
        <label className="grid gap-1 text-sm font-medium">
          Organiser name
          <input {...FIELDS.createContest.organiserName} aria-label="Organiser name" className={inputCls} value={organiserName} onChange={(e) => setOrganiserName(e.target.value)} placeholder="Your name or organisation" disabled={canDo(account, "organiser")} />
          {canDo(account, "organiser") && <span className="text-xs font-normal text-[var(--dim)]">Taken from your account so the contest stays tied to you.</span>}
        </label>
        <label className="grid gap-1 text-sm font-medium">
          Category
          <select aria-label="Contest category" className={inputCls} value={category} onChange={(e) => setCategory(e.target.value)}>
            {VOTING_CATEGORIES.map((c) => (<option key={c} value={c}>{c}</option>))}
          </select>
        </label>
        <label className="grid gap-1 text-sm font-medium">
          About the contest
          <textarea {...FIELDS.createContest.description} aria-label="About the contest" className={`${inputCls} min-h-20`} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What is being decided, what does the winner get, anything voters should know." />
        </label>
        <label className="grid gap-1 text-sm font-medium">
          The rules — shown on the contest page before anyone votes
          <textarea {...FIELDS.createContest.rules} aria-label="Voting rules" className={`${inputCls} min-h-24`} value={rules} onChange={(e) => setRules(e.target.value)} placeholder="e.g. One vote per person. Voting closes at 9pm on final night. Most votes wins." />
        </label>
        <ImagePicker value={imageKey} onChange={setImageKey} />
      </div>

      <h2 className="font-display mt-8 text-[22px] font-bold tracking-tight">Free vote or paid vote?</h2>
      <p className="text-sm text-[var(--dim)]">Contests use Ticketzila's two ways to list. This decides what voters see — and how the contest is paid for. It is shown clearly on the contest page and in the leaderboards.</p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2" role="group" aria-label="Vote type">
        <button
          type="button"
          aria-pressed={voteType === "free"}
          onClick={() => setVoteType("free")}
          className={`rounded-2xl border-2 p-4 text-left transition ${voteType === "free" ? "border-[var(--green)] bg-[var(--green-soft)]" : "border-[var(--border)] bg-[var(--surface)]"}`}
        >
          <span className="font-display text-base font-extrabold">🆓 Free vote</span>
          <span className="mt-0.5 block text-sm font-bold text-[var(--green)]">Prepay &amp; Keep It All</span>
          <span className="mt-0.5 block text-sm text-[var(--dim)]">Voting costs voters nothing: <strong className="text-[var(--text)]">one vote per person</strong>, counted by their email address. You <strong className="text-[var(--text)]">prepay a one-off contest fee</strong> below before voting can open — no commission on votes.</span>
        </button>
        <button
          type="button"
          aria-pressed={voteType === "paid"}
          onClick={() => setVoteType("paid")}
          className={`rounded-2xl border-2 p-4 text-left transition ${voteType === "paid" ? "border-[var(--gold)] bg-[var(--gold-soft)]" : "border-[var(--border)] bg-[var(--surface)]"}`}
        >
          <span className="font-display text-base font-extrabold">💷 Paid vote</span>
          <span className="mt-0.5 block text-sm font-bold text-[var(--gold)]">Pay As You Earn</span>
          <span className="mt-0.5 block text-sm text-[var(--dim)]"><strong className="text-[var(--text)]">No upfront fee.</strong> Voters pay per vote before their votes count, and can buy several at once. Ticketzila takes <strong className="text-[var(--text)]">{PAID_VOTE_COMMISSION_PCT}% of the vote payments</strong> — you keep {100 - PAID_VOTE_COMMISSION_PCT}%.</span>
        </button>
      </div>
      {voteType === "paid" && (
        <label className="mt-3 grid max-w-xs gap-1 text-sm font-medium">
          Price per vote (£)
          <input aria-label="Price per vote in pounds" inputMode="decimal" className={inputCls} value={votePrice} onChange={(e) => setVotePrice(e.target.value)} />
          <span className="text-xs font-normal text-[var(--dim)]">Every {money(Math.round(Number(votePrice || 0) * 100))} vote payment: you keep {money(Math.round(Number(votePrice || 0) * 100 * (100 - PAID_VOTE_COMMISSION_PCT) / 100))}, Ticketzila takes {money(Math.round(Number(votePrice || 0) * 100 * PAID_VOTE_COMMISSION_PCT / 100))} ({PAID_VOTE_COMMISSION_PCT}%).</span>
        </label>
      )}

      <h2 className="font-display mt-8 text-[22px] font-bold tracking-tight">Who is allowed to vote?</h2>
      <p className="text-sm text-[var(--dim)]">The restriction is enforced when a vote is cast. For an official public election you would need the government electoral register and certified ID checks — see the guide on the Voting page; the registered list below is the version for your own electorate.</p>
      <div className="mt-3 grid gap-2" role="radiogroup" aria-label="Who can vote">
        {ELIGIBILITY_OPTIONS.map((o) => (
          <button
            key={o.mode}
            type="button"
            role="radio"
            aria-checked={eligibilityMode === o.mode}
            onClick={() => setEligibilityMode(o.mode)}
            className={`rounded-2xl border-2 p-4 text-left transition ${eligibilityMode === o.mode ? "border-[var(--accent)] bg-[var(--accent-soft)]" : "border-[var(--border)] bg-[var(--surface)]"}`}
          >
            <span className="font-display text-base font-extrabold">{o.title}</span>
            <span className="mt-0.5 block text-sm text-[var(--dim)]">{o.blurb}</span>
          </button>
        ))}
      </div>
      {eligibilityMode === "access_code" && (
        <label className="mt-3 grid max-w-sm gap-1 text-sm font-medium">
          Voting code (share it only with your voters)
          <input {...FIELDS.createContest.accessCode} aria-label="Voting code" className={inputCls} value={accessCode} onChange={(e) => setAccessCode(e.target.value)} placeholder="e.g. CHOIR2026" />
        </label>
      )}
      {eligibilityMode === "registered" && (
        <label className="mt-3 grid gap-1 text-sm font-medium">
          Registered voters — one email per line (or comma-separated)
          <textarea {...FIELDS.createContest.registeredVoters} aria-label="Registered voters list" className={`${inputCls} min-h-28 font-mono text-[13px]`} value={registeredVoters} onChange={(e) => setRegisteredVoters(e.target.value)} placeholder={"ada@example.com\nbola@example.com\nchidi@example.com"} />
          <span className="text-xs font-normal text-[var(--dim)]">{registeredCount} registered voter{registeredCount === 1 ? "" : "s"} so far. Only these emails can vote, once each in a free contest. This list is your electorate — keep it accurate.</span>
        </label>
      )}

      <h2 className="font-display mt-8 text-[22px] font-bold tracking-tight">Voting times</h2>
      <p className="text-sm text-[var(--dim)]">Voting opens and closes at these times automatically — after the closing time, the vote form switches off and late votes are refused. You can also close early from your dashboard.</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm font-medium">
          Voting opens
          <input type="datetime-local" aria-label="Voting opens at" className={inputCls} value={opensAt} onChange={(e) => setOpensAt(e.target.value)} />
        </label>
        <label className="grid gap-1 text-sm font-medium">
          Voting closes (automatically)
          <input type="datetime-local" aria-label="Voting closes at" className={inputCls} value={closesAt} onChange={(e) => setClosesAt(e.target.value)} />
        </label>
      </div>

      <h2 className="font-display mt-8 text-[22px] font-bold tracking-tight">Contestants</h2>
      <p className="text-sm text-[var(--dim)]">At least two. Voters see the name, the line underneath, and a live vote counter in front of each one.</p>
      <div className="mt-3 grid gap-3">
        {contestants.map((c, i) => (
          <div key={i} className="grid gap-2 rounded-2xl border border-[var(--border)] p-3.5 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <label className="grid gap-1 text-sm font-medium">
              Contestant {i + 1} name
              <input aria-label={`Contestant ${i + 1} name`} className={inputCls} value={c.name} onChange={(e) => setContestant(i, { name: e.target.value })} placeholder="e.g. The Harbour Lights Choir" />
            </label>
            <label className="grid gap-1 text-sm font-medium">
              Short line (song, act, ward, team…)
              <input aria-label={`Contestant ${i + 1} short line`} className={inputCls} value={c.bio} onChange={(e) => setContestant(i, { bio: e.target.value })} placeholder="e.g. Singing “Hallelujah”" />
            </label>
            <button type="button" aria-label={`Remove contestant ${i + 1}`} disabled={contestants.length <= 2} className="rounded-lg border border-[var(--border)] px-3 py-2.5 text-sm font-semibold disabled:opacity-40" onClick={() => setContestants((prev) => prev.filter((_, j) => j !== i))}>Remove</button>
          </div>
        ))}
      </div>
      {contestants.length < 20 && (
        <button type="button" className="mt-3 chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold shadow-[var(--shadow-card)]" onClick={() => setContestants((prev) => [...prev, { name: "", bio: "" }])}>
          + Add a contestant
        </button>
      )}

      {voteType === "free" ? (
        <>
          <h2 className="font-display mt-8 text-[22px] font-bold tracking-tight">Prepay the contest fee</h2>
          <p className="text-sm text-[var(--dim)]">Free contests are prepaid: the contest is only listed once this one-off fee is paid. No commission is taken on votes — there are no vote payments.</p>
          <div className="mt-3 grid gap-2" role="radiogroup" aria-label="Contest fee package">
            {CONTEST_FEE_PACKAGES.map((pkg) => (
              <button
                key={pkg.pence}
                type="button"
                role="radio"
                aria-checked={feePence === pkg.pence}
                onClick={() => setFeePence(pkg.pence)}
                className={`flex items-start justify-between gap-3 rounded-2xl border-2 p-4 text-left transition ${feePence === pkg.pence ? "border-[var(--gold)] bg-[var(--gold-soft)]" : "border-[var(--border)] bg-[var(--surface)]"}`}
              >
                <span>
                  <span className="font-display text-base font-extrabold">{pkg.name}</span>
                  <span className="mt-0.5 block text-sm text-[var(--dim)]">{pkg.blurb}</span>
                </span>
                <span className="font-display text-xl font-black">{money(pkg.pence)}</span>
              </button>
            ))}
          </div>
          <div className="mt-2">
            <p className="text-sm font-medium">Pay the {money(feePence)} contest fee by card</p>
            <CardPaymentFields idPrefix="contest-fee-card" value={feeCardPayment} onChange={setFeeCardPayment} submitted={feeCardSubmitted} />
          </div>
          <p className="mt-2 text-xs text-[var(--dim)]">Test checkout: no real payment is taken. The prepaid fee is recorded on your contest and in your dashboard once the card format checks pass.</p>
        </>
      ) : (
        <div className="mt-8 rounded-2xl border border-[var(--gold)]/40 bg-[var(--gold-soft)] p-5">
          <h2 className="font-display text-lg font-extrabold">No upfront fee for paid contests</h2>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            You pay nothing now. When voters buy votes at {money(Math.round(Number(votePrice || 0) * 100))} each, Ticketzila takes {PAID_VOTE_COMMISSION_PCT}% of each
            vote payment and you keep {100 - PAID_VOTE_COMMISSION_PCT}%. Your dashboard shows the running totals per contest — votes taken,
            Ticketzila's {PAID_VOTE_COMMISSION_PCT}%, and what you keep. (Test version: vote payments are demo payments, no real money moves.)
          </p>
        </div>
      )}

      {formError && <p role="alert" className="mt-4 text-sm font-medium text-[var(--accent)]">{formError}</p>}
      <div className="mt-6 flex gap-2">
        <button type="submit" disabled={create.isPending} className="btn-ink rounded-full px-7 py-3 font-display text-base font-bold disabled:opacity-50">
          {create.isPending ? "Listing…" : voteType === "free" ? `Prepay ${money(feePence)} · Start the contest` : "Start the contest — no upfront fee"}
        </button>
        <button type="button" onClick={onCancel} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-5 py-3 font-semibold shadow-[var(--shadow-card)]">Cancel</button>
      </div>
    </form>
  );
}

function VotingDashboardView({ account, onNeedAccount, onOpenContest, onStartVote }: { account: AccountItem | null; onNeedAccount: () => void; onOpenContest: (id: number) => void; onStartVote: () => void }) {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState("");
  const data = useQuery({
    queryKey: ["organiser-contests", account?.id ?? 0],
    queryFn: () => api.organiserContests({ accountId: account?.id ?? 0 }),
    enabled: account != null,
    refetchInterval: 15_000,
  });
  const close = useMutation({
    mutationFn: async (contestId: number) => await api.closeContest({ contestId, accountId: account?.id ?? 0 }),
    onSuccess: () => { setNotice("Contest closed — its standings are final."); queryClient.invalidateQueries({ queryKey: ["organiser-contests"] }); queryClient.invalidateQueries({ queryKey: ["leaderboards"] }); },
    onError: (e) => setNotice(e.message),
  });

  if (!account) {
    return (
      <div className="mx-auto mt-6 max-w-3xl">
        <h1 className="font-display text-4xl font-extrabold tracking-tight">My voting contests</h1>
        <div className="mt-4 rounded-[22px] border-2 border-dashed border-[var(--border-strong)] bg-[var(--surface)]/60 p-8 text-center">
          <p className="font-display text-lg font-extrabold">Sign in to see your contests</p>
          <p className="mx-auto mt-1 max-w-md text-sm text-[var(--dim)]">Voting contests are tied to your organiser account, so your results, prepaid fees and paid-vote earnings stay yours.</p>
          <button type="button" onClick={onNeedAccount} className="btn-ink mt-4 rounded-full px-6 py-3 font-display text-base font-bold">Set up / open my account</button>
        </div>
      </div>
    );
  }
  const list = data.data?.contests ?? [];
  return (
    <div className="mx-auto mt-6 max-w-3xl">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-4xl font-extrabold tracking-tight">My voting contests</h1>
          <p className="mt-1 text-[var(--dim)]">{list.length} contest{list.length === 1 ? "" : "s"} · {data.data?.totalVotes ?? 0} votes cast in total. Results update live.</p>
        </div>
        <button type="button" onClick={onStartVote} className="btn-ink rounded-full px-5 py-2.5 font-display text-sm font-bold">+ New contest</button>
      </div>
      {notice && <p role="status" className="mt-3 rounded-xl bg-[var(--green-soft)] px-4 py-2.5 text-sm font-bold text-[var(--green)]">{notice}</p>}
      {data.isPending && <p className="mt-6 text-[var(--dim)]">Loading your contests…</p>}
      {data.isSuccess && list.length === 0 && (
        <div className="mt-6 rounded-[22px] border-2 border-dashed border-[var(--border-strong)] bg-[var(--surface)]/60 p-8 text-center">
          <p className="font-display text-lg font-extrabold">No contests yet</p>
          <p className="mt-1 text-sm text-[var(--dim)]">Start one: Free vote contests are Prepay &amp; Keep It All (prepaid from £10); Paid vote contests are Pay As You Earn — no upfront fee, and Ticketzila takes {PAID_VOTE_COMMISSION_PCT}% of vote payments.</p>
        </div>
      )}
      <div className="mt-5 grid gap-4">
        {list.map((c) => (
          <article key={c.id} className="card-elev rounded-[22px] p-5">
            <div className="flex flex-wrap items-center gap-2">
              <ContestStatusBadge status={c.status} />
              <VoteTypeBadge contest={c} />
              <span className="text-xs font-bold text-[var(--dim)]">{c.category} · {formatInstant(c.opensAt)} → {formatInstant(c.closesAt)}</span>
            </div>
            <h3 className="font-display mt-2 text-xl font-extrabold leading-tight">{c.title}</h3>
            <p className="mt-0.5 text-[13px] font-medium text-[var(--dim)]">{c.eligibilityLabel}</p>
            {c.voteType === "free" ? (
              <p className="mt-2.5 rounded-xl bg-[var(--green-soft)] px-3.5 py-2.5 text-sm font-medium text-[var(--green)]">
                Free vote (Prepay &amp; Keep It All) — prepaid fee {money(c.feePence)} paid ✓ · No commission: voters pay nothing, one vote per email.
              </p>
            ) : (
              <div className="mt-2.5 grid grid-cols-3 gap-2 text-center">
                <div className="rounded-xl bg-[var(--surface-alt)] px-2 py-2.5"><p className="font-display text-lg font-black">{money(c.grossVotePence)}</p><p className="text-[11px] font-bold uppercase tracking-wide text-[var(--dim)]">Vote payments</p></div>
                <div className="rounded-xl bg-[var(--surface-alt)] px-2 py-2.5"><p className="font-display text-lg font-black">−{money(c.commissionPence)}</p><p className="text-[11px] font-bold uppercase tracking-wide text-[var(--dim)]">Ticketzila {c.commissionPct}%</p></div>
                <div className="rounded-xl bg-[var(--gold-soft)] px-2 py-2.5"><p className="font-display text-lg font-black text-[var(--gold)]">{money(c.organiserNetPence)}</p><p className="text-[11px] font-bold uppercase tracking-wide text-[var(--dim)]">You keep</p></div>
              </div>
            )}
            <ol className="mt-3 grid gap-1.5">
              {c.contestants.slice(0, 5).map((ct) => (
                <li key={ct.id} className="flex items-baseline gap-2.5 text-sm">
                  <span className="font-display w-10 shrink-0 text-right font-black tabular-nums text-[var(--accent)]">{ct.votes}</span>
                  <span className="min-w-0 flex-1 truncate font-bold">{ct.name}</span>
                  <span className="shrink-0 text-xs font-bold text-[var(--dim)]">{ct.pct}%</span>
                </li>
              ))}
            </ol>
            <div className="mt-3.5 flex flex-wrap gap-2 border-t border-[var(--border)] pt-3.5">
              <button type="button" onClick={() => onOpenContest(c.id)} className="btn-ink rounded-full px-4 py-2 text-sm font-bold">Open contest page</button>
              {c.status !== "closed" && (
                <button type="button" disabled={close.isPending} onClick={() => close.mutate(c.id)} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-bold shadow-[var(--shadow-card)] disabled:opacity-50">Close voting now</button>
              )}
              <span className="ml-auto self-center text-xs font-bold text-[var(--dim)]">{c.totalVotes} votes total</span>
            </div>
          </article>
        ))}
      </div>
    </div>
  );
}

// ---------- my tickets ----------

function MyTickets() {
  const [name, setName] = useState("");
  const [submitted, setSubmitted] = useState("");
  const tickets = useQuery({
    queryKey: ["my-tickets", submitted],
    queryFn: () => api.findTickets({ buyerName: submitted }),
    enabled: submitted.length > 0,
  });
  const list = tickets.data?.tickets ?? [];
  const upcoming = list.filter(
    (t) => t.status === "valid" && daysUntil(t.eventDate) >= 0,
  );
  const pastOrUsed = list.filter((t) => !upcoming.includes(t));

  return (
    <div className="mx-auto mt-6 max-w-2xl">
      <h1 className="font-display text-4xl font-extrabold tracking-tight">My tickets</h1>
      <p className="mt-1 text-[var(--dim)]">
        Type the name you used at checkout to open your wallet — QR codes,
        Apple Wallet passes, reminders, transfers and refunds live here.
      </p>
      <form
        className="mt-4 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setSubmitted(name.trim());
        }}
      >
        <label className="sr-only" htmlFor="wallet-name">Your name</label>
        <input
          {...FIELDS.findTickets.buyerName}
          id="wallet-name"
          aria-label="Name used at checkout"
          className="flex-1 field rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 shadow-[var(--shadow-card)]"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Name used at checkout"
        />
        <button type="submit" className="btn-ink rounded-full px-5 py-2.5 font-bold">
          Find my tickets
        </button>
      </form>

      {submitted && tickets.isPending && (
        <p className="mt-6 text-[var(--dim)]">Looking up your tickets…</p>
      )}
      {submitted && tickets.isSuccess && list.length === 0 && (
        <p className="mt-6 rounded-[22px] border-2 border-dashed border-[var(--border-strong)] bg-[var(--surface)]/60 p-6 text-center">
          No tickets found for “{submitted}”. Check the spelling matches the
          name used at checkout exactly.
        </p>
      )}
      {upcoming.length > 0 && (
        <>
          <h2 className="font-display mt-10 text-[22px] font-bold tracking-tight">Coming up</h2>
          <div className="mt-3 grid gap-5">
            {upcoming.map((t) => (
              <TicketCard key={t.id} ticket={t} showActions />
            ))}
          </div>
        </>
      )}
      {pastOrUsed.length > 0 && (
        <>
          <h2 className="font-display mt-10 text-[22px] font-bold tracking-tight">Past & used</h2>
          <div className="mt-3 grid gap-5">
            {pastOrUsed.map((t) => (
              <TicketCard key={t.id} ticket={t} showActions />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// ---------- door check-in ----------

function DoorCheckIn({ account, onNeedAccount }: { account: AccountItem | null; onNeedAccount: () => void }) {
  const [code, setCode] = useState("");
  const [found, setFound] = useState<TicketItem | null>(null);
  const [searched, setSearched] = useState(false);
  const [notice, setNotice] = useState("");
  const [checkedIn, setCheckedIn] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState("");
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const [staff, setStaff] = useState<StaffSession | null>(() => loadStaffSession());
  const [staffCodeInput, setStaffCodeInput] = useState("");
  const [staffError, setStaffError] = useState("");
  const staffRef = useRef<StaffSession | null>(staff);
  staffRef.current = staff;

  const staffLogin = useMutation({
    mutationFn: async (c: string) => await api.staffLogin({ accessCode: c }),
    onSuccess: (d) => {
      const s: StaffSession = { staffId: d.staff.id, staffName: d.staff.staffName, eventId: d.staff.eventId, eventTitle: d.event.title, accessCode: staffCodeInput.trim().toUpperCase() };
      setStaff(s); storeStaffSession(s); setStaffError("");
      setFound(null); setSearched(false); setNotice("");
    },
    onError: (e) => setStaffError(e.message),
  });
  const signOutStaff = () => { setStaff(null); storeStaffSession(null); setFound(null); setSearched(false); setNotice(""); };

  const verify = useMutation({
    mutationFn: async (c: string) => {
      const s = staffRef.current;
      if (s) {
        const r = await api.verifyTicketForEvent({ code: c, eventId: s.eventId, accessCode: s.accessCode });
        if (r.wrongEvent) throw new Error("That ticket is for a different event — it can't be checked in at this door.");
        return { ticket: r.ticket };
      }
      // Promoter path: the public read-only lookup only. The server still
      // refuses the actual check-in unless this account owns the event.
      return await api.verifyTicket({ code: c });
    },
    onSuccess: (d) => {
      setFound(d.ticket);
      setSearched(true);
      setCheckedIn(false);
      setNotice(d.ticket ? "" : "No ticket found with that code — check the code and try again.");
    },
    onError: (e) => { setFound(null); setSearched(true); setNotice(e.message); },
  });

  const verifyWith = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setNotice("Type the ticket code from under the QR code first.");
      return;
    }
    verify.mutate(trimmed);
  };

  const stopScanner = async () => {
    const scanner = scannerRef.current;
    scannerRef.current = null;
    if (scanner) {
      try {
        if (scanner.isScanning) await scanner.stop();
      } catch {
        // Camera already stopped — nothing to do.
      }
      try {
        scanner.clear();
      } catch {
        // Reader element already gone — nothing to do.
      }
    }
    setScanning(false);
  };

  // Start the camera once the reader element is on the page.
  useEffect(() => {
    if (!scanning) return;
    let cancelled = false;
    (async () => {
      try {
        const { Html5Qrcode: Scanner } = await import("html5-qrcode");
        if (cancelled) return;
        const scanner = new Scanner("door-qr-reader");
        scannerRef.current = scanner;
        await scanner.start(
          { facingMode: "environment" },
          { fps: 10, qrbox: { width: 240, height: 240 } },
          (decodedText) => {
            const scanned = decodedText.trim().toUpperCase();
            void stopScanner();
            setCode(scanned);
            verifyWith(scanned);
          },
          () => {
            // Frames without a readable code are expected — keep scanning.
          },
        );
      } catch {
        if (!cancelled) {
          scannerRef.current = null;
          setScanning(false);
          setScanError(
            "The camera couldn't be opened — allow camera access, or type the ticket code below instead.",
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // stopScanner / verifyWith are stable enough for this effect's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanning]);

  // Never leave the camera running after leaving the page.
  useEffect(() => {
    return () => {
      const scanner = scannerRef.current;
      if (scanner?.isScanning) {
        scanner.stop().catch(() => {});
      }
    };
  }, []);

  const checkIn = useMutation({
    mutationFn: async () => {
      const s = staffRef.current;
      if (s) return await api.checkInTicketForEvent({ code: found?.code ?? "", eventId: s.eventId, accessCode: s.accessCode });
      // Signed-in promoter (or admin) checking in their own event's ticket.
      // The server verifies ownership — another promoter's ticket is refused.
      return await api.checkInTicket({ code: found?.code ?? "", accountId: account?.id ?? null });
    },
    onSuccess: (d) => {
      setFound(d.ticket);
      setCheckedIn(true);
      setNotice("");
    },
    onError: (e) => setNotice(e.message),
  });

  // Check-in is GATED: the scanner, the code form and the check-in button
  // only exist on the page once the visitor is door staff signed in with a
  // DOOR code, or a signed-in promoter (admin included). Anyone else sees
  // the locked state below — and the server refuses unauthorised check-ins
  // anyway, so hiding the UI is not the security, it's just the UX.
  const isPromoter = canDo(account, "promoter");
  const authorised = staff != null || isPromoter;

  return (
    <div className="mx-auto mt-6 max-w-2xl">
      <h1 className="font-display text-4xl font-extrabold tracking-tight">Door check-in</h1>
      <p className="mt-1 text-[var(--dim)]">
        For promoters and door staff: scan the QR code on a fan's ticket with
        the camera, or type the code printed under it. A ticket can only be
        checked in once — a second try is refused.
      </p>

      <section className="mt-5 rounded-[22px] p-5 shadow-[var(--shadow-card)]" style={{ background: "var(--grad-ink)" }} aria-labelledby="door-staff">
        <div className="text-[var(--on-ink)]">
          <h2 id="door-staff" className="font-display text-lg font-extrabold">🚪 Door staff sign-in — one event only</h2>
          {staff ? (
            <div className="mt-2">
              <p role="status" className="text-sm leading-relaxed">Signed in as <strong>{staff.staffName}</strong> for <strong>{staff.eventTitle}</strong>. You can only scan tickets for this event — tickets for other shows will be refused here. You can't see money, edit listings or open other events, and you never need the promoter's account.</p>
              <button type="button" onClick={signOutStaff} className="mt-3 rounded-full border border-white/25 px-4 py-2 text-sm font-bold text-white">Sign out of door mode</button>
            </div>
          ) : (
            <div className="mt-2">
              <p className="text-sm leading-relaxed text-[var(--on-ink-dim)]">Working the door for a promoter? Enter the DOOR code they gave you for tonight's event. It unlocks scanning for that one event only. Promoters: invite door staff from your dashboard — never share your own account.</p>
              <form className="mt-3 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (!staffCodeInput.trim()) { setStaffError("Enter your door staff code first."); return; } staffLogin.mutate(staffCodeInput.trim()); }}>
                <label className="sr-only" htmlFor="door-staff-code">Door staff access code</label>
                <input {...FIELDS.staffLogin.accessCode} id="door-staff-code" aria-label="Door staff access code" className="field min-w-52 flex-1 rounded-full border border-white/20 bg-white/10 px-4 py-2.5 font-mono uppercase text-white placeholder:text-white/50" value={staffCodeInput} onChange={(e) => setStaffCodeInput(e.target.value)} placeholder="DOOR-XXXXX-XXXXX" />
                <button type="submit" disabled={staffLogin.isPending} className="btn-gold rounded-full px-5 py-2.5 font-bold disabled:opacity-50">{staffLogin.isPending ? "Checking…" : "Enter door mode"}</button>
              </form>
              {staffError && <p role="alert" className="mt-2 text-sm font-medium text-[#ffb4a2]">{staffError}</p>}
            </div>
          )}
        </div>
      </section>
      {staff && <p role="status" className="mt-3 rounded-xl bg-[var(--accent-soft)] px-4 py-2.5 text-sm font-bold text-[var(--accent-deep)]">Door mode: {staff.eventTitle} only — every scan below is checked against this event.</p>}
      {!staff && isPromoter && <p role="status" className="mt-3 rounded-xl bg-[var(--accent-soft)] px-4 py-2.5 text-sm font-bold text-[var(--accent-deep)]">Signed in as the promoter — you can check in tickets for your own events only. Tickets for other promoters' events will be refused.</p>}

      {authorised ? (
      <>

      <section className="card-elev mt-5 rounded-[22px] p-5 shadow-[var(--shadow-card)]" aria-labelledby="door-scan">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-52 flex-1">
            <h2 id="door-scan" className="font-display text-lg font-extrabold">Scan a ticket</h2>
            <p className="text-sm text-[var(--dim)]">
              Point the camera at the QR code and the ticket loads straight
              away — then tap check in.
            </p>
          </div>
          {scanning ? (
            <button
              type="button"
              onClick={() => void stopScanner()}
              className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-5 py-2.5 font-bold shadow-[var(--shadow-card)]"
            >
              Close scanner
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setScanError("");
                setNotice("");
                setScanning(true);
              }}
              className="btn-accent rounded-full px-5 py-2.5 font-bold"
            >
              Open QR scanner
            </button>
          )}
        </div>
        {scanning && (
          <div className="mt-4">
            <div
              id="door-qr-reader"
              className="overflow-hidden rounded-2xl bg-black [&_video]:w-full"
              aria-label="Camera view for scanning a ticket QR code"
            />
            <p className="mt-2 text-center text-sm text-[var(--dim)]" role="status">
              Hold the ticket's QR code steady in the frame…
            </p>
          </div>
        )}
        {scanError && (
          <p role="alert" className="mt-3 text-sm font-medium text-[var(--accent)]">
            {scanError}
          </p>
        )}
      </section>

      <p className="mt-6 flex items-center gap-3 text-xs font-bold uppercase tracking-[0.14em] text-[var(--dim)]" aria-hidden>
        <span className="h-px flex-1 bg-[var(--border)]" />
        or type the code instead
        <span className="h-px flex-1 bg-[var(--border)]" />
      </p>
      <form
        className="mt-4 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          verifyWith(code);
        }}
      >
        <label className="sr-only" htmlFor="door-code">Ticket code</label>
        <input
          {...FIELDS.verifyTicket.code}
          id="door-code"
          aria-label="Ticket code"
          className="flex-1 field rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 shadow-[var(--shadow-card)] font-mono uppercase"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder="TKT-XXXXX-XXXXX"
        />
        <button type="submit" disabled={verify.isPending} className="btn-ink rounded-full px-5 py-2.5 font-bold disabled:opacity-50">
          {verify.isPending ? "Checking…" : "Check ticket"}
        </button>
      </form>
      {notice && (
        <p role="alert" className="mt-3 font-medium text-[var(--accent)]">{notice}</p>
      )}

      {searched && found && (
        <div className="card-elev mt-5 overflow-hidden rounded-[22px] p-6 shadow-[var(--shadow-lift)]">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-xl font-extrabold">{found.eventTitle}</h2>
              <p className="text-sm text-[var(--dim)]">
                {formatEventDate(found.eventDate, found.eventTime)} · {found.venue}, {found.city}
              </p>
              <p className="mt-2 text-sm">
                <strong>{found.tierName}</strong> · Name on ticket:{" "}
                <strong>{found.holderName}</strong>
              </p>
              <p className="font-mono text-sm font-bold">{found.code}</p>
            </div>
            <TicketStatusChip status={found.status} />
          </div>
          {found.status === "valid" && !checkedIn && (
            <button
              type="button"
              disabled={checkIn.isPending}
              onClick={() => checkIn.mutate()}
              className="mt-4 w-full rounded-full bg-[var(--green)] py-3.5 font-display text-base font-bold text-white shadow-[var(--shadow-card)] transition hover:brightness-110 disabled:opacity-50"
            >
              {checkIn.isPending ? "Checking in…" : "Check in — let them in"}
            </button>
          )}
          {checkedIn && (
            <p role="status" className="mt-4 rounded-lg bg-[var(--green-soft)] px-4 py-3 font-bold text-[var(--green)]">
              Checked in. This ticket is now marked used and can't be used again.
            </p>
          )}
          {found.status === "used" && !checkedIn && (
            <p role="alert" className="mt-4 rounded-lg bg-[var(--red-soft)] px-4 py-3 font-bold text-[var(--accent)]">
              Already used — this ticket has been through the door. Do not let
              it in twice.
            </p>
          )}
          {found.status === "void" && (
            <p role="alert" className="mt-4 rounded-lg bg-[var(--red-soft)] px-4 py-3 font-bold text-[var(--accent)]">
              Void ticket — its order was refunded. Do not let it in.
            </p>
          )}
        </div>
      )}
      </>
      ) : (
      <section className="card-elev mt-5 rounded-[22px] p-5 shadow-[var(--shadow-card)]" aria-labelledby="door-locked">
        <h2 id="door-locked" className="font-display text-lg font-extrabold">🔒 Check-in is locked</h2>
        <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
          Scanning is only for people working the door. Enter your DOOR code
          above — your promoter gives you one for tonight's event — or sign in
          as the promoter who listed the event. Without that, no ticket can be
          checked in from this page.
        </p>
        <button type="button" onClick={onNeedAccount} className="btn-ink mt-4 rounded-full px-5 py-2.5 font-bold">
          Sign in as promoter
        </button>
      </section>
      )}
    </div>
  );
}

// ---------- weather + planner tools ----------

type WeatherData = ApiResponse<typeof api, "getEventWeather">;

function WeatherPanel({ city, date }: { city: string; date: string }) {
  const weather = useQuery({
    queryKey: ["weather", city, date],
    queryFn: () => api.getEventWeather({ city, eventDate: date }),
    // Forecasts change slowly and the server caches them for 6 hours, so
    // don't refetch on every mount/navigation — that just burns the
    // providers' rate limits.
    staleTime: 30 * 60_000,
  });

  if (weather.isPending) {
    return (
      <div className="card-elev rounded-2xl p-5 text-sm text-[var(--dim)]">
        Fetching the live forecast for {city}…
      </div>
    );
  }
  if (weather.isError) {
    return (
      <div className="card-elev rounded-2xl p-5">
        <p className="text-sm font-medium text-[var(--accent)]">
          {weather.error.message}
        </p>
        <button
          type="button"
          onClick={() => weather.refetch()}
          className="chip-btn mt-3 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold shadow-[var(--shadow-card)]"
        >
          Try again
        </button>
      </div>
    );
  }
  const data: WeatherData = weather.data;
  return (
    <div className="card-elev overflow-hidden rounded-2xl">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--border)] px-5 py-3.5">
        <p className="font-display font-extrabold">
          {data.locationName}
          {data.country ? <span className="font-semibold text-[var(--dim)]">, {data.country}</span> : null}
        </p>
        <p className="text-xs text-[var(--dim)]">
          Live forecast · {data.source} · fetched {formatInstant(data.asOf)}
        </p>
      </div>
      {!data.eventInRange && (
        <p className="bg-[var(--gold-soft)] px-5 py-2.5 text-sm font-medium">
          Forecasts only reach about 16 days ahead, so the event day itself
          isn't covered yet — this is the outlook for the days we can see.
          Check back nearer the date for the day itself.
        </p>
      )}
      <ul className="divide-y divide-[var(--border)]">
        {data.days.map((d) => {
          const isEventDay = d.date === date;
          return (
            <li
              key={d.date}
              className={`flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-2.5 text-sm ${
                isEventDay ? "bg-[var(--accent-soft)] font-semibold" : ""
              }`}
            >
              <span className="w-36 shrink-0">
                {formatShortDate(d.date)}
                {isEventDay && (
                  <span className="btn-accent ml-2 rounded-full px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide">
                    Event day
                  </span>
                )}
              </span>
              <span className="min-w-28 flex-1">{d.condition}</span>
              <span className="font-display font-extrabold">
                {d.highC != null ? `${Math.round(d.highC)}°` : "—"}
                <span className="font-semibold text-[var(--dim)]">
                  {" / "}
                  {d.lowC != null ? `${Math.round(d.lowC)}°` : "—"}
                </span>
              </span>
              <span className="w-28 text-right text-[var(--dim)]">
                {d.precipChancePct != null
                  ? `${Math.round(d.precipChancePct)}% rain chance`
                  : "Rain n/a"}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const CURRENCY_NAMES: Record<string, string> = {
  USD: "US dollar",
  EUR: "Euro",
  AUD: "Australian dollar",
  CAD: "Canadian dollar",
  CHF: "Swiss franc",
  CNY: "Chinese yuan",
  INR: "Indian rupee",
  JPY: "Japanese yen",
  NGN: "Nigerian naira",
  NZD: "New Zealand dollar",
  ZAR: "South African rand",
};

function formatForeign(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-GB", {
      style: "currency",
      currency,
      maximumFractionDigits: currency === "JPY" ? 0 : 2,
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

function formatClock(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function CurrencyConverter() {
  const fx = useQuery({
    queryKey: ["fx-rates"],
    queryFn: () => api.getFxRates({}),
    // Reactive: re-check the market every 30 seconds while this page is
    // open, and refresh in the background too so rates are current the
    // moment the promoter comes back to the tab.
    refetchInterval: 30_000,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: "always",
  });
  const [pounds, setPounds] = useState("100");
  const [quote, setQuote] = useState("USD");
  // Conversion direction: "gbp-first" converts pounds into the chosen
  // currency; "foreign-first" converts an amount in the chosen currency
  // (e.g. naira) back into pounds.
  const [direction, setDirection] = useState<"gbp-first" | "foreign-first">(
    "gbp-first",
  );
  const [refreshing, setRefreshing] = useState(false);
  // Previous snapshot's rates, so each currency can show whether it just
  // moved up or down when a poll brings a new rate.
  const prevRatesRef = useRef<Map<string, number> | null>(null);
  const [moves, setMoves] = useState<Map<string, 1 | -1>>(new Map());
  const data = fx.data;
  useEffect(() => {
    if (!data) return;
    const prev = prevRatesRef.current;
    if (prev) {
      const next = new Map<string, 1 | -1>();
      for (const r of data.rates) {
        const before = prev.get(r.quote);
        if (before != null && before !== r.rate) {
          next.set(r.quote, r.rate > before ? 1 : -1);
        }
      }
      setMoves(next);
    }
    prevRatesRef.current = new Map(data.rates.map((r) => [r.quote, r.rate]));
  }, [data]);

  if (fx.isPending) {
    return <p className="text-sm text-[var(--dim)]">Loading live exchange rates…</p>;
  }
  if (fx.isError || !data) {
    return (
      <div>
        <p className="text-sm font-medium text-[var(--accent)]">
          {fx.error?.message ?? "Exchange rates couldn't load just now."}
        </p>
        <button
          type="button"
          onClick={() => fx.refetch()}
          className="chip-btn mt-3 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold shadow-[var(--shadow-card)]"
        >
          Try again
        </button>
      </div>
    );
  }
  const rates = data.rates;
  const selected = rates.find((r) => r.quote === quote) ?? rates[0];
  const amount = Number(pounds);
  const fromPounds = direction === "gbp-first";
  const converted =
    selected && Number.isFinite(amount)
      ? fromPounds
        ? amount * selected.rate
        : amount / selected.rate
      : null;
  const resultCurrency = fromPounds ? selected?.quote : "GBP";
  const selectedMove = selected ? moves.get(selected.quote) : undefined;

  const refreshNow = async () => {
    setRefreshing(true);
    try {
      await api.getFxRates({ force: true });
      await fx.refetch();
    } catch {
      // The automatic poll keeps retrying; the stale note below explains
      // if the last good rates are being shown.
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div>
      <div
        className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs"
        aria-live="polite"
      >
        <span className="inline-flex items-center gap-1.5 font-bold uppercase tracking-[0.1em]">
          <span
            aria-hidden="true"
            className={`pulse-dot inline-block h-2 w-2 rounded-full ${
              data.stale ? "bg-[var(--gold)]" : "bg-emerald-500"
            }`}
          />
          {data.stale ? "Showing last known rates" : "Live rates"}
        </span>
        <span className="text-[var(--dim)]">
          Checked {formatClock(data.asOf)} · updates automatically every
          30 seconds
        </span>
        <button
          type="button"
          onClick={refreshNow}
          disabled={refreshing || fx.isFetching}
          className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1 font-semibold shadow-[var(--shadow-card)] disabled:opacity-60"
        >
          {refreshing || fx.isFetching ? "Refreshing…" : "Refresh now"}
        </button>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm font-medium">
          {fromPounds
            ? "Amount in pounds (£)"
            : `Amount in ${selected?.quote ?? ""} — ${CURRENCY_NAMES[selected?.quote ?? ""] ?? selected?.quote ?? ""}`}
          <input
            aria-label={
              fromPounds
                ? "Amount in pounds"
                : `Amount in ${selected?.quote ?? "the chosen currency"}`
            }
            inputMode="decimal"
            className="field w-40 rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5"
            value={pounds}
            onChange={(e) => setPounds(e.target.value)}
          />
        </label>
        <button
          type="button"
          onClick={() =>
            setDirection(fromPounds ? "foreign-first" : "gbp-first")
          }
          aria-label="Swap direction — convert the other way round"
          className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-sm font-semibold shadow-[var(--shadow-card)]"
        >
          ⇄ Swap
        </button>
        <label className="grid gap-1 text-sm font-medium">
          {fromPounds ? "Convert to" : "Convert from"}
          <select
            aria-label={
              fromPounds ? "Currency to convert to" : "Currency to convert from"
            }
            className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5"
            value={selected?.quote ?? ""}
            onChange={(e) => setQuote(e.target.value)}
          >
            {rates.map((r) => (
              <option key={r.quote} value={r.quote}>
                {r.quote} — {CURRENCY_NAMES[r.quote] ?? r.quote}
              </option>
            ))}
          </select>
        </label>
        <div className="pb-1">
          <p className="text-xs font-bold uppercase tracking-[0.12em] text-[var(--dim)]">
            That's about
          </p>
          <p className="font-display text-3xl font-black leading-tight">
            {converted != null && resultCurrency
              ? formatForeign(converted, resultCurrency)
              : "—"}
            {selectedMove != null && (
              <span
                className={`ml-2 align-middle text-base font-bold ${
                  selectedMove > 0 ? "text-emerald-600" : "text-red-500"
                }`}
                aria-label={
                  selectedMove > 0
                    ? "Rate just moved up"
                    : "Rate just moved down"
                }
              >
                {selectedMove > 0 ? "▲" : "▼"}
              </span>
            )}
          </p>
          {selected && (
            <p className="mt-0.5 text-xs text-[var(--dim)]">
              {fromPounds
                ? `at £1 = ${formatForeign(selected.rate, selected.quote)}`
                : `at ${formatForeign(1, selected.quote)} = ${formatForeign(1 / selected.rate, "GBP")}`}
            </p>
          )}
        </div>
      </div>
      <ul className="mt-5 grid gap-1.5 text-sm sm:grid-cols-2">
        {rates.map((r) => {
          const move = moves.get(r.quote);
          return (
            <li
              key={r.quote}
              className="flex items-baseline justify-between gap-3 rounded-xl bg-[var(--surface-alt)]/60 px-3.5 py-2"
            >
              <span className="font-semibold">
                {r.quote}
                <span className="ml-1.5 font-normal text-[var(--dim)]">
                  {CURRENCY_NAMES[r.quote] ?? ""}
                </span>
              </span>
              <span className="font-display font-extrabold">
                £1 = {formatForeign(r.rate, r.quote)}
                {move != null && (
                  <span
                    className={`ml-1.5 text-xs font-bold ${
                      move > 0 ? "text-emerald-600" : "text-red-500"
                    }`}
                    aria-label={
                      move > 0 ? "Rate just moved up" : "Rate just moved down"
                    }
                  >
                    {move > 0 ? "▲" : "▼"}
                  </span>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="mt-3 text-xs text-[var(--dim)]">
        Live rates from Frankfurter (European Central Bank reference rates)
        {data.sourceDate ? `, dated ${data.sourceDate}` : ""} · last fetched{" "}
        {formatInstant(data.asOf)}. This converter re-checks the market
        every 30 seconds and updates the figures on screen as soon as a rate
        changes. Reference rates for planning — a bank or card provider's
        actual rate will differ slightly.
      </p>
    </div>
  );
}

function PlannerTools() {
  const [city, setCity] = useState("");
  const [date, setDate] = useState(defaultEventDate());
  const [lookup, setLookup] = useState<{ city: string; date: string } | null>(null);
  const [notice, setNotice] = useState("");

  return (
    <div className="mx-auto mt-6 max-w-3xl">
      <h1 className="font-display text-4xl font-extrabold tracking-tight">
        Planner tools
      </h1>
      <p className="mt-1 text-[var(--dim)]">
        Two things promoters asked for: the weather for the day of the show,
        and a quick way to price tickets when your money isn't pounds.
      </p>

      <section className="card-elev mt-6 rounded-[26px] p-6 shadow-[var(--shadow-lift)] sm:p-7" aria-labelledby="tools-weather">
        <h2 id="tools-weather" className="font-display text-[22px] font-bold tracking-tight">
          Event-day weather
        </h2>
        <p className="mt-1 text-sm text-[var(--dim)]">
          Check the live forecast for your event's city, from today right up
          to the day itself.
        </p>
        <form
          className="mt-4 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!city.trim()) {
              setNotice("Type the event's city first.");
              return;
            }
            setNotice("");
            setLookup({ city: city.trim(), date });
          }}
        >
          <label className="grid flex-1 gap-1 text-sm font-medium min-w-44">
            Event city
            <input
              {...FIELDS.getEventWeather.city}
              aria-label="Event city for the weather check"
              className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5"
              value={city}
              onChange={(e) => setCity(e.target.value)}
              placeholder="e.g. Sunderland"
            />
          </label>
          <label className="grid gap-1 text-sm font-medium">
            Event date
            <input
              type="date"
              aria-label="Event date for the weather check"
              className="field rounded-xl border border-[var(--border)] bg-[var(--surface-alt)]/60 px-3.5 py-2.5"
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
          </label>
          <button type="submit" className="btn-ink rounded-full px-5 py-2.5 font-bold">
            Check weather
          </button>
        </form>
        {notice && (
          <p role="alert" className="mt-3 text-sm font-medium text-[var(--accent)]">{notice}</p>
        )}
        {lookup && (
          <div className="mt-4">
            <WeatherPanel city={lookup.city} date={lookup.date} />
          </div>
        )}
      </section>

      <section className="card-elev mt-6 rounded-[26px] p-6 shadow-[var(--shadow-lift)] sm:p-7" aria-labelledby="tools-currency">
        <h2 id="tools-currency" className="font-display text-[22px] font-bold tracking-tight">
          Currency converter
        </h2>
        <p className="mt-1 text-sm text-[var(--dim)]">
          Not dealing in pounds? Convert your ticket prices, fees or takings
          at the live market rate — it re-checks every 30 seconds and updates
          on screen the moment a rate moves.
        </p>
        <div className="mt-4">
          <CurrencyConverter />
        </div>
      </section>
    </div>
  );
}

// ---------- promoter dashboard ----------

function EventStaffPanel({ eventId, accountId }: { eventId: number; accountId: number }) {
  const queryClient = useQueryClient();
  const [staffName, setStaffName] = useState("");
  const [staffEmail, setStaffEmail] = useState("");
  const [error, setError] = useState("");
  const [lastCode, setLastCode] = useState("");
  const staff = useQuery({
    queryKey: ["event-staff", eventId],
    queryFn: () => api.listEventStaff({ eventId }),
  });
  const invite = useMutation({
    mutationFn: async () => await api.inviteDoorStaff({ eventId, accountId, staffName: staffName.trim(), staffEmail: staffEmail.trim() }),
    onSuccess: (d) => { setLastCode(d.accessCode); setStaffName(""); setStaffEmail(""); setError(""); queryClient.invalidateQueries({ queryKey: ["event-staff", eventId] }); },
    onError: (e) => setError(e.message),
  });
  const remove = useMutation({
    mutationFn: async (staffId: number) => await api.removeDoorStaff({ staffId }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["event-staff", eventId] }),
    onError: (e) => setError(e.message),
  });
  const active = (staff.data?.staff ?? []).filter((s) => s.active);
  return (
    <div className="mt-4 border-t border-[var(--border)] pt-3.5">
      <h3 className="font-display text-[15px] font-extrabold">🚪 Door staff for this event only</h3>
      <p className="mt-0.5 text-sm text-[var(--dim)]">Invite a doorman for just this event. They get their own DOOR code to sign in on Door check-in — they can only scan this event's tickets. No money, no editing, no other events, and never your account.</p>
      {active.length > 0 && (
        <ul className="mt-3 grid gap-2">
          {active.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--surface-alt)]/60 px-3.5 py-2.5 text-sm">
              <strong>{s.staffName}</strong>
              {s.staffEmail && <span className="text-[var(--dim)]">{s.staffEmail}</span>}
              <code className="rounded-md bg-[var(--surface)] px-2 py-0.5 font-mono text-[13px] font-bold">{s.accessCode}</code>
              <button type="button" onClick={() => remove.mutate(s.id)} disabled={remove.isPending} className="ml-auto text-sm font-bold text-[var(--accent)] disabled:opacity-50" aria-label={`Remove door staff ${s.staffName}`}>Remove access</button>
            </li>
          ))}
        </ul>
      )}
      {lastCode && <p role="status" className="mt-3 rounded-xl bg-[var(--green-soft)] px-3.5 py-2.5 text-sm font-medium text-[var(--green)]">Door code created: <code className="font-mono font-bold">{lastCode}</code> — give this code to your doorman for this event only. It also appears in the list above.</p>}
      <form className="mt-3 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (!staffName.trim()) { setError("Add the doorman's name first."); return; } invite.mutate(); }}>
        <label className="sr-only" htmlFor={`staff-name-${eventId}`}>Doorman name</label>
        <input {...FIELDS.inviteDoorStaff.staffName} id={`staff-name-${eventId}`} aria-label="Doorman name" className="field min-w-36 flex-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm" value={staffName} onChange={(e) => setStaffName(e.target.value)} placeholder="Doorman's name" />
        <label className="sr-only" htmlFor={`staff-email-${eventId}`}>Doorman email (optional)</label>
        <input {...FIELDS.inviteDoorStaff.staffEmail} id={`staff-email-${eventId}`} aria-label="Doorman email (optional)" className="field min-w-36 flex-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm" value={staffEmail} onChange={(e) => setStaffEmail(e.target.value)} placeholder="Email (optional)" />
        <button type="submit" disabled={invite.isPending} className="btn-ink rounded-full px-4 py-2 text-sm font-bold disabled:opacity-50">{invite.isPending ? "Inviting…" : "Invite door staff"}</button>
      </form>
      {error && <p role="alert" className="mt-2 text-sm font-medium text-[var(--accent)]">{error}</p>}
    </div>
  );
}

function OrganiserDashboardView({ account, onNeedAccount }: { account: AccountItem | null; onNeedAccount: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [dashError, setDashError] = useState("");
  // Ending a fundraiser early: two-step confirm, since it can't be undone.
  const [confirmEndId, setConfirmEndId] = useState<number | null>(null);
  const endFundraiser = useMutation({
    mutationFn: async (campaignId: number) => await api.endCampaign({ campaignId, accountId: account?.id ?? 0 }),
    onSuccess: () => { setConfirmEndId(null); setDashError(""); queryClient.invalidateQueries({ queryKey: ["organiser-dashboard"] }); queryClient.invalidateQueries({ queryKey: ["campaigns"] }); queryClient.invalidateQueries({ queryKey: ["campaign"] }); queryClient.invalidateQueries({ queryKey: ["leaderboards"] }); },
    onError: (e) => { setConfirmEndId(null); setDashError(e.message); },
  });
  const byAccount = canDo(account, "organiser");
  const dash = useQuery({
    queryKey: ["organiser-dashboard", byAccount ? account.id : submitted],
    queryFn: () => api.organiserDashboard(byAccount ? { accountId: account.id } : { organiserName: submitted }),
    enabled: byAccount || submitted.length > 0,
    refetchOnMount: "always",
    refetchInterval: 15_000,
  });
  const list = dash.data?.campaigns ?? [];
  return (
    <div className="mx-auto mt-6 max-w-3xl">
      <h1 className="font-display text-4xl font-extrabold tracking-tight">My fundraisers</h1>
      <p className="mt-1 text-[var(--dim)]">Your fundraisers, how much they've raised, who's donated, the updates you've posted and your payout details.</p>
      {!byAccount && (
        <>
          <div className="mt-4 rounded-2xl border border-[var(--gold)]/40 bg-[var(--gold-soft)] px-4 py-3 text-sm"><strong>Your account unlocks this properly.</strong> Sign in (with “Raise funds” on) so your fundraisers are tied to you. <button type="button" onClick={onNeedAccount} className="btn-gold ml-2 rounded-full px-4 py-1.5 font-display text-sm font-bold">Create / sign in</button></div>
          <form className="mt-4 flex gap-2" onSubmit={(e) => { e.preventDefault(); setSubmitted(name.trim()); }}>
            <label className="sr-only" htmlFor="organiser-name">Organiser name</label>
            <input id="organiser-name" aria-label="Organiser name" className="flex-1 field rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 shadow-[var(--shadow-card)]" value={name} onChange={(e) => setName(e.target.value)} placeholder="Organiser name used when starting (older fundraisers)" />
            <button type="submit" className="btn-ink rounded-full px-5 py-2.5 font-bold">Show my fundraisers</button>
          </form>
        </>
      )}
      {byAccount && <p role="status" className="mt-4 rounded-2xl bg-[var(--green-soft)] px-4 py-3 text-sm font-medium text-[var(--green)]">Signed in as <strong>{account.displayName}</strong> · Payout note: {account.payoutDetails || "not set yet — add it on the Account tab"}</p>}
      {dashError && <p role="alert" className="mt-3 text-sm font-medium text-[var(--accent)]">{dashError}</p>}
      {(byAccount || submitted) && dash.isPending && <p className="mt-6 text-[var(--dim)]">Loading your fundraisers…</p>}
      {(byAccount || submitted) && dash.isSuccess && list.length === 0 && <p className="mt-6 rounded-[22px] border-2 border-dashed border-[var(--border-strong)] bg-[var(--surface)]/60 p-6 text-center">No fundraisers found yet. Use “Start a fundraiser” above to create the first one.</p>}
      {list.length > 0 && (
        <>
          <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-3">
            <div className="rounded-[22px] p-5 text-[#1b140e] shadow-[var(--shadow-gold)]" style={{ background: "var(--grad-gold)" }}>
              <p className="text-sm font-semibold opacity-75">Total raised (demo)</p>
              <p className="font-display text-3xl font-black">{money(dash.data?.totalRaisedPence ?? 0)}</p>
            </div>
            <div className="card-elev rounded-[22px] p-5">
              <p className="text-sm text-[var(--dim)]">You receive (after fees)</p>
              <p className="font-display text-3xl font-black text-[var(--green)]">{money(list.reduce((s, c) => s + c.netPence, 0))}</p>
            </div>
            <div className="card-elev rounded-[22px] p-5">
              <p className="text-sm text-[var(--dim)]">Total donors</p>
              <p className="font-display text-3xl font-black">{dash.data?.totalDonors ?? 0}</p>
            </div>
          </div>
          <div className="mt-5 grid gap-4">
            {list.map((c) => (
              <article key={c.id} className="card-elev rounded-[22px] p-5">
                <h2 className="font-display flex flex-wrap items-center gap-2 text-lg font-extrabold">{c.title}{c.endedAt && <span className="rounded-full bg-[var(--surface-alt)] px-2.5 py-0.5 text-[11px] font-extrabold uppercase tracking-wide text-[var(--dim)]">Ended{` · ${formatInstant(c.endedAt)}`}</span>}</h2>
                <p className="text-sm text-[var(--dim)]">For {c.beneficiary} · {c.category}</p>
                <div className="mt-3"><ProgressBar raisedPence={c.raisedPence} goalPence={c.goalPence} /></div>
                <dl className="mt-3 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
                  <div><dt className="text-[var(--dim)]">Raised</dt><dd className="font-display text-lg font-extrabold">{money(c.raisedPence)}</dd></div>
                  <div><dt className="text-[var(--dim)]">Donors</dt><dd className="font-display text-lg font-extrabold">{c.donorCount}</dd></div>
                  <div><dt className="text-[var(--dim)]">Updates posted</dt><dd className="font-display text-lg font-extrabold">{c.updatesCount}</dd></div>
                  <div><dt className="text-[var(--dim)]">Top donor</dt><dd className="font-display text-lg font-extrabold">{c.topDonors[0] ? `${c.topDonors[0].donorName} · ${money(c.topDonors[0].amountPence)}` : "—"}</dd></div>
                </dl>
                <p className="mt-3 flex flex-wrap items-center gap-2">
                  <CampaignPlanBadge campaign={c} />
                  <span className="text-sm text-[var(--dim)]">{c.feeModel === "prepaid" ? `Listing fee ${money(c.listingFeePence)} prepaid — no fee is taken from donations.` : `Ticketzila takes ${c.feeRatePct}% of donations as they come in.`}</span>
                </p>
                <dl className="mt-3 grid grid-cols-2 gap-2 rounded-2xl bg-[var(--surface-alt)]/60 p-3.5 text-sm">
                  <div><dt className="text-[var(--dim)]">Ticketzila fee{c.feeModel === "prepaid" ? " (prepaid — none from donations)" : ` (${c.feeRatePct}%)`}</dt><dd className="font-display text-base font-extrabold">{money(c.feePence)}</dd></div>
                  <div><dt className="text-[var(--dim)]">You receive</dt><dd className="font-display text-base font-extrabold text-[var(--green)]">{money(c.netPence)}</dd></div>
                </dl>
                <p className="mt-2 text-sm text-[var(--dim)]">Payout (demo ledger): {money(c.netPence)} payable to {account?.payoutDetails || "your payout details on the Account tab"} once live payouts are connected. Post updates from the fundraiser's own page so supporters see them straight away.</p>
                {byAccount && !c.endedAt && (
                  <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-[var(--border)] pt-3.5">
                    {confirmEndId === c.id ? (
                      <span className="flex flex-wrap items-center gap-2 text-sm">
                        <strong>End this fundraiser? No new donations can be made — this can&apos;t be undone. It closes at {money(c.raisedPence)} raised.</strong>
                        <button type="button" disabled={endFundraiser.isPending} onClick={() => endFundraiser.mutate(c.id)} className="rounded-full bg-red-700 px-4 py-2 font-display text-sm font-bold text-white disabled:opacity-50">Yes, end fundraiser now</button>
                        <button type="button" onClick={() => setConfirmEndId(null)} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold shadow-[var(--shadow-card)]">Keep it open</button>
                      </span>
                    ) : (
                      <button type="button" disabled={endFundraiser.isPending} onClick={() => setConfirmEndId(c.id)} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-bold shadow-[var(--shadow-card)] disabled:opacity-50">End fundraiser now</button>
                    )}
                  </div>
                )}
              </article>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function EventsDashboardView({ account, onNeedAccount, onOpen }: { account: AccountItem | null; onNeedAccount: () => void; onOpen: (id: number) => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [weatherFor, setWeatherFor] = useState<number | null>(null);
  const [dashError, setDashError] = useState("");
  const byAccount = canDo(account, "promoter");
  const dash = useQuery({
    queryKey: ["dashboard", byAccount ? `acct-${account.id}` : submitted],
    queryFn: () => api.promoterDashboard(byAccount ? { accountId: account.id } : { promoterName: submitted }),
    enabled: byAccount || submitted.length > 0,
    // Sales change the totals: always refetch when the dashboard is
    // opened (never show the pre-purchase snapshot) and poll every
    // 15 seconds while it stays open, like the leaderboards do — so a
    // purchase or a door check-in shows up without a manual refresh.
    refetchOnMount: "always",
    refetchInterval: 15_000,
  });
  const promote = useMutation({
    mutationFn: async (v: { eventId: number; promoted: boolean }) => await api.promoteEvent({ eventId: v.eventId, accountId: account?.id ?? 0, promoted: v.promoted }),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["dashboard"] }); queryClient.invalidateQueries({ queryKey: ["events"] }); queryClient.invalidateQueries({ queryKey: ["leaderboards"] }); },
    onError: (e) => setDashError(e.message),
  });
  // Ending ticket sales early: two-step confirm, since it can't be undone.
  const [confirmEndId, setConfirmEndId] = useState<number | null>(null);
  const endSales = useMutation({
    mutationFn: async (eventId: number) => await api.endEvent({ eventId, accountId: account?.id ?? 0 }),
    onSuccess: () => { setConfirmEndId(null); setDashError(""); queryClient.invalidateQueries({ queryKey: ["dashboard"] }); queryClient.invalidateQueries({ queryKey: ["events"] }); queryClient.invalidateQueries({ queryKey: ["event"] }); queryClient.invalidateQueries({ queryKey: ["leaderboards"] }); },
    onError: (e) => { setConfirmEndId(null); setDashError(e.message); },
  });
  const list = dash.data?.events ?? [];
  const totalGross = list.reduce((s, e) => s + e.grossPence, 0);
  const totalFees = list.reduce((s, e) => s + e.feePence, 0);
  const totalNet = list.reduce((s, e) => s + e.netPence, 0);
  const totalSold = list.reduce((s, e) => s + e.ticketsSold, 0);
  const totalPublicityFees = list.filter((e) => e.listingType === "publicity" && e.publicityFeeStatus === "paid").reduce((s, e) => s + e.publicityFeePence, 0);
  const showResults = byAccount || submitted.length > 0;

  return (
    <div className="mx-auto mt-6 max-w-3xl">
      <h1 className="font-display text-4xl font-extrabold tracking-tight">My events</h1>
      <p className="mt-1 text-[var(--dim)]">Every show tied to your promoter account: what's sold, what's been taken, the Ticketzila fee, what you keep, and how many fans are through the door.</p>
      {byAccount ? (
        <p role="status" className="mt-4 rounded-2xl bg-[var(--green-soft)] px-4 py-3 text-sm font-medium text-[var(--green)]">Signed in as <strong>{account.displayName}</strong> — showing only your events. Your fundraisers live in the My fundraisers section of this same dashboard.</p>
      ) : (
        <>
          <div className="mt-4 rounded-2xl border border-[var(--gold)]/40 bg-[var(--gold-soft)] px-4 py-3 text-sm"><strong>Your account unlocks this properly</strong> — promote toggles, door-staff invites and fees per event. <button type="button" onClick={onNeedAccount} className="btn-accent ml-2 rounded-full px-4 py-1.5 font-display text-sm font-bold">Create / sign in</button></div>
          <form className="mt-4 flex gap-2" onSubmit={(e) => { e.preventDefault(); setSubmitted(name.trim()); }}>
            <label className="sr-only" htmlFor="promoter-name">Promoter name</label>
            <input {...FIELDS.promoterDashboard.promoterName} id="promoter-name" aria-label="Promoter name" className="flex-1 field rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 shadow-[var(--shadow-card)]" value={name} onChange={(e) => setName(e.target.value)} placeholder="Promoter name used when listing (older listings)" />
            <button type="submit" className="btn-ink rounded-full px-5 py-2.5 font-bold">Show my events</button>
          </form>
        </>
      )}
      {dashError && <p role="alert" className="mt-3 text-sm font-medium text-[var(--accent)]">{dashError}</p>}
      {showResults && dash.isPending && <p className="mt-6 text-[var(--dim)]">Loading your shows…</p>}
      {showResults && dash.isSuccess && list.length === 0 && (
        <p className="mt-6 rounded-[22px] border-2 border-dashed border-[var(--border-strong)] bg-[var(--surface)]/60 p-6 text-center">No events listed under {byAccount ? `your account (${account.displayName})` : `“${submitted}”`} yet. Use “Sell tickets” above to list the first one.</p>
      )}
      {list.length > 0 && (
        <>
          <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-[22px] p-5 text-[var(--on-ink)] shadow-[var(--shadow-lift)]" style={{ background: "var(--grad-ink)" }}>
              <p className="text-sm opacity-75">Total taken (demo)</p>
              <p className="font-display text-3xl font-black">{money(totalGross)}</p>
            </div>
            <div className="card-elev rounded-[22px] p-5">
              <p className="text-sm text-[var(--dim)]">You keep (after fees)</p>
              <p className="font-display text-3xl font-black text-[var(--green)]">{money(totalNet)}</p>
            </div>
            <div className="card-elev rounded-[22px] p-5">
              <p className="text-sm text-[var(--dim)]">Tickets sold</p>
              <p className="font-display text-3xl font-black">{totalSold}</p>
            </div>
            <div className="card-elev rounded-[22px] p-5">
              <p className="text-sm text-[var(--dim)]">Ticketzila fees · Free-entry fees prepaid</p>
              <p className="font-display text-xl font-black">{money(totalFees)} <span className="text-sm font-bold text-[var(--dim)]">· {money(totalPublicityFees)}</span></p>
            </div>
          </div>
          <p className="mt-2 text-xs text-[var(--dim)]">Paid tickets are Pay As You Earn: 2% on standard listings, 3% <strong>total</strong> on promoted listings (never 2% + 3%). Free-entry listings prepaid their one-off listing fee instead — Prepay &amp; Keep It All.</p>
          <div className="mt-5 grid gap-4">
            {list.map((event) => (
              <article key={event.id} className="card-elev rounded-[22px] p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="font-display flex flex-wrap items-center gap-2 text-lg font-extrabold">{event.title} {event.promoted && <span className="btn-accent rounded-full px-2.5 py-0.5 text-[11px] font-extrabold uppercase tracking-wide">★ Promoted</span>}{event.endedAt && <span className="rounded-full bg-[var(--surface-alt)] px-2.5 py-0.5 text-[11px] font-extrabold uppercase tracking-wide text-[var(--dim)]">Sales ended{event.endedAt ? ` · ${formatInstant(event.endedAt)}` : ""}</span>}</h2>
                    <p className="text-sm text-[var(--dim)]">{formatEventDate(event.eventDate, event.eventTime)} · {event.venue}, {event.city} · {event.viewCount} views</p>
                    <p className="mt-0.5 flex items-center gap-1 text-xs font-bold">
                      <PinIcon size={12} />
                      {event.latitude != null ? (<span className="text-[var(--green)]">Map pin set — buyers see the exact location &amp; directions</span>) : (<span className="text-[var(--dim)]">No map pin — buyers get directions from the venue name only</span>)}
                    </p>
                  </div>
                  <button type="button" onClick={() => onOpen(event.id)} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold shadow-[var(--shadow-card)]">View listing</button>
                </div>
                {event.listingType === "publicity" ? (
                  <p className="mt-3 flex flex-wrap items-center gap-2 text-sm">
                    <span className="btn-gold rounded-full px-2.5 py-1 text-[11px] font-extrabold uppercase tracking-wide">Free entry</span>
                    <span>Listing fee <strong>{money(event.publicityFeePence)}</strong> · {event.publicityFeeStatus === "paid" ? "Prepaid (demo)" : "Not paid"} · no tickets sold for this event</span>
                  </p>
                ) : (
                  <>
                    <dl className="mt-3 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
                      <div><dt className="text-[var(--dim)]">Taken</dt><dd className="font-display text-lg font-extrabold">{money(event.grossPence)}</dd></div>
                      <div><dt className="text-[var(--dim)]">Sold</dt><dd className="font-display text-lg font-extrabold">{event.ticketsSold}</dd></div>
                      <div><dt className="text-[var(--dim)]">Paid orders</dt><dd className="font-display text-lg font-extrabold">{event.orders}</dd></div>
                      <div><dt className="text-[var(--dim)]">Checked in</dt><dd className="font-display text-lg font-extrabold">{event.checkedIn}</dd></div>
                    </dl>
                    <dl className="mt-3 grid grid-cols-3 gap-2 rounded-2xl bg-[var(--surface-alt)]/60 p-3.5 text-sm">
                      <div><dt className="text-[var(--dim)]">Ticketzila fee ({event.feeRatePct}%{event.promoted ? " total — promoted" : " standard"})</dt><dd className="font-display text-base font-extrabold">{money(event.feePence)}</dd></div>
                      <div><dt className="text-[var(--dim)]">You keep</dt><dd className="font-display text-base font-extrabold text-[var(--green)]">{money(event.netPence)}</dd></div>
                      <div><dt className="text-[var(--dim)]">Rate check</dt><dd className="text-[13px] font-semibold">{event.promoted ? "3% altogether — not 2% + 3%" : "2% — Promote to reach more fans at 3% total"}</dd></div>
                    </dl>
                    <ul className="mt-3 grid gap-1 text-sm">
                      {event.tiers.map((t) => (
                        <li key={t.id} className="flex justify-between border-t border-[var(--border)] pt-1.5"><span>{t.name}</span><span className="text-[var(--dim)]">{t.sold} sold · {t.remaining} left · {money(t.pricePence)}</span></li>
                      ))}
                    </ul>
                    {byAccount && (
                      <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-[var(--border)] pt-3.5">
                        {!event.endedAt && <button type="button" aria-pressed={event.promoted} disabled={promote.isPending} onClick={() => promote.mutate({ eventId: event.id, promoted: !event.promoted })} className={`rounded-full px-5 py-2.5 font-display text-sm font-bold disabled:opacity-50 ${event.promoted ? "border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]" : "btn-accent"}`}>{event.promoted ? "Stop promoting" : "⭐ Promote — 3% total fee"}</button>}
                        <span className="text-sm text-[var(--dim)]">{event.promoted ? "Promoted: big homepage card, top of listings & search, Promoted label." : "Promotion puts this event in the homepage Promoted section with a bigger card."}</span>
                        {!event.endedAt && (
                          confirmEndId === event.id ? (
                            <span className="flex flex-wrap items-center gap-2 text-sm">
                              <strong>End sales? No new tickets can be sold — this can&apos;t be undone. Tickets already sold stay valid.</strong>
                              <button type="button" disabled={endSales.isPending} onClick={() => endSales.mutate(event.id)} className="rounded-full bg-red-700 px-4 py-2 font-display text-sm font-bold text-white disabled:opacity-50">Yes, end sales now</button>
                              <button type="button" onClick={() => setConfirmEndId(null)} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold shadow-[var(--shadow-card)]">Keep selling</button>
                            </span>
                          ) : (
                            <button type="button" disabled={endSales.isPending} onClick={() => setConfirmEndId(event.id)} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-bold shadow-[var(--shadow-card)] disabled:opacity-50">End sales now</button>
                          )
                        )}
                      </div>
                    )}
                  </>
                )}
                {byAccount && event.listingType !== "publicity" && <EventStaffPanel eventId={event.id} accountId={account.id} />}
                <div className="mt-4 border-t border-[var(--border)] pt-3.5">
                  <button type="button" aria-expanded={weatherFor === event.id} onClick={() => setWeatherFor((cur) => (cur === event.id ? null : event.id))} className="chip-btn rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-semibold shadow-[var(--shadow-card)]">{weatherFor === event.id ? "Hide event-day weather" : "Check event-day weather"}</button>
                  {weatherFor === event.id && (<div className="mt-3"><WeatherPanel city={event.city} date={event.eventDate} /></div>)}
                </div>
              </article>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// ---------- unified dashboard: one account, two sections ----------

function PromoterDashboard({ account, section, onSectionChange, onAccountChange, onNeedAccount, onOpen, onOpenContest, onStartVote }: { account: AccountItem | null; section: "events" | "fundraisers" | "voting"; onSectionChange: (s: "events" | "fundraisers" | "voting") => void; onAccountChange: (a: AccountItem | null) => void; onNeedAccount: () => void; onOpen: (id: number) => void; onOpenContest: (id: number) => void; onStartVote: () => void }) {
  const setSection = onSectionChange;
  const [notice, setNotice] = useState("");
  const addRole = useMutation({
    mutationFn: async (role: "promoter" | "organiser") => {
      const roles: ("promoter" | "organiser")[] = [];
      if (canDo(account, "promoter") || role === "promoter") roles.push("promoter");
      if (canDo(account, "organiser") || role === "organiser") roles.push("organiser");
      return await api.updateAccountRoles({ accountId: account?.id ?? 0, roles });
    },
    onSuccess: (d, role) => {
      onAccountChange(d.account);
      setSection(role === "promoter" ? "events" : "fundraisers");
      setNotice(role === "promoter" ? "“Sell tickets” is now on for your account — this section is yours." : "“Raise funds” is now on for your account — this section is yours.");
    },
    onError: (e) => setNotice(e.message),
  });

  if (!account) {
    // Not signed in: keep the older name-lookup views, with the account prompt.
    const tabBtn = (s: "events" | "fundraisers" | "voting", label: string) => (
      <button type="button" aria-pressed={section === s} onClick={() => setSection(s)} className={`rounded-full px-5 py-2.5 font-display text-sm font-bold ${section === s ? "btn-ink" : "border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]"}`}>{label}</button>
    );
    return (
      <div>
        <div className="mx-auto mt-6 flex max-w-3xl flex-wrap gap-2" role="group" aria-label="Dashboard sections">
          {tabBtn("events", "🎟️ My events")}
          {tabBtn("fundraisers", "💛 My fundraisers")}
          {tabBtn("voting", "🗳️ My voting contests")}
        </div>
        {section === "events" && <EventsDashboardView account={null} onNeedAccount={onNeedAccount} onOpen={onOpen} />}
        {section === "fundraisers" && <OrganiserDashboardView account={null} onNeedAccount={onNeedAccount} />}
        {section === "voting" && <VotingDashboardView account={null} onNeedAccount={onNeedAccount} onOpenContest={onOpenContest} onStartVote={onStartVote} />}
      </div>
    );
  }

  const sellOn = canDo(account, "promoter");
  const raiseOn = canDo(account, "organiser");
  return (
    <div>
      <div className="mx-auto mt-6 max-w-3xl">
        <p className="text-sm text-[var(--dim)]">Signed in as <strong className="text-[var(--text)]">{account.displayName}</strong> · {roleLabel(account)} · One dashboard for everything.</p>
        {isAdmin(account) && (
          <p role="status" className="mt-3 rounded-2xl border border-[var(--gold)]/50 bg-[var(--gold-soft)] px-4 py-3 text-sm font-medium leading-relaxed">
            🛡️ <strong>Admin view — for testing:</strong> the three sections below show <strong>every</strong> event, fundraiser and voting contest on Ticketzila, not just the ones you created, and you can promote any event, invite door staff for any event, and close any contest.
          </p>
        )}
        <div className="mt-3 grid grid-cols-3 gap-2" role="group" aria-label="Dashboard sections">
          <button type="button" aria-pressed={section === "events"} onClick={() => setSection("events")} className={`rounded-2xl px-4 py-3.5 font-display text-base font-extrabold ${section === "events" ? "btn-accent" : "border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]"}`}>🎟️ My events{!sellOn && <span className="block text-xs font-semibold opacity-80">Not switched on yet</span>}</button>
          <button type="button" aria-pressed={section === "fundraisers"} onClick={() => setSection("fundraisers")} className={`rounded-2xl px-4 py-3.5 font-display text-base font-extrabold ${section === "fundraisers" ? "btn-gold" : "border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]"}`}>💛 My fundraisers{!raiseOn && <span className="block text-xs font-semibold opacity-80">Not switched on yet</span>}</button>
          <button type="button" aria-pressed={section === "voting"} onClick={() => setSection("voting")} className={`rounded-2xl px-4 py-3.5 font-display text-base font-extrabold ${section === "voting" ? "btn-ink" : "border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]"}`}>🗳️ My voting{!raiseOn && <span className="block text-xs font-semibold opacity-80">Not switched on yet</span>}</button>
        </div>
        {notice && <p role="status" className="mt-3 rounded-xl bg-[var(--green-soft)] px-4 py-2.5 text-sm font-bold text-[var(--green)]">{notice}</p>}
      </div>

      {section === "events" && (
        sellOn
          ? <EventsDashboardView account={account} onNeedAccount={onNeedAccount} onOpen={onOpen} />
          : (
            <div className="mx-auto mt-6 max-w-3xl">
              <h1 className="font-display text-4xl font-extrabold tracking-tight">My events</h1>
              <div className="mt-4 rounded-[22px] border-2 border-dashed border-[var(--border-strong)] bg-[var(--surface)]/60 p-8 text-center">
                <p className="font-display text-lg font-extrabold">Selling tickets isn't switched on for your account yet</p>
                <p className="mx-auto mt-1 max-w-md text-sm text-[var(--dim)]">No problem — and no registering again. Add it to this same account and your events, promote tools and door staff will live right here.</p>
                <button type="button" disabled={addRole.isPending} onClick={() => addRole.mutate("promoter")} className="btn-accent mt-4 rounded-full px-6 py-3 font-display text-base font-bold disabled:opacity-50">{addRole.isPending ? "Switching on…" : "Add “Sell tickets” to my account"}</button>
              </div>
            </div>
          )
      )}
      {section === "fundraisers" && (
        raiseOn
          ? <OrganiserDashboardView account={account} onNeedAccount={onNeedAccount} />
          : (
            <div className="mx-auto mt-6 max-w-3xl">
              <h1 className="font-display text-4xl font-extrabold tracking-tight">My fundraisers</h1>
              <div className="mt-4 rounded-[22px] border-2 border-dashed border-[var(--border-strong)] bg-[var(--surface)]/60 p-8 text-center">
                <p className="font-display text-lg font-extrabold">Raising funds isn't switched on for your account yet</p>
                <p className="mx-auto mt-1 max-w-md text-sm text-[var(--dim)]">No problem — and no registering again. Add it to this same account and your fundraisers, donors and updates will live right here.</p>
                <button type="button" disabled={addRole.isPending} onClick={() => addRole.mutate("organiser")} className="btn-gold mt-4 rounded-full px-6 py-3 font-display text-base font-bold disabled:opacity-50">{addRole.isPending ? "Switching on…" : "Add “Raise funds” to my account"}</button>
              </div>
            </div>
          )
      )}
      {section === "voting" && (
        raiseOn
          ? <VotingDashboardView account={account} onNeedAccount={onNeedAccount} onOpenContest={onOpenContest} onStartVote={onStartVote} />
          : (
            <div className="mx-auto mt-6 max-w-3xl">
              <h1 className="font-display text-4xl font-extrabold tracking-tight">My voting contests</h1>
              <div className="mt-4 rounded-[22px] border-2 border-dashed border-[var(--border-strong)] bg-[var(--surface)]/60 p-8 text-center">
                <p className="font-display text-lg font-extrabold">Voting contests aren't switched on for your account yet</p>
                <p className="mx-auto mt-1 max-w-md text-sm text-[var(--dim)]">Voting contests live on the organiser side of your account, alongside fundraisers. Add “Raise funds” to this same account — no registering again — and your contests, live results and paid-vote earnings will live right here.</p>
                <button type="button" disabled={addRole.isPending} onClick={() => addRole.mutate("organiser")} className="btn-ink mt-4 rounded-full px-6 py-3 font-display text-base font-bold disabled:opacity-50">{addRole.isPending ? "Switching on…" : "Add the organiser side to my account"}</button>
              </div>
            </div>
          )
      )}
    </div>
  );
}
