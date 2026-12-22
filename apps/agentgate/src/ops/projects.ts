import {
  assignmentIdSchema,
  ConfigurationConflict,
  definitionSize,
  groupMembersSchema,
  isProjectGroup,
  isRepository,
  projectGroupIdSchema,
  LARGE_TOOL_DEFINITION,
  projectIdSchema,
  skillIdSchema,
  type ToolPreview,
} from "@agentgate/protocol";
import type { ControlOps } from "@agentgate/protocol/control";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import {
  addFileAt,
  addFiles,
  checkoutProject,
  FILES_ROOT,
  removeFiles,
  setFileContent,
  StoreBusy,
} from "../checkout-files.ts";
import { revision } from "../configuration.ts";
import type { Ctx } from "../daemon.ts";
import { aliasesFor, definitionChars, toolName } from "../mcp/gateway.ts";
import { bindInfisicalRepo } from "../logins.ts";
import { saveProject } from "../operations.ts";
import { setSetupScript } from "../t3-scripts.ts";
import { scanRepos } from "../git.ts";
import { deleteProject, disableRemote, enableRemote, regenerate, rotateSecret } from "../remote.ts";
import { runProcess } from "../runtime.ts";
import { canonicalProject, projectDeleted, projectGroups, type Store } from "../store.ts";
import { asUserError, controlOp, onOff, parseWords, plainOr, UserError } from "./registry.ts";
import { toolList } from "./servers.ts";
import { expandHome } from "../files.ts";

/** The projects family's control operations: projects, their env files and virtual projects' endpoints. */

/** The project, file and endpoint helpers throw a plain Error whose message is meant for the caller (plainMessage). The
 * projects' reads (api/projects.ts) show the same. */
export const projectErrors = plainOr(ConfigurationConflict, StoreBusy);
const shown = <T>(fn: () => T) => asUserError(fn, projectErrors);

/** A git command's output, or undefined when it fails or runs past its deadline. */
async function git(cwd: string, ...args: string[]) {
  const r = await runProcess(["git", ...args], { cwd, timeoutMs: 5000 });
  return r.ok ? r.out.trim() : undefined;
}

/** The checkout a path is in, as its real path. */
async function checkoutTop(path: string) {
  const top = await git(path, "rev-parse", "--show-toplevel");
  if (!top) throw new UserError(`${path} is not in a checkout of a repository`);
  return realpath(top);
}

const id = z.string().min(1).max(512);
const virtualId = z.string().min(1).max(80);
const filePath = z.string().min(1).max(4096);
/** Where a file command runs: in a checkout on the daemon's machine (`cwd`, as the CLI sends it), or for a project. */
const filesTarget = <T extends z.ZodRawShape>(shape: T) =>
  z.union([z.object({ project: projectIdSchema, ...shape }).strict(), z.object({ cwd: filePath, ...shape }).strict()]);
const paths = z.array(filePath).min(1).max(100);
/** The words' one value for `--<name> <value>`, and the words without it. */
function option(args: string[], name: string) {
  const at = args.indexOf(`--${name}`);
  if (at < 0) return { rest: args };
  const value = args[at + 1];
  if (!value || value.startsWith("-")) throw new UserError(`--${name} needs a value`);
  return { value, rest: args.toSpliced(at, 2) };
}
/** Only for a `needs: "daemon"` operation, which the CLI never runs in its own process. */
const needsDaemon = (daemon: Ctx | undefined) => {
  if (!daemon) throw new Error("A daemon operation ran without the daemon");
  return daemon;
};
const filesRoot = (daemon: Ctx | undefined) => {
  if (!daemon) return FILES_ROOT;
  if (!daemon.files.root) throw new UserError("Env files are off in this daemon");
  return daemon.files.root;
};

type GroupAction = "create" | "add" | "remove";

