import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { SHELL_VAR_NAME, type ShellVars } from "@agentgate/protocol";
import { z } from "zod";
import { atomicWrite } from "./files.ts";
import { defineLocal } from "./local-state.ts";
import { UserError } from "./ops/registry.ts";
import { liveOnly, requireNodeProtocol, type Store } from "./store.ts";

/**
 * Shell variables shared with every machine, such as a registry token `pnpm install` reads. Each is a `shellVar` record;
 * every node writes them all as `export` lines to shell-env.sh in its agentgate home, and every shell started afterwards
 * reads the file fresh, so a change needs no restart.
 *
 * Once there is a variable, the daemon hooks the file into this machine's shells by itself (autoSetupShell), until
 * `agentgate env setup --undo` turns that off on this machine. zsh reads ~/.zshenv in every shell, scripts and agents'
 * commands included. Bash reads ~/.bashrc when interactive (terminals, T3 Code's setup scripts) or when stdin is a
 * socket (Claude Code's commands), the login profile for `bash -l` (Codex), and otherwise a plain `bash -c` reads no
 * file at all but honours BASH_ENV. On Linux, setup therefore also puts BASH_ENV in the systemd user environment, which T3 Code's
 * service and the agent sessions it starts inherit.
 */

/** The node protocol that understands `shellVar` records (see NODE_PROTOCOL in remote.ts). */
export const SHELL_VARS_PROTOCOL = 14;

/** Names the system, the shells or agentgate set: sharing one would break the machines that read it. */
const RESERVED = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PWD",
  "OLDPWD",
  "IFS",
  "PS1",
  "PS2",
  "PS4",
  "ENV",
  "BASH_ENV",
  "ZDOTDIR",
  "TERM",
  "SHLVL",
  "TMPDIR",
]);
const RESERVED_PREFIX = /^(LD_|DYLD_|BASH_FUNC_|AGENTGATE_)/;

/** The user's home, shell and systemd user manager; tests point them elsewhere. */
export const host = {
  home: homedir(),
  platform: process.platform as string,
  shell(): string {
    try {
      return userInfo().shell ?? "";
    } catch {
      return process.env.SHELL ?? "";
    }
  },
  /** A process's environment as `NAME=value` lines, or undefined when it cannot be read. */
  environ(pid: string): string[] | undefined {
    try {
      return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    } catch {
      return undefined;
    }
  },
  /** `systemctl --user` output, or undefined where it fails or there is no user manager. */
  systemctl(args: string[]): string | undefined {
    try {
      const r = Bun.spawnSync(["systemctl", "--user", ...args], { stdout: "pipe", stderr: "ignore", timeout: 5000 });
      return r.exitCode === 0 ? r.stdout.toString() : undefined;
    } catch {
      return undefined;
    }
  },
};

/** The file of `export` lines, in the agentgate home whose store it is written from. */
export const shellEnvFile = (s: Store) => join(dirname(s.db.filename), "shell-env.sh");

