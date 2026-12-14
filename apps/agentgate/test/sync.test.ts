import { afterAll, expect, spyOn, test } from "bun:test";
import { projectSchema } from "@agentgate/protocol";
import { Hono } from "hono";
import { join } from "node:path";
import { Changes } from "../src/changes.ts";
import { type Rec, Store } from "../src/store.ts";
import { closedPort } from "./fixtures/daemon.ts";
import { startNodes } from "./fixtures/nodes.ts";
import { addPeer, copyRecords, memStore } from "./fixtures/store.ts";
import { removeTmp, tmp } from "./fixtures/tmp.ts";
import { until } from "./fixtures/until.ts";
import {
  listeningFor,
  lastSeen,
  noteSyncTurn,
  pairCode,
  peerRoutes,
  peers,
  pullAll,
  pullPeer,
  startPulls,
  SYNC_PROTOCOL,
} from "../src/sync.ts";

const node = memStore;

/** A record as a peer's change feed sends it. */
const rec = (seq: number, kind: string, id: string, data: string) => ({
  kind,
  id,
  rev: 1,
  node: "sender",
  updated_at: 1,
  deleted: 0,
  seq,
  data,
});
const account = (seq: number, id: string) =>
  rec(seq, "account", id, JSON.stringify({ id, provider: "claude", label: id }));

const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => servers.forEach((x) => x.stop(true)));
afterAll(removeTmp);

