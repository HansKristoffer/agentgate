import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
} from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { escapeRegExp } from "hanzio";
import { dirname, join, relative, sep } from "node:path";

/** Native session files of a provider: where they live, and how to place them under another checkout. T3 Code's
 * session import reads Claude Code and Codex homes (and Pi's, which handoffs do not move); it cannot import
 * Antigravity sessions, so those threads stay where they are. */
interface SessionProvider {
  /** Files relative to `root`, the session's transcript first; undefined when the session is not in this home. Throws
   * for a session that cannot move. */
  locate(home: string, sessionId: string, cwd: string): { root: string; files: string[] } | undefined;
  /** Copy received files (relative to `from`) so the session resumes in `to.cwd`, rewriting recorded paths in
   * `to.oldPaths`. With `to.importCwd`, T3 Code is about to import the session from that checkout (the project's main
   * one), so it must find the transcript there too. */
  place(
    home: string,
    sessionId: string,
    from: string,
    files: string[],
    to: { cwd: string; oldPaths: string[]; importCwd?: string },
  ): Promise<void>;
  /** After T3 imported it from `importCwd`: leave the session only as it resumes in `cwd`. */
  afterImport(home: string, sessionId: string, cwd: string, importCwd: string): Promise<void>;
  /** Whether a received relative path belongs to the session. */
  accepts(sessionId: string, file: string): boolean;
}

// Session ids become file names; anything else could escape the projects directory.
export const SAFE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const KEY_MAX = 200;

/** The directory name Claude Code keeps a cwd's sessions under (`<home>/projects/<key>`). Mirrors the SDK:
 * non-alphanumerics become `-`, and long paths are cut and suffixed with a hash so they stay unique. */
export function claudeProjectKey(cwd: string): string {
  const sanitized = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (sanitized.length <= KEY_MAX) return sanitized;
  let hash = 0;
  for (let i = 0; i < cwd.length; i++) hash = ((hash << 5) - hash + cwd.charCodeAt(i)) | 0;
  return `${sanitized.slice(0, KEY_MAX)}-${Math.abs(hash).toString(36)}`;
}

// The CLI resolves its cwd before deriving the key (macOS reports /tmp as /private/tmp).
export function realPath(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return path; // a checkout that is gone was recorded under the path itself
  }
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return (readdirSync(dir, { recursive: true }) as string[])
    .sort()
    .filter((f) => lstatSync(join(dir, f)).isFile())
    .map((f) => f.split(sep).join("/"));
}

/** Replace `"cwd": "<old>"` values without re-serializing: other fields keep their exact bytes, and tool inputs
 * that mention a path are left alone. Escaped occurrences inside other strings do not match. */
export function rewriteCwd(text: string, oldPaths: string[], to: string): string {
  let out = text;
  for (const from of new Set(oldPaths)) {
    if (from === to) continue;
    const literal = escapeRegExp(JSON.stringify(from));
    out = out.replace(
      new RegExp(`(?<!\\\\)"cwd"(\\s*):(\\s*)${literal}`, "g"),
      (_m, a: string, b: string) => `"cwd"${a}:${b}${JSON.stringify(to)}`,
    );
  }
  return out;
}

/** A file's text as it streams in, cut at line breaks: the pieces of all yields together are `text.split("\n")`. A
 * transcript can be hundreds of megabytes, which read or split whole would stall every other stream. */
export async function* splitLines(file: Blob): AsyncGenerator<string[]> {
  const decoder = new TextDecoder();
  // A line longer than a read: kept in parts, so joining it is linear.
  let partial: string[] = [];
  for await (const bytes of file.stream()) {
    const text = decoder.decode(bytes, { stream: true });
    const end = text.lastIndexOf("\n");
    if (end < 0) {
      partial.push(text);
      continue;
    }
    const lines = text.slice(0, end).split("\n");
    lines[0] = partial.join("") + lines[0];
    partial = [text.slice(end + 1)];
    yield lines;
  }
  yield [partial.join("") + decoder.decode()];
}

/** Copy `from` to `target`, rewriting recorded cwds in `.jsonl` transcripts (`rewriteCwd`, line by line, which a match
 * never spans) and copying other files (such as binary tool-result images) byte-for-byte. Renames into place so a
 * symlink at `target` is replaced rather than followed. */
async function placeFile(from: string, target: string, oldPaths: string[], cwd: string) {
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  const out = await open(temp, "wx", 0o600);
  try {
    if (target.endsWith(".jsonl")) {
      let first = true;
      for await (const lines of splitLines(Bun.file(from))) {
        await out.write((first ? "" : "\n") + rewriteCwd(lines.join("\n"), oldPaths, cwd));
        first = false;
      }
    } else {
      for await (const chunk of Bun.file(from).stream()) await out.write(chunk);
    }
    await out.sync();
    await rename(temp, target);
  } finally {
    await out.close();
    await rm(temp, { force: true });
  }
}

