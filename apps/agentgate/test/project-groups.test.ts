import { afterEach, expect, test } from "bun:test";
import { projectIdSchema } from "@agentgate/protocol";
import { showProject } from "../src/cli/projects.ts";
import { revision } from "../src/configuration.ts";
import { aliasesFor } from "../src/mcp/gateway.ts";
import { newInstance } from "../src/mcp/templates.ts";
import { exportBackup, importBackup, NODE_PROTOCOL, Store } from "../src/store.ts";
import { cleanup, testDaemon } from "./fixtures/daemon.ts";

afterEach(cleanup);

function setup() {
  const d = testDaemon();
  d.s.put("node", "a", { id: "a", protocol: NODE_PROTOCOL });
  d.s.put("mcp", "docs", newInstance({ id: "docs", url: "https://docs.example/mcp" }));
  return d;
}

test("a new server and a hand-written skill can go straight to a group and individual repositories", async () => {
  const { s, op, words } = setup();
  await words("project", "group", "create", "team", "Org/Web");
  const added = await words(
    "mcp",
    "add",
    "Repo files",
    "filesystem",
    "--project",
    "group:team",
    "--project",
    "org/other",
  );
  expect(added.body.code).toBe(0);
  expect(added.body.lines.join(" ")).toContain("group:team");
  expect(added.body.lines.join(" ")).not.toContain("use it with");
  expect(
    (await op("skills new", { id: "review", skillMd: "Review.", projects: ["group:team", "org/other"] }, "tailnet"))
      .status,
  ).toBe(200);
  expect(s.get("project", "Org/Web")).toMatchObject({ mcp: {}, skills: [] });
  await words("project", "group", "add", "team", "org/api");
  for (const repo of ["org/web", "org/api", "org/other"]) {
    expect(aliasesFor(s, repo)).toEqual({ "repo-files": "repo-files" });
    expect(showProject(s, repo)).toContain("skills           review");
  }
  await words("project", "group", "remove", "team", "org/api");
  expect(aliasesFor(s, "org/api")).toEqual({});
  expect(showProject(s, "org/api").join(" ")).not.toContain("review");
});

test("a rejected assignment leaves neither the new item nor partial mappings behind", async () => {
  const { s, op } = setup();
  await op("project set", { id: "group:team", members: [], mcp: { files: "docs" } });
  const before = s.seq();
  for (const [target, reason] of [
    ["group:team", "tool prefix"],
    ["group:gone", "No project group"],
    ["@public", "worktree"],
  ] as const) {
    const result = await op("mcp add", { name: "files", target: "filesystem", projects: ["org/first", target] });
    expect(result).toEqual({ status: 400, body: { error: expect.stringContaining(reason) } });
    expect(s.has("mcp", "files")).toBe(false);
  }
  const skill = await op("skills new", { id: "review", skillMd: "Review.", projects: ["org/first", "group:gone"] });
  expect(skill).toEqual({ status: 400, body: { error: expect.stringContaining("No project group") } });
  expect(s.has("skill", "review")).toBe(false);
  expect(s.has("project", "org/first")).toBe(false);
  expect(s.get("project", "group:team")?.mcp).toEqual({ files: "docs" });
  expect(s.seq()).toBe(before);
});

test("the CLI can add and remove groups without replacing the other assignments", async () => {
  const { s, op, words } = setup();
  await words("project", "group", "create", "team", "org/site");
  await words("project", "set", "org/keep", "kb=docs");
  await op("skills new", { id: "review", skillMd: "Review.", projects: ["org/keep"] });
  for (const [family, item] of [
    ["mcp", "docs"],
    ["skills", "review"],
  ] as const) {
    const change = (...args: string[]) => words(family, "projects", item, ...args);
    expect((await change("--add", "group:team", "--add", "org/old")).body.code).toBe(0);
    expect((await change("--remove", "ORG/OLD", "--add", "org/new")).body.code).toBe(0);
    const before = s.seq();
    expect((await change("org/replace", "--add", "org/mixed")).body.code).toBe(2);
    expect((await change("--add", "Org/New", "--remove", "org/new")).body.code).toBe(2);
    expect(s.seq()).toBe(before);
  }
  expect(s.get("project", "org/keep")).toMatchObject({ mcp: { kb: "docs" }, skills: ["review"] });
  for (const id of ["group:team", "org/new"]) {
    expect(s.get("project", id)).toMatchObject({ mcp: { docs: "docs" }, skills: ["review"] });
  }
  expect(s.get("project", "org/old")).toMatchObject({ mcp: {}, skills: [] });
  expect(aliasesFor(s, "org/site")).toEqual({ docs: "docs" });
});

