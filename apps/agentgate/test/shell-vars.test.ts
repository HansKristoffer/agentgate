import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { tmp, removeTmp } from "./fixtures/git.ts";
import {
  autoSetupShell,
  host,
  noteStaleServices,
  setShellVars,
  setupShell,
  shellEnvText,
  shellVarsStatus,
  writeShellEnv,
} from "../src/shell-vars.ts";
import { Store, exportBackup } from "../src/store.ts";

afterAll(removeTmp);

const stores: Store[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});
function node(name: string, protocol = 14) {
  const s = new Store(":memory:");
  s.setLocal("node", name);
  s.put("node", name, { id: name, protocol });
  stores.push(s);
  return s;
}
const copy = (from: Store, to: Store) => {
  for (const r of from.changePage(0).records) to.merge(r);
};

const real = { ...host };
let calls: string[][];
beforeEach(() => {
  calls = [];
  Object.assign(host, {
    home: tmp(),
    platform: "linux",
    shell: () => "/bin/bash",
    systemctl: (args: string[]) => {
      calls.push(args);
      return args[0] === "show-environment" ? "HOME=/x\n" : "";
    },
  });
});
afterEach(() => Object.assign(host, real));

test("a variable is named like a shell's, never one the system sets, and waits for every machine to know the kind", () => {
  const s = node("a");
  expect(() => setShellVars(s, { "MY-TOKEN": "x" })).toThrow("not a variable name");
  expect(() => setShellVars(s, { PATH: "x" })).toThrow("can't be shared");
  expect(() => setShellVars(s, { LD_PRELOAD: "x" })).toThrow("can't be shared");
  expect(() => setShellVars(s, { A: "x\0y" })).toThrow("NUL");

  s.put("node", "old", { id: "old", protocol: 13 });
  expect(() => setShellVars(s, { TOKEN: "x" })).toThrow("Update agentgate on old first");
});

test("the file gives every POSIX shell each value exactly, and a removal leaves the others", () => {
  const s = node("a");
  const tricky = `it's $HOME "quoted" \`cmd\` back\\slash`;
  setShellVars(s, { GITHUB_PACKAGES_AUTH_TOKEN: "ghp_1", TRICKY: tricky });
  const file = join(tmp(), "shell-env.sh");
  expect(writeShellEnv(s, file)).toBe(true);
  expect(writeShellEnv(s, file)).toBe(false);
  expect((lstatSync(file).mode & 0o777).toString(8)).toBe("600");
  const run = (shell: string) =>
    Bun.spawnSync([shell, "-c", `. "${file}"; printf '%s|%s' "$GITHUB_PACKAGES_AUTH_TOKEN" "$TRICKY"`], {
      env: {},
    }).stdout.toString();
  expect(run("sh")).toBe(`ghp_1|${tricky}`);
  expect(run("bash")).toBe(`ghp_1|${tricky}`);
  // The machine's own local-env.sh beside it is read last, when there is one.
  writeFileSync(join(file, "..", "local-env.sh"), "export TRICKY=local\n");
  expect(run("sh")).toBe("ghp_1|local");

  setShellVars(s, { TRICKY: null });
  expect(shellEnvText(s)).toContain("export GITHUB_PACKAGES_AUTH_TOKEN='ghp_1'");
  expect(shellEnvText(s)).not.toContain("TRICKY");
});

test("NODE_OPTIONS gets the shared flags added, so a bash -c through BASH_ENV keeps the flags its parent set", () => {
  const s = node("a");
  setShellVars(s, { NODE_OPTIONS: "--max-old-space-size=8192" });
  const file = join(tmp(), "shell-env.sh");
  writeShellEnv(s, file);
  const run = (shell: string, env: Record<string, string>) =>
    Bun.spawnSync([shell, "-c", `. "${file}"; . "${file}"; printf '%s' "$NODE_OPTIONS"`], { env }).stdout.toString();
  for (const shell of ["sh", "bash"]) {
    expect(run(shell, {})).toBe("--max-old-space-size=8192");
    expect(run(shell, { NODE_OPTIONS: "--max-old-space-size=8192 --disable-warning=X" })).toBe(
      "--max-old-space-size=8192 --disable-warning=X",
    );
    expect(run(shell, { NODE_OPTIONS: "--disable-warning=X" })).toBe("--disable-warning=X --max-old-space-size=8192");
  }
});

test("variables sync by name, a removal holds against an older copy, and backups without secrets leave them out", () => {
  const a = node("a");
  const b = node("b");
  for (const s of [a, b]) for (const n of ["a", "b"]) s.put("node", n, { id: n, protocol: 14 });
  setShellVars(a, { ONE: "1" });
  setShellVars(b, { TWO: "2" });
  copy(a, b);
  copy(b, a);
  expect(shellEnvText(a)).toBe(shellEnvText(b));
  expect(shellVarsStatus(a).vars.map((v) => [v.name, v.from])).toEqual([
    ["ONE", "a"],
    ["TWO", "b"],
  ]);

  const stale = node("c");
  copy(a, stale);
  setShellVars(a, { ONE: null });
  copy(a, b);
  copy(stale, b);
  expect(b.get("shellVar", "ONE")).toBeUndefined();

  expect(JSON.stringify(exportBackup(b, false))).not.toContain("TWO");
  expect(JSON.stringify(exportBackup(b, true))).toContain("TWO");
});

