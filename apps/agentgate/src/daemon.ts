import { Hono, type MiddlewareHandler } from "hono";
import { safeEqual } from "hanzio/crypto";
import { getErrorMessage } from "hanzio";
import { HTTPException } from "hono/http-exception";
import { z, ZodError } from "zod";
import { projectIdSchema, ConfigurationConflict, loginIds, type LoginId } from "@agentgate/protocol";
import packageInfo from "../../../package.json";
import { Credentials, drainRefresh, requestedRefreshes } from "./credentials.ts";
import { proxy } from "./llm/pool.ts";
import { providers } from "./llm/providers.ts";
import { pollTokens } from "./llm/cursor.ts";
import { LOG_DIRS, backfillTokens, collectAntigravity, publishTokens } from "./llm/token-history.ts";
import { Quotas } from "./llm/quota.ts";
import { interruptPending } from "./llm/telemetry.ts";
import { ProxyOperations } from "./llm/operations.ts";
import { detectProject } from "./git.ts";
import { Gateway, gcloudLoginChanged, sessionServersFor } from "./mcp/gateway.ts";
import { expireLogins, refreshMcp, tickMcp } from "./mcp/oauth.ts";
import { BodyTooLarge, MAX_PROXY_BODY, serialTask } from "./runtime.ts";
import { desktopState, pollDesktopLogin } from "./desktop.ts";
import { Changes } from "./changes.ts";
import { rotateLogs } from "./service.ts";
import { DEV, NODE_PROTOCOL, nodesBelow, PORT, sqliteDetail, type Kind, type Store } from "./store.ts";
import {
  PULL_INTERVAL,
  drainPulls,
  followPeers,
  noteSyncRound,
  noteSyncTurn,
  peerRoutes,
  peers,
  poke,
  startPulls,
  tailscale,
} from "./sync.ts";
import { management, oauthCallback } from "./api.ts";
import { SkillBackoff, SkillLinks, syncSkillRepos, updateSkills } from "./skills.ts";
import { jsonInput } from "./http.ts";
import { HealthSampler, healthPeerRoutes } from "./health.ts";
import { SkillImports } from "./skill-import.ts";
import { relaySync, stopRelay, syncAll } from "./relay.ts";
import { RemoteEndpoints } from "./remote.ts";
import { bindCheckouts, refreshLogin, syncLogins, tickLogins } from "./logins.ts";
import { autoSetupShell, noteStaleServices, writeShellEnv } from "./shell-vars.ts";
import { appOwned, refreshPathCopyRetrying } from "./update.ts";
import { keepMcp, publishRouting } from "./setup.ts";
import { Handoffs, handoffOptions, type HandoffOptions } from "./handoff/jobs.ts";
import { handoffRoutes, relayedRoutes } from "./handoff/routes.ts";
import { handoffSource } from "./handoff/tools.ts";
import { forgetView } from "./handoff/threads.ts";
import { publishT3 } from "./handoff/t3.ts";
import { NodeChannel } from "./channel.ts";
import { CheckoutFiles } from "./checkout-files.ts";
import { startLagProbe } from "./lag.ts";
import { WorktreeWatcher } from "./worktree-watch.ts";
import { localClaudeLogin } from "./claude-local.ts";

export type Listener = "loopback" | "tailnet";
export type Env = { Bindings: { listener: Listener } };

export interface Ctx {
  s: Store;
  creds: Credentials;
  gateway: Gateway;
  skills: SkillLinks;
  files: CheckoutFiles;
  imports: SkillImports;
  abort: AbortController;
  pending: Set<Promise<void>>;
  quotas: Quotas;
  proxyOperations: ProxyOperations;
  remote: RemoteEndpoints;
  handoffs: Handoffs;
  /** Handoff and health calls from relay group members, answered by the same peer routes as Tailscale. */
  channel: NodeChannel;
  health: HealthSampler;
  /** What changed, for `/api/changes` and the daemon's reactions to record writes. */
  changes: Changes;
}

