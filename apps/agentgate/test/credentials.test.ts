import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canRefresh, Credentials, NeedsLogin, refreshOwned, tokenHash } from "../src/credentials.ts";
import { CLAUDE, claude } from "../src/llm/claude.ts";
import { accountStatus } from "../src/llm/pool.ts";
import { Store, type Data, type Stored } from "../src/store.ts";
import { noteSyncRound, noteSyncTurn } from "../src/sync.ts";
import { addPeer, copyRecords } from "./fixtures/store.ts";

// Fake OAuth endpoint that rotates refresh tokens: each one works exactly once.
let valid = new Set<string>();
let refreshes = 0;
/** Refresh tokens sent again after they were used: a provider that detects reuse revokes the login. */
let reused = 0;
let n = 0;
const oauth = Bun.serve({
  port: 0,
  async fetch(req) {
    const { refresh_token } = (await req.json()) as { refresh_token: string };
    if (!valid.delete(refresh_token)) return (reused++, Response.json({ error: "invalid_grant" }, { status: 400 }));
    refreshes++;
    const rt = `rt-${++n}`;
    valid.add(rt);
    return Response.json({ access_token: `at-${n}`, refresh_token: rt, expires_in: 8 * 3600 });
  },
});
const originalTokenUrl = CLAUDE.tokenUrl;
CLAUDE.tokenUrl = `http://127.0.0.1:${oauth.port}`;
afterAll(() => {
  oauth.stop(true);
  CLAUDE.tokenUrl = originalTokenUrl;
});

