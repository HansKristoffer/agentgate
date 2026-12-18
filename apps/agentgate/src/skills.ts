import {
  assignmentIdSchema,
  ConfigurationConflict,
  decodedSize,
  isProjectGroup,
  skillSchema,
  type ProjectChange,
  type SkillPreviewResponse,
  type SkillRepoSummary,
  type SkillSummary,
} from "@agentgate/protocol";
import { exponentialBackoff, getErrorMessage, getUniqueValues, sumBy } from "hanzio";
import { z } from "zod";
import { sha256Hex } from "./runtime.ts";
import { defineLocal } from "./local-state.ts";
import { UserError } from "./ops/registry.ts";
import {
  description,
  fetchRepo,
  fetchSkills,
  repoSkillDirs,
  repoUrl,
  validateFetched,
  type FetchedSkill,
  type RepoFetch,
  type RepoFetcher,
  type SkillFetcher,
} from "./skill-import.ts";
import { canonicalProject, type Skill, type Store, type Stored } from "./store.ts";

export { SkillLinks } from "./skill-links.ts";
export { description, readSkill, searchSkills, repoUrl, type FetchedSkill } from "./skill-import.ts";

/** A skill write refused because the skill changed since it was read (409). */
const changedMeanwhile = () =>
  new ConfigurationConflict("This skill changed while you were working. Refresh and try again.");

export const skillRevision = (s: Store, id: string) => {
  const record = s.record("skill", id);
  return record && !record.deleted ? JSON.stringify([record.rev, record.node, record.updated_at]) : null;
};
/** A skill's SKILL.md text and its files, for the editor and `skills show`. */
export function skillDetail(s: Store, id: string) {
  const skill = s.get("skill", id);
  if (!skill) return undefined;
  const md = skill.files.find((f) => f.path === "SKILL.md");
  return {
    id: skill.id,
    source: skill.source,
    revision: skillRevision(s, id),
    skillMd: md ? Buffer.from(md.data, "base64").toString() : "",
    files: skill.files.map((f) => ({ path: f.path, size: decodedSize(f.data) })),
  };
}

/** What a fetched source would install, with each skill's audit and whether it clashes with one already here. */
export function skillPreview(
  s: Store,
  artifact: { token: string; source: string; skills: FetchedSkill[] },
): SkillPreviewResponse {
  return {
    token: artifact.token,
    skills: artifact.skills.map((k) => {
      const existing = s.get("skill", k.id);
      const origin = existing?.source ? `from ${existing.source}` : "as a handwritten skill";
      return {
        id: k.id,
        description: k.description,
        files: k.files.length,
        size: sumBy(k.files, (file) => decodedSize(file.data)),
        hash: k.hash,
        security: k.security,
        installed: !!existing,
        conflict: existing && existing.source !== artifact.source ? `Already exists ${origin}` : undefined,
      };
    }),
  };
}

const contentHash = (files: Skill["files"]) => sha256Hex(JSON.stringify(files));

const summaryCache = new WeakMap<Store, { key: string; list: SkillSummary[] }>();

/** JSON metadata only, never the files. Cached per store until any skill
 * record changes (`seq` or row count), since `/status` and repo summaries both call this on every refresh. */
export function skillSummaries(s: Store): SkillSummary[] {
  const stamp = s.db
    .query<{ n: number; seq: number }, []>(
      "select count(*) as n, coalesce(max(seq), 0) as seq from records where kind = 'skill'",
    )
    .get()!;
  const key = `${stamp.n}:${stamp.seq}`;
  const hit = summaryCache.get(s);
  if (hit && hit.key === key) return hit.list;
  const list = s.db
    .query<
      Omit<SkillSummary, "source" | "hash" | "contentHash"> & {
        source: string | null;
        hash: string | null;
        contentHash: string | null;
      },
      []
    >(
      `select r.id, json_extract(r.data, '$.description') as description,
    json_extract(r.data, '$.source') as source, json_extract(r.data, '$.hash') as hash,
    json_extract(r.data, '$.contentHash') as contentHash, json_extract(r.data, '$.updatedAt') as updatedAt,
    json_extract(r.data, '$.size') as size
    from records r where kind = 'skill' and deleted = 0 order by id`,
    )
    .all()
    .map((r) => ({
      ...r,
      source: r.source ?? undefined,
      hash: r.hash ?? undefined,
      contentHash: r.contentHash ?? undefined,
    }));
  // An enclosing transaction may roll back and reuse this sequence for a different bundle.
  if (!s.db.inTransaction) summaryCache.set(s, { key, list });
  return list;
}

