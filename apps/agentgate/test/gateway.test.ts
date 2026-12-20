import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ProtocolError, Server, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { afterAll, afterEach, expect, jest, spyOn, test } from "bun:test";
import { join } from "node:path";
import {
  MAX_RESULT_CHARS,
  aliasesFor,
  capResult,
  connect,
  mergeInstructions,
  recordHealth,
  serverHealth,
  toolName,
  type Source,
} from "../src/mcp/gateway.ts";
import { fromPreset, newInstance, preset } from "../src/mcp/templates.ts";
import { Store, type McpInstance } from "../src/store.ts";
import { peers, pullPeer } from "../src/sync.ts";
import { cleanup, closedPort, onCleanup, shimClient, testDaemon } from "./fixtures/daemon.ts";
import { addPeer } from "./fixtures/store.ts";
import { removeTmp, tmp } from "./fixtures/tmp.ts";
import { until } from "./fixtures/until.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => servers.forEach((x) => x.stop(true)));
afterAll(removeTmp);
afterEach(cleanup);

const source = (alias: string, instructions: string, instance?: Partial<McpInstance>): Source => ({
  alias,
  client: { getInstructions: () => instructions } as Client,
  instance: instance as McpInstance,
});

test("aliases merge with * unless the repo turns defaults off", () => {
  const s = new Store(":memory:");
  s.put("project", "*", { id: "*", mcp: { github: "github-main", docs: "context7" } });
  s.put("project", "o/r", { id: "o/r", mcp: { posthog: "posthog-r", docs: "docs-r" } });
  expect(aliasesFor(s, "o/r")).toEqual({ github: "github-main", docs: "docs-r", posthog: "posthog-r" });
  expect(aliasesFor(s, "other/repo")).toEqual({ github: "github-main", docs: "context7" });
  s.put("project", "o/r", { ...s.get("project", "o/r")!, inheritDefaults: false });
  expect(aliasesFor(s, "o/r")).toEqual({ posthog: "posthog-r", docs: "docs-r" });
  expect(aliasesFor(s, "O/R")).toEqual({ posthog: "posthog-r", docs: "docs-r" }); // GitHub names are case-insensitive
});

test("long tool names are shortened to 64 characters, distinctly", () => {
  const a = toolName("posthog_legacy", "x".repeat(80));
  const b = toolName("posthog_legacy", "x".repeat(79) + "y");
  expect(a.length).toBeLessThanOrEqual(64);
  expect(a).not.toBe(b);
  expect(toolName("posthog", "query")).toBe("posthog__query");
});

test("merged instructions fit the budget, and every server keeps its heading and first lines", () => {
  const long = (name: string) =>
    Array.from({ length: 200 }, (_, i) => `${name} line ${i}: use ${name} for its things.`).join("\n");
  const trimmed: string[][] = [];
  const merged = mergeInstructions(
    [source("railway", long("railway")), source("docs", "Short docs note."), source("brain", long("brain"))],
    (aliases) => trimmed.push(aliases),
  );
  expect(merged.length).toBeLessThanOrEqual(4000);
  expect(merged).toContain("## docs\nShort docs note.");
  for (const name of ["railway", "brain"]) {
    expect(merged).toContain(`## ${name}\n${name} line 0: use ${name} for its things.\n${name} line 1:`);
    expect(merged).not.toContain(`${name} line 199`);
  }
  expect(merged).toContain("agentgate cut the rest");
  expect(trimmed.map((aliases) => aliases.sort())).toEqual([["brain", "railway"]]);

  // A server's instructions can be replaced, or hidden with an empty override.
  expect(mergeInstructions([source("a", "own", { instructions: "replaced" }), source("b", "own b")])).toBe(
    "## a\nreplaced\n\n## b\nown b",
  );
  expect(mergeInstructions([source("a", "own", { instructions: "" }), source("b", "own b")])).toBe("## b\nown b");
});

