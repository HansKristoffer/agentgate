import { Client, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/client";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { afterAll, afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { app, makeCtx } from "../src/daemon.ts";
import type { StdioTransport } from "../src/mcp/gateway.ts";
import { newInstance } from "../src/mcp/templates.ts";
import { cleanup, closeCtx, closedPort, onCleanup, programEnv, shimClient, testDaemon } from "./fixtures/daemon.ts";
import { isolated, mcpHome, SOURCE_MCP } from "./fixtures/mcp-program.ts";
import { removeTmp, tmp } from "./fixtures/tmp.ts";
import { until } from "./fixtures/until.ts";

// `agentgate mcp` as the process a coding tool starts, and the servers of its session alone, which the daemon runs.

afterAll(removeTmp);
afterEach(cleanup);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    // A zombie still takes signals.
    return !existsSync("/proc") || !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};
const text = (r: Awaited<ReturnType<Client["callTool"]>>) => (r.content as { text: string }[])[0]!.text;

/** An upstream that counts its calls. `hold` answers once `release` is called. */
function upstream() {
  const seen = { calls: 0 };
  const held = Promise.withResolvers<void>();
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: async (req) => {
      const mcp = new McpServer({ name: "up", version: "0" }, { instructions: "Say “hei”.\nTwice." });
      mcp.registerTool("echo", { inputSchema: z.object({ text: z.string(), times: z.number() }) }, async (a) => {
        seen.calls++;
        return { content: [{ type: "text", text: a.text.repeat(a.times) }] };
      });
      mcp.registerTool("hold", {}, async () => {
        seen.calls++;
        await held.promise;
        return { content: [{ type: "text", text: "held" }] };
      });
      const t = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp.connect(t);
      return t.handleRequest(req);
    },
  });
  onCleanup(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/mcp`, seen, release: held.resolve };
}

/** A served daemon whose sessions all have `up`, with no limit on its results. */
function daemon(up = upstream()) {
  const d = testDaemon();
  d.s.put("mcp", "up", { ...newInstance({ id: "up", url: up.url }), maxResultChars: 0 });
  d.s.put("project", "*", { id: "*", mcp: { up: "up" } });
  return { ...d, up, url: d.serve().url };
}

const local = newInstance({
  id: "local",
  command: process.execPath,
  args: [join(import.meta.dir, "fixtures", "mcp.ts")],
  mode: "perSession",
});
const ANY = { AGENTGATE_PROJECT: "*" };
/** The processes of the sessions' own servers. */
const running = (ctx: ReturnType<typeof makeCtx>) =>
  [...ctx.gateway["sessions"].values()]
    .flatMap((session) => session.own?.sources() ?? [])
    .map(({ client }) => (client.transport as StdioTransport)["child"]!.pid!);
const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name);

test("a per-session server added while a call runs joins the session beside it, and ends with it", async () => {
  const { s, ctx, up, url } = daemon();
  const cwd = tmp();
  const { client, pid } = await shimClient(url, { ...ANY, FROM_THE_SESSION: "yes" }, {}, cwd);
  const held = client.callTool({ name: "up__hold" });
  await until(() => up.seen.calls, "the call to reach the upstream");
  let notices = 0;
  client.setNotificationHandler("notifications/tools/list_changed", () => void notices++);
  s.put("mcp", "local", local);
  s.put("project", "*", { id: "*", mcp: { up: "up", local: "local" } });
  ctx.gateway.toolsChanged();
  await until(() => notices, "the change to reach the tool");
  expect(await names(client)).toContain("local__cwd");
  // It runs where the session does, with what the coding tool gave it, not as the daemon.
  expect(text(await client.callTool({ name: "local__cwd" }))).toBe(realpathSync(cwd));
  expect(text(await client.callTool({ name: "local__env", arguments: { name: "FROM_THE_SESSION" } }))).toBe("yes");
  up.release();
  expect(text(await held)).toBe("held");
  expect(up.seen.calls).toBe(1);
  const [server] = running(ctx);
  expect(alive(server!)).toBe(true);
  await client.close();
  await until(() => !alive(pid) && !alive(server!), "the program and the server to exit");
  expect(ctx.gateway["sessions"].size).toBe(0);
});

test("a per-session server's program is looked for where the session runs, and one that isn't there costs nothing", async () => {
  const { s, url } = daemon();
  const bin = tmp();
  s.put("mcp", "local", { ...local, command: "agentgate-test-elsewhere", args: [] });
  s.put("project", "*", { id: "*", mcp: { up: "up", local: "local" } });
  writeFileSync(join(bin, "agentgate-test-elsewhere"), `#!/bin/sh\nexec "${process.execPath}" "${local.args![0]}"\n`);
  chmodSync(join(bin, "agentgate-test-elsewhere"), 0o755);
  const without = await shimClient(url, ANY);
  expect(await names(without.client)).toEqual(expect.not.arrayContaining(["local__cwd"]));
  expect(await names(without.client)).toContain("up__echo");
  const having = await shimClient(url, { ...ANY, PATH: `${bin}:${process.env.PATH}` });
  expect(await names(having.client)).toContain("local__cwd");
});

