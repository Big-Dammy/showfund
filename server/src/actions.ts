// Actions for the ticket + fundraising platform.
//
// Two halves share one ledger style:
//  - Events: a promoter creates an event with priced ticket tiers; a buyer
//    checks out (demo checkout — no real payment is taken) and receives one
//    ticket per seat, each with a unique code rendered as a QR code. Door
//    staff verify + check in a code exactly once. Paid orders can be
//    refunded (tickets become void) and a valid ticket can be transferred
//    to a friend.
//  - Fundraisers: an organiser creates a campaign with a goal; supporters
//    donate (demo checkout) and receive a printable receipt. Organisers
//    post updates that supporters read on the campaign page.
//
// Money is integer pence (GBP) everywhere.

import { randomInt, scryptSync } from "node:crypto";
import { defineAction, z, type ActionsModule, type Ctx } from "./runtime";
import { and, asc, desc, eq, gte, inArray } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";

// PINs and the admin password are never stored in plain text. Standalone
// build: they are hashed with scrypt (a proper password KDF, built into
// Node/Bun) salted per deployment with the AUTH_SALT env var. The hash is
// deterministic so sign-in can compare hashes directly. PINs created in
// the old Muse test build used a different hash and are NOT carried over
// — the hosted database starts empty and everyone registers fresh.
const AUTH_SALT = process.env.AUTH_SALT ?? "showfund-live-v1";
function hashPin(pin: string): string {
  return `scrypt:${scryptSync(`showfund:${pin}:v1`, AUTH_SALT, 32, {
    N: 16384,
    r: 8,
    p: 1,
  }).toString("hex")}`;
}

// ---------- Vote email verification ----------
// A free-text email used to be enough to vote: castVote only checked the
// address LOOKED valid and hadn't voted before, so anyone could type a
// made-up address — a new one each time — and vote repeatedly. Since
// 2 Dec 2026 a vote only counts after the voter proves they control the
// email address: requestVoteCode emails them a random 6-digit code and
// castVote checks it. Codes are single-use, expire after 10 minutes,
// allow at most 5 wrong attempts, and only the scrypt hash is ever
// stored — the plain code is never written to the database, returned by
// any action, or logged. The hash reuses the PIN pattern above (scrypt
// with the deployment AUTH_SALT, distinct domain string so a PIN hash
// can never double as a code hash).
const VOTE_CODE_TTL_MS = 10 * 60_000; // 10 minutes
const VOTE_CODE_MAX_ATTEMPTS = 5;
const VOTE_CODE_MAX_PER_HOUR = 3; // per contest + email
const VOTE_CODE_RESEND_COOLDOWN_MS = 60_000; // 60 seconds between codes
function hashVoteCode(code: string): string {
  return `scrypt:${scryptSync(`showfund:vote-code:${code}:v1`, AUTH_SALT, 32, {
    N: 16384,
    r: 8,
    p: 1,
  }).toString("hex")}`;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Sends the code by email through Resend (https://resend.com, HTTP API).
// RESEND_API_KEY is a Render secret — it is never in code and never
// logged. If it is not set, this throws a clear configuration error
// instead of silently accepting the vote. RESEND_FROM defaults to
// Resend's test sender: until the owner verifies a domain in Resend,
// Resend only delivers mail sent from onboarding@resend.dev, and only
// to the Resend account holder's own email address — so for real voters
// the owner must verify a domain in Resend (free plan: 1 domain,
// 3,000 emails/month, 100/day) and set RESEND_FROM to an address on
// that domain. See env-vars.md.
const RESEND_API_KEY = process.env.RESEND_API_KEY ?? "";
const RESEND_FROM = process.env.RESEND_FROM ?? "Ticketzila <onboarding@resend.dev>";
async function sendVoteCodeEmail(to: string, contestTitle: string, code: string): Promise<void> {
  if (!RESEND_API_KEY) {
    throw new Error(
      "Email verification isn't set up yet — the site owner needs to add an email-sending key (RESEND_API_KEY) before votes can be verified.",
    );
  }
  const text =
    `Hi,\n\n` +
    `Your Ticketzila voting code for "${contestTitle}" is:\n\n${code}\n\n` +
    `It expires in 10 minutes. Enter it on the contest page to cast your vote.\n\n` +
    `If you didn't ask for this code, just ignore this email — no vote will be counted.\n\n` +
    `— Ticketzila`;
  let res: Response;
  try {
    res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: [to],
        subject: "Your Ticketzila voting code",
        text,
      }),
    });
  } catch {
    throw new Error("We couldn't send the verification email — check your connection and try again in a moment.");
  }
  if (!res.ok) {
    // Never surface the provider's raw error (it can contain account
    // details) — log the status server-side and give the voter a plain
    // message. A 403 here usually means the FROM address is not a
    // verified Resend domain (see the note above).
    console.error(`[showfund] Resend send failed: ${res.status}`);
    throw new Error(
      "We couldn't send the verification email — the code couldn't be delivered. Try again in a moment, or contact the organiser.",
    );
  }
}
// Every section of Ticketzila offers the same two ways to list:
//  - Pay As You Earn: nothing upfront — Ticketzila takes a cut of the money
//    that comes in (ticket sales, donations or paid votes).
//  - Prepay & Keep It All: the organiser prepays a one-off fee before the
//    listing opens and keeps 100% of what comes in.
// Events: Paid tickets take STANDARD_FEE_PCT of sales (PROMOTED_FEE_PCT
// total when promoted); Free entry listings prepay a listing package.
// Fundraisers: Share the Raise takes FUNDRAISER_CUT_PCT of donations;
// Prepaid in Full prepays a listing package instead.
// Voting: Paid vote contests take PAID_VOTE_COMMISSION_PCT of vote
// payments; Free vote contests are prepaid (no commission — there are no
// vote payments).
export const STANDARD_FEE_PCT = 2;
export const PROMOTED_FEE_PCT = 3;
export const FUNDRAISER_CUT_PCT = 5;
export const PAID_VOTE_COMMISSION_PCT = 10;
function feeFor(grossPence: number, promoted: boolean) {
  const pct = promoted ? PROMOTED_FEE_PCT : STANDARD_FEE_PCT;
  const feePence = Math.round((grossPence * pct) / 100);
  return { feeRatePct: pct, feePence, netPence: grossPence - feePence };
}

// ---------- Admin (test) account ----------
// One pre-made account for the site owner to test everything without
// registering. The password comes from the ADMIN_PASSWORD environment
// secret (set in the Render dashboard — see env-vars.md); it is never in
// code, never sent to the client and never rendered on any page. The old
// Muse test-build password is deliberately NOT carried over. Signing in
// through
// `adminLogin` with that email + password creates the account row on
// first use if needed and returns it. It holds BOTH capabilities, and
// its dashboard views show every listing on Ticketzila (not just its own)
// so the owner can check events, fundraisers and voting contests made
// by anyone. Live Ticketzila should rotate this for a properly managed
// admin credential before real money or real personal data is involved.
const ADMIN_EMAIL = "admin@showfund.test";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "";
const ADMIN_NAME = "Ticketzila Admin";

const accountOut = z.object({
  id: z.number(),
  displayName: z.string(),
  email: z.string(),
  role: z.string(),
  roles: z.array(z.string()),
  payoutDetails: z.string(),
  createdAt: z.string(),
  isAdmin: z.boolean(),
});
type AccountRole = "promoter" | "organiser";
function accountRoles(a: typeof schema.accounts.$inferSelect): AccountRole[] {
  const fromList = (a.roles ?? "")
    .split(",")
    .map((r) => r.trim())
    .filter((r): r is AccountRole => r === "promoter" || r === "organiser");
  const roles = [...new Set(fromList)];
  if (roles.length === 0) roles.push(a.role as AccountRole);
  return roles;
}
function hasRole(a: typeof schema.accounts.$inferSelect, role: AccountRole): boolean {
  return accountRoles(a).includes(role);
}
function isAdminRow(a: typeof schema.accounts.$inferSelect): boolean {
  return a.email.toLowerCase() === ADMIN_EMAIL;
}
function shapeAccount(a: typeof schema.accounts.$inferSelect) {
  return {
    id: a.id,
    displayName: a.displayName,
    email: a.email,
    role: a.role,
    roles: accountRoles(a),
    payoutDetails: a.payoutDetails,
    createdAt: a.createdAt.toISOString(),
    isAdmin: isAdminRow(a),
  };
}
async function isAdminId(db: Db, accountId: number | null | undefined): Promise<boolean> {
  if (accountId == null) return false;
  const rows = await db.select().from(schema.accounts).where(eq(schema.accounts.id, accountId)).limit(1);
  return rows[0] ? isAdminRow(rows[0]) : false;
}
// Door check-in authorisation — enforced server-side (the client-side
// locked state is only UX, never the security). A ticket may be checked in
// ONLY by (a) door staff with an ACTIVE DOOR code for that exact event, or
// (b) the signed-in promoter who owns the event, or the admin account.
// A bare ticket code on its own authorises nobody: a code can be read off
// a screenshot, so check-in without one of the above is refused.
// Returns an error message when refused, or null when authorised.
async function authoriseCheckIn(
  db: Db,
  args: { accountId?: number | null; accessCode?: string; eventId: number },
): Promise<string | null> {
  const code = (args.accessCode ?? "").trim().toUpperCase();
  if (code) {
    const rows = await db.select().from(schema.eventStaff).where(eq(schema.eventStaff.accessCode, code)).limit(1);
    const row = rows[0];
    if (!row || !row.active) return "That door staff code isn't active — check it with the promoter.";
    if (row.eventId !== args.eventId) return "That door staff code is for a different event — it can't check in tickets here.";
    return null;
  }
  if (args.accountId != null) {
    const evRows = await db.select().from(schema.events).where(eq(schema.events.id, args.eventId)).limit(1);
    const ev = evRows[0];
    if (!ev) return "Event not found.";
    if (ev.promoterAccountId === args.accountId || (await isAdminId(db, args.accountId))) return null;
    return "Only the promoter who owns this event (or door staff with a DOOR code for it) can check in its tickets.";
  }
  return "Check-in is locked — sign in with a DOOR code for this event, or as the promoter who listed it.";
}
// Creates the admin account on first admin sign-in (no registration) and
// keeps its credentials and capabilities exactly as published, so the
// admin sign-in always works for testing.
async function ensureAdminAccount(db: Db) {
  if (!ADMIN_PASSWORD) {
    throw new Error(
      "Admin sign-in is not configured on this server — set the ADMIN_PASSWORD secret first (see env-vars.md).",
    );
  }
  const existing = await db.select().from(schema.accounts).where(eq(schema.accounts.email, ADMIN_EMAIL)).limit(1);
  const row = existing[0];
  if (row) {
    if (row.pinHash !== hashPin(ADMIN_PASSWORD) || row.roles !== "promoter,organiser") {
      await db.update(schema.accounts).set({ pinHash: hashPin(ADMIN_PASSWORD), roles: "promoter,organiser", role: "promoter" }).where(eq(schema.accounts.id, row.id));
      const refreshed = await db.select().from(schema.accounts).where(eq(schema.accounts.id, row.id)).limit(1);
      if (refreshed[0]) return refreshed[0];
    }
    return row;
  }
  const inserted = await db.insert(schema.accounts).values({ displayName: ADMIN_NAME, email: ADMIN_EMAIL, role: "promoter", roles: "promoter,organiser", pinHash: hashPin(ADMIN_PASSWORD), payoutDetails: "" }).returning();
  const created = inserted[0];
  if (!created) throw new Error("Admin account could not be prepared — try again.");
  return created;
}

// ---------- shared shapes ----------

const tierOut = z.object({
  id: z.number(),
  name: z.string(),
  pricePence: z.number(),
  quantity: z.number(),
  sold: z.number(),
  remaining: z.number(),
});

const eventOut = z.object({
  id: z.number(),
  title: z.string(),
  promoterName: z.string(),
  promoterAccountId: z.number().nullable(),
  promoted: z.boolean(),
  viewCount: z.number(),
  feeRatePct: z.number(),
  feePence: z.number(),
  netPence: z.number(),
  listingType: z.string(),
  publicityFeePence: z.number(),
  publicityFeeStatus: z.string(),
  category: z.string(),
  venue: z.string(),
  city: z.string(),
  venueAddress: z.string(),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
  eventDate: z.string(),
  eventTime: z.string(),
  description: z.string(),
  imageKey: z.string(),
  tiers: z.array(tierOut),
  ticketsSold: z.number(),
  grossPence: z.number(),
  fromPricePence: z.number().nullable(),
  endedAt: z.string().nullable(), // ISO timestamp when the promoter ended ticket sales early, or null
});

const ticketOut = z.object({
  id: z.number(),
  code: z.string(),
  holderName: z.string(),
  status: z.string(),
  reminderSet: z.boolean(),
  walletAdded: z.boolean(),
  walletAddedAt: z.string().nullable(),
  tierName: z.string(),
  pricePence: z.number(),
  orderId: z.number(),
  orderStatus: z.string(),
  buyerName: z.string(),
  eventId: z.number(),
  eventTitle: z.string(),
  eventDate: z.string(),
  eventTime: z.string(),
  venue: z.string(),
  city: z.string(),
  venueAddress: z.string(),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
});

const donationOut = z.object({
  id: z.number(),
  donorName: z.string(),
  amountPence: z.number(),
  message: z.string(),
  anonymous: z.boolean(),
  receiptCode: z.string(),
  createdAt: z.string(),
});

const updateOut = z.object({
  id: z.number(),
  title: z.string(),
  body: z.string(),
  createdAt: z.string(),
});

const contestantOut = z.object({
  id: z.number(),
  name: z.string(),
  bio: z.string(),
  votes: z.number(),
  pct: z.number(),
});

const contestOut = z.object({
  id: z.number(),
  title: z.string(),
  organiserName: z.string(),
  organiserAccountId: z.number().nullable(),
  category: z.string(),
  description: z.string(),
  rules: z.string(),
  eligibilityMode: z.string(),
  eligibilityLabel: z.string(),
  feePence: z.number(),
  feeStatus: z.string(),
  voteType: z.string(), // "free" | "paid"
  votePricePence: z.number(),
  grossVotePence: z.number(),
  commissionPct: z.number(),
  commissionPence: z.number(),
  organiserNetPence: z.number(),
  imageKey: z.string(),
  opensAt: z.string(),
  closesAt: z.string(),
  status: z.string(), // "scheduled" | "open" | "closed"
  totalVotes: z.number(),
  contestants: z.array(contestantOut),
  createdAt: z.string(),
});