test("a result past the limit is cut, keeps other content, and says how to ask for less", () => {
  const result = capResult(
    {
      content: [
        { type: "text", text: "x".repeat(60_000) },
        { type: "image", data: "aGk=", mimeType: "image/png" },
        { type: "text", text: "y".repeat(40_000) },
      ],
      structuredContent: { rows: [] },
    },
    MAX_RESULT_CHARS,
  );
  const texts = result.content.flatMap((c) => (c.type === "text" ? [c.text] : []));
  expect(texts[0]).toBe("x".repeat(MAX_RESULT_CHARS));
  expect(texts.at(-1)).toContain(`cut this result at ${MAX_RESULT_CHARS} of 100000 characters`);
  expect(texts.at(-1)).toContain("a filter");
  expect(texts.join("").length).toBeLessThan(MAX_RESULT_CHARS + 200);
  expect(result.content.some((c) => c.type === "image")).toBe(true);
  expect(result.structuredContent).toBeUndefined();
});

/** An upstream with a huge result, a strict output schema it breaks, a slow tool, an echo and a failing tool. Each
 * request's JSON-RPC method goes into `methods`. */
function upstream(methods: string[] = []) {
  const strictSchema = {
    type: "object" as const,
    properties: { fix: { type: "object", properties: { title: { type: "string" } }, additionalProperties: false } },
  };
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (req.method === "POST") methods.push(((await req.clone().json()) as { method?: string }).method ?? "");
      const mcp = new Server(
        { name: "upstream", version: "0" },
        { capabilities: { tools: {} }, instructions: "Upstream's own instructions." },
      );
      mcp.setRequestHandler("tools/list", async () => ({
        tools: [
          { name: "big", inputSchema: { type: "object" } },
          { name: "strict", inputSchema: { type: "object" }, outputSchema: strictSchema },
          { name: "wait", inputSchema: { type: "object" } },
          { name: "echo", inputSchema: { type: "object" } },
          { name: "fail", inputSchema: { type: "object" } },
        ],
      }));
      mcp.setRequestHandler("tools/call", async (r) => {
        const args = r.params.arguments ?? {};
        if (r.params.name === "big") return { content: [{ type: "text", text: "z".repeat(100_000) }] };
        if (r.params.name === "strict") {
          const structuredContent = { fix: { title: "Raise memory", extra: "not in the schema" } };
          return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
        }
        if (r.params.name === "wait") {
          await Bun.sleep(Number(args.ms));
          return { content: [{ type: "text", text: "waited" }] };
        }
        if (r.params.name === "echo") return { content: [{ type: "text", text: JSON.stringify(args) }] };
        throw new ProtocolError(-32602, "limit must be at most 500");
      });
      const t = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp.connect(t);
      return t.handleRequest(req);
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/mcp`;
}

test("a hosted server connects only after its assignments succeed and serves group sessions on a peer", async () => {
  const { s, op, serve } = testDaemon();
  const methods: string[] = [];
  const input = { name: "Team Docs", target: upstream(methods), projects: ["group:team"] };
  expect((await op("mcp add", input)).status).toBe(400);
  expect(methods).toEqual([]);
  await op("project set", { id: "group:team", members: ["org/app"] });
  expect((await op("mcp add", input, "tailnet")).body).toMatchObject({ id: "team-docs", needsLogin: false });
  expect(methods).toContain("tools/list");
  expect(s.get("project", "org/app")?.mcp).toEqual({});
  const peer = testDaemon({ node: "remote" });
  addPeer(peer.s, s.nodeId, serve().url);
  addPeer(s, peer.s.nodeId, peer.serve().url);
  await pullPeer(peer.s, peers(peer.s)[0]!);
  const { client } = await shimClient(peer.serve().url, { AGENTGATE_PROJECT: "org/app" }, {}, tmp());
  expect((await client.listTools()).tools.map((t) => t.name)).toContain("team-docs__echo");
  expect((await peer.words("project", "set", "org/app", "--leave", "team")).body.code).toBe(0);
  await pullPeer(s, peers(s)[0]!);
  expect(aliasesFor(s, "org/app")).toEqual({});
});

/** A served daemon whose project o/r maps the upstream as `up`, and MCP sessions through shims for it. */
async function setup(instance: Partial<McpInstance> = {}, methods: string[] = []) {
  const { s, ctx, serve, requests } = testDaemon({ node: "n" });
  s.put("mcp", "up", { ...newInstance({ id: "up", url: upstream(methods) }), ...instance });
  s.put("project", "o/r", { id: "o/r", mcp: { up: "up" } });
  const { url } = serve();
  const cwd = tmp();
  const session = async (options: { handshakeMs?: number; env?: Record<string, string> } = {}) => {
    const { env, ...rest } = options;
    const agent = new Client({ name: "agent", version: "0" });
    const opened = await shimClient(
      url,
      { AGENTGATE_PROJECT: "o/r", ...env },
      { reconnectMs: 60_000, ...rest },
      cwd,
      agent,
    );
    return opened.client;
  };
  return { s, ctx, url, cwd, requests, session };
}

/** agentgate's own tools, which every session gets. */
const BUILTIN = ["agentgate__agents_md_read", "agentgate__agents_md_write"];
const text = (r: Awaited<ReturnType<Client["callTool"]>>) =>
  (r.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("");

test("results are cut at the server's or tool's limit, and each call is logged without its arguments", async () => {
  const g = await setup({ toolOptions: { echo: { maxResultChars: 10 } } });
  const logged = spyOn(console, "error").mockImplementation(() => {});
  onCleanup(() => logged.mockRestore());
  const client = await g.session();
  const big = text(await client.callTool({ name: "up__big", arguments: {} }));
  expect(big.length).toBeLessThan(MAX_RESULT_CHARS + 200);
  expect(big).toContain(`cut this result at ${MAX_RESULT_CHARS} of 100000 characters`);
  const echo = text(await client.callTool({ name: "up__echo", arguments: { secret: "do-not-log-me" } }));
  expect(echo).toStartWith('{"secret":');
  expect(echo).toContain("cut this result at 10 of");

  const calls = logged.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("mcp up: "));
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatch(/^mcp up: big \d+ ms, 100000 chars, cut to 20000$/);
  expect(calls[1]).toMatch(/^mcp up: echo \d+ ms, \d+ chars, cut to 10$/);
  expect(JSON.stringify(logged.mock.calls)).not.toContain("do-not-log-me");

  // 0 turns the limit off for a server.
  g.s.put("mcp", "up", { ...g.s.get("mcp", "up")!, maxResultChars: 0 });
  expect(text(await client.callTool({ name: "up__big", arguments: {} }))).toHaveLength(100_000);
});

test("results pass through without output-schema checks, and upstream errors keep their own message", async () => {
  const g = await setup();
  const client = await g.session();
  const listed = (await client.listTools()).tools.find((t) => t.name === "up__strict");
  expect(listed?.outputSchema).toBeUndefined();
  const result = await client.callTool({ name: "up__strict", arguments: {} });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toEqual({ fix: { title: "Raise memory", extra: "not in the schema" } });
  const failure = await client.callTool({ name: "up__fail", arguments: {} }).catch((e: Error) => e);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toBe("limit must be at most 500");
});

test("an allowlist, an instructions override and default arguments shape what agents see", async () => {
  const g = await setup({
    tools: ["echo"],
    instructions: "Pass a filter to get-logs.",
    toolOptions: { echo: { defaults: { limit: 30 } } },
  });
  const client = await g.session();
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual([...BUILTIN, "up__echo"]);
  expect(client.getInstructions()).toBe("## up\nPass a filter to get-logs.");
  expect(JSON.parse(text(await client.callTool({ name: "up__echo", arguments: {} })))).toEqual({ limit: 30 });
  expect(JSON.parse(text(await client.callTool({ name: "up__echo", arguments: { limit: 5 } })))).toEqual({
    limit: 5,
  });
  expect((await client.callTool({ name: "up__big", arguments: {} })).isError).toBe(true);
});

test("a cached tool route cannot call a tool removed from the allowlist", async () => {
  const methods: string[] = [];
  const g = await setup({}, methods);
  const client = await g.session();
  await client.listTools();
  g.s.put("mcp", "up", { ...g.s.get("mcp", "up")!, tools: ["big"] });
  expect((await client.callTool({ name: "up__echo" })).isError).toBe(true);
  expect(methods).not.toContain("tools/call");
  g.s.put("mcp", "up", { ...g.s.get("mcp", "up")!, tools: ["echo"] });
  expect(text(await client.callTool({ name: "up__echo" }))).toBe("{}");
  expect(methods.filter((m) => m === "tools/call")).toHaveLength(1);
});

test("a replacement MCP sign-in clears stale health and relists once across open sessions", async () => {
  const methods: string[] = [];
  const g = await setup({}, methods);
  const login = {
    instanceId: "up",
    holder: "n",
    tokens: { access_token: "first", token_type: "Bearer" },
    loginId: "one",
  };
  g.s.put("mcpCredential", "up", login);
  const client = await g.session();
  await client.listTools();
  recordHealth(g.s, "up", { ok: false, needsLogin: true });
  const notice = Promise.withResolvers<void>();
  client.setNotificationHandler("notifications/tools/list_changed", () => notice.resolve());
  g.s.put("mcpCredential", "up", { ...login, loginId: "two", tokens: { ...login.tokens, access_token: "second" } });
  g.ctx.gateway.toolsChanged();
  expect(serverHealth(g.s, "up")).toBeUndefined();
  await notice.promise;
  const inst = g.s.get("mcp", "up")!;
  await Promise.all([g.ctx.gateway.tools(inst), g.ctx.gateway.tools(inst), client.listTools()]);
  expect(methods.filter((m) => m === "initialize")).toHaveLength(2);
  expect(methods.filter((m) => m === "tools/list")).toHaveLength(2);
});

test("a call that outlasts the handshake deadline returns through the shim, without rereading the session", async () => {
  const g = await setup();
  const client = await g.session({ handshakeMs: 200 });
  await client.listTools();
  const reads = g.requests.filter((r) => r === "GET /api/shim").length;
  expect(text(await client.callTool({ name: "up__wait", arguments: { ms: 600 } }))).toBe("waited");
  await client.callTool({ name: "up__echo", arguments: {} });
  expect(g.requests.filter((r) => r === "GET /api/shim").length).toBe(reads);
});

test("a client whose connection drops mid-call cancels the call upstream", async () => {
  const cancelled = join(tmp(), "cancelled");
  const g = await setup({
    transport: "stdio",
    url: undefined,
    command: process.execPath,
    args: [join(import.meta.dir, "fixtures", "mcp.ts")],
    env: { AGENTGATE_CANCEL_FILE: cancelled },
  });
  const drop = new AbortController();
  const client = new Client({ name: "agent", version: "0" });
  onCleanup(() => client.close().catch(() => {}));
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${g.url}/mcp?project=o/r`), {
      fetch: (url, init) =>
        fetch(url, { ...init, signal: AbortSignal.any([drop.signal, ...(init?.signal ? [init.signal] : [])]) }),
    }),
  );
  await client.listTools();
  const call = client.callTool({ name: "up__slow", arguments: {} }).catch(() => "dropped");
  await until(() => g.ctx.gateway.upstreams.get("up")?.calls, "the call to reach the server");
  drop.abort(); // the connection goes away without a cancel notice, as when the agent's process dies
  await until(() => Bun.file(cancelled).exists(), "the server to see the cancellation", 1_000);
  expect(await Bun.file(cancelled).text()).toBe("yes");
  expect(await call).toBe("dropped");
});