const MIN = 60_000;
let T = 1_000_000_000_000;
let srv: Store, mac: Store;
const tempDirs: string[] = [];
afterEach(() => {
  srv?.close();
  mac?.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function node(name: string) {
  const dir = mkdtempSync(join(tmpdir(), "agentgate-test-"));
  tempDirs.push(dir);
  const s = new Store(join(dir, "db"));
  s.setLocal("node", name);
  s.now = () => T;
  return s;
}
/** Copy everything from one store into another, like a pull. */
const pull = (into: Store, from: Store) => {
  copyRecords(from, into);
  addPeer(into, from.nodeId, "http://x", "t", T);
};
/** Let time pass while `s` keeps syncing every 15 s, as an awake daemon with a working network does, without hearing from the holder. */
const syncFor = (s: Store, ms: number) => {
  for (const end = T + ms; T < end;) {
    T += 15_000;
    noteSyncRound(s);
  }
};
const credsFor = (s: Store, peer: () => Store) =>
  new Credentials(
    s,
    (_p, rt) => claude.refresh(rt),
    async () => pull(s, peer()),
  );

beforeEach(() => {
  valid = new Set(["rt-0"]);
  refreshes = 0;
  reused = 0;
  n = 0;
  srv = node("srv");
  mac = node("mac");
  mac.put("node", "mac", { id: "mac" });
  mac.put("node", "srv", { id: "srv", alwaysOn: true });
  mac.put("account", "a", { id: "a", provider: "claude", label: "a" });
  mac.put("credential", "a", {
    accountId: "a",
    accessToken: "at-0",
    refreshToken: "rt-0",
    expiresAt: T + 20 * MIN,
    holder: "mac",
  });
  pull(srv, mac);
  pull(mac, srv);
});

test("only the holder refreshes", async () => {
  expect((await credsFor(srv, () => mac).token("a")).accessToken).toBe("at-0");
  expect(refreshes).toBe(0);
  const c = await credsFor(mac, () => srv).token("a");
  expect(refreshes).toBe(1);
  expect(c.refreshToken).toBe(mac.get("credential", "a")!.refreshToken); // saved before use
});

test("a non-holder takes over when the holder is silent and the token is about to expire", async () => {
  syncFor(srv, 12 * MIN); // 8 min left, holder last seen 12 min ago
  const c = await credsFor(srv, () => mac).token("a");
  expect(refreshes).toBe(1);
  expect(c.holder).toBe("srv");
  expect(srv.get("credential", "a")!.holder).toBe("srv");
});

test("a node back from sleep does not take over until it has synced for two minutes", async () => {
  // The holder went quiet only because this node slept: on waking its view is hours old, and its refresh token may be
  // one the holder already rotated.
  syncFor(srv, 5 * MIN);
  T += 3 * 60 * MIN;
  const creds = new Credentials(
    srv,
    (_p, rt) => claude.refresh(rt),
    async () => {},
  ); // the holder answers no pulls
  await expect(creds.token("a")).rejects.toThrow("waiting for the credential holder");
  syncFor(srv, 90_000);
  await expect(creds.token("a")).rejects.toThrow("waiting for the credential holder");
  expect(refreshes).toBe(0);
  // Two minutes of syncing without a word from the holder: it really is gone.
  syncFor(srv, 45_000);
  expect((await creds.token("a")).holder).toBe("srv");
  expect(refreshes).toBe(1);
});

test("a node back from sleep fetches the holder's newer token for its expired copy", async () => {
  // mac refreshed while srv slept; srv wakes with a copy that has expired and must not ask anyone to sign in again.
  const fresh = await credsFor(mac, () => srv).refresh("a");
  T += 30 * MIN;
  const c = await credsFor(srv, () => mac).token("a");
  expect(c.accessToken).toBe(fresh.accessToken);
  expect(refreshes).toBe(1);
});

test("an expired copy of a login another machine holds shows what it waits for, not a sign-in", () => {
  T += 30 * MIN;
  expect(accountStatus(srv, srv.get("account", "a")!)).toMatchObject({
    expired: true,
    needsLogin: false,
    waitingFor: "mac",
  });
  // The holder's own expired copy is its to refresh; nobody else will.
  expect(accountStatus(mac, mac.get("account", "a")!)).toMatchObject({ expired: true, waitingFor: undefined });
});

test("no takeover while the holder is still seen", async () => {
  T += 12 * MIN;
  srv.db.run("update peers set last_seen = ? where node = 'mac'", [T - 30_000]);
  await credsFor(srv, () => mac).token("a");
  expect(refreshes).toBe(0);
});

test("the alwaysOn node reclaims the holder role without refreshing", async () => {
  mac.put("credential", "a", { ...mac.get("credential", "a")!, expiresAt: T + 3 * 3600_000 });
  pull(srv, mac);
  await credsFor(srv, () => mac).tick();
  expect(srv.get("credential", "a")!.holder).toBe("srv");
  expect(refreshes).toBe(0);
  pull(mac, srv);
  expect(mac.get("credential", "a")!.holder).toBe("srv");
});

test("reclaiming logins after a slow refresh never restores a deletion or overwrites a newer token", async () => {
  const first = srv.get("credential", "a")!;
  for (const id of ["b", "c"]) srv.put("credential", id, { ...first, accountId: id, expiresAt: T + 120 * MIN });
  srv.put("credential", "a", { ...first, holder: "srv" });
  const creds = new Credentials(
    srv,
    async () => {
      srv.del("credential", "b");
      srv.put("credential", "c", { ...srv.get("credential", "c")!, refreshToken: "replacement" });
      return { ...first, expiresAt: T + 120 * MIN };
    },
    async () => {},
  );
  await creds.tick();
  expect(srv.has("credential", "b")).toBe(false);
  expect(srv.get("credential", "c")?.refreshToken).toBe("replacement");
});

test("invalid_grant pulls from peers and uses the newer copy", async () => {
  await credsFor(mac, () => srv).refresh("a"); // mac rotates rt-0 → rt-1; srv still has rt-0
  const c = await credsFor(srv, () => mac).refresh("a");
  expect(c.refreshToken).toBe("rt-1");
  expect(srv.get("credential", "a")!.needsLogin).toBeFalsy();
});

test("invalid_grant with no newer copy marks the account needsLogin", async () => {
  valid.clear();
  await expect(credsFor(mac, () => srv).refresh("a")).rejects.toBeInstanceOf(NeedsLogin);
  expect(mac.get("credential", "a")!.needsLogin).toBe(true);
});

test("a holder back from sleep hears the others before refreshing, and never uses a token the taker rotated", async () => {
  // mac sleeps; srv keeps syncing, never hears from it, and takes the login over as it nears expiry.
  syncFor(srv, 12 * MIN);
  expect((await credsFor(srv, () => mac).token("a")).holder).toBe("srv");
  // mac wakes hours later, still holding rt-0 as the holder. Its first credential tick runs before any pull.
  T += 3 * 60 * MIN;
  await credsFor(mac, () => srv).tick();
  expect(reused).toBe(0);
  expect(mac.get("credential", "a")).toMatchObject({ holder: "srv", refreshToken: "rt-1" });
});

test("a forced refresh on wake ends when the pull brings a replacement access token", async () => {
  syncFor(srv, 12 * MIN);
  const replacement = await credsFor(srv, () => mac).token("a");
  const current = await credsFor(mac, () => srv).refresh("a");
  expect(current.accessToken).toBe(replacement.accessToken);
  expect(mac.has("refreshRequest", "credential:a")).toBe(false);
  expect(refreshes).toBe(1);
});

test("a holder waking after a takeover serves the taker's valid copy without asking for a refresh", async () => {
  syncFor(srv, 12 * MIN);
  await credsFor(srv, () => mac).token("a");
  T += 3 * 60 * MIN; // mac's own copy expired while it slept; srv's is still valid
  const c = await credsFor(mac, () => srv).token("a");
  expect(c).toMatchObject({ holder: "srv", refreshToken: "rt-1" });
  expect(refreshes).toBe(1);
  expect(reused).toBe(0);
  expect(mac.get("refreshRequest", "credential:a")).toBeUndefined();
});

test("a holder waking after a takeover asks the taker to refresh a copy near expiry, and never refreshes it itself", async () => {
  syncFor(srv, 12 * MIN);
  await credsFor(srv, () => mac).token("a");
  T += 3 * 60 * MIN;
  srv.put("credential", "a", { ...srv.get("credential", "a")!, expiresAt: T + 5 * MIN });
  const c = await credsFor(mac, () => srv).token("a");
  expect(c).toMatchObject({ holder: "srv", refreshToken: "rt-1" });
  expect(refreshes).toBe(1);
  expect(reused).toBe(0);
  expect(mac.get("refreshRequest", "credential:a")?.tokenHash).toBe(tokenHash(c));
});

test("a holder that hears from nobody right after waking waits instead of refreshing", async () => {
  syncFor(srv, 12 * MIN);
  await credsFor(srv, () => mac).token("a");
  T += 3 * 60 * MIN;
  // mac's network is not up yet: its pull fails. It must not try rt-0, which srv rotated.
  const offline = new Credentials(
    mac,
    (_p, rt) => claude.refresh(rt),
    async () => ["srv is not reachable"],
  );
  await expect(offline.token("a")).rejects.toThrow("waiting to hear from the other machines");
  expect(reused).toBe(0);
  expect(mac.get("credential", "a")!.needsLogin).toBeFalsy();
  // Once it hears from srv, srv's working copy wins.
  pull(mac, srv);
  expect(mac.get("credential", "a")).toMatchObject({ holder: "srv", refreshToken: "rt-1", needsLogin: false });
});

test("a peer editing the login during recovery cannot make a refused refresh token usable again", async () => {
  valid.clear();
  syncFor(mac, MIN);
  const creds = new Credentials(
    mac,
    (_p, rt) => claude.refresh(rt),
    async () => {
      mac.put("credential", "a", { ...mac.get("credential", "a")!, accessToken: "peer-copy" });
      return ["another machine is offline"];
    },
  );
  await creds.refresh("a");
  await creds.refresh("a");
  expect(reused).toBe(1);
});

test("a refused refresh token is sent once, and the login needs a sign-in once the others had their chance", async () => {
  valid.clear(); // the provider revoked mac's login
  const unheard = new Credentials(
    mac,
    (_p, rt) => claude.refresh(rt),
    async () => ["srv is not reachable"],
  );
  // mac keeps syncing through the relay until its token expires, but srv does not answer and mac's daemon only just started.
  for (const end = mac.get("credential", "a")!.expiresAt + 1; T < end;) {
    T += 15_000;
    noteSyncRound(mac);
  }
  await expect(unheard.token("a")).rejects.toThrow("token refresh failed");
  await expect(unheard.token("a")).rejects.toThrow("token refresh failed");
  // A different access token doesn't make a refused refresh token safe to send again.
  mac.put("credential", "a", { ...mac.get("credential", "a")!, accessToken: "other-access" });
  await expect(unheard.token("a")).rejects.toThrow("token refresh failed");
  expect(reused).toBe(1);
  expect(mac.get("credential", "a")!.needsLogin).toBeFalsy();
  // Two minutes awake without a word from srv: srv is offline, and the login is dead.
  for (const end = T + 2 * MIN + 15_000; T < end;) {
    T += 15_000;
    noteSyncRound(mac);
    noteSyncTurn(mac);
  }
  await expect(unheard.token("a")).rejects.toBeInstanceOf(NeedsLogin);
  expect(reused).toBe(1);
  expect(mac.get("credential", "a")!.needsLogin).toBe(true);
});

// The always-on server reclaims the holder role, or marks the very tokens being rotated dead, and that record arrives
// while the provider rotates rt-0: the provider's new tokens are the only working ones.
test.each([
  ["a holder change", { holder: "srv" }],
  ["a 'needs login' for the tokens being rotated", { needsLogin: true }],
])("%s that syncs in during a refresh keeps the freshly rotated tokens", async (_, change) => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const task = new Credentials(
    mac,
    async () => {
      started.resolve();
      await gate.promise;
      return { accessToken: "at-1", refreshToken: "rt-1", expiresAt: T + 8 * 60 * MIN };
    },
    async () => {},
  ).refresh("a");
  await started.promise;
  T += 1000;
  srv.put("credential", "a", { ...srv.get("credential", "a")!, ...change });
  pull(mac, srv);
  gate.resolve();
  expect((await task).refreshToken).toBe("rt-1");
  pull(srv, mac);
  expect(srv.get("credential", "a")).toMatchObject({ refreshToken: "rt-1", needsLogin: false });
});

test("simultaneous forced refreshes across independent stores rotate exactly once", async () => {
  const second = new Store(mac.db.filename!);
  second.now = () => T;
  const [a, b] = await Promise.all([credsFor(mac, () => srv).refresh("a"), credsFor(second, () => srv).refresh("a")]);
  expect(refreshes).toBe(1);
  expect(a.accessToken).toBe(b.accessToken);
  second.close();
});

test("forced 401 refresh on a non-holder requests its live holder instead of rotating", async () => {
  const c = credsFor(srv, () => mac);
  await expect(c.refresh("a")).rejects.toThrow("waiting for the credential holder");
  expect(refreshes).toBe(0);
  expect(srv.get("refreshRequest", "credential:a")).toBeDefined();
  pull(mac, srv);
  await credsFor(mac, () => srv).tick();
  pull(srv, mac);
  expect(refreshes).toBe(1);
  expect((await c.token("a")).accessToken).toBe(mac.get("credential", "a")!.accessToken);
});

test("a late refresh cannot overwrite a new login or recreate deleted credentials", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const c = new Credentials(
    mac,
    async () => {
      started.resolve();
      await gate.promise;
      return { accessToken: "late", refreshToken: "late-rt", expiresAt: T + MIN };
    },
    async () => {},
  );
  const task = c.refresh("a");
  await started.promise;
  mac.put("credential", "a", { ...mac.get("credential", "a")!, accessToken: "new-login", refreshToken: "new-rt" });
  gate.resolve();
  expect((await task).accessToken).toBe("new-login");
  const wait = Promise.withResolvers<void>();
  const deleting = new Credentials(
    mac,
    async () => {
      await wait.promise;
      return { accessToken: "lost", refreshToken: "lost", expiresAt: T + MIN };
    },
    async () => {},
  );
  const late = deleting.refresh("a");
  mac.del("credential", "a");
  wait.resolve();
  await expect(late).rejects.toBeInstanceOf(NeedsLogin);
  expect(mac.get("credential", "a")).toBeUndefined();
});