/** Only explicit additions can create repositories. A group can reach us before its members over sync. */
function groupMembers(s: Store, before: readonly string[], members: string[], action?: GroupAction) {
  const previous = new Map(before.map((id) => [id.toLowerCase(), id]));
  const result = new Map(action === "add" || action === "remove" ? previous : []);
  if (action === "remove") {
    for (const id of members) result.delete(id.toLowerCase());
    return [...result.values()];
  }
  let known: Map<string, string> | undefined;
  for (const repo of members) {
    const key = repo.toLowerCase();
    // The repository editor has already saved the canonical id. Only look up alternate spellings when needed.
    if (s.has("project", repo)) {
      result.set(key, repo);
      continue;
    }
    known ??= new Map(s.list("project").map((p) => [p.id.toLowerCase(), p.id]));
    const id = known.get(key) ?? previous.get(key) ?? repo;
    if (!known.has(key) && (action || !previous.has(key))) {
      if (!action && projectDeleted(s, repo)) {
        throw new UserError(`${repo} is no longer available. Refresh the project list and try again.`);
      }
      s.put("project", id, { id });
      known.set(key, id);
    }
    result.set(key, id);
  }
  return [...result.values()];
}

/** Changes a project, creating it when new. `mcp` names only the tool prefixes to change; null removes one. */
function setProject(s: Store, input: ControlOps["project set"]["input"], action?: GroupAction) {
  return s.transaction(() => {
    const { mcp, groups, revision: expected, ...fields } = input;
    if (groups && !isRepository(fields.id)) throw new UserError("Only repositories can join a project group");
    const current = s.get("project", canonicalProject(s, fields.id));
    if (!current && groups?.remove.length) throw new UserError(`No repository ${fields.id}`);
    if (fields.members) {
      if (!isProjectGroup(fields.id)) throw new UserError("Only project groups can have members");
      if (action === "add" || action === "remove") {
        if (!current) throw new UserError(`No project group ${fields.id}`);
      } else if (current && !expected) throw new UserError(`${fields.id} already exists`);
      fields.members = groupMembers(s, current?.members ?? [], fields.members, action);
    }
    const merged =
      mcp &&
      Object.fromEntries(
        Object.entries({ ...current?.mcp, ...mcp }).filter((e): e is [string, string] => typeof e[1] === "string"),
      );
    const saved = saveProject(s, fields.id, { ...fields, ...(merged && { mcp: merged }) }, expected);
    if (groups) {
      // Membership lives on the group. Apply only the changes the repository editor made to its latest members.
      const leaving = new Set(groups.remove);
      for (const id of new Set([...groups.add, ...groups.remove])) {
        const remove = leaving.has(id);
        if (remove && groups.add.includes(id)) throw new UserError(`Cannot both join and leave ${id}`);
        const group = s.get("project", id);
        if (!group) {
          if (remove) continue;
          throw new UserError(`No project group ${id}`);
        }
        const members = groupMembers(s, group.members ?? [], [saved.id], remove ? "remove" : "add");
        saveProject(s, id, { members });
      }
    }
    return { id: saved.id, revision: revision(s, "project", saved.id) };
  });
}

controlOp({
  name: "project set",
  summary:
    "map tool prefixes (prefix= removes one) or join and leave groups. --if-revision <r> checks for changes since show",
  input: z
    .object({
      id: assignmentIdSchema,
      members: groupMembersSchema.optional(),
      groups: z
        .object({ add: z.array(projectGroupIdSchema).max(5000), remove: z.array(projectGroupIdSchema).max(5000) })
        .strict()
        .optional(),
      mcp: z.record(z.string().max(200), z.string().max(200).nullable()).optional(),
      // Optional, so a caller that does not know skills cannot clear them.
      skills: z.array(skillIdSchema).max(5000).optional(),
      inheritDefaults: z.boolean().optional(),
      revision: z.string().length(64).optional(),
    })
    .strict(),
  needs: "store",
  async run(f, { s, daemon }) {
    const saved = await shown(() => setProject(s, f));
    daemon?.remote.reconcile();
    return saved;
  },
  terminal: {
    usage: "project set <project> [<prefix>=<server> ...] [--join <group> ...] [--leave <group> ...]",
    parse(args) {
      const { values, positionals } = parseWords(args, {
        "if-revision": { type: "string" },
        join: { type: "string", multiple: true },
        leave: { type: "string", multiple: true },
      });
      const [project, ...pairs] = positionals;
      if (!project || (!pairs.length && !values.join && !values.leave)) throw new UserError();
      const mcp: Record<string, string | null> = {};
      for (const pair of pairs) {
        const [alias, server, ...extra] = pair.split("=");
        if (!alias || server === undefined || extra.length) throw new UserError(`Not a prefix=server pair: ${pair}`);
        mcp[alias] = server || null;
      }
      const group = (name: string) => (isProjectGroup(name) ? name : `group:${name}`);
      const groups =
        values.join || values.leave
          ? { add: (values.join ?? []).map(group), remove: (values.leave ?? []).map(group) }
          : undefined;
      return { input: { id: project, mcp: pairs.length ? mcp : undefined, groups, revision: values["if-revision"] } };
    },
    print: (saved) => [`${saved.id} saved (revision ${saved.revision})`],
  },
});