function putSkill(s: Store, input: Stored<Omit<z.input<typeof skillSchema>, "updatedAt">>) {
  const skill = skillSchema.parse({ ...input, updatedAt: s.now() });
  skill.contentHash = contentHash(skill.files);
  const prev = s.get("skill", skill.id);
  // An identical write changes nothing, so it does not bump the record's revision or the sync feed.
  const unchanged =
    !!prev &&
    contentHash(prev.files) === skill.contentHash &&
    prev.description === skill.description &&
    prev.source === skill.source &&
    prev.selector === skill.selector &&
    prev.hash === skill.hash;
  if (unchanged) return prev;
  return s.put("skill", skill.id, skill);
}

function projectsFor(s: Store, projects: string[]) {
  return getUniqueValues(
    projects.map((project) => {
      const id = canonicalProject(s, assignmentIdSchema.parse(project));
      if (isProjectGroup(id) && !s.has("project", id)) throw new UserError(`No project group ${id}`);
      return id;
    }),
  );
}

function assign(s: Store, project: string, id: string, on: boolean) {
  project = canonicalProject(s, assignmentIdSchema.parse(project));
  const p = s.get("project", project) ?? s.put("project", project, { id: project });
  if (p.skills.includes(id) !== on) {
    s.put("project", project, { ...p, skills: on ? [...p.skills, id] : p.skills.filter((x) => x !== id) });
  }
}

export function installSkills(
  s: Store,
  source: string,
  fetched: FetchedSkill[],
  ids?: string[],
  projects: string[] = [],
): string[] {
  fetched = validateFetched(fetched);
  const selected = new Set(ids ?? fetched.map((f) => f.id));
  if (!selected.size) throw new UserError("Choose at least one skill");
  const missing = [...selected].filter((id) => !fetched.some((f) => f.id === id));
  if (missing.length) throw new UserError(`not in ${source}: ${missing.join(", ")}`);
  return s.transaction(() => {
    const targets = projectsFor(s, projects);
    return fetched
      .filter((f) => selected.has(f.id))
      .map((f) => {
        const prev = s.get("skill", f.id);
        if (prev && prev.source !== source) {
          throw new ConfigurationConflict(
            `a skill named ${f.id} already exists${prev.source ? ` from ${prev.source}` : ""}; remove it first`,
          );
        }
        putSkill(s, {
          id: f.id,
          description: f.description,
          files: f.files,
          source,
          selector: f.selector,
          hash: f.hash,
        });
        for (const project of targets) assign(s, project, f.id, true);
        return f.id;
      });
  });
}

/** null creates a new skill; a revision replaces an existing one; omitted is for internal callers. */
export function writeSkillMd(s: Store, id: string, text: string, expectedRevision?: string | null) {
  return s.transaction(() => {
    if (expectedRevision !== undefined && skillRevision(s, id) !== expectedRevision) throw changedMeanwhile();
    const prev = s.get("skill", id);
    // It follows its source, which would overwrite any edit on the next update.
    if (prev?.source) {
      throw new ConfigurationConflict(`${id} comes from ${prev.source} and updates from it, so it can't be edited`);
    }
    if (!text.trim()) throw new UserError("SKILL.md is empty");
    description(text, id);
    const files = [
      ...(prev?.files.filter((f) => f.path !== "SKILL.md") ?? []),
      { path: "SKILL.md", data: Buffer.from(text).toString("base64") },
    ];
    return putSkill(s, { ...prev, id, description: description(text), hash: undefined, files });
  });
}

function removeSkill(s: Store, id: string) {
  s.del("skill", id);
  for (const p of s.list("project")) {
    if (p.skills.includes(id)) assign(s, p.id, id, false);
  }
}

export function deleteSkill(s: Store, id: string) {
  s.transaction(() => {
    const source = s.get("skill", id)?.source;
    // The next sync would bring it back.
    if (source && repoProjects(s, source).length) {
      throw new ConfigurationConflict(
        `${id} comes from ${source}. Unlink it from its projects, or disconnect the repository.`,
      );
    }
    removeSkill(s, id);
  });
}

export function setSkillProjects(s: Store, id: string, projects: string[]) {
  s.transaction(() => {
    if (!s.get("skill", id)) throw new UserError(`no skill ${id}`);
    const targets = projectsFor(s, projects);
    for (const p of s.list("project")) {
      if (!targets.includes(p.id)) assign(s, p.id, id, false);
    }
    for (const p of targets) assign(s, p, id, true);
  });
}

/** The projects `change` leaves: its whole set, or `current` with only its additions and removals applied, so a form
 * opened before another machine's change does not undo it. */
