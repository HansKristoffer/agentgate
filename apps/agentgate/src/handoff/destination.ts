import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { getErrorMessage, startTimer, sumBy } from "hanzio";
import { atomicWrite } from "../files.ts";
import { basename, join } from "node:path";
import { handoffTimingSchema, safePath, type HandoffJob } from "@agentgate/protocol";
import { z } from "zod";
import { originOf, parseRemote } from "../git.ts";
import { defineLocal } from "../local-state.ts";
import { killGroup, sleep, outputLine } from "../runtime.ts";
import {
  addWorktree,
  checkoutTop,
  dropRef,
  dropStash,
  ensureCommit,
  fetchBundle,
  git,
  manifestsChanged,
  moveToSource,
  stashIfUnchanged,
  worktrees,
} from "./code.ts";
import { defaultHome, sessionNote, timed, type DestJob, type DestStep, type Handoffs } from "./jobs.ts";
import { SAFE_ID, SESSION_DRIVERS, safeRelative, sessionProviders, type SessionDriver } from "./session.ts";
import {
  T3Error,
  TERMINAL,
  dispatch,
  projection,
  providerInstance,
  sendMessage,
  t3Client,
  t3State,
  type Call,
} from "./t3.ts";
import { HistoryError, appendToThread, sessionMessages, t3Database } from "./history.ts";
import { checkoutKey, fillCheckout, placeEdit, rememberCheckout } from "../checkout-files.ts";
import { cloneTarget, createT3Project } from "./projects.ts";

/** The steps on the receiving machine (B). `prepare` (find or clone the repository, make the worktree) overlaps with
 * A stopping and packing; after `start`: apply the code (and start setup on the arrived code) → place the session →
 * import it into T3 → report `imported` → wait for setup and continue the agent. */

const sha = z.string().regex(/^[0-9a-f]{40,64}$/);
/** Queued messages a manifest carries; it must fit one relay call. */
export const QUEUED_MAX = { count: 20, chars: 256_000 };
export const prepareSchema = z
  .object({
    remoteUrl: z.string().min(1).max(2048),
    projectTitle: z.string().min(1).max(512),
    branch: z.string().min(1).max(512).nullable(),
    baseSha: sha.nullable(),
    worktree: z.boolean(),
  })
  .strict();
export const manifestSchema = prepareSchema
  .extend({
    source: z.string().min(1).max(512),
    sourceThreadId: z.string().min(1).max(512),
    sessionId: z.string().regex(SAFE_ID),
    driver: z.enum(SESSION_DRIVERS),
    title: z.string().min(1).max(1000),
    modelSelection: z.record(z.string(), z.unknown()),
    runtimeMode: z.string().min(1).max(64),
    interactionMode: z.string().min(1).max(64),
    headSha: sha,
    snapshot: z.object({ sha, uncommitted: z.boolean() }),
    bundle: z.boolean(),
    wasWorking: z.boolean(),
    /** Background tasks that were running on the source and stopped with the move. */
    background: z.array(z.string().min(1).max(2000)).max(20).optional(),
    /** The user's queued messages, in order, queued again here behind the continued turn. */
    queued: z
      .array(z.string().min(1))
      .max(QUEUED_MAX.count)
      .refine((q) => sumBy(q, (t) => t.length) <= QUEUED_MAX.chars)
      .optional(),
    oldPaths: z.array(z.string().min(1).max(4096)).max(16),
    files: z
      .array(z.object({ path: z.string().refine(safeRelative), size: z.number().int().nonnegative() }))
      .max(10_000),
  })
  .strict();
type Prepare = z.infer<typeof prepareSchema>;

/** A gitignored file from the source checkout, such as `.env.local` (checkout-files.ts). */
const CHECKOUT_FILES = "checkout-files/";
const checkoutFile = (path: string) => path.startsWith(CHECKOUT_FILES) && safePath(path.slice(CHECKOUT_FILES.length));
/** The files a handoff carries: the code bundle, the session's files and checkout files. */
export const handoffFile = (path: string) => path === "bundle" || path.startsWith("session/") || checkoutFile(path);

/** The checkout file paths a manifest carries, relative to the checkout. */
const carried = (m: Manifest) =>
  m.files.filter((f) => checkoutFile(f.path)).map((f) => f.path.slice(CHECKOUT_FILES.length));
export type Manifest = z.infer<typeof manifestSchema>;

