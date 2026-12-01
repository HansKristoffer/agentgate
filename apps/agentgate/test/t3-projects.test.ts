import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { repos, sh, tmp, removeTmp } from "./fixtures/git.ts";
import { fakeT3 } from "./fixtures/t3.ts";
import { realpathSync } from "node:fs";
import { Handoffs } from "../src/handoff/jobs.ts";
import { syncT3Projects } from "../src/handoff/projects.ts";
import { connectT3, disconnectT3, host as t3Host, publishT3, t3State } from "../src/handoff/t3.ts";
import { SkillLinks } from "../src/skill-links.ts";
import { Store } from "../src/store.ts";
import { setSetupScript } from "../src/t3-scripts.ts";

afterAll(removeTmp);

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function node(name: string) {
  const root = tmp();
  const s = new Store(":memory:");
  s.setLocal("node", name);
  s.put("setting", "settings", { ...s.settings(), t3ProjectSync: true });
  const t3 = fakeT3({ claudeDir: join(root, "claude") });
  await connectT3(s, { url: t3.url, token: t3.pairingToken() });
  const skills = new SkillLinks(s, null);
  const h = new Handoffs(
    s,
    {
      claudeDir: join(root, "claude"),
      codexDir: join(root, "codex"),
      worktreesDir: join(root, "worktrees"),
      cloneDir: join(root, "clones"),
      tempDir: join(root, "handoffs"),
    },
    (checkouts) => {
      for (const c of checkouts) skills.register(c.path, c.project, false);
    },
  );
  cleanup.push(async () => {
    await h.close();
    t3.stop();
    s.close();
  });
  return { s, t3, h, root, skills };
}

/** What sync would carry: the project records. */
const carry = (from: Store, to: Store) => {
  for (const p of from.list("project")) to.put("project", p.id, p);
};

test("a project added in one machine's T3 Code is cloned into the other's, once", async () => {
  const r = repos("a");
  const repo = r.url.match(/github\.com\/(.+)\.git$/)![1]!;
  const a = await node("a"),
    b = await node("b");
  a.t3.addProject(r.a).title = "My repo";

  await syncT3Projects(a.h);
  expect(a.s.get("project", repo)?.t3Title).toBe("My repo");
  carry(a.s, b.s);

  await syncT3Projects(b.h);
  const dest = join(b.root, "clones", repo.split("/")[1]!);
  // HTTPS: b has no checkouts that say otherwise. T3 itself would pick SSH.
  expect(b.t3.clones).toEqual([
    expect.objectContaining({
      provider: "github",
      repository: repo,
      title: "My repo",
      destinationPath: dest,
      protocol: "https",
    }),
  ]);

  // While it clones, nothing starts a second one.
  await syncT3Projects(b.h);
  expect(b.t3.clones).toHaveLength(1);

  // Once it has arrived, removing it on b stays removed.
  sh(join(b.root, "clones"), "clone", r.url, dest);
  await syncT3Projects(b.h);
  b.t3.projects.length = 0;
  await syncT3Projects(b.h);
  expect(b.t3.clones).toHaveLength(1);
  expect(t3State(b.s).projectSyncError).toBeUndefined();
});

test("a clone of a renamed repository counts once it arrives under the new name", async () => {
  const r = repos("a");
  const a = await node("a"),
    b = await node("b");
  a.t3.addProject(r.a); // a's checkout still names the old repository
  await syncT3Projects(a.h);
  carry(a.s, b.s);

  await syncT3Projects(b.h);
  // GitHub redirects the old name, so the checkout's origin is the new one.
  const dest = String(b.t3.clones[0]!.destinationPath);
  sh(b.root, "clone", r.url, dest);
  sh(dest, "remote", "set-url", "origin", "https://github.com/test/renamed.git");
  await syncT3Projects(b.h);
  await syncT3Projects(b.h);
  expect(b.t3.clones).toHaveLength(1);
});

