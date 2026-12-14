import { afterEach, expect, spyOn, test } from "bun:test";
import { serve } from "../src/daemon.ts";
import { Credentials, tokenHash } from "../src/credentials.ts";
import { Store } from "../src/store.ts";
import { prepare } from "../src/handoff/destination.ts";
import { connectT3 } from "../src/handoff/t3.ts";
import { removeTmp, tmp } from "./fixtures/git.ts";
import { ADMIN_TOKEN, cleanup, testDaemon } from "./fixtures/daemon.ts";
import { addPeer } from "./fixtures/store.ts";
import { fakeT3 } from "./fixtures/t3.ts";

afterEach(cleanup);

/** The whole daemon on a free port, without asking Tailscale or reading this machine's session logs. */
const startDaemon = (s: Store) =>
  serve(s, { port: 0, discover: async () => undefined, logs: { claude: [], codex: [], antigravity: [] } });

test("tailnet administration fails closed without the admin token and cannot reach local proxy/MCP routes", async () => {
  const { s, call } = testDaemon();
  const tailnet = (path: string, headers: Record<string, string> = {}) =>
    call(path, "GET", undefined, "tailnet", headers);
  const refused: Record<string, string>[] = [
    {},
    { authorization: "Bearer wrong" },
    { cookie: `agentgate_admin=${ADMIN_TOKEN}` },
  ];
  for (const headers of refused) expect((await tailnet("/api/status", headers)).status).toBe(401);
  expect((await tailnet("/api/status", { authorization: `Bearer ${ADMIN_TOKEN}` })).status).toBe(200);
  for (const path of ["/mcp", "/anthropic/v1/messages", "/cursor/agent.v1.AgentService/Run"])
    expect((await tailnet(path)).status).toBe(404);
  // With no admin token set, nothing opens it.
  s.setLocal("adminToken", undefined);
  for (const bearer of ["", "undefined", "null"])
    expect((await tailnet("/api/status", { authorization: `Bearer ${bearer}` })).status).toBe(401);
});

test("loopback rejects foreign hosts and malformed settings return actionable 400 responses", async () => {
  const { s, handler, call } = testDaemon();
  const hostile = new Request("http://hostile.example/api/status", { headers: { host: "hostile.example" } });
  expect((await handler.fetch(hostile, { listener: "loopback" })).status).toBe(403);
  const res = await call("/api/ops/settings%20set", "POST", {
    revision: "0".repeat(64),
    patch: { threshold: "NaN", retryLimit: 999, logRetention: -1, whenExhausted: "other" },
  });
  expect(res.status).toBe(400);
  expect(await res.text()).toContain("patch.threshold");
  expect(s.get("setting", "settings")).toBeUndefined();
});

test("daemon lifecycle closes listeners and drains work before returning", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  const daemon = await startDaemon(s);
  const url = `http://127.0.0.1:${daemon.loopback.port}`;
  expect((await fetch(`${url}/api/status`)).status).toBe(200);
  await daemon.stop();
  await daemon.stop();
  await expect(fetch(url)).rejects.toThrow();
  s.close();
});

test("stopping mid-clone kills git and returns, leaving the handoff to resume on the next start", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "b");
  s.setLocal("handoff:cloneDir", tmp());
  const t3 = fakeT3({ claudeDir: tmp() });
  await connectT3(s, { url: t3.url, token: t3.pairingToken() });
  // A remote that takes the connection and never answers, like a dead host or an SSH agent waiting for approval.
  const reached = Promise.withResolvers<void>();
  const dropped = Promise.withResolvers<void>();
  const remote = Bun.serve({
    port: 0,
    fetch: (req) => {
      req.signal.addEventListener("abort", () => dropped.resolve());
      reached.resolve();
      return new Promise<Response>(() => {});
    },
  });
  const daemon = await startDaemon(s);
  try {
    const remoteUrl = `http://127.0.0.1:${remote.port}/test/hang.git`;
    prepare(daemon.ctx.handoffs, "h1", "a", {
      remoteUrl,
      projectTitle: "hang",
      branch: null,
      baseSha: null,
      worktree: false,
    });
    await reached.promise;
    await daemon.stop();
    await dropped.promise;
    expect(daemon.ctx.handoffs.load("destination", "h1")?.step).toBe("prepare");
  } finally {
    await daemon.stop();
    remote.stop(true);
    t3.stop();
    s.close();
    removeTmp();
  }
});