function changed(s: Store, current: string[], change: ProjectChange) {
  if ("projects" in change) return change.projects;
  const remove = new Set(change.remove.map((p) => canonicalProject(s, p)));
  return [...current.filter((p) => !remove.has(p)), ...change.add];
}

export function changeSkillProjects(s: Store, id: string, change: ProjectChange) {
  s.transaction(() => {
    const current = s
      .list("project")
      .filter((p) => p.skills.includes(id))
      .map((p) => p.id);
    setSkillProjects(s, id, changed(s, current, change));
  });
}

/** One run per store and key at a time: a caller that arrives while one runs shares its result. */
function singleFlight<T>() {
  const all = new WeakMap<Store, Map<string, Promise<T>>>();
  return (s: Store, key: string, run: () => Promise<T>): Promise<T> => {
    let flights = all.get(s);
    if (!flights) all.set(s, (flights = new Map()));
    const hit = flights.get(key);
    if (hit) return hit;
    const work = run().finally(() => flights.delete(key));
    flights.set(key, work);
    return work;
  };
}

const updateFlight = singleFlight<boolean>();
export function updateSkill(
  s: Store,
  id: string,
  fetch: SkillFetcher = fetchSkills,
  signal?: AbortSignal,
): Promise<boolean> {
  return updateFlight(s, id, async () => {
    const { skill, revision } = s.transaction(() => ({ skill: s.get("skill", id), revision: skillRevision(s, id) }));
    if (!skill) throw new UserError(`no skill ${id}`);
    if (!skill.source) throw new UserError(`${id} was written by hand; edit it instead`);
    if (repoProjects(s, skill.source).length) return syncSkillRepo(s, skill.source, fetchRepo, signal);
    const fresh = validateFetched(await fetch(skill.source, skill.selector ?? "*", signal)).find((f) => f.id === id);
    if (!fresh) throw new UserError(`${skill.source} no longer has ${id}`);
    signal?.throwIfAborted();
    return s.transaction(() => {
      if (skillRevision(s, id) !== revision) throw changedMeanwhile();
      const before = s.seq();
      putSkill(s, {
        ...skill,
        description: fresh.description,
        files: fresh.files,
        hash: fresh.hash,
        selector: fresh.selector ?? skill.selector,
      });
      return s.seq() !== before;
    });
  });
}

/** Background syncs of failing skill sources wait longer after each failure, and log a failure once until it changes or
 * clears, so a missing repository or a slow network does not fill the log. In memory: a restart logs it once more. */
export class SkillBackoff {
  private tries = new Map<string, { failures: number; retryAt: number }>();
  private errors = new Map<string, string>();

  constructor(private s: Store) {}

  due(key: string) {
    return (this.tries.get(key)?.retryAt ?? 0) <= this.s.now();
  }

  /** `error` undefined records a success. */
  record(key: string, error?: string) {
    const prev = this.errors.get(key);
    if (error === undefined) {
      this.errors.delete(key);
      if (this.tries.delete(key)) console.log(`skills: ${key}: works again`);
      return;
    }
    const failures = (this.tries.get(key)?.failures ?? 0) + 1;
    // 10 minutes, doubling up to 6 hours.
    const wait = exponentialBackoff(failures, { baseMs: 10 * 60_000, maxMs: 6 * 3_600_000, jitter: false });
    this.tries.set(key, { failures, retryAt: this.s.now() + wait });
    this.errors.set(key, error);
    if (prev !== error) console.error(`skills: ${key}: ${error}`);
  }
}

/** Updates every skill installed once from a source; connected repositories sync on their own. Never throws. With a
 * backoff, skips skills that failed recently and logs failures through it. */
export async function updateSkills(
  s: Store,
  fetch: SkillFetcher = fetchSkills,
  signal?: AbortSignal,
  backoff?: SkillBackoff,
) {
  const repos = new Set(skillRepoSummaries(s).map((r) => r.url));
  const results: { id: string; outcome: string }[] = [];
  for (const k of skillSummaries(s).filter((k) => k.source && !repos.has(k.source))) {
    if (signal?.aborted) break;
    if (backoff && !backoff.due(k.id)) continue;
    const outcome = await updateSkill(s, k.id, fetch, signal).then(
      (changed) => (changed ? "updated" : "up to date"),
      (error) => `failed: ${getErrorMessage(error)}`,
    );
    if (!signal?.aborted) backoff?.record(k.id, outcome.startsWith("failed") ? outcome : undefined);
    results.push({ id: k.id, outcome });
  }
  return results;
}