test("sessions hear of tool changes only when their tools may differ", async () => {
  const g = await setup();
  const client = await g.session();
  let notices = 0;
  client.setNotificationHandler("notifications/tools/list_changed", () => void notices++);
  await client.listTools();
  await g.session(); // another session starts
  g.s.put("mcpCredential", "up", {
    instanceId: "up",
    holder: "n",
    tokens: { access_token: "a", token_type: "Bearer" },
  });
  g.ctx.gateway.toolsChanged(); // signing in can change the tools
  g.s.put("mcpCredential", "up", {
    instanceId: "up",
    holder: "n",
    tokens: { access_token: "b", token_type: "Bearer" },
  });
  g.ctx.gateway.toolsChanged(); // a token refresh does not
  g.s.put("project", "o/r", { ...g.s.get("project", "o/r")!, seenAt: g.s.now() + 1 });
  g.ctx.gateway.toolsChanged(); // nor does a project change that keeps its mapping
  await until(() => notices, "a tool change notice");
  await Bun.sleep(50); // and no second one
  expect(notices).toBe(1);
});

test("a repo's first session creates its project, and later sessions never raise its revision", async () => {
  const g = await setup();
  await g.session({ env: { AGENTGATE_PROJECT: "o/new" } });
  expect(g.s.record("project", "o/new")?.rev).toBe(1);

  // A peer on the previous version still sends the fields it stamps on session start.
  const old = g.s.record("project", "o/new")!;
  const data = JSON.stringify({ id: "o/new", seenAt: g.s.now(), seenOn: "old" });
  expect(g.s.merge({ ...old, rev: 2, node: "old", data })).toBe(true);
  expect(g.s.get("project", "o/new")?.seenOn).toBe("old");

  // Hours later, another session here must not outrank an edit another machine makes offline.
  const start = g.s.now();
  g.s.now = () => start + 3 * 3_600_000;
  await g.session({ env: { AGENTGATE_PROJECT: "o/new" } });
  expect(g.s.record("project", "o/new")?.rev).toBe(2);
});