controlOp({
  name: "project group",
  summary: "create a project group or add or remove repositories; assign skills and servers to group:<name>",
  input: z
    .object({
      action: z.enum(["create", "add", "remove"]),
      id: projectGroupIdSchema,
      members: groupMembersSchema,
    })
    .strict(),
  needs: "store",
  run({ action, id, members }, { s }) {
    return shown(() => setProject(s, { id, members }, action));
  },
  terminal: {
    usage: "project group create|add|remove <name> [owner/repo ...]",
    parse([action, name, ...members]) {
      if (!name || (action !== "create" && !members.length)) throw new UserError();
      return { input: { action, id: `group:${name}`, members } };
    },
    print: ({ id }) => [`${id} saved. See members with agentgate project show ${id}`],
  },
});

controlOp({
  name: "project defaults",
  summary: "whether a repository also gets the Global defaults' servers",
  input: z.object({ id: projectIdSchema, on: z.boolean() }).strict(),
  needs: "store",
  async run({ id, on }, { s, daemon }) {
    const saved = await shown(() => setProject(s, { id, inheritDefaults: on }));
    daemon?.remote.reconcile();
    return { ...saved, on };
  },
  terminal: {
    usage: "project defaults <owner/repo> on|off",
    parse([project, state, ...extra]) {
      if (!project || extra.length) throw new UserError();
      return { input: { id: project, on: onOff(state) } };
    },
    print: ({ id, on }) => [on ? `${id} gets the Global defaults' servers` : `${id} leaves out the Global defaults`],
  },
});

controlOp({
  name: "project rm",
  summary: "remove a project, and a virtual project's endpoint with it",
  input: z.object({ id }).strict(),
  needs: "store",
  run({ id }, { s, daemon }) {
    if (!s.get("project", id)) throw new UserError(`No project ${id}`);
    s.transaction(() => {
      for (const group of projectGroups(s, id)) {
        const members = group.members?.filter((m) => m.toLowerCase() !== id.toLowerCase());
        s.put("project", group.id, { ...group, members });
      }
      deleteProject(s, id);
    });
    daemon?.remote.reconcile();
    return { id };
  },
  terminal: {
    usage: "project rm <owner/repo|group:name|@name>",
    parse([project, ...extra]) {
      if (!project || extra.length) throw new UserError();
      return { input: { id: project } };
    },
    print: ({ id }) => [`removed ${id}`],
  },
});

// Local only: it links folders inside this machine's checkouts.
controlOp({
  name: "project mirroring",
  summary: "share a repository's own skills between Claude and Codex in its checkouts here",
  input: z.object({ project: projectIdSchema, on: z.boolean() }).strict(),
  needs: "daemon",
  loopbackOnly: true,
  async run({ project, on }, { s, daemon }) {
    const { skills } = needsDaemon(daemon);
    const wanted = canonicalProject(s, project).toLowerCase();
    const checkouts = Object.entries(skills.checkouts())
      .filter(([, repo]) => repo.toLowerCase() === wanted)
      .map(([path]) => path);
    if (!checkouts.length) {
      throw new UserError(`No checkout of ${project} on this machine; scan its folder or open a session in it first`);
    }

    await shown(() => {
      for (const path of checkouts) skills.setMirroring(path, on);
    });
    return { checkouts };
  },
  terminal: {
    usage: "project mirroring <owner/repo> on|off",
    parse([project, state, ...extra]) {
      if (!project || extra.length) throw new UserError();
      return { input: { project, on: onOff(state) } };
    },
    print: ({ checkouts }, { input }) => [
      `${input.on ? "Sharing" : "No longer sharing"} repository skills between Claude and Codex in:`,
      ...checkouts.map((path) => `  ${path}`),
    ],
  },
});