const quote = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`;

/** Lists of flags a process extends for its children, as a dev tool adds a Node flag to NODE_OPTIONS. A `bash -c` reads
 * the file again through BASH_ENV, so replacing the list there would drop that flag: the shared value is added only when
 * the list lacks it. */
const FLAG_LISTS = new Set(["NODE_OPTIONS"]);
const exportLine = (name: string, value: string) =>
  FLAG_LISTS.has(name) && value.trim()
    ? `case " \${${name}-} " in *${quote(` ${value} `)}*) ;; *) export ${name}="\${${name}:+\$${name} }"${quote(value)} ;; esac`
    : `export ${name}=${quote(value)}`;
const read = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** Every variable's name, the machine that last set it and when. Never the values. */
export function listShellVars(s: Store): ShellVars["vars"] {
  return s
    .list("shellVar")
    .map((v) => {
      const r = s.record("shellVar", v.id);
      return { name: v.id, from: r?.node ?? s.nodeId, updatedAt: r?.updated_at ?? 0 };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The values, for editing on this machine. */
export function shellVarValues(s: Store, names?: string[]): Record<string, string> {
  return Object.fromEntries(
    s.list("shellVar").flatMap((v) => (!names || names.includes(v.id) ? [[v.id, v.value]] : [])),
  );
}

/** Sets each variable to its value, or removes it for null, on every machine. */
export function setShellVars(s: Store, vars: Record<string, string | null>) {
  const names = Object.keys(vars).sort();
  if (!names.length) throw new UserError("Name a variable");
  for (const name of names) {
    if (!SHELL_VAR_NAME.test(name)) {
      throw new UserError(
        `${name} is not a variable name: use letters, digits and underscores, not starting with a digit`,
      );
    }
    if (RESERVED.has(name) || RESERVED_PREFIX.test(name)) {
      throw new UserError(`${name} is set by your system or by agentgate, so it can't be shared`);
    }
    const value = vars[name];
    if (value?.includes("\0")) throw new UserError(`${name} holds a NUL byte, which shells cannot carry`);
    if (value && value.length > 32 * 1024) throw new UserError(`${name} is longer than 32 KB`);
  }
  s.transaction(() => {
    if (names.some((n) => vars[n] !== null)) {
      requireNodeProtocol(s, SHELL_VARS_PROTOCOL, "can't keep shell variables");
    }
    for (const name of names) {
      const value = vars[name];
      if (value === null || value === undefined) {
        if (s.get("shellVar", name)) s.del("shellVar", name);
      } else if (s.get("shellVar", name)?.value !== value) {
        s.put("shellVar", name, { id: name, value });
      }
    }
  });
  return { names };
}

/** The file's text: one single-quoted `export` per variable (FLAG_LISTS add to theirs), which every POSIX shell reads
 * literally, then this machine's own local-env.sh beside it, for what only it needs (a Node version manager, JAVA_HOME)
 * in shells that read no startup file. agentgate never writes that one. */
export function shellEnvText(s: Store, file = shellEnvFile(s)) {
  const lines = s
    .list("shellVar")
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((v) => exportLine(v.id, v.value));
  const local = quote(join(dirname(file), "local-env.sh"));
  return [
    "# Shell variables agentgate shares with every machine (agentgate env). This file is rewritten on every change.",
    ...lines,
    "# This machine's own additions, which agentgate leaves alone.",
    `[ -r ${local} ] && . ${local}`,
    "",
  ].join("\n");
}

/** Brings the file up to date. Returns whether it changed. */
export function writeShellEnv(s: Store, file = shellEnvFile(s)) {
  const text = shellEnvText(s, file);
  if (read(file) === text) return false;
  atomicWrite(file, text);
  return true;
}

const BEGIN = "# >>> agentgate shell variables >>>";
const END = "# <<< agentgate shell variables <<<";
const BLOCK = new RegExp(`\\n?${BEGIN}\\n[\\s\\S]*?${END}\\n?`);
const block = (file: string) =>
  `${BEGIN}\n# Shared with every machine (agentgate env); \`agentgate env setup --undo\` removes this block.\nif [ -f ${quote(file)} ]; then . ${quote(file)}; fi\n${END}\n`;

/** The startup files that should load the file, for the shells this user has. */
function hookPaths() {
  const shell = basename(host.shell());
  const has = (name: string) => existsSync(join(host.home, name));
  const names: string[] = [];
  if (shell === "zsh" || host.platform === "darwin" || has(".zshenv")) names.push(".zshenv");
  if (shell === "bash" || has(".bashrc")) {
    // Bash's login shell reads the first of these that exists.
    names.push(".bashrc", [".bash_profile", ".bash_login", ".profile"].find(has) ?? ".profile");
  }
  return names.map((name) => join(host.home, name));
}
const ALL_HOOKS = [".zshenv", ".bashrc", ".bash_profile", ".bash_login", ".profile"];

const envConf = () => join(host.home, ".config", "environment.d", "agentgate.conf");
const bashEnvLine = (file: string) => `BASH_ENV=${file}`;

