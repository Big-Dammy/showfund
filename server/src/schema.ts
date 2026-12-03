// Postgres (Neon) Drizzle schema for Ticketzila — the standalone port of
// server/src/schema.ts from the Muse SQLite test build.
//
// Column-for-column translation of the verified SQLite schema, matching
// schema.sql in this folder (all 15 tables):
//   INTEGER PK AUTOINCREMENT -> bigint GENERATED ALWAYS AS IDENTITY
//   integer epoch-ms timestamps -> bigint, mapped to/from JS Date by the
//     timestampMs custom type so the action code keeps using Date objects
//     (.toISOString(), comparisons) exactly as it did on SQLite
//   integer 0/1 flags -> boolean
//   REAL -> double precision
//   text enums -> text with the same enum values (enforced by Zod in the
//     actions and by CHECK constraints in schema.sql)
// Money is integer pence (GBP) everywhere. Event date/time stays the
// promoter's local wall-clock date + time as plain text.

import { customType, doublePrecision, integer, pgTable, text, boolean, bigint } from "drizzle-orm/pg-core";

// Epoch-milliseconds stored as bigint, exposed to the app as a Date.
const timestampMs = customType<{ data: Date; driverData: number }>({
  dataType() {
    return "bigint";
  },
  toDriver(value: Date): number {
    return value.getTime();
  },
  fromDriver(value: unknown): Date {
    return new Date(Number(value));
  },
});

const id = () => bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity();
const createdAt = () =>
  timestampMs("created_at").notNull().$defaultFn(() => new Date());

export const accounts = pgTable("accounts", {
  id: id(),
  displayName: text("display_name").notNull(),
  email: text("email").notNull().unique(),
  role: text("role", { enum: ["promoter", "organiser"] }).notNull(),
  roles: text("roles").notNull().default(""),
  pinHash: text("pin_hash").notNull(),
  payoutDetails: text("payout_details").notNull().default(""),
  createdAt: createdAt(),
});

export const events = pgTable("events", {
  id: id(),
  title: text("title").notNull(),
  promoterName: text("promoter_name").notNull(),
  promoterAccountId: bigint("promoter_account_id", { mode: "number" }).references(() => accounts.id),
  promoted: boolean("promoted").notNull().default(false),
  viewCount: integer("view_count").notNull().default(0),
  listingType: text("listing_type", { enum: ["ticketed", "publicity"] })
    .notNull()
    .default("ticketed"),
  publicityFeePence: integer("publicity_fee_pence").notNull().default(0),
  publicityFeeStatus: text("publicity_fee_status", {
    enum: ["none", "paid"],
  })
    .notNull()
    .default("none"),
  category: text("category", {
    enum: ["Concerts", "Comedy", "Sports", "Community", "Theatre & Festivals"],
  }).notNull(),
  venue: text("venue").notNull(),
  city: text("city").notNull(),
  venueAddress: text("venue_address").notNull().default(""),
  latitude: doublePrecision("latitude"),
  longitude: doublePrecision("longitude"),
  eventDate: text("event_date").notNull(), // YYYY-MM-DD, promoter-local
  eventTime: text("event_time").notNull(), // HH:MM, promoter-local
  description: text("description").notNull().default(""),
  imageKey: text("image_key").notNull().default(""),
  endedAt: timestampMs("ended_at"),
  createdAt: createdAt(),
});

export const ticketTiers = pgTable("ticket_tiers", {
  id: id(),
  eventId: bigint("event_id", { mode: "number" })
    .notNull()
    .references(() => events.id),
  name: text("name").notNull(),
  pricePence: integer("price_pence").notNull(),
  quantity: integer("quantity").notNull(),
});

export const ticketOrders = pgTable("ticket_orders", {
  id: id(),
  eventId: bigint("event_id", { mode: "number" })
    .notNull()
    .references(() => events.id),
  buyerName: text("buyer_name").notNull(),
  buyerEmail: text("buyer_email").notNull().default(""),
  status: text("status", { enum: ["paid", "refunded"] })
    .notNull()
    .default("paid"),
  totalPence: integer("total_pence").notNull(),
  createdAt: createdAt(),
});

export const tickets = pgTable("tickets", {
  id: id(),
  orderId: bigint("order_id", { mode: "number" })
    .notNull()
    .references(() => ticketOrders.id),
  eventId: bigint("event_id", { mode: "number" })
    .notNull()
    .references(() => events.id),
  tierId: bigint("tier_id", { mode: "number" })
    .notNull()
    .references(() => ticketTiers.id),
  code: text("code").notNull().unique(),
  holderName: text("holder_name").notNull(),
  status: text("status", { enum: ["valid", "used", "void"] })
    .notNull()
    .default("valid"),
  reminderSet: boolean("reminder_set").notNull().default(false),
  walletAddedAt: timestampMs("wallet_added_at"),
  checkedInAt: timestampMs("checked_in_at"),
  createdAt: createdAt(),
});

export const eventStaff = pgTable("event_staff", {
  id: id(),
  eventId: bigint("event_id", { mode: "number" })
    .notNull()
    .references(() => events.id),
  staffName: text("staff_name").notNull(),
  staffEmail: text("staff_email").notNull().default(""),
  accessCode: text("access_code").notNull().unique(),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
});