controlOp({
  name: "project infisical",
  summary: "bind a repository's checkouts on every machine to a shared Infisical profile",
  input: z.object({ project: projectIdSchema, profile: z.string().min(1).max(64).nullable() }).strict(),
  needs: "store",
  run({ project, profile }, { s }) {
    const id = canonicalProject(s, project);
    asUserError(() => bindInfisicalRepo(s, id, profile ?? undefined));
    return { project: id, profile };
  },
  terminal: {
    usage: "project infisical <owner/repo> <profile>|default",
    parse([project, profile, ...extra]) {
      if (!project || !profile || extra.length) throw new UserError();
      return { input: { project, profile: profile === "default" ? null : profile } };
    },
    print: ({ project, profile }) => [
      profile
        ? `${project} uses the Infisical profile ${profile} on every machine`
        : `${project} uses the Infisical CLI's default profile again`,
    ],
  },
});

controlOp({
  name: "project setup",
  summary: "set the command T3 Code runs in each new worktree of a repository, on every machine",
  input: z.object({ project: projectIdSchema, command: z.string().max(4096).nullable() }).strict(),
  needs: "store",
  run({ project, command }, { s }) {
    const id = canonicalProject(s, project);
    const trimmed = command?.trim() || null;
    asUserError(() => setSetupScript(s, id, trimmed ?? undefined));
    return { project: id, command: trimmed };
  },
  terminal: {
    usage: 'project setup <owner/repo> "<command>"|none',
    parse([project, ...words]) {
      if (!project || !words.length) throw new UserError();
      const command = words.join(" ");
      return { input: { project, command: command === "none" ? null : command } };
    },
    print: ({ project, command }) => [
      command
        ? `T3 Code runs \`${command}\` in each new worktree of ${project} on every machine`
        : `${project} has no setup command; T3 Code's own project scripts apply again`,
    ],
  },
});

controlOp({
  name: "project scan",
  summary: "find the repositories in a folder here; their checkouts get their projects' skills",
  input: z.object({ dir: filePath }).strict(),
  needs: "daemon",
  loopbackOnly: true,
  async run({ dir }, { s, daemon }) {
    const { skills } = needsDaemon(daemon);
    const folder = expandHome(dir);
    const found = await scanRepos(folder).catch(() => {
      throw new UserError(`Cannot read the folder ${folder}`);
    });
    // Registering spawns git, which finds a worktree's main checkout; a main checkout already registered for its
    // repository needs none.
    const registered = skills.checkouts();
    for (const r of found) {
      const main = r.worktree ? undefined : await realpath(r.path).catch(() => undefined);
      const known = !!main && registered[main]?.toLowerCase() === canonicalProject(s, r.repo).toLowerCase();
      if (!known) skills.register(r.path, r.repo, false);
    }
    skills.sync();
    return { repos: found.map(({ repo, path }) => ({ repo, path })) };
  },
  terminal: {
    usage: "project scan <folder>",
    parse([dir, ...extra], _stdin, cwd) {
      if (!dir || extra.length) throw new UserError();
      return { input: { dir: dir.startsWith("~") || !cwd ? dir : resolve(cwd, dir) } };
    },
    print: ({ repos }, { input }) =>
      repos.length
        ? repos.map((r) => `${r.repo.padEnd(40)} ${r.path}`)
        : [`No repositories with a GitHub origin in ${input.dir}`],
  },
});

// Through the daemon's shared connections (`toolList`), so a preview reuses what sessions already opened.
controlOp({
  name: "project tools",
  summary: "the tools a project's sessions see",
  input: z.object({ id }).strict(),
  needs: "daemon",
  async run({ id }, { s, daemon }) {
    const ctx = needsDaemon(daemon);
    const result: ToolPreview[] = [];
    for (const [alias, server] of Object.entries(aliasesFor(s, id))) {
      const inst = s.get("mcp", server);
      if (inst?.mode === "perSession") {
        result.push({ name: `${alias}__*`, description: "Starts inside each session's worktree" });
        continue;
      }
      try {
        if (!inst) throw new Error("missing server");
        for (const t of await toolList(ctx, inst)) {
          if (!inst.tools || inst.tools.includes(t.name)) {
            result.push({ name: toolName(alias, t.name), description: t.description, chars: definitionChars(t) });
          }
        }
      } catch {
        result.push({ name: `${alias}__*`, error: "Could not connect; test the server or sign in again" });
      }
    }
    return result;
  },
  terminal: {
    usage: "project tools <owner/repo|*|@name>",
    parse([project, ...extra]) {
      if (!project || extra.length) throw new UserError();
      return { input: { id: project } };
    },
    print: (tools, { input }) =>
      tools.length
        ? [
            ...tools.map((t) => `${t.name.padEnd(40)} ${t.error ?? t.description ?? ""}`.trimEnd()),
            "",
            ...definitionSummary(tools),
          ]
        : [`No tools mapped to ${input.id}`],
  },
});

