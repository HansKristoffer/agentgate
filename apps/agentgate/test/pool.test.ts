import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Credentials } from "../src/credentials.ts";
import { CLAUDE, claude, parseUsage } from "../src/llm/claude.ts";
import { cool, cooldowns, resetCooldown } from "../src/llm/policy.ts";
import { accountStatus, proxy, unknownQuota } from "../src/llm/pool.ts";
import { Quotas, recordUsage } from "../src/llm/quota.ts";
import { providers } from "../src/llm/providers.ts";
import { activeAccount, route } from "../src/llm/routing.ts";
import { Telemetry, interruptPending, requests } from "../src/llm/telemetry.ts";
import { Store } from "../src/store.ts";

// Fake Anthropic: behaviour per bearer token.
// "unmetered" answers without quota headers; "disk-full" makes every store write fail as the upstream answers.
type Mode = "ok" | "quota" | "unmetered" | "disk-full";
let modes: Record<string, Mode> = {};
let seen: string[] = [];
let bodies: string[] = [];
const soon = Math.floor(Date.now() / 1000) + 3600;
const later = Math.floor(Date.now() / 1000) + 7200;

const upstream = Bun.serve({
  port: 0,
  async fetch(req) {
    const token = req.headers.get("authorization")!.replace("Bearer ", "");
    seen.push(token);
    const reset = token === "tok-a" ? soon : later;
    const quota = {
      "anthropic-ratelimit-unified-5h-utilization": "0.42",
      "anthropic-ratelimit-unified-5h-reset": String(reset),
      "anthropic-ratelimit-unified-7d-utilization": "0.10",
      "anthropic-ratelimit-unified-7d-reset": String(reset + 86400),
      "anthropic-ratelimit-unified-status": "allowed",
    };
    const mode = modes[token] ?? "ok";
    if (mode === "quota")
      return new Response('{"type":"error"}', {
        status: 429,
        headers: {
          ...quota,
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-5h-status": "rejected",
          "anthropic-ratelimit-unified-5h-utilization": "1.0",
        },
      });
    if (mode === "disk-full")
      s.db.run = () => {
        throw new Error("database or disk is full");
      };
    const raw = await req.text();
    bodies.push(raw);
    const body = JSON.parse(raw) as { metadata?: { user_id?: string } };
    return new Response(
      `event: message_start\ndata: ${JSON.stringify({ user: body.metadata?.user_id, beta: req.headers.get("anthropic-beta"), usage: { input_tokens: 1 } })}\n\n`,
      {
        headers: { ...(mode === "unmetered" ? {} : quota), "content-type": "text/event-stream" },
      },
    );
  },
});
const originalApi = CLAUDE.api;
CLAUDE.api = `http://127.0.0.1:${upstream.port}`;
afterAll(() => {
  upstream.stop(true);
  CLAUDE.api = originalApi;
});

let s: Store;
let creds: Credentials;
afterEach(() => s?.close());

beforeEach(() => {
  modes = {};
  seen = [];
  bodies = [];
  s = new Store(":memory:");
  s.setLocal("node", "n1");
  for (const [id, prio] of [
    ["a", 2],
    ["b", 1],
  ] as const) {
    s.put("account", id, { id, provider: "claude", label: id, priority: prio });
    s.put("credential", id, {
      accountId: id,
      accessToken: `tok-${id}`,
      refreshToken: `rt-${id}`,
      expiresAt: Date.now() + 8 * 3600_000,
      accountUuid: `uuid-${id}`,
      holder: "n1",
    });
  }
  creds = new Credentials(
    s,
    () => Promise.reject(new Error("no refresh in this test")),
    async () => {},
  );
});

const send = (
  body = JSON.stringify({
    model: "claude-sonnet-4-5",
    metadata: { user_id: "user_abc_account_00000000-0000_session_xyz" },
  }),
  headers: Record<string, string> = {},
) =>
  proxy(
    s,
    creds,
    claude,
    new Request("http://x/anthropic/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer agentgate",
        "anthropic-beta": "claude-code-20250219",
        ...headers,
      },
      body,
    }),
    "/v1/messages?beta=true",
  );