test("offline takeover survives two complete token cycles and the returning node catches up", async () => {
  syncFor(srv, 21 * MIN);
  const remote = new Credentials(
    srv,
    async (_, rt) => ({ ...(await claude.refresh(rt)), expiresAt: T + 8 * 60 * MIN }),
    async () => pull(srv, mac),
  );
  const first = await remote.token("a");
  expect(first.holder).toBe("srv");
  expect(refreshes).toBe(1);
  T += 8 * 60 * MIN;
  const second = await remote.token("a");
  expect(second.accessToken).not.toBe(first.accessToken);
  expect(refreshes).toBe(2);
  pull(mac, srv);
  expect((await credsFor(mac, () => srv).token("a")).accessToken).toBe(second.accessToken);
  expect(refreshes).toBe(2);
  expect(mac.get("credential", "a")?.needsLogin).toBeFalsy();
});

test("a copy still carrying a refresh token this node rotated away from cannot overwrite the rotated tokens", async () => {
  // mac rotates rt-0 and sleeps before srv pulls. srv, still on rt-0, then marks the login dead (or takes it over).
  await credsFor(mac, () => srv).refresh("a");
  T += 1000;
  srv.put("credential", "a", { ...srv.get("credential", "a")!, needsLogin: true });
  const changes: string[] = [];
  mac.onChange = (topic) => changes.push(topic);
  pull(mac, srv);
  expect(changes).toContain("status");
  expect(mac.get("credential", "a")).toMatchObject({ refreshToken: "rt-1", holder: "mac", needsLogin: false });
  // mac's copy now outranks srv's under plain last-writer-wins, so a peer on an older version takes it too.
  pull(srv, mac);
  expect(srv.get("credential", "a")).toMatchObject({ refreshToken: "rt-1", needsLogin: false });
  T += 1000;
  srv.put("credential", "a", { ...srv.get("credential", "a")!, holder: "srv" });
  pull(mac, srv);
  expect(mac.get("credential", "a")).toMatchObject({ refreshToken: "rt-1", holder: "srv" }); // not stale: taken
  // Settled: nothing is rewritten on another round.
  const seq = [mac.seq(), srv.seq()];
  pull(mac, srv);
  pull(srv, mac);
  expect([mac.seq(), srv.seq()]).toEqual(seq);
  // A takeover with the old token is refused the same way; a new login always wins.
  T += 1000;
  const stale = { ...srv.get("credential", "a")!, refreshToken: "rt-0", accessToken: "at-0" };
  srv.put("credential", "a", stale);
  pull(mac, srv);
  expect(mac.get("credential", "a")!.refreshToken).toBe("rt-1");
  T += 1000;
  srv.put("credential", "a", { ...stale, accessToken: "at-new", refreshToken: "rt-new" });
  pull(mac, srv);
  expect(mac.get("credential", "a")!.refreshToken).toBe("rt-new");
});

