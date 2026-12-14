import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as path } from "node:path";
import { Hono } from "hono";
import { memoryRelay, serveRelay } from "../../relay/test/memory.ts";
import { NodeChannel } from "../src/channel.ts";
import { app, makeCtx } from "../src/daemon.ts";
import {
  RelayBusy,
  cleanupRelay,
  createRelay,
  deriveKeys,
  entryKey,
  installAndJoin,
  joinRelay,
  leaveRelay,
  makeInvite,
  open,
  parseInvite,
  parseJoin,
  reconcileRelay,
  relayInvite,
  relayStatus,
  relaySync,
  rotateRelay,
  seal,
  setServiceKey,
  stopRelay,
  syncAll,
  via,
  withRelay,
} from "../src/relay.ts";
import { Store } from "../src/store.ts";
import { SYNC_PROTOCOL, join, peerRoutes, peers, pullPeer } from "../src/sync.ts";
import { addPeer } from "./fixtures/store.ts";
import { until } from "./fixtures/until.ts";

const dir = mkdtempSync(path(tmpdir(), "agentgate-relay-"));
const stores: Store[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
beforeAll(() => {
  process.env.AGENTGATE_RELAY_ALLOW_HTTP = "1";
});
afterEach(async () => {
  for (const s of stores.splice(0)) {
    await stopRelay(s);
    try {
      s.close();
    } catch {}
  }
  for (const x of servers.splice(0)) x.stop(true);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.AGENTGATE_RELAY_ALLOW_HTTP;
});

function node(name: string, file?: string) {
  const s = new Store(file ?? ":memory:");
  s.setLocal("node", name);
  if (!s.get("node", name)) s.put("node", name, { id: name });
  stores.push(s);
  return s;
}
const file = (name: string) => path(dir, `${name}-${crypto.randomUUID()}.db`);
/** A copy of the database file, as a backup restore would leave it. */
function snapshot(s: Store) {
  s.db.run("pragma wal_checkpoint(truncate)");
  const copy = file("restore");
  copyFileSync(s.db.filename, copy);
  return copy;
}

type Mode = "ok" | "down" | "drop" | "failDelete" | "hang";
/** The in-process relay over real HTTP, behind a proxy that can fail in chosen ways. */
function relay(overrides: Parameters<typeof memoryRelay>[0] = {}) {
  const r = memoryRelay(overrides);
  const ctl = {
    mode: "ok" as Mode,
    beforePush: undefined as undefined | (() => void),
    pushes: 0,
    blocked: undefined as string | undefined,
    /** Answer like a relay from before the larger blob limit, which never named its limit. */
    legacy: false,
  };
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (ctl.mode === "down" || (ctl.blocked && url.pathname.includes(ctl.blocked)))
        return new Response("down", { status: 503 });
      if (ctl.mode === "hang") return new Promise<Response>(() => {});
      if (ctl.mode === "failDelete" && req.method === "DELETE")
        return Response.json({ error: "boom" }, { status: 500 });
      if (url.pathname.endsWith("/push")) {
        ctl.pushes++;
        ctl.beforePush?.();
      }
      const res = await r.app.fetch(req);
      if (ctl.legacy && req.method === "POST" && !url.pathname.endsWith("/push")) {
        const { blobBytes: _, ...state } = (await res.json()) as Record<string, unknown>;
        return Response.json(state, { status: res.status });
      }
      if (ctl.mode === "drop" && url.pathname.endsWith("/push")) {
        ctl.mode = "ok";
        return new Response("lost", { status: 502 });
      }
      return res;
    },
  });
  servers.push(server);
  return { ...r, ctl, url: `http://127.0.0.1:${server.port}` };
}
const sync = (s: Store) => relaySync(s, { force: true });
const groupOf = async (invite: string) => (await deriveKeys(parseInvite(invite).secret)).groupId;
const head = (r: ReturnType<typeof relay>, grp: string) =>
  Number((r.groups.get(grp)!.sql.db.query("select v from meta where k = 'head'").get() as { v: number }).v);

function seed(s: Store) {
  s.put("account", "acc", { id: "acc", provider: "claude", label: "work" });
  s.put("credential", "acc", {
    accountId: "acc",
    accessToken: "sk-ant-secret-token",
    refreshToken: "rt-secret-refresh",
    expiresAt: Date.now() + 3_600_000,
    holder: s.nodeId,
  });
  s.put("mcp", "posthog", {
    id: "posthog",
    template: "custom-http",
    transport: "http",
    url: "https://mcp.example/mcp",
    headers: { authorization: "Bearer mcp-secret-header" },
  });
}

test("crypto vectors are pinned", async () => {
  const secret = new Uint8Array(Array.from({ length: 32 }, (_, i) => i));
  const keys = await deriveKeys(secret);
  expect(keys.groupId).toBe(VECTORS.groupId);
  expect(keys.authToken).toBe(VECTORS.authToken);
  expect(await entryKey(keys, "account", "acc")).toBe(VECTORS.entryKey);
  const aad = { groupId: keys.groupId, generation: "0".repeat(32), node: "a", key: VECTORS.entryKey, pusherSeq: 1 };
  const blob = await seal(keys, aad, '{"x":1}', new Uint8Array(12));
  expect(blob).toBe(VECTORS.blob);
  expect(await open(keys, aad, blob)).toBe('{"x":1}');
  for (const changed of [{ pusherSeq: 2 }, { node: "b" }, { generation: "1".repeat(32) }, { key: "x".repeat(43) }])
    await expect(open(keys, { ...aad, ...changed }, blob)).rejects.toThrow();
});

