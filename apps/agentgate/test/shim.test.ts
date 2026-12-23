import { Client } from "@modelcontextprotocol/client";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { afterAll, afterEach, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, makeCtx } from "../src/daemon.ts";
import { parseRemote } from "../src/git.ts";
import { newInstance } from "../src/mcp/templates.ts";
import type { McpInstance } from "../src/store.ts";
import { cleanup, closeCtx, closedPort, onCleanup, programEnv, shimClient, testDaemon } from "./fixtures/daemon.ts";
import { isolated, mcpHome, SOURCE_MCP } from "./fixtures/mcp-program.ts";
import { removeTmp, tmp } from "./fixtures/tmp.ts";
import { until } from "./fixtures/until.ts";

afterAll(removeTmp);
afterEach(cleanup);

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

/** A served daemon whose project `project` maps each of `servers` under its own id. */
function daemonWith(servers: Record<string, McpInstance>, project = "*") {
  const d = testDaemon();
  for (const [id, instance] of Object.entries(servers)) d.s.put("mcp", id, instance);
  d.s.put("project", project, { id: project, mcp: Object.fromEntries(Object.keys(servers).map((id) => [id, id])) });
  return { ...d, url: d.serve().url };
}

test("a daemon that is down gives an empty but valid server", async () => {
  const { client } = await shimClient("http://127.0.0.1:1", { AGENTGATE_PROJECT: "o/r" });
  expect((await client.listTools()).tools).toEqual([]);
  expect(client.getInstructions()).toStartWith("agentgate daemon is not running on this machine");
});

// Upstream MCP servers, stopped once the file is done.
const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => servers.forEach((x) => x.stop(true)));