/** Code a failed attempt wrote into a checkout for a session. */
const leftCode = z.object({ sessionId: z.string(), headSha: sha, snapshot: manifestSchema.shape.snapshot });
/** What a failed attempt left in a checkout, by its path, for the next handoff that uses it. */
const leftovers = defineLocal(
  "handoff:left:",
  z.object({
    /** The checkout was made for that attempt. */
    created: z.boolean().optional(),
    /** Setup did not finish there. */
    needsSetup: z.boolean().optional(),
    code: leftCode.optional(),
  }),
);

const timings = z.array(handoffTimingSchema);
/** What a destination job knows, filled in step by step. */
const begun = z.object({
  source: z.string(),
  prepare: prepareSchema,
  manifest: manifestSchema.optional(),
  projectId: z.string().optional(),
  /** The project's main checkout. */
  main: z.string().optional(),
  /** Where the thread runs: the main checkout or a worktree. */
  cwd: z.string().optional(),
  setupCommand: z.string().optional(),
  /** The checkout was cloned or created here, so later file store updates reach it too. */
  created: z.boolean().optional(),
  /** What an earlier, failed attempt wrote into the checkout (`leftovers`). */
  earlier: leftCode.optional(),
  /** Whether the checkout moved onto the source's code; the source parks its sent changes only then. */
  codeTaken: z.boolean().optional(),
  /** Apply began writing the source's files into the checkout: after a restart, the changes there came from the source. */
  restoring: z.boolean().optional(),
  threadId: z.string().optional(),
  /** T3 Code here has the thread (imported or brought back): from then on the thread lives here, a failure is only a
   * warning, and the source must not take it back. */
  live: z.boolean().optional(),
  /** The provider instance the thread runs with here, and the home of its sessions. */
  instanceId: z.string().optional(),
  claudeHome: z.string().optional(),
  /** The instance T3 names the threads it imports from that home after; absent in rows of older daemons. */
  importId: z.string().optional(),
  /** No thread here held the session, so T3 imported it from a copy under the main checkout. */
  imported: z.boolean().optional(),
  /** The checkout got the repository's file store. */
  filled: z.boolean().optional(),
  /** Setup needs to run (fresh checkout, or dependency manifests changed on apply); a restart runs it again until `setupDone`. */
  needsSetup: z.boolean().optional(),
  /** The setup script finished (or there was none to wait for); a restart runs an unfinished one again. */
  setupDone: z.boolean().optional(),
  /** Recorded before sending, so a restart never sends a message twice. */
  continued: z.boolean().optional(),
  /** How many queued messages were sent, counted before each. */
  requeued: z.number().optional(),
  warnings: z.array(z.string()),
  timings,
});
const prepared = begun.required({ main: true });
const applying = prepared.required({ manifest: true });
const placing = applying.required({ cwd: true });
const importing = placing.required({ instanceId: true, claudeHome: true, imported: true });
const continuing = importing.required({ threadId: true });
/** Nothing runs a finished job; one whose state does not parse is still listed, with no warnings or timings. */
const settled = begun.partial({ source: true, prepare: true }).catch({ warnings: [], timings: [] });

export const destinationSteps = {
  prepare: begun,
  prepared,
  apply: applying,
  place: placing,
  import: importing,
  continue: continuing,
  done: settled,
  failed: settled,
};

export const CONTINUE = "Continue where you left off.";

export const restartTasks = (tasks: string[]) =>
  `These background tasks were running on the other machine and stopped when the thread moved here:\n${tasks.map((t) => `- ${t}`).join("\n")}\nStart again the ones that are still needed.`;

/** A turn still running after this is working, not failing on its first message (T3's import bug fails fast). */
const FIRST_TURN = 2 * 60_000;
/** T3 reports the failed first turn while its Claude process is still going down; a Claude process started within a
 * second of that finds no login and answers "Not logged in". The retry waits this long. */
const RETRY_PAUSE = 10_000;

/** What A sees of each step. */
const STATUS: Record<DestStep, "preparing" | "running" | "imported" | "failed"> = {
  prepare: "preparing",
  prepared: "preparing",
  apply: "running",
  place: "running",
  import: "running",
  continue: "imported",
  done: "imported",
  failed: "failed",
};

