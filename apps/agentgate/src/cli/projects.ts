import { getErrorMessage } from "hanzio";
import { realpathSync } from "node:fs";
import { relative as relativePath, resolve } from "node:path";
import { FILES_ROOT, checkoutProject, fileContent, listFiles } from "../checkout-files.ts";
import { revision } from "../configuration.ts";
import { groupsFor, isProjectGroup, isRepository, projectSkills } from "@agentgate/protocol";
import { aliasesFor } from "../mcp/gateway.ts";
import { endpointUrl, showRemote } from "../remote.ts";
import { canonicalProject, projectGroups, store, type Store } from "../store.ts";
import { cliCommand, die, initialized } from "./common.ts";

/** The reads of `project` and `remote`; their changes are control operations (ops/projects.ts). */
export const commands = [
  cliCommand({
    name: "project ls",
    help: [["project ls | show <owner/repo|group:name>", "projects, and everything one is configured with"]],
    async run() {
      const s = initialized(store());
      const projects = s.list("project");
      const groups = projects.filter((p) => isProjectGroup(p.id));
      for (const p of projects) {
        const aliases = Object.entries(p.mcp)
          .map(([a, i]) => `${a}=${i}`)
          .join(" ");
        const skills = p.skills.length ? `  skills: ${p.skills.join(",")}` : "";
        const from = groupsFor(groups, p.id);
        let detail = isProjectGroup(p.id) ? `  members: ${p.members?.join(",") || "none"}` : "";
        if (from.length) detail += `  groups: ${from.map((g) => g.id).join(",")}`;
        if (isRepository(p.id) && !p.inheritDefaults) detail += "  (no global MCP servers)";
        console.log(`${p.id.padEnd(32)} ${aliases}${skills}${detail}`);
      }
    },
  }),
  cliCommand({
    name: "project show",
    help: [],
    async run(rest) {
      const s = initialized(store());
      for (const line of showProject(s, rest[0] ?? die("project show <owner/repo|group:name|*|@name>")))
        console.log(line);
    },
  }),
  cliCommand({
    name: "project files",
    help: [
      ["project files ls | cat <path>", "in a checkout: its synced gitignored files (.env.local), or one's contents"],
    ],
    async run(rest) {
      const s = initialized(store());
      const git = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { stderr: "ignore", timeout: 5000 });
      const top =
        git.exitCode === 0 ? git.stdout.toString().trim() : die("Run project files in a checkout of the repository");
      const [action, ...paths] = rest;
      // Paths are relative to where you are, stored relative to the checkout.
      const relative = paths.map((p) => relativePath(top, resolve(realpathSync(process.cwd()), p)));
      if (action === "cat" && relative.length === 1) {
        const { project } = await checkoutProject(s, top);
        return process.stdout.write(fileContent(s, FILES_ROOT, project, relative[0]!).content);
      }
      if (action === "ls" || action === undefined) {
        const list = await listFiles(s, FILES_ROOT, top);
        for (const file of list.files) {
          const saved = file.stored ? (file.machine ? "this machine only" : file.updatedAt) : "not saved";
          console.log(`${file.path.padEnd(40)} ${saved}${file.listed ? "" : "  (buncargo)"}`);
        }
        if (!list.files.length)
          console.log(`no files for ${list.project}; add one with: agentgate project files add .env.local`);
        if (list.error) console.log(`not syncing: ${list.error}`);
        return;
      }
      return die("project files add|rm <path> [...] | cat <path> | set <path> [--if-sha <sha256>] | ls");
    },
  }),
  cliCommand({
    name: "remote",
    help: [["remote ls | show @name", "virtual projects' endpoints, or one's URL and secret"]],
    subs: ["ls", "show"],
    async run([sub, ...rest]) {
      const s = initialized(store());
      if (sub === "ls" || sub === undefined) {
        for (const project of s.list("project")) {
          const remote = project.remote;
          if (!remote) continue;

          const enabled = remote.enabled ? "on " : "off";
          console.log(
            `${project.id.padEnd(24)} ${enabled} served by ${remote.servedBy.padEnd(12)} ${endpointUrl(remote)}`,
          );
        }
        return;
      }
      const id = rest[0] ?? die("remote show @name");
      try {
        const r = showRemote(s, id);
        return console.log(
          `URL:            ${r.url}\nAuthorization:  Bearer ${r.secret}\n\nThe relay can read requests and results for this endpoint; your logins stay on your machines.`,
        );
      } catch (e) {
        return die(getErrorMessage(e));
      }
    },
  }),
];

/** Everything a repository is configured with, as `project show` prints it. File names and dates only, never contents. */
export function showProject(s: Store, project: string): string[] {
  const id = canonicalProject(s, project);
  const p = s.get("project", id);
  const lines: string[] = [];
  const groups = projectGroups(s, id);
  if (p && isProjectGroup(id)) lines.push(`members          ${p.members?.join(", ") || "none"}`);
  if (groups.length) lines.push(`groups           ${groups.map((g) => g.id).join(", ")}`);
  if (p && isRepository(id)) lines.push(`defaults         ${p.inheritDefaults ? "on" : "off"} (global MCP servers)`);
  for (const [alias, inst] of Object.entries(aliasesFor(s, id)))
    lines.push(`${alias.padEnd(16)} → ${inst}${s.get("mcp", inst) ? "" : "  (missing)"}`);
  const login = s.get("login", "infisical");
  const repos = login?.id === "infisical" ? (login.repos ?? {}) : {};
  const profile = Object.entries(repos).find(([repo]) => repo.toLowerCase() === id.toLowerCase())?.[1];
  if (profile) lines.push(`infisical        ${profile}`);
  if (p?.setupScript) lines.push(`setup            ${p.setupScript}`);
  const files = (p?.files ?? []).filter((f) => !f.deleted);
  if (files.length) lines.push("files:", ...files.map((f) => `  ${f.path.padEnd(38)} ${f.updatedAt}`));
  const skills = projectSkills(p, groups);
  if (skills.length) lines.push(`skills           ${skills.join(", ")}`);
  const reposInUse = new Set([...(p?.skillRepos ?? []), ...groups.flatMap((g) => g.skillRepos)]);
  if (reposInUse.size) lines.push(`skill repos      ${[...reposInUse].join(", ")}`);
  // What `project set --if-revision` names to refuse a change made since.
  if (p) lines.push(`revision ${revision(s, "project", id)}`);
  return lines;
}