test("setup hooks bash's startup files and BASH_ENV once, an interactive bash then has the variables, and undo restores every file", () => {
  const s = node("a");
  setShellVars(s, { TOKEN: "abc" });
  const file = join(tmp(), "shell-env.sh");
  const bashrc = join(host.home, ".bashrc");
  const original = "# my bashrc\nalias ll='ls -l'";
  writeFileSync(bashrc, original);
  // A dotfile managed elsewhere stays a symlink.
  const dotfiles = tmp();
  writeFileSync(join(dotfiles, "profile"), "export EDITOR=vi\n");
  symlinkSync(join(dotfiles, "profile"), join(host.home, ".profile"));

  const first = setupShell(s, false, file);
  expect(first.changes).toHaveLength(3);
  expect(first.notes.join(" ")).toContain("Restart T3 Code");
  expect(existsSync(join(host.home, ".zshenv"))).toBe(false);
  expect(readFileSync(bashrc, "utf8")).toEndWith(original);
  expect(lstatSync(join(host.home, ".profile")).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(dotfiles, "profile"), "utf8")).toContain(file);
  expect(readFileSync(join(host.home, ".config", "environment.d", "agentgate.conf"), "utf8")).toContain(
    `BASH_ENV=${file}`,
  );
  expect(calls).toContainEqual(["set-environment", `BASH_ENV=${file}`]);
  expect(shellVarsStatus(s, file).setup).toEqual({
    file,
    hooks: [
      { path: bashrc, on: true },
      { path: join(host.home, ".profile"), on: true },
    ],
    bashEnv: "on",
  });
  expect(setupShell(s, false, file).changes).toEqual([]);

  const interactive = Bun.spawnSync(["bash", "-ic", 'printf "%s" "$TOKEN"'], {
    env: { HOME: host.home, PATH: process.env.PATH },
    stderr: "ignore",
  });
  expect(interactive.stdout.toString()).toBe("abc");

  calls = [];
  host.systemctl = (args) => {
    calls.push(args);
    return args[0] === "show-environment" ? `BASH_ENV=${file}\n` : "";
  };
  expect(setupShell(s, true, file).changes).toHaveLength(3);
  expect(readFileSync(bashrc, "utf8")).toBe(original);
  expect(readFileSync(join(dotfiles, "profile"), "utf8")).toBe("export EDITOR=vi\n");
  expect(existsSync(join(host.home, ".config", "environment.d", "agentgate.conf"))).toBe(false);
  expect(calls).toContainEqual(["unset-environment", "BASH_ENV"]);
});

test("setup puts the .bashrc block above Ubuntu's non-interactive return, moves one left at the end, and undo restores the file", () => {
  const s = node("a");
  setShellVars(s, { TOKEN: "abc" });
  const file = join(tmp(), "shell-env.sh");
  const bashrc = join(host.home, ".bashrc");
  const ubuntu =
    "# ~/.bashrc\n\n# If not running interactively, don't do anything\ncase $- in\n    *i*) ;;\n      *) return;;\nesac\n\nalias ll='ls -l'\n";
  // What 0.48 and earlier wrote: the block at the end, after the return.
  writeFileSync(
    bashrc,
    `${ubuntu}\n# >>> agentgate shell variables >>>\nif [ -f '${file}' ]; then . '${file}'; fi\n# <<< agentgate shell variables <<<\n`,
  );

  expect(setupShell(s, false, file).changes).toContain(`${bashrc} loads the shell variables`);
  const text = readFileSync(bashrc, "utf8");
  expect(text).toStartWith("# >>> agentgate shell variables >>>");
  expect(text.match(/>>> agentgate/g)).toHaveLength(1);
  expect(text.indexOf("<<< agentgate")).toBeLessThan(text.indexOf("case $- in"));
  expect(setupShell(s, false, file).changes).toEqual([]);
  expect(readFileSync(bashrc, "utf8")).toBe(text);
  expect(shellVarsStatus(s, file).setup.hooks).toContainEqual({ path: bashrc, on: true });

  // A non-interactive bash that reads .bashrc, as for Claude Code's commands, gets the variables before the return.
  const sourced = Bun.spawnSync(["bash", "-c", `. '${bashrc}'; printf "%s" "$TOKEN"`], {
    env: { HOME: host.home, PATH: process.env.PATH },
  });
  expect(sourced.stdout.toString()).toBe("abc");

  setupShell(s, true, file);
  expect(readFileSync(bashrc, "utf8")).toBe(`${ubuntu}`);
});