export function destinationView(h: Handoffs, job: DestJob): HandoffJob {
  const st = job.state;
  const shown = STATUS[job.step];
  const status = job.step === "done" ? "done" : shown === "imported" || shown === "failed" ? shown : "running";
  return {
    id: job.id,
    role: "destination",
    node: h.s.nodeId,
    from: st.source ?? "unknown",
    to: h.s.nodeId,
    thread: st.manifest?.sourceThreadId ?? job.thread,
    title: st.manifest?.title,
    step: job.step,
    status,
    destThreadId: st.threadId,
    warnings: st.warnings,
    error: job.error,
    timings: st.timings,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

/** What A polls: the status, the imported thread, and B's warnings and timings. `status` stays a string, so a step a
 * newer destination adds reads as still running. */
export const peerStatusSchema = z.object({
  step: z.string(),
  status: z.string(),
  threadId: z.string().optional(),
  codeTaken: z.boolean().optional(),
  warnings: z.array(z.string()).optional(),
  timings: timings.optional(),
  error: z.string().optional(),
});

export function peerStatus(job: DestJob): z.input<typeof peerStatusSchema> {
  const st = job.state;
  return {
    step: job.step,
    status: STATUS[job.step],
    threadId: st.threadId,
    codeTaken: st.codeTaken,
    warnings: st.warnings,
    timings: st.timings,
    error: job.error,
  };
}

// `start` hands the manifest to the step loop as a file, so the loop stays the only writer of the job's state.
export const manifestFile = (h: Handoffs, id: string) => join(h.dir(id), "manifest.json");

/** The job, created by whichever of prepare and start arrives first, and only ever driven for its own source. */
function destinationJob(h: Handoffs, id: string, source: string, prepare: Prepare, thread = "") {
  const job = h.create({
    id,
    role: "destination",
    thread,
    target: h.s.nodeId,
    step: "prepare",
    state: { source, prepare, warnings: [], timings: [] },
  });
  if (job.state.source !== source) throw new T3Error("that handoff belongs to another node");
  return job;
}

export function prepare(h: Handoffs, id: string, source: string, input: Prepare) {
  destinationJob(h, id, source, input);
  void h.drive("destination", id);
}

export function start(h: Handoffs, id: string, source: string, manifest: Manifest) {
  const { remoteUrl, projectTitle, branch, baseSha, worktree } = manifest;
  const job = destinationJob(
    h,
    id,
    source,
    { remoteUrl, projectTitle, branch, baseSha, worktree },
    manifest.sourceThreadId,
  );
  if (job.step === "failed") throw new T3Error(job.error ?? "the handoff failed");

  if (job.step === "prepare" || job.step === "prepared") {
    for (const f of manifest.files) {
      if (!handoffFile(f.path)) throw new T3Error(`unexpected file ${f.path}`);
      if (
        f.path.startsWith("session/") &&
        !sessionProviders[manifest.driver].accepts(manifest.sessionId, f.path.slice(8))
      )
        throw new T3Error(`unexpected session file ${f.path}`);
      const path = join(h.dir(id), "files", f.path);
      if (!existsSync(path) || Bun.file(path).size !== f.size) throw new T3Error(`${f.path} has not fully arrived`);
    }
    atomicWrite(manifestFile(h, id), JSON.stringify(manifest));
  }
  void h.drive("destination", id);
}

/** Abort before import. Once the import step starts, T3 Code here may already have the thread: it lives here then, and
 * only the user can move it again. */
export function abort(h: Handoffs, job: DestJob) {
  if (["import", "continue", "done"].includes(job.step) || job.state.live)
    throw new T3Error("the thread was already imported here");
  if (job.step !== "failed") failHere(h, job, "aborted by the source");
}

/** Ends a job before the thread lives here, noting what it left in the checkout. Without the note, the next attempt
 * takes the thread's own older code for this machine's work and leaves newer code on the source, and takes a worktree
 * that was never set up for one that is ready. */
function failHere(h: Handoffs, job: DestJob, message: string) {
  if (!h.fail(job, message)) return;
  const setup = h.setupProcesses.get(job.id);
  if (setup) killGroup(setup);
  h.setups.delete(job.id);
  const { cwd, manifest: m, created, codeTaken, earlier } = job.state;
  if (!cwd) return;
  const needsSetup = created || job.state.needsSetup;
  const code = codeTaken && m ? { sessionId: m.sessionId, headSha: m.headSha, snapshot: m.snapshot } : earlier;
  if (needsSetup || code) leftovers.set(h.s, cwd, { created, needsSetup, code });
}

export async function runDestination(h: Handoffs, id: string) {
  for (;;) {
    const job = h.load("destination", id);
    if (!job || h.closed) return;
    try {
      switch (job.step) {
        case "prepare":
          await doPrepare(h, job);
          break;
        case "prepared": {
          if (!existsSync(manifestFile(h, id))) return;
          const manifest = manifestSchema.parse(JSON.parse(readFileSync(manifestFile(h, id), "utf8")));
          job.state.manifest = manifest;
          job.thread = manifest.sourceThreadId;
          h.advance(job, "apply");
          break;
        }
        case "apply":
          await apply(h, job);
          break;
        case "place":
          await place(h, job);
          break;
        case "import":
          await importThread(h, job);
          break;
        case "continue":
          await carryOn(h, job);
          break;
        case "done":
        case "failed":
          return;
      }
    } catch (e) {
      // A stop cuts the step short (its git is killed); it runs again on the next start.
      if (h.closed) return;
      const message = `${job.step} on ${h.s.nodeId}: ${getErrorMessage(e)}`;
      // Imported: the thread lives here now, and a failure must not make the source take it back.
      if (job.step === "continue" || job.state.live) {
        const sent = job.step === "continue" ? (job.state.requeued ?? 0) : 0;
        const queued = (job.state.manifest?.queued?.length ?? 0) - sent;
        job.state.warnings.push(
          `${message}; the thread is here, continue it in T3 Code` +
            (queued > 0 ? ` (${queued} queued message${queued === 1 ? " was" : "s were"} not sent again)` : ""),
        );
        rmSync(h.dir(job.id), { recursive: true, force: true });
        h.advance(job, "done");
      } else failHere(h, job, message);
      return;
    }
  }
}

const repoName = (remoteUrl: string) =>
  parseRemote(remoteUrl)?.split("/")[1] ?? basename(remoteUrl).replace(/\.git$/, "");

async function doPrepare(h: Handoffs, job: DestJob<"prepare">) {
  const st = job.state;
  const p = st.prepare;

  await timed(h.s, st.timings, "prepare", async () => {
    if (!st.main) {
      const project = await findProject(h, p.remoteUrl);
      if (project) {
        st.projectId = project.id;
        st.main = project.workspaceRoot;
        st.setupCommand = project.scripts.find((s) => s.runOnWorktreeCreate)?.command;
      } else {
        const clone = await cloneProject(h, p.remoteUrl);
        st.projectId = clone.projectId;
        st.main = clone.main;
        st.setupCommand = clone.setupCommand;
        st.created = true;
        if (!p.worktree) st.cwd = clone.main;
      }
      h.save(job);
    }
    if (!st.cwd) await workspace(h, job, st.main, p.baseSha);
    // A clone made here, or a project with no session here yet: link its skills before the thread continues.
    if (st.cwd) h.register([{ path: st.cwd }]);
  });

  if (job.step === "prepare") h.advance(job, "prepared");
}

/** This node's T3 project for the repository, matched by `owner/repo` of its origin. */
async function findProject(h: Handoffs, remoteUrl: string) {
  if (!parseRemote(remoteUrl)) return undefined;
  const { projects } = await t3Client(h.s).shell();
  const same = await Promise.all(
    projects.map((p) => existsSync(p.workspaceRoot) && sameRepo(p.workspaceRoot, remoteUrl)),
  );
  return projects.find((_, i) => same[i]);
}

/** Whether the checkout at `dir` has `remoteUrl`'s repository as its origin. */
async function sameRepo(dir: string, remoteUrl: string) {
  const want = parseRemote(remoteUrl)?.toLowerCase();
  return !!want && parseRemote(await originOf(dir))?.toLowerCase() === want;
}

/** Clone the repository with this node's own git credentials and make it a T3 project. A clone an earlier attempt
 * finished is used again; one cut short (a stop, a crash) lives under a temporary name and is replaced. */
export async function cloneProject(h: Handoffs, remoteUrl: string) {
  const repo = repoName(remoteUrl);
  const dir = await cloneTarget(h, repo, (d) => sameRepo(d, remoteUrl));
  if (!existsSync(dir)) {
    const partial = join(h.options.cloneDir, `.${basename(dir)}.cloning`);
    rmSync(partial, { recursive: true, force: true });
    await git(h.options.cloneDir, ["clone", remoteUrl, partial], undefined, { signal: h.signal });
    renameSync(partial, dir);
  }
  const projectId = await createT3Project(t3Client(h.s), repo, dir);
  return { projectId, main: dir, setupCommand: repoSetupCommand(dir) };
}

/** A new T3 project has no scripts of its own: the setup script of a fresh clone is the one the repository shares in
 * its `t3.json`. */
function repoSetupCommand(dir: string) {
  const t3json = z
    .object({
      scripts: z.array(z.object({ command: z.string(), runOnWorktreeCreate: z.boolean().optional() }).passthrough()),
    })
    .passthrough();
  // A missing or unreadable t3.json means the repository has no setup script.
  try {
    return t3json
      .parse(JSON.parse(readFileSync(join(dir, "t3.json"), "utf8")))
      .scripts.find((s) => s.runOnWorktreeCreate)?.command;
  } catch {
    return undefined;
  }
}

/** The checkout the thread runs in: B's main checkout, a worktree already on the branch (reused, so setup runs once
 * per branch and machine), or a new worktree from `start`. Without a start commit yet, wait for the code. */
async function workspace(h: Handoffs, job: DestJob<"prepare" | "apply">, main: string, startAt: string | null) {
  const st = job.state;
  const p = st.prepare;
  const use = (cwd: string) => {
    st.cwd = cwd;
    const left = leftovers.get(h.s, cwd);
    st.created ||= left?.created;
    st.needsSetup ||= left?.needsSetup;
    st.earlier = left?.code;
    h.save(job);
    leftovers.set(h.s, cwd, undefined);
  };

  if (!p.worktree) return use(main);
  const existing = p.branch && (await worktrees(main)).find((w) => w.branch === p.branch && existsSync(w.path));
  if (existing) return use(existing.path);
  if (!startAt || !(await ensureCommit(main, startAt, h.signal))) return;

  const repo = basename(main);
  const path = join(h.options.worktreesDir, repo, `${repo}-${job.id.slice(0, 8)}`);
  mkdirSync(join(h.options.worktreesDir, repo), { recursive: true });
  if (!existsSync(path)) await addWorktree(main, path, p.branch, startAt);
  st.created = true;
  use(path);
}

/** The project's setup script (`runOnWorktreeCreate`) in the background, as T3 runs it. Only for a checkout made here:
 * a reused worktree already has its dependencies. A failure is a warning, not a failed handoff. */
function startSetup(h: Handoffs, id: string, command: string | undefined, main: string, cwd: string) {
  if (!command) return;

  const previous = h.setups.get(id) ?? Promise.resolve({ warnings: [], timings: [] });
  h.setups.set(
    id,
    previous.then(async (notes) => {
      const elapsed = startTimer();
      try {
        const child = Bun.spawn([process.env.SHELL || "/bin/sh", "-lc", command], {
          cwd,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
          detached: true,
          env: {
            ...process.env,
            T3CODE_PROJECT_ROOT: main,
            ...(cwd !== main && { T3CODE_WORKTREE_PATH: cwd }),
            COLORTERM: "",
          },
        });
        // A setup still running at its timeout (fifteen minutes unless set) is stopped with its group.
        const timer = setTimeout(() => killGroup(child), h.options.setupTimeoutMs ?? 15 * 60_000);
        h.setupProcesses.set(id, child);
        const stderr = new Response(child.stderr).text();
        const code = await child.exited;
        clearTimeout(timer);
        h.setupProcesses.delete(id);
        // Done when the script exits: something it left running in the background may hold stderr open for good.
        const err = await Promise.race([stderr, sleep(1000).then(() => "")]);
        if (code !== 0) {
          const last = outputLine(err);
          notes.warnings.push(`Setup in ${cwd} failed (exit ${code})${last ? `: ${last}` : ""}`);
        }
      } catch (e) {
        notes.warnings.push(`Setup in ${cwd} could not start: ${getErrorMessage(e)}`);
      }
      notes.timings.push({ step: "setup", node: h.s.nodeId, ms: Math.round(elapsed()) });
      return notes;
    }),
  );
}

async function apply(h: Handoffs, job: DestJob<"apply">) {
  const st = job.state;
  const m = st.manifest;
  const main = st.main;

  await timed(h.s, st.timings, "apply", async () => {
    const present = m.bundle
      ? await fetchBundle(main, join(h.dir(job.id), "files", "bundle"), job.id, h.signal)
      : await ensureCommit(main, m.snapshot.sha, h.signal);
    // The code builds on a commit origin no longer has (a force-push): nothing here can recover it.
    if (!present) {
      throw new T3Error(
        "the thread's code builds on a commit that is not on origin; push or fetch its branch on the source, then hand it off again",
      );
    }

    if (!st.cwd) await workspace(h, job, main, m.headSha);
    const cwd = st.cwd;
    if (!cwd) throw new T3Error("could not create a worktree for the thread");

    const before = await git(cwd, ["rev-parse", "HEAD"]);
    // Parked only while it is exactly what that attempt wrote; a change made here since is this machine's own.
    const earlier = st.earlier?.sessionId === m.sessionId ? st.earlier : undefined;
    const parkedEarlier = `agentgate: left by a failed handoff (${job.id})`;
    if (earlier && !st.restoring) await stashIfUnchanged(cwd, earlier.snapshot, parkedEarlier);
    const sentHead = cwd !== main ? (earlier?.headSha ?? h.s.local(sessionNote.head(m.sessionId))) : undefined;
    const { kept, replaced } = await moveToSource(cwd, m.branch, m.headSha, m.snapshot, {
      resumed: st.restoring,
      sentHead,
      restoring: () => {
        st.restoring = true;
        h.save(job);
      },
    });
    st.codeTaken = !kept;
    if (kept) {
      st.warnings.push(`Kept ${h.s.nodeId}'s code in ${cwd}: ${kept}`);
      const edits = carried(m);
      if (edits.length) st.warnings.push(`Your changes to ${edits.join(", ")} stayed on ${st.source} with the code`);
    } else {
      if (replaced.length) {
        const more = replaced.length > 5 ? ` and ${replaced.length - 5} more` : "";
        const names = replaced.slice(0, 5).join(", ") + more;
        st.warnings.push(
          `Replaced ${h.s.nodeId}'s own ${names} in ${cwd} with the versions from ${m.source}; ${h.s.nodeId}'s are in git stash`,
        );
      }

      // The source still had those changes and has sent them again, or newer ones.
      if (earlier) await dropStash(cwd, parkedEarlier);
      await placeEdits(h, job, cwd);
      // Fill synced files before setup for repos without buncargo (buncargo repos pull after setup installs buncargo).
      if (!existsSync(join(await checkoutTop(cwd), "dev.config.ts"))) await fillFiles(h, job, cwd);

      // Run setup once after the arriving code and env files are in place, overlapping with place and import.
      if (st.created || st.needsSetup || (await manifestsChanged(cwd, before, m.snapshot.sha))) {
        st.needsSetup = true;
        h.save(job);
        startSetup(h, job.id, st.setupCommand, main, cwd);
      }

      // The thread came back: the changes and head this machine recorded when it left are superseded by the arriving code.
      if (sentHead) h.s.setLocal(sessionNote.head(m.sessionId), undefined);
      const parked = h.s.local(sessionNote.stash(m.sessionId));
      if (parked) {
        await dropStash(cwd, parked);
        h.s.setLocal(sessionNote.stash(m.sessionId), undefined);
      }
    }
    await dropRef(main, job.id);
  });
  h.advance(job, "place");
}

/** The source checkout's own edits to gitignored files, written once the code moved here. They then differ from the file
 * store, so buncargo keeps them as local edits. A file this checkout edited itself is kept, with a warning. */
async function placeEdits(h: Handoffs, job: DestJob<"apply">, cwd: string) {
  const st = job.state;
  const edits = carried(st.manifest);
  if (!edits.length) return;
  cwd = await checkoutTop(cwd);
  const key = await checkoutKey(cwd);
  const kept = edits.filter(
    (path) =>
      !placeEdit(
        h.options.filesRoot,
        key,
        cwd,
        path,
        readFileSync(join(h.dir(job.id), "files", "checkout-files", path)),
      ),
  );
  if (kept.length)
    st.warnings.push(
      `Kept ${h.s.nodeId}'s own ${kept.join(", ")} in ${cwd}; the changes from ${st.source} to them are not there`,
    );
}

/** The thread on this node that already holds the session: the one it had before the thread left (a round trip), or
 * the one an earlier import created. T3's import only knows its own imports, so asking it again would duplicate a
 * thread this node created itself. */
async function knownThread(h: Handoffs, call: Call, importId: string, sessionId: string) {
  // A candidate counts only while T3 still has its thread; a failed read means it does not.
  for (const id of [h.s.local(sessionNote.thread(sessionId)), importedThread(importId, sessionId)]) {
    if (id && (await threadHere(call, id)) === "yes") return id;
  }
  return undefined;
}

/** The id T3 gives the thread it makes for an imported session. */
const importedThread = (importId: string, sessionId: string) => `import:${importId}:${sessionId}`;

const threadHere = (call: Call, id: string) =>
  projection(call, id).then(
    (p) => (p.thread.deletedAt ? "deleted" : "yes"),
    () => "no",
  );

/** The same provider instance as on the source when this T3 Code has one by that id, else the driver's default one. */
async function instance(h: Handoffs, call: Call, st: DestJob<"place">["state"], driver: SessionDriver) {
  if (!st.instanceId || !st.claudeHome) {
    const id = st.manifest.modelSelection.instanceId;
    const found = await providerInstance(
      call,
      driver,
      typeof id === "string" ? id : undefined,
      defaultHome(h.options, driver),
    );
    st.instanceId = found.instanceId;
    st.claudeHome = found.home;
    st.importId = found.importId;
  }
  return { instanceId: st.instanceId, home: st.claudeHome, importId: st.importId ?? st.instanceId };
}

async function place(h: Handoffs, job: DestJob<"place">) {
  const st = job.state;
  const m = st.manifest;
  await timed(h.s, st.timings, "place", async () => {
    const { home } = await t3Client(h.s).rpc(async (call) => {
      const found = await instance(h, call, st, m.driver);
      st.threadId ??= await knownThread(h, call, found.importId, m.sessionId);
      return found;
    });
    st.imported = !st.threadId;
    h.save(job);

    const from = join(h.dir(job.id), "files", "session");
    const files = m.files.filter((f) => f.path.startsWith("session/")).map((f) => f.path.slice(8));
    // T3 imports from the main checkout; the session resumes in the checkout the thread runs in.
    await sessionProviders[m.driver].place(home, m.sessionId, from, files, {
      cwd: st.cwd,
      oldPaths: m.oldPaths,
      ...(st.imported && { importCwd: st.main }),
    });
  });
  h.advance(job, "import");
}

async function importThread(h: Handoffs, job: DestJob<"import">) {
  const st = job.state;
  const m = st.manifest;
  const instanceId = st.instanceId;
  const importId = st.importId ?? instanceId;
  await timed(h.s, st.timings, "import", () =>
    t3Client(h.s).rpc(async (call) => {
      // T3 Code has the thread from the import, or before a thread brought back is unarchived: from then on a failure
      // leaves it here with a warning, and the source can no longer take it back.
      const live = () => {
        st.live = true;
        h.save(job);
      };
      if (st.imported) {
        await call("agentSessions.import", { projectId: st.projectId });
        // Imported threads are named after the session.
        st.threadId = await knownThread(h, call, importId, m.sessionId);
        // Older T3 Code builds may need a full scan before import sees a newly placed transcript.
        if (!st.threadId) {
          await call("agentSessions.scan", {});
          await call("agentSessions.import", { projectId: st.projectId });
          st.threadId = await knownThread(h, call, importId, m.sessionId);
        }
      }
      const threadId = st.threadId;
      if (!threadId) {
        const deleted = (await threadHere(call, importedThread(importId, m.sessionId))) === "deleted";
        throw new T3Error(
          deleted
            ? `this thread was deleted in T3 Code on ${h.s.nodeId}, which does not import its session a second time`
            : `T3 Code on ${h.s.nodeId} did not import the session`,
        );
      }
      if (st.imported) live();
      else await copyHistory(h, job, threadId);

      const p = await projection(call, threadId);
      live();
      if (p.thread.archivedAt) await dispatch(call, { type: "thread.unarchive", threadId });
      // T3 files every imported session under Settled, out of the sidebar's active list.
      if (p.thread.settledOverride === "settled")
        await dispatch(call, { type: "thread.unsettle", threadId, reason: "user" });
      await dispatch(call, {
        type: "thread.metadata.update",
        threadId,
        worktreePath: st.cwd !== st.main ? st.cwd : null,
        branch: m.branch,
        title: m.title,
      });
      await dispatch(call, { type: "thread.runtime-mode.set", threadId, runtimeMode: m.runtimeMode });
      await dispatch(call, { type: "thread.interaction-mode.set", threadId, interactionMode: m.interactionMode });
      await dispatch(call, {
        type: "thread.model-selection.set",
        threadId,
        modelSelection: { ...m.modelSelection, instanceId },
      });
    }),
  );

  if (st.imported) await sessionProviders[m.driver].afterImport(st.claudeHome, m.sessionId, st.cwd, st.main);
  h.advance(job, "continue");
}

/** A reused thread lacks what the session got on other machines since it left here: write those messages into its
 * T3 Code history (see history.ts). Never fails the handoff; the agent has them in its session either way. */
async function copyHistory(h: Handoffs, job: DestJob<"import">, threadId: string) {
  const st = job.state;
  const m = st.manifest;
  const from = Number(h.s.local(sessionNote.lines(m.sessionId)));
  // Off, a dev daemon, or a thread that left here before agentgate counted its session's records.
  if (!h.s.settings().t3HandoffHistory || !h.options.t3StateDir || !(from > 0)) return;
  try {
    const now = new Date(h.s.now()).toISOString();
    // The session's transcript is its first file.
    const transcript = m.files.find((f) => f.path.startsWith("session/"));
    if (!transcript) throw new HistoryError("the session's transcript did not arrive");
    const messages = await sessionMessages(
      Bun.file(join(h.dir(job.id), "files", transcript.path)),
      from,
      now,
      m.driver,
    );
    if (!messages) throw new HistoryError("the session was rewritten there");
    await appendToThread(t3Database(h.options.t3StateDir, t3State(h.s).url), threadId, job.id, messages, now);
  } catch (e) {
    st.warnings.push(
      `The messages from ${st.source} are not in this thread's history in T3 Code (${getErrorMessage(e)}); the agent still has them. agentgate t3 history off stops copying them.`,
    );
  }
}

/** After reporting `imported`: wait for setup, fill buncargo checkout files, and let a working agent go on. */
async function carryOn(h: Handoffs, job: DestJob<"continue">) {
  const st = job.state;
  // The daemon stopped during setup, which stopped it too: run it again before the agent goes on.
  if (!h.setups.has(job.id) && (st.needsSetup || st.created) && !st.setupDone)
    startSetup(h, job.id, st.setupCommand, st.main, st.cwd);
  const setup = await Promise.race([h.setups.get(job.id), h.closing.then(() => "closed" as const)]);
  if (setup === "closed") return;
  h.setups.delete(job.id);
  st.setupDone = true;
  if (setup) {
    st.warnings.push(...setup.warnings);
    st.timings.push(...setup.timings);
  }
  h.save(job);

  await fillFiles(h, job, st.cwd);

  const m = st.manifest;
  const next = [m.wasWorking ? CONTINUE : "", m.background?.length ? restartTasks(m.background) : ""]
    .filter(Boolean)
    .join("\n\n");
  if (next && !st.continued) {
    await timed(h.s, st.timings, "continue", () =>
      t3Client(h.s).rpc(async (call) => {
        st.continued = true;
        h.save(job);
        const status = await turnOrRetry(h, call, st.threadId, next);
        if (status === "failed") {
          st.warnings.push(`Could not continue the agent on ${h.s.nodeId}; open the thread in T3 Code there`);
          h.save(job);
        }
      }),
    );
  }
  if (h.closed) return;

  // Behind whatever runs now, in order, as the user queued them. T3 starts the first at once if the thread is idle.
  const queued = m.queued ?? [];
  if ((st.requeued ?? 0) < queued.length) {
    await timed(h.s, st.timings, "queue", () =>
      t3Client(h.s).rpc(async (call) => {
        for (const [i, text] of queued.entries()) {
          if (i < (st.requeued ?? 0)) continue;
          st.requeued = i + 1;
          h.save(job);
          await sendMessage(call, st.threadId, text, "queue_after_active");
        }
      }),
    );
  }

  rmSync(h.dir(job.id), { recursive: true, force: true });
  h.advance(job, "done");
}

/** The repository's checkout files into the checkout: run before setup for non-buncargo repos, and after setup
 * (once buncargo is installed) for buncargo repos. A failure is a warning. */
async function fillFiles(h: Handoffs, job: DestJob<"apply" | "continue">, cwd: string) {
  const st = job.state;
  const root = h.options.filesRoot;
  if (!root || st.filled) return;
  try {
    cwd = await checkoutTop(cwd);
    const key = await checkoutKey(cwd);
    if (st.created) rememberCheckout(h.s, cwd, key);
    await fillCheckout(root, cwd, key);
  } catch (e) {
    st.warnings.push(`The repository's gitignored files are not in ${cwd}: ${getErrorMessage(e)}`);
  }
  st.filled = true;
  h.save(job);
}

async function turnOrRetry(h: Handoffs, call: Call, threadId: string, text: string): Promise<string> {
  const first = await turn(h, call, threadId, text);
  if (first !== "failed") return first;
  await sleep(h.options.retryPauseMs ?? RETRY_PAUSE);
  return turn(h, call, threadId, text);
}

async function turn(h: Handoffs, call: Call, threadId: string, text: string): Promise<string> {
  const messageId = await sendMessage(call, threadId, text, "start_immediately");
  const deadline = h.s.now() + FIRST_TURN;
  for (;;) {
    const r = (await projection(call, threadId)).runs.find((candidate) => candidate.userMessageId === messageId);
    if (r && TERMINAL.has(r.status)) return r.status;
    if (h.s.now() > deadline || h.closed) return r?.status ?? "unknown";
    await sleep(h.pollMs);
  }
}