test("a server that cannot be reached is retried with backoff, not on every listing", async () => {
  const g = await setup({ url: `http://127.0.0.1:${closedPort()}/mcp` });
  let time = Date.now();
  g.s.now = () => time;
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const failures = () =>
    logged.mock.calls.filter(([line]) => String(line).startsWith("mcp up: o/r: connect failed")).length;
  onCleanup(() => logged.mockRestore());
  const client = await g.session();
  await client.listTools();
  await client.listTools();
  expect(failures()).toBe(1);
  time += 31_000;
  await client.listTools();
  expect(failures()).toBe(2);
  await client.listTools();
  expect(failures()).toBe(2);
  // A manual test that reached the server ends the wait.
  g.s.setLocal("mcpHealth:up", JSON.stringify({ ok: true, at: time }));
  await client.listTools();
  expect(failures()).toBe(3);
});

test("background maintenance recovers a failed server without a client listing or manual test", async () => {
  const methods: string[] = [];
  const url = upstream(methods);
  let offline = true;
  let attempts = 0;
  const endpoint = Bun.serve({
    port: 0,
    fetch: (req) => {
      attempts++;
      return offline ? new Response(null, { status: 503 }) : fetch(new Request(url, req));
    },
  });
  servers.push(endpoint);
  const g = await setup({ url: `http://127.0.0.1:${endpoint.port}/mcp` });
  let time = Date.now();
  g.s.now = () => time;
  const client = await g.session();
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(BUILTIN);
  const recovered = Promise.withResolvers<void>();
  client.setNotificationHandler("notifications/tools/list_changed", () => recovered.resolve());
  let failedAttempts = attempts;
  await g.ctx.gateway.maintain();
  expect(attempts).toBe(failedAttempts);
  time += 31_000;
  await g.ctx.gateway.maintain();
  expect(attempts).toBeGreaterThan(failedAttempts);
  failedAttempts = attempts;
  time += 31_000;
  await g.ctx.gateway.maintain();
  expect(attempts).toBe(failedAttempts);
  // Recovery after a network outage, including a wake from sleep: no client activity triggers this.
  offline = false;
  time += 6 * 60_000;
  await g.ctx.gateway.maintain();
  expect(serverHealth(g.s, "up")).toMatchObject({ ok: true, at: time });
  await recovered.promise;
  expect((await client.listTools()).tools.some((tool) => tool.name === "up__echo")).toBe(true);
  expect(methods).not.toContain("tools/call");
});

