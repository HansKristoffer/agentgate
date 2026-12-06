import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { localClaudeLoginSchema } from "@agentgate/protocol";
import { isRecord } from "hanzio";
import { z } from "zod";
import { defineLocal } from "./local-state.ts";
import { keychainPassword, killGroup, sha256Hex } from "./runtime.ts";
import { DEV, liveOnly, type Store } from "./store.ts";

const credentials = z.object({
  claudeAiOauth: z.object({
    loginEnded: z.string().optional(),
    refreshTokenExpiresAt: z.number().optional(),
  }),
});

/** Claude Code's `.claude.json` for a config dir: beside `~/.claude` for the primary dir, inside any other
 * (`CLAUDE_CONFIG_DIR`). */
export const claudeJsonIn = (dir: string, home = homedir()) =>
  dir === join(home, ".claude") ? join(home, ".claude.json") : join(dir, ".claude.json");

/** Claude Code's Keychain items for a config dir, most specific first: suffixed with a short hash of the dir (which
 * Claude Code uses whenever CLAUDE_CONFIG_DIR is set), then for the primary dir the plain name. */
export const keychainNames = (dir: string, home = homedir()) => [
  `Claude Code-credentials-${sha256Hex(dir).slice(0, 8)}`,
  ...(dir === join(home, ".claude") ? ["Claude Code-credentials"] : []),
];

/** Who Claude Code is signed in as for a config dir (`oauthAccount` in its `.claude.json`): identity, never tokens. */
export function claudeAccount(dir: string, home = homedir()): Record<string, unknown> | undefined {
  try {
    const account = JSON.parse(readFileSync(claudeJsonIn(dir, home), "utf8")).oauthAccount;
    return isRecord(account) ? account : undefined;
  } catch {
    return undefined;
  }
}

