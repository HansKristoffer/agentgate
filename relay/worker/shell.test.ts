// What the shell promises when something goes wrong inside a step, and that nothing a caller sends goes wrong there.
//   bun test --preload ./relay/worker/preload.ts ./relay/worker/shell.test.ts
import { readFileSync } from "node:fs";
import { expect, spyOn, test } from "bun:test";
import { FakeSocket, memoryRelay } from "./memory.ts";
// @ts-ignore plain JavaScript
import { load } from "./wasm.js";

const G = "0123456789abcdef0123456789abcdef";
const T = "A".repeat(43);
const headers = { authorization: `Bearer ${T}` };
const key = (i: number) => `k${String(i).padStart(42, "0")}`;
const blob = (i: number | string, size = 40) => `${i}`.padEnd(size, "b");
const errors = spyOn(console, "error").mockImplementation(() => {});

function group(relay = memoryRelay()) {
  const send = async (method: string, path: string, body?: object, id = G) => {
    const res = await relay.fetch(`https://relay.test/g/${id}${path}`, {
      method,
      headers,
      body: body && JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const create = async (id = G) => (await send("POST", "", { protocol: 1 }, id)).body.generation as string;
  const push = (generation: string, entries: object[]) =>
    send("POST", "/push", { protocol: 1, generation, node: "a", entries });
  return { relay, send, create, push };
}
/** Rows that say they hold something they do not: reading them is out of bounds, which traps. */
const lie = { raw: () => ({ [Symbol.iterator]: () => [Object.assign([], { flat: () => [] })][Symbol.iterator]() }) };

test("a trap undoes its step, answers 500, and the next request works", async () => {
  const c = group();
  const generation = await c.create();
  await c.push(generation, [{ key: key(1), pusherSeq: 1, blob: blob(1) }]);
  const { sql } = c.relay.groups.get(G)!.core.ctx.storage;
  const { exec } = sql;
  let writes = 0;
  sql.exec = (q: string, ...args: any[]) => {
    if (q.startsWith("insert or replace into entries") && ++writes === 2) throw new Error("disk");
    return exec(q, ...args);
  };
  const two = [2, 3].map((i) => ({ key: key(i), pusherSeq: 1, blob: blob(i) }));
  expect(await c.push(generation, two)).toEqual({ status: 500, body: { error: "relay error" } });
  // The same from inside the wasm: a real trap, after the push wrote its entries.
  sql.exec = (q: string, ...args: any[]) => (q.startsWith("select pusher_seq") ? lie : exec(q, ...args));
  expect((await c.push(generation, two)).status).toBe(500);
  expect(String(errors.mock.calls.at(-1))).toMatch(/RuntimeError|unreachable/i);
  sql.exec = exec;
  const db = c.relay.groups.get(G)!.sql.db;
  expect(db.query("select count(*) as n from entries").get()).toEqual({ n: 1 });
  expect(db.query("select v from meta where k = 'head'").get()).toEqual({ v: 1 });
  expect((await c.push(generation, two)).body.headSeq).toBe(3);
});

test("a trap in one object leaves another's calls alone; one in a frame closes its socket", async () => {
  const c = group();
  await c.create();
  const { core, sockets } = c.relay.channelOf(G);
  const sent: string[] = [];
  const closed: number[] = [];
  const socket = new FakeSocket(
    { send: (t) => void sent.push(t), close: (code) => void closed.push(code) },
    { node: "b", since: 1 },
  );
  sockets.add(socket);
  const pending = c.relay.fetch(`https://relay.test/g/${G}/n/b/call`, { method: "POST", headers, body: "sealed" });
  while (!sent.length) await Bun.sleep(1);

  const other = "f".repeat(32);
  await c.create(other);
  c.relay.groups.get(other)!.core.ctx.storage.sql.exec = () => lie;
  expect((await c.send("GET", "/nodes", undefined, other)).status).toBe(500);

  // The object's state is as it was, though the instance it was made by is gone.
  const { id } = JSON.parse(sent[0]!);
  core.object = "nothing";
  core.webSocketMessage(socket, "{}");
  expect(closed).toEqual([1011]);
  core.object = "channel";
  core.webSocketMessage(socket, JSON.stringify({ t: "res", id, body: "answer" }));
  expect(await (await pending).text()).toBe("answer");
});

test("while a group waits for its slot, its other requests wait too, and a failure lets them go on", async () => {
  const c = group();
  const { reserve } = c.relay.admission;
  let release = () => {};
  c.relay.admission.reserve = async (id, ip) => {
    await new Promise<void>((r) => (release = r));
    return reserve(id, ip);
  };
  const first = c.send("POST", "", { protocol: 1 });
  await Bun.sleep(20);
  const [second, third] = [c.send("GET", "/nodes"), c.send("POST", "", { protocol: 1 })];
  await Bun.sleep(20);
  release();
  const answers = await Promise.all([first, second, third]);
  expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
  expect(answers[2]!.body.generation).toBe(answers[0]!.body.generation);

  c.relay.admission.reserve = async () => {
    await Bun.sleep(5);
    throw new Error("gone");
  };
  const id = "e".repeat(32);
  const failing = c.send("POST", "", { protocol: 1 }, id);
  await Bun.sleep(2);
  const failed = await Promise.all([failing, c.send("GET", "/nodes", undefined, id)]);
  expect(failed.map((a) => a.status)).toEqual([500, 404]);
});

test("a group answers a Worker and a channel of the version before this one", async () => {
  const c = group();
  const auth = new Bun.CryptoHasher("sha256").update(T).digest("hex");
  await c.create();
  const { core } = c.relay.groups.get(G)!;
  const request = { groupId: G, authHash: auth, ipHash: "x" };
  const made = await core.handle({ ...request, op: "create", body: { protocol: 1 }, query: {} });
  expect(made).toMatchObject({ status: 200, body: { protocol: 1, headSeq: 0 } });
  const page = await core.handle({
    ...request,
    op: "changes",
    body: undefined,
    query: { since: "0", node: "a & b", generation: made.body.generation },
  });
  expect(page).toMatchObject({ status: 200, body: { entries: [], seen: { "a & b": expect.any(Number) } } });
  expect(await core.handle({ ...request, op: "nodes", authHash: "x" })).toEqual({
    status: 401,
    body: { error: "unauthorized" },
  });
});

test("nothing a caller sends traps the module", () => {
  const step = load(new WebAssembly.Module(readFileSync(new URL("../../dist/relay.wasm", import.meta.url))));
  let seed = 7;
  // mulberry32, so that a failure happens again.
  const rand = (n: number) => {
    let t = (seed = (seed + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const pick = <V>(from: V[]): V => from[rand(from.length)]!;
  const bits = [
    "",
    "{",
    "}",
    "[",
    "]",
    '"',
    ":",
    ",",
    "null",
    "true",
    "1",
    "-1",
    "0",
    "1e999",
    "1.5",
    "9007199254740993",
    "\\u0000",
    "\\ud800",
    "\\",
    "é",
    "𝒳",
    "\u0000",
    "\u2028",
    "%",
    "%zz",
    "%ff",
    "%F0%9F",
    "=",
    "&",
    "?",
    "#",
    "/",
    " ",
    "Bearer ",
    T,
    G,
    key(1),
    blob(1),
    "a".repeat(600),
    "[".repeat(3000),
    '{"a":'.repeat(300),
    "NaN",
    "Infinity",
    "__proto__",
  ];
  const push = JSON.stringify({
    protocol: 1,
    generation: G,
    node: "a",
    entries: [{ key: key(1), pusherSeq: 1, blob: blob(1) }],
  });
  const id = "11111111-1111-4111-8111-111111111111";
  const answer = JSON.stringify({
    t: "res",
    id,
    status: 200,
    headers: { "content-type": "x" },
    body: "ok",
    retry: true,
  });
  const channelAnswer = JSON.stringify({ t: "res", id, body: "ok" });
  const update = JSON.stringify({ secretHash: "a".repeat(64), enabled: true });
  const query = `generation=${G}&since=0&node=b&blobBytes=5242880&includeSelf=1`;
  const mutate = (s: string) => {
    for (let n = rand(4); n > 0; n--) {
      const at = rand(s.length + 1);
      s = s.slice(0, at) + pick(bits) + s.slice(at + rand(12));
    }
    return s;
  };
  const bytes = (s: string) => {
    const b = new TextEncoder().encode(s);
    for (let n = rand(3); n > 0 && b.length; n--) b[rand(b.length)] = rand(256);
    return b;
  };
  // A database with one group or endpoint in it: enough for every branch to be reached.
  const hash = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
  const exec = (q: string, args: any[]) => {
    if (q.includes("sqlite_master")) return [[1]];
    if (q === "select k, v from meta")
      return Object.entries({
        groupId: G,
        authHash: "h",
        generation: G,
        head: 3,
        bytes: 10,
        lastActive: 1,
        alarmAt: 1,
        deleting: 0,
        admitted: 1,
      });
    if (q.startsWith("select key, tokenHash")) return [["k", hash(T), hash(T), 1, 5, 1]];
    if (q.startsWith("select count(*)")) return [[rand(70)]];
    if (q.startsWith("select pusher_seq, size")) return pick([[], [[1, 100]], [[0, 0]]]);
    if (q.startsWith("select node, key, seq"))
      return pick([
        [],
        [
          ['é"', key(1), 1, 1, blob(1)],
          ["a", key(2), 2, 1, null],
        ],
      ]);
    if (q.startsWith("select node, last_seen")) return [['a"b', 5]];
    if (q.startsWith("select blob")) return [[blob(1)]];
    if (q.startsWith("select 1 from nodes")) return pick([[], [[1]]]);
    void args;
    return [];
  };
  const base = () => ({
    now: 1_798_000_000_000,
    random: Array(48).fill(1),
    settings: pick([{}, { RELAY_KEY: "k", RELAY_MAX_GROUPS: mutate("1") }]),
    state: pick([{}, { auth: "h", pending: [{ id, socket: 1 }] }]),
  });
  const sockets = [{ id: 1, node: "b", since: 5 }];
  const kinds: (() => [object, string | Uint8Array | undefined])[] = [
    () => [
      {
        object: "app",
        kind: "request",
        method: pick(["GET", "POST", "PUT", "DELETE", "HEAD", "X"]),
        url: `https://relay.test${mutate(pick([`/g/${G}`, `/g/${G}/push`, `/g/${G}/changes?${query}`, `/g/${G}/n/b/call`, `/g/${G}/n/%E7%95%8C/connect`, `/e/${"k".repeat(22)}/connect`, `/mcp/${"k".repeat(22)}`]))}`,
        headers: { authorization: mutate(`Bearer ${T}`), "x-relay-key": mutate("k") },
      },
      undefined,
    ],
    () => [
      { object: "group", kind: "request", request: { op: "push", groupId: G, authHash: "h", ipHash: "x" } },
      bytes(mutate(push)),
    ],
    () => [
      { object: "group", kind: "request", request: { op: "create", groupId: G, authHash: "h", ipHash: "x" } },
      bytes(mutate('{"protocol":1}')),
    ],
    () => [
      {
        object: "group",
        kind: "request",
        request: { op: "changes", groupId: G, authHash: "h", ipHash: "x", query: mutate(query) },
      },
      undefined,
    ],
    () => [{ object: "endpoint", kind: "message", socket: 1, text: true, units: 9 }, bytes(mutate(answer))],
    () => [{ object: "channel", kind: "message", socket: 1, text: true, units: 9 }, bytes(mutate(channelAnswer))],
    () => [
      {
        object: "endpoint",
        kind: "request",
        then: "body",
        sockets,
        headers: { "x-agentgate-op": "update", authorization: `Bearer ${T}` },
      },
      bytes(mutate(update)),
    ],
    () => [
      {
        object: "endpoint",
        kind: "request",
        then: pick(["", "body"]),
        sockets,
        headers: {
          "x-agentgate-op": pick(["mcp", "connect"]),
          upgrade: "websocket",
          authorization: `Bearer ${T}`,
          "x-agentgate-node": mutate("srv"),
          "mcp-protocol-version": mutate("2025-06-18"),
        },
      },
      bytes(mutate("{}")),
    ],
    () => [
      {
        object: "channel",
        kind: "request",
        then: pick(["", "body"]),
        sockets,
        headers: {
          "x-agentgate-op": pick(["call", "connect"]),
          upgrade: "websocket",
          "x-agentgate-auth": "h",
          "x-agentgate-node": mutate("b"),
        },
      },
      bytes(mutate("sealed")),
    ],
  ];
  const seen: Record<string, number> = {};
  for (let i = 0; i < Number(process.env.ROUNDS ?? 60_000); i++) {
    const [event, body] = pick(kinds)();
    try {
      const { next } = step({ ...base(), ...event }, body, exec);
      const what = `${next.kind} ${next.reply?.status ?? ""}`;
      seen[what] = (seen[what] ?? 0) + 1;
    } catch (error) {
      throw new Error(
        `${error}: ${JSON.stringify(event)} ${typeof body === "object" ? JSON.stringify(new TextDecoder().decode(body)) : body}`,
      );
    }
  }
  // It got past the first checks too.
  if (process.env.SEEN) console.log(seen);
  for (const what of ["pass ", "reply 200", "reply 400", "reply 401", "reply 409", "done ", "wait ", "accept "])
    expect(seen[what] ?? 0).toBeGreaterThan(10);
});