test("invites and pairing commands are validated without echoing secrets", () => {
  const invite = `agr1.${Buffer.from("https://relay.example").toString("base64url")}.${"A".repeat(43)}`;
  expect(parseInvite(invite).url).toBe("https://relay.example");
  expect(parseJoin(`agentgate join ${invite}`)).toEqual({ invite, force: false });
  expect(parseJoin(`agentpool join ${invite} --force`)).toEqual({ invite, force: true });
  expect(parseJoin("agentgate join http://mac.tail.ts.net:7878 amber-anchor-apple-arrow-basil-beacon-birch")).toEqual({
    url: "http://mac.tail.ts.net:7878",
    code: "amber-anchor-apple-arrow-basil-beacon-birch",
  });
  expect(parseJoin(installAndJoin(invite))).toEqual({ invite, force: false });
  expect(parseJoin(installAndJoin("http://mac.tail.ts.net:7878 amber-anchor-apple-arrow-basil-beacon-birch"))).toEqual({
    url: "http://mac.tail.ts.net:7878",
    code: "amber-anchor-apple-arrow-basil-beacon-birch",
  });
  for (const bad of [
    `${invite}; rm -rf /`,
    `agentgate join ${invite} extra`,
    "agentgate join",
    "join ftp://x a-b-c-d-e-f-g",
    `${invite.slice(0, -1)}!`,
  ]) {
    const error = (() => {
      try {
        parseJoin(bad);
      } catch (e) {
        return String(e);
      }
      return undefined;
    })();
    expect(error).toBeDefined();
    expect(error).not.toContain("AAAA");
  }
  const http = `agr1.${Buffer.from("http://relay.example").toString("base64url")}.${"A".repeat(43)}`;
  delete process.env.AGENTGATE_RELAY_ALLOW_HTTP;
  expect(() => parseInvite(http)).toThrow("HTTPS");
  process.env.AGENTGATE_RELAY_ALLOW_HTTP = "1";
  for (const url of ["https://u:p@relay.example", "https://relay.example/?q=1", "https://relay.example/#f"])
    expect(() => parseInvite(`agr1.${Buffer.from(url).toString("base64url")}.${"A".repeat(43)}`)).toThrow();
});

test("records, credentials and tombstones converge; the relay stores only ciphertext", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b");
  seed(a);
  a.put("project", "group:docs", { id: "group:docs", members: ["org/app"], mcp: { analytics: "posthog" } });
  const invite = await createRelay(a, r.url);
  expect(relayStatus(a)).toMatchObject({ reconciling: false, pushError: undefined });
  await joinRelay(b, invite);
  for (const [kind, id] of [
    ["account", "acc"],
    ["credential", "acc"],
    ["mcp", "posthog"],
    ["project", "group:docs"],
  ] as const)
    expect(b.get(kind, id)).toEqual(a.get(kind, id) as never);

  b.del("mcp", "posthog");
  b.del("project", "group:docs");
  await sync(b);
  await sync(a);
  expect(a.get("mcp", "posthog")).toBeUndefined();
  expect(a.record("mcp", "posthog")!.deleted).toBe(1);
  expect(a.record("project", "group:docs")!.deleted).toBe(1);

  const grp = await groupOf(invite);
  const dump = JSON.stringify(r.groups.get(grp)!.sql.db.query("select * from entries").all());
  for (const secret of [
    "sk-ant-secret-token",
    "rt-secret-refresh",
    "mcp-secret-header",
    '"acc"',
    "credential",
    "account",
    "posthog",
    "group:docs",
    "org/app",
  ])
    expect(dump).not.toContain(secret);
  expect(via(a, "b")).toEqual(["relay"]);
  expect(Number(a.local("seen:b"))).toBeGreaterThan(0);
});

test("a local write failure retries the relay page without treating it as unreadable data", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b");
  await joinRelay(b, await createRelay(a, r.url));
  seed(a);
  await sync(a);
  const cursor = b.local("relay:cursor");
  b.db.run(`create trigger fail before insert on records when new.kind = 'credential'
    begin select raise(abort, 'write failed'); end`);
  await sync(b);
  expect(relayStatus(b)?.pullError).toBeDefined();
  expect(b.local("relay:cursor")).toBe(cursor);
  expect(b.has("account", "acc")).toBe(false);
  b.db.run("drop trigger fail");
  await sync(b);
  expect(b.has("credential", "acc")).toBe(true);
  expect(relayStatus(b)?.pullError).toBeUndefined();
  expect(relayStatus(b)?.skipped).toBeUndefined();
});

test("relay failures, recovery and reconciling mark status changed; a quiet or repeated turn does not", async () => {
  const r = relay();
  const a = node("a");
  await createRelay(a, r.url);
  const bumps: string[] = [];
  a.onChange = (topic) => bumps.push(topic);
  await sync(a);
  expect(bumps).toEqual([]);

  r.ctl.mode = "down";
  await sync(a).catch(() => {});
  expect(relayStatus(a)!.pullError).toContain("503");
  expect(bumps).toEqual(["status"]);
  await sync(a).catch(() => {});
  expect(bumps).toEqual(["status"]);

  r.ctl.mode = "ok";
  await sync(a);
  expect(relayStatus(a)!.pullError).toBeUndefined();
  expect(bumps).toEqual(["status", "status"]);

  // A reconciliation moves the phase through "read" and "upload" back to "done", each a status change.
  await reconcileRelay(a);
  expect(bumps.length).toBeGreaterThan(2);
  expect(new Set(bumps)).toEqual(new Set(["status"]));
});