test("setup leaves a BASH_ENV the user set alone, and on a Mac hooks zsh's ~/.zshenv", () => {
  const s = node("a");
  const file = join(tmp(), "shell-env.sh");
  mkdirSync(join(host.home, ".config", "environment.d"), { recursive: true });
  writeFileSync(join(host.home, ".config", "environment.d", "mine.conf"), "BASH_ENV=/home/me/.bashenv\n");
  const linux = setupShell(s, false, file);
  expect(linux.notes.join(" ")).toContain("BASH_ENV is already set");
  expect(existsSync(join(host.home, ".config", "environment.d", "agentgate.conf"))).toBe(false);
  expect(shellVarsStatus(s, file).setup.bashEnv).toBe("taken");

  Object.assign(host, { home: tmp(), platform: "darwin", shell: () => "/bin/zsh" });
  const mac = setupShell(s, false, file);
  expect(mac.changes).toEqual([`${join(host.home, ".zshenv")} loads the shell variables`]);
  expect(shellVarsStatus(s, file).setup.bashEnv).toBeUndefined();
});

test("setup gives Claude Code's commands BASH_ENV in its settings, keeps the user's own, and undo takes only its own out", () => {
  const s = node("a");
  const file = join(tmp(), "shell-env.sh");
  const primary = join(host.home, ".claude", "settings.json");
  const own = join(file, "..", "claude", "settings.json");
  mkdirSync(join(host.home, ".claude"));
  mkdirSync(join(file, "..", "claude"));
  writeFileSync(primary, JSON.stringify({ model: "opus", env: { ANTHROPIC_BASE_URL: "http://x" } }));
  const settings = (path: string) => JSON.parse(readFileSync(path, "utf8"));

  setupShell(s, false, file);
  expect(settings(primary)).toEqual({ model: "opus", env: { ANTHROPIC_BASE_URL: "http://x", BASH_ENV: file } });
  expect(settings(own)).toEqual({ env: { BASH_ENV: file } });
  expect(setupShell(s, false, file).changes).toEqual([]);

  setupShell(s, true, file);
  expect(settings(primary)).toEqual({ model: "opus", env: { ANTHROPIC_BASE_URL: "http://x" } });
  expect(settings(own)).toEqual({});

  writeFileSync(primary, JSON.stringify({ env: { BASH_ENV: "/home/me/.bashenv" } }));
  expect(setupShell(s, false, file).notes.join(" ")).toContain(`${primary} already sets BASH_ENV`);
  setupShell(s, true, file);
  expect(settings(primary)).toEqual({ env: { BASH_ENV: "/home/me/.bashenv" } });
});

test("the daemon hooks a machine's shells once there is a variable, and an undo there keeps them out until set up again", () => {
  const s = node("a");
  const file = join(tmp(), "shell-env.sh");
  const bashrc = join(host.home, ".bashrc");
  writeFileSync(bashrc, "# mine\n");
  expect(autoSetupShell(s, file)).toBeUndefined();
  expect(readFileSync(bashrc, "utf8")).toBe("# mine\n");

  setShellVars(s, { TOKEN: "abc" });
  expect(autoSetupShell(s, file)?.changes.length).toBeGreaterThan(0);
  expect(shellVarsStatus(s, file).setup.hooks.every((h) => h.on)).toBe(true);
  expect(autoSetupShell(s, file)?.changes).toEqual([]);

  setupShell(s, true, file);
  expect(shellVarsStatus(s, file).setup.off).toBe(true);
  setShellVars(s, { OTHER: "x" });
  expect(autoSetupShell(s, file)).toBeUndefined();
  expect(readFileSync(bashrc, "utf8")).toBe("# mine\n");

  setupShell(s, false, file);
  expect(shellVarsStatus(s, file).setup.off).toBeUndefined();
  expect(readFileSync(bashrc, "utf8")).toContain("agentgate shell variables");
});

test("a T3 Code service started before BASH_ENV was set shows as needing a restart, until it restarts", () => {
  const s = node("a");
  setShellVars(s, { TOKEN: "abc" });
  const file = join(tmp(), "shell-env.sh");
  setupShell(s, false, file);
  let pid = "4242";
  let environ = ["HOME=/home/dev", "PATH=/usr/bin"];
  host.systemctl = (args) => (args[0] === "show" && args[1] === "t3code" ? `${pid}\n` : "");
  host.environ = (p) => (p === pid ? environ : undefined);

  noteStaleServices(s, file);
  expect(shellVarsStatus(s, file).setup.restart).toEqual(["t3code"]);

  // Restarted: the new process has BASH_ENV from the user manager.
  pid = "5151";
  environ = [...environ, `BASH_ENV=${file}`];
  noteStaleServices(s, file);
  expect(shellVarsStatus(s, file).setup.restart).toBeUndefined();

  // No T3 Code service running, or not Linux: nothing to restart.
  pid = "0";
  noteStaleServices(s, file);
  expect(shellVarsStatus(s, file).setup.restart).toBeUndefined();
});