/** The total size of a project's tool definitions, and the large ones, largest first. */
function definitionSummary(tools: ToolPreview[]) {
  // Per-session servers and servers that failed to connect have a row but no definition to measure.
  const measured = tools.filter((t) => t.chars !== undefined);
  const chars = measured.reduce((n, t) => n + t.chars!, 0);
  const large = measured
    .filter((t) => t.chars! > LARGE_TOOL_DEFINITION)
    .sort((a, b) => b.chars! - a.chars!)
    .map((t) => `  ${t.name.padEnd(40)} ${definitionSize(t.chars!)}`);
  return [
    `${measured.length} tools, ${definitionSize(chars)} of definitions`,
    ...(large.length
      ? [
          "Large definitions, which an agent loads in full before calling the tool (offer fewer with mcp tools):",
          ...large,
        ]
      : []),
  ];
}

/** The checkout the CLI ran a file command in, its project, and the paths it was given made relative to the checkout. */
async function inCheckout(s: Store, dir: string, files: string[]) {
  const top = await checkoutTop(dir);
  const cwd = await realpath(dir);
  const { project } = await shown(() => checkoutProject(s, top));
  return { top, project, paths: files.map((p) => relative(top, resolve(cwd, p))) };
}

/** The project a file command acts on and its paths as the project lists them. */
const filesOf = (s: Store, f: { paths: string[] } & ({ project: string } | { cwd: string })) =>
  "cwd" in f ? inCheckout(s, f.cwd, f.paths) : { project: f.project, paths: f.paths };

// Local only: it reads files from this machine's checkouts.
controlOp({
  name: "project files add",
  summary: "save gitignored files (.env.local) from a checkout here for every machine",
  // With a project, the paths are absolute: the files the app picked, each checked to be in a checkout of it.
  input: filesTarget({ paths }),
  needs: "store",
  loopbackOnly: true,
  async run(f, { s, daemon }) {
    const root = filesRoot(daemon);
    if ("cwd" in f) {
      const { top, paths } = await inCheckout(s, f.cwd, f.paths);
      return { project: await shown(() => addFiles(s, root, top, paths)) };
    }
    if (!f.paths.every((p) => isAbsolute(p))) throw new UserError("Name each file by its full path");
    let project = f.project;
    for (const file of f.paths) {
      project = await shown(() => addFileAt(s, root, f.project, file));
    }
    return { project };
  },
  terminal: {
    usage: "project files add <path> [...]",
    parse(args, _stdin, cwd) {
      if (!args.length || !cwd) throw new UserError();
      return { input: { cwd, paths: args } };
    },
    print: ({ project }) => [`saved for ${project} on every machine`],
  },
});

controlOp({
  name: "project files rm",
  summary: "stop syncing a project's files and remove them from every machine's store",
  // With a project, the paths are the ones it lists, relative to its checkouts.
  input: filesTarget({ paths }),
  needs: "store",
  async run(f, { s, daemon }) {
    const root = filesRoot(daemon);
    const { project, paths } = await filesOf(s, f);
    return { project: await shown(() => removeFiles(s, root, project, paths)) };
  },
  terminal: {
    usage: "project files rm <path> [...]",
    parse(args, _stdin, cwd) {
      if (!args.length || !cwd) throw new UserError();
      return { input: { cwd, paths: args } };
    },
    print: ({ project }) => [`removed from ${project} on every machine`],
  },
});