test("relay policy payloads are versioned and incompatible encrypted records never merge", async () => {
  const r = relay(),
    a = node("a"),
    b = node("b");
  seed(a);
  a.put("account", "acc", { ...a.get("account", "acc")!, policy: { retryLimit: 0, excludeModels: ["opus"] } });
  const invite = await createRelay(a, r.url),
    keys = await deriveKeys(parseInvite(invite).secret);
  const db = r.groups.get(keys.groupId)!.sql.db;
  const entry = db
    .query("select key,blob,pusher_seq from entries where node='a' and key=?")
    .get(await entryKey(keys, "account", "acc")) as { key: string; blob: string; pusher_seq: number };
  const aad = {
    groupId: keys.groupId,
    generation: relayStatus(a)!.generation!,
    node: "a",
    key: entry.key,
    pusherSeq: entry.pusher_seq,
  };
  const payload = JSON.parse(await open(keys, aad, entry.blob));
  expect(payload.protocol).toBe(SYNC_PROTOCOL);
  expect(JSON.parse(payload.record.data).policy.retryLimit).toBe(0);
  db.run("update entries set blob=? where key=?", [await seal(keys, aad, JSON.stringify(payload.record)), entry.key]);
  await joinRelay(b, invite);
  expect(b.get("account", "acc")).toBeUndefined();
  expect(relayStatus(b)?.skipped).toBe(1);
  // A current payload whose data is invalid is skipped too, rather than failing its page on every read.
  const invalid = { ...payload, record: { ...payload.record, rev: 99, data: '{"id":"acc","provider":"nope"}' } };
  db.run("update entries set blob=? where key=?", [await seal(keys, aad, JSON.stringify(invalid)), entry.key]);
  await reconcileRelay(b);
  expect(b.get("account", "acc")).toBeUndefined();
  expect(relayStatus(b)?.skipped).toBe(1);
  db.run("update entries set blob=? where key=?", [entry.blob, entry.key]);
  await reconcileRelay(b);
  expect(b.get("account", "acc")?.policy?.retryLimit).toBe(0);
});

test("echo terminates", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b");
  seed(a);
  await joinRelay(b, await createRelay(a, r.url));
  a.put("account", "acc", { id: "acc", provider: "claude", label: "renamed" });
  for (let i = 0; i < 3; i++) {
    await sync(a);
    await sync(b);
  }
  const before = [a.seq(), b.seq()];
  await sync(a);
  await sync(b);
  await sync(a);
  expect([a.seq(), b.seq()]).toEqual(before);
  expect(b.get("account", "acc")!.label).toBe("renamed");
});

test("tampered entries are skipped without advancing replay state, and the diagnostic persists", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b");
  seed(a);
  const invite = await createRelay(a, r.url);
  const grp = await groupOf(invite);
  const db = r.groups.get(grp)!.sql.db;
  // Swap two blobs between keys, and bump one counter: all three fail authentication.
  const rows = db.query("select key, blob, pusher_seq from entries where node = 'a' order by seq").all() as {
    key: string;
    blob: string;
    pusher_seq: number;
  }[];
  db.run("update entries set blob = ? where key = ?", [rows[1]!.blob, rows[0]!.key]);
  db.run("update entries set blob = ? where key = ?", [rows[0]!.blob, rows[1]!.key]);
  db.run("update entries set pusher_seq = pusher_seq + 5 where key = ?", [rows[2]!.key]);
  await joinRelay(b, invite);
  expect(relayStatus(b)!.skipped).toBe(3);
  const counters = b.db.query("select count(*) as n from relay_counters where node = 'a'").get() as { n: number };
  expect(counters.n).toBe(rows.length - 3);
  await sync(b);
  expect(relayStatus(b)!.skipped).toBe(3); // a later clean page does not clear it
  // A forged higher counter can't be recovered by its owner: that is a reported conflict, not silent loss.
  await expect(reconcileRelay(a)).rejects.toThrow("counter conflict");
  db.run("update entries set pusher_seq = pusher_seq - 5 where key = ?", [rows[2]!.key]);
  // With an honest relay again, a re-uploads everything; a full re-read on b clears the diagnostic.
  await reconcileRelay(a);
  await reconcileRelay(b);
  expect(relayStatus(b)!.skipped).toBeUndefined();
  expect(b.get("credential", "acc")).toEqual(a.get("credential", "acc")!);
});

test("restoring a whole database (and the clock) recovers newer records and counters from the relay", async () => {
  const r = relay();
  const aFile = file("a");
  const a = node("a", aFile),
    b = node("b");
  seed(a);
  await joinRelay(b, await createRelay(a, r.url));
  const backup = snapshot(a);
  a.put("account", "acc", { id: "acc", provider: "claude", label: "after-backup" });
  await sync(a);
  await sync(b);
  await stopRelay(a);
  a.close();

  // The restored database has older records and older counters; its own checkpoint looks fine.
  const restored = node("a", backup);
  restored.now = () => Date.now() - 86_400_000;
  expect(restored.get("account", "acc")!.label).toBe("work");
  await sync(restored);
  expect(restored.get("account", "acc")!.label).toBe("after-backup");
  expect(relayStatus(restored)).toMatchObject({ pushError: undefined, reconciling: false });
  restored.put("project", "o/r", { id: "o/r", mcp: {} });
  await sync(restored);
  await sync(b);
  expect(relayStatus(restored)!.pushError).toBeUndefined();
  expect(b.get("project", "o/r")).toBeDefined();
});

