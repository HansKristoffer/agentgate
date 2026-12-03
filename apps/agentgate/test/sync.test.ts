import { afterAll, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { join } from "node:path";
import { Changes } from "../src/changes.ts";
import { type Rec, Store } from "../src/store.ts";
import { removeTmp, tmp } from "./fixtures/git.ts";
import { startNodes } from "./fixtures/nodes.ts";
import {
  listeningFor,
  pairCode,
  peerRoutes,
  peers,
  pullAll,
  pullPeer,
  startPulls,
  SYNC_PROTOCOL,
} from "../src/sync.ts";

function node(name: string) {
  const s = new Store(":memory:");
  s.setLocal("node", name);
  return s;
}

const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => servers.forEach((x) => x.stop(true)));
afterAll(removeTmp);

function listen(s: Store) {
  const app = new Hono().route(
    "/peer",
    peerRoutes(s, () => {}),
  );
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
  for (const r of a.changePage(0).records) b.merge(r);
  a.del("mcp", "x");
  for (const r of a.changePage(0).records) b.merge(r);
  expect(b.get("mcp", "x")).toBeUndefined();
  expect(b.record("mcp", "x")!.deleted).toBe(1);
  b.now = () => Date.now() + 31 * 86400_000;
  expect(b.record("mcp", "x")!.deleted).toBe(1);
  expect(b.merge(stale)).toBe(false);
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
  b.db.run("insert into peers values ('a', ?, ?, 0, null)", [urlA, token]);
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
  b.db.run("insert into peers values ('c', 'http://unused', ?, 0, null)", [tokC]);
  c.db.run("insert into peers values ('b', ?, ?, 0, null)", [urlB, tokC]);
  await pullPeer(c, peers(c)[0]!);
  expect(c.get("account", "acc")!.label).toBe("work");
  expect(Number(c.local("seen:a"))).toBeGreaterThan(0);

  // An edit on c flows back to a.
  c.put("account", "acc", { ...c.get("account", "acc")!, label: "renamed" });
  b.db.run("update peers set url = ? where node = 'c'", [listen(c)]);
  await pullPeer(
    b,
    peers(b).find((p) => p.node === "c")!,
  );
  a.db.run("insert or replace into peers values ('b', ?, ?, 0, null)", [urlB, token]);
  await pullPeer(
    a,
    peers(a).find((p) => p.node === "b")!,
  );
  expect(a.get("account", "acc")!.label).toBe("renamed");

  expect((await fetch(`${urlA}/peer/changes?since=0`)).status).toBe(401);
});

test("a peer record this version cannot read is skipped, and the records after it still arrive", async () => {
  const s = node("local");
  const record = (seq: number, kind: string, id: string, data: string) => ({
    kind,
    id,
    rev: 1,
    node: "peer",
    updated_at: 1,
    deleted: 0,
    seq,
    data,
  });
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        protocol: SYNC_PROTOCOL,
        seq: 2,
        records: [
          record(1, "setting", "settings", '{"threshold":1000}'),
          record(2, "account", "a", '{"id":"a","provider":"claude","label":"a"}'),
        ],
      }),
  });
  const log = spyOn(console, "error").mockImplementation(() => {});
  s.db.run("insert into peers values ('peer', ?, 'token', 0, null)", [`http://127.0.0.1:${server.port}`]);
  try {
    await pullPeer(s, peers(s)[0]!);
    expect(s.get("account", "a")!.label).toBe("a");
    expect(s.record("setting", "settings")).toBeUndefined();
    expect(peers(s)[0]!.cursor).toBe(2);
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
  s.db.run("insert into peers values ('p', 'http://unused', 'token', 0, null)");
  expect((await fetch(`${url}/peer/changes?since=NaN`, { headers: { authorization: "Bearer token" } })).status).toBe(
    400,
  );
  expect(
    (
      await fetch(`${url}/peer/join`, {
        method: "POST",
        body: JSON.stringify({ protocol: 1, node: "old", url: "http://x", code: pairCode(s) }),
      })
    ).status,
  ).toBe(400);
});

