import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import type { ControlOps } from "@agentgate/protocol/control";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { cool, cooldowns } from "../src/llm/policy.ts";
import { recordUsage } from "../src/llm/quota.ts";
import { newInstance } from "../src/mcp/templates.ts";
import { asUserError, controlOp, controlOps, UserError } from "../src/ops/index.ts";
import { renameInstance } from "../src/ops/servers.ts";
import { NODE_PROTOCOL, Store } from "../src/store.ts";
import { cleanup, cli, closedPort, onCleanup, testDaemon } from "./fixtures/daemon.ts";
import { removeTmp, tmp } from "./fixtures/tmp.ts";

afterAll(removeTmp);
afterEach(cleanup);

/** This node `a` and an always-on node `b`. */
function machines(s = new Store(":memory:")) {
  s.setLocal("node", "a");
  s.put("node", "a", { id: "a" });
  s.put("node", "b", { id: "b", alwaysOn: true });
  return s;
}

/** A local-command server `fs` (tools cwd, slow and env), which notes each start in the file `starts`. */
function withServer(s: Store) {
  const starts = join(tmp(), "starts");
  const fixture = join(import.meta.dir, "fixtures", "mcp.ts");
  const run = `require("node:fs").appendFileSync(${JSON.stringify(starts)}, "x"); await import(${JSON.stringify(fixture)})`;
  s.put("mcp", "fs", newInstance({ id: "fs", command: process.execPath, args: ["-e", run] }));
  return async () => (await Bun.file(starts).text()).length;
}

test("the CLI changes a machine through the running daemon", async () => {
  const { s, serve } = testDaemon({ s: machines() });

  const { code, out } = await cli(tmp(), serve().port, "nodes", "always-on", "b", "off");

  expect(code).toBe(0);
  expect(out).toBe("b is no longer always on\n");
  expect(s.get("node", "b")?.alwaysOn).toBe(false);
});

test("with no daemon, the CLI runs a store operation in its own process", async () => {
  const home = tmp();
  machines(new Store(join(home, "agentgate.db"))).close();

  const { code, out } = await cli(home, closedPort(), "nodes", "always-on", "b", "off");

  expect(code).toBe(0);
  expect(out).toBe("b is no longer always on\n");
  const s = new Store(join(home, "agentgate.db"));
  expect(s.get("node", "b")?.alwaysOn).toBe(false);
  s.close();
});

test("the app calls an operation by name from a remote connection", async () => {
  const { s, op } = testDaemon({ s: machines() });

  expect((await op("nodes always-on", { node: "a", on: true }, "tailnet")).status).toBe(200);
  expect(s.get("node", "a")?.alwaysOn).toBe(true);
});

test("a refusal is a 400 with the same reason from the CLI words and the app", async () => {
  const { s, op, words } = testDaemon();
  s.put("account", "work", { id: "work", provider: "claude", label: "work" });

  expect(await words("accounts", "rename", "work", "Work", "laptop")).toEqual({
    status: 200,
    body: { code: 0, lines: ["work is now called Work laptop"] },
  });
  const fromCli = await words("accounts", "rm", "missing");
  expect([fromCli.status, fromCli.body.error]).toEqual([400, "No account missing"]);
  expect(await op("accounts rm", { id: "missing" })).toEqual(fromCli);
});

test("accounts exhaust benches an account for a while and keeps the windows it last saw", async () => {
  const { s, op } = testDaemon();
  s.now = () => 1_000_000;
  s.put("account", "a", { id: "a", provider: "claude", label: "a" });
  recordUsage(s, "a", { windows: [{ name: "5h", usedPct: 40 }], status: "ok" }, undefined, "poll");

  expect((await op("accounts exhaust", { id: "a", minutes: 30 })).status).toBe(200);

  expect(s.get("usage", "a")).toMatchObject({
    status: "exhausted",
    exhaustedUntil: 1_000_000 + 30 * 60_000,
    source: "manual",
    windows: [{ name: "5h", usedPct: 40 }],
  });
});