export function makeCtx(
  s: Store,
  options: {
    skills?: SkillLinks;
    files?: CheckoutFiles;
    imports?: SkillImports;
    handoffs?: HandoffOptions;
  } = {},
): Ctx {
  const creds = new Credentials(
    s,
    (p, rt) => providers[p].refresh(rt),
    () => syncAll(s),
  );
  const quotas = new Quotas(s, creds, providers);
  const gateway = new Gateway(s);
  const memory = s.db.filename === ":memory:";
  const abort = new AbortController();
  const pending = new Set<Promise<void>>();
  const files = options.files ?? new CheckoutFiles(s, memory ? null : undefined);
  const skills = options.skills ?? new SkillLinks(s, memory ? null : undefined);
  // A dev daemon connected to the real T3 Code must not link its skills into real repositories.
  const handoffs = new Handoffs(s, options.handoffs ?? handoffOptions(s), (checkouts) => {
    if (DEV) return;
    const before = JSON.stringify(skills.checkouts());
    for (const c of checkouts) skills.register(c.path, c.project, false);
    if (JSON.stringify(skills.checkouts()) !== before) skills.sync();
  });
  const health = new HealthSampler(s, () => handoffs.options.worktreesDir);
  const ctx: Ctx = {
    s,
    changes: new Changes(s),
    creds,
    quotas,
    proxyOperations: new ProxyOperations(s, creds, quotas, providers),
    gateway,
    remote: new RemoteEndpoints(s, gateway),
    skills,
    files,
    imports: options.imports ?? new SkillImports(),
    abort,
    pending,
    handoffs,
    health,
    channel: new NodeChannel(s, relayedRoutes(handoffs, healthPeerRoutes(health))),
  };
  followPeers(s, ctx.changes, ctx.abort.signal, (node) => {
    forgetView(handoffs, node);
    ctx.changes.bumpFromPeer();
  });
  gateway.builtin = () => handoffSource(handoffs);
  return ctx;
}