test("a failed clone removed in T3 Code is tried again", async () => {
  const r = repos("a");
  const a = await node("a"),
    b = await node("b");
  a.t3.addProject(r.a);
  await syncT3Projects(a.h);
  carry(a.s, b.s);

  await syncT3Projects(b.h); // the clone fails: T3 keeps the project, with no checkout
  b.t3.projects.length = 0;
  await syncT3Projects(b.h);
  expect(b.t3.clones).toHaveLength(2);
});

test("a clone T3 Code refuses for a permission is reported once, with how to fix it", async () => {
  const a = await node("a"),
    b = await node("b");
  a.t3.addProject(repos("a").a);
  a.t3.addProject(repos("a").a);
  await syncT3Projects(a.h);
  carry(a.s, b.s);
  b.t3.denyClones = true;
  const bumps: string[] = [];
  b.s.onChange = (topic) => bumps.push(topic);

  await syncT3Projects(b.h);
  expect(bumps).toContain("threads");
  bumps.length = 0;
  await syncT3Projects(b.h);
  expect(bumps).not.toContain("threads");
  expect(t3State(b.s).projectSyncError).toBe(
    "T3 Code on b has not given agentgate the source-control:write permission; pair it again: Connect T3 Code under Machines on the T3 Code page, or agentgate t3 connect on b",
  );

  b.t3.denyClones = false; // paired again
  await syncT3Projects(b.h);
  expect(b.t3.clones).toHaveLength(2);
  expect(t3State(b.s).projectSyncError).toBeUndefined();
});

test("a machine whose checkouts use SSH clones over SSH", async () => {
  const r = repos("a", "b");
  const a = await node("a"),
    b = await node("b");
  a.t3.addProject(r.a);
  await syncT3Projects(a.h);
  carry(a.s, b.s);
  const other = join(b.root, "other");
  sh(b.root, "init", other);
  sh(other, "remote", "add", "origin", "git@github.com:test/other.git");
  b.t3.addProject(other);

  await syncT3Projects(b.h);
  expect(b.t3.clones).toEqual([expect.objectContaining({ protocol: "ssh" })]);
});

test("a machine that already has a checkout of the repository gets a project for it instead of a clone", async () => {
  const r = repos("a", "b");
  const repo = r.url.match(/github\.com\/(.+)\.git$/)![1]!;
  const a = await node("a"),
    b = await node("b");
  a.t3.addProject(r.a);
  b.s.setLocal("checkouts", JSON.stringify({ [r.b]: repo }));

  await syncT3Projects(a.h);
  carry(a.s, b.s);
  await syncT3Projects(b.h);
  expect(b.t3.clones).toHaveLength(0);
  expect(b.t3.projects.map((p) => p.workspaceRoot)).toEqual([r.b]);
});

test("a round with no new T3 project starts no git process and writes nothing, and a new one is still registered", async () => {
  const r = repos("a", "b");
  const repo = r.url.match(/github\.com\/(.+)\.git$/)![1]!;
  const a = await node("a");
  a.t3.addProject(r.a);
  await syncT3Projects(a.h);

  const spawns = [spyOn(Bun, "spawn"), spyOn(Bun, "spawnSync")];
  const writes = spyOn(a.s, "setLocal");
  cleanup.push(() => [...spawns, writes].forEach((s) => s.mockRestore()));
  await syncT3Projects(a.h);
  expect(spawns.map((s) => s.mock.calls.length)).toEqual([0, 0]);
  expect(writes).not.toHaveBeenCalled();

  a.t3.addProject(r.b);
  await syncT3Projects(a.h);
  expect(a.skills.checkouts()).toEqual({ [realpathSync(r.a)]: repo, [realpathSync(r.b)]: repo });
});