function listen(s: Store) {
  const app = new Hono().route("/peer", peerRoutes(s));
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

test("merge order: rev, then updated_at, then node", () => {
  const s = node("a");
  s.put("setting", "settings", { threshold: 90 });
  const cur = s.record("setting", "settings")!;
  const at = (over: Partial<Rec>, threshold: number) => ({ ...cur, ...over, data: JSON.stringify({ threshold }) });
  expect(s.merge(at({ rev: 0 }, 1))).toBe(false);
  expect(s.merge(at({ updated_at: cur.updated_at - 1 }, 2))).toBe(false);
  expect(s.merge(at({ node: "0" }, 3))).toBe(false);
  expect(s.merge(at({ node: "b" }, 4))).toBe(true); // same rev and time, higher node name
  expect(s.merge(at({ rev: 2, updated_at: 1 }, 5))).toBe(true);
  expect(s.settings().threshold).toBe(5);
});

test("tombstones propagate and remain after 30 days to prevent resurrection", () => {
  const a = node("a");
  const b = node("b");
  a.put("mcp", "x", { id: "x", template: "custom-http", transport: "http", url: "http://x" });
  const stale = a.changePage(0).records.find((r) => r.kind === "mcp")!;
  copyRecords(a, b);
  a.del("mcp", "x");
  copyRecords(a, b);
  expect(b.get("mcp", "x")).toBeUndefined();
  expect(b.record("mcp", "x")!.deleted).toBe(1);
  b.now = () => Date.now() + 31 * 86400_000;
  expect(b.record("mcp", "x")!.deleted).toBe(1);
  expect(b.merge(stale)).toBe(false);
});

test("a peer joining an existing group skips it until upgrade, then catches up without a new edit", async () => {
  const a = node("a");
  const id = "group:team";
  a.put("project", "org/app", { id: "org/app" });
  a.put("project", id, { id, members: ["org/app"], mcp: { docs: "docs" } });
  const path = join(tmp(), "agentgate.db");
  const old = new Store(path);
  old.setLocal("node", "old");
  old.put("node", "old", { id: "old", protocol: 18 });
  addPeer(old, "a", listen(a));
  addPeer(a, "old");
  // A protocol 18 reader must not accept a group as an ordinary project and forward it without its members.
  const previous = projectSchema.omit({ members: true });
  const page = a.changePage(0);
  for (const r of page.records) {
    const parsed = previous.safeParse(JSON.parse(r.data));
    if (parsed.success) old.merge({ ...r, data: JSON.stringify(parsed.data) });
  }
  expect(old.has("project", "org/app")).toBe(true);
  expect(old.has("project", id)).toBe(false);
  old.db.run("update peers set cursor = ?", [page.seq]);
  old.close();

  const upgraded = new Store(path);
  await pullPeer(upgraded, peers(upgraded)[0]!);
  expect(upgraded.get("project", id)).toEqual(a.get("project", id)!);
  upgraded.close();
  const restarted = new Store(path);
  expect(peers(restarted)[0]!.cursor).toBe(page.seq);
  restarted.close();
  a.close();
});

test("pairing, pull from since=0, and passing records on through a middle node", async () => {
  const a = node("a");
  const b = node("b");
  const c = node("c");
  const urlA = listen(a);
  const urlB = listen(b);
  a.put("account", "acc", { id: "acc", provider: "claude", label: "work" });

  // Pair b with a through the join endpoint.
  const code = pairCode(a);
  const res = await fetch(`${urlA}/peer/join`, {
    method: "POST",
    body: JSON.stringify({ code, node: "b", url: urlB, protocol: SYNC_PROTOCOL }),
  });
  const { token } = (await res.json()) as { token: string };
  addPeer(b, "a", urlA, token);
  expect(
    (
      await fetch(`${urlA}/peer/join`, {
        method: "POST",
        body: JSON.stringify({ code, node: "x", url: urlB, protocol: SYNC_PROTOCOL }),
      })
    ).status,
  ).toBe(403); // one-time

  await pullPeer(b, peers(b)[0]!);
  expect(b.get("account", "acc")!.label).toBe("work");

  // c is paired only with b, and still gets a's record (and a's heartbeat).
  const tokC = "c-token";
  addPeer(b, "c", "http://unused", tokC);
  addPeer(c, "b", urlB, tokC);
  await pullPeer(c, peers(c)[0]!);
  expect(c.get("account", "acc")!.label).toBe("work");
  expect(Number(c.local("seen:a"))).toBeGreaterThan(0);

  // An old indirect heartbeat, for example from the relay, must not hide a newer direct one.
  b.setLocal("seen:a", "1");
  c.setLocal("seen:a", undefined);
  await pullPeer(c, peers(c)[0]!);
  expect(lastSeen(c, "a")).toBe(lastSeen(b, "a"));

  // An edit on c flows back to a.
  c.put("account", "acc", { ...c.get("account", "acc")!, label: "renamed" });
  b.db.run("update peers set url = ? where node = 'c'", [listen(c)]);
  await pullPeer(
    b,
    peers(b).find((p) => p.node === "c")!,
  );
  addPeer(a, "b", urlB, token);
  await pullPeer(
    a,
    peers(a).find((p) => p.node === "b")!,
  );
  expect(a.get("account", "acc")!.label).toBe("renamed");

  expect((await fetch(`${urlA}/peer/changes?since=0`)).status).toBe(401);
});

test("a local write failure leaves the whole peer page available for the next pull", async () => {
  const a = node("a"),
    b = node("b");
  addPeer(a, "b");
  addPeer(b, "a", listen(a));
  a.put("project", "org/web", { id: "org/web" });
  a.put("account", "acc", { id: "acc", provider: "codex", label: "work" });
  b.db.run(`create trigger fail before insert on records when new.kind = 'account'
    begin select raise(abort, 'write failed'); end`);
  expect(await pullAll(b)).toHaveLength(1);
  expect(peers(b)[0]!.cursor).toBe(0);
  expect(b.seq()).toBe(0);
  b.db.run("drop trigger fail");
  expect(await pullAll(b)).toEqual([]);
  expect(b.has("project", "org/web")).toBe(true);
  expect(b.has("account", "acc")).toBe(true);
});

test("a peer record this version cannot read is skipped, and the records after it still arrive", async () => {
  const s = node("local");
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        protocol: SYNC_PROTOCOL,
        seq: 3,
        records: [
          rec(1, "setting", "settings", '{"threshold":1000}'),
          rec(2, "factoryFolder", "old", "{}"),
          account(3, "a"),
        ],
      }),
  });
  const log = spyOn(console, "error").mockImplementation(() => {});
  addPeer(s, "peer", `http://127.0.0.1:${server.port}`);
  try {
    await pullPeer(s, peers(s)[0]!);
    expect(s.get("account", "a")!.label).toBe("a");
    expect(s.record("setting", "settings")).toBeUndefined();
    expect(peers(s)[0]!.cursor).toBe(3);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("skipped setting settings"));
  } finally {
    log.mockRestore();
    server.stop(true);
    s.close();
  }
});

