import { afterAll, afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { handoffOptions } from "../src/handoff/jobs.ts";
import { peers } from "../src/sync.ts";
import { cleanup, cli, testDaemon } from "./fixtures/daemon.ts";
import { removeTmp, tmp } from "./fixtures/tmp.ts";

afterAll(removeTmp);
afterEach(cleanup);

/** A daemon named `name` served on loopback, its node record carrying the URL a joiner uses (so neither side asks
 * Tailscale). `control` is the app's typed call and `cli` this checkout's CLI talking to it. */
function daemon(name: string) {
  const d = testDaemon({ node: name });
  const { port, url } = d.serve();
  d.s.put("node", name, { id: name, url });
  const control = async (op: string, input: unknown) => {
    const res = await d.op(op, input);
    expect(res.status).toBe(200);
    return res.body;
  };
  const run = async (...words: string[]) => {
    const { code, out } = await cli(tmp(), port, ...words);
    expect(code).toBe(0);
    return out;
  };
  return { s: d.s, control, cli: run };
}

/** Both machines list each other as peers, and b has a's records after its first pull. */
function expectPaired(a: ReturnType<typeof daemon>, b: ReturnType<typeof daemon>) {
  expect(peers(a.s).map((p) => p.node)).toEqual(["b"]);
  expect(peers(b.s).map((p) => p.node)).toEqual(["a"]);
  expect(b.s.get("account", "acc")?.label).toBe("from a");
}

test("a machine pairs from the CLI words and the other joins from the app", async () => {
  const a = daemon("a"),
    b = daemon("b");
  a.s.put("account", "acc", { id: "acc", provider: "claude", label: "from a" });

  const printed = await a.cli("pair", "--tailnet");
  const command = printed.split("\n").find((line) => line.trim().startsWith("agentgate join "));
  expect(command).toBeDefined();
  expect(await b.control("join", { command: command!.trim() })).toMatchObject({ peer: "a", accounts: 1 });

  expectPaired(a, b);
});

test("a machine pairs from the app and the other joins from the CLI words", async () => {
  const a = daemon("a"),
    b = daemon("b");
  a.s.put("account", "acc", { id: "acc", provider: "claude", label: "from a" });

  const { args } = (await a.control("pair", { method: "tailnet" })) as { args: string };
  expect(await b.cli("join", ...args.split(" "))).toStartWith("paired with a;");

  expectPaired(a, b);
});

test("handoff folders set from the app are where handoffs put worktrees and clones", async () => {
  const a = daemon("a");
  const root = tmp();

  await a.control("t3 dirs", { worktrees: join(root, "wt"), clones: join(root, "src") });
  const o = handoffOptions(a.s);
  expect([o.worktreesDir, o.cloneDir]).toEqual([join(root, "wt"), join(root, "src")]);

  // A folder left out keeps its value.
  await a.control("t3 dirs", { clones: join(root, "other") });
  expect(handoffOptions(a.s).worktreesDir).toBe(join(root, "wt"));
});
