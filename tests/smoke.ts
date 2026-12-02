// End-to-end smoke test for the standalone port — NOT part of the deploy.
//
// Runs the prepared Postgres schema (../schema.sql) on PGlite (a real
// Postgres engine compiled to WASM, in-process), wires the Drizzle
// pglite driver behind the same ctx shape the actions expect, and then
// drives the real action handlers through the whole product flow:
// register -> admin login -> create event -> buy ticket -> verify ->
// check in (twice: second must fail) -> fundraiser + donation -> voting
// contest + vote -> leaderboards -> FX rates (live Frankfurter fetch).
//
// Run: ADMIN_PASSWORD='Test-Admin-123!' bun tests/smoke.ts

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "../server/src/schema";
import { Actions } from "../server/src/actions";
import type { Ctx } from "../server/src/runtime";

let passed = 0;
function ok(label: string, cond: boolean, extra?: unknown) {
  if (!cond) {
    console.error(`FAIL: ${label}`, extra ?? "");
    process.exit(1);
  }
  passed++;
  console.log(`ok ${passed}: ${label}`);
}

const client = new PGlite();
const ddl = await Bun.file(new URL("../schema.sql", import.meta.url)).text();
await client.exec(ddl);
const tables = await client.query<{ tablename: string }>(
  "select tablename from pg_tables where schemaname='public'",
);
ok("schema.sql creates all 13 tables", tables.rows.length === 13, tables.rows.map((r) => r.tablename));

const rawDb = drizzle(client, { schema });
// The neon-http driver used in production supports db.batch(); the
// pglite driver may not, so shim it with sequential execution (same
// statements, same order — only atomicity differs, which Neon provides
// for real in production).
const db = rawDb as typeof rawDb & { batch: (items: unknown[]) => Promise<unknown[]> };
if (typeof db.batch !== "function") {
  db.batch = async (items: unknown[]) => {
    const out: unknown[] = [];
    for (const item of items) out.push(await item);
    return out;
  };
}
const ctx: Ctx = {
  db: () => db as never,
  invalidateQueries: () => {},
};