test("peer cursor validation and protocol mismatch fail cleanly", async () => {
  const s = node("local"),
    url = listen(s);
  addPeer(s, "p");
  expect((await fetch(`${url}/peer/changes?since=NaN`, { headers: { authorization: "Bearer tok" } })).status).toBe(400);
  expect(
    (
      await fetch(`${url}/peer/join`, {
        method: "POST",
        body: JSON.stringify({ protocol: 1, node: "old", url: "http://x", code: pairCode(s) }),
      })
    ).status,
  ).toBe(400);
});

test("byte-bounded pages let initial pairing and offline catch-up exceed one page", async () => {
  const a = node("large-a"),
    b = node("large-b");
  try {
    a.put("account", "acc", { id: "acc", provider: "claude", label: "before skills" });
    const payload = Buffer.alloc(2 * 1024 * 1024, "x").toString("base64");
    // Four 2 MiB files are more than one 8 MiB page, so a single page would have to hold what no answer may.
    for (let i = 0; i < 4; i++)
      a.put("skill", `skill-${i}`, {
        id: `skill-${i}`,
        updatedAt: 1,
        files: [
          { path: "SKILL.md", data: "aW5zdHJ1Y3Rpb25z" },
          { path: "assets/data", data: payload },
        ],
      });
    expect(Buffer.byteLength(JSON.stringify(a.changePage(0, Infinity)))).toBeGreaterThan(9 * 1024 * 1024);
    const url = listen(a);
    addPeer(a, "large-b");
    addPeer(b, "large-a", url);
    const first = await (
      await fetch(`${url}/peer/changes?since=0`, { headers: { authorization: "Bearer tok" } })
    ).text();
    expect(Buffer.byteLength(first)).toBeLessThan(9 * 1024 * 1024);
    const page = JSON.parse(first);
    expect(page.more).toBe(true);
    expect(page.seq).toBe(page.records.at(-1).seq);
    expect(await pullPeer(b, peers(b)[0]!)).toBe(5);
    expect(b.list("skill")).toHaveLength(4);
    expect(b.get("account", "acc")!.label).toBe("before skills");
    expect(peers(b)[0]!.cursor).toBe(a.seq());
    a.del("skill", "skill-0");
    a.put("account", "acc", { id: "acc", provider: "claude", label: "after offline edit" });
    await pullPeer(b, peers(b)[0]!);
    expect(b.get("skill", "skill-0")).toBeUndefined();
    expect(b.get("account", "acc")!.label).toBe("after offline edit");
    expect(peers(b)[0]!.cursor).toBe(a.seq());
  } finally {
    a.close();
    b.close();
  }
}, 15_000); // moves ~11 MiB; can take a few seconds on CI runners, near the 5 s default

