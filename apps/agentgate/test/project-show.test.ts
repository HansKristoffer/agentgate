import { expect, test } from "bun:test";
import { showProject } from "../src/cli/projects.ts";
import { Store } from "../src/store.ts";

test("project show lists a repository's servers, Infisical profile, setup command, file names, skills and revision", () => {
  const s = new Store(":memory:");
  s.put("project", "*", { id: "*", mcp: { docs: "context7" } });
  s.put("project", "Kanpla/kanpla", {
    id: "Kanpla/kanpla",
    mcp: { posthog: "posthog-kanpla" },
    inheritDefaults: false,
    skills: ["release-notes"],
    setupScript: "pnpm install",
    files: [
      { path: ".vercel/project.json", data: "c2VjcmV0", updatedAt: "2026-11-01T00:00:00.000Z" },
      { path: "core/.env", data: "VE9LRU49c2VjcmV0", updatedAt: "2026-11-02T00:00:00.000Z" },
      { path: "old.env", updatedAt: "2026-11-03T00:00:00.000Z", deleted: true },
    ],
  });
  s.put("login", "infisical", {
    id: "infisical",
    from: "a",
    account: "me@example.com",
    config: "{}",
    keyring: "session",
    repos: { "kanpla/kanpla": "kanpla-prod" },
  });

  const out = showProject(s, "kanpla/kanpla");
  expect(out.slice(0, -1)).toEqual([
    "defaults         off (global MCP servers)",
    "posthog          → posthog-kanpla  (missing)",
    "infisical        kanpla-prod",
    "setup            pnpm install",
    "files:",
    "  .vercel/project.json                   2026-11-01T00:00:00.000Z",
    "  core/.env                              2026-11-02T00:00:00.000Z",
    "skills           release-notes",
  ]);
  expect(out.at(-1)).toMatch(/^revision \S+$/);
  expect(out.join("\n")).not.toContain("secret");
  expect(out.join("\n")).not.toContain("c2VjcmV0");

  // `*` and virtual projects show their servers as before, without a defaults switch.
  expect(showProject(s, "*").slice(0, -1)).toEqual(["docs             → context7  (missing)"]);
  s.put("project", "@grok", { id: "@grok", mcp: { linear: "linear" } });
  expect(showProject(s, "@grok").slice(0, -1)).toEqual(["linear           → linear  (missing)"]);
  // A repository with no record of its own gets the defaults.
  expect(showProject(s, "other/repo")).toEqual(["docs             → context7  (missing)"]);
});

test("project show includes skill repositories connected through a group just once", () => {
  const s = new Store(":memory:");
  const url = "https://github.com/org/shared-skills";
  s.put("project", "org/app", { id: "org/app" });
  for (const id of ["group:one", "group:two"]) s.put("project", id, { id, members: ["Org/App"], skillRepos: [url] });
  expect(showProject(s, "org/app")).toContain(`skill repos      ${url}`);
  expect(showProject(s, "@public")).toEqual([]);
  s.close();
});
