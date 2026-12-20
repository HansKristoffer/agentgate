import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "hanzio/crypto";
import { app, makeCtx } from "../src/daemon.ts";
import { Gateway } from "../src/mcp/gateway.ts";
import { newInstance } from "../src/mcp/templates.ts";
import { saveProject } from "../src/operations.ts";
import { relaySocket } from "../src/relay-socket.ts";
import { enableRemote, queueDelete, regenerateAfterUnpair, RemoteEndpoints, rotateSecret } from "../src/remote.ts";
import { writeSkillMd } from "../src/skills.ts";
import { DEFAULT_RELAY_URL, makeInvite, serviceKeyFor, setServiceKey } from "../src/relay.ts";
import { exportBackup, Store } from "../src/store.ts";
import { until } from "./fixtures/until.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function upstream(name: string) {
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const mcp = new McpServer({ name, version: "0" }, { instructions: `Tools of ${name}` });
      mcp.registerTool("whoami", { description: "who" }, async () => ({ content: [{ type: "text", text: name }] }));
      const t = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp.connect(t);
      return t.handleRequest(req);
    },
  });
  cleanup.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}/mcp`;
}

function store() {
  const s = new Store(":memory:");
  s.setLocal("node", "mac");
  s.put("node", "mac", { id: "mac", protocol: 12 });
  cleanup.push(() => s.close());
  return s;
}

const rpc = (method: string, params: Record<string, unknown> = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
const INIT = rpc("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "grok", version: "1" },
});

test("virtual projects list servers explicitly, reserve the skills prefix and never inherit * defaults", () => {
  const s = store();
  s.put("mcp", "docs", newInstance({ id: "docs", url: "https://docs.example/mcp" }));
  s.put("project", "*", { id: "*", mcp: { docs: "docs" } });
  expect(saveProject(s, "@grok", { mcp: {} }).inheritDefaults).toBe(false);
  expect(saveProject(s, "@grok", { inheritDefaults: true }).inheritDefaults).toBe(false);
  expect(() => saveProject(s, "@grok", { mcp: { skills: "docs" } })).toThrow("reserved");
  expect(() => saveProject(s, "@Bad Name", {})).toThrow();
});

test("a virtual project answers stateless JSON requests with its servers and skill tools", async () => {
  const s = store();
  s.put("mcp", "linear", newInstance({ id: "linear", url: upstream("linear") }));
  s.put("mcp", "fs", newInstance({ id: "fs", command: "npx", args: ["x"], mode: "perSession" }));
  writeSkillMd(
    s,
    "release-notes",
    "---\nname: release-notes\ndescription: Write release notes\n---\nUse the changelog.\n",
  );
  writeSkillMd(s, "secret-skill", "---\nname: secret-skill\ndescription: not assigned\n---\nHidden.\n");
  s.put("skill", "release-notes", {
    ...s.get("skill", "release-notes")!,
    files: [
      ...s.get("skill", "release-notes")!.files,
      { path: "template.md", data: Buffer.from("# Template").toString("base64") },
    ],
  });
  const project = { id: "@grok", mcp: { linear: "linear", fs: "fs" }, skills: ["release-notes"] };
  expect(() => saveProject(s, project.id, project)).toThrow("worktree");
  // An older machine could save this mapping. Even then a public endpoint must ignore it.
  s.put("project", project.id, { ...project, inheritDefaults: false });
  const gateway = new Gateway(s);
  cleanup.push(() => gateway.close());
  const call = async (body: string) => {
    const answer = await gateway.handleRemote("@grok", body, {}, new AbortController().signal);
    return { status: answer.status, json: answer.body ? JSON.parse(answer.body) : undefined, failed: answer.failed };
  };

  const init = await call(INIT);
  expect(init.status).toBe(200);
  expect(init.json.result.instructions).toContain("Tools of linear");
  expect(init.json.result.instructions).toContain("skills__list");
  expect((await call(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).status).toBe(202);
  const tools = (await call(rpc("tools/list"))).json.result.tools.map((t: { name: string }) => t.name);
  expect(tools).toEqual(["linear__whoami", "skills__list", "skills__read"]); // perSession servers can't be served
  expect((await call(rpc("tools/call", { name: "linear__whoami", arguments: {} }))).json.result.content[0].text).toBe(
    "linear",
  );

  const text = async (name: string, args: Record<string, unknown>) => {
    const r = (await call(rpc("tools/call", { name, arguments: args }))).json.result;
    return { error: !!r.isError, text: r.content[0].text as string };
  };
  expect(JSON.parse((await text("skills__list", {})).text)).toEqual({
    skills: [{ id: "release-notes", description: "Write release notes" }],
  });
  const md = await text("skills__read", { id: "release-notes" });
  expect(md.text).toContain("Use the changelog.");
  expect(md.text).toContain("template.md");
  expect((await text("skills__read", { id: "release-notes", path: "template.md" })).text).toBe("# Template");
  expect((await text("skills__read", { id: "secret-skill" })).error).toBe(true);
  expect((await text("skills__read", { id: "release-notes", path: "../x" })).error).toBe(true);
  // Unassigning takes effect on the next call.
  saveProject(s, "@grok", { skills: [] });
  expect((await text("skills__read", { id: "release-notes" })).error).toBe(true);

  expect((await call(`[${INIT}]`)).status).toBe(400);
  expect((await call("{")).status).toBe(400);
});

test("a virtual project's endpoint never offers the * skills, even on a record that inherits defaults", async () => {
  const s = store();
  writeSkillMd(s, "private", "---\nname: private\ndescription: internal only\n---\nSecret process.\n");
  writeSkillMd(s, "public", "---\nname: public\ndescription: for grok\n---\nHi.\n");
  s.put("project", "*", { id: "*", skills: ["private"] });
  // What linking a skill to a virtual project that did not exist yet used to create.
  s.put("project", "@grok", { id: "@grok", skills: ["public"], inheritDefaults: true });
  const gateway = new Gateway(s);
  cleanup.push(() => gateway.close());
  const answer = await gateway.handleRemote(
    "@grok",
    rpc("tools/call", { name: "skills__list", arguments: {} }),
    {},
    new AbortController().signal,
  );
  const body = JSON.parse(answer.body) as { result: { content: { text: string }[] } };
  expect(JSON.parse(body.result.content[0]!.text)).toEqual({ skills: [{ id: "public", description: "for grok" }] });
});

test("aborting a remote request cancels the upstream tool call", async () => {
  const s = store();
  const dir = mkdtempSync(join(tmpdir(), "agentgate-remote-")),
    cancelled = join(dir, "cancelled");
  const inst = newInstance({
    id: "slow",
    command: process.execPath,
    args: [join(import.meta.dir, "fixtures", "mcp.ts")],
  });
  inst.env = { AGENTGATE_CANCEL_FILE: cancelled };
  s.put("mcp", "slow", inst);
  saveProject(s, "@grok", { mcp: { slow: "slow" } });
  const gateway = new Gateway(s);
  cleanup.push(() => gateway.close());
  const abort = new AbortController();
  await gateway.handleRemote("@grok", rpc("tools/list"), {}, abort.signal);
  const pending = gateway.handleRemote(
    "@grok",
    rpc("tools/call", { name: "slow__slow", arguments: {} }),
    {},
    abort.signal,
  );
  await until(() => gateway.upstreams.get("slow")?.calls, "the call to reach the server");
  abort.abort();
  await expect(pending).rejects.toBeDefined();
  await until(() => existsSync(cancelled), "the server to see the cancellation", 2_000);
});

test("an endpoint uses this node's relay, and the service key goes to no other relay", () => {
  const s = store();
  saveProject(s, "@grok", {});
  s.setLocal("relay:invite", makeInvite("https://relay.self-hosted.example"));
  setServiceKey(s, "deploy-secret");
  expect(enableRemote(s, "@grok").url).toStartWith("https://relay.self-hosted.example/mcp/");
  expect(serviceKeyFor(s, "https://relay.self-hosted.example")).toBe("deploy-secret");
  expect(serviceKeyFor(s, DEFAULT_RELAY_URL)).toBeUndefined();
  // After leaving the relay, endpoints that live on it keep working.
  s.setLocal("relay:invite", undefined);
  expect(serviceKeyFor(s, "https://relay.self-hosted.example")).toBe("deploy-secret");
});

test("an always-on machine serves by default; status and backups never show endpoint keys", async () => {
  const s = store();
  saveProject(s, "@grok", {});
  s.put("node", "nas", { id: "nas", protocol: 12, alwaysOn: true });
  const { url, secret } = enableRemote(s, "@grok");
  expect(url).toMatch(/\/mcp\/[A-Za-z0-9_-]{22}$/);
  expect(s.get("project", "@grok")!.remote!.servedBy).toBe("nas"); // always-on nodes serve by default
  expect(() => enableRemote(s, "o/r")).toThrow("virtual");

  const ctx = makeCtx(s),
    handler = app(ctx);
  cleanup.push(async () => {
    ctx.remote.close();
    ctx.skills.close();
    ctx.imports.close();
    await ctx.gateway.close();
  });
  const get = (path: string, listener: "loopback" | "tailnet" = "loopback") =>
    handler.fetch(
      new Request(`http://127.0.0.1:7878${path}`, { headers: { host: "127.0.0.1:7878", authorization: "Bearer t" } }),
      { listener },
    );
  s.setLocal("adminToken", "t");
  const status = await (await get("/api/status")).text();
  expect(status).not.toContain(secret);
  expect(status).not.toContain(s.get("project", "@grok")!.remote!.token);
  expect(JSON.parse(status).projects.find((p: { id: string }) => p.id === "@grok").remote).toMatchObject({
    enabled: true,
    servedBy: "nas",
    url,
  });
  expect((await get("/api/projects/remote?id=@grok", "tailnet")).status).toBe(403);
  expect(await (await get("/api/projects/remote?id=@grok")).json()).toMatchObject({ url, secret });
  expect(JSON.stringify(exportBackup(s, false))).not.toContain(secret);

  // Unpairing the serving machine gives a new URL served here.
  const [moved] = regenerateAfterUnpair(s, "nas");
  expect(moved!.url).not.toBe(url);
  expect(s.get("project", "@grok")!.remote!.servedBy).toBe("mac");
  expect(JSON.parse(s.local("remote:delete")!)).toHaveLength(1);
});