test("byte-bounded pages let initial pairing and offline catch-up exceed 16 MiB", async () => {
  const a = node("large-a"),
    b = node("large-b");
  try {
    a.put("account", "acc", { id: "acc", provider: "claude", label: "before skills" });
    const payload = Buffer.alloc(2 * 1024 * 1024, "x").toString("base64");
    for (let i = 0; i < 6; i++)
      a.put("skill", `skill-${i}`, {
        id: `skill-${i}`,
        updatedAt: 1,
        files: [
          { path: "SKILL.md", data: "aW5zdHJ1Y3Rpb25z" },
          { path: "assets/data", data: payload },
        ],
      });
    expect(Buffer.byteLength(JSON.stringify(a.changePage(0, Infinity)))).toBeGreaterThan(16 * 1024 * 1024);
    const url = listen(a);
    a.db.run("insert into peers values ('large-b', 'http://unused', 'token', 0, null)");
    b.db.run("insert into peers values ('large-a', ?, 'token', 0, null)", [url]);
    const first = await (
      await fetch(`${url}/peer/changes?since=0`, { headers: { authorization: "Bearer token" } })
    ).text();
    expect(Buffer.byteLength(first)).toBeLessThan(9 * 1024 * 1024);
    const page = JSON.parse(first);
    expect(page.more).toBe(true);
    expect(page.seq).toBe(page.records.at(-1).seq);
    expect(await pullPeer(b, peers(b)[0]!)).toBe(7);
    expect(b.list("skill")).toHaveLength(6);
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
}, 30_000); // moves ~24 MiB; takes 1–4 s on CI runners, near the 5 s default

test("an interrupted paginated pull resumes after the last committed page", async () => {
  const s = node("receiver");
  let fail = true;
  const record = (id: string, seq: number) => ({
    kind: "account",
    id,
    rev: 1,
    node: "sender",
    updated_at: 1,
    deleted: 0,
    seq,
    data: JSON.stringify({ id, provider: "claude", label: id }),
  });
  const cursors: number[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const since = Number(new URL(req.url).searchParams.get("since"));
      cursors.push(since);
      if (since === 0)
        return Response.json({ protocol: SYNC_PROTOCOL, records: [record("first", 1)], seq: 1, more: true });
      if (fail) return new Response("interrupted", { status: 503 });
      return Response.json({ protocol: SYNC_PROTOCOL, records: [record("second", 2)], seq: 2, more: false });
    },
  });
  try {
    s.db.run("insert into peers values ('sender', ?, 'token', 0, null)", [`http://127.0.0.1:${server.port}`]);
    await expect(pullPeer(s, peers(s)[0]!)).rejects.toThrow();
    expect(peers(s)[0]!.cursor).toBe(1);
    expect(s.get("account", "first")).toBeDefined();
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

test("a continuation page cannot skip records by advertising a higher sequence", async () => {
  const s = node("receiver");
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        protocol: SYNC_PROTOCOL,
        seq: 100,
        more: true,
        records: [
          {
            kind: "account",
            id: "a",
            rev: 1,
            node: "sender",
            updated_at: 1,
            deleted: 0,
            seq: 1,
            data: '{"id":"a","provider":"claude","label":"a"}',
          },
        ],
      }),
  });
  try {
    s.db.run("insert into peers values ('sender', ?, 'token', 0, null)", [`http://127.0.0.1:${server.port}`]);
    await expect(pullPeer(s, peers(s)[0]!)).rejects.toThrow(/sequence/);
    expect(s.seq()).toBe(0);
    expect(peers(s)[0]!.cursor).toBe(0);
  } finally {
    server.stop(true);
    s.close();
  }
});