test("a restart uploads only the records that changed while the daemon was down", async () => {
  const r = relay();
  const aFile = file("a");
  const a = node("a", aFile),
    b = node("b");
  seed(a);
  const invite = await createRelay(a, r.url);
  const grp = await groupOf(invite);
  await stopRelay(a);
  a.close();

  const unchanged = node("a", aFile);
  r.ctl.pushes = 0;
  await sync(unchanged);
  expect(r.ctl.pushes).toBe(0);
  expect(relayStatus(unchanged)).toMatchObject({ reconciling: false, pushed: unchanged.seq() });
  await stopRelay(unchanged);
  unchanged.close();

  const edited = node("a", aFile);
  edited.put("account", "acc", { id: "acc", provider: "claude", label: "edited while down" });
  const before = head(r, grp);
  await sync(edited);
  expect(head(r, grp)).toBe(before + 1);
  await joinRelay(b, invite);
  expect(b.get("account", "acc")!.label).toBe("edited while down");
  expect(b.get("credential", "acc")).toEqual(edited.get("credential", "acc")!);
});

test("a wiped group is repopulated from surviving nodes, tombstones included", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b");
  seed(a);
  const invite = await createRelay(a, r.url);
  await joinRelay(b, invite);
  a.del("mcp", "posthog");
  await sync(a);
  await sync(b);
  const grp = await groupOf(invite);
  const oldGen = relayStatus(a)!.generation;
  // Recreate the group and push past the old cursor, so only the generation tells them apart.
  expect(
    (
      await fetch(`${r.url}/g/${grp}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${(await deriveKeys(parseInvite(invite).secret)).authToken}` },
      })
    ).status,
  ).toBe(200);
  const c = node("c");
  c.put("setting", "settings", { threshold: 50 });
  await joinRelay(c, invite);
  for (let i = 0; i < 20; i++) c.put("project", `p/${i}`, { id: `p/${i}`, mcp: {} });
  await sync(c);
  await sync(a);
  await sync(a);
  expect(relayStatus(a)!.generation).not.toBe(oldGen);
  await sync(b);
  await sync(b);
  await sync(c);
  expect(c.record("mcp", "posthog")!.deleted).toBe(1);
  expect(c.get("credential", "acc")).toEqual(a.get("credential", "acc")!);
  expect(b.get("project", "p/19")).toBeDefined();
});

test("mixed group: a Tailscale pair and a relay pair converge through the middle node", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b"),
    c = node("c");
  const server = Bun.serve({
    port: 0,
    fetch: new Hono().route("/peer", peerRoutes(a)).fetch,
  });
  servers.push(server);
  addPeer(a, "b");
  addPeer(b, "a", `http://127.0.0.1:${server.port}`);
  await joinRelay(c, await createRelay(b, r.url));
  a.put("account", "from-a", { id: "from-a", provider: "codex", label: "a's" });
  await pullPeer(b, peers(b)[0]!);
  await sync(b);
  await sync(c);
  expect(c.get("account", "from-a")!.label).toBe("a's");
  expect(via(b, "a")).toEqual(["tailnet"]);
  expect(via(b, "c")).toEqual(["relay"]);
});

test("large stores page and chunk without omissions, including writes made during an upload", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b");
  a.transaction(() => {
    for (let i = 0; i < 2000; i++) a.put("project", `o/r${i}`, { id: `o/r${i}`, mcp: {} });
  });
  r.ctl.beforePush = () => {
    if (r.ctl.pushes === 1) a.put("account", "late", { id: "late", provider: "claude", label: "written mid-upload" });
  };
  const pages = spyOn(a, "changePage");
  const invite = await createRelay(a, r.url);
  expect(r.ctl.pushes).toBeGreaterThanOrEqual(4);
  // The feed is read one chunk at a time, not reloaded in full for every chunk.
  expect(Math.max(...pages.mock.results.map((p) => (p.value as { records: unknown[] }).records.length))).toBeLessThan(
    2000,
  );
  await sync(a);
  await joinRelay(b, invite);
  expect(b.list("project").length).toBe(2000);
  expect(b.get("account", "late")).toBeDefined();
  expect(relayStatus(a)!.pushed).toBe(a.seq());
});

test("a lost push response is retried byte for byte without a second write, also after a restart", async () => {
  const r = relay();
  const a = node("a", file("a")),
    b = node("b");
  const invite = await createRelay(a, r.url);
  const grp = await groupOf(invite);
  a.put("account", "acc", { id: "acc", provider: "claude", label: "x" });
  r.ctl.mode = "drop"; // accepted by the relay, response lost
  await sync(a);
  expect(relayStatus(a)!.pushError).toBeDefined();
  const stored = head(r, grp);
  const body = (a.db.query("select body from relay_pending").get() as { body: string }).body;
  expect(body).toContain('"node":"a"');
  // The process dies here: a copy of the database resumes without a counter conflict.
  const restarted = node("a", snapshot(a));
  await sync(restarted);
  expect(relayStatus(restarted)!.pushError).toBeUndefined();
  await sync(a);
  expect(head(r, grp)).toBe(stored); // identical retries: no-ops on the relay
  expect(relayStatus(a)!.pushError).toBeUndefined();
  expect(a.db.query("select count(*) as n from relay_pending").get()).toEqual({ n: 0 });
  await joinRelay(b, invite);
  expect(b.get("account", "acc")!.label).toBe("x");
});

/** Shut `a` down in the middle of a rotation, after it saved the new invite: interrupted, not undone. */
async function interruptRotation(a: Store) {
  const rotation = rotateRelay(a);
  await stopRelay(a);
  await expect(rotation).rejects.toThrow();
  return JSON.parse(a.local("relay:rotation")!).invite as string;
}