/** A relay stand-in: records PUTs and hands the test the node's socket. `failPuts` refuses that many PUTs, and `hang`
 * leaves upgrades unanswered. */
function fakeRelay() {
  const control = { failPuts: 0, hang: false };
  const puts: { key: string; auth: string; body: { secretHash: string; enabled: boolean } }[] = [];
  const upgrades: { auth: string | null; node: string | null }[] = [];
  const deletes: string[] = [];
  let socket: import("bun").ServerWebSocket<unknown> | undefined;
  const frames: { t: string; id: string; status: number; headers: Record<string, string>; body: string }[] = [],
    waiters: (() => void)[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (req.method === "PUT") {
        if (control.failPuts > 0) {
          control.failPuts--;
          return new Response("down", { status: 503 });
        }
        puts.push({
          key: url.pathname.split("/")[2]!,
          auth: req.headers.get("authorization")!,
          body: (await req.json()) as never,
        });
        return Response.json({ ok: true });
      }
      if (req.method === "DELETE") deletes.push(url.pathname.split("/")[2]!);
      if (url.pathname.endsWith("/connect")) {
        upgrades.push({ auth: req.headers.get("authorization"), node: req.headers.get("x-agentgate-node") });
        if (control.hang) return new Promise<Response>(() => {});
        if (srv.upgrade(req)) return undefined;
      }
      return new Response("no", { status: 404 });
    },
    websocket: {
      open(ws) {
        socket = ws;
      },
      message(_, m) {
        if (m === "ping") return void socket?.send("pong");
        frames.push(JSON.parse(String(m)));
        waiters.splice(0).forEach((w) => w());
      },
    },
  });
  cleanup.push(() => server.stop(true));
  const next = async () => {
    while (!frames.length) await new Promise<void>((r) => waiters.push(r));
    return frames.shift()!;
  };
  const connected = () => until(() => socket, "the endpoint to connect to the relay");
  return { control, url: `http://127.0.0.1:${server.port}`, puts, upgrades, deletes, next, connected };
}

