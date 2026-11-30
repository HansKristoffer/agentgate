import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repos, sh, tmp, removeTmp } from "./fixtures/git.ts";
import { CheckoutFiles } from "../src/checkout-files.ts";
import { newWorktree } from "../src/daemon.ts";
import { host } from "../src/logins.ts";
import { SkillLinks } from "../src/skill-links.ts";
import { Store } from "../src/store.ts";
import { WorktreeWatcher } from "../src/worktree-watch.ts";

const home = host.home;
const open: { close(): void }[] = [];
afterEach(() => {
  for (const o of open.splice(0)) o.close();
  host.home = home;
});
afterAll(removeTmp);
/** The OS starts a watch asynchronously (FSEvents on macOS): an event in its first moments can be missed. */
const settle = () => Bun.sleep(100);

/** Resolves with the next path the watcher reports, or "timeout". */
function watcher(root: string) {
  const seen: string[] = [];
  let wake = () => {};
  const w = new WorktreeWatcher(
    () => root,
    (path) => {
      seen.push(path);
      wake();
    },
    [50, 200],
  );
  open.push(w);
  const next = (ms = 2000) =>
    new Promise<string>((resolve) => {
      if (seen.length) return resolve(seen.shift()!);
      const t = setTimeout(() => resolve("timeout"), ms);
      wake = () => {
        clearTimeout(t);
        resolve(seen.shift()!);
      };
    });
  return { w, next, seen };
}

test("a worktree made under a watched repository folder, or under a repository folder made later, is reported once", async () => {
  const root = tmp();
  mkdirSync(join(root, "kanpla"));
  const { w, next, seen } = watcher(root);
  w.refresh();
  await settle();

  // `git worktree add` makes the folder, then writes its .git.
  const wt = join(root, "kanpla", "feature");
  mkdirSync(wt);
  writeFileSync(join(wt, ".git"), "gitdir: x\n");
  expect(await next()).toBe(wt);
  // Writes inside the worktree, and a folder that never becomes one, are not reported.
  writeFileSync(join(wt, "file.txt"), "x");
  mkdirSync(join(root, "kanpla", "notes"));
  expect(await next(500)).toBe("timeout");

  // A repository's first worktree makes its folder too.
  const first = join(root, "backend", "fix");
  mkdirSync(first, { recursive: true });
  writeFileSync(join(first, ".git"), "gitdir: x\n");
  expect(await next()).toBe(first);

  // Closed: nothing more is reported.
  w.close();
  const late = join(root, "backend", "late");
  mkdirSync(late);
  writeFileSync(join(late, ".git"), "gitdir: x\n");
  await Bun.sleep(400);
  expect(seen).toEqual([]);
});

test("a root that does not exist yet is watched once a refresh finds it", async () => {
  const root = join(tmp(), "worktrees");
  const { w, next } = watcher(root);
  w.refresh();
  await settle();
  mkdirSync(join(root, "repo"), { recursive: true });
  w.refresh();
  await settle();
  const wt = join(root, "repo", "a");
  mkdirSync(wt);
  writeFileSync(join(wt, ".git"), "gitdir: x\n");
  expect(await next()).toBe(wt);
});

test("a new T3 Code worktree gets its repository's synced files and Infisical profile without a session reporting it", async () => {
  const s = new Store(":memory:");
  s.setLocal("node", "a");
  open.push(s);
  const { main, url } = repos("main");
  const project = url.match(/github\.com\/(.+)\.git$/)![1]!;

  // The repository's synced files, as buncargo's store keeps them.
  const filesRoot = join(tmp(), "files");
  const store = join(filesRoot, "github.com", project);
  mkdirSync(join(store, "data"), { recursive: true });
  writeFileSync(join(store, "data", ".env"), "STORE=1\n");
  const sha = new Bun.CryptoHasher("sha256").update("STORE=1\n").digest("hex");
  writeFileSync(
    join(store, "manifest.json"),
    JSON.stringify({ version: 1, files: { ".env": { sha256: sha, updatedAt: "2026-10-01T00:00:00.000Z" } } }),
  );
  const files = new CheckoutFiles(s, filesRoot);
  open.push(files);
  files.sync();
  const skills = new SkillLinks(s, null);
  open.push(skills);

  // The repository is bound to an Infisical profile this machine has.
  host.home = tmp();
  mkdirSync(join(host.home, ".infisical"));
  const config = join(host.home, ".infisical", "infisical-config.json");
  writeFileSync(config, JSON.stringify({ profiles: [{ name: "work", email: "me@example.com" }] }));
  s.put("login", "infisical", {
    id: "infisical",
    from: "a",
    account: "me@example.com",
    config: "{}",
    keyring: "session",
    repos: { [project]: "work" },
  });

  const root = tmp();
  const w = new WorktreeWatcher(
    () => root,
    (path) => newWorktree({ s, skills, files }, path, true),
  );
  open.push(w);
  w.refresh();
  await settle();
  const wt = join(root, "repo", "feature");
  sh(main, "worktree", "add", "-b", "feature", wt);

  for (let i = 0; i < 100 && !existsSync(join(wt, ".env")); i++) await Bun.sleep(20);
  expect(readFileSync(join(wt, ".env"), "utf8")).toBe("STORE=1\n");
  expect(JSON.parse(readFileSync(config, "utf8")).directoryProfiles).toEqual({ [wt]: "work", [main]: "work" });
});