test("an interrupted rotation resumes with the same invite; one the daemon finishes is flagged until its command is shown", async () => {
  const r = relay();
  const a = node("a", file("a")),
    b = node("b");
  seed(a);
  const old = await createRelay(a, r.url);
  await joinRelay(b, old);
  const pendingInvite = await interruptRotation(a);
  expect(relayInvite(a)).toBe(old); // not switched before seeding succeeds
  expect(relayStatus(a)!.rotating).toBe(true);
  const daemonCopy = snapshot(a),
    cliCopy = snapshot(a);

  // After a restart the daemon loop finishes the same rotation. Nobody saw its command, so the status says so.
  const restarted = node("a", daemonCopy);
  r.ctl.mode = "failDelete";
  await sync(restarted);
  expect(relayInvite(restarted)).toBe(pendingInvite);
  expect(relayStatus(restarted)).toMatchObject({
    rotating: false,
    cleanupPending: true,
    rotatedAt: expect.any(Number),
  });
  expect(await createRelay(restarted)).toBe(pendingInvite); // `pair --relay` shows the command
  expect(relayStatus(restarted)!.rotatedAt).toBeUndefined();

  // A repeated rotate resumes the same rotation too, and returns its command.
  const resumed = node("a", cliCopy);
  const result = await rotateRelay(resumed);
  expect(result.command).toBe(`agentgate join ${pendingInvite}`);
  expect(result.cleanupPending).toBe(true);
  expect(relayStatus(resumed)!.rotatedAt).toBeUndefined();

  // The new group works; retained machines rejoin it.
  await leaveRelay(b);
  await joinRelay(b, pendingInvite);
  resumed.put("account", "acc", { id: "acc", provider: "claude", label: "after rotation" });
  await sync(resumed);
  await sync(b);
  expect(b.get("account", "acc")!.label).toBe("after rotation");

  r.ctl.mode = "ok";
  expect((await cleanupRelay(resumed, false)).cleanupPending).toBe(false);
  const oldGroup = await groupOf(old);
  expect(
    (
      await fetch(`${r.url}/g/${oldGroup}/nodes`, {
        headers: { authorization: `Bearer ${(await deriveKeys(parseInvite(old).secret)).authToken}` },
      })
    ).status,
  ).toBe(404);
});

test("a pending rotation never uploads to the old group, even after a restart", async () => {
  const r = relay();
  const a = node("a", file("a")),
    b = node("b");
  const old = await createRelay(a, r.url);
  await joinRelay(b, old);
  r.ctl.blocked = await groupOf(await interruptRotation(a)); // the new group stays unreachable
  b.put("account", "fromB", { id: "fromB", provider: "claude", label: "b" });
  await sync(b);
  a.put("credential", "acc", {
    accountId: "acc",
    accessToken: "changed-during-rotation",
    refreshToken: "rt",
    expiresAt: Date.now() + 3_600_000,
    holder: "a",
  });
  const restarted = node("a", snapshot(a));
  const before = head(r, await groupOf(old));
  await sync(restarted);
  expect(relayStatus(restarted)!.rotating).toBe(true);
  expect(head(r, await groupOf(old))).toBe(before);
  expect(restarted.get("account", "fromB")).toBeDefined(); // downloads continue
});

test("constant local writes cannot keep the upload from reaching the download", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b");
  const invite = await createRelay(a, r.url);
  await joinRelay(b, invite);
  b.put("account", "fromB", { id: "fromB", provider: "claude", label: "b" });
  await sync(b);
  let i = 0;
  r.ctl.beforePush = () => {
    const id = `o/w${i++}`;
    a.put("project", id, { id, mcp: {} });
  };
  a.put("project", "o/first", { id: "o/first", mcp: {} });
  const start = r.ctl.pushes;
  await sync(a);
  r.ctl.beforePush = undefined;
  expect(r.ctl.pushes - start).toBe(1);
  expect(a.get("account", "fromB")).toBeDefined();
});

test("a queued wipe does not delete a group that was rejoined", async () => {
  const r = relay();
  const a = node("a");
  const invite = await createRelay(a, r.url);
  r.ctl.mode = "down";
  expect((await leaveRelay(a, true)).cleanupPending).toBe(true);
  r.ctl.mode = "ok";
  await joinRelay(a, invite, true);
  expect((await cleanupRelay(a, false)).cleanupPending).toBe(false);
  const { authToken } = await deriveKeys(parseInvite(invite).secret);
  expect(
    (await fetch(`${r.url}/g/${await groupOf(invite)}/nodes`, { headers: { authorization: `Bearer ${authToken}` } }))
      .status,
  ).toBe(200);
  expect(relayInvite(a)).toBe(invite);
});

test("a failed leave --wipe does not restore membership", async () => {
  const r = relay();
  const a = node("a");
  await createRelay(a, r.url);
  r.ctl.mode = "down";
  expect((await leaveRelay(a, true)).cleanupPending).toBe(true);
  await sync(a);
  expect(relayInvite(a)).toBeUndefined();
  expect(relayStatus(a)).toMatchObject({ url: "", cleanupPending: true });
  r.ctl.mode = "ok";
  await sync(a); // cleanup retries are backed off; force one
  expect((await cleanupRelay(a, false)).cleanupPending).toBe(false);
  expect(relayStatus(a)).toBeUndefined();
});

