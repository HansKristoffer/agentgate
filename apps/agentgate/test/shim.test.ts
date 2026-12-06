import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer, WebStandardStreamableHTTPServerTransport, type Server } from "@modelcontextprotocol/server";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, makeCtx } from "../src/daemon.ts";
import { parseRemote } from "../src/git.ts";
import { DAEMON_DOWN, buildShim } from "../src/mcp/shim.ts";
import { newInstance } from "../src/mcp/templates.ts";
import { Store } from "../src/store.ts";

/** agentgate's own tools, which every session gets. */
const BUILTIN = ["agentgate__agents_md_read", "agentgate__agents_md_write"];

test("git remotes normalise to owner/repo", () => {
  expect(parseRemote("git@github.com:Lullu-ai/lullu.git")).toBe("Lullu-ai/lullu");
  expect(parseRemote("https://github.com/Geysier/gey-mono")).toBe("Geysier/gey-mono");
  expect(parseRemote("https://github.com/Geysier/gey-mono.git/\n")).toBe("Geysier/gey-mono");
  expect(parseRemote("ssh://git@github.com:22/Serpier/serpier-mono.git")).toBe("Serpier/serpier-mono");
  expect(parseRemote("https://x-access-token:abc@github.com/o/r.git")).toBe("o/r");
  expect(parseRemote("not a remote")).toBeUndefined();
});

async function connectTo(server: Server) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

test("a daemon that is down gives an empty but valid server", async () => {
  const { server, close } = await buildShim(tmpdir(), "http://127.0.0.1:1", { AGENTGATE_PROJECT: "o/r" });
  const client = await connectTo(server);
  expect((await client.listTools()).tools).toEqual([]);
  expect(client.getInstructions()).toBe(DAEMON_DOWN);
  await client.close();
  await close();
});

// End to end: two fake "PostHog" upstreams, a daemon, and a shim per repo.
const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => servers.forEach((x) => x.stop(true)));

function fakeUpstream(projectName: string) {
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const mcp = new McpServer({ name: "fake", version: "0" }, { instructions: `Data for ${projectName}` });
      mcp.registerTool("whoami", { description: "which project" }, async () => ({
        content: [{ type: "text", text: `${projectName}:${req.headers.get("x-posthog-project-id")}` }],
      }));
      const t = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp.connect(t);
      return t.handleRequest(req);
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/mcp`;
}

test("each repo reaches its own instance under the same alias; * servers reach both; mapping changes notify", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "t");
  const add = (id: string, url: string, projectId: string) =>
    s.put("mcp", id, newInstance({ id, url, headers: { "x-posthog-project-id": projectId } }));
  add("posthog-a", fakeUpstream("A"), "1");
  add("posthog-b", fakeUpstream("B"), "2");
  add("docs", fakeUpstream("docs"), "0");
  s.put("project", "*", { id: "*", mcp: { docs: "docs" } });
  s.put("project", "o/a", { id: "o/a", mcp: { posthog: "posthog-a" } });
  s.put("project", "o/b", { id: "o/b", mcp: { posthog: "posthog-b" } });

  const ctx = makeCtx(s);
  const a = app(ctx);
  const daemon = Bun.serve({ port: 0, fetch: (req) => a.fetch(req, { listener: "loopback" }) });
  servers.push(daemon);
  const url = `http://127.0.0.1:${daemon.port}`;
  const cwd = mkdtempSync(join(tmpdir(), "agentgate-shim-"));

  const call = async (c: Client, name: string) =>
    ((await c.callTool({ name, arguments: {} })).content as { text: string }[])[0]!.text;

  const containerA = await buildShim(cwd, url, { AGENTGATE_PROJECT: "o/a" });
  const containerB = await buildShim(cwd, url, { AGENTGATE_PROJECT: "o/b" });
  const shimA = await connectTo(containerA.server);
  const shimB = await connectTo(containerB.server);
  expect((await shimA.listTools()).tools.map((t) => t.name)).toEqual([...BUILTIN, "docs__whoami", "posthog__whoami"]);
  expect(await call(shimA, "posthog__whoami")).toBe("A:1");
  expect(await call(shimB, "posthog__whoami")).toBe("B:2");
  expect(await call(shimB, "docs__whoami")).toBe("docs:0");
  expect(shimA.getInstructions()).toContain("## posthog\nData for A");

  // A mapping change reaches the running session.
  const changed = new Promise<void>((r) => shimA.setNotificationHandler("notifications/tools/list_changed", () => r()));
  s.put("project", "o/a", { id: "o/a", mcp: { posthog: "posthog-a", analytics: "posthog-b" } });
  ctx.gateway.toolsChanged();
  await changed;
  expect((await shimA.listTools()).tools.map((t) => t.name)).toContain("analytics__whoami");
  await shimA.close();
  await shimB.close();
  await containerA.close();
  await containerB.close();
  await ctx.gateway.close();
  s.close();
  rmSync(cwd, { recursive: true, force: true });
});