test("an interrupted paginated pull resumes after the last committed page", async () => {
  const s = node("receiver");
  let fail = true;
  const cursors: number[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const since = Number(new URL(req.url).searchParams.get("since"));
      cursors.push(since);
      if (since === 0)
        return Response.json({ protocol: SYNC_PROTOCOL, records: [account(1, "first")], seq: 1, more: true });
      if (fail) return new Response("interrupted", { status: 503 });
      return Response.json({ protocol: SYNC_PROTOCOL, records: [account(2, "second")], seq: 2, more: false });
    },
  });
  try {
    addPeer(s, "sender", `http://127.0.0.1:${server.port}`);
    await expect(pullPeer(s, peers(s)[0]!)).rejects.toThrow();
    expect(peers(s)[0]!.cursor).toBe(1);
    expect(s.get("account", "first")).toBeDefined();
    expect(s.local("sync:round")).toBeUndefined();
    fail = false;
    await pullPeer(s, peers(s)[0]!);
    expect(peers(s)[0]!.cursor).toBe(2);
    expect(s.get("account", "second")).toBeDefined();
    expect(cursors).toEqual([0, 1, 1]);
  } finally {
    server.stop(true);
    s.close();
  }
});

test("a bounded pull commits pages but waits to report a complete sync until it catches up", async () => {
  const s = node("receiver");
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const seq = Number(new URL(req.url).searchParams.get("since")) + 1;
      return Response.json({ protocol: SYNC_PROTOCOL, records: [account(seq, "a" + seq)], seq, more: seq < 17 });
    },
  });
  try {
    addPeer(s, "sender", `http://127.0.0.1:${server.port}`);
    expect(await pullAll(s)).toHaveLength(1);
    expect(s.has("account", "a16")).toBe(true);
    expect(s.local("sync:round")).toBeUndefined();
    expect(await pullAll(s)).toEqual([]);
    expect(s.has("account", "a17")).toBe(true);
    expect(s.local("sync:round")).toBeDefined();
  } finally {
    server.stop(true);
    s.close();
  }
});

test("a restored peer's smaller sequence triggers a full pull before reporting success", async () => {
  const a = node("a"),
    b = node("b");
  a.put("project", "org/web", { id: "org/web" });
  addPeer(a, "b");
  addPeer(b, "a", listen(a));
  b.db.run("update peers set cursor = 100 where node = 'a'");
  expect(await pullAll(b)).toEqual([]);
  expect(b.has("project", "org/web")).toBe(true);
  expect(peers(b)[0]!.cursor).toBe(a.seq());
});

test("a continuation page cannot skip records by advertising a higher sequence", async () => {
  const s = node("receiver");
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        protocol: SYNC_PROTOCOL,
        seq: 100,
        more: true,
        records: [account(1, "a")],
      }),
  });
  try {
    addPeer(s, "sender", `http://127.0.0.1:${server.port}`);
    await expect(pullPeer(s, peers(s)[0]!)).rejects.toThrow(/sequence/);
    expect(s.seq()).toBe(0);
    expect(peers(s)[0]!.cursor).toBe(0);
  } finally {
    server.stop(true);
    s.close();
  }
});

test("a store drops what older versions left in it when it opens", () => {
  const path = join(tmp(), "agentgate.db");
  const old = new Store(path);
  old.db.run("create table factory_items (id text primary key)");
  old.db.run("create table request_log (at integer)");
  old.db.run("insert into records values ('secret', 'GITHUB_TOKEN', 1, 'n', 1, 0, '{}', 1)");
  old.db.run("insert into local values ('factory:paused', '1'), ('node', 'n')");
  old.close();

  const s = new Store(path);
  expect(
    s.db.query("select name from sqlite_master where name like 'factory_%' or name = 'request_log'").all(),
  ).toEqual([]);
  expect(s.db.query("select kind from records").all()).toEqual([]);
  expect(s.db.query("select key from local").all()).toEqual([{ key: "node" }]);
  s.close();
});

test("only a pull that gets an answer counts as listening", async () => {
  // An awake node whose sync fails hears nothing: it must not think the holder of a credential has gone quiet.
  const a = node("a");
  const b = node("b");
  let T = Date.now();
  b.now = () => T;
  addPeer(b, "a", `http://127.0.0.1:${closedPort()}`);
  for (let i = 0; i < 12; i++) {
    T += 15_000;
    await pullPeer(b, peers(b)[0]!).catch(() => {});
  }
  expect(listeningFor(b)).toBe(0);

  addPeer(a, "b");
  addPeer(b, "a", listen(a));
  for (let i = 0; i < 12; i++) {
    T += 15_000;
    await pullPeer(b, peers(b)[0]!);
  }
  expect(listeningFor(b)).toBeGreaterThanOrEqual(2 * 60_000);
});