// Local only: a file's contents are secrets.
controlOp({
  name: "project files set",
  summary: "create a synced file or replace its contents; --if-sha <sha256> refuses a newer version than cat printed",
  input: filesTarget({ path: filePath, content: z.string().max(1024 * 1024), sha256: z.string().max(64).optional() }),
  needs: "store",
  loopbackOnly: true,
  async run(f, { s, daemon }) {
    const root = filesRoot(daemon);
    const { path, content, sha256, ...target } = f;
    const { project, paths } = await filesOf(s, { ...target, paths: [path] });
    return shown(() => setFileContent(s, root, project, paths[0]!, content, sha256));
  },
  terminal: {
    usage: "project files set <path> < new-contents",
    stdin: true,
    parse(args, stdin, cwd) {
      const { value: sha256, rest } = option(args, "if-sha");
      const [path, ...extra] = rest;
      if (!path || extra.length || !cwd) throw new UserError();
      if (stdin === undefined) throw new UserError("Pipe the new contents in");
      // Usually a command before the pipe that failed: saving it would empty the file on every machine.
      if (!stdin.trim()) {
        throw new UserError(
          `The new contents are empty, so ${path} was left as it was. To stop syncing it: project files rm ${path}`,
        );
      }
      return { input: { cwd, path, content: stdin, ...(sha256 && { sha256 }) } };
    },
    print({ project, checkouts }) {
      const followed = Object.entries(checkouts)
        .filter(([, n]) => n)
        .map(([outcome, n]) => `${n} ${outcome}`);
      return [
        `saved for ${project} on every machine${followed.length ? `; checkouts here: ${followed.join(", ")}` : ""}`,
      ];
    },
  },
});

const endpointLines = (r: { url: string; secret: string }) => [
  `URL:            ${r.url}`,
  `Authorization:  Bearer ${r.secret}`,
  "",
  "The relay can read requests and results for this endpoint; your logins stay on your machines.",
];
const virtualWords = (args: string[]) => {
  const [project, ...extra] = args;
  if (!project || extra.length) throw new UserError();
  return project;
};

// The endpoint operations that return its secret are local only.
controlOp({
  name: "remote enable",
  summary: "a public MCP endpoint for a virtual project (e.g. for Grok), or a new machine to serve it",
  input: z.object({ id: virtualId, servedBy: id.optional() }).strict(),
  needs: "store",
  loopbackOnly: true,
  async run({ id, servedBy }, { s, daemon }) {
    const endpoint = await shown(() => enableRemote(s, id, servedBy));
    daemon?.remote.reconcile();
    return endpoint;
  },
  terminal: {
    usage: "remote enable @name [--node <node>]",
    parse(args) {
      const { value: servedBy, rest } = option(args, "node");
      return { input: { id: virtualWords(rest), ...(servedBy && { servedBy }) } };
    },
    print: endpointLines,
  },
});

controlOp({
  name: "remote secret",
  summary: "a new secret for a virtual project's endpoint, at the same URL",
  input: z.object({ id: virtualId }).strict(),
  needs: "store",
  loopbackOnly: true,
  async run({ id }, { s, daemon }) {
    const endpoint = await shown(() => rotateSecret(s, id));
    daemon?.remote.reconcile();
    return endpoint;
  },
  terminal: {
    usage: "remote secret @name",
    parse: (args) => ({ input: { id: virtualWords(args) } }),
    print: endpointLines,
  },
});

controlOp({
  name: "remote regenerate",
  summary: "a new URL and secret for a virtual project's endpoint",
  input: z.object({ id: virtualId }).strict(),
  needs: "store",
  loopbackOnly: true,
  async run({ id }, { s, daemon }) {
    const endpoint = await shown(() => regenerate(s, id));
    daemon?.remote.reconcile();
    return endpoint;
  },
  terminal: {
    usage: "remote regenerate @name",
    parse: (args) => ({ input: { id: virtualWords(args) } }),
    print: endpointLines,
  },
});

controlOp({
  name: "remote disable",
  summary: "turn a virtual project's endpoint off; enable keeps its URL and secret",
  input: z.object({ id: virtualId }).strict(),
  needs: "store",
  async run({ id }, { s, daemon }) {
    await shown(() => disableRemote(s, id));
    daemon?.remote.reconcile();
    return { id };
  },
  terminal: {
    usage: "remote disable @name",
    parse: (args) => ({ input: { id: virtualWords(args) } }),
    print: ({ id }) => [`${id}'s endpoint is off`],
  },
});