test("forwards with the account's token, oauth beta and account uuid; records quota", async () => {
  const res = await send();
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).toContain("account_uuid-a_session");
  expect(text).toContain("oauth-2025-04-20");
  expect(seen).toEqual(["tok-a"]);
  const u = s.get("usage", "a")!;
  expect(u.windows.find((w) => w.name === "5h")!.usedPct).toBeCloseTo(42);
  expect(s.local("active:claude")).toBe("a");
});

test("a body whose user_id already names the account is forwarded byte for byte", async () => {
  const body = '{ "model": "claude-sonnet-4-5",\n  "metadata": { "user_id": "user_abc_account_uuid-a_session_xyz" } }';
  await (await send(body)).text();
  expect(bodies).toEqual([body]);
});

test("a Claude session's affinity follows its X-Claude-Code-Session-Id", async () => {
  s.put("setting", "settings", {
    ...s.settings(),
    strategy: "round-robin",
    sessionAffinity: true,
  });
  // Each request's metadata names a different session; only the header is the same.
  for (const metadata of ["first", "second"])
    await (
      await send(
        JSON.stringify({ model: "claude-sonnet-4-5", metadata: { user_id: JSON.stringify({ session_id: metadata }) } }),
        { "x-claude-code-session-id": "header-session" },
      )
    ).text();
  expect(seen).toEqual(["tok-a", "tok-a"]);
});

test("a quota 429 is retried on the next account; the client never sees it", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {});
  await send();
  modes["tok-a"] = "quota";
  const res = await send();
  const events = logged.mock.calls.map(([line]) => line);
  logged.mockRestore();
  expect(res.status).toBe(200);
  expect(seen).toEqual(["tok-a", "tok-a", "tok-b"]);
  expect(s.get("usage", "a")!.status).toBe("exhausted");
  expect(s.local("active:claude")).toBe("b");
  // Only events reach the daemon log, not each successful request.
  expect(events).toEqual([
    "claude a: active subscription changed",
    "claude a: quota exhausted; switching",
    "claude b: active subscription changed",
  ]);
  // Sticky: the next turn stays on b even though a has higher priority.
  await send();
  expect(seen.at(-1)).toBe("tok-b");
});

test("a store that stops taking writes while the upstream answers still delivers the response", async () => {
  const run = s.db.run;
  modes["tok-a"] = "disk-full";
  try {
    const res = await send();
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("event: message_start");
  } finally {
    s.db.run = run;
  }
});

test("a request whose telemetry cannot be created is still proxied", async () => {
  s.db.run("drop table proxy_requests");
  const res = await send();
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("event: message_start");
});

test("unknown quota is recorded when it starts, not on every response, and only for providers with quota headers", async () => {
  modes["tok-a"] = "unmetered";
  const start = Date.now();
  s.now = () => start;
  await (await send()).text();
  s.now = () => start + 60_000;
  await (await send()).text();
  // Cursor reports no quota in its headers, so it never shows as unknown.
  expect(unknownQuota(s, Object.values(providers))).toStrictEqual({ claude: String(start), codex: undefined });
});

test("the app hears of a switch of active account once, and not of later requests on it", async () => {
  modes = { "tok-a": "unmetered", "tok-b": "unmetered" };
  await (await send()).text();
  s.put("account", "a", { ...s.get("account", "a")!, enabled: false });
  let bumps = 0;
  s.onChange = (topic) => topic === "status" && bumps++;
  await (await send()).text();
  expect(s.local("active:claude")).toBe("b");
  expect(bumps).toBe(1);
  await (await send()).text();
  expect(bumps).toBe(1);
});