test("deleting an account or a server leaves no node-local state about it", async () => {
  const { s, op, words } = testDaemon();
  s.put("account", "work", { id: "work", provider: "claude", label: "work" });
  withServer(s);
  const keys = ["refreshError:credential:", "refused:credential:", "rotated:credential:", "models:", "modelError:"];
  for (const key of [...keys, "quotaHealth:"]) s.setLocal(`${key}work`, "{}");
  s.setLocal("active:claude", "work");
  for (const key of ["refreshError:mcpCredential:", "refused:mcpCredential:", "rotated:mcpCredential:", "mcpHealth:"])
    s.setLocal(`${key}fs`, "{}");

  expect((await words("accounts", "rm", "work")).status).toBe(200);
  expect((await op("mcp rm", { id: "fs" })).status).toBe(200);
  expect(
    s.db.query("select key from local where key like '%work%' or key like '%fs%' or key like 'active:%'").all(),
  ).toEqual([]);
});

test("a login from the terminal clears the running daemon's backoff for that account", async () => {
  const home = tmp();
  const id = "codex-abcd1234";
  const { s, serve } = testDaemon({ s: new Store(join(home, "agentgate.db")) });
  s.put("account", id, { id, provider: "codex", label: "codex" });
  cool(s, id, "login", s.now() + 3600_000);
  // Stands in for the official `codex login`: it leaves a login in the folder CODEX_HOME names.
  const bin = tmp();
  const login = { tokens: { access_token: "access", refresh_token: "refresh", account_id: "abcd1234" } };
  writeFileSync(join(bin, "codex"), `#!/bin/sh\necho '${JSON.stringify(login)}' > "$CODEX_HOME/auth.json"\n`);
  chmodSync(join(bin, "codex"), 0o755);

  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "login", "codex"], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      AGENTGATE_HOME: home,
      AGENTGATE_PORT: String(serve().port),
      AGENTGATE_DEV: "1",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  onCleanup(() => child.kill());

  expect(await child.exited).toBe(0);
  expect(await new Response(child.stdout).text()).toBe(`added ${id}\n`);
  expect(cooldowns(s, id)).toEqual([]);
});

test("tool settings made in the CLI show in the app's preview, and the app's show in the CLI's", async () => {
  const { s, op, words } = testDaemon();
  withServer(s);

  for (const w of [
    ["mcp", "tools", "fs", "cwd", "env"],
    ["mcp", "instructions", "fs", "Use cwd for paths"],
    ["mcp", "limit", "fs", "500"],
  ])
    expect((await words(...w)).body.code).toBe(0);
  const preview = await op<ControlOps["mcp test"]["result"]>("mcp test", { id: "fs" });
  expect(preview.body.tuning).toEqual({
    id: "fs",
    tools: ["cwd", "env"],
    instructions: "Use cwd for paths",
    maxResultChars: 500,
  });

  for (const [name, input] of [
    ["mcp tools", { id: "fs" }],
    ["mcp instructions", { id: "fs", instructions: "" }],
    ["mcp limit", { id: "fs", tool: "slow", chars: 0 }],
  ] as const)
    expect((await op(name, input)).status).toBe(200);
  const { lines } = (await words("mcp", "test", "fs")).body;
  expect(lines[0]).toMatch(
    /^fs: 3 tools, 0\.\d KB of definitions offered {2}\(instructions hidden, limit 500, 1 tool settings\)$/,
  );
  expect(lines.slice(1)).toEqual(["  cwd", "  slow  (limit off)", "  env"]);
});

test("the tools preview of a local command uses the connection sessions share instead of starting it again", async () => {
  const { s, ctx, op } = testDaemon();
  const starts = withServer(s);
  await ctx.gateway.shared(s.get("mcp", "fs")!); // a session connected it

  for (let i = 0; i < 2; i++) expect((await op("mcp test", { id: "fs" })).status).toBe(200);

  expect(await starts()).toBe(1);
});

test("renaming a server moves its repo mappings; an alias equal to the old name follows", () => {
  const s = new Store(":memory:");
  s.put("mcp", "posthog", newInstance({ id: "posthog", url: "https://mcp.posthog.com/mcp" }));
  s.put("project", "*", { id: "*", mcp: { posthog: "posthog" } });
  s.put("project", "o/r", { id: "o/r", mcp: { analytics: "posthog" } });
  renameInstance(s, "posthog", "posthog-lullu");
  expect(s.get("mcp", "posthog")).toBeUndefined();
  expect(s.get("mcp", "posthog-lullu")!.id).toBe("posthog-lullu");
  expect(s.get("project", "*")!.mcp).toEqual({ "posthog-lullu": "posthog-lullu" });
  expect(s.get("project", "o/r")!.mcp).toEqual({ analytics: "posthog-lullu" });
  expect(() => renameInstance(s, "posthog-lullu", "bad name")).toThrow();
});