test("a mapping change reaches a session that sat idle longer than the handshake deadline", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "t");
  s.put("mcp", "docs", newInstance({ id: "docs", url: fakeUpstream("docs") }));
  s.put("project", "o/r", { id: "o/r", mcp: { docs: "docs" } });
  const ctx = makeCtx(s),
    handler = app(ctx);
  const daemon = Bun.serve({ port: 0, fetch: (req) => handler.fetch(req, { listener: "loopback" }) });
  const shim = await buildShim(
    tmpdir(),
    `http://127.0.0.1:${daemon.port}`,
    { AGENTGATE_PROJECT: "o/r" },
    { handshakeMs: 200, reconnectMs: 60_000 },
  );
  const client = await connectTo(shim.server);
  try {
    // The deadline is a real timer on the notification stream's request, so only real time passing exercises it.
    await Bun.sleep(500);
    const changed = new Promise<void>((r) =>
      client.setNotificationHandler("notifications/tools/list_changed", () => r()),
    );
    s.put("project", "o/r", { id: "o/r", mcp: { docs: "docs", more: "docs" } });
    ctx.gateway.toolsChanged();
    await changed;
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("more__whoami");
  } finally {
    await client.close();
    await shim.close();
    await ctx.gateway.close();
    daemon.stop(true);
    s.close();
  }
});

test("forwarded calls carry the client that made them, also after the daemon forgot the session", async () => {
  const gateway = await gatewayWith(countingUpstream(0).url);
  const container = await gateway.shim();
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "claude-code", title: "Claude Code", version: "2.1.0" });
  await Promise.all([container.server.connect(a), client.connect(b)]);
  const caller = async () => {
    const result = await client.callTool({ name: "brain__caller", arguments: {} });
    expect(result.isError).not.toBe(true);
    return JSON.parse((result.content as { text: string }[])[0]!.text);
  };
  try {
    expect(await caller()).toEqual({ name: "claude-code", title: "Claude Code", version: "2.1.0" });
    // The call the daemon refused for a forgotten session never ran, so it succeeds on the first try.
    gateway.s.now = () => Date.now() + 31 * 60_000;
    await gateway.ctx.gateway.maintain();
    expect(await caller()).toEqual({ name: "claude-code", title: "Claude Code", version: "2.1.0" });
  } finally {
    await client.close();
    await container.close();
    await gateway.done();
  }
});

test("a stdio server that ignores its closed stdin is gone after the shim is told to stop", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  const cwd = mkdtempSync(join(tmpdir(), "agentgate-exit-")),
    pidFile = join(cwd, "pid");
  // The fixture server, kept alive by a timer after stdin closes.
  const server = `await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1 << 30);
await import(${JSON.stringify(join(import.meta.dir, "fixtures", "mcp.ts"))});`;
  s.put(
    "mcp",
    "stubborn",
    newInstance({ id: "stubborn", command: process.execPath, args: ["-e", server], mode: "perSession" }),
  );
  s.put("project", "*", { id: "*", mcp: { stubborn: "stubborn" } });
  const ctx = makeCtx(s),
    handler = app(ctx);
  const daemon = Bun.serve({ port: 0, fetch: (req) => handler.fetch(req, { listener: "loopback" }) });
  const shimModule = join(import.meta.dir, "..", "src", "mcp", "shim.ts");
  const shim = Bun.spawn(
    [
      process.execPath,
      "-e",
      `await (await import(${JSON.stringify(shimModule)})).runShim("http://127.0.0.1:${daemon.port}")`,
    ],
    { cwd, env: { ...process.env, AGENTGATE_PROJECT: "*" }, stdin: "pipe", stdout: "pipe", stderr: "ignore" },
  );
  let pid: number | undefined;
  try {
    // The shim answers its client only after its per-session servers started.
    shim.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      })}\n`,
    );
    await shim.stdin.flush();
    const reader = shim.stdout.getReader();
    for (let out = ""; !out.includes('"id":1');) out += new TextDecoder().decode((await reader.read()).value);
    reader.releaseLock();
    pid = Number(await Bun.file(pidFile).text());
    shim.kill("SIGTERM");
    await shim.exited;
    expect(() => process.kill(pid!, 0)).toThrow();
  } finally {
    shim.kill("SIGKILL");
    try {
      if (pid) process.kill(pid, "SIGKILL");
    } catch {}
    await ctx.gateway.close();
    daemon.stop(true);
    s.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

/** An upstream that counts its tools/list requests, answers them after `delayMs`, and echoes who called. */
function countingUpstream(delayMs: number) {
  const seen = { lists: 0 };
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = req.method === "POST" ? await req.clone().text() : "";
      if (body.includes('"tools/list"')) {
        seen.lists++;
        await Bun.sleep(delayMs);
      }
      const mcp = new McpServer({ name: "counting", version: "0" });
      mcp.registerTool("caller", { description: "who called" }, async (ctx) => ({
        content: [{ type: "text", text: JSON.stringify(ctx.mcpReq._meta?.["dev.agentgate/client"] ?? null) }],
      }));
      const t = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp.connect(t);
      return t.handleRequest(req);
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/mcp`, seen };
}