test("a group passes existing and later assignments to its current repositories without copying them", async () => {
  const { s, op, words } = setup();
  const id = "group:team";
  expect((await words("project", "group", "create", "team", "Org/App", "org/site")).body.code).toBe(0);
  expect((await words("mcp", "projects", "docs", id)).body.code).toBe(0);
  expect((await op("skills new", { id: "lint", skillMd: "Lint." })).status).toBe(200);
  expect((await op("skills projects", { id: "lint", change: { add: [id], remove: [] } })).body).toEqual({
    projects: [id],
  });
  expect(aliasesFor(s, "org/app")).toEqual({ docs: "docs" });
  expect(aliasesFor(s, "org/api")).toEqual({});
  expect((await words("project", "group", "add", "team", "org/app", "org/api")).body.code).toBe(0);
  expect(s.get("project", id)?.members).toEqual(["Org/App", "org/site", "org/api"]);
  expect(s.get("project", "org/api")).toMatchObject({ mcp: {}, skills: [] });
  expect(aliasesFor(s, "org/api")).toEqual({ docs: "docs" });
  expect(showProject(s, "org/api")).toContain("skills           lint");
  expect((await op("project set", { id: "org/api", skills: ["lint"] })).status).toBe(200);
  expect((await words("project", "group", "remove", "team", "ORG/API")).body.code).toBe(0);
  expect(aliasesFor(s, "org/api")).toEqual({});
  expect(showProject(s, "org/api")).toContain("skills           lint");
  expect((await op("project rm", { id: "Org/App" })).status).toBe(200);
  expect(s.get("project", id)?.members).toEqual(["org/site"]);
  expect((await op("project rm", { id })).status).toBe(200);
  expect(aliasesFor(s, "org/site")).toEqual({});
  expect(showProject(s, "org/site").join(" ")).not.toContain("lint");
  expect((await op("mcp projects", { id: "docs", projects: [id] })).status).toBe(400);
  expect((await words("skills", "projects", "lint", id)).status).toBe(400);
  expect(s.get("project", id)).toBeUndefined();
});

test("repository prefixes override groups, groups override defaults and overlap is deterministic", async () => {
  const { s, op, call } = setup();
  s.put("project", "*", { id: "*", mcp: { x: "global", all: "global" } });
  s.put("project", "org/app", { id: "org/app", mcp: { x: "mine" } });
  for (const name of ["beta", "alpha"]) {
    s.put("mcp", name, newInstance({ id: name, command: name, mode: "perSession" }));
    expect(
      (
        await op(
          "project set",
          { id: `group:${name}`, members: ["org/app"], mcp: { x: name, shared: name } },
          "tailnet",
        )
      ).status,
    ).toBe(200);
  }
  expect(aliasesFor(s, "org/app")).toEqual({ x: "mine", shared: "alpha", all: "global" });
  expect((await op("project set", { id: "org/app", mcp: { x: null }, inheritDefaults: false })).status).toBe(200);
  expect(aliasesFor(s, "org/app")).toEqual({ x: "alpha", shared: "alpha" });
  expect((await op("project rm", { id: "group:alpha" })).status).toBe(200);
  expect(aliasesFor(s, "org/app")).toEqual({ x: "beta", shared: "beta" });
  expect((await op("project tools", { id: "org/app" })).body).toEqual([
    expect.objectContaining({ name: "x__*" }),
    expect.objectContaining({ name: "shared__*" }),
  ]);
  const shim = await call("/api/shim?project=org/app");
  expect(await shim.json()).toEqual([
    expect.objectContaining({ alias: "x", instance: expect.objectContaining({ id: "beta" }) }),
    expect.objectContaining({ alias: "shared", instance: expect.objectContaining({ id: "beta" }) }),
  ]);
  expect(aliasesFor(s, "@public")).toEqual({});
  expect(aliasesFor(s, "*")).toEqual({ x: "global", all: "global" });
});

test("groups take effect before the repository syncs, but never override a repository deletion", async () => {
  const { s, words } = setup();
  const id = "group:team";
  s.put("project", id, { id, members: ["Org/App"], mcp: { docs: "docs" }, skills: ["lint"] });
  expect(aliasesFor(s, "org/app")).toEqual({ docs: "docs" });
  expect(showProject(s, "org/app")).toContain("skills           lint");
  expect(s.has("project", "Org/App")).toBe(false);
  s.put("project", "Org/App", { id: "Org/App" });
  s.del("project", "Org/App");
  expect(aliasesFor(s, "org/app")).toEqual({});
  expect(showProject(s, "org/app").join(" ")).not.toContain("lint");
  expect((await words("project", "group", "add", "team", "org/app")).body.code).toBe(0);
  expect(s.has("project", "Org/App")).toBe(true);
  expect(aliasesFor(s, "org/app")).toEqual({ docs: "docs" });
});