test("background recovery survives a restart and leaves login-required, per-session and unmapped servers alone", async () => {
  const g = await setup();
  let time = Date.now();
  g.s.now = () => time;
  for (const id of ["up", "login", "session", "unused"]) {
    g.s.put(
      "mcp",
      id,
      newInstance(id === "session" ? { id, command: "not-started", mode: "perSession" } : { id, url: upstream() }),
    );
    g.s.setLocal(`mcpHealth:${id}`, JSON.stringify({ ok: false, needsLogin: id === "login", at: time }));
  }
  g.s.put("project", "o/r", { id: "o/r", mcp: { up: "up", login: "login", session: "session" } });
  time += 6 * 60_000;
  await g.ctx.gateway.maintain();
  expect(serverHealth(g.s, "up")).toMatchObject({ ok: true, at: time });
  for (const id of ["login", "session", "unused"]) expect(serverHealth(g.s, id)?.ok).toBe(false);
});

test("a health check tells the app only when the server's state flips, and still records when it ran", async () => {
  const port = closedPort();
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  s.put("mcp", "up", newInstance({ id: "up", url: upstream() }));
  let time = Date.now();
  s.now = () => time;
  let bumps = 0;
  s.onChange = (topic) => topic === "status" && bumps++;
  const check = () => connect(s.get("mcp", "up")!, undefined, s).then((client) => client.close());
  onCleanup(() => s.close());
  await check();
  bumps = 0;
  time += 1000;
  await check();
  expect(bumps).toBe(0);
  expect(serverHealth(s, "up")).toEqual({ ok: true, at: time });

  s.put("mcp", "up", newInstance({ id: "up", url: `http://127.0.0.1:${port}/mcp` }));
  bumps = 0;
  await expect(check()).rejects.toThrow();
  expect(bumps).toBe(1);
  await expect(check()).rejects.toThrow();
  expect(bumps).toBe(1);
});

