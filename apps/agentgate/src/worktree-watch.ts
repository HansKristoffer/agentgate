import { existsSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { getErrorMessage } from "hanzio";

const isDir = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};
const children = (dir: string) => {
  try {
    return readdirSync(dir).map((name) => join(dir, name));
  } catch {
    return [];
  }
};

/** Watches T3 Code's worktrees folder (`<root>/<repo>/<worktree>`) two levels deep and never inside a worktree, so a
 * worktree T3 Code just made is reported while its setup script still runs, instead of when its first session starts.
 * A worktree counts once its `.git` file exists; `refresh` (from a periodic pass) catches a root that appears later or
 * moves, and a watcher that failed. */
export class WorktreeWatcher {
  private watchers = new Map<string, FSWatcher>();
  private timers = new Map<string, ReturnType<typeof setTimeout>[]>();
  private reported = new Set<string>();
  private current?: string;
  private closed = false;

  constructor(
    private root: () => string,
    private onWorktree: (path: string) => void,
    private delays = [150, 1000, 5000],
  ) {}

  refresh() {
    if (this.closed) return;
    const root = this.root();
    if (root !== this.current) {
      this.stopWatching();
      this.current = root;
    }
    if (!this.watchDir(root, (name) => this.repoAppeared(join(root, name)))) return;
    for (const repo of children(root)) if (isDir(repo)) this.watchRepo(repo);
  }

  close() {
    this.closed = true;
    this.stopWatching();
  }

  private stopWatching() {
    for (const w of this.watchers.values()) w.close();
    for (const ts of this.timers.values()) ts.forEach(clearTimeout);
    this.watchers.clear();
    this.timers.clear();
    this.reported.clear();
  }

  /** A repository folder made just now may already hold the worktree `git worktree add` created it for. */
  private repoAppeared(repo: string) {
    if (!isDir(repo) || this.watchers.has(repo)) return;
    this.watchRepo(repo);
    for (const tree of children(repo)) this.worktreeChanged(tree);
  }

  private watchRepo(repo: string) {
    // Some platforms name nested paths; only the first segment, the worktree, matters.
    this.watchDir(repo, (name) => this.worktreeChanged(join(repo, name.split(/[\\/]/)[0]!)));
  }

  private watchDir(dir: string, onName: (name: string) => void) {
    if (this.watchers.has(dir)) return true;
    if (!isDir(dir)) return false;
    try {
      const watcher = watch(dir, (_, name) => {
        if (!this.closed && name) onName(String(name));
      });
      watcher.on("error", () => {
        watcher.close();
        if (this.watchers.get(dir) === watcher) this.watchers.delete(dir);
      });
      this.watchers.set(dir, watcher);
      return true;
    } catch {
      return false;
    }
  }

  /** Bounded retries give `git worktree add` time to write the worktree's `.git`. */
  private worktreeChanged(path: string) {
    if (!isDir(path)) {
      this.reported.delete(path);
      return;
    }
    if (this.reported.has(path)) return;
    this.timers.get(path)?.forEach(clearTimeout);
    const timers = this.delays.map((ms) => {
      const t = setTimeout(() => this.check(path), ms);
      t.unref?.();
      return t;
    });
    this.timers.set(path, timers);
  }

  private check(path: string) {
    if (this.closed || this.reported.has(path) || !existsSync(join(path, ".git"))) return;
    this.reported.add(path);
    this.timers.get(path)?.forEach(clearTimeout);
    this.timers.delete(path);
    try {
      this.onWorktree(path);
    } catch (e) {
      console.error(`worktrees: ${path}: ${getErrorMessage(e)}`);
    }
  }
}