const campaignOut = z.object({
  id: z.number(),
  title: z.string(),
  organiserName: z.string(),
  organiserAccountId: z.number().nullable(),
  category: z.string(),
  beneficiary: z.string(),
  causeLine: z.string(),
  story: z.string(),
  feeModel: z.string(), // "share" (Pay As You Earn) | "prepaid" (Prepay & Keep It All)
  listingFeePence: z.number(),
  listingFeeStatus: z.string(),
  feeRatePct: z.number(),
  feePence: z.number(),
  netPence: z.number(),
  goalPence: z.number(),
  imageKey: z.string(),
  raisedPence: z.number(),
  donorCount: z.number(),
  donations: z.array(donationOut),
  topDonors: z.array(donationOut),
  updates: z.array(updateOut),
  endedAt: z.string().nullable(), // ISO timestamp when the organiser ended the fundraiser early, or null
});

// ---------- helpers ----------

function makeCode(prefix: string): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let body = "";
  for (let i = 0; i < 10; i++) {
    body += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `${prefix}-${body.slice(0, 5)}-${body.slice(5)}`;
}

type Db = ReturnType<Ctx["db"]>;

async function loadEvent(db: Db, eventId: number) {
  const eventRows = await db
    .select()
    .from(schema.events)
    .where(eq(schema.events.id, eventId))
    .limit(1);
  const event = eventRows[0];
  if (!event) return null;
  const tiers = await db
    .select()
    .from(schema.ticketTiers)
    .where(eq(schema.ticketTiers.eventId, eventId))
    .orderBy(asc(schema.ticketTiers.id));
  const soldTickets = await db
    .select()
    .from(schema.tickets)
    .where(eq(schema.tickets.eventId, eventId));
  const active = soldTickets.filter((t) => t.status !== "void");
  const tierList = tiers.map((tier) => {
    const sold = active.filter((t) => t.tierId === tier.id).length;
    return {
      id: tier.id,
      name: tier.name,
      pricePence: tier.pricePence,
      quantity: tier.quantity,
      sold,
      remaining: Math.max(0, tier.quantity - sold),
    };
  });
  const priceByTier = new Map(tiers.map((t) => [t.id, t.pricePence]));
  const grossPence = active.reduce(
    (sum, t) => sum + (priceByTier.get(t.tierId) ?? 0),
    0,
  );
  const prices = tierList.map((t) => t.pricePence);
  const promoted = event.promoted;
  const fees = feeFor(grossPence, promoted);
  return {
    id: event.id,
    title: event.title,
    promoterName: event.promoterName,
    promoterAccountId: event.promoterAccountId ?? null,
    promoted,
    viewCount: event.viewCount,
    feeRatePct: fees.feeRatePct,
    feePence: fees.feePence,
    netPence: fees.netPence,
    listingType: event.listingType,
    publicityFeePence: event.publicityFeePence,
    publicityFeeStatus: event.publicityFeeStatus,
    category: event.category,
    venue: event.venue,
    city: event.city,
    venueAddress: event.venueAddress,
    latitude: event.latitude,
    longitude: event.longitude,
    eventDate: event.eventDate,
    eventTime: event.eventTime,
    description: event.description,
    imageKey: event.imageKey,
    tiers: tierList,
    ticketsSold: active.length,
    grossPence,
    fromPricePence: prices.length ? Math.min(...prices) : null,
    endedAt: event.endedAt ? event.endedAt.toISOString() : null,
  };
}

async function loadCampaign(db: Db, campaignId: number, withDonations: boolean) {
  const rows = await db
    .select()
    .from(schema.campaigns)
    .where(eq(schema.campaigns.id, campaignId))
    .limit(1);
  const campaign = rows[0];
  if (!campaign) return null;
  const donationRows = await db
    .select()
    .from(schema.donations)
    .where(eq(schema.donations.campaignId, campaignId))
    .orderBy(desc(schema.donations.id));
  const raisedPence = donationRows.reduce((s, d) => s + d.amountPence, 0);
  // Share the Raise (Pay As You Earn): Ticketzila's cut comes out of the
  // donations. Prepaid in Full: the listing fee was paid upfront, so the
  // organiser keeps every penny raised.
  const feeRatePct = campaign.feeModel === "prepaid" ? 0 : FUNDRAISER_CUT_PCT;
  const feePence = Math.round((raisedPence * feeRatePct) / 100);
  const shape = (d: (typeof donationRows)[number]) => ({
    id: d.id,
    donorName: d.anonymous ? "Anonymous" : d.donorName,
    amountPence: d.amountPence,
    message: d.message,
    anonymous: d.anonymous,
    receiptCode: d.receiptCode,
    createdAt: d.createdAt.toISOString(),
  });
  const updates = withDonations
    ? (
        await db
          .select()
          .from(schema.campaignUpdates)
          .where(eq(schema.campaignUpdates.campaignId, campaignId))
          .orderBy(desc(schema.campaignUpdates.id))
      ).map((u) => ({
        id: u.id,
        title: u.title,
        body: u.body,
        createdAt: u.createdAt.toISOString(),
      }))
    : [];
  return {
    id: campaign.id,
    title: campaign.title,
    organiserName: campaign.organiserName,
    organiserAccountId: campaign.organiserAccountId ?? null,
    category: campaign.category,
    beneficiary: campaign.beneficiary,
    causeLine: campaign.causeLine,
    story: campaign.story,
    feeModel: campaign.feeModel,
    listingFeePence: campaign.listingFeePence,
    listingFeeStatus: campaign.listingFeeStatus,
    feeRatePct,
    feePence,
    netPence: raisedPence - feePence,
    goalPence: campaign.goalPence,
    imageKey: campaign.imageKey,
    raisedPence,
    donorCount: donationRows.length,
    donations: withDonations ? donationRows.slice(0, 30).map(shape) : [],
    topDonors: [...donationRows]
      .sort((a, b) => b.amountPence - a.amountPence)
      .slice(0, 5)
      .map(shape),
    updates,
    endedAt: campaign.endedAt ? campaign.endedAt.toISOString() : null,
  };
}

// ---------- voting helpers ----------

export const ELIGIBILITY_LABELS: Record<string, string> = {
  open: "Open to everyone — one vote per email address",
  email: "One vote per email address",
  access_code: "Voting code required — one vote per email address",
  registered: "Registered voters only — one vote per registered email",
};

function contestStatus(c: typeof schema.contests.$inferSelect, now: Date): "scheduled" | "open" | "closed" {
  if (c.closedEarlyAt) return "closed";
  if (now < c.opensAt) return "scheduled";
  if (now >= c.closesAt) return "closed";
  return "open";
}

function registeredList(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.includes("@"));
}

async function loadContest(db: Db, contestId: number) {
  const rows = await db
    .select()
    .from(schema.contests)
    .where(eq(schema.contests.id, contestId))
    .limit(1);
  const contest = rows[0];
  if (!contest) return null;
  const contestantRows = await db
    .select()
    .from(schema.contestants)
    .where(eq(schema.contestants.contestId, contestId))
    .orderBy(asc(schema.contestants.sortOrder), asc(schema.contestants.id));
  const voteRows = await db
    .select()
    .from(schema.votes)
    .where(eq(schema.votes.contestId, contestId));
  const totalVotes = voteRows.length;
  const contestants = contestantRows
    .map((ct) => {
      const v = voteRows.filter((x) => x.contestantId === ct.id).length;
      return {
        id: ct.id,
        name: ct.name,
        bio: ct.bio,
        votes: v,
        pct: totalVotes > 0 ? Math.round((v / totalVotes) * 1000) / 10 : 0,
      };
    })
    .sort((a, b) => b.votes - a.votes || a.id - b.id);
  return {
    id: contest.id,
    title: contest.title,
    organiserName: contest.organiserName,
    organiserAccountId: contest.organiserAccountId ?? null,
    category: contest.category,
    description: contest.description,
    rules: contest.rules,
    eligibilityMode: contest.eligibilityMode,
    eligibilityLabel: ELIGIBILITY_LABELS[contest.eligibilityMode] ?? contest.eligibilityMode,
    feePence: contest.feePence,
    feeStatus: contest.feeStatus,
    voteType: contest.voteType,
    votePricePence: contest.votePricePence,
    grossVotePence: contest.voteType === "paid" ? totalVotes * contest.votePricePence : 0,
    commissionPct: contest.voteType === "paid" ? PAID_VOTE_COMMISSION_PCT : 0,
    commissionPence:
      contest.voteType === "paid"
        ? Math.round(totalVotes * contest.votePricePence * (PAID_VOTE_COMMISSION_PCT / 100))
        : 0,
    organiserNetPence:
      contest.voteType === "paid"
        ? totalVotes * contest.votePricePence -
          Math.round(totalVotes * contest.votePricePence * (PAID_VOTE_COMMISSION_PCT / 100))
        : 0,
    imageKey: contest.imageKey,
    opensAt: contest.opensAt.toISOString(),
    closesAt: contest.closesAt.toISOString(),
    status: contestStatus(contest, new Date()),
    totalVotes,
    contestants,
    createdAt: contest.createdAt.toISOString(),
  };
}

async function shapeTickets(db: Db, ticketRows: (typeof schema.tickets.$inferSelect)[]) {
  if (ticketRows.length === 0) return [];
  const eventIds = [...new Set(ticketRows.map((t) => t.eventId))];
  const tierIds = [...new Set(ticketRows.map((t) => t.tierId))];
  const orderIds = [...new Set(ticketRows.map((t) => t.orderId))];
  const evts = await db
    .select()
    .from(schema.events)
    .where(inArray(schema.events.id, eventIds));
  const tiers = await db
    .select()
    .from(schema.ticketTiers)
    .where(inArray(schema.ticketTiers.id, tierIds));
  const orders = await db
    .select()
    .from(schema.ticketOrders)
    .where(inArray(schema.ticketOrders.id, orderIds));
  const evtById = new Map(evts.map((e) => [e.id, e]));
  const tierById = new Map(tiers.map((t) => [t.id, t]));
  const orderById = new Map(orders.map((o) => [o.id, o]));
  return ticketRows.map((t) => {
    const e = evtById.get(t.eventId);
    const tier = tierById.get(t.tierId);
    const o = orderById.get(t.orderId);
    return {
      id: t.id,
      code: t.code,
      holderName: t.holderName,
      status: t.status,
      reminderSet: t.reminderSet,
      walletAdded: t.walletAddedAt != null,
      walletAddedAt: t.walletAddedAt ? t.walletAddedAt.toISOString() : null,
      tierName: tier?.name ?? "Ticket",
      pricePence: tier?.pricePence ?? 0,
      orderId: t.orderId,
      orderStatus: o?.status ?? "paid",
      buyerName: o?.buyerName ?? "",
      eventId: t.eventId,
      eventTitle: e?.title ?? "Event",
      eventDate: e?.eventDate ?? "",
      eventTime: e?.eventTime ?? "",
      venue: e?.venue ?? "",
      city: e?.city ?? "",
      venueAddress: e?.venueAddress ?? "",
      latitude: e?.latitude ?? null,
      longitude: e?.longitude ?? null,
    };
  });
}

// ---------- weather + currency helpers ----------

// WMO weather interpretation codes (Open-Meteo) → plain-English condition.
function wmoCondition(code: number | null): string {
  if (code == null) return "Forecast available";
  if (code === 0) return "Clear sky";
  if (code === 1) return "Mainly clear";
  if (code === 2) return "Partly cloudy";
  if (code === 3) return "Overcast";
  if (code === 45 || code === 48) return "Foggy";
  if (code === 51 || code === 53 || code === 55) return "Drizzle";
  if (code === 56 || code === 57) return "Freezing drizzle";
  if (code === 61) return "Light rain";
  if (code === 63) return "Rain";
  if (code === 65) return "Heavy rain";
  if (code === 66 || code === 67) return "Freezing rain";
  if (code === 71) return "Light snow";
  if (code === 73) return "Snow";
  if (code === 75) return "Heavy snow";
  if (code === 77) return "Snow grains";
  if (code === 80) return "Light rain showers";
  if (code === 81) return "Rain showers";
  if (code === 82) return "Violent rain showers";
  if (code === 85 || code === 86) return "Snow showers";
  if (code === 95) return "Thunderstorm";
  if (code === 96 || code === 99) return "Thunderstorm with hail";
  return "Mixed conditions";
}

function ymd(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

type GeoResult = {
  results?: {
    name: string;
    country?: string;
    country_code?: string;
    latitude: number;
    longitude: number;
  }[];
};

type ForecastResult = {
  daily?: {
    time: string[];
    temperature_2m_max: (number | null)[];
    temperature_2m_min: (number | null)[];
    precipitation_probability_max: (number | null)[];
    weather_code: (number | null)[];
  };
};

const FX_QUOTES = [
  "USD",
  "EUR",
  "AUD",
  "CAD",
  "CHF",
  "CNY",
  "INR",
  "JPY",
  "NGN",
  "NZD",
  "ZAR",
] as const;

const weatherDayOut = z.object({
  date: z.string(),
  condition: z.string(),
  highC: z.number().nullable(),
  lowC: z.number().nullable(),
  precipChancePct: z.number().nullable(),
});

// ---------- weather providers ----------
// ROOT CAUSE, verified 2 Dec 2026: Open-Meteo's free tier allows 10,000
// requests/day PER IP, and Render's outbound IPs are shared across
// thousands of services. By midday the daily quota is exhausted and the
// forecast endpoint answers 429 with X-RateLimit-Remaining: 0 and a
// Retry-After of ~10 HOURS (36744s seen from this VM too, whose egress
// IP is likewise shared — the daily window resets at midnight UTC).
// Retrying 3 times in ~3 seconds cannot fix a 10-hour wait, and the old
// in-memory cache died on every Render sleep/restart, so the page
// blanked. Geocoding (a separate host/quota) still answers 200.
// The fix is a chain, not a retry:
//   1. a DATABASE cache (weather_cache) — one successful fetch serves
//      the page for 6 hours and survives restarts;
//   2. Open-Meteo first (best coverage: 16 days, rain chance);
//   3. Met Norway Locationforecast (free, no key, 10 days) when
//      Open-Meteo is rate-limited;
//   4. 7Timer (free, no key, 7 days) as the last provider;
//   5. a stale DB row as the final fallback, served with its original
//      fetched time, so the page never blanks outright.
// No provider needs an API key. Failures are logged (step + HTTP status
// + Retry-After) so the next outage is diagnosable from Render logs;
// no user data is logged.
const WEATHER_UA = "Ticketzila/1.0 (ticket-and-fundraising-website)";
const WEATHER_CACHE_MS = 6 * 60 * 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function weatherLog(step: string, status: number | string, retryAfter?: string | null) {
  console.warn(
    `[weather] ${step} failed status=${status}${retryAfter ? ` retry-after=${retryAfter}s` : ""}`,
  );
}

type FetchOutcome =
  | { ok: true; json: unknown }
  | { ok: false; status: number; retryAfter: number | null };

async function fetchJsonOnce(url: string): Promise<FetchOutcome> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": WEATHER_UA, Accept: "application/json" },
    });
    const retryAfter = res.headers.get("retry-after");
    if (!res.ok) {
      return { ok: false, status: res.status, retryAfter: retryAfter ? Number(retryAfter) : null };
    }
    return { ok: true, json: (await res.json()) as unknown };
  } catch {
    return { ok: false, status: 0, retryAfter: null };
  }
}