test("the serving node pushes the secret hash, answers requests over its socket and re-pushes a new secret", async () => {
  process.env.AGENTGATE_RELAY_ALLOW_HTTP = "1";
  const relay = fakeRelay();
  process.env.AGENTGATE_RELAY_URL = relay.url;
  cleanup.push(() => {
    delete process.env.AGENTGATE_RELAY_URL;
    delete process.env.AGENTGATE_RELAY_ALLOW_HTTP;
  });
  const s = store();
  s.put("mcp", "linear", newInstance({ id: "linear", url: upstream("linear") }));
  saveProject(s, "@grok", { mcp: { linear: "linear" } });
  const { secret } = enableRemote(s, "@grok");
  const remote = s.get("project", "@grok")!.remote!;
  const gateway = new Gateway(s),
    endpoints = new RemoteEndpoints(s, gateway);
  cleanup.push(async () => {
    endpoints.close();
    await gateway.close();
  });
  endpoints.reconcile();
  const ws = await relay.connected();
  expect(relay.upgrades[0]).toEqual({ auth: `Bearer ${remote.token}`, node: "mac" });
  expect(relay.puts[0]).toEqual({
    key: remote.key,
    auth: `Bearer ${remote.token}`,
    body: { secretHash: await sha256Hex(secret), enabled: true },
  });

  ws.send(
    JSON.stringify({
      t: "req",
      id: "1",
      headers: {},
      body: rpc("tools/call", { name: "linear__whoami", arguments: {} }),
    }),
  );
  const res = await relay.next();
  expect(res).toMatchObject({ t: "res", id: "1", status: 200, headers: { "content-type": "application/json" } });
  expect(JSON.parse(res.body).result.content[0].text).toBe("linear");

  const rotated = rotateSecret(s, "@grok");
  endpoints.reconcile();
  await until(() => relay.puts.length >= 2, "the new secret's push");
  expect(relay.puts[1]!.body.secretHash).toBe(await sha256Hex(rotated.secret));
  expect(endpoints.summary(s.get("project", "@grok")!)).toMatchObject({ connected: true, updating: false });
});