test("whenExhausted fail returns 429 with retry-after of the earliest reset", async () => {
  modes["tok-a"] = "quota";
  modes["tok-b"] = "quota";
  const res = await send();
  expect(res.status).toBe(429);
  const retry = Number(res.headers.get("retry-after"));
  expect(retry).toBeGreaterThan(3500);
  expect(retry).toBeLessThanOrEqual(3600);
  expect(await res.json()).toMatchObject({ error: { type: "rate_limit_error" } });
});

test("automatic routing spends the quota whose weekly window resets soonest, not the active account's", () => {
  const now = s.now(),
    hour = 3600_000;
  s.now = () => now;
  activeAccount.set(s, "claude", "a");
  // The active account's five-hour window has reset and its week has days left; b's week ends in five hours.
  recordUsage(s, "a", {
    windows: [
      { name: "5h", usedPct: 4, resetsAt: now - 60_000 },
      { name: "7d", usedPct: 7, resetsAt: now + 157 * hour },
    ],
    status: "ok",
  });
  recordUsage(s, "b", { windows: [{ name: "7d", usedPct: 34, resetsAt: now + 5 * hour }], status: "ok" });
  expect(route(s, "claude", "claude-sonnet-4-5")).toMatchObject({
    account: "b",
    reason: "soonest reset, then priority",
  });

  // A fuller five-hour window that resets sooner does not outrank the weekly window.
  recordUsage(s, "a", {
    windows: [
      { name: "5h", usedPct: 80, resetsAt: now + hour },
      { name: "7d", usedPct: 7, resetsAt: now + 157 * hour },
    ],
    status: "ok",
  });
  expect(route(s, "claude", "claude-sonnet-4-5").account).toBe("b");

  // Weeks ending minutes apart are level, so the active account keeps serving.
  recordUsage(s, "a", { windows: [{ name: "7d", usedPct: 7, resetsAt: now + 5 * hour + 10 * 60_000 }], status: "ok" });
  expect(route(s, "claude", "claude-sonnet-4-5").account).toBe("a");

  // An account at the switch threshold comes last, however soon it resets.
  recordUsage(s, "b", { windows: [{ name: "7d", usedPct: 98, resetsAt: now + hour }], status: "ok" });
  activeAccount.set(s, "claude", "b");
  expect(route(s, "claude", "claude-sonnet-4-5").account).toBe("a");
});

const sendOwn = (path: string) =>
  proxy(
    s,
    creds,
    claude,
    new Request(`http://x/anthropic${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok-own" },
      body: JSON.stringify({ model: "claude-sonnet-4-5" }),
    }),
    path,
  );

test("a client with its own login keeps it for non-model paths and gets pooled tokens for model calls", async () => {
  await sendOwn("/api/oauth/profile");
  await sendOwn("/v1/messages");
  expect(seen).toEqual(["tok-own", "tok-a"]);
});

test("with every pooled account exhausted, a client's own login is the last resort", async () => {
  modes["tok-a"] = "quota";
  modes["tok-b"] = "quota";
  const res = await sendOwn("/v1/messages");
  expect(res.status).toBe(200);
  expect(seen).toEqual(["tok-a", "tok-b", "tok-own"]);
});

test("a late 401 uses the token already refreshed by a peer without rotating it again", async () => {
  const refresh = spyOn(creds, "refresh");
  const endpoint = Bun.serve({
    port: 0,
    fetch(req) {
      if (req.headers.get("authorization") === "Bearer tok-a") {
        s.put("credential", "a", { ...s.get("credential", "a")!, accessToken: "replacement", holder: "peer" });
        return new Response(null, { status: 401 });
      }
      return new Response(req.headers.get("authorization") === "Bearer replacement" ? "updated" : "other account");
    },
  });
  const api = CLAUDE.api;
  CLAUDE.api = `http://127.0.0.1:${endpoint.port}`;
  try {
    expect(await (await send()).text()).toBe("updated");
    expect(refresh).not.toHaveBeenCalled();
    expect(s.list("refreshRequest")).toEqual([]);
  } finally {
    CLAUDE.api = api;
    endpoint.stop(true);
    refresh.mockRestore();
  }
});