test("two sessions each have a server of their own", async () => {
  const { s, ctx, url } = daemon();
  s.put("mcp", "local", local);
  s.put("project", "*", { id: "*", mcp: { local: "local" } });
  const where = [tmp(), tmp()];
  const both = await Promise.all(where.map((cwd) => shimClient(url, ANY, {}, cwd)));
  const said = await Promise.all(both.map(({ client }) => client.callTool({ name: "local__cwd" }).then(text)));
  expect(said).toEqual(where.map((dir) => realpathSync(dir)));
  expect(new Set(running(ctx)).size).toBe(2);
});

test("a session's own server outlives idle time, but not a program that was killed", async () => {
  const { s, ctx, url } = daemon();
  ctx.gateway.goneAfter = 50;
  s.put("mcp", "local", local);
  s.put("project", "*", { id: "*", mcp: { local: "local" } });
  const { client, pid } = await shimClient(url, ANY);
  await until(() => [...ctx.gateway["sessions"].values()][0]?.streams, "the program to listen");
  const [server] = running(ctx);
  s.now = () => Date.now() + 31 * 60_000;
  await ctx.gateway.maintain();
  expect((await client.callTool({ name: "local__cwd" })).isError).not.toBe(true);
  expect(running(ctx)).toEqual([server!]);
  process.kill(pid, "SIGKILL");
  await until(() => !alive(server!), "the server to end");
  await until(() => ctx.gateway["sessions"].size === 0, "the session to end");
});

test("a slow per-session server joins the session once it is up", async () => {
  const { s, ctx, url } = daemon();
  ctx.gateway.sessionWait = 20;
  s.put("mcp", "local", {
    ...local,
    args: ["-e", `await Bun.sleep(400); await import(${JSON.stringify(local.args![0])})`],
  });
  s.put("project", "*", { id: "*", mcp: { local: "local" } });
  const agent = new Client({ name: "t", version: "0" });
  const told = new Promise<void>((r) => agent.setNotificationHandler("notifications/tools/list_changed", () => r()));
  await shimClient(url, ANY, {}, tmp(), agent);
  await told;
  expect(await names(agent)).toContain("local__cwd");
});

test("a program is only started away from the live install", () => {
  const good = { AGENTGATE_HOME: mcpHome(), AGENTGATE_PORT: "19999", AGENTGATE_DEV: "1" };
  expect(isolated(good)).toMatchObject(good);
  for (const bad of [
    { AGENTGATE_HOME: "" },
    { AGENTGATE_HOME: "/home/x/.config/agentgate" },
    { AGENTGATE_PORT: "7878" },
  ])
    expect(() => isolated({ ...good, ...bad })).toThrow();
  for (const missing of Object.keys(good)) expect(() => isolated({ ...good, [missing]: "" })).toThrow();
});

