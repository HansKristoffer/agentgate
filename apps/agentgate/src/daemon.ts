import { Hono, type MiddlewareHandler } from "hono";
import { safeEqual } from "hanzio/crypto";
import { getErrorMessage } from "hanzio";
import { HTTPException } from "hono/http-exception";
import { z, ZodError } from "zod";
import { homedir } from "node:os";
import { join } from "node:path";
import { projectIdSchema, SkillConflict, ConfigurationConflict } from "@agentgate/protocol";
import packageInfo from "../../../package.json";
import { Credentials, drainRefresh } from "./credentials.ts";
import { proxy } from "./llm/pool.ts";
import { providers } from "./llm/providers.ts";
import { pollTokens } from "./llm/cursor.ts";
import { LOG_DIRS, backfillTokens, collectAntigravity, publishTokens } from "./llm/token-history.ts";
import { Quotas } from "./llm/quota.ts";
import { interruptPending } from "./llm/telemetry.ts";
import { ProxyOperations } from "./llm/operations.ts";
import { Gateway, aliasesFor, gcloudLoginChanged } from "./mcp/gateway.ts";
import { expireLogins, tickMcp } from "./mcp/oauth.ts";
import { BodyTooLarge, MAX_PROXY_BODY, serialTask } from "./runtime.ts";
import { pollDesktopLogin, status as desktopStatus } from "./desktop.ts";
import { Changes } from "./changes.ts";
import { rotateLogs } from "./service.ts";
import { CONFIG_DIR, DEV, nodesBelow, PORT, sqliteDetail, type Kind, type Store } from "./store.ts";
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
import { NODE_PROTOCOL, RemoteEndpoints } from "./remote.ts";
import { bindCheckouts, syncLogins, tickLogins } from "./logins.ts";
import { autoSetupShell, noteStaleServices, writeShellEnv } from "./shell-vars.ts";
import { appOwned, refreshPathCopyRetrying } from "./update.ts";
import { keepMcp, PRIMARY_CLAUDE_DIR, PRIMARY_CODEX_DIR, publishRouting } from "./setup.ts";
import { Handoffs, type HandoffOptions } from "./handoff/jobs.ts";
import { handoffRoutes, relayedRoutes } from "./handoff/routes.ts";
import { handoffSource } from "./handoff/tools.ts";
import { forgetView } from "./handoff/threads.ts";
import { publishT3 } from "./handoff/t3.ts";
import { NodeChannel } from "./channel.ts";
import { CheckoutFiles, FILES_ROOT } from "./checkout-files.ts";
import { SKILLS_DIR } from "./skill-links.ts";
import { factoryBaseUrl, factoryFreshener, factoryPeerRoutes, reloadFactoryService } from "./factory-proxy.ts";
import { startLagProbe } from "./lag.ts";
import { handoffDirs } from "./ops/nodes.ts";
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
  /** Handoff, factory proxy and health calls from relay group members, answered by the same peer routes as Tailscale. */
  channel: NodeChannel;
  health: HealthSampler;
  /** Local skill-factory origin (`http://127.0.0.1:4440` by default). */
  factoryUrl: string;
  /** The app probed this machine's factory: bring it up to date in the background. */
  factoryOpened: () => void;
  /** What changed, for `/api/changes` and the daemon's reactions to record writes. */
  changes: Changes;
}

/** Where handoffs put new worktrees and clones (node-local, read on each use); a checkout's dev daemon keeps them in its own state. */
export function handoffOptions(s: Store): HandoffOptions {
  const home = DEV ? CONFIG_DIR : homedir();
  return {
    claudeDir: PRIMARY_CLAUDE_DIR,
    codexDir: PRIMARY_CODEX_DIR,
    get worktreesDir() {
      return handoffDirs.get(s, "worktreesDir") ?? join(home, DEV ? "worktrees" : ".t3/worktrees");
    },
    get cloneDir() {
      return handoffDirs.get(s, "cloneDir") ?? join(home, DEV ? "clones" : "Documents/GitHub");
    },
    tempDir: join(CONFIG_DIR, "handoffs"),
    t3StateDir: DEV ? undefined : join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "userdata"),
    filesRoot: FILES_ROOT,
  };
}

