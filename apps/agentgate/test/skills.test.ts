import { afterEach, expect, jest, spyOn, test } from "bun:test";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
  rmSync,
  renameSync,
  unlinkSync,
  symlinkSync,
  utimesSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connectSkillRepo,
  deleteSkill,
  description,
  installSkills,
  readSkill,
  repoUrl,
  setSkillProjects,
  setSkillRepoProjects,
  SkillBackoff,
  SkillLinks,
  skillRepoSummaries,
  syncSkillRepo,
  syncSkillRepos,
  takeRepoSkill,
  updateSkill,
  updateSkills,
  writeSkillMd,
  skillRevision,
  skillSummaries,
  type FetchedSkill,
} from "../src/skills.ts";
import { readRepoSkills, type RepoFetch, type RepoFetcher } from "../src/skill-import.ts";
import { antigravityMcp } from "../src/setup.ts";
import { globalSkillDirs } from "../src/skill-links.ts";
import { ConfigurationConflict, MAX_SKILL } from "@agentgate/protocol";
import { importBackup, Store } from "../src/store.ts";

const md = (name: string, text = "Do it.") => `---\nname: ${name}\ndescription: ${name} helps.\n---\n${text}\n`;
const fetched = (id: string, text?: string): FetchedSkill => ({
  id,
  description: `${id} helps.`,
  files: [
    { path: "SKILL.md", data: Buffer.from(md(id, text)).toString("base64") },
    { path: "scripts/run.sh", data: Buffer.from("echo hi").toString("base64"), executable: true },
  ],
});
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
  if (r.exitCode) throw new Error(r.stderr.toString());
};
const link = (path: string) =>
  lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(path) : undefined;

const fixtures: { dir: string; s: Store; links: SkillLinks }[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.links.close();
    f.s.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agentgate-skills-test-")));
  const s = new Store(":memory:");
  s.setLocal("node", "a");
  const root = join(dir, "store"),
    global = join(dir, "claude-skills"),
    primary = join(dir, "home-claude-skills");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "init");
  git(repo, "worktree", "add", "-q", join(dir, "wt1"));
  const links = new SkillLinks(s, root, () => [
    [global, true],
    [primary, false],
  ]);
  fixtures.push({ dir, s, links });
  return { dir, s, root, global, primary, repo, links };
}

test("a clash is settled by keeping what is there or by moving it to a backup and linking ours", () => {
  const { dir, s, root, global, repo, links } = setup();
  try {
    installSkills(s, "owner/pack", [fetched("alpha"), fetched("beta")]);
    setSkillProjects(s, "alpha", ["*"]);
    setSkillProjects(s, "beta", ["owner/repo"]);
    // The user's own copy of alpha, and a beta the repository commits.
    mkdirSync(join(global, "alpha"), { recursive: true });
    writeFileSync(join(global, "alpha", "SKILL.md"), md("alpha", "Mine."));
    mkdirSync(join(repo, ".agents", "skills", "beta"), { recursive: true });
    writeFileSync(join(repo, ".agents", "skills", "beta", "SKILL.md"), md("beta"));
    git(repo, "add", ".agents");
    links.register(repo, "owner/repo");
    const mine = join(global, "alpha"),
      tracked = join(repo, ".agents", "skills", "beta");
    expect(links.conflicts().sort()).toEqual([mine, tracked].sort());
    expect(() => links.resolveConflict(join(global, "other"), "keep")).toThrow(/not a skill that clashes/);

    // Keep: nothing moves, and it is reported as kept instead of as a clash.
    links.resolveConflict(mine, "keep");
    expect(links.conflicts()).toEqual([tracked]);
    expect(links.kept()).toEqual([mine]);
    expect(readFileSync(join(mine, "SKILL.md"), "utf8")).toContain("Mine.");

    // Changing one's mind: the kept copy moves to a backup and ours is linked.
    const backup = links.resolveConflict(mine, "agentgate")!;
    expect(link(mine)).toBe(join(root, "alpha"));
    expect(readFileSync(join(backup, "SKILL.md"), "utf8")).toContain("Mine.");
    expect(backup.startsWith(join(dir, "skill-backups"))).toBe(true);
    expect(links.kept()).toEqual([]);

    // A folder the repository tracks is never moved.
    expect(() => links.resolveConflict(tracked, "agentgate")).toThrow(/part of its repository/);
    expect(existsSync(join(tracked, "SKILL.md"))).toBe(true);

    // A kept folder that is removed is forgotten, and ours is placed there.
    links.resolveConflict(tracked, "keep");
    expect(links.kept()).toEqual([tracked]);
    rmSync(tracked, { recursive: true });
    links.sync();
    expect(links.kept()).toEqual([]);
    expect(link(tracked)).toBeUndefined();
    expect(realpathSync(join(tracked, "SKILL.md"))).toBe(join(tracked, "SKILL.md"));
    expect(readFileSync(join(tracked, "SKILL.md"), "utf8")).toContain("beta helps");
  } finally {
    links.close();
  }
});

test("readSkill reads files, the exec bit and the frontmatter description, and refuses symlinks and oversized files", () => {
  const { dir } = setup();
  const src = join(dir, "src");
  mkdirSync(join(src, "scripts"), { recursive: true });
  writeFileSync(join(src, "SKILL.md"), md("demo"));
  writeFileSync(join(src, "scripts", "run.sh"), "echo", { mode: 0o755 });
  const skill = readSkill(src);
  expect(skill.description).toBe("demo helps.");
  expect(skill.files.map((f) => [f.path, !!f.executable]).sort()).toEqual([
    ["SKILL.md", false],
    ["scripts/run.sh", true],
  ]);
  expect(description("no frontmatter")).toBe("");

  symlinkSync("SKILL.md", join(src, "alias"));
  expect(() => readSkill(src)).toThrow(/symlinks/);
  unlinkSync(join(src, "alias"));
  writeFileSync(join(src, "large"), Buffer.alloc(MAX_SKILL));
  expect(() => readSkill(src)).toThrow(/encoded/);
});

