import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listLogins, syncLogins } from "../src/logins.ts";
import { host } from "../src/logins/host.ts";
import { gcloudLoginChanged, needsLogin, recordHealth, serverHealth } from "../src/mcp/gateway.ts";
import { gcloudFetch, signsInWithGcloud } from "../src/mcp/google.ts";
import { startLogin } from "../src/mcp/oauth.ts";
import { fromPreset, newInstance, preset } from "../src/mcp/templates.ts";
import { Store } from "../src/store.ts";

const temp = mkdtempSync(join(tmpdir(), "agentgate-gcloud-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const adc = (refresh: string, quotaProject?: string) =>
  JSON.stringify({
    type: "authorized_user",
    client_id: "cid",
    client_secret: "csecret",
    refresh_token: refresh,
    quota_project_id: quotaProject,
  });
/** The application-default login the shared gcloud login writes on each machine. */
function login(refresh: string, quotaProject?: string) {
  const dir = join(host.home, ".config", "gcloud");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "application_default_credentials.json"), adc(refresh, quotaProject));
}

/** Every refresh token sent to Google's token endpoint, and the bearers the MCP server saw. */
let exchanges: string[];
let seen: { authorization: string | null; project: string | null }[];
let revoked: Set<string>;
let accepted: Set<string>;
/** Set to make the token endpoint fail with a 503. */
let down: boolean;
/** Held token exchanges, released together to make callers overlap. */
let gate: Promise<void> | undefined;
const saved = { home: host.home, fetch: globalThis.fetch };
let n = 0;
beforeEach(() => {
  host.home = join(temp, `home-${n++}`);
  [exchanges, seen, revoked, accepted, down, gate] = [[], [], new Set(), new Set(), false, undefined];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    if (String(url).startsWith("https://oauth2.googleapis.com/token")) {
      const refresh = new URLSearchParams(String(init?.body)).get("refresh_token")!;
      exchanges.push(refresh);
      await gate;
      if (down) return new Response("unavailable", { status: 503 });
      if (revoked.has(refresh)) return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({ access_token: `ya29.${refresh}.${exchanges.length - 1}`, expires_in: 3600 });
    }
    const headers = new Headers(init?.headers);
    seen.push({ authorization: headers.get("authorization"), project: headers.get("x-goog-user-project") });
    return new Response(null, { status: accepted.has(headers.get("authorization") ?? "") ? 200 : 401 });
  }) as typeof fetch;
});
afterEach(() => {
  host.home = saved.home;
  globalThis.fetch = saved.fetch;
});

const FIRESTORE = "https://firestore.googleapis.com/mcp";
const POST = { method: "POST" };
function store(at = 1_000_000) {
  const s = new Store(":memory:");
  s.now = () => at;
  return s;
}

test("Google's hosted servers use the gcloud login unless the user set a credential header", () => {
  const firestore = fromPreset(preset("firestore")!);
  expect(signsInWithGcloud(firestore.url!, firestore.headers)).toBe(true);
  expect(signsInWithGcloud("https://developerknowledge.googleapis.com/mcp", { "X-Goog-Api-Key": "k" })).toBe(false);
  expect(signsInWithGcloud("https://logging.googleapis.com/mcp", { Authorization: "Bearer t" })).toBe(false);
  expect(signsInWithGcloud("https://mcp.linear.app/mcp")).toBe(false);
});

test("calls carry an access token from the gcloud login and its quota project, reused until it expires", async () => {
  let now = 1_000_000;
  const s = store();
  s.now = () => now;
  login("r1", "billing");
  accepted = new Set(["Bearer ya29.r1.0", "Bearer ya29.r1.1"]);
  const send = gcloudFetch(s);
  expect((await send(FIRESTORE, POST)).status).toBe(200);
  expect((await send(FIRESTORE, { ...POST, headers: { "X-Goog-User-Project": "mine" } })).status).toBe(200);
  expect(seen).toEqual([
    { authorization: "Bearer ya29.r1.0", project: "billing" },
    { authorization: "Bearer ya29.r1.0", project: "mine" },
  ]);
  now += 3540_000 - 1; // a minute before Google's hour is up
  await send(FIRESTORE, POST);
  expect(exchanges).toEqual(["r1"]);
  now += 1;
  await send(FIRESTORE, POST);
  expect(exchanges).toEqual(["r1", "r1"]);
});

test("without a login of its own, a machine uses the shared gcloud login record", async () => {
  const s = store();
  s.put("login", "gcloud", { id: "gcloud", from: "laptop", account: "me@example.com", credentials: adc("shared") });
  accepted = new Set(["Bearer ya29.shared.0"]);
  expect((await gcloudFetch(s)(FIRESTORE, POST)).status).toBe(200);
});

test("a refused access token is replaced once, and a replacement refused too is not sent again", async () => {
  const s = store(5_000_000_000);
  login("r2");
  accepted = new Set(["Bearer ya29.r2.1"]);
  const send = gcloudFetch(s);
  expect((await send(FIRESTORE, POST)).status).toBe(200);
  expect(seen.map((r) => r.authorization)).toEqual(["Bearer ya29.r2.0", "Bearer ya29.r2.1"]);

  accepted = new Set();
  seen = [];
  expect((await send(FIRESTORE, POST)).status).toBe(401);
  expect((await send(FIRESTORE, POST)).status).toBe(401);
  expect(seen.map((r) => r.authorization)).toEqual([
    "Bearer ya29.r2.1",
    "Bearer ya29.r2.2",
    "Bearer ya29.r2.3", // ya29.r2.2 was refused twice in a row and dropped
    "Bearer ya29.r2.4",
  ]);
});