export function makeCtx(
  s: Store,
  options: {
    skills?: SkillLinks;
    files?: CheckoutFiles;
    imports?: SkillImports;
    handoffs?: HandoffOptions;
    factoryUrl?: string;
    worktreesDir?: () => string;
    onSkillWritten?: (ids: string[], root: string) => void;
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
  const factoryUrl = options.factoryUrl ?? factoryBaseUrl();
  const pending = new Set<Promise<void>>();
  const track = (task: Promise<void>) => {
    pending.add(task);
    void task.finally(() => pending.delete(task));
  };
  // The factory follows agentgate's copy of its skill only in the installed daemon: a checkout's dev daemon writes
  // skills into its own state, which no running factory serves.
  const followsFactory = !DEV && !memory;
  let factorySkillDir = join(SKILLS_DIR, "factory");
  let factoryWritten = false;
  const reloadFactory = serialTask(async () => {
    const written = factoryWritten;
    factoryWritten = false;
    const outcome = await reloadFactoryService(factorySkillDir, factoryUrl, abort.signal);
    if (outcome === "reloaded" && written) console.log("factory: reloaded after skill sync");
  });
  const reloadLogged = (why: string) =>
    reloadFactory().catch((e) =>
      console.error(`factory: reload ${why} failed: ${e instanceof Error ? e.message : "error"}`),
    );
  const onSkillWritten =
    options.onSkillWritten ??
    (followsFactory
      ? (ids: string[], root: string) => {
          if (!ids.includes("factory")) return;
          factorySkillDir = join(root, "factory");
          factoryWritten = true;
          track(reloadLogged("after skill sync"));
        }
      : undefined);
  const freshenFactory = factoryFreshener(s, () => reloadLogged("on open"), abort.signal);
  const factoryOpened = () => {
    if (followsFactory) track(freshenFactory());
  };
  const files = options.files ?? new CheckoutFiles(s, memory ? null : undefined);
  const skills = options.skills ?? new SkillLinks(s, memory ? null : undefined, undefined, undefined, onSkillWritten);
  // A dev daemon connected to the real T3 Code must not link its skills into real repositories.
  const handoffs = new Handoffs(s, options.handoffs ?? handoffOptions(s), (checkouts) => {
    if (DEV) return;
    const before = JSON.stringify(skills.checkouts());
    for (const c of checkouts) skills.register(c.path, c.project, false);
    if (JSON.stringify(skills.checkouts()) !== before) skills.sync();
  });
  const health = new HealthSampler(s, {
    worktreesDir:
      options.worktreesDir ?? (() => handoffDirs.get(s, "worktreesDir") ?? join(homedir(), ".t3", "worktrees")),
  });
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
    factoryUrl,
    factoryOpened,
    channel: new NodeChannel(
      s,
      relayedRoutes(
        handoffs,
        new Hono()
          .route("/factory-proxy", factoryPeerRoutes(factoryUrl, abort.signal, factoryOpened))
          .route("/", healthPeerRoutes(health)),
      ),
    ),
  };
  followPeers(s, ctx.changes, ctx.abort.signal, (node, topic) => {
    forgetView(handoffs, node);
    ctx.changes.bumpFromPeer(topic);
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
    if (error instanceof SkillConflict || error instanceof ConfigurationConflict) {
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
    // Factory proxy already handles its own compression and caching headers.
    if (
      c.req.method === "GET" &&
      c.req.path !== "/api/changes" &&
      !c.req.path.startsWith("/api/factory-proxy") &&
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

  // Each node serves its own clients: the proxy, the MCP endpoint and secrets never go out on the tailnet.
  app.all("/anthropic/*", loopbackOnly, (c) =>
    proxy(s, ctx.creds, providers.claude, cancellable(c.req.raw), pathAfter(c.req.url, "/anthropic")),
  );
  app.all("/codex/*", loopbackOnly, (c) =>
    proxy(s, ctx.creds, providers.codex, cancellable(c.req.raw), pathAfter(c.req.url, "/codex")),
  );
  app.all("/cursor/*", loopbackOnly, (c) =>
    proxy(s, ctx.creds, providers.cursor, cancellable(c.req.raw), pathAfter(c.req.url, "/cursor")),
  );
  // MCP clients are programs, never web pages: a page could otherwise record projects or run tools here.
  app.all("/mcp", loopbackOnly, async (c) =>
    fromBrowser(c.req.raw) ? c.json({ error: "Use an MCP client" }, 403) : ctx.gateway.handle(c.req.raw),
  );
  app.get("/api/shim", loopbackOnly, (c) => {
    const project = c.req.query("project") || "*";
    const out = Object.entries(aliasesFor(s, project))
      .map(([alias, id]) => ({ alias, instance: s.get("mcp", id) }))
      .filter((x) => x.instance?.mode === "perSession");
    return c.json(out);
  });

  // The shim reports its checkout, so that repo's worktrees get their project skills before the next session starts.
  app.post("/api/checkout", loopbackOnly, async (c) => {
    const f = z
      .object({ path: z.string().min(1).max(4096), project: projectIdSchema.optional() })
      .strict()
      .parse(await jsonInput(c.req.raw));
    const checkout = ctx.skills.register(f.path, f.project) ?? null;
    fillCheckouts(ctx);
    return c.json({ checkout, errors: ctx.skills.health().errors });
  });

  // Handoff, factory proxy and health routes sit behind the peer token check that peerRoutes registers first.
  app.route(
    "/peer",
    peerRoutes(s, undefined, ctx.changes)
      .route("/", handoffRoutes(ctx.handoffs))
      .route("/factory-proxy", factoryPeerRoutes(ctx.factoryUrl, ctx.abort.signal, ctx.factoryOpened))
      .route("/", healthPeerRoutes(ctx.health)),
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
  const logins = DEV ? async () => {} : serialTask(() => syncLogins(s));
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
    if (any("mcp", "mcpCredential", "project")) ctx.gateway.toolsChanged();
    if (any("skill", "project")) ctx.skills.soon();
    if (any("project")) ctx.remote.reconcile();
    // A store arrived from another machine, or the last old node updated so stores may sync.
    if (any("project", "node")) ctx.files.soon();
    // A project another machine's T3 Code has, or the sync switch, arrived: add it now rather than next round.
    if (any("project", "setting")) void ctx.handoffs.syncProjects().catch(() => {});
    if (any("login"))
      void logins()
        .catch(() => {})
        .then(() => {
          if (gcloudLoginChanged(s)) ctx.gateway.toolsChanged();
        });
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
  // Skills the software factory installed from its folder: since it was removed, nothing updates them.
  for (const skill of s.list("skill")) if (skill.source?.startsWith("factory:")) s.del("skill", skill.id);

  let tailnet: ReturnType<typeof listen> | undefined;
  let address: string | undefined;
  console.log(`agentgate ${packageInfo.version} ${s.nodeId}: http://127.0.0.1:${loopback.port}`);
  const schedule = (task: () => unknown, interval: number) => {
    const serial = serialTask(async () => {
      if (!stopped) await task();
    });
    const run = () => {
      if (stopped) return;
      const job = serial().catch((e) => console.error(`background task: ${e?.name ?? "failed"}`));
      jobs.add(job);
      void job.finally(() => jobs.delete(job));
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
      if (changes.length) ctx.skills.soon();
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
          () => handoffOptions(s).worktreesDir,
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
  // Pulls that get an answer mark sync rounds themselves. A node with no peers and no relay has no one to wait for.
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
    const seen = JSON.stringify(desktopStatus(s));
    if (desktopSeen !== undefined && seen !== desktopSeen) ctx.changes.bump("desktop");
    desktopSeen = seen;
  }, 2000);
  schedule(async () => {
    s.trimLog();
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