test("a failing refresh backs off for a minute, serves the still-valid token, forced or not, and reports sanitized health", async () => {
  let calls = 0;
  const c = new Credentials(
    mac,
    async () => {
      calls++;
      throw new Error("network failure with private details");
    },
    async () => {},
  );
  expect((await c.token("a")).accessToken).toBe("at-0");
  expect(mac.get("credential", "a")?.needsLogin).toBeFalsy();
  expect(mac.local("refreshError:credential:a")).not.toContain("private details");
  expect((await c.token("a")).accessToken).toBe("at-0");
  expect((await c.refresh("a")).accessToken).toBe("at-0"); // a 401 or a peer's request forces one
  expect(calls).toBe(1);
  T += MIN + 1;
  expect((await c.refresh("a")).accessToken).toBe("at-0");
  expect(calls).toBe(2);
  mac.put("credential", "a", { ...mac.get("credential", "a")!, expiresAt: T - 1 });
  await expect(c.token("a")).rejects.toThrow("token refresh failed");
});

test("a refresh failure stops showing once newer tokens arrive", async () => {
  const c = new Credentials(
    srv,
    async () => {
      throw new Error("token endpoint down");
    },
    async () => {},
  );
  syncFor(srv, 12 * MIN); // srv takes over, and its refresh fails
  expect((await c.token("a")).accessToken).toBe("at-0");
  expect(accountStatus(srv, srv.get("account", "a")!).refreshError).toBe("token refresh failed");
  // mac comes back and refreshes the login itself.
  await credsFor(mac, () => srv).refresh("a");
  pull(srv, mac);
  expect(accountStatus(srv, srv.get("account", "a")!).refreshError).toBeUndefined();
});