// The single guard of "remote connections cannot run local-only actions" for operations: dropping the flag from one
// of these, or adding a local-only operation without listing it here, fails this test.
const LOOPBACK_ONLY = [
  "accounts claude-code cancel",
  "accounts claude-code finish",
  "accounts claude-code login",
  "desktop add",
  "desktop add cancel",
  "desktop capture",
  "desktop forget",
  "desktop gateway",
  "desktop use",
  "env get",
  "env setup",
  "import",
  "logins identity",
  "logins remove",
  "logins share",
  "logins signin",
  "pair",
  "project files add",
  "project files set",
  "project mirroring",
  "project scan",
  "relay key",
  "relay leave",
  "relay rotate",
  "remote enable",
  "remote regenerate",
  "remote secret",
  "t3 connect",
  "t3 pair",
  "unpair",
];

test("exactly the local-only operations are refused on the tailnet listener", async () => {
  const { op } = testDaemon();

  const local = [...controlOps.values()].filter((o) => o.loopbackOnly).map((o) => o.name);
  expect(local.toSorted()).toEqual(LOOPBACK_ONLY);
  for (const name of LOOPBACK_ONLY) expect((await op(name, {}, "tailnet")).status).toBe(403);
});

test("a plain error's message is shown, but not a system error's or another class's, whose text can name paths", () => {
  const caught = (e: Error) => {
    try {
      asUserError(() => {
        throw e;
      });
    } catch (thrown) {
      return thrown;
    }
    return undefined;
  };
  expect(caught(new Error("Infisical is not shared"))).toEqual(new UserError("Infisical is not shared"));
  const system = Object.assign(new Error("EACCES: permission denied, open '/Users/me/.claude.json'"), {
    code: "EACCES",
  });
  expect(caught(system)).toBe(system);
  const syntax = new SyntaxError("JSON Parse error in /Users/me/creds.json");
  expect(caught(syntax)).toBe(syntax);
});

test("an operation's unexpected error answers a fixed 500 and keeps its text out of the response and the log", async () => {
  controlOp({
    name: "test broken",
    summary: "fails with a secret in its message",
    input: z.object({}),
    needs: "store",
    run: () => {
      throw new Error("token sk-secret-value");
    },
  });
  onCleanup(() => controlOps.delete("test broken"));
  const logged = spyOn(console, "error").mockImplementation(() => {});
  onCleanup(() => logged.mockRestore());
  const { op } = testDaemon();

  const res = await op("test broken");

  expect(res).toEqual({ status: 500, body: { error: "request failed" } });
  expect(logged).toHaveBeenCalled();
  expect(JSON.stringify(logged.mock.calls)).not.toContain("sk-secret-value");
});

test("an empty pipe changes nothing: a failed command before it must not wipe a secret on every machine", async () => {
  const { s, call } = testDaemon();
  s.put("node", "a", { id: "a", protocol: NODE_PROTOCOL });
  s.put("shellVar", "TOKEN", { id: "TOKEN", value: "secret" });
  const terminal = async (words: string[], stdin: string) =>
    (await (await call("/api/ops-terminal", "POST", { words, stdin, cwd: "/tmp" })).json()) as {
      code: number;
      lines: string[];
    };
  for (const stdin of ["", "\n", "\r\n"]) {
    const answer = await terminal(["env", "set", "TOKEN"], stdin);
    expect(answer.code).toBe(2);
    expect(answer.lines[0]).toContain("env rm TOKEN");
    expect((await terminal(["project", "files", "set", ".env"], stdin)).lines[0]).toContain("left as it was");
  }
  expect(s.get("shellVar", "TOKEN")?.value).toBe("secret");
  expect((await terminal(["env", "set", "TOKEN"], "new\n")).code).toBe(0);
  expect(s.get("shellVar", "TOKEN")?.value).toBe("new");
});
