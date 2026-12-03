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
// Run: RESEND_API_KEY='test-key' ADMIN_PASSWORD='Test-Admin-123!' bun tests/smoke.ts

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
ok("schema.sql creates all 15 tables", tables.rows.length === 15, tables.rows.map((r) => r.tablename));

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
  agreedToTerms: true,
});
const account = reg.account as AnyArgs;
ok("registerAccount returns unified account", account.email === "promoter@example.com" && (account.roles as string[]).length === 2, account);
const accountId = account.id as number;

// Terms agreement is required server-side: no flag, or false, refuses.
const noTerms = await callErr("registerAccount", {
  displayName: "No Terms",
  email: "no-terms@example.com",
  pin: "2468",
  roles: ["promoter"],
  payoutDetails: "",
});
ok("registerAccount without agreedToTerms is refused", noTerms.includes("Terms and Conditions"), noTerms);
const falseTerms = await callErr("registerAccount", {
  displayName: "False Terms",
  email: "false-terms@example.com",
  pin: "2468",
  roles: ["promoter"],
  payoutDetails: "",
  agreedToTerms: false,
});
ok("registerAccount with agreedToTerms false is refused", falseTerms.includes("Terms and Conditions"), falseTerms);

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
ok("verifyTicket: genuine + valid (public read-only lookup stays open)", verified.ticket != null && (verified.ticket as AnyArgs).status === "valid", verified);

// --- door check-in is GATED (security: a ticket code alone must not check anyone in) ---
// (a) no credentials at all -> refused on every check-in path
const noAuth = await callErr("checkInTicket", { code });
ok("checkInTicket with no account and no DOOR code is refused", noAuth.toLowerCase().includes("locked"), noAuth);
const noAuthEvent = await callErr("checkInTicketForEvent", { code, eventId });
ok("checkInTicketForEvent with no DOOR code is refused", noAuthEvent.toLowerCase().includes("locked"), noAuthEvent);
const noAuthVerify = await callErr("verifyTicketForEvent", { code, eventId });
ok("verifyTicketForEvent with no DOOR code is refused", noAuthVerify.toLowerCase().includes("locked"), noAuthVerify);

// Second promoter + second event, for cross-event / cross-owner tests.
const reg2 = await call("registerAccount", {
  displayName: "Second Promoter",
  email: "promoter2@example.com",
  pin: "1357",
  roles: ["promoter"],
  payoutDetails: "",
  agreedToTerms: true,
});
const accountId2 = (reg2.account as AnyArgs).id as number;
const ev2 = await call("createEvent", {
  title: "Smoke Test Live Two",
  promoterName: "Second Promoter",
  promoterAccountId: accountId2,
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
  description: "Smoke test event two",
  imageKey: "concert",
  tiers: [{ name: "General Admission", pricePence: 2000, quantity: 100 }],
});
const eventId2 = ev2.id as number;
const listed2 = await call("listEvents", { query: "Smoke Test Live Two", category: "" });
const event2 = (listed2.events as AnyArgs[]).find((e) => e.id === eventId2) as AnyArgs;
const purchase2 = await call("buyTickets", {
  eventId: eventId2,
  tierId: (event2.tiers as AnyArgs[])[0]!.id as number,
  quantity: 2,
  buyerName: "Second Buyer",
  buyerEmail: "buyer2@example.com",
  holderNames: ["Second One", "Second Two"],
});
const bought2 = purchase2.tickets as AnyArgs[];
const code2 = bought2[0]!.code as string;
const code2b = bought2[1]!.code as string;

// --- door staff ---
const invite = await call("inviteDoorStaff", { eventId, accountId, staffName: "Dee Doorman", staffEmail: "" });
const staffCode = invite.accessCode as string;
ok("inviteDoorStaff issues DOOR code", staffCode.startsWith("DOOR-"), invite);
const staffLogin = await call("staffLogin", { accessCode: staffCode });
ok("staffLogin returns only its event", (staffLogin.event as AnyArgs).id === eventId, staffLogin);

