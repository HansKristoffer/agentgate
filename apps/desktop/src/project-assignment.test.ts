import { expect, test } from "bun:test";
import { statusSchema } from "@agentgate/protocol";
import {
  assignmentChanges,
  assignmentTargets,
  coveredRepositories,
  prefixConflict,
  projectUsage,
  serverChoice,
  serverEdits,
  serverSources,
  toggleChoice,
} from "./project-assignment.ts";

const projectSchema = statusSchema.shape.projects.element;
const app = projectSchema.parse({ id: "Org/App", mcp: { local: "local" } });
const docs = projectSchema.parse({ id: "org/docs" });
const beta = projectSchema.parse({
  id: "group:beta",
  members: ["org/app", "org/docs"],
  mcp: { db: "staging" },
  skills: ["lint"],
});
const alpha = projectSchema.parse({ id: "group:alpha", members: ["org/app"], mcp: { db: "prod" } });
const defaults = projectSchema.parse({ id: "*", mcp: { db: "sandbox" } });
const endpoint = projectSchema.parse({ id: "@public" });
const projects = [app, beta, docs, alpha, defaults, endpoint];

test("a group is searchable by its members without selecting the members, and respects prefix overrides", () => {
  const servers = projectUsage(projects, "mcp");
  expect(servers.get("staging")?.direct).toEqual(["group:beta"]);
  expect(new Set(servers.get("staging")?.search)).toEqual(new Set(["group:beta", "org/docs"]));
  expect(servers.get("prod")?.search).toContain("Org/App");
  const lint = projectUsage(projects, "skills").get("lint")!;
  expect(lint.direct).toEqual(["group:beta"]);
  expect(lint.search).toContain("Org/App");
  expect(lint.search).toContain("org/docs");
  expect(lint.search).not.toContain("@public");
});

test("assignment choices put groups first and keep selections through filtering and worktree mode switches", () => {
  const opened = new Set(["group:beta", "org/docs", "@public"]);
  const selected = toggleChoice(toggleChoice(opened, "group:alpha", true), "org/docs", false);
  const choices = (worktree: boolean) => assignmentTargets(projects, opened, worktree).map((p) => p.id);
  expect(choices(false)).toEqual(["group:beta", "group:alpha", "org/docs", "Org/App", "@public"]);
  expect(choices(true)).not.toContain("@public");
  expect(choices(false).filter((id) => selected.has(id))).toEqual(["group:beta", "group:alpha", "@public"]);
  expect(assignmentChanges(opened, selected)).toEqual({ add: ["group:alpha"], remove: ["org/docs"] });
});

test("the inherited server preview follows edits, competing groups, global fallback and custom prefixes", () => {
  const sources = (ids: string[]) => {
    const chosen = new Set(ids);
    return serverSources(app, [beta, serverChoice(alpha, "prod", chosen)], defaults);
  };
  expect(sources([alpha.id])).toEqual(new Map([["prod", new Set(["group alpha"])]]));
  expect(sources([])).toEqual(new Map([["staging", new Set(["group beta"])]]));
  expect(serverSources(app, [], defaults).get("sandbox")).toEqual(new Set(["Global defaults"]));
  expect(serverSources({ ...app, mcp: { db: "mine" } }, [beta, alpha], defaults).size).toBe(0);
  // Removing the direct choice would expose alpha, even if it happens to match beta or the defaults now.
  for (const id of ["staging", "sandbox"]) {
    expect(serverSources({ ...app, mcp: { db: id } }, [beta, alpha], defaults).size).toBe(0);
  }
  expect(serverSources(app, [serverChoice(alpha, "new", new Set([alpha.id]))]).get("new")).toEqual(
    new Set(["group alpha"]),
  );
});

test("editing a project keeps all custom prefixes, detects a conflict and allows an explicit replacement", () => {
  const base = { id: beta.id, mcp: { docs: "custom", notes: "custom", other: "pending" } };
  expect(serverEdits(base, new Set(["custom", "pending"])).changes).toEqual({});
  expect(serverEdits(base, new Set(["custom", "docs"])).conflict).toEqual({ owner: "custom", prefix: "docs" });
  expect(serverEdits(base, new Set(["docs", "pending"]))).toMatchObject({
    changes: { docs: "docs", notes: null },
    mcp: { docs: "docs", other: "pending" },
  });
});

test("replacing direct selections with groups keeps custom aliases, unrelated repositories and overridden prefixes", () => {
  const many = [app, docs, beta, { ...alpha, mcp: { files: "different" } }, endpoint];
  const selected = new Set([app.id, docs.id, beta.id, endpoint.id, "*"]);
  expect(coveredRepositories(many, selected)).toEqual([app.id, docs.id]);
  expect(coveredRepositories(many, selected, "files")).toEqual([docs.id]);
  expect(
    coveredRepositories([...many, projectSchema.parse({ id: "org/third" })], new Set([beta.id, "org/third"])),
  ).toEqual([]);
  expect(coveredRepositories([beta, { ...docs, mcp: { files: "files", alt: "files" } }], selected, "files")).toEqual(
    [],
  );
  expect(coveredRepositories(many, selected, "staging")).toEqual([]);
  expect(coveredRepositories(many, new Set([app.id, docs.id, "*"]), "files")).toEqual([]);
});

test("the picker flags occupied prefixes on global defaults and groups, and only considers own mappings", () => {
  expect(prefixConflict(defaults, "db")).toContain("sandbox");
  expect(prefixConflict(alpha, "db")).toContain("prod");
  expect(prefixConflict(alpha, "prod")).toBeUndefined();
  expect(prefixConflict(alpha, "constructor")).toBeUndefined();
  expect(serverSources(app, [], { id: "*", mcp: { constructor: "docs" } }).get("docs")).toEqual(
    new Set(["Global defaults"]),
  );
});