// Connected GitHub repositories. A project's `skillRepos` lists the repositories feeding it; every node syncs them
// on its own, and identical content writes nothing, so nodes converge without coordinating.
const repoProjects = (s: Store, url: string) =>
  s
    .list("project")
    .filter((p) => p.skillRepos.includes(url))
    .map((p) => p.id);
const repoSkills = (s: Store, url: string) =>
  skillSummaries(s)
    .filter((k) => k.source === url)
    .map((k) => k.id);
// A peer can replace a bundle without changing the set of names or this node's last fetched commit.
// Include the search paths so existing connections rescan when we support a new folder.
const repoStamp = (s: Store, url: string) =>
  sha256Hex(
    JSON.stringify([
      repoSkillDirs,
      skillSummaries(s)
        .filter((k) => k.source === url)
        .map((k) => [k.id, k.contentHash ?? k.updatedAt]),
    ]),
  );
// Each connected repository's last sync, shown in `/status`.
const repoStates = defineLocal(
  "skillRepo:",
  z.object({
    commit: z.string().optional(),
    syncedAt: z.number().optional(),
    error: z.string().optional(),
    stamp: z.string().optional(),
    skipped: z.array(z.string()).optional(),
    /** Skills skipped because another source has the name, which `takeRepoSkill` resolves. */
    conflicts: z.array(z.string()).optional(),
  }),
  { topic: "status" },
);
const repoState = (s: Store, url: string) => repoStates.get(s, url) ?? {};

export function skillRepoSummaries(s: Store): SkillRepoSummary[] {
  const projects = s.list("project");
  const urls = getUniqueValues(projects.flatMap((p) => p.skillRepos)).sort();
  if (!urls.length) return [];
  const skills = skillSummaries(s);
  return urls.map((url) => {
    const { commit, syncedAt, error, skipped = [], conflicts = [] } = repoState(s, url);
    return {
      url,
      projects: projects.filter((p) => p.skillRepos.includes(url)).map((p) => p.id),
      skills: skills.filter((k) => k.source === url).map((k) => k.id),
      commit,
      syncedAt,
      error,
      skipped,
      conflicts,
    };
  });
}

/** Where a repository's skills are linked: added projects get them, removed ones lose them, none disconnects it and deletes them. */
export function setSkillRepoProjects(s: Store, input: string, projects: string[]) {
  const url = repoUrl(input);
  s.transaction(() => {
    const targets = projectsFor(s, projects);
    const ids = repoSkills(s, url);
    if (!targets.length && !repoProjects(s, url).length) throw new UserError(`${url} is not connected`);
    for (const p of s.list("project")) {
      if (p.skillRepos.includes(url) && !targets.includes(p.id)) {
        s.put("project", p.id, { ...p, skillRepos: p.skillRepos.filter((r) => r !== url) });
        for (const id of ids) assign(s, p.id, id, false);
      }
    }

    for (const target of targets) {
      const p = s.get("project", target) ?? s.put("project", target, { id: target });
      if (p.skillRepos.includes(url)) continue; // keep individual skills the user unlinked here
      s.put("project", target, { ...p, skillRepos: [...p.skillRepos, url] });
      for (const id of ids) assign(s, target, id, true);
    }
    if (!targets.length) {
      for (const id of ids) removeSkill(s, id);
      repoStates.set(s, url, undefined);
    }
  });
}

/** Moves a connected repository's skills to other projects. Never disconnects it, which deletes its skills on every
 * machine and is asked for on its own (`skills repo rm`). */
export function changeSkillRepoProjects(s: Store, input: string, change: ProjectChange) {
  const url = repoUrl(input);
  return s.transaction(() => {
    const current = repoProjects(s, url);
    if (!current.length) throw new UserError(`${url} is not connected`);
    const projects = changed(s, current, change);
    if (!projects.length) throw new UserError("Choose at least one project, or disconnect the repository");
    setSkillRepoProjects(s, url, projects);
    return repoProjects(s, url);
  });
}

/** Fetch first, so a missing or empty repository is never connected. */
export async function connectSkillRepo(
  s: Store,
  input: string,
  projects: string[],
  fetch: RepoFetcher = fetchRepo,
  signal?: AbortSignal,
) {
  const url = repoUrl(input);
  if (!projects.length) throw new UserError("Choose every session or at least one project");
  // Adding a connected repo also replaces its project list. A newer add, move or disconnect wins.
  const version = () => JSON.stringify([repoProjects(s, url), repoState(s, url).commit, repoStamp(s, url)]);
  const before = version();
  const fetched = (await fetch(url, undefined, signal))!;
  signal?.throwIfAborted();
  s.transaction(() => {
    if (version() !== before) throw new ConfigurationConflict("The skill repository changed. Refresh and try again.");
    setSkillRepoProjects(s, url, projects);
    applyRepo(s, url, fetched);
  });
  return url;
}