test("a joiner that lost the answer gets the same token for the same code; nobody else does", async () => {
  const a = node("a");
  const urlA = listen(a);
  const code = pairCode(a);
  const join = (body: object) =>
    fetch(`${urlA}/peer/join`, {
      method: "POST",
      body: JSON.stringify({ code, node: "b", url: "http://b.example", protocol: SYNC_PROTOCOL, ...body }),
    });
  const first = (await (await join({})).json()) as { token: string };
  const retry = await join({});
  expect(retry.status).toBe(200);
  expect(((await retry.json()) as { token: string }).token).toBe(first.token);
  expect(peers(a)).toHaveLength(1);
  expect((await join({ node: "x" })).status).toBe(403);
  expect((await join({ url: "http://elsewhere.example" })).status).toBe(403);
  expect((await join({ code: pairCode(a) })).status).toBe(409); // a new code still cannot pair b twice
  a.now = () => Date.now() + 11 * 60_000;
  expect((await join({})).status).toBe(403);
});

/** A peer whose change feed answers each request once the test calls `answer`; `requests` resolves the nth request. */
function heldPeer() {
  const held: (() => void)[] = [];
  const arrived: ((n: number) => void)[] = [];
  let count = 0;
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: () => {
      count++;
      arrived.splice(0).forEach((r) => r(count));
      return new Promise<Response>((resolve) =>
        held.push(() => resolve(Response.json({ protocol: SYNC_PROTOCOL, records: [], seq: 0 }))),
      );
    },
  });
  servers.push(server);
  const requests = async (n: number) => {
    while (count < n) await new Promise<number>((r) => arrived.push(r));
  };
  return {
    url: `http://127.0.0.1:${server.port}`,
    count: () => count,
    requests,
    answer: () => held.shift()?.(),
  };
}

test("a peer whose pull hangs does not hold back another peer's next round", async () => {
  const b = node("b");
  const asleep = heldPeer();
  const awake = heldPeer();
  addPeer(b, "asleep", asleep.url);
  addPeer(b, "awake", awake.url);
  startPulls(b);
  await awake.requests(1);
  awake.answer();
  await asleep.requests(1);
  await until(() => peers(b).find((p) => p.node === "awake")!.last_seen !== null, "the awake peer's answer");
  startPulls(b);
  await awake.requests(2);
  expect(asleep.count()).toBe(1); // still pending, and not started twice
});

test("a poke from a peer, and only from one, makes this machine pull from it at once", async () => {
  const a = node("a"),
    b = node("b");
  addPeer(a, "b");
  addPeer(b, "a", listen(a));
  a.put("account", "acc", { id: "acc", provider: "claude", label: "from a" });
  const poke = (token: string) =>
    fetch(`${listen(b)}/peer/poke`, { method: "POST", headers: { authorization: `Bearer ${token}` } });

  expect((await poke("wrong")).status).toBe(401);
  expect((await poke("tok")).status).toBe(200);
  await until(() => b.get("account", "acc"), "b to pull from a");
});

test("a poke during a pull brings exactly one more pull after it", async () => {
  const b = node("b");
  const a = heldPeer();
  addPeer(b, "a", a.url);
  const first = pullPeer(b, peers(b)[0]!);
  await a.requests(1);
  // Two pokes while the first pull reads: the change they announce may be past what it already read.
  const poked = [pullPeer(b, peers(b)[0]!), pullPeer(b, peers(b)[0]!)];
  a.answer();
  await a.requests(2);
  a.answer();
  await Promise.all([first, ...poked]);
  expect(a.count()).toBe(2);
});