export const campaigns = pgTable("campaigns", {
  id: id(),
  title: text("title").notNull(),
  organiserName: text("organiser_name").notNull(),
  organiserAccountId: bigint("organiser_account_id", { mode: "number" }).references(
    () => accounts.id,
  ),
  category: text("category", {
    enum: [
      "Medical & Health",
      "Community",
      "Education",
      "Emergency Relief",
      "Animals",
      "Other Causes",
    ],
  }).notNull(),
  beneficiary: text("beneficiary").notNull(),
  causeLine: text("cause_line").notNull(),
  story: text("story").notNull().default(""),
  feeModel: text("fee_model", { enum: ["share", "prepaid"] })
    .notNull()
    .default("share"),
  listingFeePence: integer("listing_fee_pence").notNull().default(0),
  listingFeeStatus: text("listing_fee_status", {
    enum: ["none", "paid"],
  })
    .notNull()
    .default("none"),
  goalPence: integer("goal_pence").notNull(),
  imageKey: text("image_key").notNull().default(""),
  endedAt: timestampMs("ended_at"),
  createdAt: createdAt(),
});

export const donations = pgTable("donations", {
  id: id(),
  campaignId: bigint("campaign_id", { mode: "number" })
    .notNull()
    .references(() => campaigns.id),
  donorName: text("donor_name").notNull(),
  amountPence: integer("amount_pence").notNull(),
  message: text("message").notNull().default(""),
  anonymous: boolean("anonymous").notNull().default(false),
  receiptCode: text("receipt_code").notNull().unique(),
  createdAt: createdAt(),
});

// Cached snapshot of GBP exchange rates (base GBP, one row per quote
// currency), refreshed from the Frankfurter API whenever it is more than
// 60 seconds old so the converter tracks market moves near-live.
export const fxRates = pgTable("fx_rates", {
  id: id(),
  quote: text("quote").notNull(),
  rate: doublePrecision("rate").notNull(),
  sourceDate: text("source_date").notNull().default(""),
  asOf: timestampMs("as_of").notNull().$defaultFn(() => new Date()),
});

// Cached weather forecast for one city + event date (see schema.sql).
// days_json is the JSON-encoded array of { date, condition, highC, lowC,
// precipChancePct } rows; fetched_at is when the provider last answered.
export const weatherCache = pgTable("weather_cache", {
  id: id(),
  cityKey: text("city_key").notNull(),
  eventDate: text("event_date").notNull(),
  locationName: text("location_name").notNull().default(""),
  country: text("country").notNull().default(""),
  source: text("source").notNull().default(""),
  daysJson: text("days_json").notNull().default("[]"),
  fetchedAt: timestampMs("fetched_at").notNull().$defaultFn(() => new Date()),
  createdAt: createdAt(),
});

export const contests = pgTable("contests", {
  id: id(),
  title: text("title").notNull(),
  organiserName: text("organiser_name").notNull(),
  organiserAccountId: bigint("organiser_account_id", { mode: "number" }).references(
    () => accounts.id,
  ),
  category: text("category", {
    enum: [
      "Talent Show",
      "Music & Arts",
      "Community Award",
      "School & Youth",
      "Pageant",
      "Business & Startups",
      "Sports",
      "Election-style",
      "Other Votes",
    ],
  }).notNull(),
  description: text("description").notNull().default(""),
  rules: text("rules").notNull().default(""),
  eligibilityMode: text("eligibility_mode", {
    enum: ["open", "email", "access_code", "registered"],
  })
    .notNull()
    .default("email"),
  accessCode: text("access_code").notNull().default(""),
  registeredVoters: text("registered_voters").notNull().default(""),
  feePence: integer("fee_pence").notNull().default(0),
  feeStatus: text("fee_status", { enum: ["none", "paid"] })
    .notNull()
    .default("none"),
  voteType: text("vote_type", { enum: ["free", "paid"] })
    .notNull()
    .default("free"),
  votePricePence: integer("vote_price_pence").notNull().default(0),
  imageKey: text("image_key").notNull().default(""),
  opensAt: timestampMs("opens_at").notNull(),
  closesAt: timestampMs("closes_at").notNull(),
  closedEarlyAt: timestampMs("closed_early_at"),
  createdAt: createdAt(),
});

export const contestants = pgTable("contestants", {
  id: id(),
  contestId: bigint("contest_id", { mode: "number" })
    .notNull()
    .references(() => contests.id),
  name: text("name").notNull(),
  bio: text("bio").notNull().default(""),
  sortOrder: integer("sort_order").notNull().default(0),
});

export const votes = pgTable("votes", {
  id: id(),
  contestId: bigint("contest_id", { mode: "number" })
    .notNull()
    .references(() => contests.id),
  contestantId: bigint("contestant_id", { mode: "number" })
    .notNull()
    .references(() => contestants.id),
  voterName: text("voter_name").notNull(),
  voterEmail: text("voter_email").notNull().default(""),
  createdAt: createdAt(),
});

// One row per email verification code sent to a voter. A code proves the
// voter controls the email address before their vote is counted: codes
// are single-use, expire after 10 minutes, and only the scrypt hash is
// stored — never the code itself. A row is tied to one contest + one
// email, so a code cannot be reused for another contest or voter.
export const voteVerifications = pgTable("vote_verifications", {
  id: id(),
  contestId: bigint("contest_id", { mode: "number" })
    .notNull()
    .references(() => contests.id),
  voterEmail: text("voter_email").notNull(),
  codeHash: text("code_hash").notNull(),
  expiresAt: timestampMs("expires_at").notNull(),
  attempts: integer("attempts").notNull().default(0),
  usedAt: timestampMs("used_at"),
  createdAt: createdAt(),
});

export const campaignUpdates = pgTable("campaign_updates", {
  id: id(),
  campaignId: bigint("campaign_id", { mode: "number" })
    .notNull()
    .references(() => campaigns.id),
  title: text("title").notNull(),
  body: text("body").notNull(),
  createdAt: createdAt(),
});
