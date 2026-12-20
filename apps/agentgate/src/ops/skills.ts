import {
  assignmentIdSchema,
  ConfigurationConflict,
  MAX_AGENTS_MD,
  projectChangeSchema,
  skillIdSchema,
  type SkillPreviewResponse,
} from "@agentgate/protocol";
import { truncate } from "hanzio";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { agentsMd, setAgentsMd } from "../agents-md.ts";
import type { Ctx } from "../daemon.ts";
import { SkillImports } from "../skill-import.ts";
import {
  changeSkillProjects,
  changeSkillRepoProjects,
  connectSkillRepo,
  deleteSkill,
  installSkills,
  repoUrl,
  setSkillRepoProjects,
  skillPreview,
  skillRepoSummaries,
  skillRevision,
  syncSkillRepo,
  takeRepoSkill,
  updateSkill,
  updateSkills,
  writeSkillMd,
} from "../skills.ts";
import type { Store } from "../store.ts";
import { agentsMdPath } from "../skill-links.ts";
import { asUserError, controlOp, parseWords, plainOr, projectWords, shownError, UserError } from "./registry.ts";
import { expandHome } from "../files.ts";

/** The skills family's control operations. None is loopback-only: the app manages a paired server's skills too. */

const sourceSchema = z.string().trim().min(1).max(2048);
const repoSchema = z.string().trim().min(1).max(512);
const skillMdSchema = z.string().max(1024 * 1024);

/** A path the CLI was given, from the folder it ran in. */
const absolute = (path: string, cwd = process.cwd()) => resolve(cwd, expandHome(path));
/** A source that looks like a folder is read on this machine, so it is made absolute where the CLI ran. */
export const sourceFrom = (source: string, cwd?: string) =>
  /^(\.{1,2}(\/|$)|~(\/|$)|\/)/.test(source) ? absolute(source, cwd) : source;

const readFile = (file: string | undefined, cwd: string | undefined) => {
  if (!file) throw new UserError("--file SKILL.md is required");
  try {
    return readFileSync(absolute(file, cwd), "utf8");
  } catch {
    throw new UserError(`Could not read ${file}`);
  }
};

// The CLI's own process previews and installs in one run when no daemon answers, so it keeps its previews here.
let ownImports: SkillImports | undefined;
const importsOf = (daemon: Ctx | undefined) => daemon?.imports ?? (ownImports ??= new SkillImports());

