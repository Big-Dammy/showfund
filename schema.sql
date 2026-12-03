-- ShowFund — Postgres schema for Neon
-- Translated from the verified SQLite schema (artifact inspection
-- 48c9817c-b9db-4034-a084-005ed737fac6, 2 Dec 2026).
-- SQLite -> Postgres translation:
--   INTEGER PK AUTOINCREMENT -> GENERATED ALWAYS AS IDENTITY (bigint)
--   integer epoch-ms timestamps -> bigint (ms semantics kept)
--   integer 0/1 flags -> boolean
--   REAL -> double precision
--   text enums -> CHECK constraints (kept as TEXT for portability)
--   event_date / event_time stay wall-clock TEXT (YYYY-MM-DD / HH:MM)
-- Money is integer pence (GBP) everywhere.
--
-- DECISIONS TAKEN IN THE PORT (2 Dec 2026 — the SQLite schema states no
-- ON DELETE/UPDATE actions, so these were chosen and are now live in the
-- standalone package, app/ in this folder):
--   FKs below use ON DELETE CASCADE for child rows owned by a parent
--   (tiers/orders/tickets/staff, donations/updates, contestants/votes)
--   and ON DELETE SET NULL for the nullable account-owner FKs.
--   PIN hashes are NOT migrated: the hosted database starts empty, the
--   old FNV-style hashes are never converted, and the standalone server
--   hashes PINs with scrypt (salted by the AUTH_SALT env var).
--   The admin credential is NOT carried over either: it comes from the
--   ADMIN_PASSWORD env secret and only its scrypt hash is stored.

CREATE TABLE accounts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  display_name text NOT NULL,
  email text NOT NULL UNIQUE,
  role text NOT NULL CHECK (role IN ('promoter', 'organiser')),
  roles text NOT NULL DEFAULT '',
  pin_hash text NOT NULL,
  payout_details text NOT NULL DEFAULT '',
  created_at bigint NOT NULL
);

CREATE TABLE events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title text,
  promoter_name text,
  promoter_account_id bigint REFERENCES accounts(id) ON DELETE SET NULL,
  promoted boolean NOT NULL DEFAULT false,
  view_count integer NOT NULL DEFAULT 0,
  listing_type text NOT NULL DEFAULT 'ticketed' CHECK (listing_type IN ('ticketed', 'publicity')),
  publicity_fee_pence integer NOT NULL DEFAULT 0,
  publicity_fee_status text NOT NULL DEFAULT 'none' CHECK (publicity_fee_status IN ('none', 'paid')),
  category text NOT NULL CHECK (category IN ('Concerts', 'Comedy', 'Sports', 'Community', 'Theatre & Festivals')),
  venue text,
  city text,
  venue_address text NOT NULL DEFAULT '',
  latitude double precision,
  longitude double precision,
  event_date text NOT NULL,
  event_time text NOT NULL,
  description text DEFAULT '',
  image_key text DEFAULT '',
  ended_at bigint,
  created_at bigint NOT NULL
);

CREATE TABLE ticket_tiers (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name text NOT NULL,
  price_pence integer NOT NULL,
  quantity integer NOT NULL
);

CREATE TABLE ticket_orders (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  buyer_name text NOT NULL,
  buyer_email text DEFAULT '',
  status text NOT NULL DEFAULT 'paid' CHECK (status IN ('paid', 'refunded')),
  total_pence integer NOT NULL,
  created_at bigint NOT NULL
);

CREATE TABLE tickets (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id bigint NOT NULL REFERENCES ticket_orders(id) ON DELETE CASCADE,
  event_id bigint NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  tier_id bigint NOT NULL REFERENCES ticket_tiers(id) ON DELETE CASCADE,
  code text NOT NULL UNIQUE,
  holder_name text NOT NULL,
  status text NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'used', 'void')),
  reminder_set boolean NOT NULL DEFAULT false,
  wallet_added_at bigint,
  checked_in_at bigint,
  created_at bigint NOT NULL
);

CREATE TABLE event_staff (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  staff_name text NOT NULL,
  staff_email text DEFAULT '',
  access_code text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true,
  created_at bigint NOT NULL
);

CREATE TABLE campaigns (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title text,
  organiser_name text,
  organiser_account_id bigint REFERENCES accounts(id) ON DELETE SET NULL,
  category text NOT NULL CHECK (category IN ('Medical & Health', 'Community', 'Education', 'Emergency Relief', 'Animals', 'Other Causes')),
  beneficiary text,
  cause_line text,
  story text DEFAULT '',
  fee_model text NOT NULL DEFAULT 'share' CHECK (fee_model IN ('share', 'prepaid')),
  listing_fee_pence integer NOT NULL DEFAULT 0,
  listing_fee_status text NOT NULL DEFAULT 'none' CHECK (listing_fee_status IN ('none', 'paid')),
  goal_pence integer NOT NULL,
  image_key text DEFAULT '',
  ended_at bigint,
  created_at bigint NOT NULL
);