test("T3 can discover and Antigravity can read global skills without following per-skill symlinks", async () => {
  const { dir, s, root } = setup();
  const primary = join(dir, "gemini/config");
  const t3Antigravity = join(dir, "providers");
  const profile = join(t3Antigravity, "instance/config");
  const dirs = { antigravity: join(primary, "mcp_config.json"), t3Antigravity };
  const shared = join(primary, "skills");
  const skills = join(profile, "skills");
  mkdirSync(join(shared, "mine"), { recursive: true });
  writeFileSync(join(shared, "mine/SKILL.md"), "My own skill");
  mkdirSync(profile, { recursive: true });
  symlinkSync(shared, skills);
  symlinkSync(join(root, "alpha"), join(shared, "alpha"));
  const links = new SkillLinks(s, root, () =>
    globalSkillDirs(primary, t3Antigravity).filter(([folder, , instructions]) =>
      (folder ?? instructions)?.startsWith(dir),
    ),
  );
  try {
    installSkills(s, "owner/pack", [fetched("alpha"), fetched("beta"), fetched("mine")]);
    setSkillProjects(s, "alpha", ["*"]);
    setSkillProjects(s, "mine", ["*"]);
    setSkillProjects(s, "beta", ["owner/repo"]);
    await antigravityMcp(true, dirs);
    links.sync();
    expect(realpathSync(join(skills, "alpha/SKILL.md"))).toBe(join(shared, "alpha/SKILL.md"));
    expect(lstatSync(join(skills, "alpha/scripts/run.sh")).mode & 0o111).toBeTruthy();
    expect(existsSync(join(skills, "beta"))).toBe(false);
    expect(links.conflicts()).toEqual([join(shared, "mine")]);
    // A user copied the folder and gave it their own name, including our original revision marker.
    cpSync(join(shared, "alpha"), join(shared, "personal"), { recursive: true });
    writeFileSync(join(shared, "personal/SKILL.md"), "Personal");
    installSkills(s, "owner/pack", [fetched("alpha", "Changed.")]);
    links.sync();
    expect(readFileSync(join(skills, "alpha/SKILL.md"), "utf8")).toContain("Changed.");
    setSkillProjects(s, "alpha", []);
    setSkillProjects(s, "beta", ["*"]);
    links.sync();
    expect(existsSync(join(skills, "alpha"))).toBe(false);
    // T3 can be the only routed client on a machine where the standalone CLI hasn't run.
    await antigravityMcp(false, { antigravity: dirs.antigravity });
    links.sync();
    expect(existsSync(join(skills, "beta/SKILL.md"))).toBe(true);
    await antigravityMcp(false, dirs);
    links.sync();
    expect(existsSync(join(skills, "beta"))).toBe(false);
    expect(readFileSync(join(skills, "mine/SKILL.md"), "utf8")).toBe("My own skill");
    expect(readFileSync(join(shared, "personal/SKILL.md"), "utf8")).toBe("Personal");
    expect(link(skills)).toBe(shared);
  } finally {
    links.close();
  }
});

test("links follow project assignments, never touch foreign entries, and reach worktrees", () => {
  const { dir, s, root, global, primary, repo, links } = setup();
  try {
    installSkills(s, "owner/pack", [fetched("alpha"), fetched("beta")]);
    expect(() => installSkills(s, "other/pack", [fetched("alpha")])).toThrow(/already exists/);
    setSkillProjects(s, "alpha", ["owner/repo"]);
    setSkillProjects(s, "beta", ["*"]);
    // Something the user put there themselves, under a name we want.
    mkdirSync(join(repo, ".agents", "skills", "alpha"), { recursive: true });
    expect(links.register(join(dir, "wt1"), "owner/repo")).toBe(repo);

    expect(readFileSync(join(root, "alpha", "SKILL.md"), "utf8")).toContain("alpha helps");
    expect(lstatSync(join(root, "alpha", "scripts", "run.sh")).mode & 0o111).toBeTruthy();
    expect(link(join(global, "beta"))).toBe(join(root, "beta"));
    expect(existsSync(join(primary, "beta"))).toBe(false); // primary is off
    expect(link(join(repo, ".claude", "skills", "alpha"))).toBe(join(root, "alpha"));
    expect(link(join(repo, ".agents", "skills", "alpha"))).toBeUndefined(); // foreign folder kept
    expect(links.conflicts()).toEqual([join(repo, ".agents", "skills", "alpha")]);
    const wtSkill = join(dir, "wt1", ".agents", "skills", "alpha");
    expect(link(wtSkill)).toBeUndefined();
    expect(realpathSync(join(wtSkill, "SKILL.md"))).toBe(join(wtSkill, "SKILL.md"));
    expect(readFileSync(join(wtSkill, "SKILL.md"), "utf8")).toContain("alpha helps");
    expect(lstatSync(join(wtSkill, "scripts", "run.sh")).mode & 0o111).toBeTruthy();
    // Claude falls back to the main checkout from a worktree without .claude/skills: do not create one.
    expect(existsSync(join(dir, "wt1", ".claude"))).toBe(false);
    expect(link(join(repo, ".claude", "skills", "beta"))).toBeUndefined(); // already global
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toContain("/.agents/skills/alpha");
    const status = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: join(dir, "wt1") }).stdout.toString();
    expect(status).toBe("");

    installSkills(s, "owner/pack", [fetched("alpha", "Changed.")]);
    links.sync();
    expect(readFileSync(join(root, "alpha", "SKILL.md"), "utf8")).toContain("Changed.");
    expect(readFileSync(join(wtSkill, "SKILL.md"), "utf8")).toContain("Changed.");
    expect(existsSync(join(root, "alpha", "scripts", "run.sh"))).toBe(true);

    setSkillProjects(s, "alpha", []);
    links.sync();
    expect(existsSync(join(repo, ".claude", "skills", "alpha"))).toBe(false);
    expect(existsSync(join(dir, "wt1", ".agents", "skills", "alpha"))).toBe(false);
    expect(existsSync(join(repo, ".agents", "skills", "alpha"))).toBe(true);

    deleteSkill(s, "beta");
    links.sync();
    expect(existsSync(join(root, "beta"))).toBe(false);
    expect(lstatSync(join(global, "beta"), { throwIfNoEntry: false })).toBeUndefined();
    expect(s.get("project", "*")!.skills).toEqual([]);
  } finally {
    links.close();
  }
});

test("a worktree without our skills is left alone until its folders change, and still gets one assigned later", () => {
  const { dir, s, root, repo, links } = setup();
  installSkills(s, "owner/pack", [fetched("alpha")]);
  const folder = join(dir, "wt1", ".agents", "skills");
  mkdirSync(join(folder, "own"), { recursive: true });
  writeFileSync(join(folder, "own", "SKILL.md"), md("own"));
  const before = new Date(1_700_000_000_000);
  utimesSync(folder, before, before);
  links.register(repo, "owner/repo");

  // A link of ours that appears is taken out, as nothing is assigned here, once the folder shows a change.
  symlinkSync(join(root, "alpha"), join(folder, "alpha"));
  utimesSync(folder, before, before);
  links.sync();
  expect(existsSync(join(folder, "alpha"))).toBe(true);
  utimesSync(folder, new Date(), new Date());
  links.sync();
  expect(readdirSync(folder)).toEqual(["own"]);

  setSkillProjects(s, "alpha", ["owner/repo"]);
  links.sync();
  expect(existsSync(join(folder, "alpha", "SKILL.md"))).toBe(true);
  setSkillProjects(s, "alpha", []);
  links.sync();
  expect(readdirSync(folder)).toEqual(["own"]);
});