const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KB`);
/** The preview the app shows before installing, as lines: each skill, what it clashes with, and its audit. */
export function previewLines(preview: SkillPreviewResponse) {
  return preview.skills.flatMap((k) => {
    const { details, ...audit } = k.security ?? {};
    const findings = Object.entries(audit).map(([key, value]) => `${key}: ${value}`);
    return [
      `${k.id}${k.conflict ? `  ${k.conflict}` : k.installed ? "  installed; this updates it" : ""}`,
      ...(k.description ? [`  ${truncate(k.description, 180)}`] : []),
      `  ${k.files} ${k.files === 1 ? "file" : "files"}, ${size(k.size)}`,
      `  security: ${findings.join(", ") || "no audit for this source"}${details ? ` (${details})` : ""}`,
    ];
  });
}

const outcomes = (results: { name: string; outcome: string }[]) =>
  results.length ? results.map((r) => `${r.name}: ${r.outcome}`) : ["Nothing to update"];
const outcome = (changed: boolean) => (changed ? "updated" : "up to date");

async function syncRepos(s: Store, urls: string[], signal: AbortSignal | undefined) {
  const results: { name: string; outcome: string }[] = [];
  for (const url of urls) {
    const result = await syncSkillRepo(s, url, undefined, signal).then(
      outcome,
      (error) => `failed: ${shownError(error) || "the sync failed"}`,
    );
    results.push({ name: url, outcome: result });
  }
  return results;
}

controlOp({
  name: "skills preview",
  summary: "fetch a source and show what it would install, with the skills.sh security audit",
  input: z.object({ source: sourceSchema, skill: z.string().min(1).max(256).optional() }).strict(),
  needs: "store",
  run: async ({ source, skill }, { s, daemon }) =>
    skillPreview(s, await importsOf(daemon).preview(source, skill, daemon?.abort.signal)),
  terminal: {
    usage: "skills preview <owner/repo|url|folder> [--skill <name>]",
    parse(args, _stdin, cwd) {
      const { values, positionals } = parseWords(args, { skill: { type: "string" } });
      const [source, ...extra] = positionals;
      if (!source || extra.length) throw new UserError();
      return { input: { source: sourceFrom(source, cwd), skill: values.skill } };
    },
    print: previewLines,
  },
});

// The CLI's `skills add` previews, asks, and then installs through this (cli/skills.ts).
controlOp({
  name: "skills add",
  summary: "install skills from a preview",
  input: z
    .object({
      token: z.string().uuid(),
      ids: z.array(skillIdSchema).min(1).max(100),
      projects: z.array(assignmentIdSchema).max(5000).default([]),
    })
    .strict(),
  needs: "store",
  run({ token, ids, projects }, { s, daemon }) {
    const artifact = importsOf(daemon).get(token);
    return { installed: installSkills(s, artifact.source, artifact.skills, ids, projects) };
  },
});

const writeWords = (args: string[], cwd: string | undefined, create = false) => {
  const { values, positionals } = parseWords(args, {
    file: { type: "string" },
    ...(create && { project: { type: "string", multiple: true } as const }),
  });
  const [id, ...extra] = positionals;
  if (!id || extra.length) throw new UserError();
  return { id, skillMd: readFile(values.file, cwd), ...(values.project && { projects: values.project }) };
};

controlOp({
  name: "skills new",
  summary: "write a skill by hand",
  input: z
    .object({ id: skillIdSchema, skillMd: skillMdSchema, projects: z.array(assignmentIdSchema).max(5000).optional() })
    .strict(),
  needs: "store",
  run({ id, skillMd, projects }, { s }) {
    return s.transaction(() => {
      if (s.get("skill", id)) throw new UserError(`${id} already exists; use skills edit`);
      writeSkillMd(s, id, skillMd, null);
      if (projects?.length) changeSkillProjects(s, id, { add: projects, remove: [] });
      return null;
    });
  },
  terminal: {
    usage: "skills new <name> --file SKILL.md [--project <owner/repo|group:name|*> ...]",
    parse: (args, _stdin, cwd) => ({ input: writeWords(args, cwd, true) }),
    print: (_, { input }) =>
      input.projects?.length
        ? [`saved ${input.id} in ${input.projects.join(", ")}`]
        : [`saved ${input.id}. Link it with agentgate skills projects ${input.id} <owner/repo|group:name|*>`],
  },
});

controlOp({
  name: "skills edit",
  summary: "replace a hand-written skill's SKILL.md",
  input: z.object({ id: skillIdSchema, skillMd: skillMdSchema, revision: z.string().max(1024).optional() }).strict(),
  needs: "store",
  run: ({ id, skillMd, revision }, { s }) =>
    s.transaction(() => {
      const current = skillRevision(s, id);
      if (current === null) throw new UserError(`No skill ${id}; use skills new`);
      writeSkillMd(s, id, skillMd, revision ?? current);
      return null;
    }),
  terminal: {
    usage: "skills edit <name> --file SKILL.md",
    parse: (args, _stdin, cwd) => ({ input: writeWords(args, cwd) }),
    print: (_, { input }) => [`saved ${input.id}`],
  },
});

controlOp({
  name: "skills rm",
  summary: "delete a skill from every machine",
  input: z.object({ id: z.string().min(1).max(256) }).strict(),
  needs: "store",
  run({ id }, { s }) {
    if (!s.get("skill", id)) throw new UserError(`No skill ${id}`);
    deleteSkill(s, id);
    return null;
  },
  terminal: {
    usage: "skills rm <name>",
    parse(args) {
      const [id, ...extra] = args;
      if (!id || extra.length) throw new UserError();
      return { input: { id } };
    },
    print: (_, { input }) => [`deleted ${input.id}`],
  },
});

const usedIn = (what: string, projects: string[]) =>
  projects.length ? `${what} used in ${projects.join(", ")}` : `${what} not linked to any project`;

controlOp({
  name: "skills projects",
  summary: "replace a skill's assignments or change individual ones (* = every session)",
  input: z.object({ id: z.string().min(1).max(256), change: projectChangeSchema }).strict(),
  needs: "store",
  run({ id, change }, { s }) {
    changeSkillProjects(s, id, change);
    return {
      projects: s
        .list("project")
        .filter((p) => p.skills.includes(id))
        .map((p) => p.id),
    };
  },
  terminal: {
    usage: "skills projects <name> [<owner/repo|group:name|*> ...] | [--add <project> ...] [--remove <project> ...]",
    parse(args) {
      const { name, change } = projectWords(args);
      return { input: { id: name, change } };
    },
    print: ({ projects }, { input }) => [usedIn(`${input.id} is`, projects)],
  },
});

controlOp({
  name: "skills update",
  summary: "fetch a skill's source again; with no name, every skill and connected repository",
  input: z.object({ id: z.string().min(1).max(256).optional() }).strict(),
  needs: "store",
  async run({ id }, { s, daemon }) {
    const signal = daemon?.abort.signal;
    if (id) return [{ name: id, outcome: outcome(await updateSkill(s, id, undefined, signal)) }];
    const skills = (await updateSkills(s, undefined, signal)).map((r) => ({ name: r.id, outcome: r.outcome }));
    const repos = await syncRepos(
      s,
      skillRepoSummaries(s).map((r) => r.url),
      signal,
    );
    return [...skills, ...repos];
  },
  terminal: {
    usage: "skills update [<name>]",
    parse(args) {
      const [id, ...extra] = args;
      if (extra.length) throw new UserError();
      return { input: { id } };
    },
    print: outcomes,
  },
});

controlOp({
  name: "skills repo add",
  summary: "sync skills from .claude/skills/, .agents/skills/ and skills/ in a public repository",
  input: z.object({ url: repoSchema, projects: z.array(assignmentIdSchema).max(5000) }).strict(),
  needs: "store",
  async run({ url, projects }, { s, daemon }) {
    const connected = await connectSkillRepo(s, url, projects, undefined, daemon?.abort.signal);
    return skillRepoSummaries(s).find((r) => r.url === connected)!;
  },
  terminal: {
    usage: "skills repo add <github-url> --project <owner/repo|group:name|*> ...",
    parse(args) {
      const { values, positionals } = parseWords(args, { project: { type: "string", multiple: true } });
      const [url, ...extra] = positionals;
      if (!url || extra.length) throw new UserError();
      if (!values.project?.length) {
        throw new UserError(
          "Choose where its skills go with --project '*' for every session, --project group:name or --project owner/repo",
        );
      }
      return { input: { url, projects: values.project } };
    },
    print: (r) => [
      `connected ${r.url}: ${r.skills.join(", ") || "no skills installed"}`,
      ...r.skipped.map((reason) => `skipped: ${reason}`),
      ...r.conflicts.map((id) => `to use its ${id}: agentgate skills repo use ${r.url} ${id}`),
    ],
  },
});

controlOp({
  name: "skills repo sync",
  summary: "check connected repositories for new commits now",
  input: z.object({ url: repoSchema.optional() }).strict(),
  needs: "store",
  async run({ url }, { s, daemon }) {
    if (!url) {
      const urls = skillRepoSummaries(s).map((r) => r.url);
      return syncRepos(s, urls, daemon?.abort.signal);
    }

    const repo = repoUrl(url);
    return [{ name: repo, outcome: outcome(await syncSkillRepo(s, repo, undefined, daemon?.abort.signal)) }];
  },
  terminal: {
    usage: "skills repo sync [<url>]",
    parse(args) {
      const [url, ...extra] = args;
      if (extra.length) throw new UserError();
      return { input: { url } };
    },
    print: outcomes,
  },
});

controlOp({
  name: "skills repo projects",
  summary: "where a connected repository's skills are linked; disconnecting is skills repo rm",
  input: z.object({ url: repoSchema, change: projectChangeSchema }).strict(),
  needs: "store",
  run({ url, change }, { s }) {
    return { projects: changeSkillRepoProjects(s, url, change) };
  },
  terminal: {
    usage: "skills repo projects <url> <owner/repo|group:name|*> ... | [--add <project> ...] [--remove <project> ...]",
    parse(args) {
      const { name, change } = projectWords(args);
      if ("projects" in change && !change.projects.length) throw new UserError();
      return { input: { url: name, change } };
    },
    print: ({ projects }, { input }) => [usedIn(`${repoUrl(input.url)}'s skills are`, projects)],
  },
});