export function app(ctx: Ctx) {
  const { s } = ctx;
  const app = new Hono<Env>();
  const loopbackOnly: MiddlewareHandler<Env> = async (c, next) =>
    c.env.listener === "loopback" ? next() : c.notFound();

  app.onError((error, c) => {
    if (error instanceof HTTPException) return c.json({ error: error.message || "Request failed" }, error.status);
    if (error instanceof ConfigurationConflict) {
      return c.json({ error: error.message }, 409);
    }
    if (error instanceof ZodError) {
      const issues = error.issues.map((i) => ({ path: i.path, message: i.message }));
      return c.json({ error: "invalid input", issues }, 400);
    }
    if (error instanceof BodyTooLarge) return c.json({ error: error.message }, 413);
    // The path, never the query, and for SQLite the free space; the client only learns that it failed.
    const detail = sqliteDetail(error, s.db.filename);
    console.error(`request failed: ${c.req.method} ${c.req.path}: ${error.name}${detail ? `: ${detail}` : ""}`);
    return c.json({ error: "request failed" }, 500);
  });
  // Tracks each request so that a stopping daemon waits for it.
  app.use("*", async (_, next) => {
    const { promise: request, resolve: finish } = Promise.withResolvers<void>();
    ctx.pending.add(request);
    try {
      await next();
    } finally {
      finish();
      ctx.pending.delete(request);
    }
  });
  const cancellable = (req: Request) => new Request(req, { signal: AbortSignal.any([req.signal, ctx.abort.signal]) });
  // Loopback needs no token, so a web page must not reach it: reject foreign Host headers (DNS rebinding).
  app.use("*", async (c, next) => {
    const host = c.req.header("host")?.replace(/:\d+$/, "");
    if (c.env.listener === "loopback" && host !== "127.0.0.1" && host !== "localhost") {
      return c.text("forbidden host", 403);
    }
    return next();
  });

  // Every control API route: no browser pages, and on the tailnet listener the admin token.
  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (fromBrowser(c.req.raw)) return c.json({ error: "Use the Agentgate app or CLI" }, 403);
    if (c.env.listener === "tailnet") {
      const token = s.local("adminToken");
      if (!token || !safeEqual(c.req.header("authorization") ?? "", `Bearer ${token}`)) {
        return c.json({ error: "unauthorized" }, 401);
      }
    }
    await next();
    // Compress large JSON answers (status, token history, activity) over Tailscale when the client accepts gzip.
    if (
      c.req.method === "GET" &&
      c.req.path !== "/api/changes" &&
      /\bgzip\b/i.test(c.req.header("accept-encoding") ?? "") &&
      !c.res.headers.has("content-encoding") &&
      c.res.headers.get("content-type")?.startsWith("application/json")
    ) {
      const body = new Uint8Array(await c.res.arrayBuffer());
      if (body.byteLength >= 2048) {
        const headers = new Headers(c.res.headers);
        headers.set("content-encoding", "gzip");
        headers.set("vary", "accept-encoding");
        headers.delete("content-length");
        c.res = new Response(Bun.gzipSync(body, { level: 1 }), { status: c.res.status, headers });
      } else {
        c.res = new Response(body, { status: c.res.status, headers: c.res.headers });
      }
    }
    return;
  });

  // The provider's own CORS answers pass through the proxy, so without this a web page could use the accounts and read
  // the replies.
  const noWebPages: MiddlewareHandler<Env> = async (c, next) =>
    fromWebPage(c.req.raw) ? c.json({ error: "Use a coding tool, not a web page" }, 403) : next();
  // Each node serves its own clients: the proxy, the MCP endpoint and secrets never go out on the tailnet.
  app.all("/anthropic/*", loopbackOnly, noWebPages, (c) =>
    proxy(s, ctx.creds, providers.claude, cancellable(c.req.raw), pathAfter(c.req.url, "/anthropic")),
  );
  app.all("/codex/*", loopbackOnly, noWebPages, (c) =>
    proxy(s, ctx.creds, providers.codex, cancellable(c.req.raw), pathAfter(c.req.url, "/codex")),
  );
  app.all("/cursor/*", loopbackOnly, noWebPages, (c) =>
    proxy(s, ctx.creds, providers.cursor, cancellable(c.req.raw), pathAfter(c.req.url, "/cursor")),
  );
  // MCP clients are programs, never web pages: a page could otherwise record projects or run tools here.
  app.all("/mcp", loopbackOnly, async (c) =>
    fromBrowser(c.req.raw) ? c.json({ error: "Use an MCP client" }, 403) : ctx.gateway.handle(c.req.raw),
  );
  // How `agentgate mcp` starts its session: with where it runs, and the coding tool's `initialize`, which this answers.
  // From then on it speaks MCP with /mcp.
  app.post("/api/session", loopbackOnly, async (c) => {
    const { cwd, env, initialize } = z
      .object({
        cwd: z.string().min(1).max(4096),
        env: z.record(z.string(), z.string()),
        initialize: z.looseObject({ method: z.literal("initialize") }),
      })
      .parse(await jsonInput(c.req.raw));
    const project = await detectProject(cwd, env);
    if (project !== "*" && !projectIdSchema.safeParse(project).success)
      return c.json({ error: "invalid project" }, 400);
    const response = await ctx.gateway.startSession(project, { cwd, env }, initialize);
    // Too late for this session's skills, which agents read before starting MCP servers, but that repo's worktrees get
    // their project skills before the next session starts.
    if (project !== "*" && response.ok)
      setTimeout(() => {
        try {
          ctx.skills.register(cwd, project);
          fillCheckouts(ctx);
        } catch (e) {
          console.error(`project files of ${project}: ${getErrorMessage(e)}`);
        }
      });
    return response;
  });

  // Sessions that an `agentgate mcp` up to 0.57 started before an update still ask for their own servers, which it runs
  // itself, and report their checkout.
  app.get("/api/shim", loopbackOnly, (c) =>
    c.json(
      Array.from(sessionServersFor(s, c.req.query("project") || "*"), ([alias, instance]) => ({ alias, instance })),
    ),
  );
  app.post("/api/checkout", loopbackOnly, async (c) => {
    const f = z
      .object({ path: z.string().min(1).max(4096), project: projectIdSchema.optional() })
      .strict()
      .parse(await jsonInput(c.req.raw));
    const checkout = ctx.skills.register(f.path, f.project) ?? null;
    fillCheckouts(ctx);
    return c.json({ checkout, errors: ctx.skills.health().errors });
  });

  // Handoff and health routes sit behind the peer token check that peerRoutes registers first.
  app.route(
    "/peer",
    peerRoutes(s, ctx.changes).route("/", handoffRoutes(ctx.handoffs)).route("/", healthPeerRoutes(ctx.health)),
  );

  app.get("/oauth/callback", oauthCallback(ctx));
  app.route("/api", management(ctx));
  return app;
}