test("only a 401 from an HTTP server asks for a login, never a stdio server's own text", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  const refused = Bun.serve({ port: 0, fetch: () => new Response("invalid_token for body-secret", { status: 401 }) });
  servers.push(refused);
  s.put("mcp", "http", newInstance({ id: "http", url: `http://127.0.0.1:${refused.port}/mcp` }));
  s.put("mcp", "stdio", {
    ...newInstance({ id: "stdio", command: process.execPath }),
    args: ["-e", "console.error('401 Unauthorized'); process.exit(1)"],
  });
  onCleanup(() => s.close());
  await expect(connect(s.get("mcp", "stdio")!, undefined, s)).rejects.toThrow();
  expect(serverHealth(s, "stdio")).toMatchObject({ ok: false, needsLogin: false });
  const http = await connect(s.get("mcp", "http")!, undefined, s).catch((e: Error) => e);
  expect(serverHealth(s, "http")?.needsLogin).toBe(true);
  expect(String(http)).not.toContain("body-secret");
});

test("a failed stdio server's stderr tail never shows its env or arguments", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  s.put("mcp", "leaky", {
    ...newInstance({ id: "leaky", command: process.execPath }),
    env: { API_KEY: "env-secret-value" },
    args: ["-e", "console.error(process.env.API_KEY, process.argv.at(-1)); process.exit(1)", "arg-secret-value"],
  });
  onCleanup(() => s.close());
  const e = await connect(s.get("mcp", "leaky")!, undefined, s).catch((e: Error) => e);
  expect(String(e)).toContain("stderr: [redacted] [redacted]");
  for (const secret of ["env-secret-value", "arg-secret-value"]) expect(String(e)).not.toContain(secret);
});

test("a remote endpoint lists only the server a call names, and answers a failure with the server's alias only", async () => {
  const otherMethods: string[] = [];
  const g = await setup();
  g.s.put("mcp", "other", newInstance({ id: "other", url: upstream(otherMethods) }));
  g.s.put("mcp", "down", newInstance({ id: "down", url: `http://127.0.0.1:${closedPort()}/mcp` }));
  g.s.put("project", "@grok", { id: "@grok", mcp: { up: "up", other: "other", down: "down" } });
  const call = async (name: string) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } });
    return (await g.ctx.gateway.handleRemote("@grok", body, {}, AbortSignal.timeout(5000))).body;
  };
  expect(JSON.parse(await call("up__echo")).result.content[0].text).toBe("{}");
  expect(otherMethods).toEqual([]);

  for (const alias of ["up", "down"]) {
    const answer = await call(alias === "up" ? "up__fail" : "down__anything");
    expect(JSON.parse(answer).error.message).toContain(`${alias} failed`);
    expect(answer).not.toContain("limit must be at most 500");
    expect(answer).not.toContain("127.0.0.1");
  }
  expect(otherMethods).toEqual([]);
});

test("a new label or tool filter keeps the server's connection", async () => {
  const methods: string[] = [];
  const g = await setup({}, methods);
  const client = await g.session();
  await client.callTool({ name: "up__echo", arguments: {} });
  g.s.put("mcp", "up", { ...g.s.get("mcp", "up")!, label: "Upstream", tools: ["echo"] });
  await client.callTool({ name: "up__echo", arguments: {} });
  expect(methods.filter((m) => m === "initialize")).toHaveLength(1);
});