test("concurrent calls share one exchange: a refresh token Google ended goes to Google once, an outage asks once", async () => {
  const s = store(9_000_000_000);
  login("ended");
  revoked.add("ended");
  let release!: () => void;
  gate = new Promise((r) => (release = r));
  const calls = [gcloudFetch(s)(FIRESTORE, POST), gcloudFetch(s)(FIRESTORE, POST)].map((p) => p.catch((e) => e));
  release();
  for (const e of await Promise.all(calls)) expect(needsLogin(e)).toBe(true);
  expect(needsLogin(await gcloudFetch(s)(FIRESTORE, POST).catch((e) => e))).toBe(true);
  expect(exchanges).toEqual(["ended"]);
  expect(seen).toEqual([]);

  login("fine");
  down = true;
  gate = new Promise((r) => (release = r));
  const outage = [gcloudFetch(s)(FIRESTORE, POST), gcloudFetch(s)(FIRESTORE, POST)].map((p) => p.catch((e) => e));
  release();
  for (const e of await Promise.all(outage)) expect(needsLogin(e)).toBe(false);
  expect(exchanges).toEqual(["ended", "fine"]);
  // The outage is not kept: the next call asks again.
  down = false;
  accepted = new Set(["Bearer ya29.fine.2"]);
  expect((await gcloudFetch(s)(FIRESTORE, POST)).status).toBe(200);
});

test("gcloud health checks and MCP share a refusal across restarts and recover with a new login", async () => {
  const file = join(host.home, "test.db");
  let s = new Store(file);
  const share = (refresh: string) =>
    s.put("login", "gcloud", { id: "gcloud", from: "laptop", account: "me@example.com", credentials: adc(refresh) });
  s.put("node", s.nodeId, { id: s.nodeId });
  share("old-session");
  revoked.add("old-session");
  const check = () => syncLogins(s, ["gcloud"]);
  const call = () => gcloudFetch(s)(FIRESTORE, POST);
  try {
    let release!: () => void;
    gate = new Promise((resolve) => (release = resolve));
    const health = check();
    const mcp = call().catch((e) => e);
    release();
    await health;
    expect(needsLogin(await mcp)).toBe(true);
    expect(listLogins(s)[0]!.problems).toHaveLength(1);
    s.close();
    s = new Store(file);
    await check();
    expect(needsLogin(await call().catch((e) => e))).toBe(true);
    expect(exchanges).toEqual(["old-session"]);

    share("new-session");
    await check();
    expect(listLogins(s)[0]!.problems).toEqual([]);
    accepted.add(`Bearer ya29.new-session.${exchanges.length}`);
    expect((await call()).status).toBe(200);
  } finally {
    s.close();
  }
});

test("a Google MCP call stops if the login changes during a token exchange or before a 401 arrives", async () => {
  const send = gcloudFetch(store());
  login("initial");
  let release!: () => void;
  gate = new Promise((resolve) => (release = resolve));
  const first = send(FIRESTORE, POST);
  login("replacement");
  release();
  await expect(first).rejects.toThrow("login changed");
  expect(seen).toEqual([]);

  const fetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const response = await fetch(url, init);
    if (response.status === 401) login("third");
    return response;
  }) as typeof globalThis.fetch;
  await expect(send(FIRESTORE, POST)).rejects.toThrow("login changed");
  expect(seen).toHaveLength(1);
  expect(exchanges).toEqual(["initial", "replacement"]);
});

test("without the gcloud login a Google server needs a login, and its MCP sign-in points to Shared logins", async () => {
  const missing = await gcloudFetch()(FIRESTORE, POST).catch((e) => e);
  expect(needsLogin(missing)).toBe(true);
  expect(String(missing)).toContain("agentgate logins signin gcloud");
  expect(seen).toEqual([]);

  const s = store();
  s.put("mcp", "firestore", fromPreset(preset("firestore")!));
  await expect(startLogin(s, "firestore", "http://127.0.0.1:7878/oauth/callback")).rejects.toThrow("Shared logins");
  expect(s.get("mcpCredential", "firestore")).toBeUndefined();
});

test("a new gcloud login forgets that Google servers needed one, and leaves other servers alone", () => {
  const s = store();
  s.put("mcp", "firestore", fromPreset(preset("firestore")!));
  s.put("mcp", "linear", newInstance({ id: "linear", url: "https://mcp.linear.app/mcp" }));
  recordHealth(s, "firestore", { ok: false, needsLogin: true });
  recordHealth(s, "linear", { ok: false, needsLogin: true });
  expect(gcloudLoginChanged(s)).toBe(true);
  expect(serverHealth(s, "firestore")).toBeUndefined();
  expect(serverHealth(s, "linear")?.needsLogin).toBe(true);
  expect(gcloudLoginChanged(s)).toBe(false);
});