test("rounded usage never hides exhaustion or a confirmed reset", () => {
  const resetsAt = s.now() + 60_000;
  const usage = (usedPct: number) =>
    recordUsage(
      s,
      "a",
      {
        windows: [{ name: "5h", usedPct, resetsAt }],
        status: usedPct === 100 ? "exhausted" : "ok",
      },
      undefined,
      "poll",
    );
  usage(99.9);
  usage(100);
  expect(s.get("usage", "a")?.windows[0]?.usedPct).toBe(100);
  usage(99.9);
  expect(s.get("usage", "a")?.windows[0]?.usedPct).toBe(99.9);
});

test("an unauthorized account with a failed refresh falls through to the second account", async () => {
  const original = claude.prepare;
  const endpoint = Bun.serve({
    port: 0,
    fetch(req) {
      return req.headers.get("authorization") === "Bearer tok-a"
        ? new Response("unauthorized", { status: 401 })
        : new Response("second account");
    },
  });
  const provider = {
    ...claude,
    prepare: (...args: Parameters<typeof original>) => ({
      ...original(...args),
      url: `http://127.0.0.1:${endpoint.port}`,
    }),
  };
  const res = await proxy(
    s,
    creds,
    provider,
    new Request("http://x", { method: "POST", body: '{"model":"sonnet"}' }),
    "/v1/messages",
  );
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("second account");
  endpoint.stop(true);
});

test("a model-specific quota does not exhaust other models", async () => {
  const original = claude.prepare;
  const endpoint = Bun.serve({
    port: 0,
    fetch() {
      return new Response("quota", {
        status: 429,
        headers: {
          "anthropic-ratelimit-unified-7d_opus-utilization": "1",
          "anthropic-ratelimit-unified-7d_opus-reset": String(soon),
          "anthropic-ratelimit-unified-7d_opus-status": "rejected",
        },
      });
    },
  });
  s.put("account", "b", { ...s.get("account", "b")!, enabled: false });
  const provider = {
    ...claude,
    prepare: (...args: Parameters<typeof original>) => ({
      ...original(...args),
      url: `http://127.0.0.1:${endpoint.port}`,
    }),
    classify429: () => "quota" as const,
  };
  await proxy(
    s,
    creds,
    provider,
    new Request("http://x", { method: "POST", body: '{"model":"claude-opus"}' }),
    "/v1/messages",
  );
  expect(s.get("usage", "a")?.exhaustedUntil).toBeUndefined();
  const res = await send();
  expect(res.status).toBe(200);
  await res.text();
  endpoint.stop(true);
});

test("malformed quota headers are ignored; body size is bounded", async () => {
  expect(claude.usage(new Headers({ "anthropic-ratelimit-unified-5h-utilization": "NaN" }))).toBeUndefined();
  const response = await proxy(
    s,
    creds,
    claude,
    new Request("http://x", { method: "POST", body: "a".repeat(100) }),
    "/v1/messages",
    { maxBody: 16, headerTimeout: 100, streamIdle: 100 },
  );
  expect(response.status).toBe(413);
});

test("an exhausted quota window without a reset cannot permanently disable an account", async () => {
  const now = s.now();
  s.now = () => now;
  recordUsage(s, "a", { windows: [{ name: "5h", usedPct: 100 }], status: "exhausted" });
  expect(s.get("usage", "a")?.windows[0]?.resetsAt).toBe(now + 60000);
  s.now = () => now + 61000;
  expect(route(s, "claude", "sonnet").account).toBe("a");
});