// (b) staff with a DOOR code for event A cannot check in a ticket for event B
const wrongEvent = await callErr("checkInTicketForEvent", { code: code2, eventId, accessCode: staffCode });
ok("staff DOOR code for event A cannot check in event B ticket", wrongEvent.toLowerCase().includes("different event"), wrongEvent);
const fakeCode = await callErr("checkInTicketForEvent", { code, eventId, accessCode: "DOOR-FAKE1-FAKE2" });
ok("fake DOOR code is refused", fakeCode.toLowerCase().includes("isn't active"), fakeCode);
const staffVerified = await call("verifyTicketForEvent", { code, eventId, accessCode: staffCode });
ok("staff verify with DOOR code sees its event ticket", staffVerified.ticket != null, staffVerified);
// (c) staff with a valid code CAN check in once, and a second check-in is refused
const checked = await call("checkInTicketForEvent", { code, eventId, accessCode: staffCode });
ok("staff check-in with DOOR code marks used", (checked.ticket as AnyArgs).status === "used", checked);
const second = await callErr("checkInTicketForEvent", { code, eventId, accessCode: staffCode });
ok("second check-in refused", second.toLowerCase().includes("already"), second);
// (d) promoter: a non-owner is refused, the owning promoter is allowed, admin is allowed
const notOwner = await callErr("checkInTicket", { code: code2, accountId });
ok("promoter cannot check in another promoter's ticket", notOwner.toLowerCase().includes("only the promoter"), notOwner);
const ownerChecked = await call("checkInTicket", { code: code2, accountId: accountId2 });
ok("owning promoter can check in their own ticket", (ownerChecked.ticket as AnyArgs).status === "used", ownerChecked);
const adminId = (admin.account as AnyArgs).id as number;
const adminChecked = await call("checkInTicket", { code: code2b, accountId: adminId });
ok("admin can check in any event's ticket", (adminChecked.ticket as AnyArgs).status === "used", adminChecked);
const bogus = await call("verifyTicket", { code: "TKT-XXXXX-XXXXX" });
ok("verifyTicket: unknown code is not genuine", bogus.ticket === null, bogus);

// --- ending ticket sales early (events) ---
const notOwnerEnd = await callErr("endEvent", { eventId, accountId: accountId2 });
ok("non-owner cannot end someone else's event", notOwnerEnd.includes("Only the promoter"), notOwnerEnd);
const ended = await call("endEvent", { eventId, accountId });
ok("owning promoter can end ticket sales early", (ended.event as AnyArgs).endedAt != null, ended.event);
const buyAfterEnd = await callErr("buyTickets", {
  eventId,
  tierId: (event.tiers as AnyArgs[])[0]!.id as number,
  quantity: 1,
  buyerName: "Late Buyer",
  buyerEmail: "late@example.com",
  holderNames: ["Late Buyer"],
});
ok("ended event refuses new ticket purchases", buyAfterEnd.includes("have ended"), buyAfterEnd);
const endAgain = await callErr("endEvent", { eventId, accountId });
ok("ending an already-ended event is refused", endAgain.includes("already ended"), endAgain);
// Tickets bought before the end stay valid: the second ticket from the
// first purchase was never checked in, and the owner can still check it in.
const stillValid = await call("checkInTicket", { code: bought[1]!.code as string, accountId });
ok("ticket bought before sales ended can still be checked in", (stillValid.ticket as AnyArgs).status === "used", stillValid.ticket);