/** Linux only: whether the systemd user environment points BASH_ENV at the file, as environment.d says. */
function bashEnvState(file: string): "on" | "off" | "taken" | undefined {
  if (host.platform !== "linux") return;
  const dir = dirname(envConf());
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".conf"));
  } catch {
    // No environment.d folder sets nothing.
  }
  let on = false;
  for (const name of names) {
    const line = read(join(dir, name))
      ?.split("\n")
      .find((l) => /^\s*BASH_ENV\s*=/.test(l));
    if (!line) continue;
    if (name === basename(envConf()) && line.trim() === bashEnvLine(file)) on = true;
    else return "taken";
  }
  return on ? "on" : "off";
}

/** Node-local: set by `env setup --undo`, so the daemon stops hooking this machine's shells by itself. */
const OFF = "shellVars:off";
/** User services whose agent sessions run commands with bash -c, and so need BASH_ENV. */
const AGENT_SERVICES = ["t3code"];
const staleLocal = defineLocal("shellVars:restart", z.array(z.string()), { topic: "status" });

/**
 * Linux: notes which agent services started before BASH_ENV was set. environment.d and `systemctl set-environment`
 * reach only services started afterwards, so a T3 Code service running since before keeps giving its agent sessions a
 * bash -c without the variables until it restarts. Runs on a timer, so a restart clears the note.
 */
export function noteStaleServices(s: Store, file = shellEnvFile(s)) {
  const stale =
    host.platform === "linux" && bashEnvState(file) === "on"
      ? AGENT_SERVICES.filter((service) => {
          const pid = host.systemctl(["show", service, "-p", "MainPID", "--value"])?.trim();
          if (!pid || pid === "0") return false;
          return host.environ(pid)?.includes(bashEnvLine(file)) === false;
        })
      : [];
  staleLocal.set(s, undefined, stale.length ? stale : undefined);
}

/** The daemon's, at start and on every change: once there is a variable, hooks this machine's shells, unless the user
 * took them out here. Setting a variable is the ask; until then no startup file is touched. */
export function autoSetupShell(s: Store, file = shellEnvFile(s)) {
  if (!s.list("shellVar").length || s.local(OFF)) return;
  return setupShell(s, false, file);
}

/** The variables' names and how this machine's shells read them, for `/status` and `env ls`. */
export function shellVarsStatus(s: Store, file = shellEnvFile(s)): ShellVars {
  const hooks = hookPaths().map((path) => ({ path, on: !!read(path)?.includes(BEGIN) }));
  const bashEnv = bashEnvState(file);
  return {
    vars: listShellVars(s),
    setup: {
      file,
      hooks,
      ...(bashEnv && { bashEnv }),
      ...(staleLocal.get(s) && { restart: staleLocal.get(s) }),
      ...(s.local(OFF) && { off: true }),
    },
  };
}

/** Claude Code runs its Bash tool with a plain `bash -c` on Linux, which reads only BASH_ENV, and it gives its commands
 * the `env` of its settings.json. Setting BASH_ENV there reaches every session at once, without restarting the service
 * that started Claude Code. Covers the user's own Claude Code and the one agentgate configures beside this file. */
function claudeBashEnv(undo: boolean, file: string, changes: string[], notes: string[]) {
  for (const dir of [join(host.home, ".claude"), join(dirname(file), "claude")]) {
    if (!existsSync(dir)) continue;
    const path = join(dir, "settings.json");
    let settings: Record<string, unknown>;
    try {
      settings = z.record(z.string(), z.unknown()).parse(JSON.parse(read(path) ?? "{}"));
    } catch {
      if (!undo) notes.push(`${path} is not a JSON object, so Claude Code there was left without BASH_ENV.`);
      continue;
    }
    const env = z
      .record(z.string(), z.unknown())
      .catch({})
      .parse(settings.env ?? {});
    if (undo) {
      if (env.BASH_ENV !== file) continue;
      delete env.BASH_ENV;
      if (Object.keys(env).length) settings.env = env;
      else delete settings.env;
      changes.push(`${path} no longer sets BASH_ENV`);
    } else if (env.BASH_ENV === undefined) {
      settings.env = { ...env, BASH_ENV: file };
      changes.push(`${path} sets BASH_ENV for Claude Code's commands`);
    } else {
      if (env.BASH_ENV !== file) notes.push(`${path} already sets BASH_ENV, so agentgate left it alone.`);
      continue;
    }
    atomicWrite(path, `${JSON.stringify(settings, null, 2)}\n`);
  }
}

