import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { runProcess } from "./runtime.ts";

/** Parse `git remote get-url origin` output into `owner/repo`. */
export function parseRemote(url: string): string | undefined {
  // Matches `scheme://user@host:port/path` and scp-style `user@host:path`; the repository is the path's last two segments.
  const m = url.trim().match(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?[^:/]+(?::\d+)?[:/](.+?)(?:\.git)?\/?$/i);
  const path = m?.[1]?.replace(/^\/+/, "");
  const parts = path?.split("/");
  return parts && parts.length >= 2 ? parts.slice(-2).join("/") : undefined;
}

/**
 * A checkout's origin URL as configured (no `insteadOf` rewriting), or "". A main checkout's `.git/config` is read
 * rather than spawning git, since T3 project sync asks for every project every 30 s. A worktree, whose `.git` is a
 * file, and a folder inside a checkout ask git, which finds the repository above them.
 */
export async function originOf(path: string): Promise<string> {
  const info = await stat(join(path, ".git")).catch(() => undefined);
  if (info?.isDirectory()) {
    const config = await readFile(join(path, ".git", "config"), "utf8").catch(() => "");
    return config.match(/\[remote "origin"\][^[]*?\burl\s*=\s*(.+)/)?.[1]?.trim() ?? "";
  }
  const r = await runProcess(["git", "config", "--get", "remote.origin.url"], { cwd: path, timeoutMs: 5000 }).catch(
    () => undefined,
  );
  return r?.ok ? r.out.trim() : "";
}

/** The git repositories directly inside `dir` whose origin names owner/repo, sorted by path. `worktree` when the
 * folder's `.git` is a file. Throws when `dir` cannot be read. */
export async function scanRepos(dir: string): Promise<{ repo: string; path: string; worktree: boolean }[]> {
  const names = await readdir(dir);
  const found = await Promise.all(
    names
      .filter((name) => !name.startsWith("."))
      .map(async (name) => {
        const path = join(dir, name);
        const info = await stat(join(path, ".git")).catch(() => undefined);
        const repo = info && parseRemote(await originOf(path));
        return repo ? { repo, path, worktree: !info.isDirectory() } : undefined;
      }),
  );
  return found.filter((r) => !!r).sort((a, b) => a.path.localeCompare(b.path));
}