test("rotation cannot revoke a removed machine's Tailscale path", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b"),
    c = node("c");
  seed(a);
  const invite = await createRelay(a, r.url);
  await joinRelay(b, invite);
  await joinRelay(c, invite);
  const server = Bun.serve({
    port: 0,
    fetch: new Hono().route("/peer", peerRoutes(b)).fetch,
  });
  servers.push(server);
  addPeer(b, "c");
  addPeer(c, "b", `http://127.0.0.1:${server.port}`);
  await sync(a); // a now sees c through the relay

  // Remove c through the API (loopback-only, ops.test.ts): the relay path forces a rotation.
  const ctx = makeCtx(a);
  const handler = app(ctx);
  const removed = await handler.fetch(
    new Request("http://127.0.0.1/api/ops/unpair", {
      method: "POST",
      headers: { host: "127.0.0.1", "content-type": "application/json" },
      body: JSON.stringify({ node: "c" }),
    }),
    { listener: "loopback" },
  );
  const { rotated } = (await removed.json()) as { rotated?: { command: string } };
  expect(rotated).toBeDefined();
  await ctx.gateway.close();

  await leaveRelay(b);
  await joinRelay(b, rotated!.command.split(" ").at(-1)!);
  a.put("account", "acc", { id: "acc", provider: "claude", label: "secret after rotation" });
  await sync(a);
  await sync(b);
  await sync(c);
  expect(c.get("account", "acc")!.label).not.toBe("secret after rotation"); // the old group is cut off
  await pullPeer(c, peers(c)[0]!);
  expect(c.get("account", "acc")!.label).toBe("secret after rotation"); // ...but Tailscale still reaches it
});

test("syncAll delivers newer credentials over the relay; a rejected upload does not block downloads", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b");
  seed(a);
  const invite = await createRelay(a, r.url);
  await joinRelay(b, invite);
  const grp = await groupOf(invite);
  r.groups.get(grp)!.core["deps"].config.maxGroupBytes =
    Number((r.groups.get(grp)!.sql.db.query("select v from meta where k = 'bytes'").get() as { v: number }).v) + 20_000;
  b.put("mcp", "huge", {
    id: "huge",
    template: "custom-http",
    transport: "http",
    url: "https://x",
    headers: { pad: "p".repeat(60_000) },
  });
  await sync(b);
  expect(relayStatus(b)!.pushError).toContain("storage");
  a.put("credential", "acc", { ...a.get("credential", "acc")!, accessToken: "sk-ant-refreshed" });
  await sync(a);
  expect(await syncAll(b)).toEqual([]);
  expect(b.get("credential", "acc")!.accessToken).toBe("sk-ant-refreshed");
  expect(relayStatus(b)).toMatchObject({ pushError: expect.stringContaining("storage"), pullError: undefined });
});

test("after a sleep, the relay is retried within seconds even if it failed for hours before", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b");
  let T = Date.now();
  a.now = () => T;
  const invite = await createRelay(a, r.url);
  await joinRelay(b, invite);
  // Awake while the relay is unreachable for half an hour: retries back off to their ten-minute cap.
  r.ctl.mode = "down";
  for (let i = 0; i < 120; i++) {
    T += 15_000;
    await relaySync(a);
  }
  // Asleep overnight, and awake a moment before the network is: the first attempt fails too.
  T += 8 * 3_600_000;
  await relaySync(a);
  r.ctl.mode = "ok";
  b.put("account", "fresh", { id: "fresh", provider: "claude", label: "fresh" });
  await sync(b);
  T += 20_000;
  await relaySync(a);
  expect(a.get("account", "fresh")).toBeDefined();
});

test("a failed rotation changes nothing, so a retried removal rotates again from the start", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b");
  const old = await createRelay(a, r.url);
  await joinRelay(b, old);
  await sync(a);
  r.config.newGroupsDisabled = true; // the operator stops new groups, then a machine is removed
  await expect(rotateRelay(a)).rejects.toThrow("not accepting new groups");
  expect(relayInvite(a)).toBe(old);
  expect(via(a, "b")).toContain("relay"); // so removing b again still rotates
  a.put("account", "acc", { id: "acc", provider: "claude", label: "after the failure" });
  await sync(a);
  expect(relayStatus(a)).toMatchObject({ rotating: false, pushError: undefined, cleanupPending: false });
  await sync(b);
  expect(b.get("account", "acc")!.label).toBe("after the failure"); // uploads to the old group go on

  r.config.newGroupsDisabled = false;
  const { command } = await rotateRelay(a);
  expect(command).toBe(`agentgate join ${relayInvite(a)}`);
  expect(relayInvite(a)).not.toBe(old);
});

test("a pending rotation says why uploads wait", async () => {
  const r = relay();
  const a = node("a", file("a")),
    b = node("b");
  await joinRelay(b, await createRelay(a, r.url));
  await interruptRotation(a);
  r.config.newGroupsDisabled = true;
  const restarted = node("a", snapshot(a));
  await sync(restarted);
  expect(relayStatus(restarted)).toMatchObject({
    rotating: true,
    pushError: expect.stringContaining("Uploads wait for the new relay group"),
  });
});

test("backoff earned against a group that was left does not delay the next one", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b");
  let T = Date.now();
  a.now = () => T;
  await joinRelay(b, await createRelay(a, r.url));
  r.ctl.mode = "down";
  a.put("account", "first", { id: "first", provider: "claude", label: "first" });
  await relaySync(a); // the upload fails and backs off for at least 11 s
  r.ctl.mode = "ok";
  await leaveRelay(a);
  await leaveRelay(b);
  const invite = await createRelay(a, r.url);
  await joinRelay(b, invite);
  a.put("account", "fresh", { id: "fresh", provider: "claude", label: "fresh" });
  T += 1000;
  await relaySync(a);
  await sync(b);
  expect(b.get("account", "fresh")).toBeDefined();
});