test("nothing moves with the setting off, but T3 Code's checkouts still get their repo's skills", async () => {
  const r = repos("a");
  const repo = r.url.match(/github\.com\/(.+)\.git$/)![1]!;
  const a = await node("a");
  a.s.put("setting", "settings", { ...a.s.settings(), t3ProjectSync: false });
  a.t3.addProject(r.a);
  await syncT3Projects(a.h);
  expect(a.s.list("project")).toHaveLength(0);
  expect(a.skills.checkouts()).toEqual({ [realpathSync(r.a)]: repo });
});

test("a repository's setup command becomes its T3 projects' setup script, and removing it restores T3's defaults", async () => {
  const r = repos("a", "b");
  const repo = r.url.match(/github\.com\/(.+)\.git$/)![1]!;
  const a = await node("a");
  const defaults = [
    { id: "bun-install", name: "bun install", command: "bun install", icon: "build", runOnWorktreeCreate: true },
  ];
  const dev = { id: "dev", name: "Dev", command: "pnpm dev", icon: "play", runOnWorktreeCreate: false };
  // A script of the project's own that also runs when a worktree is created, as T3-worker's Kanpla project had.
  const install = {
    id: "install-2",
    name: "Install",
    command: "pnpm install",
    icon: "play",
    runOnWorktreeCreate: true,
  };
  a.t3.settings.defaultProjectScripts = defaults;
  const plain = a.t3.addProject(r.a);
  const other = a.t3.addProject(r.b);
  a.t3.settings.projectScriptOverrides = { [other.id]: [dev, install], unrelated: [dev] };
  for (const s of ["a"]) a.s.put("node", s, { id: s, protocol: 15 });
  await syncT3Projects(a.h);
  expect(a.t3.reads.get("server.getSettings") ?? 0).toBe(0);

  setSetupScript(a.s, repo, "pnpm install");
  await syncT3Projects(a.h);
  const setup = {
    id: "agentgate-setup",
    name: "Setup",
    command: "pnpm install",
    icon: "configure",
    runOnWorktreeCreate: true,
    async: false,
  };
  // The command's script is the only one that runs when T3 creates a worktree.
  const off = <T extends object>(x: T) => ({ ...x, runOnWorktreeCreate: false });
  expect(a.t3.settings.projectScriptOverrides).toEqual({
    [plain.id]: [setup, off(defaults[0]!)],
    [other.id]: [setup, dev, off(install)],
    unrelated: [dev],
  });
  // Nothing changed: nothing is written.
  const before = a.t3.reads.get("server.updateSettings");
  expect(before).toBe(1);
  await syncT3Projects(a.h);
  expect(a.t3.reads.get("server.updateSettings")).toBe(before);

  setSetupScript(a.s, repo, undefined);
  await syncT3Projects(a.h);
  expect(a.t3.settings.projectScriptOverrides).toEqual({
    [plain.id]: null,
    [other.id]: [dev, install],
    unrelated: [dev],
  });
  expect(a.s.local("t3:setupPaused")).toBeUndefined();
  expect(a.s.local("t3:setupScripts")).toBeUndefined();
});

test("a setup command waits until every machine keeps it", () => {
  const s = new Store(":memory:");
  s.put("node", "old", { id: "old", protocol: 14 });
  expect(() => setSetupScript(s, "acme/app", "pnpm install")).toThrow("Update agentgate on old first");
  s.close();
});

test("a machine reports whether its T3 Code is connected, and says nothing when it has no T3 Code", async () => {
  const a = await node("a");
  a.s.put("node", "a", { id: "a" });
  const t3 = () => a.s.get("node", "a")?.t3;
  publishT3(a.s);
  expect(t3()).toBe(true);

  const installed = spyOn(t3Host, "t3").mockReturnValue("/opt/t3/bin/t3");
  cleanup.push(() => installed.mockRestore());
  disconnectT3(a.s);
  expect(t3()).toBe(false);

  installed.mockReturnValue(undefined);
  publishT3(a.s);
  expect(t3()).toBeUndefined();
});