controlOp({
  name: "skills repo rm",
  summary: "disconnect a repository; its skills are removed from every machine",
  input: z.object({ url: repoSchema }).strict(),
  needs: "store",
  run({ url }, { s }) {
    setSkillRepoProjects(s, url, []);
    return null;
  },
  terminal: {
    usage: "skills repo rm <url>",
    parse(args) {
      const [url, ...extra] = args;
      if (!url || extra.length) throw new UserError();
      return { input: { url } };
    },
    print: (_, { input }) => [`disconnected ${repoUrl(input.url)}; its skills were removed`],
  },
});

controlOp({
  name: "skills repo use",
  summary: "replace a skill another source installed under the same name with this repository's copy",
  input: z.object({ url: repoSchema, id: skillIdSchema }).strict(),
  needs: "store",
  async run({ url, id }, { s, daemon }) {
    const repo = await takeRepoSkill(s, url, id, undefined, daemon?.abort.signal);
    return skillRepoSummaries(s).find((r) => r.url === repo)!;
  },
  terminal: {
    usage: "skills repo use <url> <name>",
    parse(args) {
      const [url, id, ...extra] = args;
      if (!url || !id || extra.length) throw new UserError();
      return { input: { url, id } };
    },
    print: (r, { input }) => [`${input.id} now comes from ${r.url}`],
  },
});