function fakeUpstream(projectName: string, tool = "whoami") {
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const mcp = new McpServer({ name: "fake", version: "0" }, { instructions: `Data for ${projectName}` });
      mcp.registerTool(tool, { description: "which project" }, async () => ({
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

test("Antigravity can list and call tools after adding its own MCP prefix", async () => {
  const tool = "organizationgroup.member-invitation-cancel";
  const { url } = daemonWith({ directory: newInstance({ id: "directory", url: fakeUpstream("A", tool) }) });
  const env = { AGENTGATE_PROJECT: "*" };
  const agy = new Client({ name: "antigravity-client", version: "1" });
  await shimClient(url, env, {}, tmpdir(), agy);
  const listed = (await agy.listTools()).tools.find((t) => t.name.startsWith("directory__"))!;
  expect(`mcp_agentgate_${listed.name}`).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  expect((await agy.callTool({ name: listed.name, arguments: {} })).content).toEqual([
    { type: "text", text: "A:null" },
  ]);
  const { client } = await shimClient(url, env);
  expect((await client.listTools()).tools.map((t) => t.name)).toContain(`directory__${tool}`);
});

test("a session gets as much of its servers' instructions as its Claude Code keeps", async () => {
  const instructions = "A line about when to use this server.\n".repeat(100);
  const server = (id: string) => ({ ...newInstance({ id, url: fakeUpstream(id) }), instructions });
  const { url } = daemonWith({ one: server("one"), two: server("two") });
  const length = async (limit?: string) => {
    const env = { AGENTGATE_PROJECT: "*", ...(limit && { CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: limit }) };
    return (await shimClient(url, env)).client.getInstructions()!.length;
  };
  expect(await length()).toBeLessThanOrEqual(4000);
  expect(await length("16384")).toBeGreaterThan(2 * instructions.trim().length);
  expect(await length("2000")).toBeLessThanOrEqual(2000);
  expect(await length("not a number")).toBeLessThanOrEqual(4000);
});

test("each repo reaches its own instance under the same alias; * servers reach both; mapping changes notify", async () => {
  const { s, ctx, serve } = testDaemon();
  const add = (id: string, url: string, projectId: string) =>
    s.put("mcp", id, newInstance({ id, url, headers: { "x-posthog-project-id": projectId } }));
  add("posthog-a", fakeUpstream("A"), "1");
  add("posthog-b", fakeUpstream("B"), "2");
  add("docs", fakeUpstream("docs"), "0");
  s.put("project", "*", { id: "*", mcp: { docs: "docs" } });
  s.put("project", "o/a", { id: "o/a", mcp: { posthog: "posthog-a" } });
  s.put("project", "o/b", { id: "o/b", mcp: { posthog: "posthog-b" } });
  const { url } = serve();

  const call = async (c: Client, name: string) =>
    ((await c.callTool({ name, arguments: {} })).content as { text: string }[])[0]!.text;

  const shimA = (await shimClient(url, { AGENTGATE_PROJECT: "o/a" })).client;
  const shimB = (await shimClient(url, { AGENTGATE_PROJECT: "o/b" })).client;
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
});

test("a mapping change reaches a session that sat idle longer than the handshake deadline", async () => {
  const { s, ctx, url } = daemonWith({ docs: newInstance({ id: "docs", url: fakeUpstream("docs") }) }, "o/r");
  const { client } = await shimClient(url, { AGENTGATE_PROJECT: "o/r" }, { handshakeMs: 200, reconnectMs: 60_000 });
  // The deadline is a real timer on the notification stream's request, so only real time passing exercises it.
  await Bun.sleep(500);
  const changed = new Promise<void>((r) =>
    client.setNotificationHandler("notifications/tools/list_changed", () => r()),
  );
  s.put("project", "o/r", { id: "o/r", mcp: { docs: "docs", more: "docs" } });
  ctx.gateway.toolsChanged();
  await changed;
  expect((await client.listTools()).tools.map((t) => t.name)).toContain("more__whoami");
});

test("forwarded calls carry the client that made them, also after the daemon forgot the session", async () => {
  const { s, ctx, url } = daemonWith({ brain: newInstance({ id: "brain", url: countingUpstream(0).url }) });
  const agent = new Client({ name: "claude-code", title: "Claude Code", version: "2.1.0" });
  const { client } = await shimClient(url, { AGENTGATE_PROJECT: "*" }, {}, tmpdir(), agent);
  const caller = async () => {
    const result = await client.callTool({ name: "brain__caller", arguments: {} });
    expect(result.isError).not.toBe(true);
    return JSON.parse((result.content as { text: string }[])[0]!.text);
  };
  expect(await caller()).toEqual({ name: "claude-code", title: "Claude Code", version: "2.1.0" });
  // The call the daemon refused for a forgotten session never ran, so it succeeds on the first try.
  s.now = () => Date.now() + 31 * 60_000;
  await ctx.gateway.maintain();
  expect(await caller()).toEqual({ name: "claude-code", title: "Claude Code", version: "2.1.0" });
});

test("a stdio server that ignores its closed stdin is gone after the shim is told to stop", async () => {
  const cwd = tmp(),
    pidFile = join(cwd, "pid");
  // The fixture server, kept alive by a timer after stdin closes.
  const server = `await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1 << 30);
await import(${JSON.stringify(join(import.meta.dir, "fixtures", "mcp.ts"))});`;
  const { url } = daemonWith({
    stubborn: newInstance({ id: "stubborn", command: process.execPath, args: ["-e", server], mode: "perSession" }),
  });
  const home = mcpHome();
  const shim = Bun.spawn(SOURCE_MCP, {
    cwd,
    env: isolated({ ...programEnv(url, home), AGENTGATE_PROJECT: "*" }),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  let pid: number | undefined;
  onCleanup(() => {
    shim.kill("SIGKILL");
    try {
      if (pid) process.kill(pid, "SIGKILL");
    } catch {}
  });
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
  await until(() => {
    try {
      return !process.kill(pid!, 0);
    } catch {
      return true;
    }
  }, "the server to end");
});

/** An upstream that counts its tools/list requests, answers them after `delayMs`, and echoes who called. Its `hold`
 * tool counts its calls and answers only once cancelled. */
function countingUpstream(delayMs: number) {
  const seen = { lists: 0, holds: 0 };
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
      mcp.registerTool("hold", { description: "answers once cancelled" }, async (ctx) => {
        seen.holds++;
        const { signal } = ctx.mcpReq;
        await new Promise((resolve) => (signal.aborted ? resolve(0) : signal.addEventListener("abort", resolve)));
        return { content: [{ type: "text", text: "cancelled" }] };
      });
      const t = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp.connect(t);
      return t.handleRequest(req);
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/mcp`, seen };
}

test("sessions list each upstream's tools once, and parallel first calls share that listing", async () => {
  const upstream = countingUpstream(300);
  const { url } = daemonWith({ brain: newInstance({ id: "brain", url: upstream.url }) });

  const first = (await shimClient(url, { AGENTGATE_PROJECT: "*" })).client;
  const calls = await Promise.all(
    Array.from({ length: 10 }, () => first.callTool({ name: "brain__caller", arguments: {} })),
  );
  expect(calls.every((call) => !call.isError)).toBe(true);
  expect((await first.listTools()).tools.map((tool) => tool.name)).toEqual([
    ...BUILTIN,
    "brain__caller",
    "brain__hold",
  ]);

  const second = (await shimClient(url, { AGENTGATE_PROJECT: "*" })).client;
  expect((await second.listTools()).tools.map((tool) => tool.name)).toEqual([
    ...BUILTIN,
    "brain__caller",
    "brain__hold",
  ]);

  expect(upstream.seen.lists).toBe(1);
});

test("a call whose connection to the daemon is lost mid-flight reaches the upstream exactly once", async () => {
  const upstream = countingUpstream(0);
  const { url } = daemonWith({ brain: newInstance({ id: "brain", url: upstream.url }) });
  // Stands between the shim and the daemon, and breaks the call's answer off once the call reached the upstream. The
  // daemon is still there, but the shim cannot know whether the tool ran, so it must not send it again.
  let sent = 0;
  const proxy = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: async (req) => {
      const body = req.method === "POST" ? await req.text() : undefined;
      const { pathname, search } = new URL(req.url);
      const forwarded = fetch(`${url}${pathname}${search}`, {
        method: req.method,
        headers: req.headers,
        body,
        signal: req.signal,
      });
      if (!body?.includes('"tools/call"')) return forwarded;
      sent++;
      forwarded.catch(() => {}); // aborted with the connection
      await until(() => upstream.seen.holds, "the call to reach the upstream");
      const broken = new ReadableStream({ start: (c) => c.error(new Error("connection lost")) });
      return new Response(broken, { headers: { "content-type": "application/json" } });
    },
  });
  onCleanup(() => proxy.stop(true));
  const { client } = await shimClient(
    `http://127.0.0.1:${proxy.port}`,
    { AGENTGATE_PROJECT: "*" },
    { reconnectMs: 60_000 },
  );
  await client.listTools();

  const call = client.callTool({ name: "brain__hold", arguments: {} }).then(
    (r) => (r.isError ? "failed" : "answered"),
    () => "failed",
  );
  expect(await call).toBe("failed");
  expect([sent, upstream.seen.holds]).toEqual([1, 1]);
});

test("active MCP calls survive idle sweeps and cached tools acquire a new connection after idle close", async () => {
  const { s, ctx, url } = daemonWith({ fake: newInstance({ id: "fake", url: fakeUpstream("idle") }) });
  const { client } = await shimClient(url, { AGENTGATE_PROJECT: "*" });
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
});

test("one hung server does not cost a new session the daemon and every other server", async () => {
  // Answers nothing until the test ends.
  const answer = Promise.withResolvers<Response>();
  const hung = Bun.serve({ port: 0, fetch: () => answer.promise });
  servers.push(hung);
  const { ctx, url } = daemonWith({
    good: newInstance({ id: "good", url: fakeUpstream("good") }),
    hung: newInstance({ id: "hung", url: `http://127.0.0.1:${hung.port}/mcp` }),
  });
  ctx.gateway.sessionWait = 250;
  const { client } = await shimClient(url, { AGENTGATE_PROJECT: "*" }, { reconnectMs: 60_000 });
  onCleanup(() => answer.resolve(new Response("gone", { status: 503 })));
  expect(client.getInstructions()).toContain("Data for good");
});

test("a running shim polls for a daemon that starts late or restarts, and only while it has no connection", async () => {
  const { s } = daemonWith({ fake: newInstance({ id: "fake", url: fakeUpstream("recovered") }) });
  const port = closedPort();
  const { client } = await shimClient(`http://127.0.0.1:${port}`, { AGENTGATE_PROJECT: "*" }, { reconnectMs: 10 });
  expect((await client.listTools()).tools).toEqual([]);
  const reconnected = new Promise<void>((r) =>
    client.setNotificationHandler("notifications/tools/list_changed", () => r()),
  );
  let starts = 0;
  // A daemon for the same store on the port the shim knows; stopped by the test or after it.
  const start = () => {
    const ctx = makeCtx(s),
      handler = app(ctx);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch: (req) => {
        if (new URL(req.url).pathname === "/api/session") starts++;
        return handler.fetch(req, { listener: "loopback" });
      },
    });
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      server.stop(true);
      await closeCtx(ctx);
    };
    onCleanup(stop);
    return stop;
  };
  const stop = start();
  const recovered = () => until(async () => (await client.listTools()).tools.length, "the shim to recover");
  // Nothing but the timer asks for the daemon here.
  await reconnected;
  // Ten poll intervals pass while connected: it started one session, and the timer no more.
  await Bun.sleep(100);
  expect(starts).toBe(1);
  await recovered();
  await stop();
  start();
  await recovered();
  expect((await client.callTool({ name: "fake__whoami" })).isError).not.toBe(true);
});

test("per-session children use each worktree, reconcile mappings, and forward cancellation/progress", async () => {
  const cwd = tmp();
  const starts = join(cwd, "starts");
  const fixture = join(import.meta.dir, "fixtures", "mcp.ts");
  const { s, ctx, url } = daemonWith({
    local: newInstance({
      id: "local",
      command: process.execPath,
      args: [
        "-e",
        `require("node:fs").appendFileSync(${JSON.stringify(starts)}, "x"); await import(${JSON.stringify(fixture)})`,
      ],
      mode: "perSession",
    }),
  });
  const { client } = await shimClient(url, { AGENTGATE_PROJECT: "*" }, {}, cwd);
  const result = await client.callTool({ name: "local__cwd" });
  expect((result.content as { text: string }[])[0]!.text).toBe(realpathSync(cwd));
  // The change can land before the daemon tells anyone.
  s.put("mcp", "local", { ...s.get("mcp", "local")!, tools: ["slow"] });
  expect((await client.callTool({ name: "local__cwd" })).isError).toBe(true);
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
  await until(() => Bun.file(join(cwd, "cancelled")).exists(), "the child to see the cancellation", 1_000);
  expect(await Bun.file(join(cwd, "cancelled")).text()).toBe("yes");
  // A new label or tool filter reaches the session without starting the server again.
  s.put("mcp", "local", { ...s.get("mcp", "local")!, label: "Local", tools: ["cwd"] });
  ctx.gateway.toolsChanged();
  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([...BUILTIN, "local__cwd"]);
  expect(await Bun.file(starts).text()).toBe("x");
  s.put("project", "*", { id: "*", mcp: {} });
  ctx.gateway.toolsChanged();
  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(BUILTIN);
});

test("a per-session server that fails to start is not started again on every reconcile, until its config changes", async () => {
  const cwd = tmp(),
    starts = join(cwd, "starts");
  const failing = (n: number) =>
    newInstance({ id: "failing", command: "/bin/sh", args: ["-c", `echo ${n} >> ${starts}`], mode: "perSession" });
  const { s, url } = daemonWith({ failing: failing(1) });
  const { client } = await shimClient(url, { AGENTGATE_PROJECT: "*" }, { reconnectMs: 10 }, cwd);
  const tried = async () => (await Bun.file(starts).text()).trim().split("\n");
  for (let i = 0; i < 20; i++) await client.listTools();
  expect(await tried()).toEqual(["1"]);
  s.put("mcp", "failing", failing(2));
  await client.listTools();
  expect(await tried()).toEqual(["1", "2"]);
});

test("shared long tools stay open during idle sweeps and carry cancellation/progress through both gateways", async () => {
  const cwd = tmp(),
    cancelled = join(cwd, "cancelled");
  const instance = newInstance({
    id: "shared",
    command: process.execPath,
    args: [join(import.meta.dir, "fixtures", "mcp.ts")],
  });
  instance.env = { AGENTGATE_CANCEL_FILE: cancelled };
  const { s, ctx, url } = daemonWith({ shared: instance });
  const { client } = await shimClient(url, { AGENTGATE_PROJECT: "*" }, {}, cwd);
  const progress = Promise.withResolvers<void>();
  const abort = new AbortController();
  await client.listTools();
  const task = client.callTool(
    { name: "shared__slow" },
    { signal: abort.signal, onprogress: () => progress.resolve() },
  );
  await progress.promise;
  expect(ctx.gateway.upstreams.get("shared")?.calls).toBe(1);
  s.now = () => Date.now() + 31 * 60000;
  await ctx.gateway.maintain();
  expect(ctx.gateway.upstreams.get("shared")?.state.kind).toBe("connected");
  abort.abort();
  await expect(task).rejects.toThrow();
  await until(() => Bun.file(cancelled).exists(), "the server to see the cancellation", 1_000);
  expect(await Bun.file(cancelled).text()).toBe("yes");
});