test("a server without a login keeps its notification stream while no event comes for longer than 10 s", async () => {
  const mcp = new Server({ name: "quiet", version: "0" }, { capabilities: { tools: { listChanged: true } } });
  mcp.setRequestHandler("tools/list", async () => ({ tools: [] }));
  const t = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID() });
  await mcp.connect(t);
  const opened = Promise.withResolvers<void>(),
    closed = Promise.withResolvers<"closed">();
  const quiet = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: (req) => {
      if (req.method === "GET") {
        req.signal.addEventListener("abort", () => closed.resolve("closed"));
        opened.resolve();
      }
      return t.handleRequest(req);
    },
  });
  servers.push(quiet);
  // The header deadline is a timer, and Bun sends the stream's headers only with its first event.
  jest.useFakeTimers();
  let client: Client | undefined;
  try {
    client = await connect(newInstance({ id: "quiet", url: `http://127.0.0.1:${quiet.port}/mcp` }));
    const notified = Promise.withResolvers<"notified">();
    client.setNotificationHandler("notifications/tools/list_changed", () => notified.resolve("notified"));
    await opened.promise;
    jest.advanceTimersByTime(11_000);
    jest.useRealTimers();
    await mcp.sendToolListChanged();
    expect(await Promise.race([notified.promise, closed.promise])).toBe("notified");
  } finally {
    jest.useRealTimers();
    await client?.close();
    await mcp.close();
  }
});

test("closing a stdio server also stops the processes it started", async () => {
  const pidFile = join(tmp(), "pid");
  // The fixture server, after starting a child of its own that outlives it, as npx's node does. The server still exits
  // when its stdin closes.
  const script = `const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1 << 30)"], { stdio: ["ignore", "ignore", "ignore"] });
child.unref();
await Bun.write(${JSON.stringify(pidFile)}, String(child.pid));
await import(${JSON.stringify(join(import.meta.dir, "fixtures", "mcp.ts"))});`;
  const client = await connect({ ...newInstance({ id: "forks", command: process.execPath }), args: ["-e", script] });
  const pid = Number(await Bun.file(pidFile).text());
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  onCleanup(() => alive() && process.kill(pid, "SIGKILL"));
  expect(alive()).toBe(true);
  await client.close();
  // A killed process is gone a moment later, once init has reaped the orphan.
  await until(() => !alive(), "the server's child to exit", 1_000);
});

test("a web page cannot reach the MCP endpoint, and a project is recorded only for a real session", async () => {
  const { s, call } = testDaemon();
  const get = (headers: Record<string, string>, project = "evil/spam") =>
    call(`/mcp?project=${project}`, "GET", undefined, "loopback", headers);
  expect((await get({ "sec-fetch-site": "cross-site" })).status).toBe(403);
  expect((await get({ origin: "https://evil.example" })).status).toBe(403);
  expect((await get({}, "not a project")).status).toBe(400);
  await get({}); // a GET without a session starts none
  expect(s.get("project", "evil/spam")).toBeUndefined();
});

test("the Infisical preset signs in with the shared machine identity", async () => {
  const s = new Store(":memory:");
  // The preset's server, with the fixture standing in for `npx -y @infisical/mcp`.
  const inst = {
    ...fromPreset(preset("infisical")!),
    command: process.execPath,
    args: [join(import.meta.dir, "fixtures", "mcp.ts")],
  };
  await expect(connect(inst, undefined, s)).rejects.toThrow("set an Infisical machine identity first");
  s.put("login", "infisical-identity", {
    id: "infisical-identity",
    from: "a",
    account: "client-1",
    clientSecret: "secret-1",
    siteUrl: "https://eu.infisical.com",
  });
  const client = await connect(inst, undefined, s);
  try {
    const env = async (name: string) =>
      ((await client.callTool({ name: "env", arguments: { name } })).content as { text: string }[])[0]!.text;
    expect(await env("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID")).toBe("client-1");
    expect(await env("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET")).toBe("secret-1");
    expect(await env("INFISICAL_HOST_URL")).toBe("https://eu.infisical.com");
  } finally {
    await client.close();
  }
});

test("an open session switches the Infisical child when the machine identity changes and loses it on removal", async () => {
  const g = await setup({
    ...fromPreset(preset("infisical")!, "up"),
    url: undefined,
    command: process.execPath,
    args: [join(import.meta.dir, "fixtures", "mcp.ts")],
  });
  const id = "infisical-identity";
  const set = (account: string) =>
    g.s.put("login", id, {
      id,
      from: "n",
      account,
      clientSecret: "example",
      siteUrl: "https://example.org",
    });
  set("one");
  const client = await g.session();
  const who = async () =>
    text(await client.callTool({ name: "up__env", arguments: { name: "INFISICAL_UNIVERSAL_AUTH_CLIENT_ID" } }));
  expect(await who()).toBe("one");
  set("two");
  g.ctx.gateway.toolsChanged();
  expect(await who()).toBe("two");
  g.s.del("login", id);
  g.ctx.gateway.toolsChanged();
  expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("up__env");
});