/** A new worktree, which T3 Code may have made just now, gets its repository's synced files, and its Infisical profile
 * before a session runs the CLI there. A checkout's dev daemon must not bind this machine's real directories. */
function fillCheckouts(ctx: Pick<Ctx, "s" | "files">, bind = !DEV) {
  ctx.files.soon();
  try {
    if (bind) bindCheckouts(ctx.s);
  } catch (e) {
    console.error(`infisical bindings: ${getErrorMessage(e)}`);
  }
}

/** A worktree that just appeared under T3 Code's worktrees folder, handled like a checkout a session reports. */
export function newWorktree(ctx: Pick<Ctx, "s" | "skills" | "files">, path: string, bind = !DEV) {
  ctx.skills.register(path);
  fillCheckouts(ctx, bind);
}

/** Browsers send these on every request a page makes; the CLI, the app's Rust client and MCP clients never do. */
const fromBrowser = (req: Request) => !!(req.headers.get("origin") || req.headers.get("sec-fetch-site"));

/** Whether a page or an extension in a browser sent this. Narrower than `fromBrowser`: a desktop app built on Chromium,
 * which a coding tool may be, sends `Sec-Fetch-Site: none` or an origin with its own scheme, and no page can send either. */
const fromWebPage = (req: Request) => {
  const origin = req.headers.get("origin");
  if (origin) return /^(https?:|null$|[a-z-]+-extension:)/i.test(origin);
  const site = req.headers.get("sec-fetch-site");
  return !!site && site !== "none";
};

function pathAfter(url: string, prefix: string) {
  const u = new URL(url);
  return u.pathname.slice(prefix.length) + u.search;
}

/** How long a stop waits for handoff steps. Refreshes and pending requests are still drained in full after it. */
const HANDOFF_STOP = 15_000;