test("repository mirroring reaches worktrees and preserves committed links after source removal", () => {
  const { dir, s, root, repo, links } = setup();
  try {
    const commit = (msg: string) => {
      git(repo, "add", "-A");
      git(repo, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", msg);
    };
    mkdirSync(join(repo, ".claude", "skills", "claude-only"), { recursive: true });
    writeFileSync(join(repo, ".claude", "skills", "claude-only", "SKILL.md"), md("claude-only"));
    mkdirSync(join(repo, ".agents", "skills", "codex-only"), { recursive: true });
    writeFileSync(join(repo, ".agents", "skills", "codex-only", "SKILL.md"), md("codex-only"));
    // Like a repo that commits its skill folders: this beats .git/info/exclude.
    writeFileSync(
      join(repo, ".gitignore"),
      ".claude/*\n!.claude/skills/\n!.claude/skills/**\n.agents/*\n!.agents/skills/\n!.agents/skills/**\n",
    );
    commit("skills");
    const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo }).stdout.toString().trim();
    git(join(dir, "wt1"), "reset", "-q", "--hard", head);
    installSkills(s, "owner/pack", [fetched("alpha")]);
    setSkillProjects(s, "alpha", ["owner/repo"]);
    links.register(repo, "owner/repo");
    links.setMirroring(repo, true);

    for (const tree of [repo, join(dir, "wt1")]) {
      expect(link(join(tree, ".agents", "skills", "claude-only"))).toBe("../../.claude/skills/claude-only");
      expect(link(join(tree, ".claude", "skills", "codex-only"))).toBe("../../.agents/skills/codex-only");
      expect(readFileSync(join(tree, ".claude", "skills", "codex-only", "SKILL.md"), "utf8")).toContain(
        "codex-only helps",
      );
      // The worktree now has its own .claude/skills, so it gets the project links too (no fallback to main).
      expect(link(join(tree, ".claude", "skills", "alpha"))).toBe(join(root, "alpha"));
      // Mirrors are relative and meant to be committed; the links into this machine's store never show.
      expect(
        Bun.spawnSync(["git", "status", "--porcelain"], { cwd: tree })
          .stdout.toString()
          .split("\n")
          .filter(Boolean)
          .sort(),
      ).toEqual(["?? .agents/skills/claude-only", "?? .claude/skills/codex-only"]);
    }
    expect(links.repoSkills(repo)).toEqual(["claude-only", "codex-only"]);

    git(repo, "rm", "-rq", ".claude/skills/claude-only");
    commit("drop");
    links.sync();
    expect(link(join(repo, ".agents", "skills", "claude-only"))).toBe("../../.claude/skills/claude-only"); // committed mirrors belong to the repository
    expect(link(join(repo, ".claude", "skills", "codex-only"))).toBe("../../.agents/skills/codex-only");

    setSkillProjects(s, "alpha", []);
    links.sync();
    expect(existsSync(join(repo, ".claude", "skills", ".gitignore"))).toBe(false);
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).not.toContain("alpha");
  } finally {
    links.close();
  }
});

test("all bundle ingestion paths reject malformed content before committing", () => {
  const { s } = setup();
  const valid = fetched("x");
  const badFiles = [
    [{ path: "other", data: "aGk=" }],
    [{ path: "SKILL.md", data: "" }],
    [{ path: "SKILL.md", data: "not base64!" }],
    [...valid.files, { ...valid.files[0]! }],
    [...valid.files, { path: "skill.MD", data: "aGk=" }],
    [...valid.files, { path: "scripts", data: "aGk=" }],
    [...valid.files, { path: ".agentgate-rev", data: "aGk=" }],
    [...valid.files, { path: ".git/config", data: "aGk=" }],
    // Paths that would leave the skill folder.
    ...["../x", "/etc/passwd", "a/../../x", "a//b", "./x", "a\\b"].map((path) => [...valid.files, { path, data: "" }]),
  ];
  for (const files of badFiles) {
    const data = { id: "x", description: "x", files, updatedAt: 1 };
    expect(() => s.put("skill", "x", data)).toThrow();
    expect(() =>
      s.merge({
        kind: "skill",
        id: "x",
        rev: 1,
        node: "remote",
        updated_at: 1,
        deleted: 0,
        data: JSON.stringify(data),
      }),
    ).toThrow();
    expect(() =>
      importBackup(s, {
        agentgate: 3,
        records: [
          { kind: "account", id: "a", data: { id: "a", provider: "claude", label: "a" } },
          { kind: "skill", id: "x", data },
        ],
      }),
    ).toThrow();
  }
  // Over the size limit, which only the shared schema checks.
  const large = "A".repeat(MAX_SKILL / 2 + 4);
  const files = [
    { path: "SKILL.md", data: large },
    { path: "large", data: large },
  ];
  expect(() => s.put("skill", "x", { id: "x", files, updatedAt: 1 })).toThrow();
  expect(() => s.put("skill", "../x", { id: "../x", files: valid.files, updatedAt: 1 })).toThrow();
  expect(s.seq()).toBe(0);
  expect(s.get("account", "a")).toBeUndefined();
  expect(() => installSkills(s, "owner/pack", [valid, valid])).toThrow(/duplicate/);
  expect(s.seq()).toBe(0);
});

test("a skill at the size limit still fits one store record", () => {
  const { s } = setup();
  const files = [fetched("big").files[0]!, { path: "app.html", data: "A".repeat(MAX_SKILL - 1024) }];
  s.put("skill", "big", { id: "big", files, updatedAt: 1 });
  expect(s.get("skill", "big")!.size).toBeGreaterThan(2.8 * 1024 * 1024);
});

test("late updates cannot resurrect deletions, replace a recreated skill, or overwrite peer changes", async () => {
  const { s } = setup();
  for (const action of ["delete", "recreate", "peer"] as const) {
    const id = `race-${action}`;
    installSkills(s, "owner/pack", [fetched(id)]);
    const gate = Promise.withResolvers<FetchedSkill[]>();
    const updating = updateSkill(s, id, () => gate.promise);
    if (action === "delete" || action === "recreate") deleteSkill(s, id);
    if (action === "recreate") writeSkillMd(s, id, md(id, "new local edit"));
    if (action === "peer") {
      const record = s.record("skill", id)!;
      const data = { ...s.get("skill", id)!, files: fetched(id, "peer edit").files };
      s.merge({ ...record, rev: record.rev + 1, node: "peer", data: JSON.stringify(data) });
    }
    gate.resolve([fetched(id, "upstream")]);
    await expect(updating).rejects.toBeInstanceOf(ConfigurationConflict);
    if (action === "delete") expect(s.get("skill", id)).toBeUndefined();
    else
      expect(Buffer.from(s.get("skill", id)!.files[0]!.data, "base64").toString()).toContain(
        action === "peer" ? "peer edit" : "new local edit",
      );
  }
});

