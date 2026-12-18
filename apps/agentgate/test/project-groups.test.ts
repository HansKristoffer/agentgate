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