/** `agentgate serve`: both listeners and the background timers. */
export async function serve(
  s: Store,
  options: { port?: number; discover?: typeof tailscale; logs?: typeof LOG_DIRS } = {},
) {
  const ctx = makeCtx(s);
  const a = app(ctx);
  const lagProbe = startLagProbe();
  let stopped = false;
  const timers: ReturnType<typeof setInterval>[] = [];
  const jobs = new Set<Promise<unknown>>();
  // Signing in changes this machine's gh and Infisical setup, which a checkout's dev daemon must not do.
  const logins = DEV ? async () => {} : (ids?: LoginId[]) => syncLogins(s, ids);
  const lastLogins = new Map(loginIds.map((id) => [id, s.get("login", id)]));
  const track = (job: Promise<unknown>) => {
    jobs.add(job);
    void job.finally(() => jobs.delete(job));
  };
  const shellEnv = () => {
    if (s.db.filename === ":memory:") return;
    try {
      writeShellEnv(s);
      // A checkout's dev daemon must not edit this machine's shell startup files.
      const setup = DEV ? undefined : autoSetupShell(s);
      if (setup?.changes.length) console.log(`shell variables: ${[...setup.changes, ...setup.notes].join(". ")}`);
    } catch (e) {
      console.error(`shell variables: ${getErrorMessage(e)}`);
    }
  };
  shellEnv();
  // Subscribed before the startup `node` write below, so peers hear about that write too.
  ctx.changes.onRecords((kinds) => {
    if (stopped) return;
    const any = (...of: Kind[]) => of.some((k) => kinds.has(k));
    poke(s);
    void relaySync(s, { pull: false });
    if (any("refreshRequest")) {
      // Use the ordinary refresh path, including its lease and shutdown drain, as soon as a peer asks.
      for (const { targetKind, targetId } of requestedRefreshes(s)) {
        if (targetKind === "credential") void ctx.creds.token(targetId).catch(() => {});
        else if (targetKind === "mcpCredential") void refreshMcp(s, targetId, false, true).catch(() => {});
        else void refreshLogin(s, targetId).catch(() => {});
      }
    }
    if (any("login")) {
      // The store reuses a record until its sequence changes. One token rotation needn't check every CLI again.
      const changed = loginIds.filter((id) => {
        const current = s.get("login", id);
        if (lastLogins.get(id) === current) return false;
        lastLogins.set(id, current);
        return true;
      });
      track(logins(changed).catch(() => {}));
      if (changed.includes("gcloud")) gcloudLoginChanged(s);
    }
    if (any("mcp", "mcpCredential", "project", "login")) ctx.gateway.toolsChanged();
    if (any("skill", "project")) ctx.skills.soon();
    if (any("project")) ctx.remote.reconcile();
    // A store arrived from another machine.
    if (any("project")) ctx.files.soon();
    // A project another machine's T3 Code has, or the sync switch, arrived: add it now rather than next round.
    if (any("project", "setting")) void ctx.handoffs.syncProjects().catch(() => {});
    if (any("shellVar")) shellEnv();
  });
  const listen = (hostname: string, listener: Listener, port: number) =>
    Bun.serve({
      hostname,
      port,
      idleTimeout: 0,
      // Above the proxy's own limit so an oversized model request fails in the pool, with a message the coding tool
      // shows and an activity entry, instead of Bun's empty 413. Other routes cap their bodies when they read them.
      maxRequestBodySize: 2 * MAX_PROXY_BODY,
      fetch: (req) => a.fetch(req, { listener }),
    });
  const loopback = listen("127.0.0.1", "loopback", options.port ?? PORT);
  // Once the port is ours no other daemon serves this store, and this one has served nothing yet: anything still
  // pending belonged to a daemon that is gone.
  interruptPending(s);
  // Tell other nodes which sync features this daemon keeps (see `nodesBelow` in store.ts), and which release it runs,
  // so the app can offer to update the nodes left behind.
  const me = s.get("node", s.nodeId);
  if (me && (nodesBelow(s, NODE_PROTOCOL).includes(me.id) || me.version !== packageInfo.version)) {
    s.put("node", s.nodeId, {
      ...me,
      protocol: Math.max(me.protocol ?? NODE_PROTOCOL, NODE_PROTOCOL),
      version: packageInfo.version,
    });
  }

  let tailnet: ReturnType<typeof listen> | undefined;
  let address: string | undefined;
  console.log(`agentgate ${packageInfo.version} ${s.nodeId}: http://127.0.0.1:${loopback.port}`);
  const schedule = (task: () => unknown, interval: number) => {
    const serial = serialTask(async () => {
      if (!stopped) await task();
    });
    const run = () => {
      if (stopped) return;
      track(serial().catch((e) => console.error(`background task: ${e?.name ?? "failed"}`)));
    };
    timers.push(setInterval(run, interval));
    run();
  };
  // The CLI or a hand edit can change routing behind the daemon; a minute late is fine for a status badge.
  if (!DEV) {
    schedule(async () => {
      publishRouting(s);
      const changes = await keepMcp(s);
      for (const change of changes) console.log(change);
      if (!changes.length) return;
      ctx.skills.soon();
      // The app reads the MCP state with Claude Desktop's.
      ctx.changes.bump("desktop");
    }, 60_000);
    schedule(() => localClaudeLogin(s), 30_000);
  }

  // Discover again after address changes or Tailscale restarts. Never bind a public interface.
  schedule(async () => {
    const ts = await (options.discover ?? tailscale)();
    if (stopped) return;
    if (ts?.ip === address && tailnet) return;
    if (tailnet) {
      tailnet.stop(true);
      tailnet = undefined;
    }
    address = undefined;
    if (!ts) return;
    tailnet = listen(ts.ip, "tailnet", loopback.port!);
    address = ts.ip;
    const self = s.get("node", s.nodeId);
    if (self && self.url !== ts.url) s.put("node", s.nodeId, { ...self, url: ts.url });
  }, 30_000);

  schedule(logins, 10 * 60_000);
  if (!DEV) schedule(() => noteStaleServices(s), 60_000);
  // The app owns this binary, so `agentgate update` never runs to bring a stale global copy on PATH along.
  if (!DEV && appOwned()) void refreshPathCopyRetrying(() => stopped);
  if (!DEV) schedule(() => bindCheckouts(s), 30_000);
  // A worktree T3 Code makes gets its skills, synced files and Infisical profile while its setup script runs, before
  // its first session reports the checkout. A checkout's dev daemon leaves the real worktrees alone.
  const worktrees =
    DEV || s.db.filename === ":memory:"
      ? undefined
      : new WorktreeWatcher(
          () => ctx.handoffs.options.worktreesDir,
          (path) => newWorktree(ctx, path),
        );
  if (worktrees) schedule(() => worktrees.refresh(), 30_000);
  schedule(() => ctx.remote.reconcile(), 30_000);
  schedule(() => ctx.skills.sync(), 30_000);
  schedule(() => ctx.files.sync(), 30_000);
  const skillBackoff = new SkillBackoff(s);
  schedule(() => syncSkillRepos(s, undefined, ctx.abort.signal, skillBackoff), 10 * 60_000);
  // ponytail: refetches every installed skill through `npx skills` hourly; group by source if that gets heavy.
  schedule(() => updateSkills(s, undefined, ctx.abort.signal, skillBackoff), 3_600_000);
  // Completed pulls mark sync rounds themselves. A node with no peers and no relay has no one to wait for.
  // Tailscale and the relay run apart, and each peer's pull on its own, so a sleeping machine whose connection hangs
  // delays nobody else.
  schedule(async () => {
    noteSyncTurn(s);
    startPulls(s);
    if (!peers(s).length && !s.local("relay:invite")) noteSyncRound(s);
  }, PULL_INTERVAL);
  schedule(() => relaySync(s), PULL_INTERVAL);
  schedule(async () => {
    await ctx.creds.tick(ctx.abort.signal);
    await tickMcp(s, ctx.abort.signal);
    await tickLogins(s, ctx.abort.signal);
  }, 60_000);
  schedule(() => ctx.gateway.maintain(), 60_000);
  schedule(() => ctx.quotas.poll(ctx.abort.signal), 60_000);
  schedule(() => pollTokens(s, ctx.creds, ctx.abort.signal), 60_000);
  const backfill = backfillTokens(s, options.logs, ctx.abort.signal).catch(() =>
    console.error("background task: token history backfill failed"),
  );
  schedule(() => collectAntigravity(s, (options.logs ?? LOG_DIRS).antigravity), 5 * 60_000);
  schedule(async () => {
    await backfill;
    publishTokens(s);
  }, 15 * 60_000);
  let desktopSeen: string | undefined;
  schedule(async () => {
    if (process.platform !== "darwin") return;
    await pollDesktopLogin(s);
    // Desktop changes behind the daemon (the user signs in, or quits it): tell the app when what it shows moved.
    const seen = JSON.stringify(desktopState(s));
    if (desktopSeen !== undefined && seen !== desktopSeen) ctx.changes.bump("desktop");
    desktopSeen = seen;
  }, 2000);
  schedule(async () => {
    expireLogins(s);
    rotateLogs();
  }, 3_600_000);
  schedule(async () => ctx.handoffs.trim(), 3_600_000);
  schedule(async () => {
    ctx.handoffs.tick();
  }, 5000);
  schedule(() => ctx.handoffs.syncProjects(), 30_000);
  // Also catches a pairing that expired.
  schedule(() => publishT3(s), 30_000);
  schedule(() => ctx.channel.reconcile(), 30_000);
  let stopping: Promise<void> | undefined;
  return {
    ctx,
    loopback,
    stop: () =>
      (stopping ??= (async () => {
        stopped = true;
        ctx.changes.close();
        ctx.abort.abort();
        timers.forEach(clearInterval);
        lagProbe.stop();
        ctx.skills.close();
        ctx.files.close();
        worktrees?.close();
        ctx.imports.close();
        // Abort active streams and MCP sessions; finite background requests finish before the store closes.
        loopback.stop(true);
        tailnet?.stop(true);
        ctx.remote.close();
        ctx.channel.close();
        ctx.health.stop();
        await ctx.gateway.close();
        // The listeners are closed already: a handoff step that outlasts its killed git resumes on the next start.
        let capped: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          ctx.handoffs.close(),
          new Promise((resolve) => (capped = setTimeout(resolve, HANDOFF_STOP))),
        ]);
        clearTimeout(capped);
        await stopRelay(s);
        await Promise.allSettled([...jobs, ...ctx.pending]);
        await ctx.imports.drain();
        await drainRefresh(s);
        await drainPulls(s);
      })()),
  };
}