/** One served endpoint on a fake relay, with retries made predictable: the first one comes after 0.5 s. */
function serving() {
  process.env.AGENTGATE_RELAY_ALLOW_HTTP = "1";
  const relay = fakeRelay();
  process.env.AGENTGATE_RELAY_URL = relay.url;
  const random = Math.random;
  Math.random = () => 0;
  cleanup.push(() => {
    Math.random = random;
    delete process.env.AGENTGATE_RELAY_URL;
    delete process.env.AGENTGATE_RELAY_ALLOW_HTTP;
  });
  const s = store();
  saveProject(s, "@grok", { mcp: {} });
  enableRemote(s, "@grok");
  const gateway = new Gateway(s);
  cleanup.push(() => gateway.close());
  const serve = () => {
    const endpoints = new RemoteEndpoints(s, gateway);
    cleanup.push(() => endpoints.close());
    endpoints.reconcile();
    const error = (text: string) =>
      until(() => endpoints.summary(s.get("project", "@grok")!)?.error?.includes(text), `the error "${text}"`);
    return { endpoints, error };
  };
  return { s, relay, serve };
}

/** The delays of the timers set from now on: how a relay socket schedules its next attempt. */
function timers() {
  const real = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    return real(fn, ms);
  }) as typeof setTimeout;
  cleanup.push(() => (globalThis.setTimeout = real));
  return delays;
}

test("an endpoint the relay deleted is not pushed again until its record changes, also after a restart", async () => {
  const { s, relay, serve } = serving();
  const first = serve();
  const socket = await relay.connected();
  const delays = timers();
  socket.close(4001, "endpoint deleted");
  await first.error("deleted");
  // The first retry, after 0.5 s, finds the endpoint deleted and schedules the next one after 1 s.
  await until(() => delays.includes(1000), "the second retry to be scheduled");
  expect({ puts: relay.puts.length, upgrades: relay.upgrades.length }).toEqual({ puts: 1, upgrades: 1 });
  first.endpoints.close();

  const restarted = serve();
  await restarted.error("deleted");
  expect({ puts: relay.puts.length, upgrades: relay.upgrades.length }).toEqual({ puts: 1, upgrades: 1 });

  // A new secret is a deliberate change to the record: the endpoint is pushed and served again.
  const { secret } = rotateSecret(s, "@grok");
  restarted.endpoints.reconcile();
  await until(() => relay.upgrades.length >= 2, "the endpoint to connect again");
  expect(relay.puts[1]!.body.secretHash).toBe(await sha256Hex(secret));
});

test("an endpoint connecting and dropping each mark status changed", async () => {
  const { s, relay, serve } = serving();
  const bumps: string[] = [];
  s.onChange = (topic) => bumps.push(topic);
  const { endpoints } = serve();
  const connected = () => endpoints.summary(s.get("project", "@grok")!)?.connected;
  const socket = await relay.connected();
  await until(connected, "the endpoint to connect");
  expect(bumps).toEqual(["status"]);
  socket.close(1000, "relay restarting");
  await until(() => !connected(), "the endpoint to drop");
  expect(bumps).toEqual(["status", "status"]);
});

test("a connection replaced by another one backs off instead of taking the endpoint straight back", async () => {
  const { relay, serve } = serving();
  const { error } = serve();
  const socket = await relay.connected();
  const delays = timers();
  socket.close(4000, "replaced by a newer connection");
  await error("another connection");
  // With Math.random at 0 a retry waits half its backoff: 0.5 s after a plain drop, 15 s here.
  expect(delays).toEqual([15_000]);
  expect(relay.upgrades).toHaveLength(1);
});

