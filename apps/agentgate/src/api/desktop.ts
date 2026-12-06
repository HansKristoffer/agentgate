import { Hono } from "hono";
import type { Ctx, Env } from "../daemon.ts";
import * as desktop from "../desktop.ts";
import { local } from "./http.ts";

/** Claude Desktop on this Mac; its changes are control operations (ops/desktop.ts). Loopback only: a remote connection
 * must never read another Mac's Desktop. */
export function desktopRoutes(ctx: Ctx) {
  const { s } = ctx;
  const app = new Hono<Env>();
  app.get("/desktop", (c) => {
    local(c.env.listener);
    return c.json(desktop.status(s));
  });
  return app;
}