test("the usage endpoint maps onto the quota windows", () => {
  expect(
    parseUsage({
      five_hour: { utilization: 18, resets_at: "2026-10-02T12:30:00Z" },
      seven_day: { utilization: 100, resets_at: null },
      seven_day_cowork: { utilization: 50 },
      seven_day_opus: null,
    }),
  ).toEqual({
    windows: [
      { name: "5h", usedPct: 18, resetsAt: Date.parse("2026-10-02T12:30:00Z") },
      { name: "7d", usedPct: 100, resetsAt: undefined },
    ],
    status: "exhausted",
  });
  expect(parseUsage({ five_hour: { utilization: 1, locked_reason: "x" } })).toMatchObject({
    status: "exhausted",
    windows: [{ name: "5h", usedPct: 100 }],
  });
  expect(parseUsage({})).toBeUndefined();
});

test("a locked account is skipped by the pool; a lock on the Opus window only affects Opus", () => {
  const choose = (s: Store, provider: "claude", model: string) => route(s, provider, model).account;
  const p = new Store(":memory:");
  p.setLocal("node", "n");
  for (const id of ["claude-a", "claude-b"]) {
    p.put("account", id, { id, provider: "claude", label: id, enabled: true, priority: id === "claude-a" ? 1 : 0 });
    p.put("credential", id, {
      accountId: id,
      accessToken: "t",
      refreshToken: "r",
      expiresAt: Date.now() + 3600_000,
      holder: "n",
    });
  }
  const resetsAt = new Date(Date.now() + 3600_000).toISOString();
  recordUsage(p, "claude-a", parseUsage({ five_hour: { utilization: 1, locked_reason: "x", resets_at: resetsAt } })!);
  expect(choose(p, "claude", "claude-sonnet-5")).toBe("claude-b");
  recordUsage(
    p,
    "claude-b",
    parseUsage({
      five_hour: { utilization: 1 },
      seven_day_opus: { utilization: 1, locked_reason: "x", resets_at: resetsAt },
    })!,
  );
  expect(choose(p, "claude", "claude-opus-5")).toBeUndefined();
  expect(choose(p, "claude", "claude-sonnet-5")).toBe("claude-b");
  p.close();
});

test("usage is polled only for idle accounts, and stopping the daemon aborts a poll without recording", async () => {
  const pollUsage = (
    s: Store,
    token: (id: string) => Promise<{ accessToken: string }>,
    signal = new AbortController().signal,
  ) =>
    new Quotas(
      s,
      {
        token: async (id) => ({ ...s.get("credential", id)!, ...(await token(id)) }),
        refresh: () => Promise.reject(new Error("No refresh expected")),
      },
      { claude },
    ).poll(signal);
  const s = new Store(":memory:");
  s.setLocal("node", "n");
  for (const id of ["claude-idle", "claude-busy"]) {
    s.put("account", id, { id, provider: "claude", label: id, enabled: true, priority: 0 });
    s.put("credential", id, {
      accountId: id,
      accessToken: "t",
      refreshToken: "r",
      expiresAt: Date.now() + 3600_000,
      holder: "n",
    });
  }
  s.put("usage", "claude-busy", {
    accountId: "claude-busy",
    observedAt: Date.now(),
    observedBy: "n",
    windows: [],
    status: "ok",
  });
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ five_hour: { utilization: 42, resets_at: null } }))) as unknown as typeof fetch;
  try {
    await pollUsage(s, async (id) => {
      asked.push(id);
      return { accessToken: "t" };
    });
    await pollUsage(s, async (id) => {
      asked.push(id);
      return { accessToken: "t" };
    }); // not again within 10 minutes
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(asked).toEqual(["claude-idle"]);
  expect(s.get("usage", "claude-idle")?.windows[0]?.usedPct).toBe(42);

  // Stopping the daemon aborts the request and records nothing.
  s.setLocal("quotaHealth:claude-idle", undefined);
  s.put("usage", "claude-idle", { ...s.get("usage", "claude-idle")!, observedAt: Date.now() - 11 * 60_000 });
  const stop = new AbortController();
  let sawAbort = false;
  const asked2 = Promise.withResolvers<void>();
  globalThis.fetch = ((_: unknown, init: RequestInit) =>
    new Promise<Response>((_r, reject) => {
      asked2.resolve();
      init.signal!.addEventListener("abort", () => {
        sawAbort = true;
        reject(new Error("aborted"));
      });
    })) as unknown as typeof fetch;
  try {
    const poll = pollUsage(s, async () => ({ accessToken: "t" }), stop.signal);
    await asked2.promise;
    stop.abort();
    await poll;
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(sawAbort).toBe(true);
  expect(s.get("usage", "claude-idle")?.windows.find((w) => w.name === "5h")?.usedPct).toBe(42);
  s.close();
});