test("editor revisions protect existing records and creation rejects an occupied ID", () => {
  const { s } = setup();
  writeSkillMd(s, "x", md("x"), null);
  const rev = skillRevision(s, "x")!;
  expect(() => writeSkillMd(s, "x", md("x", "other"), null)).toThrow(ConfigurationConflict);
  writeSkillMd(s, "x", md("x", "new"), rev);
  expect(() => writeSkillMd(s, "x", md("x", "stale"), rev)).toThrow(ConfigurationConflict);
  expect(() => writeSkillMd(s, "x", md("wrong"))).toThrow(/name/);
  expect(() => writeSkillMd(s, "x", "---\nname: [\n---\nbody")).toThrow(/frontmatter/);
});

test("normalized unchanged installs and updates create no revisions and sizes count decoded files", async () => {
  const { s } = setup();
  const skill = fetched("x");
  skill.hash = "upstream-hash";
  installSkills(s, "owner/pack", [skill], undefined, ["Owner/Repo"]);
  const before = s.seq();
  installSkills(s, "owner/pack", [{ ...skill, files: [...skill.files].reverse() }], undefined, ["owner/repo"]);
  expect(s.seq()).toBe(before);
  expect(s.list("project").map((p) => p.id)).toEqual(["Owner/Repo"]);
  expect(await updateSkill(s, "x", async () => [{ ...skill, files: [...skill.files].reverse() }])).toBe(false);
  expect(s.seq()).toBe(before);
  expect(
    await updateSkill(s, "x", async () => [{ ...skill, files: skill.files.map((f) => ({ ...f, executable: false })) }]),
  ).toBe(true);
  // A skill with a source follows it, so it can't be edited locally.
  expect(() => writeSkillMd(s, "x", md("x", "edit"))).toThrow(ConfigurationConflict);
  writeSkillMd(s, "five", "hello");
  expect(skillSummaries(s).find((k) => k.id === "five")!.size).toBe(5);
  await expect(updateSkill(s, "five")).rejects.toThrow(/by hand/);
});

test("installed skills follow their source and report failures without stopping", async () => {
  const { s } = setup();
  installSkills(s, "owner/pack", [fetched("a"), fetched("gone")]);
  writeSkillMd(s, "mine", md("mine"));
  const results = await updateSkills(s, async () => [fetched("a", "upstream")]);
  expect(results).toEqual([
    { id: "a", outcome: "updated" },
    { id: "gone", outcome: "failed: owner/pack no longer has gone" },
  ]);
  expect(Buffer.from(s.get("skill", "a")!.files[0]!.data, "base64").toString()).toContain("upstream");
});

test("a failed publication restores the old copy and continues to healthy skills", () => {
  const { s, root, links: initial } = setup();
  initial.close();
  let fail = false;
  const links = new SkillLinks(s, root, () => [], {
    rename: (from, to) => {
      if (fail && String(from).endsWith(".tmp") && to === join(root, "alpha"))
        throw new Error("injected publication failure");
      renameSync(from, to);
    },
  });
  try {
    writeSkillMd(s, "alpha", "original");
    links.sync();
    fail = true;
    writeSkillMd(s, "alpha", "updated");
    writeSkillMd(s, "beta", "healthy");
    links.sync();
    expect(readFileSync(join(root, "alpha", "SKILL.md"), "utf8")).toBe("original");
    expect(readFileSync(join(root, "beta", "SKILL.md"), "utf8")).toBe("healthy");
    expect(links.health().errors).toHaveLength(1);
    fail = false;
    links.sync();
    expect(readFileSync(join(root, "alpha", "SKILL.md"), "utf8")).toBe("updated");
    expect(links.health().errors).toEqual([]);
  } finally {
    links.close();
  }
});

test("a copy left by an interrupted swap is rebuilt and removed, and integrity checks repair missing or changed files", () => {
  const { s, root, links } = setup();
  writeSkillMd(s, "x", "original");
  links.sync();
  const old = join(root, `x.${crypto.randomUUID()}.old`);
  renameSync(join(root, "x"), old);
  links.close();
  const restarted = new SkillLinks(s, root, () => []);
  try {
    restarted.sync();
    expect(readFileSync(join(root, "x", "SKILL.md"), "utf8")).toBe("original");
    expect(existsSync(old)).toBe(false);
    unlinkSync(join(root, "x", "SKILL.md"));
    restarted.sync();
    expect(readFileSync(join(root, "x", "SKILL.md"), "utf8")).toBe("original");
    restarted.sync();
    writeFileSync(join(root, "x", "SKILL.md"), "modified");
    utimesSync(join(root, "x", "SKILL.md"), new Date(), new Date(Date.now() + 1000));
    restarted.sync();
    expect(readFileSync(join(root, "x", "SKILL.md"), "utf8")).toBe("original");
    mkdirSync(join(root, "foreign"));
    writeFileSync(join(root, "foreign", "keep"), "owned by user");
    restarted.sync();
    expect(existsSync(join(root, "foreign", "keep"))).toBe(true);
  } finally {
    restarted.close();
  }
});

test("a failing checkout does not block another and mirroring is opt-in with ownership", () => {
  const { s, dir, repo, links } = setup();
  const other = join(dir, "other");
  mkdirSync(other);
  git(other, "init", "-q");
  installSkills(s, "owner/pack", [fetched("x")]);
  setSkillProjects(s, "x", ["owner/repo"]);
  mkdirSync(join(repo, ".claude"));
  writeFileSync(join(repo, ".claude", "skills"), "blocked");
  links.register(repo, "owner/repo", false);
  links.register(other, "owner/repo", false);
  links.sync();
  expect(realpathSync(join(other, ".agents", "skills", "x", "SKILL.md"))).toBe(
    join(other, ".agents", "skills", "x", "SKILL.md"),
  );
  expect(links.health().errors.length).toBeGreaterThan(0);
  mkdirSync(join(other, ".claude", "skills", "native"), { recursive: true });
  writeFileSync(join(other, ".claude", "skills", "native", "SKILL.md"), md("native"));
  links.sync();
  expect(link(join(other, ".agents", "skills", "native"))).toBeUndefined();
  // A user-created mirror is preserved, even if its source later disappears.
  symlinkSync("../../.claude/skills/foreign", join(other, ".agents", "skills", "foreign"));
  links.setMirroring(other, true);
  expect(link(join(other, ".agents", "skills", "native"))).toBe("../../.claude/skills/native");
  expect(link(join(other, ".agents", "skills", "foreign"))).toBe("../../.claude/skills/foreign");
  rmSync(join(other, ".claude", "skills", "native"), { recursive: true });
  links.sync();
  expect(lstatSync(join(other, ".agents", "skills", "native"), { throwIfNoEntry: false })).toBeUndefined();
});