test("a machine that stops serving an endpoint no record names any more deletes it on the relay", async () => {
  const { s, relay, serve } = serving();
  const { endpoints } = serve();
  await relay.connected();
  const { key } = s.get("project", "@grok")!.remote!;
  regenerateAfterUnpair(s, "gone"); // as if synced from another machine: the record now names a new key
  s.setLocal("remote:delete", undefined); // ...whose deletion queue lives on that machine
  endpoints.reconcile();
  await until(() => relay.deletes.includes(key), "the relay deletion");
});

test("a deletion the relay keeps failing is retried less and less often, at most hourly", async () => {
  process.env.AGENTGATE_RELAY_ALLOW_HTTP = "1";
  cleanup.push(() => {
    delete process.env.AGENTGATE_RELAY_ALLOW_HTTP;
  });
  let deletes = 0;
  const relay = Bun.serve({
    port: 0,
    fetch: () => {
      deletes++;
      return new Response("down", { status: 503 });
    },
  });
  cleanup.push(() => relay.stop(true));
  const s = store();
  let T = Date.now();
  s.now = () => T;
  const gateway = new Gateway(s),
    endpoints = new RemoteEndpoints(s, gateway);
  cleanup.push(async () => {
    endpoints.close();
    await gateway.close();
  });
  queueDelete(s, { relay: `http://127.0.0.1:${relay.port}`, key: "gone", token: "t" });
  const attempts = () => JSON.parse(s.local("remote:delete")!)[0].attempts ?? 0;
  /** A reconcile pass `after` ms later. A due deletion is awaited until its failure is recorded. One not due sends
   * nothing, which the count after the next due pass would show. */
  const pass = async (after: number, due: boolean) => {
    T += after;
    const before = attempts();
    endpoints.reconcile();
    if (!due) return;
    await until(() => attempts() !== before, "the deletion's failure to be recorded");
  };

  await pass(0, true);
  await pass(30_000, true);
  await pass(30_000, false); // the wait doubled to 60 s
  await pass(30_000, true);
  await pass(60_000, false); // and to 120 s
  await pass(60_000, true);
  expect(deletes).toBe(4);
  // Doubling would pass an hour by the ninth failure; every hourly pass still sends.
  for (let i = 0; i < 8; i++) await pass(3_600_000, true);
  expect(deletes).toBe(12);
});

test("a new secret the relay refused is pushed again on the next pass, and only until the relay has it", async () => {
  const { s, relay, serve } = serving();
  const { endpoints } = serve();
  const project = () => s.get("project", "@grok")!;
  await until(() => endpoints.summary(project())?.connected, "the endpoint to connect");

  relay.control.failPuts = 1;
  const { secret } = rotateSecret(s, "@grok");
  endpoints.reconcile();
  await until(() => endpoints.summary(project())?.error?.includes("503"), "the refused push");
  expect(endpoints.summary(project())).toMatchObject({ connected: true, updating: true });

  endpoints.reconcile();
  await until(() => relay.puts.length >= 2, "the second push");
  expect(relay.puts[1]!.body.secretHash).toBe(await sha256Hex(secret));
  // Pushes go out in order, so the acknowledged secret sent again would arrive before the next rotation's.
  endpoints.reconcile();
  const next = rotateSecret(s, "@grok");
  endpoints.reconcile();
  await until(() => relay.puts.length >= 3, "the third push");
  expect(relay.puts[2]!.body.secretHash).toBe(await sha256Hex(next.secret));
});

test("a relay socket that never opens is closed at the deadline and connects again", async () => {
  const openMs = relaySocket.openMs;
  relaySocket.openMs = 50;
  cleanup.push(() => (relaySocket.openMs = openMs));
  const { relay, serve } = serving();
  relay.control.hang = true;
  const { error } = serve();
  await error("could not connect to the relay");
  await until(() => relay.upgrades.length >= 2, "a second connection attempt");
});

test("a failed request shows a fixed message in status, never the error's text", async () => {
  const { s, relay } = serving();
  const gateway = new Gateway(s);
  cleanup.push(() => gateway.close());
  gateway.handleRemote = () => Promise.reject(new Error("upstream said: Bearer fake-token-123"));
  const endpoints = new RemoteEndpoints(s, gateway);
  cleanup.push(() => endpoints.close());
  endpoints.reconcile();
  const socket = await relay.connected();
  socket.send(JSON.stringify({ t: "req", id: "1", headers: {}, body: "{}" }));
  expect(JSON.parse((await relay.next()).body)).toEqual({
    jsonrpc: "2.0",
    error: { code: -32603, message: "agentgate failed to handle the request" },
    id: null,
  });
  expect(endpoints.summary(s.get("project", "@grok")!)).toMatchObject({ connected: true, error: "a request failed" });
});