test("a daemon that comes up late with a per-session server gives the session its tools", async () => {
  const { s } = daemon();
  s.put("mcp", "local", local);
  s.put("project", "*", { id: "*", mcp: { local: "local" } });
  const port = closedPort();
  const { client } = await shimClient(`http://127.0.0.1:${port}`, ANY, { reconnectMs: 50 }, tmp());
  expect(await names(client)).toEqual([]);
  const ctx = makeCtx(s);
  const handler = app(ctx);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    fetch: (req) => handler.fetch(req, { listener: "loopback" }),
  });
  onCleanup(async () => {
    server.stop(true);
    await closeCtx(ctx);
  });
  await until(async () => (await names(client)).includes("local__cwd"), "the late daemon's tools");
});

test("a daemon older than the program is named as such", async () => {
  const old = Bun.serve({ port: 0, fetch: () => new Response("404 Not Found", { status: 404 }) });
  onCleanup(() => old.stop(true));
  const { client } = await shimClient(`http://127.0.0.1:${old.port}`, ANY);
  expect(client.getInstructions()).toContain("older version");
  expect(await names(client)).toEqual([]);
});

test("a call whose daemon restarts under it fails without being sent again, and the session carries on", async () => {
  const { s, up } = daemon();
  const port = closedPort();
  const start = () => {
    const ctx = makeCtx(s);
    const handler = app(ctx);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      idleTimeout: 0,
      fetch: (req) => handler.fetch(req, { listener: "loopback" }),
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
  const { client } = await shimClient(`http://127.0.0.1:${port}`, ANY, { reconnectMs: 50 });
  await client.listTools();
  const call = client.callTool({ name: "up__hold" }).then(
    () => "answered",
    () => "failed",
  );
  await until(() => up.seen.calls, "the call to reach the upstream");
  await stop();
  start();
  expect(await call).toBe("failed");
  await until(async () => (await names(client)).includes("up__echo"), "the session to come back");
  expect(text(await client.callTool({ name: "up__echo", arguments: { text: "back", times: 1 } }))).toBe("back");
  expect(up.seen.calls).toBe(2);
});

test("a call the daemon keeps refusing for a forgotten session is sent twice at most, and fails", async () => {
  const { up, url } = daemon();
  let sent = 0;
  const proxy = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: async (req) => {
      const body = req.method === "POST" ? await req.text() : undefined;
      if (body?.includes('"tools/call"')) {
        sent++;
        return new Response("no such session", { status: 404 });
      }
      const { pathname, search } = new URL(req.url);
      return fetch(`${url}${pathname}${search}`, {
        method: req.method,
        headers: req.headers,
        body,
        signal: req.signal,
      });
    },
  });
  onCleanup(() => proxy.stop(true));
  const { client } = await shimClient(`http://127.0.0.1:${proxy.port}`, ANY);
  await client.listTools();
  await expect(client.callTool({ name: "up__echo", arguments: { text: "a", times: 1 } })).rejects.toThrow();
  expect([sent, up.seen.calls]).toEqual([2, 0]);
});

test("large arguments and results arrive whole, several at a time", async () => {
  const { url } = daemon();
  const { client } = await shimClient(url, ANY);
  const line = 'æ“\\"\n\u2028🩸</script>';
  const call = (piece: string, times: number) =>
    client.callTool({ name: "up__echo", arguments: { text: piece, times } }).then(text);
  const [big, wide, small] = await Promise.all([call(line, 200_000), call(line.repeat(50_000), 2), call("x", 1)]);
  expect(big === line.repeat(200_000)).toBe(true);
  expect(wide === line.repeat(100_000)).toBe(true);
  expect(small).toBe("x");
});