/** An MCP login whose tokens live five minutes, held by `holder`, and its server. `use` is what a tick or a call does with
 * it: renew it when it is due, else return the copy there is. */
function shortLived(s: Store, holder: string, url = "https://mcp.example.test/mcp") {
  let renewed = 0;
  const issue = () => ({
    expiresAt: T + 5 * MIN,
    tokens: {
      access_token: `short-${renewed}`,
      refresh_token: `short-rt-${renewed}`,
      token_type: "Bearer",
      expires_in: 300,
    },
  });
  s.put("mcp", "m", {
    id: "m",
    template: "custom",
    transport: "http",
    url,
  });
  s.put("mcpCredential", "m", { instanceId: "m", holder, ...issue() });
  const refresh = async (c: Data<"mcpCredential"> | Stored<Data<"mcpCredential">>) => {
    renewed++;
    return { ...(c as Data<"mcpCredential">), ...issue() };
  };
  const use = async (on: Store, hear: () => Promise<unknown> = async () => {}) => {
    const c = on.get("mcpCredential", "m")!;
    if (!canRefresh(on, c) && c.expiresAt! > on.now()) return c;
    return refreshOwned(on, "mcpCredential", "m", refresh, hear, false);
  };
  return { use, renewals: () => renewed };
}

test("a token that lives five minutes is renewed in its last quarter, not on every tick and call", async () => {
  const login = shortLived(srv, "srv");
  noteSyncRound(srv);
  for (let minute = 0; minute < 60; minute++) {
    syncFor(srv, MIN);
    for (let calls = 0; calls < 3; calls++) await login.use(srv);
  }
  // About one renewal per four minutes; before, there was one for each of the 240 uses.
  expect(login.renewals()).toBeGreaterThanOrEqual(12);
  expect(login.renewals()).toBeLessThanOrEqual(15);
});