/** New skills are linked where the repository is connected; skills it dropped are deleted. Names taken by another
 * source are skipped, except `take`, which replaces the other skill and moves to the repository's projects. */
function applyRepo(s: Store, url: string, fetched: RepoFetch, take?: string) {
  return s.transaction(() => {
    const targets = repoProjects(s, url);
    if (!targets.length) return false; // disconnected while fetching
    const before = s.seq();
    const skipped = [...fetched.skipped];
    const conflicts: string[] = [];
    const present = new Set(fetched.unreadable);
    for (const f of fetched.skills) {
      const prev = s.get("skill", f.id);
      const taken = !!prev && prev.source !== url;
      if (taken && f.id !== take) {
        skipped.push(`${f.id}: a skill with this name already exists${prev.source ? ` from ${prev.source}` : ""}`);
        conflicts.push(f.id);
        continue;
      }
      putSkill(s, { id: f.id, description: f.description, files: f.files, source: url });
      if (taken) {
        for (const p of s.list("project")) if (!targets.includes(p.id)) assign(s, p.id, f.id, false);
      }
      if (!prev || taken) {
        for (const p of targets) assign(s, p, f.id, true);
      }
      present.add(f.id);
    }
    for (const id of repoSkills(s, url)) {
      if (!present.has(id)) removeSkill(s, id);
    }
    repoStates.set(s, url, { commit: fetched.commit, syncedAt: s.now(), stamp: repoStamp(s, url), skipped, conflicts });
    return s.seq() !== before;
  });
}

/** Replaces the skill another source installed under `id` with the connected repository's copy, on every machine. */
export async function takeRepoSkill(
  s: Store,
  input: string,
  id: string,
  fetch: RepoFetcher = fetchRepo,
  signal?: AbortSignal,
) {
  const url = repoUrl(input);
  if (!repoProjects(s, url).length) throw new UserError(`${url} is not connected`);
  const before = skillRevision(s, id);
  const stamp = repoStamp(s, url);
  const fetched = (await fetch(url, undefined, signal))!;
  signal?.throwIfAborted();
  if (!fetched.skills.some((f) => f.id === id)) throw new UserError(`${url} has no skill ${id}`);
  s.transaction(() => {
    if (!repoProjects(s, url).length || skillRevision(s, id) !== before || stamp !== repoStamp(s, url))
      throw changedMeanwhile();
    applyRepo(s, url, fetched, id);
  });
  return url;
}

const repoFlight = singleFlight<boolean>();
/** Refetches only when HEAD moved, installed skills changed or a skipped name is free. Resolves whether anything
 * changed. */
export function syncSkillRepo(
  s: Store,
  input: string,
  fetch: RepoFetcher = fetchRepo,
  signal?: AbortSignal,
): Promise<boolean> {
  const url = repoUrl(input);
  return repoFlight(s, url, async () => {
    if (!repoProjects(s, url).length) throw new UserError(`${url} is not connected`);
    const state = repoState(s, url);
    const stamp = repoStamp(s, url);
    const free = (id: string) => {
      const skill = s.get("skill", id);
      return !skill || skill.source === url;
    };
    const stale = state.stamp !== stamp || state.conflicts?.some(free);
    const since = stale ? undefined : state.commit;
    const current = () =>
      repoProjects(s, url).length && repoState(s, url).commit === state.commit && repoStamp(s, url) === stamp;
    try {
      const fetched = await fetch(url, since, signal);
      signal?.throwIfAborted();
      return s.transaction(() => {
        // A peer or a newer install got here first. The next round will compare against those files.
        if (!current()) return false;
        if (fetched) return applyRepo(s, url, fetched);
        repoStates.set(s, url, { ...state, syncedAt: s.now(), error: undefined });
        return false;
      });
    } catch (error) {
      if (current()) repoStates.set(s, url, { ...state, error: getErrorMessage(error) });
      throw error;
    }
  });
}

/** The background sync; a failure stays on the repository's summary, where the app and `skills repos` show it. */
export async function syncSkillRepos(
  s: Store,
  fetch: RepoFetcher = fetchRepo,
  signal?: AbortSignal,
  backoff = new SkillBackoff(s),
) {
  for (const { url } of skillRepoSummaries(s)) {
    if (signal?.aborted) return;
    if (!backoff.due(url)) continue;
    const error = await syncSkillRepo(s, url, fetch, signal).then(() => undefined, getErrorMessage);
    if (!signal?.aborted) backoff.record(url, error);
  }
}
