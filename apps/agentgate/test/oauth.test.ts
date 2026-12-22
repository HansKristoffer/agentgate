import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { afterAll, afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { connect, needsLogin, recordHealth, serverHealth } from "../src/mcp/gateway.ts";
import { authenticatedFetch, finishLogin, refreshMcp, startLogin, tickMcp } from "../src/mcp/oauth.ts";
import { newInstance, parseHeaders } from "../src/mcp/templates.ts";
import { Store } from "../src/store.ts";
import { cleanup, testDaemon } from "./fixtures/daemon.ts";
import { addPeer, copyRecords } from "./fixtures/store.ts";

afterEach(cleanup);

// A fake hosted MCP server behind MCP OAuth: discovery, dynamic registration, PKCE, rotating refresh tokens.
const challenges = new Map<string, string>();
const access = new Set<string>();
const refresh = new Set<string>();
let n = 0;
let tokenEndpointDown = false;
// Refuses registration, as a server that admits only the clients on its own list does.
let registrationRefused = false;
// Client ids the server still knows. It can forget one, as a server that sweeps unused registrations does.
const clients = new Set<string>();
const issue = () => {
  const t = { access_token: `at-${++n}`, refresh_token: `rt-${n}`, token_type: "Bearer", expires_in: 3600 };
  access.add(t.access_token);
  refresh.add(t.refresh_token);
  return Response.json(t);
};

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const base = url.origin;
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource/mcp":
        return Response.json({ resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ["mcp"] });
      case "/.well-known/oauth-authorization-server":
        return Response.json({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          scopes_supported: ["mcp", "offline_access"],
          authorization_response_iss_parameter_supported: true,
        });
      case "/register": {
        if (registrationRefused) return new Response("Forbidden", { status: 403 });
        const clientId = `client-${++n}`;
        clients.add(clientId);
        return Response.json({ ...((await req.json()) as object), client_id: clientId }, { status: 201 });
      }
      case "/authorize": {
        // An unknown client never goes back to the app: the server shows its own error page.
        if (!clients.has(url.searchParams.get("client_id")!))
          return Response.json({ error: "invalid_client" }, { status: 400 });
        // The user "logs in" at once and is sent back with a code.
        const code = `code-${++n}`;
        challenges.set(code, url.searchParams.get("code_challenge")!);
        const back = new URL(url.searchParams.get("redirect_uri")!);
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state")!);
        back.searchParams.set("iss", base);
        return Response.redirect(back.href, 302);
      }
      case "/token": {
        if (tokenEndpointDown) return Response.json({ error: "server_error" }, { status: 503 });
        const f = new URLSearchParams(await req.text());
        if (f.get("grant_type") === "authorization_code") {
          const want = challenges.get(f.get("code")!);
          const got = createHash("sha256").update(f.get("code_verifier")!).digest("base64url");
          return want === got ? issue() : Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return refresh.delete(f.get("refresh_token")!)
          ? issue()
          : Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      case "/mcp": {
        const token = req.headers.get("authorization")?.replace("Bearer ", "");
        if (!token || !access.has(token))
          return new Response("unauthorized", {
            status: 401,
            headers: {
              "www-authenticate": `Bearer error="invalid_token", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
            },
          });
        const mcp = new McpServer({ name: "fake", version: "0" });
        mcp.registerTool("whoami", { description: "who" }, async () => ({
          content: [{ type: "text", text: `token ${token}` }],
        }));
        const t = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
        await mcp.connect(t);
        return t.handleRequest(req);
      }
    }
    return new Response("not found", { status: 404 });
  },
});
afterAll(() => server.stop(true));

const call = async (s: Store, id: string) => {
  const c = await connect(s.get("mcp", id)!, undefined, s);
  const r = (await c.callTool({ name: "whoami", arguments: {} })).content as { text: string }[];
  await c.close();
  return r[0]!.text;
};

test("URL + name: login through the server's OAuth, then tools work and refresh on their own", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "t");
  s.put("mcp", "fake", newInstance({ id: "fake", url: `http://127.0.0.1:${server.port}/mcp` }));

  // Without a login the connect fails with something the UI treats as "needs login".
  expect(
    await connect(s.get("mcp", "fake")!, undefined, s).then(
      () => "ok",
      (e) => needsLogin(e),
    ),
  ).toBe(true);
  expect(serverHealth(s, "fake")).toMatchObject({ ok: false, needsLogin: true });

  const authUrl = await startLogin(s, "fake", "http://127.0.0.1:7878/oauth/callback");
  expect(authUrl!.pathname).toBe("/authorize");
  // Asked for even though the server's own scopes leave it out, so the login can refresh.
  expect(authUrl!.searchParams.get("scope")).toBe("mcp offline_access");
  // Nothing is stored until the login finishes.
  expect(s.get("mcpCredential", "fake")).toBeUndefined();

  // The browser: login page → redirect to our callback with code and state.
  const res = await fetch(authUrl!, { redirect: "manual" });
  const back = new URL(res.headers.get("location")!);
  expect(back.pathname).toBe("/oauth/callback");
  expect(
    await finishLogin(
      s,
      back.searchParams.get("state")!,
      back.searchParams.get("code")!,
      back.searchParams.get("iss")!,
    ),
  ).toBe("fake");
  expect(serverHealth(s, "fake")).toBeUndefined();
  const first = s.get("mcpCredential", "fake")!.tokens!.access_token;
  expect(await call(s, "fake")).toBe(`token ${first}`);
  expect(serverHealth(s, "fake")).toMatchObject({ ok: true });

  // The access token dies; the next connect refreshes with the stored refresh token and saves the new pair.
  access.clear();
  const text = await call(s, "fake");
  const second = s.get("mcpCredential", "fake")!.tokens!.access_token;
  expect(second).not.toBe(first);
  expect(text).toBe(`token ${second}`);

  // A reused state is refused.
  await expect(finishLogin(s, back.searchParams.get("state")!, "x")).rejects.toThrow();
});

test("a sign-in that cannot start says why, without the server's URL", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  const closed = Bun.serve({ port: 0, fetch: () => new Response() });
  const url = `http://127.0.0.1:${closed.port}/mcp?key=secret-value`;
  await closed.stop(true);
  s.put("mcp", "gone", newInstance({ id: "gone", url }));
  const failure = await startLogin(s, "gone", "http://localhost/oauth/callback").catch((e: Error) => e.message);
  expect(failure).toBe("Could not reach gone. Check that the server is running and its URL is right.");

  s.put("mcp", "fake", newInstance({ id: "fake", url: `http://127.0.0.1:${server.port}/mcp` }));
  registrationRefused = true;
  try {
    await expect(startLogin(s, "fake", "http://localhost/oauth/callback")).rejects.toThrow(
      "fake does not let agentgate register for a sign-in",
    );
  } finally {
    registrationRefused = false;
  }
  s.close();
});

test("a new login registers again, so a registration the server dropped cannot block it", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  s.put("mcp", "fake", newInstance({ id: "fake", url: `http://127.0.0.1:${server.port}/mcp` }));
  await startLogin(s, "fake", "http://localhost/oauth/callback");
  clients.clear();

  const url = await startLogin(s, "fake", "http://localhost/oauth/callback");
  const response = await fetch(url!, { redirect: "manual" });

  expect(response.status).toBe(302);
  const back = new URL(response.headers.get("location")!);
  await finishLogin(s, back.searchParams.get("state")!, back.searchParams.get("code")!, back.searchParams.get("iss")!);
  expect(s.get("mcpCredential", "fake")?.tokens?.access_token).toBeDefined();
  s.close();
});

test("an abandoned or replaced login keeps the working one until a login finishes", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  s.put("mcp", "fake", newInstance({ id: "fake", url: `http://127.0.0.1:${server.port}/mcp` }));
  const login = async () =>
    new URL(
      (
        await fetch((await startLogin(s, "fake", "http://localhost/oauth/callback"))!, { redirect: "manual" })
      ).headers.get("location")!,
    );
  const finish = (back: URL) =>
    finishLogin(s, back.searchParams.get("state")!, back.searchParams.get("code")!, back.searchParams.get("iss")!);
  await finish(await login());
  const working = s.get("mcpCredential", "fake")!;

  // Started in the browser and never finished: the stored login is untouched and still works.
  const abandoned = await login();
  expect(s.get("mcpCredential", "fake")).toEqual(working);
  expect(await call(s, "fake")).toBe(`token ${working.tokens!.access_token}`);

  // A newer login replaces it, and finishing that one replaces the stored login.
  const newer = await login();
  await expect(finish(abandoned)).rejects.toThrow("expired");
  await finish(newer);
  const now = s.get("mcpCredential", "fake")!;
  expect(now.tokens!.access_token).not.toBe(working.tokens!.access_token);
  expect(now.client!.client_id).not.toBe(working.client!.client_id);
  expect(now.loginId).not.toBe(working.loginId);
  const pending = await login();
  const original = s.get("mcp", "fake")!;
  s.put("mcp", "fake", newInstance({ id: "fake", url: `http://127.0.0.1:${server.port}/other` }));
  await expect(finish(pending)).rejects.toThrow("expired");
  s.put("mcp", "fake", original);
  await expect(finish(pending)).rejects.toThrow("expired");
  expect(s.get("mcpCredential", "fake")).toEqual(now);
  s.close();
});

test("a delayed MCP 401 can use rotated tokens but cannot retry a call under another sign-in", async () => {
  const s = new Store(":memory:");
  let calls = 0;
  const endpoint = Bun.serve({
    port: 0,
    fetch() {
      calls++;
      if (calls === 2) return new Response("ok");
      const current = s.get("mcpCredential", "fake")!;
      s.put("mcpCredential", "fake", {
        ...current,
        loginId: calls === 1 ? current.loginId : "different",
        tokens: { token_type: "Bearer", access_token: "updated-" + calls },
      });
      return new Response(null, { status: 401 });
    },
  });
  try {
    const url = `http://127.0.0.1:${endpoint.port}/mcp`;
    s.put("mcp", "fake", newInstance({ id: "fake", url }));
    s.put("mcpCredential", "fake", {
      instanceId: "fake",
      holder: "other",
      loginId: "first",
      tokens: { token_type: "Bearer", access_token: "initial" },
    });
    const send = authenticatedFetch(s, "fake");
    expect(await (await send(url, { method: "POST" })).text()).toBe("ok");
    await expect(send(url, { method: "POST" })).rejects.toThrow("changed");
    expect(calls).toBe(3);
    expect(s.list("refreshRequest")).toEqual([]);
  } finally {
    endpoint.stop(true);
    s.close();
  }
});

test("a login that cannot refresh keeps showing that it needs one", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  s.put("mcp", "fake", newInstance({ id: "fake", url: `http://127.0.0.1:${server.port}/mcp` }));
  const url = await startLogin(s, "fake", "http://localhost/oauth/callback");
  const back = new URL((await fetch(url!, { redirect: "manual" })).headers.get("location")!);
  await finishLogin(s, back.searchParams.get("state")!, back.searchParams.get("code")!, back.searchParams.get("iss")!);
  // As saved before the SDK bound tokens to their issuer, by a server that issued no refresh token.
  const c = s.get("mcpCredential", "fake")!;
  s.put("mcpCredential", "fake", {
    ...c,
    tokens: { access_token: c.tokens!.access_token, token_type: "Bearer" },
    expiresAt: s.now() - 1,
  });
  s.setLocal("mcpHealth:fake", JSON.stringify({ ok: false, needsLogin: true, at: s.now() }));
  await expect(refreshMcp(s, "fake")).rejects.toThrow("needs a login");
  expect(serverHealth(s, "fake")).toMatchObject({ needsLogin: true });
  s.close();
});

test("headers parse from lines or pairs; ids and URLs are validated", () => {
  expect(parseHeaders("x-posthog-project-id: 12345\nAuthorization: Bearer a:b")).toEqual({
    "x-posthog-project-id": "12345",
    Authorization: "Bearer a:b",
  });
  expect(parseHeaders(["x=1"])).toEqual({ x: "1" });
  expect(() => parseHeaders("Authorization private-value")).toThrow(/^bad header .*Name: value\)$/);
  expect(() => parseHeaders("private-value?: token")).toThrow(/^bad header .*Name: value\)$/);
  expect(() => newInstance({ id: "bad name", url: "https://x.dev" })).toThrow();
  expect(() => newInstance({ id: "ok", url: "http://example.com/mcp" })).toThrow();
  expect(newInstance({ id: "local", url: "http://localhost:3000/mcp" }).transport).toBe("http");
});