async function gatewayWith(upstreamUrl: string) {
  const s = new Store(":memory:");
  s.setLocal("node", "t");
  s.put("mcp", "brain", newInstance({ id: "brain", url: upstreamUrl }));
  s.put("project", "o/r", { id: "o/r", mcp: { brain: "brain" } });
  const ctx = makeCtx(s);
  const a = app(ctx);
  const daemon = Bun.serve({ port: 0, fetch: (req) => a.fetch(req, { listener: "loopback" }) });
  servers.push(daemon);
  const cwd = mkdtempSync(join(tmpdir(), "agentgate-shim-"));
  const shim = (env: Record<string, string> = {}) =>
    buildShim(cwd, `http://127.0.0.1:${daemon.port}`, { AGENTGATE_PROJECT: "o/r", ...env });
  const done = async () => {
    await ctx.gateway.close();
    s.close();
    rmSync(cwd, { recursive: true, force: true });
  };
  return { s, ctx, shim, done };
}

test("sessions list each upstream's tools once, and parallel first calls share that listing", async () => {
  const upstream = countingUpstream(300);
  const gateway = await gatewayWith(upstream.url);

  const first = await gateway.shim();
  const firstClient = await connectTo(first.server);
  const calls = await Promise.all(
    Array.from({ length: 10 }, () => firstClient.callTool({ name: "brain__caller", arguments: {} })),
  );
  expect(calls.every((call) => !call.isError)).toBe(true);
  expect((await firstClient.listTools()).tools.map((tool) => tool.name)).toEqual([...BUILTIN, "brain__caller"]);

  const second = await gateway.shim();
  const secondClient = await connectTo(second.server);
  expect((await secondClient.listTools()).tools.map((tool) => tool.name)).toEqual([...BUILTIN, "brain__caller"]);

  expect(upstream.seen.lists).toBe(1);

  await firstClient.close();
  await secondClient.close();
  await first.close();
  await second.close();
  await gateway.done();
});

test("active MCP calls survive idle sweeps and cached tools acquire a new connection after idle close", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "test");
  s.put("mcp", "fake", newInstance({ id: "fake", url: fakeUpstream("idle") }));
  s.put("project", "*", { id: "*", mcp: { fake: "fake" } });
  const ctx = makeCtx(s),
    handler = app(ctx);
  const daemon = Bun.serve({ port: 0, fetch: (req) => handler.fetch(req, { listener: "loopback" }) });
  const shim = await buildShim(tmpdir(), `http://127.0.0.1:${daemon.port}`, { AGENTGATE_PROJECT: "*" });
  const client = await connectTo(shim.server);
  try {
    await client.listTools();
    const before = ctx.gateway.upstreams.get("fake")?.state;
    let time = Date.now();
    s.now = () => time;
    for (let i = 0; i < 3; i++) {
      time += 9 * 60000;
      await client.callTool({ name: "fake__whoami" });
      await ctx.gateway.maintain();
      expect(ctx.gateway.upstreams.get("fake")?.state).toBe(before);
    }
    time += 11 * 60000;
    await ctx.gateway.maintain();
    expect(ctx.gateway.upstreams.get("fake")).toBeUndefined();
    const result = await client.callTool({ name: "fake__whoami" });
    expect(result.isError).not.toBe(true);
    expect(ctx.gateway.upstreams.get("fake")?.state).not.toBe(before);
    s.put("project", "*", { id: "*", mcp: {} });
    const removed = await client.callTool({ name: "fake__whoami" });
    expect(removed.isError).toBe(true);
  } finally {
    await client.close();
    await shim.close();
    await ctx.gateway.close();
    daemon.stop(true);
    s.close();
  }
});