test("worktree registrations delayed beyond 600 ms converge through bounded retries", () => {
  const { s, dir, root, repo, links: initial } = setup();
  initial.close();
  // Fire the watch event by hand: real FSEvents can arrive seconds late on a busy macOS runner, and this tests the retries.
  const events: (() => void)[] = [];
  const factory = ((path: string, callback: () => void) => {
    events.push(callback);
    return watch(path, () => {});
  }) as typeof watch;
  const links = new SkillLinks(s, root, () => [], { watch: factory });
  jest.useFakeTimers();
  try {
    installSkills(s, "owner/pack", [fetched("x")]);
    setSkillProjects(s, "x", ["owner/repo"]);
    links.register(repo, "owner/repo");
    const tree = join(dir, "slow-worktree"),
      metadata = join(repo, ".git", "worktrees", "slow");
    mkdirSync(tree);
    mkdirSync(metadata);
    let passes = 0;
    const sync = links.sync.bind(links);
    links.sync = () => {
      passes++;
      sync();
    };
    for (const event of events) event();
    // The worktree's metadata lands only after the retries at 50 and 600 ms have passed.
    jest.advanceTimersByTime(600);
    expect(passes).toBe(2);
    writeFileSync(join(metadata, "gitdir"), join(tree, ".git"));
    jest.advanceTimersByTime(1400);
    expect(realpathSync(join(tree, ".agents", "skills", "x", "SKILL.md"))).toBe(
      join(tree, ".agents", "skills", "x", "SKILL.md"),
    );
  } finally {
    jest.useRealTimers();
    links.close();
  }
});

test("watch setup failures and emitted errors are recoverable and close allocated watchers", () => {
  const { s, root, repo, links: initial } = setup();
  initial.close();
  let fail = true,
    closes = 0;
  const allocated: FSWatcher[] = [];
  const factory = ((path: string, callback: () => void) => {
    if (fail && path.endsWith("worktrees")) throw new Error("injected watch failure");
    const watcher = watch(path, callback),
      close = watcher.close.bind(watcher);
    watcher.close = () => {
      closes++;
      close();
    };
    allocated.push(watcher);
    return watcher;
  }) as typeof watch;
  const links = new SkillLinks(s, root, () => [], { watch: factory });
  try {
    writeSkillMd(s, "x", "instructions");
    setSkillProjects(s, "x", ["owner/repo"]);
    links.register(repo, "owner/repo");
    expect(allocated).toHaveLength(1);
    expect(links.health().errors).toHaveLength(1);
    fail = false;
    links.sync();
    expect(allocated).toHaveLength(2);
    expect(links.health().errors).toEqual([]);
    allocated[0]!.emit("error", new Error("watcher disconnected"));
    expect(links.health().errors[0]!.message).toContain("disconnected");
    links.sync();
    expect(allocated).toHaveLength(3);
    expect(links.health().errors).toEqual([]);
  } finally {
    links.close();
  }
  expect(closes).toBe(3);
});

test("in the git dir only a worktrees change schedules a sync, not git status rewriting index", () => {
  const { s, root, repo, links: initial } = setup();
  initial.close();
  const events = new Map<string, (event: string, name: string | null) => void>();
  const factory = ((path: string, callback: (event: string, name: string | null) => void) => {
    events.set(path, callback);
    return watch(path, () => {});
  }) as typeof watch;
  const links = new SkillLinks(s, root, () => [], { watch: factory });
  try {
    writeSkillMd(s, "x", "instructions");
    setSkillProjects(s, "x", ["owner/repo"]);
    links.register(repo, "owner/repo");
    const soon = spyOn(links, "soon");
    const gitDir = events.get(join(repo, ".git"))!;
    gitDir("change", "index");
    gitDir("rename", "index.lock");
    expect(soon).not.toHaveBeenCalled();
    gitDir("rename", "worktrees");
    expect(soon).toHaveBeenCalledTimes(1);
  } finally {
    links.close();
  }
});

test("a pass that changes nothing writes no skill health or mirror ownership", () => {
  const { s, repo, links } = setup();
  writeSkillMd(s, "x", "instructions");
  setSkillProjects(s, "x", ["owner/repo"]);
  mkdirSync(join(repo, ".claude", "skills", "native"), { recursive: true });
  writeFileSync(join(repo, ".claude", "skills", "native", "SKILL.md"), md("native"));
  links.register(repo, "owner/repo");
  links.setMirroring(repo, true);
  const writes = spyOn(s, "setLocal");
  links.sync();
  links.sync();
  expect(writes.mock.calls.map(([key]) => key)).toEqual([]);
});

test("synced repos discover top-level skills and prefer existing agent folders for duplicate names", () => {
  const { repo } = setup();
  for (const name of ["alpha", "beta"]) {
    mkdirSync(join(repo, "skills", name), { recursive: true });
    writeFileSync(join(repo, "skills", name, "SKILL.md"), md(name));
  }
  expect(
    readRepoSkills(repo)
      .skills.map((k) => k.id)
      .sort(),
  ).toEqual(["alpha", "beta"]);

  mkdirSync(join(repo, ".agents", "skills", "alpha"), { recursive: true });
  writeFileSync(join(repo, ".agents", "skills", "alpha", "SKILL.md"), md("preferred"));
  expect(readRepoSkills(repo).skills.map((k) => [k.id, k.description])).toEqual([
    ["alpha", "preferred helps."],
    ["beta", "beta helps."],
  ]);
});