test("MCP refresh uses holder coordination and concurrent callers rotate once", async () => {
  const holder = new Store(":memory:");
  holder.setLocal("node", "holder");
  holder.put("mcp", "fake", newInstance({ id: "fake", url: `http://127.0.0.1:${server.port}/mcp` }));
  const url = await startLogin(holder, "fake", "http://localhost/oauth/callback");
  const response = await fetch(url!, { redirect: "manual" });
  const back = new URL(response.headers.get("location")!);
  await finishLogin(
    holder,
    back.searchParams.get("state")!,
    back.searchParams.get("code")!,
    back.searchParams.get("iss")!,
  );
  const remote = new Store(":memory:");
  remote.setLocal("node", "remote");
  copyRecords(holder, remote);
  addPeer(remote, "holder", "http://127.0.0.1:1", "fake", remote.now());
  const first = holder.get("mcpCredential", "fake")!.tokens!.access_token;
  await expect(refreshMcp(remote, "fake", true)).rejects.toThrow("holder");
  expect(remote.get("mcpCredential", "fake")?.tokens?.access_token).toBe(first);
  expect(remote.get("refreshRequest", "mcpCredential:fake")).toBeDefined();
  recordHealth(holder, "fake", { ok: true });
  const [a, b] = await Promise.all([refreshMcp(holder, "fake", true), refreshMcp(holder, "fake", true)]);
  expect(a.tokens?.access_token).toBe(b.tokens?.access_token);
  expect(a.tokens?.access_token).not.toBe(first);
  expect(serverHealth(holder, "fake")?.ok).toBe(true);
  holder.close();
  remote.close();
});