test("a server still syncing keeps its group prefixes until explicitly unassigned", async () => {
  const { s, op } = setup();
  const id = "group:team";
  s.put("project", id, { id, members: [], mcp: { kb: "pending", search: "pending" } });
  expect((await op("project set", { id, mcp: { docs: "docs" } })).status).toBe(200);
  expect(s.get("project", id)?.mcp).toEqual({ kb: "pending", search: "pending", docs: "docs" });
  expect((await op("project set", { id, mcp: { extra: "pending" } })).status).toBe(400);
  expect((await op("project set", { id, mcp: { kb: null, search: null } })).status).toBe(200);
  expect(s.get("project", id)?.mcp).toEqual({ docs: "docs" });
});

test("a repository can join or leave groups without rewriting someone else's changes", async () => {
  const { s, op, words } = setup();
  await op("project set", { id: "group:one", members: [], mcp: { kb: "docs" } });
  await op("project set", { id: "group:two", members: [] });
  const added = await words("project", "set", "Org/App", "--join", "one", "mine=docs");
  expect(added.body.code).toBe(0);
  expect(aliasesFor(s, "org/app")).toEqual({ mine: "docs", kb: "docs" });
  const opened = revision(s, "project", "Org/App");
  await words("project", "group", "add", "one", "org/another");
  await words("project", "group", "create", "elsewhere", "org/app");
  const edited = await op(
    "project set",
    {
      id: "org/app",
      revision: opened,
      groups: { add: ["group:two"], remove: ["group:one"] },
    },
    "tailnet",
  );
  expect(edited.status).toBe(200);
  expect(aliasesFor(s, "org/app")).toEqual({ mine: "docs" });
  expect(s.get("project", "group:one")?.members).toEqual(["org/another"]);
  expect(s.get("project", "group:two")?.members).toEqual(["Org/App"]);
  expect(s.get("project", "group:elsewhere")?.members).toEqual(["Org/App"]);
  expect((await words("project", "set", "org/app", "--leave", "two")).body.code).toBe(0);
  expect(s.get("project", "group:two")?.members).toEqual([]);
});

test("membership changes on a repository are atomic and cannot add virtual projects or recreate groups", async () => {
  const { s, op, words } = setup();
  await words("project", "group", "create", "team");
  const before = s.seq();
  for (const id of ["*", "@public", "group:other"]) {
    expect((await op("project set", { id, groups: { add: ["group:team"], remove: [] } })).status).toBe(400);
  }
  for (const groups of [
    { add: ["group:team", "group:gone"], remove: [] },
    { add: ["org/other"], remove: [] },
    { add: ["group:team"], remove: ["group:team"] },
  ]) {
    expect((await op("project set", { id: "org/app", mcp: { docs: "docs" }, groups })).status).toBe(400);
  }
  expect(s.seq()).toBe(before);
  expect(s.get("project", "group:team")?.members).toEqual([]);
  expect(s.has("project", "org/app")).toBe(false);
  expect(s.has("project", "group:gone")).toBe(false);
});

test("leaving a group cannot create a missing repository or undo a deletion", async () => {
  const { s, words } = setup();
  await words("project", "group", "create", "team", "Org/App");
  await words("project", "rm", "Org/App");
  const before = s.seq();
  for (const repo of ["org/app", "org/unknown"]) {
    expect((await words("project", "set", repo, "--leave", "team")).status).toBe(400);
    expect(s.has("project", repo)).toBe(false);
  }
  expect(s.seq()).toBe(before);
});

test("editing a group preserves a member that has not synced without creating the repository", async () => {
  const { s, op } = setup();
  const id = "group:team";
  s.put("project", id, { id, members: ["Org/Pending"] });
  s.put("project", "org/app", { id: "org/app" });
  const result = await op("project set", {
    id,
    revision: revision(s, "project", id),
    members: ["org/pending", "Org/App"],
    mcp: { kb: "docs" },
  });
  expect(result.status).toBe(200);
  expect(s.get("project", id)?.members).toEqual(["Org/Pending", "org/app"]);
  expect(s.has("project", "Org/Pending")).toBe(false);
  expect(s.has("project", "org/pending")).toBe(false);
});

test("groups can be created and edited while other machines are still on older versions", async () => {
  const { s, op, words } = setup();
  s.put("node", "old", { id: "old", protocol: 18 });
  s.put("node", "offline", { id: "offline" });
  const id = "group:team";
  expect((await op("project set", { id, members: ["org/app"], mcp: { docs: "docs" } })).status).toBe(200);
  expect(aliasesFor(s, "org/app")).toEqual({ docs: "docs" });
  expect((await words("project", "group", "add", "team", "org/site")).body.code).toBe(0);
  expect(aliasesFor(s, "org/site")).toEqual({ docs: "docs" });
  expect((await words("project", "group", "remove", "team", "org/app")).body.code).toBe(0);
  expect(aliasesFor(s, "org/app")).toEqual({});
  expect(s.get("project", id)?.members).toEqual(["org/site"]);
});