test("a repository's skills are read from .claude/skills and .agents/skills, skipping mirrors and unreadable ones", () => {
  const { dir } = setup();
  const repo = join(dir, "gh");
  for (const [folder, name] of [
    [".claude", "alpha"],
    [".agents", "beta"],
    [".agents", "broken"],
  ] as const) {
    mkdirSync(join(repo, folder, "skills", name), { recursive: true });
    writeFileSync(join(repo, folder, "skills", name, "SKILL.md"), md(name));
  }
  symlinkSync("../../.claude/skills/alpha", join(repo, ".agents", "skills", "alpha"));
  symlinkSync("SKILL.md", join(repo, ".agents", "skills", "broken", "link.md"));
  mkdirSync(join(repo, ".claude", "skills", "notes"));
  const { skills, skipped } = readRepoSkills(repo);
  expect(skills.map((k) => [k.id, k.description])).toEqual([
    ["alpha", "alpha helps."],
    ["beta", "beta helps."],
  ]);
  expect(skipped).toEqual([expect.stringMatching(/^broken: .*symlinks/)]);
  mkdirSync(join(dir, "empty"));
  expect(() => readRepoSkills(join(dir, "empty"))).toThrow(/no skills/);
  // A skills folder that links outside the repository is ignored.
  const linked = join(dir, "linked");
  mkdirSync(join(dir, "outside", "secret"), { recursive: true });
  writeFileSync(join(dir, "outside", "secret", "SKILL.md"), md("secret"));
  mkdirSync(join(linked, ".agents", "skills", "beta"), { recursive: true });
  writeFileSync(join(linked, ".agents", "skills", "beta", "SKILL.md"), md("beta"));
  mkdirSync(join(linked, ".claude"));
  symlinkSync(join(dir, "outside"), join(linked, ".claude", "skills"));
  expect(readRepoSkills(linked).skills.map((k) => k.id)).toEqual(["beta"]);
  for (const ok of [
    "owner/Repo",
    "github.com/owner/repo",
    "https://github.com/owner/repo.git",
    "https://www.github.com/owner/repo/",
  ])
    expect(repoUrl(ok)).toBe("https://github.com/owner/repo");
  for (const bad of ["https://user:token@github.com/o/r", "https://gitlab.com/o/r", "o/r/tree/main", "o/..", "-x"])
    expect(() => repoUrl(bad)).toThrow(/public GitHub/);
});

test("a connected repository installs, links, updates and removes its skills, and disconnecting cleans up", async () => {
  const { s } = setup();
  const url = "https://github.com/owner/pack";
  let next: RepoFetch | null = null,
    since: (string | undefined)[] = [];
  const fetch: RepoFetcher = async (_, known) => {
    since.push(known);
    return next;
  };
  await expect(
    connectSkillRepo(s, url, ["*"], async () => {
      throw new Error("owner/pack was not found or is not public");
    }),
  ).rejects.toThrow(/not public/);
  expect(skillRepoSummaries(s)).toEqual([]);

  writeSkillMd(s, "gamma", md("gamma"));
  next = { commit: "c1", skills: [fetched("alpha"), fetched("beta"), fetched("gamma")], skipped: [] };
  await connectSkillRepo(s, "owner/pack", ["*"], fetch);
  expect(s.get("project", "*")!.skills.toSorted()).toEqual(["alpha", "beta"]);
  expect(s.get("skill", "alpha")!.source).toBe(url);
  expect(skillRepoSummaries(s)).toEqual([
    expect.objectContaining({
      url,
      projects: ["*"],
      skills: ["alpha", "beta"],
      commit: "c1",
      skipped: ["gamma: a skill with this name already exists"],
    }),
  ]);
  expect(() => deleteSkill(s, "alpha")).toThrow(ConfigurationConflict);

  // Unchanged HEAD: the fetcher is asked with the known commit and writes nothing.
  next = null;
  since = [];
  expect(await syncSkillRepo(s, url, fetch)).toBe(false);
  expect(since).toEqual(["c1"]);

  // The user unlinks alpha; a new commit edits alpha, adds delta and drops beta.
  setSkillProjects(s, "alpha", []);
  next = { commit: "c2", skills: [fetched("alpha", "Changed."), fetched("delta")], skipped: [] };
  expect(await syncSkillRepo(s, url, fetch)).toBe(true);
  expect(s.get("project", "*")!.skills).toEqual(["delta"]);
  expect(
    Buffer.from(s.get("skill", "alpha")!.files.find((f) => f.path === "SKILL.md")!.data, "base64").toString(),
  ).toContain("Changed.");
  expect(s.get("skill", "beta")).toBeUndefined();

  // A skill that went missing locally forces a full fetch even at the same commit.
  setSkillRepoProjects(s, url, ["owner/repo"]);
  expect(s.get("project", "*")!.skills).toEqual([]);
  expect(s.get("project", "owner/repo")!.skills.toSorted()).toEqual(["alpha", "delta"]);
  s.del("skill", "delta");
  since = [];
  next = { commit: "c2", skills: [fetched("alpha", "Changed."), fetched("delta")], skipped: [] };
  await syncSkillRepo(s, url, fetch);
  expect(since).toEqual([undefined]);
  expect(s.get("skill", "delta")).toBeDefined();

  // While its repository is connected, a skill from it is neither edited nor deleted: the next sync would undo either.
  expect(() => writeSkillMd(s, "alpha", md("alpha", "edit"))).toThrow(/can't be edited/);
  expect(() => deleteSkill(s, "alpha")).toThrow(/comes from/);

  setSkillRepoProjects(s, url, []);
  expect(skillRepoSummaries(s)).toEqual([]);
  expect(skillSummaries(s).map((k) => k.id)).toEqual(["gamma"]);
  expect(s.get("project", "owner/repo")!.skills).toEqual([]);
  await expect(syncSkillRepo(s, url, fetch)).rejects.toThrow(/not connected/);
});

test("a skipped repository skill keeps its last working files and assignments while a real deletion propagates", async () => {
  const { s, dir, links, global } = setup();
  await connectSkillRepo(s, "owner/pack", ["*"], async () => ({
    commit: "one",
    skills: [fetched("good"), fetched("broken"), fetched("gone")],
    skipped: [],
  }));
  links.sync();
  const original = skillRevision(s, "broken");
  const root = join(dir, "pack");
  for (const id of ["good", "broken"]) {
    const path = join(root, ".agents", "skills", id);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), md(id, "changed"));
  }
  symlinkSync("SKILL.md", join(root, ".agents/skills/broken/link"));
  await syncSkillRepo(s, "owner/pack", async () => ({ commit: "two", ...readRepoSkills(root) }));
  links.sync();
  expect(skillRevision(s, "broken")).toBe(original);
  expect(readFileSync(join(global, "broken/SKILL.md"), "utf8")).toContain("Do it.");
  expect(readFileSync(join(global, "good/SKILL.md"), "utf8")).toContain("changed");
  expect(s.has("skill", "gone")).toBe(false);
  expect(skillRepoSummaries(s)[0]?.skipped).toHaveLength(1);
});

test("adding another project keeps individual opt-outs in projects already using the repository", async () => {
  const { s } = setup();
  await connectSkillRepo(s, "owner/pack", ["owner/one"], async () => ({
    commit: "one",
    skills: [fetched("alpha"), fetched("beta")],
    skipped: [],
  }));
  setSkillProjects(s, "beta", []);
  setSkillRepoProjects(s, "owner/pack", ["owner/one", "owner/two"]);
  expect(s.get("project", "owner/one")?.skills).toEqual(["alpha"]);
  expect(s.get("project", "owner/two")?.skills).toEqual(["alpha", "beta"]);
});

