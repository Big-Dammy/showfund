// Standalone RPC client — replaces `@hatch/space-sdk/client`'s
// createActionClient with a plain fetch proxy speaking the same protocol:
// POST {action, args} to ./actions, JSON result back. Types still come
// straight from `server/src/actions.ts` (type-only import — the client
// bundle never pulls in server runtime code).

import type { z } from "zod";
import type { Actions } from "../../server/src/actions";

// Args use the schema's INPUT side (fields with defaults are optional to
// pass), matching how the SDK client typed calls.
type ArgsOf<D> = D extends { request: z.ZodType } ? z.input<D["request"]> : never;
type ResOf<D> = D extends { response: z.ZodType } ? z.output<D["response"]> : never;

export type ActionClient<T> = {
  [K in keyof T]: (args: ArgsOf<T[K]>) => Promise<ResOf<T[K]>>;
};

async function callAction(action: string, args: unknown): Promise<unknown> {
  const res = await fetch("./actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, args: args ?? {} }),
  });
  const data = (await res.json().catch(() => null)) as
    | { error?: string }
    | Record<string, unknown>
    | null;
  if (!res.ok) {
    const message =
      data && typeof data === "object" && "error" in data
        ? String((data as { error?: unknown }).error ?? "")
        : "";
    throw new Error(message || "Something went wrong — please try again.");
  }
  return data;
}

export const api: ActionClient<typeof Actions> = new Proxy(
  {},
  {
    get: (_target, prop) => {
      if (typeof prop !== "string") return undefined;
      return (args: unknown) => callAction(prop, args);
    },
  },
) as ActionClient<typeof Actions>;

// Type helpers mirroring the SDK client's, so call sites keep working:
//   type Event = ApiResponse<typeof api, "listEvents">["events"][number];
export type ApiResponse<C, K extends keyof C> =
  C[K] extends (args: never) => Promise<infer R> ? R : never;
export type ApiRequest<C, K extends keyof C> =
  C[K] extends (args: infer A) => Promise<unknown> ? A : never;