test("a native login attempt cannot finish once cancelled or expired", async () => {
  const { s, op } = testDaemon();
  const start = async () => (await op<{ state: string }>("accounts login start", { provider: "claude" })).body.state;
  const cancelled = await start();
  expect((await op("accounts login cancel", { state: cancelled })).status).toBe(200);
  expect((await op("accounts login finish", { state: cancelled, code: "unused" })).status).toBe(400);

  const expired = await start();
  s.now = () => Date.now() + 31 * 60000;
  const finish = await op<{ error: string }>("accounts login finish", { state: expired, code: "code#state" });
  expect(finish.status).toBe(400);
  expect(finish.body.error).toContain("expired");
  expect(s.list("account")).toEqual([]);
});

test("a peer's refresh request wakes the holder immediately and only for the matching login", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  const daemon = await startDaemon(s);
  const started = Promise.withResolvers<string>();
  const calls: string[] = [];
  daemon.ctx.creds = new Credentials(
    s,
    async (_, rt) => {
      calls.push(rt);
      started.resolve(rt);
      return { accessToken: "fresh", refreshToken: "next", expiresAt: s.now() + 3600000 };
    },
    async () => {},
  );
  try {
    for (const id of ["old", "current"]) {
      s.put("account", id, { id, provider: "claude", label: id });
      const login = s.put("credential", id, {
        accountId: id,
        holder: "n",
        accessToken: id,
        refreshToken: id,
        expiresAt: s.now() + 3600000,
      });
      s.put("refreshRequest", `credential:${id}`, {
        targetKind: "credential",
        targetId: id,
        tokenHash: id === "old" ? "previous" : tokenHash(login),
        requestedAt: s.now(),
      });
    }
    expect(await Promise.race([started.promise, Bun.sleep(0).then(() => "timer")])).toBe("current");
    await daemon.stop();
    expect(calls).toEqual(["current"]);
    expect(s.get("credential", "current")?.accessToken).toBe("fresh");
    expect(s.has("refreshRequest", "credential:current")).toBe(false);
  } finally {
    await daemon.stop();
    s.close();
  }
});

test("shutdown waits for an already-issued refresh to persist before the store can close", async () => {
  const { CLAUDE } = await import("../src/llm/claude.ts");
  const originalApi = CLAUDE.api;
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  s.put("account", "a", { id: "a", provider: "claude", label: "a" });
  s.put("credential", "a", {
    accountId: "a",
    accessToken: "old",
    refreshToken: "old",
    expiresAt: Date.now() + 3600000,
    holder: "n",
  });
  const upstream = Bun.serve({
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname.startsWith("/v1/messages")
        ? new Response("unauthorized", { status: 401 })
        : Response.json({}),
  });
  CLAUDE.api = `http://127.0.0.1:${upstream.port}`;
  const daemon = await startDaemon(s);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const start = new Promise<void>((r) => (entered = r));
  daemon.ctx.creds = new Credentials(
    s,
    async () => {
      entered();
      await gate;
      return { accessToken: "persisted", refreshToken: "rotated", expiresAt: Date.now() + 3600000 };
    },
    async () => {},
  );
  try {
    const response = fetch(`http://127.0.0.1:${daemon.loopback.port}/anthropic/v1/messages`, {
      method: "POST",
      body: '{"model":"sonnet"}',
    }).catch(() => undefined);
    await start;
    let closed = false;
    const stopping = daemon.stop().then(() => {
      closed = true;
    });
    await Bun.sleep(10);
    expect(closed).toBe(false);
    release();
    await stopping;
    await response;
    expect(s.get("credential", "a")?.accessToken).toBe("persisted");
    expect(daemon.ctx.pending.size).toBe(0);
  } finally {
    release();
    await daemon.stop();
    CLAUDE.api = originalApi;
    upstream.stop(true);
    s.close();
  }
});