// One JSON fetch with retries for transient failures. If the provider
// answers 429 with a Retry-After longer than 30s, retries are pointless
// (the wait is hours) — give up immediately so the caller can fall back
// to another provider instead of burning the request's time budget.
async function fetchJsonWithRetry(url: string, label: string): Promise<unknown> {
  let lastStatus = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(attempt === 1 ? 600 : 2000);
    const out = await fetchJsonOnce(url);
    if (out.ok) return out.json;
    lastStatus = out.status;
    if (out.retryAfter != null && out.retryAfter > 30) {
      weatherLog(label, out.status, String(out.retryAfter));
      throw new Error(`${label} rate-limited (retry after ${out.retryAfter}s)`);
    }
    if (out.status !== 0 && out.status !== 429 && out.status < 500) break;
    weatherLog(label, out.status, out.retryAfter != null ? String(out.retryAfter) : null);
  }
  throw new Error(`${label} didn't answer (last status ${lastStatus})`);
}

type WeatherDay = {
  date: string;
  condition: string;
  highC: number | null;
  lowC: number | null;
  precipChancePct: number | null;
};

type WeatherValue = {
  locationName: string;
  country: string;
  asOf: string;
  eventInRange: boolean;
  days: WeatherDay[];
  source: string;
};

type GeoPlace = { name: string; country: string; latitude: number; longitude: number };

// Geocode a city name to coordinates. Open-Meteo geocoding runs on a
// separate host/quota from its forecast API and still answers 200 when
// the forecast quota is exhausted; Nominatim (already used for the map
// search) is the fallback if it ever fails too.
async function geocodeCity(city: string): Promise<GeoPlace | null> {
  try {
    const geo = (await fetchJsonWithRetry(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=10&language=en&format=json`,
      "geocoding",
    )) as GeoResult;
    // Prefer a United Kingdom match — "Newcastle" on its own must mean
    // Newcastle upon Tyne, not Newcastle, Australia (the top result by
    // population otherwise wins).
    const place =
      geo.results?.find((r) => r.country_code === "GB" || r.country === "United Kingdom") ??
      geo.results?.[0];
    if (place) {
      return { name: place.name, country: place.country ?? "", latitude: place.latitude, longitude: place.longitude };
    }
  } catch {
    // Fall through to Nominatim.
  }
  try {
    const places = (await nominatimFetch(
      `search?format=json&limit=5&q=${encodeURIComponent(city)}`,
    )) as NominatimPlace[];
    const p =
      places?.find((x) => x.address?.country_code === "gb") ?? places?.[0];
    if (p?.lat && p?.lon) {
      const lat = Number(p.lat);
      const lng = Number(p.lon);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return {
          name: (p.name ?? "").trim() || city,
          country: p.address?.country ?? "",
          latitude: lat,
          longitude: lng,
        };
      }
    }
  } catch {
    // Fall through — the caller reports "no weather found".
  }
  return null;
}

async function openMeteoForecast(lat: number, lon: number, start: string, end: string): Promise<WeatherDay[] | null> {
  let fc: ForecastResult;
  try {
    fc = (await fetchJsonWithRetry(
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code&timezone=auto&start_date=${start}&end_date=${end}`,
      "open-meteo forecast",
    )) as ForecastResult;
  } catch {
    return null;
  }
  const daily = fc.daily;
  if (!daily?.time) return null;
  return daily.time.map((date, i) => ({
    date,
    condition: wmoCondition(daily.weather_code[i] ?? null),
    highC: daily.temperature_2m_max[i] ?? null,
    lowC: daily.temperature_2m_min[i] ?? null,
    precipChancePct: daily.precipitation_probability_max[i] ?? null,
  }));
}

type MetNoResult = {
  properties?: {
    timeseries?: {
      time: string;
      data?: {
        instant?: { details?: { air_temperature?: number } };
        next_1_hours?: { summary?: { symbol_code?: string } };
        next_6_hours?: { summary?: { symbol_code?: string } };
        next_12_hours?: { summary?: { symbol_code?: string } };
      };
    }[];
  };
};

function metNoCondition(symbol: string | undefined): string {
  const s = (symbol ?? "").replace(/_(day|night)$/, "");
  const map: Record<string, string> = {
    clearsky: "Clear sky",
    fair: "Mainly clear",
    partlycloudy: "Partly cloudy",
    cloudy: "Overcast",
    fog: "Foggy",
    lightrainshowers: "Light rain showers",
    lightrain: "Light rain",
    rainshowers: "Rain showers",
    rain: "Rain",
    heavyrain: "Heavy rain",
    lightsnowshowers: "Light snow showers",
    lightsnow: "Light snow",
    snowshowers: "Snow showers",
    snow: "Snow",
    heavysnow: "Heavy snow",
    lightrainandthunder: "Thunderstorm",
    rainandthunder: "Thunderstorm",
    heavyrainandthunder: "Thunderstorm",
    lightsleetshowers: "Light sleet showers",
    lightsleet: "Light sleet",
    sleetshowers: "Sleet showers",
    sleet: "Sleet",
    heavysleet: "Heavy sleet",
    heavysleetshowers: "Heavy sleet showers",
  };
  return map[s] ?? "Mixed conditions";
}

// Met Norway Locationforecast 2.0 (free, no key; hourly data for ~10
// days) aggregated to daily rows. Times are UTC, so dates are grouped
// by UTC date — for UK events in winter that is the local date.
async function metNoForecast(lat: number, lon: number, start: string, end: string): Promise<WeatherDay[] | null> {
  let res: MetNoResult;
  try {
    res = (await fetchJsonWithRetry(
      `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${lat}&lon=${lon}`,
      "met-no forecast",
    )) as MetNoResult;
  } catch {
    return null;
  }
  const series = res.properties?.timeseries ?? [];
  if (series.length === 0) return null;
  const byDay = new Map<string, { temps: number[]; symbols: string[] }>();
  for (const entry of series) {
    const date = entry.time.slice(0, 10);
    if (date < start || date > end) continue;
    const temp = entry.data?.instant?.details?.air_temperature;
    const symbol =
      entry.data?.next_1_hours?.summary?.symbol_code ??
      entry.data?.next_6_hours?.summary?.symbol_code ??
      entry.data?.next_12_hours?.summary?.symbol_code;
    let day = byDay.get(date);
    if (!day) {
      day = { temps: [], symbols: [] };
      byDay.set(date, day);
    }
    if (typeof temp === "number") day.temps.push(temp);
    if (symbol) day.symbols.push(symbol);
  }
  const days: WeatherDay[] = [];
  for (const date of [...byDay.keys()].sort()) {
    const day = byDay.get(date)!;
    const counts = new Map<string, number>();
    for (const s of day.symbols) counts.set(s, (counts.get(s) ?? 0) + 1);
    const topSymbol = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    days.push({
      date,
      condition: metNoCondition(topSymbol),
      highC: day.temps.length ? Math.max(...day.temps) : null,
      lowC: day.temps.length ? Math.min(...day.temps) : null,
      precipChancePct: null,
    });
  }
  return days.length ? days : null;
}

type SevenTimerResult = {
  dataseries?: { date: number; weather?: string; temp2m?: { max?: number; min?: number } }[];
};

function sevenTimerCondition(w: string | undefined): string {
  const map: Record<string, string> = {
    clear: "Clear sky",
    pcloudy: "Partly cloudy",
    mcloudy: "Mainly cloudy",
    cloudy: "Overcast",
    humid: "Foggy",
    lightrain: "Light rain",
    oshower: "Light rain showers",
    ishower: "Rain showers",
    lightsnow: "Light snow",
    rain: "Rain",
    snow: "Snow",
    rainsnow: "Rain and snow",
    ts: "Thunderstorm",
    tsrain: "Thunderstorm with rain",
  };
  return map[w ?? ""] ?? "Mixed conditions";
}

// 7Timer civil-light product (free, no key): daily rows for 7 days.
async function sevenTimerForecast(lat: number, lon: number, start: string, end: string): Promise<WeatherDay[] | null> {
  let res: SevenTimerResult;
  try {
    res = (await fetchJsonWithRetry(
      `https://www.7timer.info/bin/api.pl?lon=${lon}&lat=${lat}&product=civillight&output=json`,
      "7timer forecast",
    )) as SevenTimerResult;
  } catch {
    return null;
  }
  const days: WeatherDay[] = [];
  for (const row of res.dataseries ?? []) {
    const raw = String(row.date);
    const date = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
    if (date < start || date > end) continue;
    days.push({
      date,
      condition: sevenTimerCondition(row.weather),
      highC: row.temp2m?.max ?? null,
      lowC: row.temp2m?.min ?? null,
      precipChancePct: null,
    });
  }
  return days.length ? days : null;
}

function weatherCacheToValue(
  row: typeof schema.weatherCache.$inferSelect,
  start: string,
  eventDate: string,
): WeatherValue {
  const days = (JSON.parse(row.daysJson) as WeatherDay[]).filter((d) => d.date >= start);
  return {
    locationName: row.locationName,
    country: row.country,
    asOf: row.fetchedAt.toISOString(),
    eventInRange: days.some((d) => d.date === eventDate),
    days,
    source: row.source,
  };
}

const fxOut = z.object({
  base: z.string(),
  sourceDate: z.string(),
  asOf: z.string(),
  stale: z.boolean(),
  rates: z.array(z.object({ quote: z.string(), rate: z.number() })),
});

// ---------- map location helpers (OpenStreetMap Nominatim) ----------
// Promoters search for their venue and drop a pin on the exact spot; the
// search runs server-side so the page never talks to Nominatim directly.
// Data © OpenStreetMap contributors (ODbL) — the address shown in the UI
// comes straight from the result, never invented.

type NominatimAddress = {
  road?: string;
  house_number?: string;
  suburb?: string;
  city?: string;
  town?: string;
  village?: string;
  county?: string;
  postcode?: string;
  country?: string;
  country_code?: string;
};

type NominatimPlace = {
  name?: string;
  display_name?: string;
  lat?: string;
  lon?: string;
  address?: NominatimAddress;
};

const placeOut = z.object({
  label: z.string(),
  displayName: z.string(),
  addressLine: z.string(),
  city: z.string(),
  postcode: z.string(),
  lat: z.number(),
  lng: z.number(),
});