test("a short-lived token is taken over from an offline holder only once it nears its end", async () => {
  const login = shortLived(srv, "srv");
  pull(mac, srv);
  const offline = async () => ["srv is not reachable"];
  // srv went quiet, and mac has listened long enough, but its copy is good for another two and a half minutes.
  syncFor(mac, 2.5 * MIN);
  expect((await login.use(mac, offline)).holder).toBe("srv");
  expect(login.renewals()).toBe(0);
  syncFor(mac, 1.5 * MIN);
  expect((await login.use(mac, offline)).holder).toBe("mac");
  expect(login.renewals()).toBe(1);
});

test("a holder just back from sleep does not renew an expired short-lived token before it could hear of a newer one", async () => {
  const login = shortLived(srv, "srv");
  const offline = async () => ["mac is not reachable"];
  T += 60 * MIN;
  noteSyncTurn(srv);
  await expect(login.use(srv, offline)).rejects.toThrow("waiting to hear from the other machines");
  expect(login.renewals()).toBe(0);
  // Two minutes awake without an answer: the others are offline, and the holder goes on.
  for (const end = T + 2 * MIN; T < end;) {
    T += 15_000;
    noteSyncTurn(srv);
  }
  expect((await login.use(srv, offline)).tokens?.access_token).toBe("short-1");
});

test("a login for a server on another machine is not taken over while that machine is offline", async () => {
  const login = shortLived(srv, "srv", "http://localhost:23373/mcp");
  pull(mac, srv);
  syncFor(mac, 10 * MIN);
  await expect(login.use(mac, async () => ["srv is not reachable"])).rejects.toThrow(
    "waiting for the credential holder",
  );
  expect(login.renewals()).toBe(0);
});

test("a login that keeps failing is tried less and less in the background, and within a minute when a call needs it", async () => {
  shortLived(srv, "srv");
  T += 5 * MIN;
  let tries = 0;
  const attempt = (background: boolean) =>
    refreshOwned(
      srv,
      "mcpCredential",
      "m",
      async () => {
        tries++;
        throw new Error("connection refused");
      },
      async () => {},
      false,
      background,
    ).catch(() => {});
  const twoHours = async () => {
    for (let minute = 0; minute < 120; minute++) {
      syncFor(srv, MIN);
      await attempt(true);
    }
  };
  await twoHours();
  // After 1, 2, 4, 8, 16, 32 and 60 minutes; before, once a minute.
  expect(tries).toBeLessThanOrEqual(8);
  syncFor(srv, MIN);
  const before = tries;
  await attempt(false);
  expect(tries).toBe(before + 1);

  // New tokens start the count over.
  const current = srv.get("mcpCredential", "m")!;
  srv.put("mcpCredential", "m", { ...current, tokens: { ...current.tokens!, access_token: "newer" } });
  tries = 0;
  for (let minute = 0; minute < 4; minute++) {
    syncFor(srv, MIN);
    await attempt(true);
  }
  expect(tries).toBe(3);
});