test("the node channel reconnects when the relay service key changes", async () => {
  const keys: (string | null)[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      keys.push(req.headers.get("x-relay-key"));
      return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
    },
    websocket: { message() {} },
  });
  servers.push(server);
  const a = node("a");
  a.setLocal("relay:invite", makeInvite(`http://127.0.0.1:${server.port}`));
  setServiceKey(a, "key-one");
  const channel = new NodeChannel(a, async () => new Response());
  try {
    await channel.reconcile();
    await until(() => channel.connected, "the channel to connect");
    setServiceKey(a, "key-two");
    await channel.reconcile();
    await until(() => keys.length >= 2, "the channel to reconnect");
    expect(keys).toEqual(["key-one", "key-two"]);
  } finally {
    channel.close();
  }
});

test("an oversized record is left out and reported, and the records after it still reach the group", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b");
  const invite = await createRelay(a, r.url);
  await joinRelay(b, invite);
  a.put("mcp", "big", {
    id: "big",
    template: "custom-http",
    transport: "http",
    url: "https://x",
    // Under the store's 4 MiB, but each quote is escaped twice more on the way to the relay.
    headers: { pad: '"'.repeat(1_900_000) },
  });
  seed(a);
  await sync(a);
  await sync(b);
  expect(relayStatus(a)!.pushError).toContain("mcp big: larger than the relay's 5 MiB record limit");
  expect(b.get("credential", "acc")?.accessToken).toBe("sk-ant-secret-token");
  expect(b.get("mcp", "big")).toBeUndefined();
  // Once it fits again, it goes up and the report clears.
  a.put("mcp", "big", { ...a.get("mcp", "big")!, headers: {} });
  await sync(a);
  await sync(b);
  expect(relayStatus(a)!.pushError).toBeUndefined();
  expect(b.get("mcp", "big")).toBeDefined();
});

test("a record over the old 1 MiB limit syncs, except through a relay from before it", async () => {
  const big = {
    id: "big",
    template: "custom-http",
    transport: "http",
    url: "https://x",
    headers: { pad: "p".repeat(2_000_000) },
  } as const;
  for (const legacy of [false, true]) {
    const r = relay();
    r.ctl.legacy = legacy;
    const a = node("a"),
      b = node("b");
    const invite = await createRelay(a, r.url);
    await joinRelay(b, invite);
    a.put("mcp", "big", big);
    seed(a);
    await sync(a);
    await sync(b);
    expect(b.get("credential", "acc")?.accessToken).toBe("sk-ant-secret-token");
    expect(!!b.get("mcp", "big")).toBe(!legacy);
    expect(relayStatus(a)!.pushError).toBe(
      legacy
        ? "mcp big: larger than the relay's 1 MiB record limit, so it reaches no machine through the relay"
        : undefined,
    );
  }
});

test("a deployment key is required, configured separately, and never exposed", async () => {
  const r = relay({ relayKey: "deploy-secret" });
  const a = node("a");
  await expect(createRelay(a, r.url)).rejects.toThrow("service key");
  expect(relayInvite(a)).toBeUndefined();
  setServiceKey(a, "deploy-secret");
  const invite = await createRelay(a, r.url);
  expect(invite).not.toContain("deploy-secret");
  expect(JSON.stringify(relayStatus(a))).not.toContain("deploy-secret");
  const ctx = makeCtx(a);
  const status = await (
    await app(ctx).fetch(new Request("http://127.0.0.1/api/status", { headers: { host: "127.0.0.1" } }), {
      listener: "loopback",
    })
  ).text();
  await ctx.gateway.close();
  expect(status).not.toContain("deploy-secret");
  expect(status).not.toContain(invite.split(".")[2]!);
});