test("an account whose login failed does not hide the other's quota 429 behind a login 503", async () => {
  s.put("credential", "a", { ...s.get("credential", "a")!, expiresAt: Date.now() - 1000 }); // expired, refresh fails
  modes["tok-b"] = "quota";
  const res = await send();
  expect(res.status).toBe(429);
  expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(seen).toEqual(["tok-b"]);
});

test("a short cooldown after a longer one keeps the longer one's reason, and only a start is news", () => {
  let bumps = 0;
  s.onChange = (topic) => topic === "status" && bumps++;
  cool(s, "a", "rate", Date.now() + 60_000);
  expect(bumps).toBe(1);
  cool(s, "a", "transient", Date.now() + 15_000);
  expect(bumps).toBe(1);
  expect(cooldowns(s, "a")).toMatchObject([{ reason: "rate" }]);
  cool(s, "a", "transient", Date.now() + 120_000);
  expect(cooldowns(s, "a")).toMatchObject([{ reason: "transient" }]);
});

test("an expired login this node holds is refreshing, not a sign-in, and a day-long backoff benches the account", () => {
  const state = (id: string) => accountStatus(s, s.get("account", id)!).state;
  s.put("credential", "a", { ...s.get("credential", "a")!, expiresAt: Date.now() - 1000 });
  expect(state("a")).toEqual({ kind: "refreshing" });
  s.put("credential", "a", { ...s.get("credential", "a")!, holder: "server" });
  expect(state("a")).toEqual({ kind: "waiting-for-holder", holder: "server" });

  const tomorrow = Date.now() + 86_400_000;
  cool(s, "b", "transient", tomorrow);
  expect(state("b")).toEqual({ kind: "cooling", until: tomorrow, reason: "transient" });
});

test("requests a stopped daemon left pending are marked interrupted", () => {
  const left = new Telemetry(s, "claude").request.id;
  interruptPending(s);
  expect(requests(s).requests.find((r) => r.id === left)?.outcome).toBe("interrupted");
  expect(requests(s, { outcome: "pending" }).requests).toEqual([]);
});

/** Requests to a fake upstream that misbehaves for the accounts whose token is in `broken`: it never starts its reply when
 * `stall`, and otherwise answers 500. */
async function withFaults(stall: boolean, run: (broken: Set<string>, request: () => Promise<number>) => Promise<void>) {
  const broken = new Set<string>();
  const faulty = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: (req) => {
      if (!broken.has(req.headers.get("authorization")!.replace("Bearer ", ""))) return Response.json({});
      return stall ? new Promise<Response>(() => {}) : new Response("", { status: 500 });
    },
  });
  CLAUDE.api = `http://127.0.0.1:${faulty.port}`;
  const request = async () => {
    const res = await proxy(
      s,
      creds,
      claude,
      new Request("http://x/", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer agentgate" },
        body: JSON.stringify({ model: "claude-opus-5-6", stream: true }),
      }),
      "/v1/messages",
      { headerTimeout: broken.size && stall ? 50 : 30_000, streamIdle: 30_000, maxBody: 1024 },
    );
    await res.text();
    return res.status;
  };
  try {
    await run(broken, request);
  } finally {
    CLAUDE.api = `http://127.0.0.1:${upstream.port}`;
    faulty.stop(true);
  }
}

