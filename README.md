# ShowFund — standalone deployment package

This folder is the portable, deployable copy of ShowFund, ported from the
Muse test build (SQLite + Hatch space SDK) to run anywhere Bun runs,
backed by Postgres. The Muse artifact is unchanged and remains the place
where new features are built and tested first; this package is what gets
pushed to GitHub and deployed to Render + Neon. See `../README.md` for
the full hosting plan, costs and step-by-step deployment, and
`../env-vars.md` for the environment variables.

## What the port changed (and only this)

- **Database**: SQLite → Postgres (Neon). `server/src/schema.ts` is the
  Drizzle pg-core translation of the Muse schema, column-for-column
  identical to `../schema.sql` (all 14 tables). Epoch-ms timestamps stay
  bigint in the database and are mapped to JS `Date` by a custom column
  type, and 0/1 flags became booleans, so the action logic is unchanged
  apart from the flag comparisons themselves.
- **Server plumbing**: the Hatch SDK is replaced by three small files —
  `server/src/runtime.ts` (`defineAction` + `ctx` types), `server/src/db.ts`
  (Neon connection from `DATABASE_URL`) and `server/src/index.ts`
  (Bun.serve: static client + POST /actions with the same {action, args}
  protocol, Zod request/response validation, same error messages).
- **Client plumbing**: `client/src/api.ts` is a plain fetch RPC proxy with
  the same types; `main.tsx` uses a plain React Query client; the SDK's
  `actionFields` macro is replaced by `scripts/gen-fields.ts`, which
  generates `client/src/fields.generated.ts` from the same action schemas;
  `SafeAreaTopScrim` is reimplemented in `client/src/standalone-ui.tsx`.
  No page, layout, wording or feature changed.
- **Credentials**: the admin password is read from the `ADMIN_PASSWORD`
  env secret — the Muse test-build password is NOT carried over — and
  PINs/passwords are hashed with scrypt (salted with `AUTH_SALT`) instead
  of the test build's FNV-style hash. The hosted database starts empty,
  so no old PIN hashes need migrating; everyone registers fresh.
- **Checkout stays demo-only**: card details are still validated in the
  browser only and never reach the server; no payment provider is
  connected.

All 42 server actions are present and behave as in the Muse build.

## Run it

```sh
bun install
bun run build        # generates fields, compiles CSS, bundles the client
bun run start        # serves client/dist + POST /actions on $PORT (3000)
```

Needs `DATABASE_URL`, `ADMIN_PASSWORD` and `AUTH_SALT` in the environment
(see `.env.example`). Create the tables first by running `../schema.sql`
against the Neon database (Neon SQL editor or `psql "$DATABASE_URL" -f ../schema.sql`).

## Verify

```sh
bun run typecheck    # client + server, strict
ADMIN_PASSWORD='Test-Admin-123!' bun tests/smoke.ts
```

The smoke test runs `../schema.sql` on an in-process Postgres (PGlite)
and drives the real action handlers through register → admin login →
event → ticket purchase → door check-in (incl. double-scan refusal) →
door staff → fundraiser + donation → voting + duplicate-vote refusal →
leaderboards → live FX rates. 23 checks. It is a dev-only test harness;
PGlite is a devDependency and is never used by the deployed server,
which talks to Neon over `DATABASE_URL`.