/** Create `dir` under `root` without passing through a symlink, so placed files stay inside the provider's home. */
function safeDir(root: string, dir: string) {
  const rel = relative(root, dir);
  if (rel.startsWith("..") || rel.startsWith(sep)) throw new Error("session path escapes the provider's home");
  let current = root;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    let isDir: boolean;
    try {
      isDir = lstatSync(current).isDirectory();
    } catch {
      mkdirSync(current, { mode: 0o700 }); // missing: create it here, never through a link
      continue;
    }
    if (!isDir) throw new Error(`${current} is not a directory`);
  }
}

export const claudeSessions: SessionProvider = {
  locate(home, sessionId, cwd) {
    if (!SAFE_ID.test(sessionId)) return undefined;
    const projects = join(home, "projects");
    // The session may have started in another directory of this home.
    const keys = [
      claudeProjectKey(realPath(cwd)),
      claudeProjectKey(cwd),
      ...(existsSync(projects) ? readdirSync(projects) : []),
    ];
    for (const key of keys) {
      const root = join(projects, key);
      if (!existsSync(join(root, `${sessionId}.jsonl`))) continue;
      return {
        root,
        files: [`${sessionId}.jsonl`, ...filesUnder(join(root, sessionId)).map((f) => `${sessionId}/${f}`)],
      };
    }
    return undefined;
  },
  async place(home, sessionId, from, files, { cwd, oldPaths, importCwd }) {
    const placeUnder = async (dir: string, which: string[]) => {
      const root = join(home, "projects", claudeProjectKey(realPath(dir)));
      mkdirSync(home, { recursive: true, mode: 0o700 });
      safeDir(home, root);
      for (const file of which) {
        if (!this.accepts(sessionId, file)) throw new Error(`unexpected session file ${file}`);
        const target = join(root, file);
        safeDir(home, dirname(target));
        await placeFile(join(from, file), target, oldPaths, dir);
      }
    };
    // Claude resumes from the key of the checkout the thread runs in. T3 imports only a top-level transcript, so
    // subagent and tool-result files are never duplicated under the main checkout.
    await placeUnder(cwd, files);
    if (importCwd && importCwd !== cwd)
      await placeUnder(
        importCwd,
        files.filter((f) => f === `${sessionId}.jsonl`),
      );
  },
  // The copy under the main checkout goes: left behind, a later import there could pick up the stale transcript.
  async afterImport(home, sessionId, cwd, importCwd) {
    if (!SAFE_ID.test(sessionId) || importCwd === cwd) return;
    const root = join(home, "projects", claudeProjectKey(realPath(importCwd)));
    rmSync(join(root, `${sessionId}.jsonl`), { force: true });
    rmSync(join(root, sessionId), { recursive: true, force: true });
    try {
      rmdirSync(root);
    } catch {
      // Other sessions still live under this key, or it is already gone.
    }
  },
  accepts(sessionId, file) {
    return (
      SAFE_ID.test(sessionId) &&
      safeRelative(file) &&
      (file === `${sessionId}.jsonl` || file.startsWith(`${sessionId}/`))
    );
  },
};

const rolloutDay = /^\d{2}(\d{2})?$/;

/** The first line of a file, `session_meta` in a rollout, which carries Codex's instructions and can be large. */
function firstLine(path: string, max = 8 * 1024 * 1024): string {
  const fd = openSync(path, "r");
  try {
    const chunks: Buffer[] = [];
    let read = 0;
    while (read < max) {
      const buffer = Buffer.alloc(256 * 1024);
      const n = readSync(fd, buffer, 0, buffer.length, read);
      if (n === 0) break;
      const end = buffer.subarray(0, n).indexOf(10);
      chunks.push(buffer.subarray(0, end >= 0 ? end : n));
      if (end >= 0) break;
      read += n;
    }
    return Buffer.concat(chunks).toString();
  } finally {
    closeSync(fd);
  }
}