test("an MCP token endpoint that is briefly down keeps the valid token instead of asking for a login", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  s.put("mcp", "fake", newInstance({ id: "fake", url: `http://127.0.0.1:${server.port}/mcp` }));
  const url = await startLogin(s, "fake", "http://localhost/oauth/callback");
  const response = await fetch(url!, { redirect: "manual" });
  const back = new URL(response.headers.get("location")!);
  await finishLogin(s, back.searchParams.get("state")!, back.searchParams.get("code")!, back.searchParams.get("iss")!);
  const current = s.get("mcpCredential", "fake")!;
  s.put("mcpCredential", "fake", { ...current, expiresAt: s.now() + 60_000 }); // close to expiry, so it refreshes
  tokenEndpointDown = true;
  try {
    expect((await refreshMcp(s, "fake")).tokens?.access_token).toBe(current.tokens!.access_token);
  } finally {
    tokenEndpointDown = false;
  }
  expect(s.get("mcpCredential", "fake")!.needsLogin).toBeFalsy();
  expect(s.local("refreshError:mcpCredential:fake")).toBeDefined();
  s.close();
});

test("an always-on node takes over an MCP login that has no expiry, but not one for a server on another machine", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "srv");
  s.put("node", "srv", { id: "srv", alwaysOn: true });
  s.put("node", "mac", { id: "mac" });
  const tokens = { access_token: "at-never-expires", refresh_token: "rt-never-expires", token_type: "Bearer" };
  const urls = { hosted: "https://mcp.example.test/mcp", local: "http://127.0.0.1:23373/mcp" };
  for (const [id, url] of Object.entries(urls)) {
    s.put("mcp", id, newInstance({ id, url }));
    s.put("mcpCredential", id, { instanceId: id, holder: "mac", tokens });
  }
  await tickMcp(s);
  expect(s.get("mcpCredential", "hosted")).toMatchObject({ holder: "srv", tokens });
  expect(s.get("mcpCredential", "local")).toMatchObject({ holder: "mac", tokens });
  s.close();
});