test("API: pairing methods, single-field join, and join URLs that are only origins", async () => {
  const r = relay();
  const a = node("a"),
    b = node("b");
  seed(a);
  const ctxA = makeCtx(a),
    ctxB = makeCtx(b);
  const call = (handler: ReturnType<typeof app>, path: string, body: unknown) =>
    handler.fetch(
      new Request(`http://127.0.0.1${path}`, {
        method: "POST",
        headers: { host: "127.0.0.1", "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { listener: "loopback" },
    );
  const handlerA = app(ctxA),
    handlerB = app(ctxB);
  // The name lands in a shell line the user pastes, and must not collide with an existing node.
  for (const name of ["Mac Mini", "x;rm -rf ~", a.nodeId])
    expect((await call(handlerA, "/api/ops/pair", { method: "relay", relayUrl: r.url, name })).status).toBe(400);
  const paired = (await (
    await call(handlerA, "/api/ops/pair", { method: "relay", relayUrl: r.url, name: "mac-mini" })
  ).json()) as { command: string };
  expect(paired.command).toContain("| AGENTGATE_NAME=mac-mini sh -s -- join agr1.");
  const bad = await call(handlerB, "/api/ops/join", { command: `${paired.command} && curl evil` });
  expect(bad.status).toBe(400);
  expect(await bad.text()).not.toContain(paired.command.split(".")[2]!);
  expect((await call(handlerB, "/api/ops/join", { command: paired.command })).status).toBe(200);
  expect(b.get("account", "acc")).toBeDefined();
  // A Tailscale join URL is an origin: it cannot be aimed at this daemon's own routes. Port 1 is closed, so a
  // regression fails to connect instead of reaching a live daemon.
  for (const url of [
    "http://127.0.0.1:1/api/relay/rotate?x=",
    "http://127.0.0.1:1/api/relay/rotate#",
    "http://127.0.0.1:1/api",
  ])
    await expect(join(a, url, "amber-anchor-apple-arrow-basil-beacon-birch", "http://127.0.0.1:2")).rejects.toThrow(
      "origin",
    );
  await sync(a);
  const status = (await (
    await handlerA.fetch(new Request("http://127.0.0.1/api/status", { headers: { host: "127.0.0.1" } }), {
      listener: "loopback",
    })
  ).json()) as { relay: unknown; nodes: { id: string; via?: string[] }[] };
  expect(status.relay).toMatchObject({ url: r.url, hosted: false, reconciling: false });
  expect(status.nodes.find((n) => n.id === "b")?.via).toEqual(["relay"]);
  await ctxA.gateway.close();
  await ctxB.gateway.close();
});

test("relay work is serialized: leave waits for in-flight work, other processes hit the shared lease, shutdown cancels", async () => {
  const r = relay();
  const aFile = file("a");
  const a = node("a", aFile);
  await createRelay(a, r.url);
  a.put("account", "acc", { id: "acc", provider: "claude", label: "x" });
  const inFlight = relaySync(a, { force: true });
  await leaveRelay(a);
  await inFlight;
  for (const key of ["relay:invite", "relay:pushed", "relay:cursor", "relay:generation"])
    expect(a.local(key)).toBeUndefined();

  const other = node("a", aFile); // a second process on the same database
  let release!: () => void;
  const holding = Promise.withResolvers<void>();
  const held = withRelay(
    a,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
        holding.resolve();
      }),
  );
  await holding.promise;
  await expect(withRelay(other, async () => 1, 0)).rejects.toBeInstanceOf(RelayBusy);
  release();
  await held;
  expect(await withRelay(other, async () => 2, 1000)).toBe(2);

  const c = node("c");
  await createRelay(c, r.url);
  r.ctl.mode = "hang";
  c.put("account", "acc", { id: "acc", provider: "claude", label: "y" });
  const hanging = relaySync(c, { force: true });
  const started = Date.now();
  await stopRelay(c);
  await hanging;
  expect(Date.now() - started).toBeLessThan(2000);
});

test("a skipped relay pull cannot clear a waking credential holder to refresh", async () => {
  const r = relay();
  const s = node("a");
  await createRelay(s, r.url);
  s.acquireLease("relay-lease", "other process");
  expect(await syncAll(s)).toHaveLength(1);
  s.releaseLease("relay-lease", "other process");
  expect(await syncAll(s)).toEqual([]);
});

test("a push with this node's writes pokes the other members through the channel, and they pull at once", async () => {
  const r = memoryRelay();
  const calls: string[] = [];
  const server = serveRelay(r, (req) => {
    const { pathname } = new URL(req.url);
    if (pathname.endsWith("/call")) calls.push(pathname.split("/")[4]!);
    return undefined;
  });
  servers.push(server);
  const url = `http://127.0.0.1:${server.port}`;
  const a = node("a"),
    b = node("b"),
    old = node("old");
  const invite = await createRelay(a, url);
  await joinRelay(b, invite);
  await joinRelay(old, invite);
  // Each member pulls once, so the relay has seen it lately.
  for (const s of [b, old, a]) await sync(s);

  const channels = [a, b].map((s) => new NodeChannel(s, async () => new Response("", { status: 404 })));
  // A member from before the poke: its channel hands the call to routes that do not know it. This socket stands in
  // for that by answering every call with an empty body, so the caller gets no success back.
  const keys = await deriveKeys(parseInvite(invite).secret);
  const oldSocket = new WebSocket(`${url.replace("http", "ws")}/g/${keys.groupId}/n/old/connect`, {
    headers: { authorization: `Bearer ${keys.authToken}` },
  } as unknown as string[]);
  let oldCalls = 0;
  oldSocket.onmessage = (e) => {
    const frame = JSON.parse(String(e.data));
    oldCalls++;
    oldSocket.send(JSON.stringify({ t: "res", id: frame.id, body: "" }));
  };
  try {
    for (const c of channels) {
      await c.reconcile();
      await until(() => c.connected, "a channel to connect");
    }
    await until(() => oldSocket.readyState === WebSocket.OPEN, "the old member's socket to open");

    a.put("account", "acc", { id: "acc", provider: "claude", label: "work" });
    await relaySync(a, { pull: false, force: true });
    await until(() => b.get("account", "acc"), "b to pull on the poke"); // b never ran a sync turn of its own
    await until(() => oldCalls, "the old member's poke");
    expect(calls.sort()).toEqual(["b", "old"]);
    expect(relayStatus(a)!.pushError).toBeUndefined();
    expect(oldSocket.readyState).toBe(WebSocket.OPEN);

    // b took a's record in through its pull, not as a write of its own: pushing it on pokes nobody.
    await relaySync(b, { pull: false, force: true });
    expect(calls).toHaveLength(2);
  } finally {
    channels.forEach((c) => c.close());
    oldSocket.close();
  }
});

/** Published in docs/operations/relay.md; cross-checked against Node's crypto.hkdfSync / createCipheriv. */
const VECTORS = {
  groupId: "8f6ba714a69c73f1fbdcd8efe342493a",
  authToken: "ZxB1Uo3DlItacW62HpLUewhYoxYs8G2M_1fl8d29AnE",
  entryKey: "NNCRaladXbAr90_nFfOrCIEaQCc_oJCok1Y_XxZsqY0",
  blob: "AAAAAAAAAAAAAAAAKBuJeHcyQw_EGr_uWJywDTfraf7zwOQ",
};