test("one hung server does not cost a new session the daemon and every other server", async () => {
  // Answers nothing until the test ends.
  const answer = Promise.withResolvers<Response>();
  const hung = Bun.serve({ port: 0, fetch: () => answer.promise });
  servers.push(hung);
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  s.put("mcp", "good", newInstance({ id: "good", url: fakeUpstream("good") }));
  s.put("mcp", "hung", newInstance({ id: "hung", url: `http://127.0.0.1:${hung.port}/mcp` }));
  s.put("project", "*", { id: "*", mcp: { good: "good", hung: "hung" } });
  const ctx = makeCtx(s),
    handler = app(ctx),
    daemon = Bun.serve({ port: 0, fetch: (req) => handler.fetch(req, { listener: "loopback" }) });
  ctx.gateway.sessionWait = 250;
  const shim = await buildShim(
    tmpdir(),
    `http://127.0.0.1:${daemon.port}`,
    { AGENTGATE_PROJECT: "*" },
    { reconnectMs: 60_000 },
  );
  const client = await connectTo(shim.server);
  try {
    expect(client.getInstructions()).toContain("Data for good");
  } finally {
    answer.resolve(new Response("gone", { status: 503 }));
    await client.close();
    await shim.close();
    await ctx.gateway.close();
    daemon.stop(true);
    s.close();
  }
});

test("a running shim polls for a daemon that starts late or restarts, and only while it has no connection", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  s.put("mcp", "fake", newInstance({ id: "fake", url: fakeUpstream("recovered") }));
  s.put("project", "*", { id: "*", mcp: { fake: "fake" } });
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("reserve") });
  const port = reserve.port!;
  reserve.stop(true);
  const shim = await buildShim(tmpdir(), `http://127.0.0.1:${port}`, { AGENTGATE_PROJECT: "*" }, { reconnectMs: 10 });
  const client = await connectTo(shim.server);
  expect((await client.listTools()).tools).toEqual([]);
  const reconnected = new Promise<void>((r) =>
    client.setNotificationHandler("notifications/tools/list_changed", () => r()),
  );
  let reads = 0;
  const start = () => {
    const ctx = makeCtx(s),
      handler = app(ctx);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch: (req) => {
        if (new URL(req.url).pathname === "/api/shim") reads++;
        return handler.fetch(req, { listener: "loopback" });
      },
    });
    return { ctx, server };
  };
  let daemon = start();
  const untilTools = async () => {
    for (let i = 0; i < 100; i++) {
      if ((await client.listTools()).tools.length) return;
      await Bun.sleep(20);
    }
    throw new Error("shim did not recover");
  };
  try {
    // Nothing but the timer asks for the daemon here.
    await reconnected;
    // Ten poll intervals pass while connected: the reconnect read the configuration once, the timer never.
    await Bun.sleep(100);
    expect(reads).toBe(1);
    await untilTools();
    await daemon.ctx.gateway.close();
    daemon.server.stop(true);
    daemon = start();
    await untilTools();
    expect((await client.callTool({ name: "fake__whoami" })).isError).not.toBe(true);
  } finally {
    await client.close();
    await shim.close();
    await daemon.ctx.gateway.close();
    daemon.server.stop(true);
    s.close();
  }
});

