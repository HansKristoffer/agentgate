import { afterAll, afterEach, expect, test } from "bun:test";
import type { SkillPreviewResponse } from "@agentgate/protocol";
import { join } from "node:path";
import { SkillImports, type FetchedSkill } from "../src/skill-import.ts";
import { setSkillRepoProjects, skillRepoSummaries } from "../src/skills.ts";
import { Store } from "../src/store.ts";
import { cleanup, cli, testDaemon } from "./fixtures/daemon.ts";
import { removeTmp, tmp } from "./fixtures/tmp.ts";

afterAll(removeTmp);
afterEach(cleanup);

const REPO = "https://github.com/owner/skills";
const audited = (text: string): FetchedSkill[] => [
  {
    id: "x",
    description: "does x",
    files: [{ path: "SKILL.md", data: Buffer.from(text).toString("base64") }],
    security: { socket: "2 alerts", details: "https://skills.sh/owner/pack/x" },
  },
];

/** A daemon whose skill previews come from `imports` instead of `npx skills`. */
const daemon = (imports = new SkillImports(async () => audited("v1"))) => testDaemon({ options: { imports } });

/** The CLI from this checkout, initialized, with no terminal to answer it. */
async function addSkill(port: number, ...words: string[]) {
  const home = tmp();
  const s = new Store(join(home, "agentgate.db"));
  s.setLocal("node", "a");
  s.close();
  return cli(home, port, "skills", "add", ...words);
}

test("skills add in the CLI shows the app's preview with its audit, and installs only once agreed to", async () => {
  const { s, op, serve } = daemon();
  const { port } = serve();
  const preview = (await op<SkillPreviewResponse>("skills preview", { source: "owner/pack" })).body;
  expect(preview.skills[0]!.security).toEqual({ socket: "2 alerts", details: "https://skills.sh/owner/pack/x" });

  const unanswered = await addSkill(port, "owner/pack", "--project", "owner/repo");
  expect(unanswered.code).toBe(1);
  expect(unanswered.out).toContain("security: socket: 2 alerts (https://skills.sh/owner/pack/x)");
  expect(unanswered.err).toContain("--yes");
  expect(s.get("skill", "x")).toBeUndefined();

  const agreed = await addSkill(port, "owner/pack", "--project", "owner/repo", "--yes");
  expect(agreed.code).toBe(0);
  expect(agreed.out).toContain("security: socket: 2 alerts");
  expect(agreed.out).toContain("installed x");
  expect(s.get("skill", "x")?.source).toBe("owner/pack");
  expect(s.get("project", "owner/repo")?.skills).toEqual(["x"]);
});

test("an install uses the reviewed preview, and an expired one is never fetched again", async () => {
  let fetches = 0,
    now = 0;
  const { s, op } = daemon(
    new SkillImports(
      async () => audited(`version-${++fetches}`),
      () => now,
    ),
  );
  const { token } = (await op<SkillPreviewResponse>("skills preview", { source: "owner/pack" })).body;

  expect((await op("skills add", { token, ids: ["x"] })).status).toBe(200);
  expect(Buffer.from(s.get("skill", "x")!.files[0]!.data, "base64").toString()).toBe("version-1");
  now = 10 * 60_000;
  expect((await op("skills add", { token, ids: ["x"] })).status).toBe(409);
  expect(fetches).toBe(1);

  const other = (await op<SkillPreviewResponse>("skills preview", { source: "other/pack" })).body;
  expect(other.skills[0]!.conflict).toContain("owner/pack");
  expect((await op("skills add", { token: other.token, ids: ["x"] })).status).toBe(409);
});

test("an edit opened before a newer save is refused, and a new skill cannot replace one", async () => {
  const { s, op } = daemon();
  expect((await op("skills new", { id: "x", skillMd: "first" })).status).toBe(200);
  const opened = s.record("skill", "x")!;
  const revision = JSON.stringify([opened.rev, opened.node, opened.updated_at]);

  expect((await op("skills new", { id: "x", skillMd: "again" })).body).toEqual({
    error: "x already exists; use skills edit",
  });
  expect((await op("skills edit", { id: "x", skillMd: "newer", revision })).status).toBe(200);
  expect((await op("skills edit", { id: "x", skillMd: "stale", revision })).status).toBe(409);
  expect(Buffer.from(s.get("skill", "x")!.files[0]!.data, "base64").toString()).toBe("newer");
});

test("the app moves a repository's skills by what it changed, and only disconnecting empties its projects", async () => {
  const { s, op } = daemon();
  setSkillRepoProjects(s, REPO, ["owner/a"]);
  // Another machine adds owner/b after the app's form opened with only owner/a.
  setSkillRepoProjects(s, REPO, ["owner/a", "owner/b"]);

  const moved = await op("skills repo projects", { url: REPO, change: { add: ["owner/c"], remove: ["owner/a"] } });
  expect(moved.body).toEqual({ projects: ["owner/b", "owner/c"] });

  const emptied = await op("skills repo projects", { url: REPO, change: { projects: [] } });
  expect(emptied.status).toBe(400);
  expect(skillRepoSummaries(s).map((r) => r.url)).toEqual([REPO]);

  expect((await op("skills repo rm", { url: REPO })).status).toBe(200);
  expect(skillRepoSummaries(s)).toEqual([]);
});