test("a finished, killed or crashed coding tool leaves no process, no session and no running call", async () => {
  const { ctx, up, url } = daemon();
  /** Starts the program under a process of its own, as a coding tool, that calls `hold`; gives both pids. */
  const tool = async () => {
    const code = `
      const child = Bun.spawn(${JSON.stringify(SOURCE_MCP)}, { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
      const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
      send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
      send({ method: "notifications/initialized" });
      send({ id: 2, method: "tools/call", params: { name: "up__hold" } });
      await child.stdin.flush();
      console.log(child.pid);
      process.stdin.on("data", () => { child.stdin.end(); child.exited.then(() => process.exit()); });
      for await (const _ of child.stdout);`;
    const parent = Bun.spawn([process.execPath, "-e", code], {
      env: isolated({ ...programEnv(url, mcpHome()), ...ANY }),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    onCleanup(() => parent.kill("SIGKILL"));
    const reader = parent.stdout.getReader();
    const pid = Number(new TextDecoder().decode((await reader.read()).value));
    return { parent, pid };
  };
  const gone = async (pid: number, running: number) => {
    await until(() => !alive(pid), "the program to exit");
    await until(() => ctx.gateway.upstreams.get("up")?.calls === running, "the daemon to stop the call");
  };
  const [ended, killed, stopped] = await Promise.all([tool(), tool(), tool()]);
  await until(() => up.seen.calls === 3, "the calls to reach the upstream");
  ended.parent.stdin.write("end");
  await ended.parent.stdin.flush();
  await gone(ended.pid, 2);
  killed.parent.kill("SIGKILL");
  await gone(killed.pid, 1);
  process.kill(stopped.pid, "SIGTERM");
  await gone(stopped.pid, 0);
  await until(() => ctx.gateway["sessions"].size === 0, "the daemon's sessions to end");
});

test("the protocol's small print: versions, pings, unknown methods and noise", async () => {
  const { url } = daemon();
  const session = async (...said: unknown[]) => {
    const child = Bun.spawn(SOURCE_MCP, {
      cwd: tmpdir(),
      env: isolated({ ...programEnv(url, mcpHome()), ...ANY }),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    onCleanup(() => child.kill("SIGKILL"));
    for (const m of said)
      child.stdin.write(typeof m === "string" ? m : `${JSON.stringify({ jsonrpc: "2.0", ...(m as object) })}\n`);
    await child.stdin.flush();
    const answers: unknown[] = [];
    const wanted = said.filter((m) => (m as { id?: unknown }).id !== undefined).length;
    let rest = "";
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      answers.push(...lines.map((l) => JSON.parse(l)));
      if (answers.length >= wanted) break;
    }
    return answers as { id: unknown; result?: any; error?: any }[];
  };
  const hello = (protocolVersion: string) => ({
    id: "hello",
    method: "initialize",
    params: { protocolVersion, capabilities: {}, clientInfo: { name: "t", version: "0" } },
  });
  const asked = [...SUPPORTED_PROTOCOL_VERSIONS, "2099-01-01", "2026-07-28"];
  const answers = await Promise.all(asked.map((v) => session(hello(v))));
  for (const [i, [a]] of answers.entries())
    expect(a).toEqual({
      jsonrpc: "2.0",
      id: "hello",
      result: {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(asked[i]!) ? asked[i] : SUPPORTED_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "agentgate", version: "0.1.0" },
        instructions: "## up\nSay “hei”.\nTwice.",
      },
    } as never);
  const rest = await session(
    "not json\n\n[1]\n",
    hello("2025-11-25"),
    { method: "notifications/initialized" },
    { method: "notifications/cancelled", params: { requestId: 99 } },
    { id: 7, method: "ping" },
    { id: 8, method: "resources/list" },
    { id: 'a\u0041"', method: "tools/call", params: { name: "up__echo", arguments: { text: "hi", times: 1 } } },
    { id: 9, method: "tools/call", params: { name: "nope" } },
  );
  const byId = (id: unknown) => rest.find((a) => a.id === id);
  expect(byId(7)).toMatchObject({ result: {} });
  expect(byId(8)?.error).toEqual({ code: -32601, message: "Method not found" });
  expect(byId('aA"')?.result.content).toEqual([{ type: "text", text: "hi" }]);
  expect(byId(9)?.result).toEqual({
    isError: true,
    content: [{ type: "text", text: "agentgate: unavailable tool nope" }],
  });
});

test("a session without stdin to wait for ends at once", async () => {
  const { url } = daemon();
  const child = Bun.spawn(SOURCE_MCP, {
    env: isolated({ ...programEnv(url, mcpHome()), ...ANY }),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
  });
  onCleanup(() => child.kill("SIGKILL"));
  expect(await child.exited).toBe(0);
});