/** Hooks the file into this machine's shells, or with `undo` takes every hook out again and keeps the daemon from
 * putting them back. Says what it changed, and what still needs the user. Startup files are edited in place, so a symlinked dotfile stays a symlink. */
export function setupShell(s: Store, undo = false, file = shellEnvFile(s)) {
  if (host.home === homedir()) {
    liveOnly(undo ? "Taking shell variables out of your shells" : "Hooking shell variables into your shells");
  }
  const changes: string[] = [];
  const notes: string[] = [];
  if (!undo) writeShellEnv(s, file);

  for (const path of undo ? ALL_HOOKS.map((name) => join(host.home, name)) : hookPaths()) {
    const text = read(path);
    if (undo) {
      if (!text?.includes(BEGIN)) continue;
      const rest = text.replace(BLOCK, "");
      if (rest.trim()) writeFileSync(path, rest);
      else rmSync(path, { force: true });
      changes.push(`${path} no longer loads the shell variables`);
    } else if (basename(path) === ".bashrc") {
      // First, above the `case $- in *i*) ;; *) return;; esac` Ubuntu's .bashrc starts with: bash reads .bashrc
      // instead of BASH_ENV when stdin is a socket and SHLVL < 2 (its rshd/sshd case), which is how Claude Code runs
      // its commands, and that non-interactive shell returns at the guard before a block at the end.
      if (text?.startsWith(block(file))) continue;
      writeFileSync(path, block(file) + (text ?? "").replace(BLOCK, ""));
      changes.push(`${path} loads the shell variables`);
    } else if (!text?.includes(block(file))) {
      const base = (text ?? "").replace(BLOCK, "");
      const gap = base ? (base.endsWith("\n") ? "\n" : "\n\n") : "";
      writeFileSync(path, base + gap + block(file));
      changes.push(`${path} loads the shell variables`);
    }
  }

  claudeBashEnv(undo, file, changes, notes);

  if (host.platform === "linux") {
    const conf = envConf();
    const current = host
      .systemctl(["show-environment"])
      ?.split("\n")
      .find((l) => l.startsWith("BASH_ENV="))
      ?.slice("BASH_ENV=".length);
    if (undo) {
      if (read(conf)?.includes(bashEnvLine(file))) {
        rmSync(conf, { force: true });
        if (current === file) host.systemctl(["unset-environment", "BASH_ENV"]);
        changes.push(`${conf} no longer sets BASH_ENV`);
      }
    } else if (bashEnvState(file) === "taken" || (current && current !== file)) {
      notes.push(
        "BASH_ENV is already set to something else, so agentgate left it alone. Agent sessions that run commands with bash -c won't get the variables.",
      );
    } else if (bashEnvState(file) === "off") {
      mkdirSync(dirname(conf), { recursive: true });
      writeFileSync(
        conf,
        `# agentgate: bash -c reads the shared shell variables (agentgate env)\n${bashEnvLine(file)}\n`,
      );
      const set = host.systemctl(["set-environment", bashEnvLine(file)]) !== undefined;
      changes.push(`${conf} sets BASH_ENV for user services`);
      notes.push(
        set
          ? "Restart T3 Code (systemctl --user restart t3code) and other services so the agent sessions they start get the variables."
          : "Log out and in again so user services, and the agent sessions they start, get the variables.",
      );
    }
  } else if (!undo && host.platform === "darwin" && basename(host.shell()) === "bash") {
    notes.push(
      "Agent sessions run commands with your shell; with bash they read no startup file, so use zsh for them.",
    );
  }
  if (!undo && changes.length) notes.push("Terminals opened from now on have the variables.");
  s.setLocal(OFF, undo ? "1" : undefined);
  return { changes, notes };
}