test("a slow add cannot reconnect a skill repository removed while it was fetching", async () => {
  const { s } = setup();
  const pack = { commit: "one", skills: [fetched("alpha")], skipped: [] };
  await connectSkillRepo(s, "owner/pack", ["*"], async () => pack);
  const pending = Promise.withResolvers<RepoFetch>();
  const adding = connectSkillRepo(s, "owner/pack", ["owner/web"], () => pending.promise);
  setSkillRepoProjects(s, "owner/pack", []);
  pending.resolve(pack);
  await expect(adding).rejects.toBeInstanceOf(ConfigurationConflict);
  expect(s.has("skill", "alpha")).toBe(false);
  expect(skillRepoSummaries(s)).toEqual([]);
});

test("a late repository fetch cannot undo a peer's update, and the next sync checks the new contents", async () => {
  const { s } = setup();
  const url = "https://github.com/owner/pack";
  const pack = (commit: string) => ({ commit, skills: [fetched("alpha", commit)], skipped: [] });
  await connectSkillRepo(s, url, ["*"], async () => pack("first"));
  const pending = Promise.withResolvers<RepoFetch>();
  const syncing = syncSkillRepo(s, url, () => pending.promise);
  const peer = setup().s;
  for (const row of s.changePage(0).records) peer.merge(row);
  await syncSkillRepo(peer, url, async () => pack("latest"));
  for (const row of peer.changePage(0).records) s.merge(row);
  pending.resolve(pack("older"));
  await syncing;
  expect(s.get("skill", "alpha")).toEqual(peer.get("skill", "alpha"));
  const since: (string | undefined)[] = [];
  await syncSkillRepo(s, url, async (_, known) => {
    since.push(known);
    return pack("latest");
  });
  expect(since).toEqual([undefined]);
  expect(skillRepoSummaries(s)[0]?.commit).toBe("latest");
});

test("a repository skill skipped for a name clash can replace the other skill, and is picked up once the name is free", async () => {
  const { s } = setup();
  const url = "https://github.com/owner/pack";
  let since: (string | undefined)[] = [];
  const repo: RepoFetch = { commit: "c1", skills: [fetched("alpha"), fetched("retro"), fetched("notes")], skipped: [] };
  const fetch: RepoFetcher = async (_, known) => {
    since.push(known);
    return known === "c1" ? null : repo;
  };
  installSkills(s, "other/pack", [fetched("retro"), fetched("notes")], undefined, ["owner/app"]);
  await connectSkillRepo(s, url, ["*"], fetch);
  expect(skillRepoSummaries(s)[0]).toMatchObject({
    skills: ["alpha"],
    conflicts: ["retro", "notes"],
    skipped: ["retro: a skill with this name already exists from other/pack", expect.stringMatching(/^notes: /)],
  });

  // Taking retro moves it to the repository's projects and leaves the other clash alone.
  await takeRepoSkill(s, "owner/pack", "retro", fetch);
  expect(s.get("skill", "retro")!.source).toBe(url);
  expect(s.get("project", "*")!.skills.toSorted()).toEqual(["alpha", "retro"]);
  expect(s.get("project", "owner/app")!.skills).toEqual(["notes"]);
  expect(skillRepoSummaries(s)[0]).toMatchObject({ skills: ["alpha", "retro"], conflicts: ["notes"] });
  await expect(takeRepoSkill(s, url, "missing", fetch)).rejects.toThrow(/has no skill missing/);

  // While the name is taken, the same commit is not fetched again; once it is free, it is.
  since = [];
  await syncSkillRepo(s, url, fetch);
  expect(since).toEqual(["c1"]);
  deleteSkill(s, "notes");
  await syncSkillRepo(s, url, fetch);
  expect(since).toEqual(["c1", undefined]);
  expect(s.get("skill", "notes")!.source).toBe(url);
  expect(skillRepoSummaries(s)[0]).toMatchObject({ conflicts: [], skipped: [] });
});

test("repository summaries read the project and skill records once however many repositories are connected", async () => {
  const { s } = setup();
  for (const name of ["one", "two", "three"])
    await connectSkillRepo(s, `owner/${name}`, ["*"], async () => ({
      commit: "c1",
      skills: [fetched(name)],
      skipped: [],
    }));
  skillRepoSummaries(s); // the first read after a write also loads the changed rows, once per kind
  const query = spyOn(s.db, "query");
  const summaries = skillRepoSummaries(s);
  const recordReads = query.mock.calls.filter(([sql]) => sql.includes("from records")).length;
  query.mockRestore();
  expect(recordReads).toBe(2);
  expect(summaries.map((r) => `${r.url} ${r.projects} ${r.skills}`)).toEqual([
    "https://github.com/owner/one * one",
    "https://github.com/owner/three * three",
    "https://github.com/owner/two * two",
  ]);
});

test("background skill syncs back off a failing source and log each failure once until it changes or clears", async () => {
  const { s } = setup();
  let now = 1_000_000;
  s.now = () => now;
  setSkillRepoProjects(s, "owner/repo", ["*"]);
  installSkills(s, "owner/pack", [fetched("a")]);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const logs = spyOn(console, "log").mockImplementation(() => {});
  try {
    const backoff = new SkillBackoff(s);
    let repoError: string | undefined = "timed out",
      calls = 0;
    const fetchRepo: RepoFetcher = async () => {
      calls++;
      if (repoError) throw new Error(repoError);
      return null;
    };
    const fetchPack = async () => {
      calls++;
      throw new Error("timed out");
    };
    const round = async () => {
      await syncSkillRepos(s, fetchRepo, undefined, backoff);
      await updateSkills(s, fetchPack, undefined, backoff);
    };

    await round();
    expect(calls).toBe(2);
    expect(errors.mock.calls.map((c) => c.join(" "))).toEqual([
      "skills: https://github.com/owner/repo: timed out",
      "skills: a: failed: timed out",
    ]);
    // Still failing on the summary the app and `skills repos` show.
    expect(skillRepoSummaries(s)[0]!.error).toBe("timed out");

    await round();
    expect(calls).toBe(2); // backing off
    now += 10 * 60_000;
    await round();
    expect(calls).toBe(4);
    now += 10 * 60_000;
    await round();
    expect(calls).toBe(4); // the second wait is 20 minutes
    now += 10 * 60_000;
    await round();
    expect(calls).toBe(6);
    expect(errors).toHaveBeenCalledTimes(2); // the same failures are not logged again

    repoError = "not found";
    now += 60 * 60_000;
    await round();
    expect(errors.mock.calls.at(-1)!.join(" ")).toBe("skills: https://github.com/owner/repo: not found");
    expect(errors).toHaveBeenCalledTimes(3);

    repoError = undefined;
    now += 6 * 3600_000;
    await round();
    expect(logs.mock.calls.map((c) => c.join(" "))).toEqual(["skills: https://github.com/owner/repo: works again"]);
    expect(skillRepoSummaries(s)[0]!.error).toBeUndefined();
    repoError = "not found";
    await round();
    expect(errors).toHaveBeenCalledTimes(4); // a failure after a success is new again
  } finally {
    errors.mockRestore();
    logs.mockRestore();
  }
});

