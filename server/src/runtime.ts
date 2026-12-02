// Standalone runtime shim — replaces the Hatch space SDK's server plumbing.
//
// In the Muse test build, actions are declared with `defineAction` from
// `@hatch/space-sdk` and the SDK supplies `ctx` (database + query
// invalidation). This module provides the same surface for a plain Bun
// server: `defineAction` records the request/response Zod schemas and the
// handler; `server/src/index.ts` validates and dispatches POST /actions
// calls against them, and `server/src/db.ts` builds the `ctx` whose `db()`
// returns the Drizzle Postgres database (Neon, via DATABASE_URL).

import { z } from "zod";
import type { NeonHttpDatabase } from "drizzle-orm/neon-http";

export { z };

export interface Ctx {
  db: <S extends Record<string, unknown> = Record<string, unknown>>() => NeonHttpDatabase<S>;
  invalidateQueries: () => void;
}

export interface ActionDef<
  Req extends z.ZodType = z.ZodType,
  Res extends z.ZodType = z.ZodType,
> {
  description?: string;
  request: Req;
  response: Res;
  handler: (ctx: Ctx, args: z.output<Req>) => Promise<z.output<Res>>;
}

export function defineAction<Req extends z.ZodType, Res extends z.ZodType>(
  def: ActionDef<Req, Res>,
): ActionDef<Req, Res> {
  return def;
}

export type ActionsModule = Record<string, ActionDef>;