test("membership changes reject invalid targets, duplicate names and stale forms", async () => {
  const { s, op } = setup();
  const id = "group:team";
  expect(projectIdSchema.safeParse(id).success).toBe(false);
  for (const member of ["*", "@public", "group:another", "invalid"]) {
    expect((await op("project set", { id, members: [member] })).status).toBe(400);
  }
  expect((await op("project set", { id: "org/app", members: [] })).status).toBe(400);
  expect((await op("project set", { id, members: [] })).status).toBe(200);
  const opened = revision(s, "project", id);
  expect((await op("project set", { id, members: ["org/app"] })).status).toBe(400);
  expect((await op("project set", { id, revision: opened, members: ["org/app"] })).status).toBe(200);
  expect((await op("project set", { id, revision: opened, members: ["org/stale"] })).status).toBe(400);
  expect(s.has("project", "org/stale")).toBe(false);
  expect(s.get("project", id)?.members).toEqual(["org/app"]);
});

test("group membership and assignments survive backup and sync, and a tombstone beats an offline copy", async () => {
  const { s, op } = setup();
  const id = "group:team";
  expect((await op("project set", { id, members: ["org/app"], mcp: { docs: "docs" } })).status).toBe(200);
  const peer = new Store(":memory:");
  for (const r of s.changePage(0).records) peer.merge(r);
  expect(aliasesFor(peer, "org/app")).toEqual({ docs: "docs" });
  for (const secrets of [false, true]) {
    const restored = new Store(":memory:");
    importBackup(restored, exportBackup(peer, secrets));
    expect(aliasesFor(restored, "org/app")).toEqual({ docs: "docs" });
    restored.close();
  }
  const offline = peer.record("project", id)!;
  await op("project rm", { id });
  expect(peer.merge(s.record("project", id)!)).toBe(true);
  expect(s.merge(offline)).toBe(false);
  expect(aliasesFor(peer, "org/app")).toEqual({});
  peer.close();
});

test("a stale member selection and unrelated group edits leave deleted repositories alone", async () => {
  const { s, op, words } = setup();
  const id = "group:team";
  await words("project", "group", "create", "team", "org/one", "org/two");
  const opened = revision(s, "project", id);
  await op("project set", { id: "org/gone" });
  await op("project rm", { id: "org/gone" });
  const result = await op("project set", { id, revision: opened, members: ["org/one", "org/two", "org/gone"] });
  expect(result.status).toBe(400);
  expect(s.has("project", "org/gone")).toBe(false);
  expect(revision(s, "project", id)).toBe(opened);

  // A concurrent edit can win for the group while the repository deletion wins for its own record.
  const offline = s.record("project", id)!;
  await op("project rm", { id: "org/two" });
  s.merge({ ...offline, rev: offline.rev + 2 });
  expect((await words("project", "group", "remove", "team", "org/one")).body.code).toBe(0);
  expect((await words("project", "group", "add", "team", "org/new")).body.code).toBe(0);
  expect(s.has("project", "org/two")).toBe(false);
  expect(s.has("project", "org/new")).toBe(true);
});

test("redundant membership changes cannot supersede an offline group deletion", async () => {
  const { s, words, op } = setup();
  const id = "group:team";
  await words("project", "group", "create", "team", "Org/App");
  const peer = new Store(":memory:");
  for (const r of s.changePage(0).records) peer.merge(r);
  peer.del("project", id);
  const edit = { id, members: ["Org/App"], revision: revision(s, "project", id), inheritDefaults: false };
  expect((await op("project set", edit)).status).toBe(200);
  for (const [action, repo] of [
    ["add", "org/app"],
    ["remove", "org/other"],
  ] as const) {
    expect((await words("project", "group", action, "team", repo)).body.code).toBe(0);
  }
  expect(s.merge(peer.record("project", id)!)).toBe(true);
  expect(s.has("project", id)).toBe(false);
  peer.close();
});

test("a group backup restores while a paired machine is on an older version", async () => {
  const { s, words } = setup();
  await words("project", "group", "create", "team", "org/app");
  const target = testDaemon({ node: "target" });
  target.s.put("node", "target", { id: "target", protocol: NODE_PROTOCOL });
  target.s.put("node", "old", { id: "old", protocol: 18 });
  const response = await target.call("/api/backup", "POST", exportBackup(s, false));
  expect(response.status).toBe(200);
  expect(target.s.has("project", "org/app")).toBe(true);
  expect(target.s.get("project", "group:team")?.members).toEqual(["org/app"]);
});