function shapePlace(p: NominatimPlace) {
  const lat = Number(p.lat);
  const lng = Number(p.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const displayName = p.display_name ?? "";
  const a = p.address ?? {};
  const street = [a.house_number, a.road].filter(Boolean).join(" ");
  const addressLine = [street, a.suburb].filter(Boolean).join(", ");
  const city = a.city ?? a.town ?? a.village ?? a.county ?? "";
  const label =
    (p.name ?? "").trim() || displayName.split(",")[0]?.trim() || "Pinned place";
  return {
    label,
    displayName,
    addressLine,
    city,
    postcode: a.postcode ?? "",
    lat,
    lng,
  };
}

async function nominatimFetch(path: string): Promise<unknown> {
  const res = await fetch(`https://nominatim.openstreetmap.org/${path}`, {
    headers: {
      "User-Agent": "Ticketzila/1.0 (ticket-and-fundraising-website)",
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    throw new Error("The map search didn't answer — try again in a moment.");
  }
  return (await res.json()) as unknown;
}

// ---------- actions ----------

export const Actions = {
  getEvent: defineAction({
    description:
      "Gets one event in full: ticket tiers with sold/remaining counts, money taken, fee and check-in-ready details. The event page uses this single fetch — it used to read the whole cached events list, so right after creating an event it could render 'That event could not be found' from the stale list before the refetch landed.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ event: eventOut.nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      return { event: await loadEvent(db, args.id) };
    },
  }),

  listEvents: defineAction({
    description:
      "Lists events with their ticket tiers, tickets sold and money taken, soonest first. Optional search text and category filter.",
    request: z.object({
      query: z.string().max(120).default(""),
      category: z.string().max(40).default(""),
    }),
    response: z.object({ events: z.array(eventOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.events)
        .orderBy(asc(schema.events.eventDate), asc(schema.events.eventTime));
      const q = args.query.trim().toLowerCase();
      const out = [];
      for (const row of rows) {
        if (args.category && row.category !== args.category) continue;
        if (
          q &&
          !`${row.title} ${row.venue} ${row.city} ${row.promoterName} ${row.category}`
            .toLowerCase()
            .includes(q)
        ) {
          continue;
        }
        const full = await loadEvent(db, row.id);
        if (full) out.push(full);
      }
      // Promoted events first (they paid the 3% total fee for visibility),
      // then soonest first — the DB order is already date order.
      out.sort((a, b) => Number(b.promoted) - Number(a.promoted));
      return { events: out };
    },
  }),

  createEvent: defineAction({
    description:
      "Creates an event for a promoter, in one of Ticketzila's two ways to list: Paid tickets (listingType \"ticketed\" — Pay As You Earn: priced ticket tiers such as Early Bird, General Admission, VIP, and Ticketzila takes a cut of sales) or a Free entry listing (listingType \"publicity\" — Prepay & Keep It All: no tickets, e.g. a wedding, party or open day; the promoter prepays a one-off listing fee via the demo checkout — card validated in browser only, never sent/stored, no real charge — and guests just turn up).",
    request: z.object({
      title: z.string().trim().min(1).max(120),
      promoterName: z.string().trim().min(1).max(80),
      promoterAccountId: z.number().int().positive().nullable().default(null),
      promoted: z.boolean().default(false),
      listingType: z.enum(["ticketed", "publicity"]).default("ticketed"),
      publicityFeePence: z.number().int().min(0).max(100_000).default(0),
      category: z.enum([
        "Concerts",
        "Comedy",
        "Sports",
        "Community",
        "Theatre & Festivals",
      ]),
      venue: z.string().trim().min(1).max(120),
      city: z.string().trim().min(1).max(80),
      // Exact map location, set when the promoter drops a pin via
      // "Add location from map". Address is the pinned place's full
      // address; coordinates are the pin itself. All optional — a
      // promoter can still list with just a venue and city.
      venueAddress: z.string().trim().max(300).default(""),
      latitude: z.number().min(-90).max(90).nullable().default(null),
      longitude: z.number().min(-180).max(180).nullable().default(null),
      eventDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-20"),
      eventTime: z.string().regex(/^\d{2}:\d{2}$/, "Use a time like 19:30"),
      description: z.string().max(2000).default(""),
      imageKey: z.string().max(40).default(""),
      tiers: z
        .array(
          z.object({
            name: z.string().trim().min(1).max(40),
            pricePence: z.number().int().min(0).max(100_000_00),
            quantity: z.number().int().min(1).max(100000),
          }),
        )
        .max(6)
        .default([]),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (args.listingType === "ticketed" && args.tiers.length === 0) {
        throw new Error(
          "A paid-tickets event needs at least one ticket type — or switch to a free-entry listing.",
        );
      }
      if (args.listingType === "publicity" && args.publicityFeePence < 100) {
        throw new Error("Pick a free-entry listing package — the fee starts at £1.");
      }
      let promoterName = args.promoterName;
      if (args.promoterAccountId != null) {
        const acc = await db.select().from(schema.accounts).where(eq(schema.accounts.id, args.promoterAccountId)).limit(1);
        if (!acc[0]) throw new Error("That promoter account could not be found — sign in again.");
        if (!hasRole(acc[0], "promoter")) throw new Error("That account doesn't have “Sell tickets” switched on — add it in Account settings, no need to register again.");
        promoterName = acc[0].displayName;
      }
      const inserted = await db
        .insert(schema.events)
        .values({
          title: args.title,
          promoterName,
          promoterAccountId: args.promoterAccountId,
          promoted: args.promoted,
          listingType: args.listingType,
          publicityFeePence:
            args.listingType === "publicity" ? args.publicityFeePence : 0,
          publicityFeeStatus:
            args.listingType === "publicity" ? "paid" : "none",
          category: args.category,
          venue: args.venue,
          city: args.city,
          venueAddress: args.latitude != null ? args.venueAddress : "",
          latitude: args.latitude,
          longitude: args.longitude,
          eventDate: args.eventDate,
          eventTime: args.eventTime,
          description: args.description,
          imageKey: args.imageKey,
        })
        .returning({ id: schema.events.id });
      const event = inserted[0];
      if (!event) throw new Error("createEvent: insert returned no rows");
      if (args.tiers.length > 0) {
        const statements: BatchItem<"pg">[] = args.tiers.map((tier) =>
          db.insert(schema.ticketTiers).values({
            eventId: event.id,
            name: tier.name,
            pricePence: tier.pricePence,
            quantity: tier.quantity,
          }),
        );
        const [first, ...rest] = statements;
        if (first) await db.batch([first, ...rest]);
      }
      ctx.invalidateQueries();
      return { id: event.id };
    },
  }),

  buyTickets: defineAction({
    description:
      "Demo checkout: buys tickets from one tier for an event and returns the order plus one QR-coded ticket per seat. Card details are validated in the browser only (format, Luhn, expiry, CVC) and are never sent to or stored by this action — no real charge is made in this test build.",
    request: z.object({
      eventId: z.number().int().positive(),
      tierId: z.number().int().positive(),
      quantity: z.number().int().min(1).max(20),
      buyerName: z.string().trim().min(1).max(80),
      buyerEmail: z.string().trim().max(120).default(""),
      holderNames: z.array(z.string().trim().max(80)).max(20).default([]),
    }),
    response: z.object({
      orderId: z.number(),
      totalPence: z.number(),
      tickets: z.array(ticketOut),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const full = await loadEvent(db, args.eventId);
      if (!full) throw new Error("That event could not be found.");
      if (full.endedAt) {
        throw new Error(
          "Ticket sales for this event have ended — the promoter ended sales early. Tickets already sold are still valid for entry.",
        );
      }
      if (full.listingType === "publicity") {
        throw new Error(
          "This is a free-entry listing — no tickets are sold for it. Just turn up on the day.",
        );
      }
      const tier = full.tiers.find((t) => t.id === args.tierId);
      if (!tier) throw new Error("That ticket type could not be found.");
      if (tier.remaining < args.quantity) {
        throw new Error(
          tier.remaining === 0
            ? `${tier.name} tickets are sold out.`
            : `Only ${tier.remaining} ${tier.name} ticket(s) left.`,
        );
      }
      const totalPence = tier.pricePence * args.quantity;
      const orderRows = await db
        .insert(schema.ticketOrders)
        .values({
          eventId: args.eventId,
          buyerName: args.buyerName,
          buyerEmail: args.buyerEmail,
          status: "paid",
          totalPence,
        })
        .returning({ id: schema.ticketOrders.id });
      const order = orderRows[0];
      if (!order) throw new Error("buyTickets: order insert returned no rows");
      const statements: BatchItem<"pg">[] = [];
      for (let i = 0; i < args.quantity; i++) {
        const holder = args.holderNames[i]?.trim() || args.buyerName;
        statements.push(
          db.insert(schema.tickets).values({
            orderId: order.id,
            eventId: args.eventId,
            tierId: args.tierId,
            code: makeCode("TKT"),
            holderName: holder,
            status: "valid",
          }),
        );
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      const ticketRows = await db
        .select()
        .from(schema.tickets)
        .where(eq(schema.tickets.orderId, order.id))
        .orderBy(asc(schema.tickets.id));
      ctx.invalidateQueries();
      return {
        orderId: order.id,
        totalPence,
        tickets: await shapeTickets(db, ticketRows),
      };
    },
  }),

  findTickets: defineAction({
    description:
      "Finds a buyer's tickets (their wallet) by the name used at checkout, newest events first.",
    request: z.object({ buyerName: z.string().trim().min(1).max(80) }),
    response: z.object({ tickets: z.array(ticketOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const orders = await db
        .select()
        .from(schema.ticketOrders)
        .where(eq(schema.ticketOrders.buyerName, args.buyerName));
      if (orders.length === 0) return { tickets: [] };
      const ticketRows = await db
        .select()
        .from(schema.tickets)
        .where(
          inArray(
            schema.tickets.orderId,
            orders.map((o) => o.id),
          ),
        )
        .orderBy(desc(schema.tickets.id));
      const shaped = await shapeTickets(db, ticketRows);
      shaped.sort((a, b) =>
        `${a.eventDate}T${a.eventTime}`.localeCompare(
          `${b.eventDate}T${b.eventTime}`,
        ),
      );
      return { tickets: shaped };
    },
  }),

  verifyTicket: defineAction({
    description:
      "Door check: looks up a ticket by its code and reports whether it is valid, already used, or void — without changing it.",
    request: z.object({ code: z.string().trim().min(1).max(40) }),
    response: z.object({ ticket: ticketOut.nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.tickets)
        .where(eq(schema.tickets.code, args.code.trim().toUpperCase()))
        .limit(1);
      const row = rows[0];
      if (!row) return { ticket: null };
      const shaped = await shapeTickets(db, [row]);
      return { ticket: shaped[0] ?? null };
    },
  }),

  checkInTicket: defineAction({
    description:
      "Door check-in: marks a valid ticket as used so it cannot be used twice. GATED: the caller must prove they may check in this event's tickets — either a signed-in promoter account that owns the event (or the admin account), via accountId, or door staff with an active DOOR code for the event, via accessCode. A ticket code alone is NOT enough and is refused. Fails if the ticket was already used or is void.",
    request: z.object({
      code: z.string().trim().min(1).max(40),
      accountId: z.number().int().positive().nullable().default(null),
      accessCode: z.string().trim().max(40).default(""),
    }),
    response: z.object({ ticket: ticketOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.tickets)
        .where(eq(schema.tickets.code, args.code.trim().toUpperCase()))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("No ticket found with that code.");
      const refused = await authoriseCheckIn(db, { accountId: args.accountId, accessCode: args.accessCode, eventId: row.eventId });
      if (refused) throw new Error(refused);
      if (row.status === "used") {
        throw new Error(
          "This ticket has already been used — it cannot be used twice.",
        );
      }
      if (row.status === "void") {
        throw new Error("This ticket is void (its order was refunded).");
      }
      await db
        .update(schema.tickets)
        .set({ status: "used", checkedInAt: new Date() })
        .where(eq(schema.tickets.id, row.id));
      const updated = await db
        .select()
        .from(schema.tickets)
        .where(eq(schema.tickets.id, row.id))
        .limit(1);
      const shaped = await shapeTickets(db, updated);
      ctx.invalidateQueries();
      const ticket = shaped[0];
      if (!ticket) throw new Error("checkInTicket: ticket vanished");
      return { ticket };
    },
  }),

  refundOrder: defineAction({
    description:
      "Refunds a whole ticket order in the demo ledger: the order is marked refunded and all its unused tickets become void.",
    request: z.object({ orderId: z.number().int().positive() }),
    response: z.object({ refundedPence: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.ticketOrders)
        .where(eq(schema.ticketOrders.id, args.orderId))
        .limit(1);
      const order = rows[0];
      if (!order) throw new Error("That order could not be found.");
      if (order.status === "refunded") {
        throw new Error("This order has already been refunded.");
      }
      const orderTickets = await db
        .select()
        .from(schema.tickets)
        .where(eq(schema.tickets.orderId, order.id));
      if (orderTickets.some((t) => t.status === "used")) {
        throw new Error(
          "One of these tickets has already been used at the door, so the order can't be refunded.",
        );
      }
      await db
        .update(schema.ticketOrders)
        .set({ status: "refunded" })
        .where(eq(schema.ticketOrders.id, order.id));
      await db
        .update(schema.tickets)
        .set({ status: "void" })
        .where(eq(schema.tickets.orderId, order.id));
      ctx.invalidateQueries();
      return { refundedPence: order.totalPence };
    },
  }),

  transferTicket: defineAction({
    description:
      "Transfers one valid ticket to a friend by changing the name on the ticket. The QR code stays the same.",
    request: z.object({
      ticketId: z.number().int().positive(),
      newHolderName: z.string().trim().min(1).max(80),
    }),
    response: z.object({ ticket: ticketOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.tickets)
        .where(eq(schema.tickets.id, args.ticketId))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("That ticket could not be found.");
      if (row.status !== "valid") {
        throw new Error("Only a valid, unused ticket can be transferred.");
      }
      await db
        .update(schema.tickets)
        .set({ holderName: args.newHolderName })
        .where(eq(schema.tickets.id, row.id));
      const updated = await db
        .select()
        .from(schema.tickets)
        .where(eq(schema.tickets.id, row.id))
        .limit(1);
      const shaped = await shapeTickets(db, updated);
      ctx.invalidateQueries();
      const ticket = shaped[0];
      if (!ticket) throw new Error("transferTicket: ticket vanished");
      return { ticket };
    },
  }),

  setReminder: defineAction({
    description:
      "Turns a ticket holder's show reminder on or off for one ticket.",
    request: z.object({
      ticketId: z.number().int().positive(),
      on: z.boolean(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.tickets)
        .set({ reminderSet: args.on })
        .where(eq(schema.tickets.id, args.ticketId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getWalletPass: defineAction({
    description:
      "Returns everything needed to add one ticket to Apple Wallet: the pass fields (event, date, venue, holder, tier, barcode code) in Apple event-ticket format, plus whether a signed .pkpass can be issued. A signed pass requires Ticketzila's Apple Developer Pass Type ID certificate, which is not configured in this test build, so signedPassAvailable is false and the client falls back to a Wallet-style pass image carrying the same QR code.",
    request: z.object({ ticketId: z.number().int().positive() }),
    response: z.object({
      ticket: ticketOut,
      signedPassAvailable: z.boolean(),
      passType: z.string(),
      pass: z.object({
        formatVersion: z.number(),
        passTypeIdentifier: z.string(),
        organizationName: z.string(),
        description: z.string(),
        serialNumber: z.string(),
        eventName: z.string(),
        eventDate: z.string(),
        eventTime: z.string(),
        venue: z.string(),
        city: z.string(),
        holderName: z.string(),
        tierName: z.string(),
        barcodeMessage: z.string(),
        barcodeFormat: z.string(),
      }),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.tickets)
        .where(eq(schema.tickets.id, args.ticketId))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("That ticket could not be found.");
      if (row.status === "void") {
        throw new Error("This ticket is void (refunded) and can't be added to a wallet.");
      }
      const shaped = await shapeTickets(db, [row]);
      const ticket = shaped[0];
      if (!ticket) throw new Error("getWalletPass: ticket vanished");
      return {
        ticket,
        // No Apple signing certificate is configured for this test build.
        // When Ticketzila adds its Pass Type ID certificate + WWDR key on the
        // server, this flips to true and the same client button downloads
        // a signed .pkpass instead of the fallback pass image.
        signedPassAvailable: false,
        passType: "eventTicket",
        pass: {
          formatVersion: 1,
          passTypeIdentifier: "pass.com.showfund.ticket",
          organizationName: "Ticketzila",
          description: `${ticket.eventTitle} — ${ticket.tierName}`,
          serialNumber: ticket.code,
          eventName: ticket.eventTitle,
          eventDate: ticket.eventDate,
          eventTime: ticket.eventTime,
          venue: ticket.venue,
          city: ticket.city,
          holderName: ticket.holderName,
          tierName: ticket.tierName,
          barcodeMessage: ticket.code,
          barcodeFormat: "PKBarcodeFormatQR",
        },
      };
    },
  }),

  markWalletAdded: defineAction({
    description:
      "Records that a ticket's wallet pass was saved by its holder, so the ticket shows as in the wallet on every device that opens My Tickets.",
    request: z.object({ ticketId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true), walletAddedAt: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; walletAddedAt: string }> {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      await db
        .update(schema.tickets)
        .set({ walletAddedAt: now })
        .where(eq(schema.tickets.id, args.ticketId));
      ctx.invalidateQueries();
      return { ok: true, walletAddedAt: now.toISOString() };
    },
  }),

  listCampaigns: defineAction({
    description:
      "Lists fundraisers with raised-vs-goal totals and top donors. Optional search text and category filter.",
    request: z.object({
      query: z.string().max(120).default(""),
      category: z.string().max(40).default(""),
    }),
    response: z.object({ campaigns: z.array(campaignOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.campaigns)
        .orderBy(desc(schema.campaigns.id));
      const q = args.query.trim().toLowerCase();
      const out = [];
      for (const row of rows) {
        if (args.category && row.category !== args.category) continue;
        if (
          q &&
          !`${row.title} ${row.beneficiary} ${row.organiserName} ${row.category} ${row.causeLine}`
            .toLowerCase()
            .includes(q)
        ) {
          continue;
        }
        const full = await loadCampaign(db, row.id, false);
        if (full) out.push(full);
      }
      return { campaigns: out };
    },
  }),

  getCampaign: defineAction({
    description:
      "Gets one fundraiser in full: story, progress, recent donations, top donors and organiser updates.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ campaign: campaignOut.nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      return { campaign: await loadCampaign(db, args.id, true) };
    },
  }),

  createCampaign: defineAction({
    description:
      "Starts a new fundraiser with a goal, a beneficiary and a cause line used on donor receipts. The organiser picks one of Ticketzila's two ways to list: Share the Raise (feeModel \"share\" — Pay As You Earn, nothing upfront, Ticketzila takes 5% of donations) or Prepaid in Full (feeModel \"prepaid\" — Prepay & Keep It All: a one-off listing fee is prepaid via the demo checkout and the organiser keeps 100% of donations).",
    request: z.object({
      title: z.string().trim().min(1).max(120),
      organiserName: z.string().trim().min(1).max(80),
      organiserAccountId: z.number().int().positive().nullable().default(null),
      feeModel: z.enum(["share", "prepaid"]).default("share"),
      listingFeePence: z.number().int().min(0).max(100_000).default(0),
      category: z.enum([
        "Medical & Health",
        "Community",
        "Education",
        "Emergency Relief",
        "Animals",
        "Other Causes",
      ]),
      beneficiary: z.string().trim().min(1).max(80),
      causeLine: z.string().trim().min(1).max(160),
      story: z.string().max(3000).default(""),
      goalPence: z.number().int().min(100).max(100_000_000),
      imageKey: z.string().max(40).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (args.feeModel === "prepaid" && args.listingFeePence < 100) {
        throw new Error("Pick a Prepaid in Full package — the listing fee starts at £1.");
      }
      let organiserName = args.organiserName;
      if (args.organiserAccountId != null) {
        const acc = await db.select().from(schema.accounts).where(eq(schema.accounts.id, args.organiserAccountId)).limit(1);
        if (!acc[0]) throw new Error("That organiser account could not be found — sign in again.");
        if (!hasRole(acc[0], "organiser")) throw new Error("That account doesn't have “Raise funds” switched on — add it in Account settings, no need to register again.");
        organiserName = acc[0].displayName;
      }
      const inserted = await db
        .insert(schema.campaigns)
        .values({
          title: args.title,
          organiserName,
          organiserAccountId: args.organiserAccountId,
          category: args.category,
          beneficiary: args.beneficiary,
          causeLine: args.causeLine,
          story: args.story,
          feeModel: args.feeModel,
          listingFeePence: args.feeModel === "prepaid" ? args.listingFeePence : 0,
          listingFeeStatus: args.feeModel === "prepaid" ? "paid" : "none",
          goalPence: args.goalPence,
          imageKey: args.imageKey,
        })
        .returning({ id: schema.campaigns.id });
      const row = inserted[0];
      if (!row) throw new Error("createCampaign: insert returned no rows");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  donate: defineAction({
    description:
      "Demo checkout: records a donation to a fundraiser and returns the donation with its receipt code for the printable receipt. Card details are validated in the browser only and are never sent to or stored by this action — no real charge is made in this test build.",
    request: z.object({
      campaignId: z.number().int().positive(),
      donorName: z.string().trim().min(1).max(80),
      amountPence: z.number().int().min(100).max(1_000_000),
      message: z.string().trim().max(280).default(""),
      anonymous: z.boolean().default(false),
    }),
    response: z.object({
      donation: donationOut,
      campaignTitle: z.string(),
      beneficiary: z.string(),
      causeLine: z.string(),
      raisedPence: z.number(),
      goalPence: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const campaignRows = await db
        .select()
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, args.campaignId))
        .limit(1);
      const campaign = campaignRows[0];
      if (!campaign) throw new Error("That fundraiser could not be found.");
      if (campaign.endedAt) {
        throw new Error(
          "This fundraiser has ended — the organiser ended it early, so donations are closed. The final total raised stands.",
        );
      }
      const inserted = await db
        .insert(schema.donations)
        .values({
          campaignId: args.campaignId,
          donorName: args.donorName,
          amountPence: args.amountPence,
          message: args.message,
          anonymous: args.anonymous,
          receiptCode: makeCode("RCPT"),
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("donate: insert returned no rows");
      const all = await db
        .select()
        .from(schema.donations)
        .where(eq(schema.donations.campaignId, args.campaignId));
      const raisedPence = all.reduce((s, d) => s + d.amountPence, 0);
      ctx.invalidateQueries();
      return {
        donation: {
          id: row.id,
          donorName: row.anonymous ? "Anonymous" : row.donorName,
          amountPence: row.amountPence,
          message: row.message,
          anonymous: row.anonymous,
          receiptCode: row.receiptCode,
          createdAt: row.createdAt.toISOString(),
        },
        campaignTitle: campaign.title,
        beneficiary: campaign.beneficiary,
        causeLine: campaign.causeLine,
        raisedPence,
        goalPence: campaign.goalPence,
      };
    },
  }),

  postCampaignUpdate: defineAction({
    description:
      "Posts an organiser update to a fundraiser page so supporters can follow progress.",
    request: z.object({
      campaignId: z.number().int().positive(),
      title: z.string().trim().min(1).max(120),
      body: z.string().trim().min(1).max(2000),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const campaignRows = await db
        .select()
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, args.campaignId))
        .limit(1);
      if (!campaignRows[0]) throw new Error("That fundraiser could not be found.");
      const inserted = await db
        .insert(schema.campaignUpdates)
        .values({
          campaignId: args.campaignId,
          title: args.title,
          body: args.body,
        })
        .returning({ id: schema.campaignUpdates.id });
      const row = inserted[0];
      if (!row) throw new Error("postCampaignUpdate: insert returned no rows");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  getEventWeather: defineAction({
    description:
      "Live weather forecast for an event's city from today up to the event date. Open-Meteo first (16 days, rain chance), Met Norway then 7Timer as fallbacks — Open-Meteo's free tier is 10,000 requests/day per shared IP and is regularly rate-limited to 429, so results are cached in the database for 6 hours and a stale cached forecast is served rather than an error when every provider is down.",
    request: z.object({
      city: z.string().trim().min(1).max(80),
      eventDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-20"),
    }),
    response: z.object({
      locationName: z.string(),
      country: z.string(),
      asOf: z.string(),
      eventInRange: z.boolean(),
      days: z.array(weatherDayOut),
      source: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const cityKey = args.city.trim().toLowerCase();
      const today = new Date();
      const start = ymd(today);
      const maxEnd = ymd(new Date(today.getTime() + 15 * 86_400_000));
      const eventInRangeByDate = args.eventDate <= maxEnd;
      const end =
        args.eventDate < start ? start : eventInRangeByDate ? args.eventDate : maxEnd;

      // 1. Fresh DB cache (under 6 hours) — the normal path once any
      // fetch has succeeded, and it survives Render restarts.
      const cachedRows = await db
        .select()
        .from(schema.weatherCache)
        .where(
          and(
            eq(schema.weatherCache.cityKey, cityKey),
            eq(schema.weatherCache.eventDate, args.eventDate),
          ),
        )
        .limit(1);
      const cachedRow = cachedRows[0];
      if (cachedRow && Date.now() - cachedRow.fetchedAt.getTime() < WEATHER_CACHE_MS) {
        return weatherCacheToValue(cachedRow, start, args.eventDate);
      }

      // 2. Geocode the city (Open-Meteo geocoding, Nominatim fallback).
      const place = await geocodeCity(args.city);
      if (!place) {
        if (cachedRow) return weatherCacheToValue(cachedRow, start, args.eventDate);
        throw new Error(
          `No weather found for “${args.city}” — check the city name and try again.`,
        );
      }

      // 3. Provider chain — each next provider is only tried if the
      // previous one failed, so a working provider costs one call.
      let result: { source: string; days: WeatherDay[] } | null = null;
      const openMeteo = await openMeteoForecast(place.latitude, place.longitude, start, end);
      if (openMeteo) {
        result = { source: "Open-Meteo", days: openMeteo };
      } else {
        const metNo = await metNoForecast(place.latitude, place.longitude, start, end);
        if (metNo) {
          result = { source: "Met Norway", days: metNo };
        } else {
          const sevenTimer = await sevenTimerForecast(place.latitude, place.longitude, start, end);
          if (sevenTimer) result = { source: "7Timer", days: sevenTimer };
        }
      }

      // 4. Nothing worked: serve a stale cached forecast if there is one
      // (with its original fetched time), rather than blanking the page.
      if (!result) {
        if (cachedRow) return weatherCacheToValue(cachedRow, start, args.eventDate);
        throw new Error(
          "The forecast couldn't be loaded right now — the weather services are busy. Please try again later.",
        );
      }

      const fetchedAt = new Date();
      const value: WeatherValue = {
        locationName: place.name,
        country: place.country,
        asOf: fetchedAt.toISOString(),
        eventInRange: result.days.some((d) => d.date === args.eventDate),
        days: result.days,
        source: result.source,
      };

      // 5. Replace the DB cache row for this city + date. fetchedAt is
      // the same instant as value.asOf, so a later cache hit returns
      // byte-identical metadata.
      await db
        .delete(schema.weatherCache)
        .where(
          and(
            eq(schema.weatherCache.cityKey, cityKey),
            eq(schema.weatherCache.eventDate, args.eventDate),
          ),
        );
      await db.insert(schema.weatherCache).values({
        cityKey,
        eventDate: args.eventDate,
        locationName: place.name,
        country: place.country,
        daysJson: JSON.stringify(result.days),
        source: result.source,
        fetchedAt,
      });
      return value;
    },
  }),

  getFxRates: defineAction({
    description:
      "Live GBP exchange rates for promoters pricing in other currencies, from the Frankfurter API v2 (ECB reference rates), including the Nigerian naira (NGN), which the v1 API does not carry. The converter polls this every 30 seconds; the server re-fetches from Frankfurter whenever its cached snapshot is more than 60 seconds old (or when the client forces a refresh), so the page tracks market moves within about a minute. If a fetch fails, the last cached rates are returned flagged stale instead of an error, unless there is no cache at all.",
    request: z.object({
      force: z.boolean().default(false),
    }),
    response: fxOut,
    async handler(ctx, args): Promise<z.infer<typeof fxOut>> {
      const db = ctx.db<typeof schema>();
      const cached = await db
        .select()
        .from(schema.fxRates)
        .orderBy(desc(schema.fxRates.asOf));
      const fresh =
        !args.force &&
        cached.length > 0 &&
        cached[0] != null &&
        Date.now() - cached[0].asOf.getTime() < 60_000;
      if (fresh && cached[0]) {
        return {
          base: "GBP",
          sourceDate: cached[0].sourceDate,
          asOf: cached[0].asOf.toISOString(),
          stale: false,
          rates: cached.map((r) => ({ quote: r.quote, rate: r.rate })),
        };
      }
      try {
        // Frankfurter v2: the v1 API has no NGN, v2 covers all eleven
        // quote currencies including the Nigerian naira. Response is an
        // array of { date, base, quote, rate } rows.
        const res = await fetch(
          `https://api.frankfurter.dev/v2/rates?base=GBP&quotes=${FX_QUOTES.join(",")}`,
        );
        if (!res.ok) throw new Error("rates request failed");
        const rows = (await res.json()) as {
          date?: string;
          quote?: string;
          rate?: number;
        }[];
        const rates = FX_QUOTES.flatMap((q) => {
          const row = rows.find((r) => r.quote === q);
          return row && typeof row.rate === "number"
            ? [{ quote: q, rate: row.rate }]
            : [];
        });
        if (rates.length === 0) throw new Error("no rates returned");
        const sourceDate = rows.reduce(
          (max, r) => ((r.date ?? "") > max ? (r.date ?? "") : max),
          "",
        );
        const now = new Date();
        await db.delete(schema.fxRates);
        const statements: BatchItem<"pg">[] = rates.map((r) =>
          db.insert(schema.fxRates).values({
            quote: r.quote,
            rate: r.rate,
            sourceDate,
            asOf: now,
          }),
        );
        const [first, ...rest] = statements;
        if (first) await db.batch([first, ...rest]);
        return {
          base: "GBP",
          sourceDate,
          asOf: now.toISOString(),
          stale: false,
          rates,
        };
      } catch {
        if (cached.length > 0 && cached[0]) {
          return {
            base: "GBP",
            sourceDate: cached[0].sourceDate,
            asOf: cached[0].asOf.toISOString(),
            stale: true,
            rates: cached.map((r) => ({ quote: r.quote, rate: r.rate })),
          };
        }
        throw new Error(
          "Exchange rates couldn't load just now — try again in a moment.",
        );
      }
    },
  }),

  promoterDashboard: defineAction({
    description:
      "Shows a promoter their events with tickets sold, money taken, Ticketzila fee (2% standard, 3% total if promoted) and per-event check-in counts. Found by promoter account id when signed in, otherwise by promoter name for older listings.",
    request: z.object({
      promoterName: z.string().trim().max(80).default(""),
      accountId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({
      events: z.array(
        eventOut.extend({
          checkedIn: z.number(),
          orders: z.number(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const allRows = await db
        .select()
        .from(schema.events)
        .orderBy(asc(schema.events.eventDate));
      const admin = await isAdminId(db, args.accountId);
      const rows = admin
        ? allRows
        : args.accountId != null
          ? allRows.filter((r) => r.promoterAccountId === args.accountId)
          : allRows.filter((r) => r.promoterName === args.promoterName);
      const out = [];
      for (const row of rows) {
        const full = await loadEvent(db, row.id);
        if (!full) continue;
        const eventTickets = await db
          .select()
          .from(schema.tickets)
          .where(eq(schema.tickets.eventId, row.id));
        const orders = await db
          .select()
          .from(schema.ticketOrders)
          .where(eq(schema.ticketOrders.eventId, row.id));
        out.push({
          ...full,
          checkedIn: eventTickets.filter((t) => t.status === "used").length,
          orders: orders.filter((o) => o.status === "paid").length,
        });
      }
      return { events: out };
    },
  }),

  searchLocations: defineAction({
    description:
      "Searches real places (venues, streets, postcodes) for the promoter's map location picker, via OpenStreetMap Nominatim. Returns up to 8 matches with full address and exact coordinates — picking one drops the pin there.",
    request: z.object({ query: z.string().trim().min(2).max(160) }),
    response: z.object({ places: z.array(placeOut) }),
    async handler(_ctx, args) {
      void _ctx;
      const raw = await nominatimFetch(
        `search?format=json&limit=8&addressdetails=1&q=${encodeURIComponent(args.query)}`,
      );
      const rows = Array.isArray(raw) ? (raw as NominatimPlace[]) : [];
      const places = rows
        .map(shapePlace)
        .filter((p): p is NonNullable<typeof p> => p != null);
      return { places };
    },
  }),

  reverseLocation: defineAction({
    description:
      "Looks up the address at an exact latitude/longitude (OpenStreetMap Nominatim reverse geocode). Used when a promoter drops a pin from their current location, so the listing gets the real address at that spot.",
    request: z.object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    }),
    response: z.object({ place: placeOut.nullable() }),
    async handler(_ctx, args) {
      void _ctx;
      const raw = await nominatimFetch(
        `reverse?format=json&zoom=18&addressdetails=1&lat=${args.lat}&lon=${args.lng}`,
      );
      const row = (raw ?? {}) as NominatimPlace;
      // Reverse results carry lat/lon of the snapped feature; the pin the
      // promoter dropped is the exact spot, so keep their coordinates.
      const shaped = shapePlace({ ...row, lat: String(args.lat), lon: String(args.lng) });
      return { place: shaped };
    },
  }),

  registerAccount: defineAction({
    description: "Registers ONE unified Ticketzila account with a display name, email and 4-6 digit PIN. At sign-up the person chooses what they want to do — sell tickets (promoter), raise funds (organiser), or both — and that choice sets up their dashboard. It is not locked in: capabilities can be added or removed later in settings without registering again. Email must be unique.",
    request: z.object({
      displayName: z.string().trim().min(1).max(80),
      email: z.string().trim().min(3).max(120),
      // `roles` is the unified choice; `role` stays as an optional legacy
      // single-capability fallback for older clients.
      roles: z.array(z.enum(["promoter", "organiser"])).min(1).max(2).default(["promoter"]),
      role: z.enum(["promoter", "organiser"]).optional(),
      pin: z.string().trim().regex(/^\d{4,6}$/, "PIN must be 4 to 6 digits"),
      payoutDetails: z.string().trim().max(300).default(""),
      // The sign-up form's "I agree to the Terms and Conditions" box.
      // Required server-side as well as client-side: an account must not
      // be created without an explicit agreement, even by a direct call.
      // Default false, so a call that omits the flag is treated as
      // unticked and gets the same clear refusal.
      agreedToTerms: z.boolean().default(false),
    }),
    response: z.object({ account: accountOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (args.agreedToTerms !== true) throw new Error("Tick the box to agree to the Terms and Conditions before creating your account.");
      const email = args.email.toLowerCase();
      if (email === ADMIN_EMAIL) throw new Error("That email is the admin test account — use Admin sign in below instead of registering.");
      const existing = await db.select().from(schema.accounts).where(eq(schema.accounts.email, email)).limit(1);
      if (existing[0]) throw new Error("An account with that email already exists — sign in instead.");
      const chosen = [...new Set(args.roles.length > 0 ? args.roles : args.role ? [args.role] : ["promoter" as const])];
      const first = chosen[0] ?? "promoter";
      const inserted = await db.insert(schema.accounts).values({ displayName: args.displayName, email, role: first, roles: chosen.join(","), pinHash: hashPin(args.pin), payoutDetails: args.payoutDetails }).returning();
      const row = inserted[0];
      if (!row) throw new Error("registerAccount: insert returned no rows");
      ctx.invalidateQueries();
      return { account: shapeAccount(row) };
    },
  }),

  updateAccountRoles: defineAction({
    description: "Changes what a unified account can do — adds or removes the sell-tickets (promoter) and/or raise-funds (organiser) capabilities — without registering again. At least one capability must stay on. Existing events and fundraisers stay tied to the account either way.",
    request: z.object({
      accountId: z.number().int().positive(),
      roles: z.array(z.enum(["promoter", "organiser"])).min(1, "Keep at least one thing switched on — sell tickets or raise funds.").max(2),
    }),
    response: z.object({ account: accountOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let chosen = [...new Set(args.roles)];
      if (chosen.length === 0) throw new Error("Keep at least one thing switched on — sell tickets or raise funds.");
      // The admin test account always keeps both capabilities, so it can
      // test everything.
      if (await isAdminId(db, args.accountId)) chosen = ["promoter", "organiser"];
      await db.update(schema.accounts).set({ roles: chosen.join(","), role: chosen[0] ?? "promoter" }).where(eq(schema.accounts.id, args.accountId));
      const rows = await db.select().from(schema.accounts).where(eq(schema.accounts.id, args.accountId)).limit(1);
      if (!rows[0]) throw new Error("Account not found.");
      ctx.invalidateQueries();
      return { account: shapeAccount(rows[0]) };
    },
  }),

  loginAccount: defineAction({
    description: "Signs a promoter or organiser in with email and PIN, returning their account (never the PIN hash). The admin test account has its own Admin sign-in (adminLogin) and cannot be registered or signed into here.",
    request: z.object({
      email: z.string().trim().min(3).max(120),
      pin: z.string().trim().min(4).max(6),
    }),
    response: z.object({ account: accountOut }),
    async handler(ctx, args) {
      void ctx;
      const db = ctx.db<typeof schema>();
      if (args.email.trim().toLowerCase() === ADMIN_EMAIL) throw new Error("That's the admin account — use the Admin sign in card above, with the admin password given to the site owner.");
      const rows = await db.select().from(schema.accounts).where(eq(schema.accounts.email, args.email.toLowerCase())).limit(1);
      const row = rows[0];
      if (!row || row.pinHash !== hashPin(args.pin)) throw new Error("Email or PIN not recognised — check both and try again.");
      return { account: shapeAccount(row) };
    },
  }),

  adminLogin: defineAction({
    description: "Admin sign-in for testing Ticketzila: no registration needed. The site owner enters the admin email and the admin password (held server-side only, never shown on the site, given to the owner separately) and is signed straight into the pre-made Ticketzila Admin account, which can sell tickets, raise funds and run voting contests, and whose dashboard shows every event, fundraiser and contest on the site so everything can be tested. Anyone else should use the normal account sign-in.",
    request: z.object({
      email: z.string().trim().min(3).max(120),
      password: z.string().min(1).max(64),
    }),
    response: z.object({ account: accountOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (args.email.trim().toLowerCase() !== ADMIN_EMAIL || args.password !== ADMIN_PASSWORD) throw new Error("Admin email or password not recognised — check both and try again.");
      const admin = await ensureAdminAccount(db);
      ctx.invalidateQueries();
      return { account: shapeAccount(admin) };
    },
  }),

  updatePayoutDetails: defineAction({
    description: "Updates an account holder's payout details note (e.g. bank name / last 4 digits — never full card or bank credentials in this test build).",
    request: z.object({ accountId: z.number().int().positive(), payoutDetails: z.string().trim().max(300) }),
    response: z.object({ account: accountOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.update(schema.accounts).set({ payoutDetails: args.payoutDetails }).where(eq(schema.accounts.id, args.accountId));
      const rows = await db.select().from(schema.accounts).where(eq(schema.accounts.id, args.accountId)).limit(1);
      if (!rows[0]) throw new Error("Account not found.");
      ctx.invalidateQueries();
      return { account: shapeAccount(rows[0]) };
    },
  }),

  organiserDashboard: defineAction({
    description: "Shows a fundraiser organiser their campaigns with amount raised, donor count, updates count and payout summary, by account id or organiser name. The admin test account sees every fundraiser on Ticketzila, for testing.",
    request: z.object({
      organiserName: z.string().trim().max(80).default(""),
      accountId: z.number().int().positive().nullable().default(null),
    }),
    response: z.object({
      campaigns: z.array(campaignOut.extend({ updatesCount: z.number(), lastDonationAt: z.string().nullable() })),
      totalRaisedPence: z.number(),
      totalDonors: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const all = await db.select().from(schema.campaigns).orderBy(desc(schema.campaigns.id));
      const admin = await isAdminId(db, args.accountId);
      const rows = admin ? all : args.accountId != null ? all.filter((r) => r.organiserAccountId === args.accountId) : all.filter((r) => r.organiserName === args.organiserName);
      const out = [];
      let totalRaisedPence = 0;
      let totalDonors = 0;
      for (const row of rows) {
        const full = await loadCampaign(db, row.id, false);
        if (!full) continue;
        const ups = await db.select().from(schema.campaignUpdates).where(eq(schema.campaignUpdates.campaignId, row.id));
        const dons = await db.select().from(schema.donations).where(eq(schema.donations.campaignId, row.id)).orderBy(desc(schema.donations.createdAt));
        totalRaisedPence += full.raisedPence;
        totalDonors += full.donorCount;
        out.push({ ...full, updatesCount: ups.length, lastDonationAt: dons[0] ? dons[0].createdAt.toISOString() : null });
      }
      return { campaigns: out, totalRaisedPence, totalDonors };
    },
  }),

  recordEventView: defineAction({
    description: "Records one view of an event page, feeding the viral/trending leaderboard.",
    request: z.object({ eventId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.events).where(eq(schema.events.id, args.eventId)).limit(1);
      if (rows[0]) await db.update(schema.events).set({ viewCount: rows[0].viewCount + 1 }).where(eq(schema.events.id, args.eventId));
      return { ok: true };
    },
  }),

  promoteEvent: defineAction({
    description: "Turns promotion on or off for an event owned by a promoter account. Promoted events pay 3% total fee (not 2% + 3%), appear in the homepage Promoted section, rank higher in listings/search and show a Promoted label with a bigger card.",
    request: z.object({ eventId: z.number().int().positive(), accountId: z.number().int().positive(), promoted: z.boolean() }),
    response: z.object({ event: eventOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.events).where(eq(schema.events.id, args.eventId)).limit(1);
      const ev = rows[0];
      if (!ev) throw new Error("Event not found.");
      if (ev.promoterAccountId != null && ev.promoterAccountId !== args.accountId && !(await isAdminId(db, args.accountId))) throw new Error("Only the promoter who owns this event can promote it.");
      await db.update(schema.events).set({ promoted: args.promoted }).where(eq(schema.events.id, args.eventId));
      const full = await loadEvent(db, args.eventId);
      if (!full) throw new Error("Event not found.");
      ctx.invalidateQueries();
      return { event: full };
    },
  }),

  endEvent: defineAction({
    description:
      "Ends ticket sales for one of the promoter's events early. No new tickets can be bought after this — the buy form switches off and direct purchase calls are refused — but tickets already sold stay valid and can still be checked in at the door, and the event stays visible with its sales history. Irreversible.",
    request: z.object({
      eventId: z.number().int().positive(),
      accountId: z.number().int().positive(),
    }),
    response: z.object({ event: eventOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.events).where(eq(schema.events.id, args.eventId)).limit(1);
      const ev = rows[0];
      if (!ev) throw new Error("That event could not be found.");
      if (ev.promoterAccountId != null && ev.promoterAccountId !== args.accountId && !(await isAdminId(db, args.accountId))) throw new Error("Only the promoter who owns this event can end its ticket sales.");
      if (ev.endedAt) throw new Error("Ticket sales for this event have already ended.");
      if (ev.listingType === "publicity") throw new Error("This is a free-entry listing — no tickets are sold for it, so there are no ticket sales to end.");
      await db.update(schema.events).set({ endedAt: new Date() }).where(eq(schema.events.id, args.eventId));
      const full = await loadEvent(db, args.eventId);
      if (!full) throw new Error("endEvent: event vanished");
      ctx.invalidateQueries();
      return { event: full };
    },
  }),

  endCampaign: defineAction({
    description:
      "Ends one of the organiser's fundraisers early. No new donations can be made after this — the donate form switches off and direct donation calls are refused — and the fundraiser closes at the amount raised so far, with the final total shown. Irreversible.",
    request: z.object({
      campaignId: z.number().int().positive(),
      accountId: z.number().int().positive(),
    }),
    response: z.object({ campaign: campaignOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.campaigns).where(eq(schema.campaigns.id, args.campaignId)).limit(1);
      const campaign = rows[0];
      if (!campaign) throw new Error("That fundraiser could not be found.");
      if (campaign.organiserAccountId != null && campaign.organiserAccountId !== args.accountId && !(await isAdminId(db, args.accountId))) throw new Error("Only the organiser who owns this fundraiser can end it.");
      if (campaign.endedAt) throw new Error("This fundraiser has already ended.");
      await db.update(schema.campaigns).set({ endedAt: new Date() }).where(eq(schema.campaigns.id, args.campaignId));
      const full = await loadCampaign(db, args.campaignId, true);
      if (!full) throw new Error("endCampaign: fundraiser vanished");
      ctx.invalidateQueries();
      return { campaign: full };
    },
  }),

  getLeaderboards: defineAction({
    description: "Live leaderboards for the homepage: highest fund raised this week (donations in the last 7 days, resetting weekly) and viral/trending events (tickets sold in the last 7 days plus views). Polled by the client so rankings update as the situation changes.",
    request: z.object({}),
    response: z.object({
      weekStart: z.string(),
      asOf: z.string(),
      topFundraisers: z.array(z.object({
        campaignId: z.number(), title: z.string(), organiserName: z.string(), imageKey: z.string(),
        raisedThisWeekPence: z.number(), raisedTotalPence: z.number(), goalPence: z.number(),
        donorsThisWeek: z.number(), pctOfGoal: z.number(),
      })),
      viralEvents: z.array(z.object({
        eventId: z.number(), title: z.string(), promoterName: z.string(), imageKey: z.string(),
        venue: z.string(), city: z.string(), eventDate: z.string(), eventTime: z.string(),
        ticketsThisWeek: z.number(), ticketsTotal: z.number(), viewCount: z.number(), score: z.number(), promoted: z.boolean(),
      })),
      liveContests: z.array(z.object({
        contestId: z.number(), title: z.string(), organiserName: z.string(), imageKey: z.string(),
        category: z.string(), closesAt: z.string(), totalVotes: z.number(),
        voteType: z.string(), votePricePence: z.number(),
        contestants: z.array(z.object({ id: z.number(), name: z.string(), votes: z.number(), pct: z.number() })),
      })),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      // Week starts Monday 00:00 viewer/server local — simple 7-day rolling window labelled "this week" resets as donations age out.
      const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
      const recentDonations = await db.select().from(schema.donations).where(gte(schema.donations.createdAt, weekAgo));
      const campaigns = await db.select().from(schema.campaigns);
      const byCampaign = new Map<number, { sum: number; count: number }>();
      for (const d of recentDonations) {
        const cur = byCampaign.get(d.campaignId) ?? { sum: 0, count: 0 };
        cur.sum += d.amountPence; cur.count += 1; byCampaign.set(d.campaignId, cur);
      }
      const topFundraisers = [];
      for (const c of campaigns) {
        const wk = byCampaign.get(c.id);
        if (!wk || wk.sum <= 0) continue;
        const allDons = await db.select().from(schema.donations).where(eq(schema.donations.campaignId, c.id));
        const total = allDons.reduce((s, d) => s + d.amountPence, 0);
        topFundraisers.push({ campaignId: c.id, title: c.title, organiserName: c.organiserName, imageKey: c.imageKey, raisedThisWeekPence: wk.sum, raisedTotalPence: total, goalPence: c.goalPence, donorsThisWeek: wk.count, pctOfGoal: c.goalPence > 0 ? Math.min(100, Math.round((total / c.goalPence) * 100)) : 0 });
      }
      topFundraisers.sort((a, b) => b.raisedThisWeekPence - a.raisedThisWeekPence);
      const recentTickets = await db.select().from(schema.tickets).where(gte(schema.tickets.createdAt, weekAgo));
      const events = await db.select().from(schema.events);
      const byEvent = new Map<number, number>();
      for (const t of recentTickets) { if (t.status !== "void") byEvent.set(t.eventId, (byEvent.get(t.eventId) ?? 0) + 1); }
      const allTickets = await db.select().from(schema.tickets);
      const viralEvents = events.map((e) => {
        const tw = byEvent.get(e.id) ?? 0;
        const total = allTickets.filter((t) => t.eventId === e.id && t.status !== "void").length;
        const score = tw * 10 + e.viewCount;
        return { eventId: e.id, title: e.title, promoterName: e.promoterName, imageKey: e.imageKey, venue: e.venue, city: e.city, eventDate: e.eventDate, eventTime: e.eventTime, ticketsThisWeek: tw, ticketsTotal: total, viewCount: e.viewCount, score, promoted: e.promoted };
      }).filter((v) => v.score > 0).sort((a, b) => b.score - a.score).slice(0, 5);
      // Live voting contests for the homepage board: only contests whose
      // window is open right now, busiest first, with per-contestant
      // counters and shares so the bars move as votes land.
      const contestRows = await db.select().from(schema.contests);
      const liveContests = [];
      for (const c of contestRows) {
        if (contestStatus(c, now) !== "open") continue;
        const full = await loadContest(db, c.id);
        if (!full) continue;
        liveContests.push({
          contestId: full.id,
          title: full.title,
          organiserName: full.organiserName,
          imageKey: full.imageKey,
          category: full.category,
          closesAt: full.closesAt,
          totalVotes: full.totalVotes,
          voteType: full.voteType,
          votePricePence: full.votePricePence,
          contestants: full.contestants.map((ct) => ({ id: ct.id, name: ct.name, votes: ct.votes, pct: ct.pct })),
        });
      }
      liveContests.sort((a, b) => b.totalVotes - a.totalVotes);
      return { weekStart: weekAgo.toISOString(), asOf: now.toISOString(), topFundraisers: topFundraisers.slice(0, 5), viralEvents, liveContests: liveContests.slice(0, 3) };
    },
  }),

  inviteDoorStaff: defineAction({
    description: "Invites a doorman as staff for ONE event only. Returns a unique staff access code the doorman uses to sign in to door check-in for that event — they get no access to money, editing or other events, and never use the promoter's account.",
    request: z.object({
      eventId: z.number().int().positive(),
      accountId: z.number().int().positive(),
      staffName: z.string().trim().min(1).max(80),
      staffEmail: z.string().trim().max(120).default(""),
    }),
    response: z.object({ id: z.number(), accessCode: z.string(), staffName: z.string(), eventId: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const evRows = await db.select().from(schema.events).where(eq(schema.events.id, args.eventId)).limit(1);
      const ev = evRows[0];
      if (!ev) throw new Error("Event not found.");
      if (ev.promoterAccountId != null && ev.promoterAccountId !== args.accountId && !(await isAdminId(db, args.accountId))) throw new Error("Only the promoter who owns this event can invite door staff for it.");
      const accessCode = makeCode("DOOR");
      const inserted = await db.insert(schema.eventStaff).values({ eventId: args.eventId, staffName: args.staffName, staffEmail: args.staffEmail, accessCode, active: true }).returning({ id: schema.eventStaff.id });
      const row = inserted[0];
      if (!row) throw new Error("inviteDoorStaff: insert returned no rows");
      ctx.invalidateQueries();
      return { id: row.id, accessCode, staffName: args.staffName, eventId: args.eventId };
    },
  }),

  listEventStaff: defineAction({
    description: "Lists active door staff invited for one event, for the promoter dashboard.",
    request: z.object({ eventId: z.number().int().positive() }),
    response: z.object({ staff: z.array(z.object({ id: z.number(), staffName: z.string(), staffEmail: z.string(), accessCode: z.string(), active: z.boolean(), createdAt: z.string() })) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.eventStaff).where(eq(schema.eventStaff.eventId, args.eventId)).orderBy(desc(schema.eventStaff.id));
      return { staff: rows.map((r) => ({ id: r.id, staffName: r.staffName, staffEmail: r.staffEmail, accessCode: r.accessCode, active: r.active, createdAt: r.createdAt.toISOString() })) };
    },
  }),

  removeDoorStaff: defineAction({
    description: "Removes (deactivates) a door staff invite so that access code stops working.",
    request: z.object({ staffId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db.update(schema.eventStaff).set({ active: false }).where(eq(schema.eventStaff.id, args.staffId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  staffLogin: defineAction({
    description: "Door staff sign-in with their own staff access code. Returns ONLY the one event they are assigned to — no money, no editing, no other events.",
    request: z.object({ accessCode: z.string().trim().min(1).max(40) }),
    response: z.object({
      staff: z.object({ id: z.number(), staffName: z.string(), eventId: z.number() }),
      event: eventOut,
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.eventStaff).where(eq(schema.eventStaff.accessCode, args.accessCode.trim().toUpperCase())).limit(1);
      const row = rows[0];
      if (!row || !row.active) throw new Error("That door staff code isn't active — check it with the promoter.");
      const full = await loadEvent(db, row.eventId);
      if (!full) throw new Error("The event for this staff code could not be found.");
      return { staff: { id: row.id, staffName: row.staffName, eventId: row.eventId }, event: full };
    },
  }),

  verifyTicketForEvent: defineAction({
    description: "Event-scoped door check: looks up a ticket by code ONLY if it belongs to the given event. A ticket for a different event is refused, so door staff can only ever see their own event's tickets. GATED like check-in: the caller must supply an active DOOR code for the event (accessCode) or a promoter account that owns it (accountId) — a bare code + eventId is refused.",
    request: z.object({ code: z.string().trim().min(1).max(40), eventId: z.number().int().positive(), accountId: z.number().int().positive().nullable().default(null), accessCode: z.string().trim().max(40).default("") }),
    response: z.object({ ticket: ticketOut.nullable(), wrongEvent: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const refused = await authoriseCheckIn(db, { accountId: args.accountId, accessCode: args.accessCode, eventId: args.eventId });
      if (refused) throw new Error(refused);
      const rows = await db.select().from(schema.tickets).where(eq(schema.tickets.code, args.code.trim().toUpperCase())).limit(1);
      const row = rows[0];
      if (!row) return { ticket: null, wrongEvent: false };
      if (row.eventId !== args.eventId) return { ticket: null, wrongEvent: true };
      const shaped = await shapeTickets(db, [row]);
      return { ticket: shaped[0] ?? null, wrongEvent: false };
    },
  }),

  checkInTicketForEvent: defineAction({
    description: "Event-scoped door check-in: marks a valid ticket as used ONLY if it belongs to the given event. Refuses tickets for other events, already-used and void tickets. GATED: the caller must supply an active DOOR code for the event (accessCode) or a promoter account that owns it (accountId) — a bare code + eventId is refused, because the eventId alone is client-supplied and proves nothing.",
    request: z.object({ code: z.string().trim().min(1).max(40), eventId: z.number().int().positive(), accountId: z.number().int().positive().nullable().default(null), accessCode: z.string().trim().max(40).default("") }),
    response: z.object({ ticket: ticketOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.tickets).where(eq(schema.tickets.code, args.code.trim().toUpperCase())).limit(1);
      const row = rows[0];
      if (!row) throw new Error("No ticket found with that code.");
      if (row.eventId !== args.eventId) throw new Error("That ticket is for a different event — it can't be checked in here.");
      const refused = await authoriseCheckIn(db, { accountId: args.accountId, accessCode: args.accessCode, eventId: args.eventId });
      if (refused) throw new Error(refused);
      if (row.status === "used") throw new Error("This ticket has already been used — it cannot be used twice.");
      if (row.status === "void") throw new Error("This ticket is void (its order was refunded).");
      await db.update(schema.tickets).set({ status: "used", checkedInAt: new Date() }).where(eq(schema.tickets.id, row.id));
      const updated = await db.select().from(schema.tickets).where(eq(schema.tickets.id, row.id)).limit(1);
      const shaped = await shapeTickets(db, updated);
      ctx.invalidateQueries();
      const ticket = shaped[0];
      if (!ticket) throw new Error("checkInTicketForEvent: ticket vanished");
      return { ticket };
    },
  }),

  listContests: defineAction({
    description:
      "Lists voting contests with live per-contestant vote counters and shares, each contest's status (scheduled / open / closed — closed automatically once its closing time passes), its eligibility rule and its prepaid fee status. Optional search text and category filter.",
    request: z.object({
      query: z.string().max(120).default(""),
      category: z.string().max(40).default(""),
    }),
    response: z.object({ contests: z.array(contestOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.contests)
        .orderBy(desc(schema.contests.id));
      const q = args.query.trim().toLowerCase();
      const out = [];
      for (const row of rows) {
        if (args.category && row.category !== args.category) continue;
        if (
          q &&
          !`${row.title} ${row.organiserName} ${row.category} ${row.description}`
            .toLowerCase()
            .includes(q)
        ) {
          continue;
        }
        const full = await loadContest(db, row.id);
        if (full) out.push(full);
      }
      // Open contests first, then scheduled, then closed; newest first inside each group.
      const rank = (s: string) => (s === "open" ? 0 : s === "scheduled" ? 1 : 2);
      out.sort((a, b) => rank(a.status) - rank(b.status));
      return { contests: out };
    },
  }),

  getContest: defineAction({
    description:
      "Gets one voting contest in full: description, the organiser's rules, who is allowed to vote, the voting window and status, and every contestant with their live vote count and share.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ contest: contestOut.nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      return { contest: await loadContest(db, args.id) };
    },
  }),

  createContest: defineAction({
    description:
      "Creates a voting contest for an organiser account (the unified account's organiser capability). At listing the organiser chooses the vote type, which sets the fee model: FREE votes — no charge to voters, one vote per voter email, and the organiser PREPAYS a one-off contest fee (demo checkout — card validated in the browser only, never sent or stored, no real charge) before the contest can open; or PAID votes — no upfront fee at all, voters pay the per-vote price at checkout before their votes count and may buy several at once, and Ticketzila takes 10% of the vote payments while the organiser keeps 90%. Requires at least two contestants, the voting rules, an eligibility mode (open / one-per-email / voting code / registered voters list) and a voting window: voting opens and closes at the chosen times and closes automatically when the closing time passes.",
    request: z.object({
      title: z.string().trim().min(1).max(120),
      organiserName: z.string().trim().min(1).max(80),
      organiserAccountId: z.number().int().positive().nullable().default(null),
      category: z.enum([
        "Talent Show",
        "Music & Arts",
        "Community Award",
        "School & Youth",
        "Pageant",
        "Business & Startups",
        "Sports",
        "Election-style",
        "Other Votes",
      ]),
      description: z.string().max(2000).default(""),
      rules: z.string().trim().min(1).max(2000),
      eligibilityMode: z.enum(["open", "email", "access_code", "registered"]).default("email"),
      accessCode: z.string().trim().max(40).default(""),
      registeredVoters: z.string().max(20000).default(""),
      feePence: z.number().int().min(0).max(100_000).default(0),
      voteType: z.enum(["free", "paid"]).default("free"),
      votePricePence: z.number().int().min(0).max(100_000).default(0),
      opensAt: z.string().min(10).max(40),
      closesAt: z.string().min(10).max(40),
      imageKey: z.string().max(40).default(""),
      contestants: z
        .array(
          z.object({
            name: z.string().trim().min(1).max(80),
            bio: z.string().trim().max(280).default(""),
          }),
        )
        .min(2, "A contest needs at least two contestants.")
        .max(20),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const opensAt = new Date(args.opensAt);
      const closesAt = new Date(args.closesAt);
      if (Number.isNaN(opensAt.getTime()) || Number.isNaN(closesAt.getTime())) {
        throw new Error("Pick a valid opening and closing time for voting.");
      }
      if (closesAt <= opensAt) {
        throw new Error("Voting must close after it opens — check the two times.");
      }
      if (args.voteType === "paid" && args.votePricePence < 10) {
        throw new Error("Set a price per vote of at least £0.10 for a paid contest — or switch it to a free vote.");
      }
      if (args.voteType === "free" && args.feePence < 100) {
        throw new Error("Free contests are prepaid: pick a contest package (from £10) and pay it before the contest can open. Paid contests have no upfront fee instead — Ticketzila takes a percentage of vote payments.");
      }
      if (args.eligibilityMode === "access_code" && args.accessCode.trim().length < 4) {
        throw new Error("Set a voting code of at least 4 characters — voters will need it to vote.");
      }
      const registered = registeredList(args.registeredVoters);
      if (args.eligibilityMode === "registered" && registered.length === 0) {
        throw new Error("Add at least one registered voter's email address — only people on that list will be able to vote.");
      }
      let organiserName = args.organiserName;
      if (args.organiserAccountId != null) {
        const acc = await db.select().from(schema.accounts).where(eq(schema.accounts.id, args.organiserAccountId)).limit(1);
        if (!acc[0]) throw new Error("That organiser account could not be found — sign in again.");
        if (!hasRole(acc[0], "organiser")) throw new Error("That account doesn't have the organiser side switched on — add “Raise funds” in Account settings (voting contests live on the same side), no need to register again.");
        organiserName = acc[0].displayName;
      }
      const inserted = await db
        .insert(schema.contests)
        .values({
          title: args.title,
          organiserName,
          organiserAccountId: args.organiserAccountId,
          category: args.category,
          description: args.description,
          rules: args.rules,
          eligibilityMode: args.eligibilityMode,
          accessCode: args.eligibilityMode === "access_code" ? args.accessCode.trim().toUpperCase() : "",
          registeredVoters: args.eligibilityMode === "registered" ? registered.join("\n") : "",
          // Fee model: FREE contests are prepaid (fee recorded as paid
          // before the contest opens). PAID contests pay nothing upfront —
          // feePence stays 0 and Ticketzila's cut is the commission computed
          // from vote payments in loadContest.
          feePence: args.voteType === "free" ? args.feePence : 0,
          feeStatus: args.voteType === "free" ? "paid" : "none",
          voteType: args.voteType,
          votePricePence: args.voteType === "paid" ? args.votePricePence : 0,
          imageKey: args.imageKey,
          opensAt,
          closesAt,
        })
        .returning({ id: schema.contests.id });
      const contest = inserted[0];
      if (!contest) throw new Error("createContest: insert returned no rows");
      const statements: BatchItem<"pg">[] = args.contestants.map((ct, i) =>
        db.insert(schema.contestants).values({
          contestId: contest.id,
          name: ct.name,
          bio: ct.bio,
          sortOrder: i,
        }),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { id: contest.id };
    },
  }),

  requestVoteCode: defineAction({
    description:
      "Emails a voter a random 6-digit verification code for one voting contest, so their vote can only count once they prove they control the email address. The code is single-use, expires after 10 minutes, and only its scrypt hash is stored — the plain code is never returned or logged. Refused when voting hasn't opened or has closed, when the email is not on a registered-voters list (for registered contests), when the email already voted in a free contest, or when rate limits are hit (at most 3 codes per email per hour per contest, at least 60 seconds between codes). Needs RESEND_API_KEY set on the server or it fails with a clear configuration error instead of sending anything.",
    request: z.object({
      contestId: z.number().int().positive(),
      voterEmail: z.string().trim().min(3).max(120),
      accessCode: z.string().trim().max(40).default(""),
    }),
    response: z.object({ sent: z.boolean(), expiresInSeconds: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.contests)
        .where(eq(schema.contests.id, args.contestId))
        .limit(1);
      const contest = rows[0];
      if (!contest) throw new Error("That contest could not be found.");
      const status = contestStatus(contest, new Date());
      if (status === "scheduled") {
        throw new Error(`Voting hasn't opened yet — it opens ${contest.opensAt.toLocaleString("en-GB")}.`);
      }
      if (status === "closed") {
        throw new Error("Voting has closed for this contest — the closing time has passed.");
      }
      const email = args.voterEmail.toLowerCase();
      if (!EMAIL_RE.test(email)) {
        throw new Error("Enter a valid email address — we'll send your voting code there.");
      }
      if (contest.eligibilityMode === "access_code") {
        if (args.accessCode.trim().toUpperCase() !== contest.accessCode) {
          throw new Error("That voting code isn't right — check it with the organiser and try again.");
        }
      }
      if (contest.eligibilityMode === "registered") {
        if (!registeredList(contest.registeredVoters).includes(email)) {
          throw new Error("That email isn't on this contest's registered voters list, so it can't vote here. If you believe you should be registered, contact the organiser.");
        }
      }
      if (contest.voteType === "free") {
        const existing = await db
          .select()
          .from(schema.votes)
          .where(eq(schema.votes.contestId, contest.id));
        if (existing.some((v) => v.voterEmail.toLowerCase() === email)) {
          throw new Error("This email has already voted in this contest — free contests are one vote per person.");
        }
      }
      const now = new Date();
      const hourAgo = new Date(now.getTime() - 3_600_000);
      const recent = await db
        .select()
        .from(schema.voteVerifications)
        .where(
          and(
            eq(schema.voteVerifications.contestId, contest.id),
            eq(schema.voteVerifications.voterEmail, email),
            gte(schema.voteVerifications.createdAt, hourAgo),
          ),
        );
      if (recent.length >= VOTE_CODE_MAX_PER_HOUR) {
        throw new Error("Too many codes sent to this email for this contest — try again in an hour.");
      }
      const latest = recent.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
      if (latest && now.getTime() - latest.createdAt.getTime() < VOTE_CODE_RESEND_COOLDOWN_MS) {
        const wait = Math.ceil(
          (VOTE_CODE_RESEND_COOLDOWN_MS - (now.getTime() - latest.createdAt.getTime())) / 1000,
        );
        throw new Error(`A code was just sent — wait ${wait} second${wait === 1 ? "" : "s"} before asking for another.`);
      }
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      const inserted = await db
        .insert(schema.voteVerifications)
        .values({
          contestId: contest.id,
          voterEmail: email,
          codeHash: hashVoteCode(code),
          expiresAt: new Date(now.getTime() + VOTE_CODE_TTL_MS),
          attempts: 0,
        })
        .returning({ id: schema.voteVerifications.id });
      const row = inserted[0];
      if (!row) throw new Error("requestVoteCode: insert returned no rows");
      try {
        await sendVoteCodeEmail(email, contest.title, code);
      } catch (e) {
        // The code was never delivered, so it must not linger as a
        // usable (or rate-limit-consuming) row.
        await db.delete(schema.voteVerifications).where(eq(schema.voteVerifications.id, row.id));
        throw e;
      }
      return { sent: true, expiresInSeconds: VOTE_CODE_TTL_MS / 1000 };
    },
  }),

  castVote: defineAction({
    description:
      "Casts votes for a contestant in a voting contest. Refused when voting has not opened yet or has closed (contests close automatically at their closing time, or earlier if the organiser ended them). Every vote — free or paid — first needs the 6-digit code emailed by requestVoteCode for this contest and this email address: the code must match, must not have expired (10 minutes), must not have been used before, and survives at most 5 wrong attempts. FREE contests: quantity is forced to 1 and each voter email may vote only once in the contest. PAID contests: the voter pays the contest's per-vote price for each vote at the demo checkout in the browser (card details never reach this action, no real charge in this test build) and may buy up to 100 votes per purchase and buy again; eligibility still applies — access-code contests require the organiser's voting code and registered-voter contests only accept emails on the organiser's registered list.",
    request: z.object({
      contestId: z.number().int().positive(),
      contestantId: z.number().int().positive(),
      voterName: z.string().trim().min(1).max(80),
      voterEmail: z.string().trim().min(3).max(120),
      accessCode: z.string().trim().max(40).default(""),
      verificationCode: z
        .string()
        .trim()
        .regex(/^\d{6}$/, "Enter the 6-digit code we emailed you."),
      quantity: z.number().int().min(1).max(100).default(1),
    }),
    response: z.object({ contest: contestOut, votesCast: z.number(), totalPaidPence: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.contests)
        .where(eq(schema.contests.id, args.contestId))
        .limit(1);
      const contest = rows[0];
      if (!contest) throw new Error("That contest could not be found.");
      const status = contestStatus(contest, new Date());
      if (status === "scheduled") {
        throw new Error(`Voting hasn't opened yet — it opens ${contest.opensAt.toLocaleString("en-GB")}.`);
      }
      if (status === "closed") {
        throw new Error("Voting has closed for this contest — the closing time has passed.");
      }
      const email = args.voterEmail.toLowerCase();
      if (!EMAIL_RE.test(email)) {
        throw new Error("Enter a valid email address — it's how we make sure each person votes only once.");
      }
      if (contest.eligibilityMode === "access_code") {
        if (args.accessCode.trim().toUpperCase() !== contest.accessCode) {
          throw new Error("That voting code isn't right — check it with the organiser and try again.");
        }
      }
      if (contest.eligibilityMode === "registered") {
        if (!registeredList(contest.registeredVoters).includes(email)) {
          throw new Error("That email isn't on this contest's registered voters list, so it can't vote here. If you believe you should be registered, contact the organiser.");
        }
      }
      const contestantRows = await db
        .select()
        .from(schema.contestants)
        .where(eq(schema.contestants.id, args.contestantId))
        .limit(1);
      const contestant = contestantRows[0];
      if (!contestant || contestant.contestId !== contest.id) {
        throw new Error("That contestant isn't in this contest.");
      }
      // Email verification: the vote only counts after the voter proves
      // they control this email address. The code is tied to this
      // contest + this email, is single-use, expires after 10 minutes,
      // and is invalidated after 5 wrong attempts. It is checked here —
      // on the server, at vote time — so a made-up email can never count,
      // whatever the browser sends.
      const verifications = await db
        .select()
        .from(schema.voteVerifications)
        .where(
          and(
            eq(schema.voteVerifications.contestId, contest.id),
            eq(schema.voteVerifications.voterEmail, email),
          ),
        )
        .orderBy(desc(schema.voteVerifications.createdAt))
        .limit(1);
      const verification = verifications[0];
      if (!verification) {
        throw new Error("We haven't sent a verification code to this email for this contest yet — tap “Send code” first.");
      }
      if (verification.usedAt) {
        throw new Error("That code has already been used — request a new code to vote.");
      }
      if (verification.expiresAt.getTime() <= Date.now()) {
        throw new Error("That code has expired — request a new one.");
      }
      if (verification.attempts >= VOTE_CODE_MAX_ATTEMPTS) {
        throw new Error("Too many wrong attempts with that code — request a new code.");
      }
      if (hashVoteCode(args.verificationCode) !== verification.codeHash) {
        const attempts = verification.attempts + 1;
        await db
          .update(schema.voteVerifications)
          .set({ attempts })
          .where(eq(schema.voteVerifications.id, verification.id));
        if (attempts >= VOTE_CODE_MAX_ATTEMPTS) {
          throw new Error("Too many wrong attempts with that code — request a new code.");
        }
        throw new Error(
          `That code isn't right — check the email we sent and try again (${VOTE_CODE_MAX_ATTEMPTS - attempts} attempt${VOTE_CODE_MAX_ATTEMPTS - attempts === 1 ? "" : "s"} left).`,
        );
      }
      // Mark the code used BEFORE inserting the votes, so it can never
      // be replayed for a second vote.
      await db
        .update(schema.voteVerifications)
        .set({ usedAt: new Date() })
        .where(eq(schema.voteVerifications.id, verification.id));
      const isPaid = contest.voteType === "paid";
      const quantity = isPaid ? args.quantity : 1;
      if (!isPaid) {
        const existing = await db
          .select()
          .from(schema.votes)
          .where(eq(schema.votes.contestId, contest.id));
        if (existing.some((v) => v.voterEmail.toLowerCase() === email)) {
          throw new Error("This email has already voted in this contest — free contests are one vote per person.");
        }
      }
      const statements: BatchItem<"pg">[] = [];
      for (let i = 0; i < quantity; i++) {
        statements.push(
          db.insert(schema.votes).values({
            contestId: contest.id,
            contestantId: contestant.id,
            voterName: args.voterName,
            voterEmail: email,
          }),
        );
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      const full = await loadContest(db, contest.id);
      if (!full) throw new Error("castVote: contest vanished");
      return {
        contest: full,
        votesCast: quantity,
        totalPaidPence: isPaid ? quantity * contest.votePricePence : 0,
      };
    },
  }),

  closeContest: defineAction({
    description:
      "Ends one of the organiser's voting contests early, before its scheduled closing time. Results are final from that moment and no further votes are accepted.",
    request: z.object({
      contestId: z.number().int().positive(),
      accountId: z.number().int().positive(),
    }),
    response: z.object({ contest: contestOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.contests)
        .where(eq(schema.contests.id, args.contestId))
        .limit(1);
      const contest = rows[0];
      if (!contest) throw new Error("That contest could not be found.");
      if (contest.organiserAccountId != null && contest.organiserAccountId !== args.accountId && !(await isAdminId(db, args.accountId))) {
        throw new Error("Only the organiser who owns this contest can close it.");
      }
      if (contestStatus(contest, new Date()) === "closed") {
        throw new Error("This contest is already closed.");
      }
      await db
        .update(schema.contests)
        .set({ closedEarlyAt: new Date() })
        .where(eq(schema.contests.id, contest.id));
      ctx.invalidateQueries();
      const full = await loadContest(db, contest.id);
      if (!full) throw new Error("closeContest: contest vanished");
      return { contest: full };
    },
  }),

  organiserContests: defineAction({
    description:
      "Shows an organiser their voting contests with live vote totals, per-contestant standings, the prepaid fee and the voting window — for the dashboard's My voting contests section. Found by organiser account id. The admin test account sees every contest on Ticketzila, for testing.",
    request: z.object({
      accountId: z.number().int().positive(),
    }),
    response: z.object({
      contests: z.array(contestOut),
      totalVotes: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const admin = await isAdminId(db, args.accountId);
      const allContests = await db
        .select()
        .from(schema.contests)
        .orderBy(desc(schema.contests.id));
      const rows = admin ? allContests : allContests.filter((r) => r.organiserAccountId === args.accountId);
      const out = [];
      let totalVotes = 0;
      for (const row of rows) {
        const full = await loadContest(db, row.id);
        if (!full) continue;
        totalVotes += full.totalVotes;
        out.push(full);
      }
      return { contests: out, totalVotes };
    },
  }),
} satisfies ActionsModule;
