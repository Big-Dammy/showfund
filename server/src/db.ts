// Database wiring for the standalone server: one Neon Postgres connection
// (DATABASE_URL from the environment) behind the same `ctx` shape the
// actions were written against in the Muse test build.

import { neon } from "@neondatabase/serverless";
import { drizzle, type NeonHttpDatabase } from "drizzle-orm/neon-http";
import * as schema from "./schema";
import type { Ctx } from "./runtime";

let cached: NeonHttpDatabase<typeof schema> | null = null;

export function getDb(): NeonHttpDatabase<typeof schema> {
  if (cached) return cached;
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set — add the Neon connection string as a secret env var (see env-vars.md).",
    );
  }
  cached = drizzle(neon(url), { schema });
  return cached;
}

export function makeCtx(): Ctx {
  return {
    db: <S extends Record<string, unknown>>() =>
      getDb() as unknown as NeonHttpDatabase<S>,
    // The standalone client refetches through React Query itself; there is
    // no server-side query cache to invalidate.
    invalidateQueries: () => {},
  };
}