test("expired MCP OAuth state is refused before token exchange", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  s.put("mcp", "fake", newInstance({ id: "fake", url: `http://127.0.0.1:${server.port}/mcp` }));
  const url = await startLogin(s, "fake", "http://localhost/oauth/callback");
  const response = await fetch(url!, { redirect: "manual" });
  const back = new URL(response.headers.get("location")!);
  s.now = () => Date.now() + 11 * 60000;
  await expect(
    finishLogin(s, back.searchParams.get("state")!, back.searchParams.get("code")!, back.searchParams.get("iss")!),
  ).rejects.toThrow("expired");
  expect(s.get("mcpCredential", "fake")?.tokens).toBeUndefined();
  s.close();
});

test("tailnet OAuth callback completes with one-time state without an admin bearer token", async () => {
  const { s, handler } = testDaemon({ node: "tailnet" });
  s.put("mcp", "fake", newInstance({ id: "fake", url: `http://127.0.0.1:${server.port}/mcp` }));
  const url = await startLogin(s, "fake", "http://127.0.0.1:7878/oauth/callback");
  const response = await fetch(url!, { redirect: "manual" });
  const result = await handler.fetch(new Request(response.headers.get("location")!), { listener: "tailnet" });
  expect(result.status).toBe(200);
  expect(s.get("mcpCredential", "fake")?.tokens?.access_token).toBeDefined();
  expect(await result.text()).toContain("Logged in");
});
