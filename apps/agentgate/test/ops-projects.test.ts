import { afterAll, afterEach, expect, test } from "bun:test";
import { ConfigurationConflict } from "@agentgate/protocol";
import { join } from "node:path";
import { revision } from "../src/configuration.ts";
import { newInstance } from "../src/mcp/templates.ts";
import { parseRemote } from "../src/git.ts";
import { Store } from "../src/store.ts";
import { cleanup, cli, closedPort, testDaemon } from "./fixtures/daemon.ts";
import { removeTmp, repos, tmp } from "./fixtures/git.ts";

afterAll(removeTmp);
afterEach(cleanup);

const STALE = new ConfigurationConflict().message;

test("the headless CLI shows group assignments from either side without printing local command arguments", async () => {
  const home = tmp();
  const s = new Store(join(home, "agentgate.db"));
  s.setLocal("node", "a");
  s.close();
  const run = (...args: string[]) => cli(home, closedPort(), ...args);
  expect((await run("project", "group", "create", "team", "Org/App")).code).toBe(0);
  expect(
    (await run("mcp", "add", "books", "--command", "books --private-argument", "--project", "group:team")).code,
  ).toBe(0);
  const servers = await run("mcp", "ls");
  expect(servers.out).not.toContain("--private-argument");
  expect(servers.out).toContain("Local command");
  expect(servers.out).toContain("group:team");
  const projects = await run("project", "ls");
  expect(projects.out).toMatch(/Org\/App +groups: group:team/);
  expect(projects.out).toMatch(/group:team +books=books +members: Org\/App/);
  const change = (...args: string[]) => run("mcp", "projects", "books", ...args);
  expect((await change("--add", "Org/App")).out).toContain("group:team");
  const moved = await change("--remove", "group:team", "--add", "Org/Docs");
  expect(moved.out).toContain("Org/App");
  expect(moved.out).toContain("Org/Docs");
  expect(moved.out).not.toContain("group:team");
  expect((await change("group:team")).out.trim()).toBe("books is used in group:team");
});

test("project scan lists a folder's repositories and registers their checkouts, from the CLI and the app", async () => {
  const { ctx, op, words } = testDaemon();
  const r = repos("a");
  const project = parseRemote(r.url)!;

  expect((await words("project", "scan", r.root)).body).toEqual({
    code: 0,
    lines: [`${project.padEnd(40)} ${r.a}`, `${project.padEnd(40)} ${join(r.root, "seed")}`],
  });
  expect(ctx.skills.checkouts()).toEqual({ [r.a]: project, [join(r.root, "seed")]: project });

  const scanned = await op("project scan", { dir: r.root });
  expect(scanned.body).toEqual({
    repos: [
      { repo: project, path: r.a },
      { repo: project, path: join(r.root, "seed") },
    ],
  });
});

test("project mirroring turns skill sharing on and off in every checkout of a repository here", async () => {
  const { ctx, op, words } = testDaemon();
  const r = repos("a", "b");
  const project = parseRemote(r.url)!;
  ctx.skills.register(r.a, project, false);
  ctx.skills.register(r.b, project, false);

  expect((await words("project", "mirroring", project, "on")).body.code).toBe(0);
  expect([ctx.skills.mirroring(r.a), ctx.skills.mirroring(r.b)]).toEqual([true, true]);

  expect((await op("project mirroring", { project, on: false })).status).toBe(200);
  expect([ctx.skills.mirroring(r.a), ctx.skills.mirroring(r.b)]).toEqual([false, false]);

  const missing = await op("project mirroring", { project: "other/repo", on: true });
  expect(missing.status).toBe(400);
  expect(missing.body).toEqual({ error: expect.stringContaining("No checkout of other/repo on this machine") });
});

