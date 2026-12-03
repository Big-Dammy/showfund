// Ticketzila standalone server (Bun).
//
// Replaces the Hatch space SDK plumbing: serves the built client from
// client/dist and answers POST /actions with the same {action, args}
// protocol the client has always used, dispatching to the same 42 action
// handlers in ./actions.ts. Requests are validated against each action's
// Zod request schema and responses against its response schema, exactly
// as the SDK did. Checkout stays demo-only — no payment provider is
// connected and no card data ever reaches this server.

import { join, normalize } from "node:path";
import { Actions } from "./actions";
import { makeCtx } from "./db";

const distDir = join(import.meta.dir, "../../client/dist");
const port = Number(process.env.PORT ?? 3000);

function jsonError(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

async function handleAction(req: Request): Promise<Response> {
  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return jsonError(400, "Request body must be JSON: {action, args}.");
  }
  const body = (payload ?? {}) as { action?: unknown; args?: unknown };
  const name = typeof body.action === "string" ? body.action : "";
  const def = (Actions as Record<string, (typeof Actions)[keyof typeof Actions]>)[name];
  if (!def) return jsonError(404, `Unknown action: ${name || "(missing)"}`);

  const parsed = def.request.safeParse(body.args ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return jsonError(400, `${where}${issue?.message ?? "Invalid request."}`);
  }
  try {
    const result = await def.handler(makeCtx(), parsed.data as never);
    const out = def.response.safeParse(result);
    if (!out.success) {
      console.error(`[showfund] response schema mismatch in ${name}:`, out.error.issues);
      return jsonError(500, "The server produced an unexpected response — please try again.");
    }
    return Response.json(out.data);
  } catch (e) {
    // Action handlers throw Error with a user-readable message.
    return jsonError(400, e instanceof Error ? e.message : "Something went wrong — please try again.");
  }
}

async function serveStatic(pathname: string): Promise<Response> {
  const rel = pathname === "/" ? "index.html" : pathname.slice(1);
  const filePath = normalize(join(distDir, rel));
  if (filePath.startsWith(distDir)) {
    const file = Bun.file(filePath);
    if (await file.exists()) return new Response(file);
  }
  // SPA fallback: every non-file route gets the app shell.
  return new Response(Bun.file(join(distDir, "index.html")), {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

Bun.serve({
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") return Response.json({ ok: true });
    if (url.pathname === "/actions") {
      if (req.method !== "POST") return jsonError(405, "Use POST /actions.");
      return handleAction(req);
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return jsonError(405, "Method not allowed.");
    }
    return serveStatic(url.pathname);
  },
});

console.log(`[showfund] listening on :${port} (db: ${process.env.DATABASE_URL ? "DATABASE_URL set" : "DATABASE_URL MISSING"})`);