test("per-session children use each worktree, reconcile mappings, and forward cancellation/progress", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "test");
  const cwd = mkdtempSync(join(tmpdir(), "agentgate-child-"));
  const starts = join(cwd, "starts");
  const fixture = join(import.meta.dir, "fixtures", "mcp.ts");
  s.put(
    "mcp",
    "local",
    newInstance({
      id: "local",
      command: process.execPath,
      args: [
        "-e",
        `require("node:fs").appendFileSync(${JSON.stringify(starts)}, "x"); await import(${JSON.stringify(fixture)})`,
      ],
      mode: "perSession",
    }),
  );
  s.put("project", "*", { id: "*", mcp: { local: "local" } });
  const ctx = makeCtx(s),
    handler = app(ctx);
  const daemon = Bun.serve({ port: 0, fetch: (req) => handler.fetch(req, { listener: "loopback" }) });
  const shim = await buildShim(cwd, `http://127.0.0.1:${daemon.port}`, { AGENTGATE_PROJECT: "*" });
  const client = await connectTo(shim.server);
  try {
    const result = await client.callTool({ name: "local__cwd" });
    expect((result.content as { text: string }[])[0]!.text).toBe(realpathSync(cwd));
    const abort = new AbortController();
    let progress = false;
    const slow = client.callTool(
      { name: "local__slow" },
      {
        signal: abort.signal,
        onprogress: () => {
          progress = true;
          abort.abort();
        },
      },
    );
    await expect(slow).rejects.toThrow();
    expect(progress).toBe(true);
    for (let i = 0; i < 100 && !(await Bun.file(join(cwd, "cancelled")).exists()); i++) await Bun.sleep(10);
    expect(await Bun.file(join(cwd, "cancelled")).text()).toBe("yes");
    // A new label or tool filter reaches the session without starting the server again.
    s.put("mcp", "local", { ...s.get("mcp", "local")!, label: "Local", tools: ["cwd"] });
    ctx.gateway.toolsChanged();
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([...BUILTIN, "local__cwd"]);
    expect(await Bun.file(starts).text()).toBe("x");
    s.put("project", "*", { id: "*", mcp: {} });
    ctx.gateway.toolsChanged();
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(BUILTIN);
  } finally {
    await client.close();
    await shim.close();
    await ctx.gateway.close();
    daemon.stop(true);
    s.close();
  }
});

test("a per-session server that fails to start is not started again on every reconcile, until its config changes", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  const cwd = mkdtempSync(join(tmpdir(), "agentgate-failing-")),
    starts = join(cwd, "starts");
  const failing = (n: number) =>
    newInstance({ id: "failing", command: "/bin/sh", args: ["-c", `echo ${n} >> ${starts}`], mode: "perSession" });
  s.put("mcp", "failing", failing(1));
  s.put("project", "*", { id: "*", mcp: { failing: "failing" } });
  const ctx = makeCtx(s),
    handler = app(ctx);
  const daemon = Bun.serve({ port: 0, fetch: (req) => handler.fetch(req, { listener: "loopback" }) });
  const shim = await buildShim(cwd, `http://127.0.0.1:${daemon.port}`, { AGENTGATE_PROJECT: "*" }, { reconnectMs: 10 });
  const client = await connectTo(shim.server);
  const tried = async () => (await Bun.file(starts).text()).trim().split("\n");
  try {
    for (let i = 0; i < 20; i++) await client.listTools();
    expect(await tried()).toEqual(["1"]);
    s.put("mcp", "failing", failing(2));
    await client.listTools();
    expect(await tried()).toEqual(["1", "2"]);
  } finally {
    await client.close();
    await shim.close();
    await ctx.gateway.close();
    daemon.stop(true);
    s.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("shared long tools stay open during idle sweeps and carry cancellation/progress through both gateways", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "agentgate-shared-")),
    cancelled = join(cwd, "cancelled");
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  const instance = newInstance({
    id: "shared",
    command: process.execPath,
    args: [join(import.meta.dir, "fixtures", "mcp.ts")],
  });
  instance.env = { AGENTGATE_CANCEL_FILE: cancelled };
  s.put("mcp", "shared", instance);
  s.put("project", "*", { id: "*", mcp: { shared: "shared" } });
  const ctx = makeCtx(s),
    handler = app(ctx);
  const daemon = Bun.serve({ port: 0, fetch: (req) => handler.fetch(req, { listener: "loopback" }) });
  const shim = await buildShim(cwd, `http://127.0.0.1:${daemon.port}`, { AGENTGATE_PROJECT: "*" });
  const client = await connectTo(shim.server);
  let progressed!: () => void;
  const progress = new Promise<void>((r) => (progressed = r));
  const abort = new AbortController();
  try {
    await client.listTools();
    const task = client.callTool(
      { name: "shared__slow" },
      {
        signal: abort.signal,
        onprogress: () => progressed(),
      },
    );
    await progress;
    expect(ctx.gateway.upstreams.get("shared")?.calls).toBe(1);
    s.now = () => Date.now() + 31 * 60000;
    await ctx.gateway.maintain();
    expect(ctx.gateway.upstreams.get("shared")?.state.kind).toBe("connected");
    abort.abort();
    await expect(task).rejects.toThrow();
    for (let i = 0; i < 100 && !(await Bun.file(cancelled).exists()); i++) await Bun.sleep(10);
    expect(await Bun.file(cancelled).text()).toBe("yes");
  } finally {
    await client.close();
    await shim.close();
    await ctx.gateway.close();
    daemon.stop(true);
    s.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