test("one slow reply does not take the only account away from other sessions", async () => {
  s.del("account", "b");
  await withFaults(true, async (broken, request) => {
    broken.add("tok-a");
    expect(await request()).toBe(502);
    expect(await request()).toBe(502);
    expect(cooldowns(s, "a")).toEqual([]);
    broken.clear();
    expect(await request()).toBe(200);
  });
});

test("an account rests after two failures in a row, and an answer in between starts the count over", async () => {
  await withFaults(false, async (broken, request) => {
    broken.add("tok-a");
    expect(await request()).toBe(500);
    broken.clear();
    expect(await request()).toBe(200);
    broken.add("tok-a");
    expect(await request()).toBe(500);
    expect(cooldowns(s, "a")).toEqual([]);
    expect(await request()).toBe(500);
    expect(cooldowns(s, "a")).toMatchObject([{ reason: "transient" }]);
    // Account b takes over while a rests.
    expect(await request()).toBe(200);
    expect(activeAccount.get(s, "claude")).toBe("b");
  });
});

test("an account the provider refuses hands the request to the next one, and is skipped for that model", async () => {
  const asked: string[] = [];
  const refusing = new Set(["tok-a"]);
  const server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const token = req.headers.get("authorization")!.replace("Bearer ", "");
      asked.push(token);
      return refusing.has(token)
        ? Response.json({ error: { type: "permission_error", message: `${token} is suspended` } }, { status: 403 })
        : Response.json({});
    },
  });
  CLAUDE.api = `http://127.0.0.1:${server.port}`;
  try {
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect(asked).toEqual(["tok-a", "tok-b", "tok-b"]);

    // When every account refuses, the client sees the provider's own words, and no account is benched for it.
    resetCooldown(s, "a");
    refusing.add("tok-b");
    const res = await send();
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("is suspended");
    expect([...cooldowns(s, "a"), ...cooldowns(s, "b")]).toEqual([]);

    // When the other account is only out of quota, the client hears when that resets.
    refusing.delete("tok-b");
    const resetsAt = Date.now() + 3600_000;
    const windows = [{ name: "7d", usedPct: 100, resetsAt }];
    s.put("usage", "b", { accountId: "b", observedAt: Date.now(), observedBy: "n1", windows, status: "exhausted" });
    const waiting = await send();
    expect(waiting.status).toBe(429);
    expect(Number(waiting.headers.get("retry-after"))).toBeGreaterThan(3000);

    // A path that is about one account is not asked of another.
    asked.length = 0;
    const profile = new Request("http://x/", { headers: { authorization: "Bearer agentgate" } });
    expect((await proxy(s, creds, claude, profile, "/api/oauth/profile")).status).toBe(403);
    expect(asked).toHaveLength(1);
  } finally {
    CLAUDE.api = `http://127.0.0.1:${upstream.port}`;
    server.stop(true);
  }
});

test("a running session stays on its account when another one's quota becomes the next to expire", async () => {
  const quota = (id: string, hours: number) => {
    const windows = [{ name: "7d", usedPct: 10, resetsAt: Date.now() + hours * 3600_000 }];
    s.put("usage", id, { accountId: id, observedAt: Date.now(), observedBy: "n1", windows, status: "ok" });
  };
  const session = (id: string) => send(undefined, { "x-claude-code-session-id": id });
  quota("a", 24);
  quota("b", 48);
  modes = { "tok-a": "unmetered", "tok-b": "unmetered" };
  await (await session("running")).text();
  // Account a's week starts over, so b's quota is now the one that would go unused first.
  quota("a", 7 * 24);
  await (await session("running")).text();
  await (await session("new")).text();
  expect(seen).toEqual(["tok-a", "tok-a", "tok-b"]);
});