controlOp({
  name: "skills resolve",
  summary: "link Agentgate's copy where a skill folder clashes (the old one moves to a backup), or keep that one",
  input: z.object({ path: z.string().min(1).max(4096), use: z.enum(["agentgate", "keep"]) }).strict(),
  needs: "daemon",
  run({ path, use }, { daemon }) {
    if (!daemon) throw new UserError("agentgate is not running");
    return { backup: daemon.skills.resolveConflict(path, use) };
  },
  terminal: {
    usage: "skills resolve <path> agentgate|keep",
    parse(args, _stdin, cwd) {
      const [path, use, ...extra] = args;
      if (!path || (use !== "agentgate" && use !== "keep") || extra.length) throw new UserError();
      return { input: { path: absolute(path, cwd), use } };
    },
    print: ({ backup }, { input }) => [
      backup ? `Linked Agentgate's copy; the old one is in ${backup}` : `Kept ${input.path}; Agentgate leaves it alone`,
    ],
  },
});

controlOp({
  name: "agents-md",
  summary: "show the AGENTS.md every Claude Code and Codex session reads, and the file to edit it in",
  input: z.object({}).strict(),
  needs: "store",
  run: (_, { s }) => ({ text: agentsMd(s), path: agentsMdPath() }),
  terminal: {
    usage: "agents-md",
    parse(args) {
      if (args.length) throw new UserError();
      return { input: {} };
    },
    print: ({ text, path }) => [
      `${path}  (saving it in any editor updates every machine)`,
      "",
      ...(text ? text.replace(/\n$/, "").split("\n") : ["(empty)"]),
    ],
  },
});

controlOp({
  name: "agents-md set",
  summary: "replace the global AGENTS.md on every machine; an empty file removes it",
  input: z.object({ text: z.string().max(MAX_AGENTS_MD), revision: z.string().max(1024).optional() }).strict(),
  needs: "store",
  run({ text, revision }, { s }) {
    asUserError(() => setAgentsMd(s, text, revision), plainOr(ConfigurationConflict));
    return null;
  },
  terminal: {
    usage: "agents-md set --file AGENTS.md",
    parse(args, _stdin, cwd) {
      const { values, positionals } = parseWords(args, { file: { type: "string" } });
      if (positionals.length || !values.file) throw new UserError();
      return { input: { text: readFile(values.file, cwd) } };
    },
    print: (_, { input }) => [
      input.text.trim() ? "Saved; every machine uses it in new sessions" : "Removed the global AGENTS.md",
    ],
  },
});