test("a pull takes what follows the factory's records an older peer still sends, and drops them", async () => {
  const s = node("receiver");
  const record = (kind: string, id: string, seq: number, data: object) => ({
    kind,
    id,
    rev: 1,
    node: "sender",
    updated_at: 1,
    deleted: 0,
    seq,
    data: JSON.stringify(data),
  });
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        protocol: SYNC_PROTOCOL,
        seq: 3,
        records: [
          record("secret", "GITHUB_TOKEN", 1, { name: "GITHUB_TOKEN", value: "x" }),
          record("account", "a", 2, { id: "a", provider: "claude", label: "a" }),
          record("factoryFolder", "folder", 3, { files: {} }),
        ],
      }),
  });
  try {
    s.db.run("insert into peers values ('sender', ?, 'token', 0, null)", [`http://127.0.0.1:${server.port}`]);
    await pullPeer(s, peers(s)[0]!);
    expect(s.get("account", "a")).toBeDefined();
    expect(peers(s)[0]!.cursor).toBe(3);
    expect(s.db.query("select kind from records").all()).toEqual([{ kind: "account" }]);
  } finally {
    server.stop(true);
    s.close();
  }
});

test("a store drops what the factory left in it when it opens", () => {
  const path = join(tmp(), "agentgate.db");
  const old = new Store(path);
  old.db.run("create table factory_items (id text primary key)");
  old.db.run("insert into records values ('secret', 'GITHUB_TOKEN', 1, 'n', 1, 0, '{}', 1)");
  old.db.run("insert into local values ('factory:paused', '1'), ('node', 'n')");
  old.close();

  const s = new Store(path);
  expect(s.db.query("select name from sqlite_master where name like 'factory_%'").all()).toEqual([]);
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
  b.db.run("insert into peers values ('a', 'http://127.0.0.1:9', 'tok', 0, null)");
  for (let i = 0; i < 12; i++) {
    T += 15_000;
    await pullPeer(b, peers(b)[0]!).catch(() => {});
  }
  expect(listeningFor(b)).toBe(0);

  a.db.run("insert into peers values ('b', 'http://unused', 'tok', 0, null)");
  b.db.run("update peers set url = ? where node = 'a'", [listen(a)]);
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
  b.db.run("insert into peers values ('asleep', ?, 'tok', 0, null)", [asleep.url]);
  b.db.run("insert into peers values ('awake', ?, 'tok', 0, null)", [awake.url]);
  startPulls(b);
  await awake.requests(1);
  awake.answer();
  await asleep.requests(1);
  while (peers(b).find((p) => p.node === "awake")!.last_seen === null) await Bun.sleep(1);
  startPulls(b);
  await awake.requests(2);
  expect(asleep.count()).toBe(1); // still pending, and not started twice
});

test("a poke during a pull brings exactly one more pull after it", async () => {
  const b = node("b");
  const a = heldPeer();
  b.db.run("insert into peers values ('a', ?, 'tok', 0, null)", [a.url]);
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

test("a pull failure marks status changed once, until the peer recovers", async () => {
  const a = node("a");
  const b = node("b");
  const bumps: string[] = [];
  b.onChange = (topic) => bumps.push(topic);
  const down = Bun.serve({ port: 0, fetch: () => new Response("", { status: 503 }) });
  servers.push(down);
  a.db.run("insert into peers values ('b', 'http://unused', 'tok', 0, null)");
  b.db.run("insert into peers values ('a', ?, 'tok', 0, null)", [`http://127.0.0.1:${down.port}`]);

  expect(await pullAll(b)).toHaveLength(1);
  expect(bumps).toEqual(["status"]);
  await pullAll(b);
  expect(bumps).toEqual(["status"]);

  b.db.run("update peers set url = ? where node = 'a'", [listen(a)]);
  expect(await pullAll(b)).toEqual([]);
  expect(bumps).toEqual(["status", "status"]);
});

test("/peer/topics needs the peer token and holds the answer until this machine's own threads change", async () => {
  const s = node("a");
  s.db.run("insert into peers values ('b', 'http://unused', 'tok', 0, null)");
  const changes = new Changes(s);
  const routes = new Hono().route(
    "/peer",
    peerRoutes(s, () => {}, changes),
  );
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
  changes.bumpFromPeer("threads");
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