CREATE TABLE donations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id bigint NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  donor_name text,
  amount_pence integer NOT NULL,
  message text DEFAULT '',
  anonymous boolean NOT NULL DEFAULT false,
  receipt_code text NOT NULL UNIQUE,
  created_at bigint NOT NULL
);

CREATE TABLE campaign_updates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id bigint NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  title text,
  body text,
  created_at bigint NOT NULL
);

CREATE TABLE fx_rates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  quote text NOT NULL,
  rate double precision NOT NULL,
  source_date text DEFAULT '',
  as_of bigint NOT NULL
);

CREATE TABLE contests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title text,
  organiser_name text,
  organiser_account_id bigint REFERENCES accounts(id) ON DELETE SET NULL,
  category text NOT NULL CHECK (category IN ('Talent Show', 'Music & Arts', 'Community Award', 'School & Youth', 'Pageant', 'Business & Startups', 'Sports', 'Election-style', 'Other Votes')),
  description text DEFAULT '',
  rules text DEFAULT '',
  eligibility_mode text NOT NULL DEFAULT 'email' CHECK (eligibility_mode IN ('open', 'email', 'access_code', 'registered')),
  access_code text DEFAULT '',
  registered_voters text DEFAULT '',
  fee_pence integer DEFAULT 0,
  fee_status text DEFAULT 'none' CHECK (fee_status IN ('none', 'paid')),
  vote_type text DEFAULT 'free' CHECK (vote_type IN ('free', 'paid')),
  vote_price_pence integer DEFAULT 0,
  image_key text DEFAULT '',
  opens_at bigint NOT NULL,
  closes_at bigint NOT NULL,
  closed_early_at bigint,
  created_at bigint NOT NULL
);

CREATE TABLE contestants (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contest_id bigint NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  name text,
  bio text DEFAULT '',
  sort_order integer DEFAULT 0
);

CREATE TABLE votes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contest_id bigint NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  contestant_id bigint NOT NULL REFERENCES contestants(id) ON DELETE CASCADE,
  voter_name text,
  voter_email text DEFAULT '',
  created_at bigint NOT NULL
);

-- One row per verification code emailed to a voter. A code proves the
-- voter controls the email address before their vote is counted: codes
-- are single-use, expire after 10 minutes, and only the scrypt hash is
-- stored — never the code itself. A row is tied to one contest + one
-- email, so a code cannot be reused for another contest or voter.
CREATE TABLE vote_verifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contest_id bigint NOT NULL REFERENCES contests(id) ON DELETE CASCADE,
  voter_email text NOT NULL,
  code_hash text NOT NULL,
  expires_at bigint NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  used_at bigint,
  created_at bigint NOT NULL
);

CREATE INDEX idx_vote_verifications_contest_email ON vote_verifications(contest_id, voter_email);

-- Cached weather forecasts, one row per city + event date. Open-Meteo's
-- free tier is 10,000 requests/day PER IP, and Render's outbound IPs are
-- shared across thousands of services — so the daily quota is regularly
-- exhausted by midday (429, Retry-After in hours), and the in-memory
-- cache died on every Render sleep/restart. A DB cache means one
-- successful fetch serves the page for hours even while the provider is
-- rate-limited, and it survives restarts. Rows are replaced on each
-- successful fetch; fresh = under 6 hours old (forecasts only update
-- every few hours anyway). Stale rows are kept as a last resort and
-- served with their original fetched time, so the page never blanks.
CREATE TABLE weather_cache (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  city_key text NOT NULL,
  event_date text NOT NULL,
  location_name text NOT NULL DEFAULT '',
  country text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT '',
  days_json text NOT NULL DEFAULT '[]',
  fetched_at bigint NOT NULL,
  created_at bigint NOT NULL
);

CREATE INDEX idx_weather_cache_city_date ON weather_cache(city_key, event_date);

-- Indexes: uniques above are indexed automatically. Add lookups the app
-- relies on (ticket code is UNIQUE; add the rest for list/dashboard queries).
CREATE INDEX idx_events_promoter ON events(promoter_account_id);
CREATE INDEX idx_tickets_event ON tickets(event_id);
CREATE INDEX idx_tickets_order ON tickets(order_id);
CREATE INDEX idx_donations_campaign ON donations(campaign_id);
CREATE INDEX idx_votes_contest ON votes(contest_id);
CREATE INDEX idx_votes_contestant ON votes(contestant_id);
CREATE INDEX idx_contestants_contest ON contestants(contest_id);