test("skill summaries follow writes, edits and deletions", () => {
  const { s } = setup();
  expect(skillSummaries(s)).toEqual([]);
  writeSkillMd(s, "alpha", md("alpha", "First version."));
  const first = skillSummaries(s)[0]!.size;
  writeSkillMd(s, "alpha", md("alpha", "Updated longer version."));
  expect(skillSummaries(s)[0]!.size).toBeGreaterThan(first);
  deleteSkill(s, "alpha");
  expect(skillSummaries(s)).toEqual([]);
});

test("group skills follow membership into a registered checkout and its worktrees, preserving other assignments", async () => {
  const { dir, s, root, repo, links } = setup();
  const id = "group:team";
  s.put("project", id, { id, members: [] });
  installSkills(s, "owner/pack", [fetched("alpha"), fetched("beta")], undefined, [id]);
  links.register(repo, "Org/App");
  const main = join(repo, ".claude", "skills", "alpha");
  const tree = join(dir, "wt1", ".agents", "skills", "alpha");
  expect(link(main)).toBeUndefined();
  s.put("project", id, { ...s.get("project", id)!, members: ["org/app"] });
  links.sync();
  expect(link(main)).toBe(join(root, "alpha"));
  expect(realpathSync(join(tree, "SKILL.md"))).toBe(join(tree, "SKILL.md"));
  setSkillProjects(s, "beta", [id, "org/app"]);
  await connectSkillRepo(s, "owner/team", [id], async () => ({
    commit: "c1",
    skills: [fetched("gamma")],
    skipped: [],
  }));
  links.sync();
  const added = join(repo, ".agents", "skills", "gamma");
  expect(realpathSync(join(added, "SKILL.md"))).toBe(join(added, "SKILL.md"));
  s.del("project", id);
  links.sync();
  expect(link(main)).toBeUndefined();
  expect(existsSync(tree)).toBe(false);
  expect(existsSync(added)).toBe(false);
  expect(link(join(repo, ".claude", "skills", "beta"))).toBe(join(root, "beta"));
});

test("project skills in .agents/skills publish as workspace-local copies, migrate old symlinks, and cooperate with linked skill dirs", () => {
  const { dir, s, root, repo, links } = setup();
  const wt = join(dir, "wt1");
  try {
    installSkills(s, "owner/pack", [fetched("alpha"), fetched("retired")]);
    setSkillProjects(s, "alpha", ["owner/repo"]);

    // Existing symlinks from earlier versions (both still-assigned and unassigned) plus a foreign link.
    mkdirSync(join(repo, ".agents", "skills"), { recursive: true });
    mkdirSync(join(wt, ".agents", "skills"), { recursive: true });
    mkdirSync(join(dir, "external"), { recursive: true });
    writeFileSync(join(dir, "external", "SKILL.md"), md("external"));
    symlinkSync(join(root, "alpha"), join(repo, ".agents", "skills", "alpha"));
    symlinkSync(join(root, "retired"), join(repo, ".agents", "skills", "retired"));
    symlinkSync(join(dir, "external"), join(repo, ".agents", "skills", "external"));
    symlinkSync(join(root, "alpha"), join(wt, ".agents", "skills", "alpha"));

    links.register(repo, "owner/repo");
    for (const tree of [repo, wt]) {
      const skillDir = join(tree, ".agents", "skills", "alpha");
      expect(link(skillDir)).toBeUndefined();
      expect(realpathSync(join(skillDir, "SKILL.md"))).toBe(join(skillDir, "SKILL.md"));
      expect(lstatSync(join(skillDir, "scripts", "run.sh")).mode & 0o111).toBeTruthy();
    }
    expect(
      Bun.spawnSync(["git", "status", "--porcelain", "--untracked-files=all"], { cwd: repo }).stdout.toString(),
    ).toBe("?? .agents/skills/external\n");
    expect(Bun.spawnSync(["git", "status", "--porcelain"], { cwd: wt }).stdout.toString()).toBe("");
    expect(lstatSync(join(repo, ".agents", "skills", "retired"), { throwIfNoEntry: false })).toBeUndefined();
    expect(link(join(repo, ".agents", "skills", "external"))).toBe(join(dir, "external"));
    expect(links.conflicts()).toEqual([]);

    // A forked copy keeps its own name and is treated as a repo skill, never deleted or mirrored back as ours.
    cpSync(join(repo, ".agents", "skills", "alpha"), join(repo, ".agents", "skills", "personal"), { recursive: true });
    writeFileSync(join(repo, ".agents", "skills", "personal", "SKILL.md"), md("personal", "Mine."));
    expect(links.repoSkills(repo)).toEqual(["external", "personal"]);
    links.setMirroring(repo, true);
    expect(link(join(repo, ".claude", "skills", "personal"))).toBe("../../.agents/skills/personal");
    expect(link(join(repo, ".claude", "skills", "alpha"))).toBe(join(root, "alpha"));

    // Repos that symlink .claude/skills -> ../.agents/skills (or the reverse) share the managed copies without clashing.
    for (const [alias, real] of [
      [".claude", ".agents"],
      [".agents", ".claude"],
    ] as const) {
      const shared = join(dir, `shared-${alias.slice(1)}`);
      mkdirSync(join(shared, real, "skills"), { recursive: true });
      mkdirSync(join(shared, alias), { recursive: true });
      symlinkSync(`../${real}/skills`, join(shared, alias, "skills"));
      git(shared, "init", "-q");
      git(shared, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "init");
      symlinkSync(join(root, "alpha"), join(shared, real, "skills", "alpha"));
      links.register(shared, "owner/repo");
      links.sync();
      expect(links.conflicts()).toEqual([]);
      expect(realpathSync(join(shared, ".agents", "skills", "alpha", "SKILL.md"))).toBe(
        join(shared, real, "skills", "alpha", "SKILL.md"),
      );
      expect(readFileSync(join(shared, ".claude", "skills", "alpha", "SKILL.md"), "utf8")).toContain("alpha helps");
    }

    setSkillProjects(s, "alpha", []);
    links.sync();
    expect(existsSync(join(repo, ".agents", "skills", "alpha"))).toBe(false);
    expect(existsSync(join(wt, ".agents", "skills", "alpha"))).toBe(false);
    expect(readFileSync(join(repo, ".agents", "skills", "personal", "SKILL.md"), "utf8")).toContain("Mine.");
    expect(link(join(repo, ".agents", "skills", "external"))).toBe(join(dir, "external"));
  } finally {
    links.close();
  }
});