test("a model request over the control API body limit still reaches the provider", async () => {
  const { CLAUDE } = await import("../src/llm/claude.ts");
  const originalApi = CLAUDE.api;
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  s.put("account", "a", { id: "a", provider: "claude", label: "a" });
  s.put("credential", "a", {
    accountId: "a",
    accessToken: "t",
    refreshToken: "r",
    expiresAt: Date.now() + 3600000,
    holder: "n",
  });
  let received = 0;
  const upstream = Bun.serve({
    port: 0,
    maxRequestBodySize: 64 * 1024 * 1024,
    fetch: async (req) => {
      received = (await req.arrayBuffer()).byteLength;
      return Response.json({});
    },
  });
  CLAUDE.api = `http://127.0.0.1:${upstream.port}`;
  const daemon = await startDaemon(s);
  try {
    // A long Codex session full of screenshots outgrew the old 16 MiB limit.
    const body = JSON.stringify({ model: "sonnet", padding: "x".repeat(20 * 1024 * 1024) });
    const response = await fetch(`http://127.0.0.1:${daemon.loopback.port}/anthropic/v1/messages`, {
      method: "POST",
      body,
    });
    expect(response.status).toBe(200);
    expect(received).toBe(body.length);
  } finally {
    await daemon.stop();
    CLAUDE.api = originalApi;
    upstream.stop(true);
    s.close();
  }
});

test("a SQLite error in a request logs its code, message and free space, and the client gets a generic error", async () => {
  const { s, handler, call } = testDaemon();
  handler.get("/boom", () => {
    s.db.run("insert into missing values (1)");
    return new Response();
  });
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const res = await call("/boom?token=hidden");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "request failed" });
    const line = error.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(line).toMatch(
      /^request failed: GET \/boom: SQLiteError: no such table: missing \(SQLITE_ERROR; .* GiB free in .*, .* GiB free in .*\)$/,
    );
    expect(line).not.toContain("hidden");
  } finally {
    error.mockRestore();
  }
});

test("the daemon's own startup node write pokes peers", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  s.put("node", "n", { id: "n" }); // an older daemon's record: the start rewrites it with this release
  let poked!: () => void;
  const poke = new Promise<void>((resolve) => (poked = resolve));
  const peer = Bun.serve({
    port: 0,
    fetch: (req) => {
      if (new URL(req.url).pathname === "/peer/poke") poked();
      return new Response("not found", { status: 404 });
    },
  });
  addPeer(s, "b", `http://127.0.0.1:${peer.port}`, "peer-token");
  const daemon = await startDaemon(s);
  try {
    await poke;
  } finally {
    await daemon.stop();
    peer.stop(true);
    s.close();
  }
});

test("a project written after start reaches open sessions' tool lists and the skill links at once", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  const daemon = await startDaemon(s);
  try {
    const tools = new Promise<void>((resolve) =>
      spyOn(daemon.ctx.gateway, "toolsChanged").mockImplementation(() => resolve()),
    );
    const skills = new Promise<void>((resolve) => spyOn(daemon.ctx.skills, "soon").mockImplementation(() => resolve()));
    s.put("project", "acme/web", { id: "acme/web" });
    // Microtasks only: a timer-driven reaction loses to this zero-delay timer.
    const timer = new Promise((resolve) => setTimeout(() => resolve("timer"), 0));
    expect(await Promise.race([Promise.all([tools, skills]).then(() => "reacted"), timer])).toBe("reacted");
  } finally {
    await daemon.stop();
    s.close();
  }
});