/** The session's rollout relative to `<home>/sessions`, newest days first. */
function findRollout(home: string, sessionId: string): string | undefined {
  if (!SAFE_ID.test(sessionId)) return undefined;
  const sessions = join(home, "sessions");
  const file = new RegExp(`^rollout-[A-Za-z0-9_-]+-${sessionId}\\.jsonl(\\.zst)?$`);
  const list = (dir: string) => {
    try {
      return readdirSync(join(sessions, dir))
        .filter((name) => rolloutDay.test(name))
        .sort()
        .reverse();
    } catch {
      return [];
    }
  };
  for (const year of list(""))
    for (const month of list(year))
      for (const day of list(join(year, month))) {
        let names: string[];
        try {
          names = readdirSync(join(sessions, year, month, day));
        } catch {
          continue;
        }
        const found = names.filter((name) => file.test(name)).sort()[0]; // the plain one before its .zst
        if (found && lstatSync(join(sessions, year, month, day, found)).isFile())
          return `${year}/${month}/${day}/${found}`;
      }
  return undefined;
}

/** Codex keeps one append-only rollout per session, `sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`, with the cwd in its
 * `session_meta` and `turn_context` records, and finds it by id wherever it sits under `sessions/` (no index needed;
 * `thread/resume` takes the cwd from T3 Code). Compressed (`.jsonl.zst`) rollouts and forks, which read the start of
 * another rollout (`history_base` in `session_meta`), are refused. */
export const codexSessions: SessionProvider = {
  locate(home, sessionId) {
    const rollout = findRollout(home, sessionId);
    if (!rollout) return undefined;
    if (rollout.endsWith(".zst")) throw new Error("its Codex session is compressed, which a handoff cannot move yet");
    const root = join(home, "sessions");
    let meta: { payload?: { history_base?: unknown } } | undefined;
    try {
      meta = JSON.parse(firstLine(join(root, rollout)));
    } catch {
      // Not a record Codex wrote first; Codex itself decides what to make of it.
    }
    if (meta?.payload?.history_base)
      throw new Error("it is a fork of another Codex session, which a handoff cannot move yet");
    return { root, files: [rollout] };
  },
  async place(home, sessionId, from, files, { cwd, oldPaths, importCwd }) {
    const [file, ...rest] = files;
    if (!file || rest.length || !this.accepts(sessionId, file)) throw new Error(`unexpected session files ${files}`);
    // One rollout per id: a copy elsewhere would leave Codex two to choose from, so an earlier one is replaced in place,
    // and an earlier compressed one makes way for this one.
    const earlier = findRollout(home, sessionId);
    const target = join(home, "sessions", earlier && !earlier.endsWith(".zst") ? earlier : file);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    safeDir(home, dirname(target));
    // T3 imports a rollout into the project its recorded cwd belongs to (older builds only the main checkout).
    await placeFile(join(from, file), target, oldPaths, importCwd ?? cwd);
    if (earlier?.endsWith(".zst")) rmSync(join(home, "sessions", earlier), { force: true });
  },
  // The one rollout is the session: once imported, its cwds move on to the checkout it resumes in, which Codex falls
  // back to when T3 resumes it without one.
  async afterImport(home, sessionId, cwd, importCwd) {
    const rollout = findRollout(home, sessionId);
    if (!rollout || rollout.endsWith(".zst") || cwd === importCwd) return;
    const path = join(home, "sessions", rollout);
    await placeFile(path, path, [importCwd], cwd);
  },
  accepts(sessionId, file) {
    return (
      SAFE_ID.test(sessionId) &&
      safeRelative(file) &&
      new RegExp(`^\\d{4}/\\d{2}/\\d{2}/rollout-[A-Za-z0-9_-]+-${sessionId}\\.jsonl$`).test(file)
    );
  },
};

/** The node protocol that takes Codex sessions in a handoff (see NODE_PROTOCOL in remote.ts). */
export const CODEX_PROTOCOL = 17;

/** T3 Code's provider drivers whose sessions a handoff moves. */
export const sessionProviders = { claudeAgent: claudeSessions, codex: codexSessions };
export type SessionDriver = keyof typeof sessionProviders;

export const isSessionDriver = (driver: string | undefined): driver is SessionDriver =>
  !!driver && Object.hasOwn(sessionProviders, driver);

/** The session files of a thread on `driver`, or undefined for a driver a handoff cannot move. */
export const sessionProvider = (driver: string): SessionProvider | undefined =>
  isSessionDriver(driver) ? sessionProviders[driver] : undefined;

/** Why a thread on a driver that cannot move (see `isSessionDriver`) cannot be handed off. */
export function unmovable(driver: string | undefined): string {
  if (driver === "antigravity")
    return "Antigravity threads cannot be handed off yet: T3 Code cannot import Antigravity sessions";
  return "only Claude Code and Codex threads can be handed off";
}

/** A relative path with plain segments: no absolute paths, `..`, empty segments or backslashes. */
export function safeRelative(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 1024 &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}