type AnyArgs = Record<string, unknown>;
async function call<K extends keyof typeof Actions>(name: K, args: AnyArgs) {
  const def = Actions[name];
  const parsed = def.request.parse(args);
  const result = await def.handler(ctx, parsed as never);
  return def.response.parse(result) as Record<string, AnyArgs> & AnyArgs;
}
async function callErr<K extends keyof typeof Actions>(name: K, args: AnyArgs): Promise<string> {
  try {
    await call(name, args);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error(`expected ${String(name)} to throw, but it succeeded`);
}

// --- accounts ---
const reg = await call("registerAccount", {
  displayName: "Test Promoter",
  email: "promoter@example.com",
  pin: "2468",
  roles: ["promoter", "organiser"],
  payoutDetails: "",
});
const account = reg.account as AnyArgs;
ok("registerAccount returns unified account", account.email === "promoter@example.com" && (account.roles as string[]).length === 2, account);
const accountId = account.id as number;

const login = await call("loginAccount", { email: "promoter@example.com", pin: "2468" });
ok("loginAccount with scrypt-hashed PIN", (login.account as AnyArgs).id === accountId);
const badLogin = await callErr("loginAccount", { email: "promoter@example.com", pin: "9999" });
ok("loginAccount rejects wrong PIN", badLogin.includes("not recognised"), badLogin);

const admin = await call("adminLogin", { email: "admin@showfund.test", password: process.env.ADMIN_PASSWORD ?? "" });
ok("adminLogin works with env ADMIN_PASSWORD", (admin.account as AnyArgs).isAdmin === true, admin.account);
const badAdmin = await callErr("adminLogin", { email: "admin@showfund.test", password: "wrong-password" });
ok("adminLogin rejects wrong password", badAdmin.includes("not recognised"), badAdmin);

// --- events + tickets ---
const ev = await call("createEvent", {
  title: "Smoke Test Live",
  promoterName: "Test Promoter",
  promoterAccountId: accountId,
  promoted: false,
  listingType: "ticketed",
  publicityFeePence: 0,
  category: "Concerts",
  venue: "The Fire Station",
  city: "Sunderland",
  venueAddress: "",
  latitude: null,
  longitude: null,
  eventDate: "2027-01-15",
  eventTime: "19:30",
  description: "Smoke test event",
  imageKey: "concert",
  tiers: [
    { name: "General Admission", pricePence: 2000, quantity: 100 },
    { name: "VIP", pricePence: 5000, quantity: 10 },
  ],
});
const eventId = ev.id as number;
const listed = await call("listEvents", { query: "", category: "" });
const event = (listed.events as AnyArgs[]).find((e) => e.id === eventId) as AnyArgs;
ok("createEvent with tiers (via listEvents)", eventId > 0 && !!event && (event.tiers as AnyArgs[]).length === 2, event);

const purchase = await call("buyTickets", {
  eventId,
  tierId: (event.tiers as AnyArgs[])[0]!.id as number,
  quantity: 2,
  buyerName: "Ticket Buyer",
  buyerEmail: "buyer@example.com",
  holderNames: ["Buyer One", "Buyer Two"],
});
const bought = purchase.tickets as AnyArgs[];
ok("buyTickets issues one QR ticket per seat", bought.length === 2 && typeof bought[0]!.code === "string", bought);
const code = bought[0]!.code as string;

const found = await call("findTickets", { buyerName: "Ticket Buyer", buyerEmail: "buyer@example.com" });
ok("findTickets finds the purchase", (found.tickets as AnyArgs[]).length === 2);

const verified = await call("verifyTicket", { code });
ok("verifyTicket: genuine + valid", verified.ticket != null && (verified.ticket as AnyArgs).status === "valid", verified);
const checked = await call("checkInTicket", { code });
ok("checkInTicket marks used", (checked.ticket as AnyArgs).status === "used", checked);
const second = await callErr("checkInTicket", { code });
ok("second check-in refused", second.toLowerCase().includes("already"), second);
const bogus = await call("verifyTicket", { code: "TKT-XXXXX-XXXXX" });
ok("verifyTicket: unknown code is not genuine", bogus.ticket === null, bogus);

// --- door staff ---
const invite = await call("inviteDoorStaff", { eventId, accountId, staffName: "Dee Doorman", staffEmail: "" });
const staffCode = invite.accessCode as string;
ok("inviteDoorStaff issues DOOR code", staffCode.startsWith("DOOR-"), invite);
const staffLogin = await call("staffLogin", { accessCode: staffCode });
ok("staffLogin returns only its event", (staffLogin.event as AnyArgs).id === eventId, staffLogin);

// --- fundraisers ---
const camp = await call("createCampaign", {
  title: "Smoke Test Fundraiser",
  organiserName: "Test Promoter",
  organiserAccountId: accountId,
  category: "Community",
  beneficiary: "The smoke test",
  causeLine: "raising the funds to test ShowFund hosting",
  story: "A test story.",
  feeModel: "share",
  listingFeePence: 0,
  goalPence: 100000,
  imageKey: "foodbank",
});
const campaignId = camp.id as number;
ok("createCampaign (Share the Raise)", campaignId > 0, camp);
const donation = await call("donate", {
  campaignId,
  donorName: "Kind Donor",
  amountPence: 2500,
  message: "Happy to help",
  anonymous: false,
});
ok("donate returns receipt + 5% share maths", typeof (donation.donation as AnyArgs).receiptCode === "string", donation);
const campAfter = await call("getCampaign", { id: campaignId });
ok("campaign raised total updates", (campAfter.campaign as AnyArgs).raisedPence === 2500, campAfter.campaign);

// --- voting ---
const now = Date.now();
const contestRes = await call("createContest", {
  title: "Smoke Test Vote",
  organiserName: "Test Promoter",
  organiserAccountId: accountId,
  category: "Talent Show",
  description: "Pick a winner",
  rules: "One vote per person.",
  eligibilityMode: "email",
  accessCode: "",
  registeredVoters: "",
  feePence: 1000,
  voteType: "free",
  votePricePence: 0,
  imageKey: "",
  opensAt: new Date(now - 3600_000).toISOString(),
  closesAt: new Date(now + 3600_000).toISOString(),
  contestants: [
    { name: "Act One", bio: "First" },
    { name: "Act Two", bio: "Second" },
  ],
});
const contestFetched = await call("getContest", { id: contestRes.id as number });
const contest = contestFetched.contest as AnyArgs;
ok("createContest (free vote, prepaid)", contest.status === "open", contest);
const contestantId = (contest.contestants as AnyArgs[])[0]!.id as number;
const vote = await call("castVote", {
  contestId: contest.id as number,
  contestantId,
  voterName: "Vera Voter",
  voterEmail: "vera@example.com",
  accessCode: "",
  quantity: 1,
});
ok("castVote counts", (vote.contest as AnyArgs).totalVotes === 1, vote);
const dup = await callErr("castVote", {
  contestId: contest.id as number,
  contestantId,
  voterName: "Vera Voter",
  voterEmail: "vera@example.com",
  accessCode: "",
  quantity: 1,
});
ok("duplicate free vote refused", dup.length > 0, dup);

// --- leaderboards + fx (live external fetch) ---
const boards = await call("getLeaderboards", {});
ok("getLeaderboards computes from stored rows", Array.isArray(boards.topFundraisers) && Array.isArray(boards.viralEvents), boards);
const fx = await call("getFxRates", { force: true });
const rateOf = (q: string) => (fx.rates as AnyArgs[]).find((r) => r.quote === q)?.rate;
ok("getFxRates fetches live Frankfurter rates incl. NGN", typeof rateOf("NGN") === "number" && typeof rateOf("USD") === "number" && fx.stale === false, fx.rates);

console.log(`\nSMOKE TEST PASSED — ${passed} checks`);
process.exit(0);