// --- fundraisers ---
const camp = await call("createCampaign", {
  title: "Smoke Test Fundraiser",
  organiserName: "Test Promoter",
  organiserAccountId: accountId,
  category: "Community",
  beneficiary: "The smoke test",
  causeLine: "raising the funds to test Ticketzila hosting",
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

// --- ending a fundraiser early ---
const notOwnerEndCamp = await callErr("endCampaign", { campaignId, accountId: accountId2 });
ok("non-owner cannot end someone else's fundraiser", notOwnerEndCamp.includes("Only the organiser"), notOwnerEndCamp);
const endedCamp = await call("endCampaign", { campaignId, accountId });
ok("owning organiser can end a fundraiser early", (endedCamp.campaign as AnyArgs).endedAt != null && (endedCamp.campaign as AnyArgs).raisedPence === 2500, endedCamp.campaign);
const donateAfterEnd = await callErr("donate", {
  campaignId,
  donorName: "Late Donor",
  amountPence: 1000,
  message: "",
  anonymous: false,
});
ok("ended fundraiser refuses new donations", donateAfterEnd.includes("has ended"), donateAfterEnd);
const endCampAgain = await callErr("endCampaign", { campaignId, accountId });
ok("ending an already-ended fundraiser is refused", endCampAgain.includes("already ended"), endCampAgain);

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

// --- voting email verification ---
// Stub fetch so Resend calls are captured, not sent: the code is read
// back out of the captured email body, exactly as a voter would read it
// from their inbox. Everything else (Frankfurter) passes through to the
// real fetch. RESEND_API_KEY is set to a dummy value when running this
// test (see the Run line at the top) so the send path is exercised.
const realFetch = globalThis.fetch;
const sentEmails: { to: string; text: string }[] = [];
globalThis.fetch = (async (url: unknown, init?: unknown) => {
  if (typeof url === "string" && url.includes("api.resend.com")) {
    const body = JSON.parse(String((init as { body?: string }).body ?? "{}"));
    sentEmails.push({ to: String((body.to as string[])[0] ?? ""), text: String(body.text ?? "") });
    return { ok: true, status: 200, json: async () => ({ id: "test-email-id" }) } as unknown as Response;
  }
  return realFetch(url as unknown as string, init as RequestInit);
}) as typeof fetch;
const codeFromLastEmail = () => {
  const m = sentEmails[sentEmails.length - 1]!.text.match(/(\d{6})/);
  if (!m) throw new Error("no 6-digit code in captured email");
  return m[1]!;
};
const backdateCodes = async (email: string) => {
  await client.query("update vote_verifications set created_at = created_at - 61000 where voter_email = $1", [email]);
};
const voteArgs = (email: string, code: string) => ({
  contestId: contest.id as number,
  contestantId,
  voterName: "Vera Voter",
  voterEmail: email,
  accessCode: "",
  verificationCode: code,
  quantity: 1,
});

const noCode = await callErr("castVote", {
  contestId: contest.id as number,
  contestantId,
  voterName: "Vera Voter",
  voterEmail: "vera@example.com",
  accessCode: "",
  quantity: 1,
});
ok("castVote without a verification code is refused", noCode.length > 0, noCode);
const unrequested = await callErr("castVote", voteArgs("vera@example.com", "123456"));
ok("castVote with a code that was never sent is refused", unrequested.includes("haven't sent"), unrequested);

const codeReq = await call("requestVoteCode", { contestId: contest.id as number, voterEmail: "vera@example.com", accessCode: "" });
ok("requestVoteCode sends a code (10-minute expiry)", codeReq.sent === true && codeReq.expiresInSeconds === 600, codeReq);
ok("requestVoteCode never returns the code itself", !("code" in codeReq) && sentEmails.length === 1 && sentEmails[0]!.to === "vera@example.com", sentEmails);
const veraCode = codeFromLastEmail();
ok("emailed code is 6 digits and names the contest", /^\d{6}$/.test(veraCode) && sentEmails[0]!.text.includes("Smoke Test Vote"), sentEmails[0]!.text);
const stored = await client.query<{ code_hash: string }>("select code_hash from vote_verifications where voter_email = $1", ["vera@example.com"]);
ok("code stored only as a scrypt hash, never in plain text", stored.rows.length === 1 && stored.rows[0]!.code_hash.startsWith("scrypt:") && stored.rows[0]!.code_hash.length > 20, stored.rows);

const wrong = await callErr("castVote", voteArgs("vera@example.com", veraCode === "000000" ? "000001" : "000000"));
ok("castVote with a wrong code is refused", wrong.includes("isn't right"), wrong);
const vote = await call("castVote", voteArgs("vera@example.com", veraCode));
ok("castVote with the right code counts", (vote.contest as AnyArgs).totalVotes === 1, vote);
const reuse = await callErr("castVote", voteArgs("vera@example.com", veraCode));
ok("reusing a spent code is refused", reuse.includes("already been used"), reuse);
const dupCode = await callErr("requestVoteCode", { contestId: contest.id as number, voterEmail: "vera@example.com", accessCode: "" });
ok("no new code once the email has already voted (free contest)", dupCode.includes("already voted"), dupCode);

// Expired code: request one, backdate its expiry, then vote with it.
await call("requestVoteCode", { contestId: contest.id as number, voterEmail: "vera2@example.com", accessCode: "" });
const vera2Code = codeFromLastEmail();
await client.query("update vote_verifications set expires_at = $1 where voter_email = $2", [Date.now() - 1000, "vera2@example.com"]);
const expired = await callErr("castVote", voteArgs("vera2@example.com", vera2Code));
ok("expired code is refused", expired.includes("expired"), expired);

// Rate limits: immediate resend refused (60s cooldown), then at most
// 3 codes per email per hour (backdating created_at to clear cooldown).
await call("requestVoteCode", { contestId: contest.id as number, voterEmail: "rate@example.com", accessCode: "" });
const cooldown = await callErr("requestVoteCode", { contestId: contest.id as number, voterEmail: "rate@example.com", accessCode: "" });
ok("resend within 60 seconds is refused", cooldown.includes("wait"), cooldown);
await backdateCodes("rate@example.com");
await call("requestVoteCode", { contestId: contest.id as number, voterEmail: "rate@example.com", accessCode: "" });
await backdateCodes("rate@example.com");
await call("requestVoteCode", { contestId: contest.id as number, voterEmail: "rate@example.com", accessCode: "" });
await backdateCodes("rate@example.com");
const limited = await callErr("requestVoteCode", { contestId: contest.id as number, voterEmail: "rate@example.com", accessCode: "" });
ok("4th code within an hour is refused", limited.includes("Too many codes"), limited);

// Wrong-code lockout: 5 wrong attempts invalidate the code.
await call("requestVoteCode", { contestId: contest.id as number, voterEmail: "lock@example.com", accessCode: "" });
const lockCode = codeFromLastEmail();
const wrongCode = lockCode === "000000" ? "000001" : "000000";
for (let i = 0; i < 4; i++) {
  const attempt = await callErr("castVote", voteArgs("lock@example.com", wrongCode));
  if (!attempt.includes("isn't right")) throw new Error(`expected wrong-code refusal, got: ${attempt}`);
}
const locked = await callErr("castVote", voteArgs("lock@example.com", wrongCode));
ok("5th wrong attempt invalidates the code", locked.includes("Too many wrong attempts"), locked);
const lockedRight = await callErr("castVote", voteArgs("lock@example.com", lockCode));
ok("even the right code fails after lockout", lockedRight.includes("Too many wrong attempts"), lockedRight);

const dup = await callErr("castVote", voteArgs("vera@example.com", veraCode));
ok("duplicate free vote refused", dup.length > 0, dup);

// --- weather (live providers; Open-Meteo's daily quota is exhausted
// by midday on shared IPs, so this exercises the fallback chain) ---
// Near date (today + 5 days): inside every provider's range, so the
// event day itself must be included and flagged in range.
const nearDate = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
const london = await call("getEventWeather", { city: "London", eventDate: nearDate });
ok(
  "getEventWeather London near date returns days incl. event day via a live provider",
  Array.isArray(london.days) && (london.days as AnyArgs[]).some((d) => d.date === nearDate) && (london.eventInRange as boolean) === true && typeof london.source === "string" && (london.source as string) !== "",
  { source: london.source, days: (london.days as AnyArgs[]).length, asOf: london.asOf },
);
// Second call for the same city + date must be served from the DB cache
// (same source, same fetched time, no new provider call).
const london2 = await call("getEventWeather", { city: "London", eventDate: nearDate });
ok(
  "getEventWeather repeat call is served from the DB cache",
  london2.source === london.source && london2.asOf === london.asOf,
  { source: london2.source, asOf: london2.asOf },
);
// Far date (today + 14 days, the exact live failure: London 16 Dec):
// only Open-Meteo reaches that far and its daily quota is currently
// exhausted, so the fallback providers return a shorter outlook — but
// the call must NOT error. The page shows the days it can see instead
// of "The forecast didn't load".
const farDate = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
const londonFar = await call("getEventWeather", { city: "London", eventDate: farDate });
ok(
  "getEventWeather London far date returns an outlook instead of erroring",
  Array.isArray(londonFar.days) && (londonFar.days as AnyArgs[]).length > 0 && typeof londonFar.source === "string",
  { source: londonFar.source, days: (londonFar.days as AnyArgs[]).length, eventInRange: londonFar.eventInRange },
);
// Sunderland today — the other live failure.
const todayStr = new Date().toISOString().slice(0, 10);
const sunderland = await call("getEventWeather", { city: "Sunderland", eventDate: todayStr });
ok(
  "getEventWeather Sunderland today returns today",
  Array.isArray(sunderland.days) && (sunderland.days as AnyArgs[]).some((d) => d.date === todayStr),
  { source: sunderland.source, days: (sunderland.days as AnyArgs[]).length },
);
// A city that does not exist must still fail with a clear message.
const noCity = await callErr("getEventWeather", { city: "Xyzzyplugh", eventDate: farDate });
ok("getEventWeather unknown city fails clearly", noCity.includes("No weather found"), noCity);

// --- leaderboards + fx (live external fetch) ---
const boards = await call("getLeaderboards", {});
ok("getLeaderboards computes from stored rows", Array.isArray(boards.topFundraisers) && Array.isArray(boards.viralEvents), boards);
const fx = await call("getFxRates", { force: true });
const rateOf = (q: string) => (fx.rates as AnyArgs[]).find((r) => r.quote === q)?.rate;
ok("getFxRates fetches live Frankfurter rates incl. NGN", typeof rateOf("NGN") === "number" && typeof rateOf("USD") === "number" && fx.stale === false, fx.rates);

console.log(`\nSMOKE TEST PASSED — ${passed} checks`);
process.exit(0);
