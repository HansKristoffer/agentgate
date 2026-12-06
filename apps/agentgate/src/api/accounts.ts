import { batchActionSchema, modelIdSchema, providerSchema, requestFilterSchema } from "@agentgate/protocol";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { Ctx, Env } from "../daemon.ts";
import { jsonInput as json } from "../http.ts";
import { route } from "../llm/routing.ts";
import { requestDetail, requests, tokenHours, tokenUsage } from "../llm/telemetry.ts";
import { plainMessage } from "../ops/registry.ts";
import { optionalJson, required, shown, signal } from "./http.ts";

// The CLI's request timeout (cli/common.ts) is longer than this, so it never gives up first.
const CHECK_TIMEOUT_MS = 90_000;

/** The proxy's diagnostics and account checks. Account and login writes are operations (ops/accounts.ts, ops/logins.ts). */
export function accounts(ctx: Ctx) {
  const { s } = ctx;
  const app = new Hono<Env>();
  app.get("/requests", async (c) => {
    const f = requestFilterSchema.parse(c.req.query());
    return c.json(await shown(() => requests(s, f), plainMessage));
  });
  app.get("/requests/:id", (c) => {
    const result = requestDetail(s, c.req.param("id"));
    required(result, "request");
    return c.json(result);
  });
  const since = z.object({ since: z.coerce.number().int().nonnegative().optional() }).strict();
  app.get("/proxy/tokens", (c) => c.json(tokenUsage(s, since.parse(c.req.query()).since)));
  app.get("/proxy/tokens/hours", (c) => c.json(tokenHours(s, since.parse(c.req.query()).since)));
  app.get("/proxy/route", (c) => {
    const f = z.object({ provider: providerSchema, model: modelIdSchema.optional() }).strict().parse(c.req.query());
    return c.json(route(s, f.provider, f.model));
  });
  app.post("/accounts/batch", async (c) => {
    const f = z
      .object({
        ids: z.array(z.string().min(1).max(512)).min(1).max(100),
        action: batchActionSchema,
      })
      .strict()
      .parse(await json(c.req.raw));
    const deadline = AbortSignal.any([signal(ctx, c.req.raw), AbortSignal.timeout(CHECK_TIMEOUT_MS)]);
    return c.json(await ctx.proxyOperations.batch(f.ids, f.action, deadline));
  });
  app.post("/accounts/:id/verify", async (c) => {
    required(s.get("account", c.req.param("id")), "account");
    const f = z
      .object({ probe: z.boolean().default(false), model: modelIdSchema.optional() })
      .strict()
      .parse(await optionalJson(c.req.raw));
    if (f.probe && !f.model) throw new HTTPException(400, { message: "Choose a model for the quota-consuming probe" });
    const deadline = AbortSignal.any([signal(ctx, c.req.raw), AbortSignal.timeout(CHECK_TIMEOUT_MS)]);
    return c.json(await ctx.proxyOperations.verify(c.req.param("id"), deadline, f));
  });
  return app;
}