test("project tools lists the tools a project offers, totals their definitions and names the large ones", async () => {
  const { s, op, words } = testDaemon();
  const fixture = (id: string, ...args: string[]) =>
    newInstance({ id, command: process.execPath, args: [join(import.meta.dir, "fixtures/mcp.ts"), ...args] });
  s.put("mcp", "fixture", { ...fixture("fixture"), tools: ["cwd", "env"] });
  s.put("mcp", "local", newInstance({ id: "local", command: "local-mcp", mode: "perSession" }));
  s.put("project", "owner/repo", { id: "owner/repo", mcp: { fx: "fixture", local: "local" }, inheritDefaults: false });

  expect((await op("project tools", { id: "owner/repo" })).body).toEqual([
    { name: "fx__cwd", chars: expect.any(Number) },
    { name: "fx__env", chars: expect.any(Number) },
    { name: "local__*", description: "Starts inside each session's worktree" },
  ]);
  const listed = (await words("project", "tools", "owner/repo")).body;
  expect(listed.code).toBe(0);
  expect(listed.lines.map((line) => line.split(" ")[0])).toEqual(["fx__cwd", "fx__env", "local__*", "", "2"]);

  s.put("mcp", "large", fixture("large", "--large=env"));
  s.put("project", "owner/repo", { id: "owner/repo", mcp: { fx: "large" }, inheritDefaults: false });
  const summary = (await words("project", "tools", "owner/repo")).body.lines.slice(-3);
  expect(summary[0]).toMatch(/^3 tools, 10 KB of definitions$/);
  expect(summary[1]).toStartWith("Large definitions");
  expect(summary[2]).toMatch(/^ {2}fx__env +10 KB$/);
});

test("a project save naming a stale revision is refused the same way from the app and the CLI", async () => {
  const { s, op, serve } = testDaemon();
  const { port } = serve();
  s.put("mcp", "docs", newInstance({ id: "docs", url: "https://docs.example/mcp" }));
  s.put("project", "owner/repo", { id: "owner/repo" });
  const opened = revision(s, "project", "owner/repo");
  s.put("project", "owner/repo", { id: "owner/repo", skills: [], inheritDefaults: false });

  const app = await op("project set", { id: "owner/repo", mcp: { docs: "docs" }, revision: opened });
  expect(app).toEqual({ status: 400, body: { error: STALE } });
  const viaDaemon = await cli(tmp(), port, "project", "set", "owner/repo", "docs=docs", "--if-revision", opened);
  expect([viaDaemon.code, viaDaemon.err.trim()]).toEqual([1, STALE]);
  expect(s.get("project", "owner/repo")!.mcp).toEqual({});

  const home = tmp();
  const own = new Store(join(home, "agentgate.db"));
  own.setLocal("node", "a");
  own.put("mcp", "docs", newInstance({ id: "docs", url: "https://docs.example/mcp" }));
  own.put("project", "owner/repo", { id: "owner/repo", inheritDefaults: false });
  own.close();
  const inProcess = await cli(home, closedPort(), "project", "set", "owner/repo", "docs=docs", "--if-revision", opened);
  expect([inProcess.code, inProcess.err.trim()]).toEqual([1, STALE]);
});

test("editing assignments while a peer is still sending the catalog preserves references but cannot add missing ones", async () => {
  const { s, op } = testDaemon();
  const id = "org/app";
  s.put("project", id, { id, mcp: { old: "pending" }, skills: ["first"] });
  await op("skills new", { id: "second", skillMd: "Second" });
  await op("mcp add", { name: "docs", command: "docs" });
  expect((await op("project set", { id, mcp: { docs: "docs" }, skills: ["first", "second"] })).status).toBe(200);
  expect(s.get("project", id)).toMatchObject({ mcp: { old: "pending", docs: "docs" }, skills: ["first", "second"] });
  expect((await op("project set", { id, mcp: { more: "pending" } })).status).toBe(400);
  expect((await op("project set", { id, skills: ["never-installed"] })).status).toBe(400);
});

test("project set changes only the tool prefixes it names; an empty server or a null removes one", async () => {
  const { s, op, words } = testDaemon();
  for (const id of ["a", "b", "c"]) s.put("mcp", id, newInstance({ id, url: `https://${id}.example/mcp` }));
  s.put("project", "owner/repo", { id: "owner/repo", mcp: { a: "a", b: "b" } });

  expect((await words("project", "set", "owner/repo", "b=", "c=c")).body.code).toBe(0);
  expect(s.get("project", "owner/repo")!.mcp).toEqual({ a: "a", c: "c" });
  // As the app's form sends it: a prefix it dropped is named with null, and a custom prefix stays.
  expect((await op("project set", { id: "owner/repo", mcp: { a: "a", custom: "b", c: null } })).status).toBe(200);
  expect(s.get("project", "owner/repo")!.mcp).toEqual({ a: "a", custom: "b" });
});