test("presence wakes machine and thread views on a quiet machine's arrival and expiry, once each", async () => {
  const a = node("a"),
    b = node("b");
  let now = Date.now();
  b.now = () => now;
  b.put("node", "a", { id: "a" });
  addPeer(a, "b");
  addPeer(b, "a", listen(a));
  const changes = new Changes(b);
  noteSyncTurn(b);
  const before = changes.snapshot().versions;
  const moved = (times: number) => ({ status: before.status + times, threads: before.threads + times });
  await pullAll(b);
  expect(changes.snapshot().versions).toMatchObject(moved(1));
  now += 15_000;
  await pullAll(b);
  expect(changes.snapshot().versions).toMatchObject(moved(1));
  now += 60_000;
  noteSyncTurn(b);
  noteSyncTurn(b);
  expect(changes.snapshot().versions).toMatchObject(moved(2));
  changes.close();
});

test("a pull failure marks status changed once, until the peer recovers", async () => {
  const a = node("a");
  const b = node("b");
  const bumps: string[] = [];
  b.onChange = (topic) => bumps.push(topic);
  const down = Bun.serve({ port: 0, fetch: () => new Response("", { status: 503 }) });
  servers.push(down);
  addPeer(a, "b");
  addPeer(b, "a", `http://127.0.0.1:${down.port}`);

  expect(await pullAll(b)).toHaveLength(1);
  expect(bumps).toEqual(["status"]);
  await pullAll(b);
  expect(bumps).toEqual(["status"]);

  addPeer(b, "a", listen(a));
  expect(await pullAll(b)).toEqual([]);
  expect(bumps).toEqual(["status", "status"]);
});

test("/peer/topics needs the peer token and holds the answer until this machine's own threads change", async () => {
  const s = node("a");
  addPeer(s, "b");
  const changes = new Changes(s);
  const routes = new Hono().route("/peer", peerRoutes(s, changes));
  const topics = async (query = "", token = "tok") =>
    routes.request(`/peer/topics${query}`, { headers: { authorization: `Bearer ${token}` } });

  expect((await topics("", "wrong")).status).toBe(401);
  const { token } = (await (await topics()).json()) as { token: string };
  let answered = false;
  const held = topics(`?after=${token}&wait=25`).then((res) => {
    answered = true;
    return res.json();
  });
  // A request without `after` answers at once; by then the held one, on the same path, is waiting.
  await topics();
  // Neither moves what peers follow: a status change, or a change this machine heard from another peer.
  changes.bump("status");
  changes.bumpFromPeer();
  await topics();
  expect(answered).toBe(false);

  changes.bump("threads");
  expect(await held).toMatchObject({ versions: { threads: 1 } });
  changes.close();
});

test("a thread change on a paired machine wakes this machine's app, and a machine with no app waiting polls no one", async () => {
  const [a, b] = await startNodes("a", "b");
  const polled: string[] = [];
  let baselineTaken!: () => void;
  const baseline = new Promise<void>((resolve) => (baselineTaken = resolve));
  const realFetch = globalThis.fetch;
  const spy = spyOn(globalThis, "fetch").mockImplementation(((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/peer/topics")) polled.push(url);
    // a asks with `after` once it holds b's first answer: a change from then on is one a must see.
    if (url.includes("/peer/topics?after=")) baselineTaken();
    return realFetch(input, init);
  }) as typeof fetch);
  try {
    const app = new AbortController();
    const before = a!.ctx.changes.snapshot();
    const woke = a!.ctx.changes.wait(before.token, 60_000, app.signal);
    await baseline;
    b!.s.bump("threads");
    await woke;
    app.abort();
    expect(a!.ctx.changes.snapshot().versions.threads).toBe(before.versions.threads + 1);
    expect(polled.length).toBeGreaterThan(0);
    expect(polled.every((url) => url.startsWith(`${b!.url}/peer/topics`))).toBe(true);
  } finally {
    spy.mockRestore();
    await Promise.all([a!.stop(), b!.stop()]);
  }
});