/** Claude Code owns these files and Keychain entries. Read only; never refresh its tokens. */
export const host = {
  home: homedir(),
  keychain: (service: string) => keychainPassword(service, { timeoutMs: 2_000 }),
  async signIn(signal: AbortSignal, onUrl: (url: string) => void, code: Promise<string>) {
    const bin = [join(host.home, ".local/bin/claude"), Bun.which("claude")].find((path) => path && existsSync(path));
    if (!bin) throw new Error("Claude Code is not installed");
    // This is the primary login, even when the daemon was launched from an isolated agent session.
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: host.home };
    for (const key of ["CLAUDE_CONFIG_DIR", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) {
      delete env[key];
    }
    signal.throwIfAborted();
    const child = Bun.spawn([bin, "auth", "login", "--claudeai"], {
      env,
      cwd: host.home,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    const stop = () => killGroup(child);
    // Stops a sign-in that nobody finishes.
    const timer = setTimeout(stop, 10 * 60_000);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();

    let active = true;
    void code
      .then(async (value) => {
        if (!active || signal.aborted) return;
        child.stdin.write(`${value}\n`);
        await child.stdin.flush();
        child.stdin.end();
      })
      .catch(stop);

    const read = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      let text = "";
      for await (const chunk of stream) {
        // Keep only the tail: a URL split across chunks still matches, and the buffer stays bounded.
        text = (text + decoder.decode(chunk, { stream: true })).slice(-16_384);
        // The authorize URL the CLI prints, up to the first whitespace or ANSI escape.
        const url = text.match(
          /https:\/\/(?:claude\.com|claude\.ai)\/(?:cai\/)?oauth\/authorize\?[^\s\x1b]+(?=[\s\x1b])/,
        )?.[0];
        if (url) onUrl(url);
      }
    };

    try {
      const [exit] = await Promise.all([child.exited, read(child.stdout), read(child.stderr)]);
      return exit === 0;
    } catch {
      stop();
      await child.exited;
      return false;
    } finally {
      active = false;
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  },
};

/** Read only identity and terminal login health; unknown or refreshable credentials leave native auth in place. */
export async function readClaudeLogin(dir: string, now: number) {
  if (DEV && dir === join(homedir(), ".claude")) return undefined;
  // The terminal marker below still matters when the identity file is missing.
  const email = z.email().safeParse(claudeAccount(dir, host.home)?.emailAddress).data;

  try {
    const file = join(dir, ".credentials.json");
    let raw = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    if (!raw && process.platform === "darwin") {
      for (const name of keychainNames(dir, host.home)) raw ||= await host.keychain(name);
    }

    const oauth = raw ? credentials.safeParse(JSON.parse(raw)).data?.claudeAiOauth : undefined;
    const expiresAt = oauth?.refreshTokenExpiresAt;
    const refreshExpired = !!expiresAt && expiresAt > 0 && expiresAt <= now;
    // An expired access token can still refresh. Only a terminal marker or refresh expiry requires the user.
    if (oauth && (oauth.loginEnded || refreshExpired)) return { email, state: "needs-login" as const };
  } catch {
    // Missing, locked or unfamiliar credentials are unknown, not proof that a login failed.
  }
  return undefined;
}

const state = defineLocal("claudeCode:login", localClaudeLoginSchema, { topic: "status" });
const checks = new WeakMap<Store, { home: string; at: number; task: Promise<void> }>();
const running = new WeakMap<
  Store,
  { controller: AbortController; ready: Promise<string>; task: Promise<void>; code: (value: string) => void }
>();

/** Cached status contains only identity and health; secrets never enter the store, the API or sync. */
export async function localClaudeLogin(s: Store) {
  if (!running.has(s)) {
    let check = checks.get(s);
    if (!check || check.home !== host.home || s.now() - check.at >= 30_000) {
      check = { home: host.home, at: s.now(), task: Promise.resolve() };
      const current = check;
      check.task = readClaudeLogin(join(host.home, ".claude"), s.now()).then((value) => {
        if (checks.get(s) === current && !running.has(s)) state.set(s, undefined, value);
      });
      checks.set(s, check);
    }
    await check.task;
  }
  return state.get(s);
}

/** The official CLI saves its own primary login. It never imports that rotating token into the pool. */
export async function startLocalClaudeLogin(s: Store, signal: AbortSignal, pending: Set<Promise<void>>) {
  if (host.home === homedir()) liveOnly("Signing in to this machine's Claude Code");
  let flight = running.get(s);
  if (!flight) {
    const controller = new AbortController();
    const url = Promise.withResolvers<string>();
    const pasted = Promise.withResolvers<string>();
    const previous = state.get(s);
    state.set(s, undefined, { email: previous?.email, state: "signing-in" });
    const stop = () => controller.abort();
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    const timer = setTimeout(() => {
      url.reject(new Error("Claude Code did not open its login page. Try again."));
      stop();
    }, 15_000);
    const task = (async () => {
      try {
        const ok = await host.signIn(
          controller.signal,
          (found) => {
            clearTimeout(timer);
            url.resolve(found);
          },
          pasted.promise,
        );
        if (!ok) throw new Error("sign-in did not finish");
      } catch {
        state.set(s, undefined, {
          email: previous?.email,
          state: "needs-login",
          error: "Claude Code sign-in did not finish. Try again.",
        });
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        // Fails the wait for a URL that never came. Once the URL is out, this does nothing.
        url.reject(new Error("Claude Code sign-in did not finish. Try again."));
        running.delete(s);
        checks.delete(s);
        // A successful sign-in clears the problem as soon as the CLI finishes.
        if (state.get(s)?.state === "signing-in") await localClaudeLogin(s);
      }
    })();
    flight = { controller, ready: url.promise, task, code: pasted.resolve };
    running.set(s, flight);
    pending.add(task);
    void task.then(
      () => pending.delete(task),
      () => pending.delete(task),
    );
  }
  return { url: await flight.ready, opened: process.platform === "darwin" };
}

export async function finishLocalClaudeLogin(s: Store, code: string) {
  const flight = running.get(s);
  if (!flight) throw new Error("Start Claude Code sign-in again");
  flight.code(code);
  await flight.task;
  if (state.get(s)?.state === "needs-login") throw new Error("Claude Code sign-in did not finish. Try again.");
}

export async function cancelLocalClaudeLogin(s: Store) {
  const flight = running.get(s);
  if (!flight) return;
  flight.controller.abort();
  await flight.task;
  checks.delete(s);
  await localClaudeLogin(s);
}
