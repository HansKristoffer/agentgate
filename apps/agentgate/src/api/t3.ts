import { Hono } from "hono";
import type { Ctx, Env } from "../daemon.ts";
import { allNodes, handoffJob } from "../handoff/threads.ts";
import { handoffErrors } from "../ops/t3.ts";
import { required, shown } from "./http.ts";

/** T3 Code's threads and handoffs, read. Connecting, handing off and cancelling are control operations (ops/t3.ts). */
export function t3(ctx: Ctx) {
  const app = new Hono<Env>();
  app.get("/threads", async (c) => c.json(await allNodes(ctx.handoffs)));
  app.get("/handoffs", (c) => c.json(ctx.handoffs.list().map((job) => ctx.handoffs.view(job))));
  app.get("/handoffs/:id", async (c) => {
    const job = await shown(() => handoffJob(ctx.handoffs, c.req.param("id"), c.req.query("node")), handoffErrors);
    required(job, "handoff");
    return c.json(job);
  });
  return app;
}
