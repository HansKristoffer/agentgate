import { getErrorMessage } from "hanzio";
import { realpathSync } from "node:fs";
import { relative as relativePath, resolve } from "node:path";
import { FILES_ROOT, checkoutProject, fileContent, listFiles } from "../checkout-files.ts";
import { revision } from "../configuration.ts";
import { isVirtual } from "@agentgate/protocol";
import { aliasesFor, canonicalProject } from "../mcp/gateway.ts";
import { endpointUrl, showRemote } from "../remote.ts";
import { store, type Store } from "../store.ts";
import { die, initialized, showHelp, type Run } from "./common.ts";

/** The reads of `project` and `remote`; their changes are control operations (ops/projects.ts). */
export const run: Run = async (cmd, [sub, ...rest]) => {
  const s = initialized(store());
  if (cmd === "remote") {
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
    if (sub !== "show") return showHelp();
    const id = rest[0] ?? die("remote show @name");
    try {
      const r = showRemote(s, id);
      return console.log(
        `URL:            ${r.url}\nAuthorization:  Bearer ${r.secret}\n\nThe relay can read requests and results for this endpoint; your logins stay on your machines.`,
      );
    } catch (e) {
      return die(getErrorMessage(e));
    }
  }

  if (sub === "ls") {
    for (const p of s.list("project")) {
      const aliases = Object.entries(p.mcp)
        .map(([a, i]) => `${a}=${i}`)
        .join(" ");
      const skills = p.skills.length ? `  skills: ${p.skills.join(",")}` : "";
      const defaults = p.id !== "*" && !p.inheritDefaults ? "  (no * defaults)" : "";
      console.log(`${p.id.padEnd(32)} ${aliases}${skills}${defaults}`);
    }
    return;
  }
  if (sub === "files") {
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
  }
  if (sub === "show") {
    for (const line of showProject(s, rest[0] ?? die("project show <owner/repo>"))) console.log(line);
    return;
  }
  return showHelp();
};

/** Everything a repository is configured with, as `project show` prints it. File names and dates only, never contents. */
export function showProject(s: Store, project: string): string[] {
  const id = canonicalProject(s, project);
  const p = s.get("project", id);
  const lines: string[] = [];
  if (p && id !== "*" && !isVirtual(id))
    lines.push(`defaults         ${p.inheritDefaults ? "on" : "off"} (* servers and skills)`);
  for (const [alias, inst] of Object.entries(aliasesFor(s, id)))
    lines.push(`${alias.padEnd(16)} → ${inst}${s.get("mcp", inst) ? "" : "  (missing)"}`);
  const login = s.get("login", "infisical");
  const repos = login?.id === "infisical" ? (login.repos ?? {}) : {};
  const profile = Object.entries(repos).find(([repo]) => repo.toLowerCase() === id.toLowerCase())?.[1];
  if (profile) lines.push(`infisical        ${profile}`);
  if (p?.setupScript) lines.push(`setup            ${p.setupScript}`);
  const files = (p?.files ?? []).filter((f) => !f.deleted);
  if (files.length) lines.push("files:", ...files.map((f) => `  ${f.path.padEnd(38)} ${f.updatedAt}`));
  if (p?.skills.length) lines.push(`skills           ${p.skills.join(", ")}`);
  if (p?.skillRepos.length) lines.push(`skill repos      ${p.skillRepos.join(", ")}`);
  // What `project set --if-revision` names to refuse a change made since.
  if (p) lines.push(`revision ${revision(s, "project", id)}`);
  return lines;
}
