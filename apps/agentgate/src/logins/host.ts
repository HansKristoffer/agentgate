import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { keychainPassword, runProcess } from "../runtime.ts";
import { liveOnly } from "../store.ts";

/** The processes, files and services every login adapter reaches, and the seams tests replace. */

export type CliOptions = {
  terminal?: boolean;
  timeout?: number;
  signal?: AbortSignal;
  stderr?: (text: string) => void;
};

/** A CLI on the PATH, or where Homebrew and the usual installers put it, which a service's PATH can lack. */
const findCli = (name: string) =>
  Bun.which(name) ??
  ["/opt/homebrew/bin", "/usr/local/bin", join(host.home, ".local", "bin"), join(host.home, "google-cloud-sdk", "bin")]
    .map((dir) => join(dir, name))
    .find((file) => existsSync(file));

/** Runs a CLI on `home`. `terminal` hands it this process's terminal; otherwise `stderr` sees its output. Undefined when
 * it is not installed. */
async function runCli(name: string, args: string[], o: CliOptions = {}) {
  const bin = findCli(name);
  if (!bin) return undefined;
  const io = o.terminal ? "inherit" : "pipe";
  const child = Bun.spawn([bin, ...args], {
    stdin: o.terminal ? "inherit" : "ignore",
    stdout: io,
    stderr: io,
    env: { ...process.env, HOME: host.home },
    timeout: o.timeout ?? 15_000,
    signal: o.signal,
  });
  const stderr = async () => {
    if (!child.stderr || typeof child.stderr === "number") return;
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) o.stderr?.(decoder.decode(chunk, { stream: true }));
  };
  const stdout = child.stdout && typeof child.stdout !== "number" ? new Response(child.stdout).text() : "";
  const [out, code] = await Promise.all([stdout, child.exited, stderr()]);
  return { ok: code === 0, out: out.trim() };
}

/** The user's home, the macOS Keychain and the `gh`, `infisical`, `opencode`, `agy`, `vercel` and `gcloud` commands;
 * tests point them elsewhere. */
export const host = {
  home: homedir(),
  platform: process.platform as string,
  /** A macOS Keychain password, or undefined when there is none. */
  keychain: (service: string, account: string) => keychainPassword(service, { account, timeoutMs: 5_000 }),
  /** Saves a macOS Keychain password the way go-keyring does: `security -i` reads it from stdin, out of the process list. */
  async setKeychain(service: string, account: string, password: string) {
    await runProcess(["security", "-i"], {
      input: `add-generic-password -U -s ${service} -a ${account} -w ${password}\n`,
      timeoutMs: 5_000,
    });
  },
  /** Whether agy is installed, where its installer puts it or on the PATH. */
  hasAgy: () => !!Bun.which("agy") || existsSync(join(host.home, ".local", "bin", "agy")),
  /**
   * Google's installer for agy, which only downloads it, checks its SHA-512 and copies it to ~/.local/bin; it leaves
   * shell profiles alone. The download is a few hundred MB, and the installer's whole group goes at the deadline.
   */
  async installAgy() {
    const script = await fetch("https://antigravity.google/cli/install.sh", { signal: AbortSignal.timeout(30_000) })
      .then((r) => (r.ok ? r.text() : undefined))
      .catch(() => undefined);
    if (!script) return false;
    const run = await runProcess(["bash", "-s"], {
      input: script,
      env: { HOME: host.home },
      cwd: host.home,
      detached: true,
      timeoutMs: 10 * 60_000,
    });
    return run.ok;
  },
  infisical: (args: string[], o?: CliOptions) => runCli("infisical", args, o),
  /** The Vercel CLI, which refreshes its own login when it runs. */
  vercel: (args: string[]) => runCli("vercel", args, { timeout: 60_000 }),
  gcloud: (args: string[], o?: CliOptions) => runCli("gcloud", args, o),
  /** gh with trimmed stdout. */
  async gh(args: string[], stdin?: string): Promise<{ ok: boolean; out: string } | undefined> {
    if (!Bun.which("gh")) return undefined;
    const run = await runProcess(["gh", ...args], {
      input: stdin,
      env: { GH_PROMPT_DISABLED: "1" },
      timeoutMs: 30_000,
    });
    return { ok: run.ok, out: run.out.trim() };
  },
  /**
   * Runs OpenCode's CLI with a private server (`--standalone`), so agentgate never starts or needs OpenCode's background
   * service; a running one reads the same database and sees the change. Its installer puts it in ~/.opencode/bin, which
   * a service installed before OpenCode does not have on its PATH.
   */
  async opencode(args: string[], stdin?: string): Promise<{ ok: boolean; out: string } | undefined> {
    const bin = Bun.which("opencode") ?? [join(host.home, ".opencode", "bin", "opencode")].find((f) => existsSync(f));
    if (!bin) return undefined;
    // The private server is OpenCode's own process, so its whole group goes at the deadline.
    const run = await runProcess([bin, ...args, "--standalone"], { input: stdin, detached: true, timeoutMs: 60_000 });
    return { ok: run.ok, out: run.out.trim() };
  },
};

/** Reading or writing this machine's own logins, which a checkout's dev daemon must never do to the real home. */
export const realHome = (what: string) => {
  if (host.home === homedir()) liveOnly(what);
};
export const fileText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);

/** The Google account an access token belongs to, or undefined when it has expired or Google cannot be reached. */
export async function googleEmail(accessToken?: string) {
  if (!accessToken) return;
  const res = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined);
  const body = await res?.json().catch(() => undefined);
  return res?.ok ? z.object({ email: z.email() }).safeParse(body).data?.email : undefined;
}
