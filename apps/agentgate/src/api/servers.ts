import { Hono } from "hono";
import type { Ctx, Env } from "../daemon.ts";
import { startLogin } from "../mcp/oauth.ts";
import { presets } from "../mcp/templates.ts";
import { plainMessage } from "../ops/registry.ts";
import { required, shown } from "./http.ts";

/** The presets servers start from, and the sign-in start. The writes are operations (ops/servers.ts). */
export function servers(ctx: Ctx) {
  const { s } = ctx;
  const app = new Hono<Env>();
  app.get("/presets", (c) => c.json(presets));
  // A route, not an operation: the sign-in returns to the address the caller reached this daemon on.
  app.post("/servers/:id/login", async (c) => {
    required(s.get("mcp", c.req.param("id")), "server");
    // Its failures name the server and why, never the error's text (signInFailure in oauth.ts).
    const callback = `${new URL(c.req.url).origin}/oauth/callback`;
    const url = await shown(() => startLogin(s, c.req.param("id"), callback), plainMessage);
    return c.json({ url: url?.href, ok: !url });
  });
  return app;
}
