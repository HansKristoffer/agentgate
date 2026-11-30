import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { getErrorMessage, typedSwitch } from "hanzio";
import { z } from "zod";
import { atomicWrite } from "./files.ts";
import { defineLocal } from "./local-state.ts";
import { killGroup } from "./runtime.ts";
import { checkoutTrees } from "./skill-links.ts";
import { liveOnly, nodesBelow, requireNodeProtocol, type Data, type Store, type Stored } from "./store.ts";

/**
 * The GitHub CLI (gh), Infisical CLI, Antigravity CLI (agy) and Vercel CLI logins, gcloud's application-default
 * credentials and OpenCode's API keys of one machine, shared with every paired machine so a new server clones, reads
 * secrets and reaches the same models and clouds as the user. Nothing is shared until `agentgate logins share` runs on a
 * machine that has the login.
 * The sharing node re-reads it each round, so a refreshed or replaced login follows; every other node signs in with it
 * whenever it changes.
 *
 * The Infisical CLI keeps one profile per account, instance or organization, and every profile signed in on the sharing
 * machine is shared, so a project in any of them works everywhere: `--profile`, `INFISICAL_PROFILE` or a directory bound
 * with `infisical profile bind` picks one. Directory bindings name one machine's directories, so each machine keeps its
 * own, and a binding on the sharing machine that covers a checkout of a repository becomes a repository binding: every
 * machine, the sharing one included, binds its checkouts and worktrees of that repository to the same profile.
 *
 * An Infisical user login expires and cannot be renewed, so for tools that run unattended the user can also set an
 * Infisical machine identity (Universal Auth) here. Every node, the one it was set on included, keeps it in
 * ~/.infisical/universal-auth.json, which hanzio reads when its process has no client credentials; forgetting it
 * removes that file everywhere.
 */

/** The node protocol that understands `login` records (see NODE_PROTOCOL in remote.ts). */
export const LOGINS_PROTOCOL = 4;
/** The node protocol that understands the `infisical-identity` login. */
export const IDENTITY_PROTOCOL = 5;
/** The node protocol that understands the `opencode` login. */
export const OPENCODE_PROTOCOL = 10;
/** The node protocol that understands the `antigravity` login. */
export const ANTIGRAVITY_PROTOCOL = 12;
/** The node protocol that understands every Infisical CLI profile (`sessions`) in the `infisical` login. */
export const INFISICAL_PROFILES_PROTOCOL = 13;
/** The node protocol that understands the `vercel` and `gcloud` logins. */
export const CLOUD_LOGINS_PROTOCOL = 15;
type Login = Data<"login">;
type StoredLogin = Stored<Login>;
type LoginId = Login["id"];
/** Logins read from this machine's own tools; the machine identity is entered instead. */
const SHAREABLE = ["github", "infisical", "opencode", "antigravity", "vercel", "gcloud"] as const;
/** Logins a node only syncs from this protocol on; older nodes would reject the record. */
const SINCE: Partial<Record<LoginId, number>> = {
  opencode: OPENCODE_PROTOCOL,
  antigravity: ANTIGRAVITY_PROTOCOL,
  vercel: CLOUD_LOGINS_PROTOCOL,
  gcloud: CLOUD_LOGINS_PROTOCOL,
};
const IDENTITY = "infisical-identity";

/** What a `gh` run came to. `exit` and `err` let a caller tell why it failed; `err` is absent when gh printed none. */
interface GhAnswer {
  ok: boolean;
  out: string;
  exit?: number;
  err?: string;
}

/**
 * A finished `gh` run as its callers see it: trimmed stdout, and of stderr only the first line. gh prints its reason
 * there (`gh: Not Found (HTTP 404)`, a dial error), never its arguments or environment; the line is still capped, and
 * anything shaped like a GitHub token or a URL's credentials is taken out, so it can go into an error message.
 */
function ghAnswer(run: { exit: number; stdout: string; stderr: string }): GhAnswer {
  const line = run.stderr.split("\n").find((l) => l.trim()) ?? "";
  const err = line
    .trim()
    .replace(/\b(?:gh[a-z]_|github_pat_)\w+/g, "[redacted]")
    .replace(/:\/\/[^/\s@]*@/g, "://")
    .slice(0, 200);
  return { ok: run.exit === 0, out: run.stdout.trim(), exit: run.exit, ...(err && { err }) };
}

type CliOptions = { terminal?: boolean; timeout?: number; signal?: AbortSignal; stderr?: (text: string) => void };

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
  async keychain(service: string, account: string) {
    const child = Bun.spawn(["security", "find-generic-password", "-s", service, "-a", account, "-w"], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: 5_000,
    });
    const [text, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return exit === 0 ? text.trim() : undefined;
  },
  /** Saves a macOS Keychain password the way go-keyring does: `security -i` reads it from stdin, out of the process list. */
  async setKeychain(service: string, account: string, password: string) {
    const child = Bun.spawn(["security", "-i"], {
      stdin: new TextEncoder().encode(`add-generic-password -U -s ${service} -a ${account} -w ${password}\n`),
      stdout: "ignore",
      stderr: "ignore",
      timeout: 5_000,
    });
    await child.exited;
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
    const child = Bun.spawn(["bash", "-s"], {
      stdin: new TextEncoder().encode(script),
      stdout: "ignore",
      stderr: "ignore",
      env: { ...process.env, HOME: host.home },
      cwd: host.home,
      detached: true,
    });
    const timer = setTimeout(() => killGroup(child), 10 * 60_000);
    const exit = await child.exited.finally(() => clearTimeout(timer));
    return exit === 0;
  },
  infisical: (args: string[], o?: CliOptions) => runCli("infisical", args, o),
  /** The Vercel CLI, which refreshes its own login when it runs. */
  vercel: (args: string[]) => runCli("vercel", args, { timeout: 60_000 }),
  gcloud: (args: string[], o?: CliOptions) => runCli("gcloud", args, o),
  async gh(args: string[], stdin?: string): Promise<GhAnswer | undefined> {
    if (!Bun.which("gh")) return undefined;
    const child = Bun.spawn(["gh", ...args], {
      stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
      timeout: 30_000,
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return ghAnswer({ exit, stdout, stderr });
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
    const child = Bun.spawn([bin, ...args, "--standalone"], {
      stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "ignore",
      detached: true,
    });
    const timer = setTimeout(() => killGroup(child), 60_000);
    const [out, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]).finally(() =>
      clearTimeout(timer),
    );
    return { ok: exit === 0, out: out.trim() };
  },
};
const realHome = (what: string) => {
  if (host.home === homedir()) liveOnly(what);
};
const infisical = () => ({
  config: join(host.home, ".infisical", "infisical-config.json"),
  keyring: join(host.home, "infisical-keyring"),
  identity: join(host.home, ".infisical", "universal-auth.json"),
});
const requireProtocol = (s: Store, protocol: number) => requireNodeProtocol(s, protocol, "can't sync this login");

type OpencodeKey = Extract<Login, { id: "opencode" }>["credentials"][number];
/** A credential or integration id goes on OpenCode's command line, so it can never read as a flag. */
const OPENCODE_ID = /^[A-Za-z0-9_][\w.:@-]{0,255}$/;
/**
 * The API keys OpenCode keeps on this machine (`opencode auth export`), sorted so an unchanged set hashes the same, or
 * undefined without OpenCode. OAuth logins stay behind: they refresh, and two machines refreshing one rotating token log
 * each other out.
 */
async function opencodeKeys(): Promise<OpencodeKey[] | undefined> {
  const run = await host.opencode(["auth", "export"]);
  if (!run) return undefined;
  if (!run.ok) throw new Error("opencode auth export failed; sharing API keys needs OpenCode 2 or later");
  let all: unknown;
  try {
    // Anything the CLI prints before the list is skipped.
    all = JSON.parse(run.out.slice(run.out.indexOf("[")));
  } catch {
    throw new Error("opencode auth export printed something other than JSON");
  }
  if (!Array.isArray(all)) throw new Error("opencode auth export printed something other than a list");
  return all
    .flatMap((c) => {
      const key = c?.value?.type === "key" ? c.value.key : undefined;
      const usable =
        typeof key === "string" &&
        key &&
        typeof c.id === "string" &&
        OPENCODE_ID.test(c.id) &&
        typeof c.integrationID === "string" &&
        OPENCODE_ID.test(c.integrationID);
      if (!usable) return [];
      const label = typeof c.label === "string" ? c.label.slice(0, 256) : "";
      return [{ id: c.id, integrationID: c.integrationID, label, active: c.active === true, key }];
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * agy keeps a Google OAuth token with go-keyring: in the Keychain on macOS, and in this file on Linux without a D-Bus
 * session, which is every headless server.
 * ponytail: a Linux desktop with a keyring keeps it in the Secret Service instead, which is neither read nor written here.
 */
const AGY = { service: "gemini", account: "antigravity", prefix: "go-keyring-base64:" };
const agyFile = () => join(host.home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
const agyToken = z.object({
  token: z.object({ access_token: z.string().optional(), refresh_token: z.string().min(1) }),
  auth_method: z.string().optional(),
  id_token_email: z.string().optional(),
});

/** agy's saved login on this machine, or undefined when it has none it can use. */
async function antigravityToken() {
  let raw: string | undefined;
  if (host.platform === "darwin") {
    raw = await host.keychain(AGY.service, AGY.account);
    if (raw?.startsWith(AGY.prefix)) raw = Buffer.from(raw.slice(AGY.prefix.length), "base64").toString("utf8");
  } else if (existsSync(agyFile())) {
    raw = readFileSync(agyFile(), "utf8");
  }
  try {
    return raw ? agyToken.parse(JSON.parse(raw)) : undefined;
  } catch {
    return undefined;
  }
}

/** The Google account an access token belongs to, or undefined when it has expired or Google cannot be reached. */
async function googleEmail(accessToken?: string) {
  if (!accessToken) return;
  const res = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined);
  const body = await res?.json().catch(() => undefined);
  return res?.ok ? z.object({ email: z.email() }).safeParse(body).data?.email : undefined;
}

/**
 * The Vercel CLI's login: `auth.json` in its data folder (`getGlobalPathConfig` in @vercel/cli-config), unless its
 * `config.json` moved it to the system keyring. An OAuth login holds an access token with `expiresAt` (seconds) and a
 * refresh token. Vercel rotates the refresh token on every refresh and revokes the old one, so only the sharing machine
 * may ever refresh: other machines get the access token alone, and its own CLI renews it there (read).
 * ponytail: the CLI also reads a legacy `~/.now` when its data folder is missing; that one is neither read nor written.
 */
const vercelDir = () =>
  host.platform === "darwin"
    ? join(host.home, "Library", "Application Support", "com.vercel.cli")
    : join(
        (host.home === homedir() && process.env.XDG_DATA_HOME) || join(host.home, ".local", "share"),
        "com.vercel.cli",
      );
const vercelAuth = z
  .object({
    token: z.string().min(1).max(4096),
    expiresAt: z.number().int().positive().optional(),
    refreshToken: z.string().optional(),
    cachedUser: z
      .object({ username: z.string().max(320) })
      .partial()
      .optional(),
  })
  .passthrough();
function vercelLogin() {
  try {
    return vercelAuth.parse(JSON.parse(fileText(join(vercelDir(), "auth.json")) ?? "null"));
  } catch {
    return undefined;
  }
}
function vercelKeyring() {
  try {
    return JSON.parse(fileText(join(vercelDir(), "config.json")) ?? "{}").credStorage === "keyring";
  } catch {
    return false;
  }
}
/** The sharing machine renews the Vercel token this long before it expires, so other machines keep a working one. */
const VERCEL_RENEW_MS = 30 * 60_000;
const VERCEL_KEYRING =
  'the Vercel CLI keeps its login in the system keyring; set "credStorage": "file" in its config.json, then vercel login';

/**
 * gcloud's application-default credentials, which Google's client libraries and `gcloud auth application-default
 * print-access-token` read: an `authorized_user` refresh token for gcloud's own OAuth client. Google does not rotate
 * it, so every machine can use the same one; a Workspace session policy can still end it, daily for some
 * organizations. gcloud's own account login is separate and left alone.
 */
const adcFile = () =>
  join(
    (host.home === homedir() && process.env.CLOUDSDK_CONFIG) || join(host.home, ".config", "gcloud"),
    "application_default_credentials.json",
  );
const adcSchema = z
  .object({
    type: z.literal("authorized_user"),
    client_id: z.string().min(1),
    client_secret: z.string().min(1),
    refresh_token: z.string().min(1),
    account: z.string().optional(),
  })
  .passthrough();
const adc = (text: string | undefined) => {
  try {
    return adcSchema.parse(JSON.parse(text ?? "null"));
  } catch {
    return undefined;
  }
};
/** What Google's token endpoint answers to an application-default refresh token: an access token, or why not. */
async function googleToken(c: z.infer<typeof adcSchema>) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: c.client_id,
      client_secret: c.client_secret,
      refresh_token: c.refresh_token,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined);
  const body = z
    .object({ access_token: z.string().optional(), error: z.string().optional() })
    .safeParse(await res?.json().catch(() => undefined)).data;
  return { status: res?.status, token: res?.ok ? body?.access_token : undefined, error: body?.error };
}

/** This machine's login, or why it has none to share. */
async function read(s: Store, id: (typeof SHAREABLE)[number]): Promise<Login | string> {
  const old = nodesBelow(s, SINCE[id] ?? 0);
  if (old.length) return `update agentgate on ${old.join(", ")} first`;
  if (id === "github") {
    const token = await host.gh(["auth", "token", "--hostname", "github.com"]);
    if (!token) return "gh is not installed";
    if (!token.ok || !token.out) return "gh is not logged in to github.com (gh auth login)";
    const user = await host.gh(["config", "get", "--host", "github.com", "user"]);
    return { id, from: s.nodeId, account: user?.ok ? user.out : "", token: token.out };
  }
  if (id === "antigravity") {
    const login = await antigravityToken();
    if (!login) return "the Antigravity CLI is not logged in (run agy and sign in)";
    const refreshToken = login.token.refresh_token;
    // Only the refresh token is shared: Google keeps it valid while each machine fetches its own access tokens, and the
    // record stays the same until the user signs in again. Looking up the account once per login is enough.
    const shared = s.get("login", id);
    const known = shared?.id === id && shared.refreshToken === refreshToken ? shared.account : undefined;
    const account = login.id_token_email ?? (known || (await googleEmail(login.token.access_token))) ?? "";
    return { id, from: s.nodeId, account, refreshToken, authMethod: login.auth_method ?? "consumer" };
  }
  if (id === "vercel") {
    if (vercelKeyring()) return VERCEL_KEYRING;
    let login = vercelLogin();
    if (!login) return "the Vercel CLI is not logged in (vercel login)";
    // Vercel's own CLI renews its access token when it runs, which is the only refresh any machine does.
    if (login.refreshToken && login.expiresAt && login.expiresAt * 1000 - s.now() < VERCEL_RENEW_MS) {
      await host.vercel(["whoami"]);
      login = vercelLogin();
      if (!login) return "the Vercel login expired (vercel login)";
    }
    const shared = s.get("login", id);
    const known = shared?.id === id && shared.from === s.nodeId ? shared.account : undefined;
    const whoami = async () => (await host.vercel(["whoami"]))?.out.split("\n").at(-1)?.trim().slice(0, 320);
    const account = login.cachedUser?.username || known || (await whoami()) || "";
    return { id, from: s.nodeId, account, token: login.token, ...(login.expiresAt && { expiresAt: login.expiresAt }) };
  }
  if (id === "gcloud") {
    const credentials = fileText(adcFile());
    const login = adc(credentials);
    if (!credentials || !login) {
      return "gcloud has no application-default login (gcloud auth application-default login)";
    }
    const shared = s.get("login", id);
    const same = shared?.id === id && adc(shared.credentials)?.refresh_token === login.refresh_token;
    const account = login.account || (same && shared.account) || (await googleEmail((await googleToken(login)).token));
    return { id, from: s.nodeId, account: account || "", credentials };
  }
  if (id === "opencode") {
    let credentials;
    try {
      credentials = await opencodeKeys();
    } catch (e) {
      return getErrorMessage(e);
    }
    if (!credentials) return "OpenCode is not installed";
    if (!credentials.length) return "OpenCode has no API keys (opencode auth login)";
    const integrations = [...new Set(credentials.map((c) => c.integrationID))].join(", ");
    return { id, from: s.nodeId, account: integrations.slice(0, 320), credentials };
  }

  const files = infisical();
  if (!existsSync(files.config)) return "the Infisical CLI is not logged in";
  let config;
  try {
    config = JSON.parse(readFileSync(files.config, "utf8"));
  } catch {
    return "the Infisical CLI config could not be read";
  }
  const { profile, email } = activeInfisical(config);
  if (!profile || !email) return "the Infisical CLI is not logged in";
  if (config.vaultBackendType !== "file") {
    return "the Infisical CLI keeps its login in the system keychain; run `infisical vault set file`, then `infisical login`";
  }
  if (!existsSync(join(files.keyring, profile))) return "the Infisical login file is missing; run `infisical login`";

  // The default profile first, then every other one signed in here. A node from before `sessions` gets the default only.
  const every = !nodesBelow(s, INFISICAL_PROFILES_PROTOCOL).length;
  const listed: { name?: unknown; email?: unknown }[] | undefined = Array.isArray(config.profiles)
    ? config.profiles
    : undefined;
  const others = (every ? (listed ?? []) : [])
    .map((p) => p?.name)
    .filter((n): n is string => n !== profile && isKeyringName(n) && !!fileText(join(files.keyring, n)));
  const sessions = Object.fromEntries(
    [profile, ...others].map((n) => [n, readFileSync(join(files.keyring, n), "utf8")]),
  );
  // Other machines get no profiles, users or keyring files beyond these.
  const profiles = listed?.filter((p) => typeof p?.name === "string" && p.name in sessions);
  const emails = new Set([email, ...(profiles ?? []).map((p) => p.email)]);
  const users = Array.isArray(config.loggedInUsers)
    ? config.loggedInUsers.filter((u: { email?: unknown }) => emails.has(u?.email))
    : [];
  // Bindings name this machine's directories; every machine keeps its own (apply), and gets the repositories they cover.
  const { directoryProfiles, ...rest } = config;
  const shared = JSON.stringify({ ...rest, loggedInUsers: users, profiles }, null, 2);
  const repos = every ? sharedRepos(s, ownBindings(s, directoryProfiles), sessions) : undefined;
  return {
    id,
    from: s.nodeId,
    account: email,
    config: shared,
    keyring: sessions[profile]!,
    ...(every && { sessions }),
    ...(repos && Object.keys(repos).length && { repos }),
  };
}

/** Directory → profile for each binding agentgate wrote into this machine's Infisical CLI config (bindCheckouts). */
const boundLocal = defineLocal("infisicalBindings", z.record(z.string(), z.string()));
/** Repository → profile for each repository this machine's own bindings covered when it last shared (sharedRepos). */
const ownReposLocal = defineLocal("infisicalOwnRepos", z.record(z.string(), z.string()));

/** The user's own directory bindings in a CLI config: every one but those agentgate wrote. */
function ownBindings(s: Store, directoryProfiles: unknown) {
  const ours = boundLocal.get(s) ?? {};
  const own: Record<string, string> = {};
  const all = directoryProfiles && typeof directoryProfiles === "object" ? Object.entries(directoryProfiles) : [];
  for (const [dir, name] of all) if (typeof name === "string" && ours[dir] !== name) own[dir] = name;
  return own;
}

/**
 * The repository bindings to share: the shared login's, updated with the repositories this machine's own bindings
 * cover. A repository whose binding the user removed here drops out; the rest stay, so signing in again from a machine
 * that never had them, such as a server, keeps them.
 */
function sharedRepos(s: Store, bindings: Record<string, string>, sessions: Record<string, string>) {
  const previous = s.get("login", "infisical");
  const repos: Record<string, string> = { ...(previous?.id === "infisical" ? previous.repos : undefined) };
  const mine = boundRepos(s, bindings, sessions);
  for (const project of Object.keys(ownReposLocal.get(s) ?? {})) if (!mine[project]) delete repos[project];
  ownReposLocal.set(s, undefined, Object.keys(mine).length ? mine : undefined);
  Object.assign(repos, mine);
  return Object.fromEntries(Object.entries(repos).filter(([, profile]) => profile in sessions));
}

/** The binding the CLI applies in `dir`: the nearest bound directory at or above it. */
function governing(bindings: Record<string, string>, dir: string) {
  for (let at = dir; ; at = dirname(at)) {
    if (bindings[at]) return bindings[at];
    if (dirname(at) === at) return undefined;
  }
}

/** Each repository whose checkout here a binding to a shared profile covers, with that profile. */
function boundRepos(s: Store, bindings: Record<string, string>, sessions: Record<string, string>) {
  const repos: Record<string, string> = {};
  for (const { project, trees } of checkoutTrees(s).sort((a, b) => a.trees[0]!.localeCompare(b.trees[0]!))) {
    const profile = trees.map((tree) => governing(bindings, tree)).find((name) => name && name in sessions);
    if (profile) repos[project] ??= profile;
  }
  return repos;
}

/**
 * Bind this machine's checkouts and worktrees of each repository the shared Infisical login names to its profile, in
 * the CLI's own config, so `infisical` there picks that profile with no flag. A directory the user bound themselves
 * keeps their profile; a binding agentgate wrote goes when its worktree, repository binding or the login does.
 */
export function bindCheckouts(s: Store) {
  const l = s.get("login", "infisical");
  const repos = new Map(Object.entries((l?.id === "infisical" && l.repos) || {}).map(([p, n]) => [p.toLowerCase(), n]));
  const ours = boundLocal.get(s) ?? {};
  if (!repos.size && !Object.keys(ours).length) return;
  const config = localInfisical();
  if (!config) return;
  const own = ownBindings(s, config.directoryProfiles);
  const names = new Set(profileNames(config));
  const want: Record<string, string> = {};
  for (const { project, trees } of checkoutTrees(s)) {
    const profile = repos.get(project.toLowerCase());
    if (!profile || !names.has(profile)) continue;
    for (const tree of trees) if (!own[tree]) want[tree] = profile;
  }
  const next = Object.fromEntries(Object.entries({ ...own, ...want }).sort(([a], [b]) => a.localeCompare(b)));
  const before =
    config.directoryProfiles && typeof config.directoryProfiles === "object" ? config.directoryProfiles : {};
  const same = (a: object, b: object) =>
    JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
  if (!same(next, before)) {
    const directoryProfiles = Object.keys(next).length ? next : undefined;
    atomicWrite(infisical().config, JSON.stringify({ ...config, directoryProfiles }, null, 2));
  }
  boundLocal.set(s, undefined, Object.keys(want).length ? want : undefined);
}

/** A keyring file name the Infisical CLI could have written; a name from another machine becomes a file name here. */
const isKeyringName = (name: unknown): name is string =>
  typeof name === "string" && !!name && basename(name) === name && !name.startsWith(".");
const fileText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);
/** This machine's Infisical CLI config, or undefined when it has none it can read. */
function localInfisical(): Record<string, unknown> | undefined {
  try {
    const config = JSON.parse(fileText(infisical().config) ?? "null");
    return config && typeof config === "object" ? config : undefined;
  } catch {
    return undefined;
  }
}
const profileNames = (config: { profiles?: unknown } | undefined) =>
  Array.isArray(config?.profiles)
    ? config.profiles.flatMap((p: { name?: unknown }) => (typeof p?.name === "string" ? [p.name] : []))
    : [];
/** The profiles a shared `infisical` login signs in, the default first: one session in a login from before `sessions`. */
function sharedSessions(l: Extract<StoredLogin, { id: "infisical" }>): Readonly<Record<string, string>> {
  if (l.sessions) return l.sessions;
  let profile = l.account;
  try {
    profile = activeInfisical(JSON.parse(l.config)).profile || profile;
  } catch {
    // A config that does not parse still names its session by the account, as before profiles.
  }
  return { [profile]: l.keyring };
}

/**
 * The profile the Infisical CLI signs in with and its email. Since profiles (0.44) the CLI leaves `loggedInUserEmail`
 * empty and keeps the session in the keyring file named after `activeProfile`; older configs name it by email.
 */
function activeInfisical(config: { activeProfile?: unknown; profiles?: unknown; loggedInUserEmail?: unknown }) {
  const name = config?.activeProfile;
  if (typeof name === "string" && name) {
    const profiles: { name?: unknown; email?: unknown }[] = Array.isArray(config.profiles) ? config.profiles : [];
    const email = profiles.find((p) => p?.name === name)?.email;
    return { profile: name, email: typeof email === "string" ? email : undefined };
  }
  const email = typeof config?.loggedInUserEmail === "string" ? config.loggedInUserEmail : undefined;
  return { profile: email, email };
}

/** Sign this machine in with a login another machine shared. */
async function apply(l: StoredLogin) {
  await typedSwitch(l, "id", {
    [IDENTITY]: (l) => {
      atomicWrite(
        infisical().identity,
        JSON.stringify({ clientId: l.account, clientSecret: l.clientSecret, siteUrl: l.siteUrl }, null, 2),
      );
    },
    github: async (l) => {
      const current = await host.gh(["auth", "token", "--hostname", "github.com"]);
      if (!current) throw new Error("install gh to sign in to GitHub");
      if (!current.ok || current.out !== l.token) {
        const login = await host.gh(
          ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--with-token"],
          l.token,
        );
        if (!login?.ok) throw new Error("gh auth login failed");
      }
      // git itself uses gh's login over HTTPS, which is how T3 Code clones synced projects.
      const git = await host.gh(["auth", "setup-git", "--hostname", "github.com"]);
      if (!git?.ok) throw new Error("gh auth setup-git failed");
    },
    opencode: async (l) => {
      const here = await opencodeKeys();
      if (!here) throw new Error("install OpenCode to use its shared API keys");
      const run = async (args: string[], stdin?: string) => {
        if (!(await host.opencode(args, stdin))?.ok) throw new Error(`opencode ${args.slice(0, 2).join(" ")} failed`);
      };
      // Import skips an id it already has, so a key changed under the same id is logged out first.
      for (const c of l.credentials) {
        const old = here.find((h) => h.id === c.id);
        if (old && old.key !== c.key) await run(["auth", "logout", c.integrationID, c.id]);
      }
      const value = l.credentials.map(({ key, ...c }) => ({ ...c, value: { type: "key", key } }));
      await run(["auth", "import"], JSON.stringify(value));
      // An imported key does not take over from one this machine already uses for the same provider; the shared one wins.
      for (const c of l.credentials.filter((c) => c.active)) {
        if (here.some((h) => h.integrationID === c.integrationID && h.id !== c.id && h.active)) {
          await run(["auth", "switch", c.integrationID, c.id]);
        }
      }
    },
    antigravity: async (l) => {
      // The user shared it to use it everywhere, so a machine without agy gets it.
      if (!host.hasAgy() && !(await host.installAgy())) {
        throw new Error(
          "installing the Antigravity CLI failed; install it with curl -fsSL https://antigravity.google/cli/install.sh | bash",
        );
      }
      if ((await antigravityToken())?.token.refresh_token === l.refreshToken) return;
      // agy fetches an access token with the refresh token the first time it runs.
      const saved = JSON.stringify({
        token: { refresh_token: l.refreshToken, token_type: "Bearer" },
        auth_method: l.authMethod,
      });
      if (host.platform !== "darwin") return atomicWrite(agyFile(), saved);
      await host.setKeychain(AGY.service, AGY.account, AGY.prefix + Buffer.from(saved).toString("base64"));
      if ((await antigravityToken())?.token.refresh_token !== l.refreshToken) {
        throw new Error("the Antigravity login could not be saved in the Keychain");
      }
    },
    vercel: (l) => {
      if (vercelKeyring()) throw new Error(VERCEL_KEYRING);
      if (vercelLogin()?.token === l.token) return;
      // No refresh token: a machine that refreshed would revoke the sharing machine's (vercelDir).
      const auth = {
        "// Note": "This is your Vercel credentials file. DO NOT SHARE!",
        "// Docs": "https://vercel.com/docs/projects/project-configuration/global-configuration#auth.json",
        token: l.token,
        ...(l.expiresAt && { expiresAt: l.expiresAt }),
      };
      atomicWrite(join(vercelDir(), "auth.json"), JSON.stringify(auth, null, 2));
    },
    gcloud: (l) => {
      const file = adcFile();
      if (fileText(file) === l.credentials) return;
      if (existsSync(file) && !existsSync(`${file}.before-agentgate`)) copyFileSync(file, `${file}.before-agentgate`);
      atomicWrite(file, l.credentials);
    },
    infisical: (l) => {
      const files = infisical();
      const sessions = sharedSessions(l);
      if (!Object.keys(sessions).every(isKeyringName)) {
        throw new Error("the shared Infisical profile name is not a file name");
      }
      const shared = JSON.parse(l.config);
      // This machine's directory bindings stay, as long as the profile they select is still here.
      const names = new Set([...Object.keys(sessions), ...profileNames(shared)]);
      const here = localInfisical()?.directoryProfiles;
      const bindings = Object.entries(here && typeof here === "object" ? here : {}).filter(
        ([, name]) => typeof name === "string" && names.has(name),
      );
      const entries = Object.keys(sessions).map((name) => join(files.keyring, name));
      for (const file of [files.config, ...entries]) {
        const backup = `${file}.before-agentgate`;
        if (existsSync(file) && !existsSync(backup)) copyFileSync(file, backup);
      }
      for (const [name, session] of Object.entries(sessions)) atomicWrite(join(files.keyring, name), session);
      const directoryProfiles = bindings.length ? Object.fromEntries(bindings) : undefined;
      atomicWrite(files.config, JSON.stringify({ ...shared, directoryProfiles }, null, 2));
    },
  });
}

/** `infisical login status` first shipped in this release; an older CLI would take `status` as an argument and start a login. */
const INFISICAL_STATUS = "0.43.86";

/**
 * Why a login in place on this machine does not work, asked of the service itself, or nothing when it works or there
 * is no telling (offline, or no Infisical CLI that can check), with the Infisical profiles to sign in to again. Never
 * includes a token, and never starts a login.
 */
async function check(l: StoredLogin, now: number): Promise<Pick<State, "problem" | "expired">> {
  if (l.id === "github") {
    const res = await fetch("https://api.github.com/user", {
      headers: { authorization: `token ${l.token}`, "user-agent": "agentgate" },
      signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined);
    await res?.body?.cancel();
    return res?.status === 401
      ? {
          problem: `GitHub rejected the shared token; run gh auth login on ${l.from}, then agentgate logins share github`,
        }
      : {};
  }
  if (l.id === "vercel") {
    // Only the sharing machine renews it, so it lapses elsewhere while that machine sleeps or is offline.
    return l.expiresAt && l.expiresAt * 1000 < now
      ? { problem: `the shared Vercel token expired; ${l.from} renews it once it is online` }
      : {};
  }
  if (l.id === "gcloud") {
    const login = adc(l.credentials);
    const answer = login ? await googleToken(login) : undefined;
    return answer?.status === 400 && /^invalid_(grant|rapt)$/.test(answer.error ?? "")
      ? {
          problem: `Google ended the gcloud application-default login; run agentgate logins signin gcloud on a machine with a browser`,
        }
      : {};
  }
  if (l.id !== "infisical") return {};
  const version = (await host.infisical(["--version"]))?.out.match(/\d+\.\d+\.\d+/)?.[0];
  if (!version || version.localeCompare(INFISICAL_STATUS, "en", { numeric: true }) < 0) return {};
  // A login from before `sessions` is checked as the CLI's default profile, which it is on this machine.
  const profiles = l.sessions ? Object.keys(l.sessions) : [undefined];
  const problems: string[] = [];
  const expired: Record<string, string> = {};
  for (const profile of profiles) {
    const why = await sessionProblem(l.account, profile);
    if (!why) continue;
    problems.push(profiles.length > 1 ? `${profile}: ${why}` : why);
    if (profile) expired[profile] = why;
  }
  return {
    ...(problems.length && { problem: problems.join("; ").slice(0, 1000) }),
    ...(Object.keys(expired).length && { expired }),
  };
}

/** Why one Infisical profile's session does not work here, from the CLI's own status command. */
async function sessionProblem(account: string, profile?: string) {
  const status = await host.infisical(["login", "status", "--json", ...(profile ? ["--profile", profile] : [])]);
  type Session = {
    principalType?: string;
    profile?: string;
    email?: string;
    status?: string;
    token?: { exp?: number };
  };
  let sessions: Session[];
  try {
    sessions = JSON.parse(status!.out.slice(status!.out.indexOf("{"))).sessions;
    if (!Array.isArray(sessions)) return;
  } catch {
    // Output this check cannot read is no telling, so no problem is reported.
    return;
  }
  const session = sessions.find(
    (x) => x?.principalType === "user" && (profile ? (x.profile ?? profile) === profile : x.email === account),
  );
  if (!session) return `the Infisical CLI here is not signed in as ${profile ?? account}`;
  if (session.status === "rejected") return "Infisical rejected the session; it was signed out or revoked";
  if (session.status !== "expired") return;
  const exp = session.token?.exp;
  return `the Infisical session expired${typeof exp === "number" ? ` on ${new Date(exp * 1000).toISOString().slice(0, 10)}` : ""}`;
}

/** `expired`: why each Infisical profile whose session does not work on this machine needs a new sign-in. */
type State = { hash?: string; error?: string; problem?: string; expired?: Record<string, string> };
const state = (s: Store, id: LoginId): State => JSON.parse(s.local(`login:${id}`) ?? "{}");
const setState = (s: Store, id: LoginId, value: State) => s.setLocal(`login:${id}`, JSON.stringify(value));
const hash = (l: StoredLogin) => new Bun.CryptoHasher("sha256").update(JSON.stringify(l)).digest("hex");

/** Share this machine's logins with every node. Logins this machine does not use are skipped, never shared. */
export async function shareLogins(s: Store, only?: LoginId) {
  realHome("Sharing this machine's logins");
  requireProtocol(s, LOGINS_PROTOCOL);
  if (only === IDENTITY) throw new Error("set the Infisical machine identity with agentgate logins identity");

  const out: { id: LoginId; account?: string; skipped?: string }[] = [];
  for (const id of only ? [only] : SHAREABLE) {
    const login = await read(s, id);
    if (typeof login === "string") {
      out.push({ id, skipped: login });
      continue;
    }
    s.put("login", id, login);
    setState(s, id, { hash: hash(login) });
    out.push({ id, account: shownAccount(login) });
  }
  return out;
}

/** The API address of the Infisical instance this machine's CLI signs in to by default, as its config spells it: on the
 * default profile, or at the top level in a config from before profiles. */
function infisicalDomain() {
  const config = localInfisical();
  const profiles: { name?: unknown; domain?: unknown }[] = Array.isArray(config?.profiles) ? config.profiles : [];
  const domain = (profiles.find((p) => p?.name === config?.activeProfile) ?? profiles[0])?.domain;
  if (typeof domain === "string" && domain) return domain;
  const legacy = config?.LoggedInUserDomain;
  return typeof legacy === "string" && legacy ? legacy : undefined;
}

/** The Infisical instance this machine's CLI is signed in to, else Infisical Cloud (US). */
export function infisicalSite() {
  try {
    const domain = infisicalDomain();
    if (domain) return new URL(domain).origin;
  } catch {
    // An address the CLI wrote but URL rejects: the default site applies.
  }
  return "https://app.infisical.com";
}

/** Check an Infisical machine identity with Infisical, then keep it on every machine. */
export async function setInfisicalIdentity(
  s: Store,
  input: { clientId: string; clientSecret: string; siteUrl: string },
) {
  realHome("Setting the Infisical machine identity");
  requireProtocol(s, IDENTITY_PROTOCOL);
  const siteUrl = new URL(input.siteUrl).origin;
  const res = await fetch(`${siteUrl}/api/v1/auth/universal-auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ clientId: input.clientId, clientSecret: input.clientSecret }),
  }).catch(() => {
    throw new Error(`Infisical at ${siteUrl} is not reachable`);
  });
  await res.body?.cancel();
  if (!res.ok) throw new Error(`Infisical at ${siteUrl} did not accept this client id and secret (${res.status})`);
  s.put("login", IDENTITY, {
    id: IDENTITY,
    from: s.nodeId,
    account: input.clientId,
    clientSecret: input.clientSecret,
    siteUrl,
  });
  await syncLogins(s);
}

/** What the Infisical MCP server preset signs in with: the machine identity, which is on every node. */
export function infisicalMcpEnv(s: Store) {
  const l = s.get("login", IDENTITY);
  if (l?.id !== IDENTITY) {
    throw new Error(
      "Infisical: set an Infisical machine identity first (agentgate logins identity, or Shared logins in the app)",
    );
  }
  return {
    INFISICAL_UNIVERSAL_AUTH_CLIENT_ID: l.account,
    INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET: l.clientSecret,
    INFISICAL_HOST_URL: l.siteUrl,
  };
}

/** Stop sharing a login. Machines already signed in stay signed in; the machine identity leaves every machine. */
export function forgetLogin(s: Store, id: LoginId) {
  if (!s.get("login", id)) throw new Error(`${id} is not shared`);
  if (id === IDENTITY) realHome("Forgetting the Infisical machine identity");
  s.del("login", id);
  if (id === IDENTITY) rmSync(infisical().identity, { force: true });
  s.setLocal(`login:${id}`, undefined);
  if (id === "infisical") bindCheckouts(s);
  publish(s);
}

/** This node's login problems on its own node record, so every machine shows where a shared login does not work. */
function publish(s: Store) {
  const problems: Record<string, string> = {};
  for (const l of s.list("login")) {
    const { error, problem } = state(s, l.id);
    if (error ?? problem) problems[l.id] = (error ?? problem)!;
  }
  const me = s.get("node", s.nodeId);
  const next = Object.keys(problems).length ? problems : undefined;
  if (me && JSON.stringify(me.loginProblems) !== JSON.stringify(next)) {
    s.put("node", s.nodeId, { ...me, loginProblems: next });
  }
}

/** One daemon round: the sharing node re-reads its logins, every other node signs in with any that changed. */
export async function syncLogins(s: Store) {
  for (const l of s.list("login")) {
    if (l.from === s.nodeId && l.id !== IDENTITY) {
      const current = await read(s, l.id);
      if (typeof current === "string") {
        setState(s, l.id, { error: `${current}; other machines keep the last shared login` });
        continue;
      }
      if (hash(current) !== hash(l)) s.put("login", l.id, current);
      setState(s, l.id, { hash: hash(current), ...(await check(current, s.now())) });
      continue;
    }

    // The Vercel CLI empties auth.json when the shared token has expired, so a renewed one is written again.
    const missing = l.id === "vercel" && vercelLogin()?.token !== l.token;
    if (state(s, l.id).hash !== hash(l) || missing) {
      try {
        await apply(l);
        s.log(l.id, l.account, "", 0, 0, `signed in with the login shared from ${l.from}`);
      } catch (e) {
        setState(s, l.id, { error: getErrorMessage(e) });
        continue;
      }
    }
    // Signed in is not the same as working: a shared Infisical session expires on every machine at once.
    setState(s, l.id, { hash: hash(l), ...(await check(l, s.now())) });
  }
  // A forgotten machine identity must stop being used here too, or tools keep authenticating with it.
  if (!s.get("login", IDENTITY) && s.local(`login:${IDENTITY}`)) {
    rmSync(infisical().identity, { force: true });
    s.setLocal(`login:${IDENTITY}`, undefined);
  }
  bindCheckouts(s);
  publish(s);
}

/** The profile this machine's Infisical CLI keeps `account`'s session under. */
function profileFor(account: string) {
  const config = localInfisical();
  const profiles: { name?: unknown; email?: unknown }[] = Array.isArray(config?.profiles) ? config.profiles : [];
  const profile =
    profiles.find((p) => p?.email === account && p.name === config?.activeProfile) ??
    profiles.find((p) => p?.email === account);
  if (typeof profile?.name === "string") return profile.name;
  if (!profiles.length && config?.loggedInUserEmail === account) return account; // a config from before profiles
  throw new Error(
    `the Infisical CLI here has no login for ${account}; run infisical login in a terminal, then agentgate logins share infisical`,
  );
}

/** The profile names the Infisical CLI accepts (`ValidateProfileName`). */
const INFISICAL_PROFILE = /^[A-Za-z0-9][A-Za-z0-9@._+-]{0,63}$/;

/**
 * Sign the Infisical CLI here in again to `profile`, by default the first shared profile whose session no longer works
 * here, else the shared default account's, then share the fresh login with every machine. With `add`, sign in to
 * another account or organization as the new profile `profile` instead, which leaves the CLI's default alone. The CLI's
 * browser login answers on this machine's loopback, so it has to run where the browser is: from the app on its own
 * machine, where the CLI opens the browser on macOS and `url` gets the address to open elsewhere, or in a `terminal`
 * on any machine, where the CLI also takes the token the browser shows when it cannot reach a headless server.
 */
export async function signInInfisical(
  s: Store,
  o: { profile?: string; add?: boolean; terminal?: boolean; signal?: AbortSignal; url?: (url: string) => void } = {},
) {
  realHome("Signing in to Infisical");
  const names = profileNames(localInfisical());
  let profile: string;
  if (o.add) {
    if (!o.profile || !INFISICAL_PROFILE.test(o.profile)) {
      throw new Error(
        "name the new Infisical profile with up to 64 letters, digits and @ . _ + -, starting with a letter or digit",
      );
    }
    if (names.includes(o.profile)) {
      throw new Error(`the Infisical CLI here already has a profile ${o.profile}; sign in to it again instead`);
    }
    profile = o.profile;
  } else {
    const shared = s.get("login", "infisical");
    if (!shared) throw new Error("Infisical is not shared; run infisical login, then agentgate logins share infisical");
    profile = o.profile ?? Object.keys(state(s, "infisical").expired ?? {})[0] ?? profileFor(shared.account);
    if (o.profile && !names.includes(o.profile)) {
      throw new Error(`the Infisical CLI here has no profile ${o.profile}; infisical profile list shows them`);
    }
  }
  const help = await host.infisical(["login", "--help"]);
  if (!help) throw new Error("install the Infisical CLI to sign in");
  if (!help.ok || !/--profile\b/.test(help.out) || (o.add && !/--save-as\b/.test(help.out))) {
    throw new Error("update the Infisical CLI to sign in from Agentgate; on macOS, run brew upgrade infisical");
  }

  let printed = "";
  let report = o.url;
  // An explicit profile never moves the CLI's default, so the other profiles' unbound directories keep theirs. A new
  // profile has no instance yet, and without --domain the CLI asks for one on a terminal the daemon does not have.
  const domain = o.add ? infisicalDomain() : undefined;
  const args = ["login", o.add ? "--save-as" : "--profile", profile, ...(domain ? ["--domain", domain] : [])];
  const login = await host.infisical(args, {
    terminal: o.terminal,
    signal: o.signal,
    timeout: 11 * 60_000, // the CLI gives the browser 10 minutes
    stderr: (text) => {
      const url = (printed += text).match(/https?:\/\/\S+callback_port=\d+/)?.[0];
      if (url && report) {
        report(url);
        report = undefined;
      }
    },
  });
  if (!login) throw new Error("install the Infisical CLI to sign in");
  if (!login.ok) throw new Error(loginFailure(profile, printed));
  const [result] = await shareLogins(s, "infisical");
  if (result?.skipped) throw new Error(result.skipped);
  return profile;
}

/**
 * Why `infisical login` failed, from what it printed. A browser already signed in to Infisical finishes the login at
 * once as that account, which the CLI will not store under another account's profile. The login output holds no
 * secrets (the token only goes to stdout with --plain), so its last line is safe to pass on.
 */
function loginFailure(profile: string, printed: string) {
  const text = printed.replace(/\x1b\[[0-9;]*m/g, "");
  const other = text.match(/but you signed in as (\S+?)\.?(?:\s|$)/)?.[1];
  if (other) {
    return `the browser is signed in to Infisical as ${other}, not the account of profile ${profile}; sign out of Infisical in the browser and try again, or use Add sign-in to keep ${other} as a new profile`;
  }
  const last = text.trim().split("\n").at(-1)?.trim().slice(0, 200);
  return last ? `the Infisical login did not finish: ${last}` : "the Infisical login did not finish";
}

/**
 * Bind every machine's checkouts and worktrees of `project` to the shared Infisical profile `profile`, or with no
 * profile, let them use the CLI's default again. It changes the shared login's repository bindings, which bindCheckouts
 * applies on each machine; the sharing machine keeps them when it shares again (sharedRepos). A repository its own
 * `infisical profile bind` covers there follows that binding instead, so it is refused here.
 */
export function bindInfisicalRepo(s: Store, project: string, profile: string | undefined) {
  const l = s.get("login", "infisical");
  if (l?.id !== "infisical") throw new Error("Infisical is not shared; share it from the machine with its login first");
  if (!l.sessions) throw new Error("update agentgate on every machine to bind repositories to Infisical profiles");
  if (profile !== undefined && !(profile in l.sessions)) {
    throw new Error(
      `${profile} is not a shared Infisical profile; the shared ones are ${Object.keys(l.sessions).join(", ")}`,
    );
  }
  const same = (p: string) => p.toLowerCase() === project.toLowerCase();
  const own = Object.entries(l.from === s.nodeId ? (ownReposLocal.get(s) ?? {}) : {}).find(([p]) => same(p))?.[1];
  if (own && own !== profile) {
    throw new Error(
      `a checkout of ${project} here is bound to ${own} with infisical profile bind; run infisical profile unbind in it first`,
    );
  }
  const repos = Object.fromEntries(Object.entries(l.repos ?? {}).filter(([p]) => !same(p)));
  if (profile) repos[project] = profile;
  s.put("login", "infisical", { ...l, repos: Object.keys(repos).length ? repos : undefined });
}

/**
 * Delete an Infisical CLI profile here, which also revokes its session with Infisical, then share the profiles left with
 * every machine; they take the shared CLI config, so the profile leaves them too. The last profile stays: stop sharing
 * Infisical instead.
 */
export async function removeInfisicalProfile(s: Store, profile: string) {
  realHome("Removing an Infisical profile");
  if (!s.get("login", "infisical")) throw new Error("Infisical is not shared");
  const names = profileNames(localInfisical());
  if (!names.includes(profile)) throw new Error(`the Infisical CLI here has no profile ${profile}`);
  if (names.length === 1) throw new Error(`${profile} is the only Infisical profile; stop sharing Infisical instead`);
  const deleted = await host.infisical(["profile", "delete", profile]);
  if (!deleted) throw new Error("install the Infisical CLI to remove a profile");
  if (!deleted.ok) throw new Error(`the Infisical CLI could not delete the profile ${profile}`);
  const [result] = await shareLogins(s, "infisical");
  if (result?.skipped) throw new Error(result.skipped);
}

/**
 * Sign gcloud's application-default login here in again with `gcloud auth application-default login`, then share it
 * with every machine. Like Infisical's, the browser login answers on this machine's loopback: from the app on its own
 * machine, where gcloud opens the browser on macOS and `url` gets the address, or in a `terminal`.
 */
export async function signInGcloud(
  s: Store,
  o: { terminal?: boolean; signal?: AbortSignal; url?: (url: string) => void } = {},
) {
  realHome("Signing in to Google Cloud");
  let printed = "";
  let report = o.url;
  const login = await host.gcloud(["auth", "application-default", "login"], {
    terminal: o.terminal,
    signal: o.signal,
    timeout: 11 * 60_000,
    stderr: (text) => {
      const url = (printed += text).match(/(https:\/\/accounts\.google\.com\/\S+)\s/)?.[1];
      if (url && report) {
        report(url);
        report = undefined;
      }
    },
  });
  if (!login) throw new Error("install the Google Cloud CLI (gcloud) to sign in");
  if (!login.ok) {
    // gcloud's errors name the step that failed, never a token.
    const last = printed.trim().split("\n").at(-1)?.trim().slice(0, 200);
    throw new Error(last ? `the gcloud login did not finish: ${last}` : "the gcloud login did not finish");
  }
  const [result] = await shareLogins(s, "gcloud");
  if (result?.skipped) throw new Error(result.skipped);
  return result?.account ?? "";
}

let signingIn: { promise: Promise<string | undefined>; what: string } | undefined;
/** Starts a browser sign-in in the daemon and answers with its address once the CLI prints it. The login waits for the
 * browser after the request ends, so `signal` (the daemon stopping) is what ends it early. One runs at a time, as a
 * CLI's browser login answers on a fixed loopback port. */
function startSignIn(
  s: Store,
  o: { id: LoginId; what: string; name: string; done: string },
  signIn: (url: (url: string) => void) => Promise<string>,
) {
  if (signingIn && signingIn.what !== o.what) {
    throw new Error(`a sign-in to ${signingIn.what} is still waiting for the browser; finish that first`);
  }
  if (signingIn) return signingIn.promise;
  const promise = new Promise<string | undefined>((resolve, reject) => {
    signIn(resolve)
      .then(
        (signedIn) => {
          s.log(o.id, signedIn, "", 0, 0, o.done);
          resolve(undefined);
        },
        (e) => {
          const account = s.get("login", o.id)?.account ?? "";
          s.log(o.id, account, "", 0, 0, `${o.name} sign-in failed: ${getErrorMessage(e)}`);
          reject(e);
        },
      )
      .finally(() => (signingIn = undefined));
  });
  signingIn = { promise, what: o.what };
  return promise;
}

/** signInInfisical in the daemon (startSignIn). */
export const startInfisicalSignIn = (s: Store, o: { signal?: AbortSignal; profile?: string; add?: boolean } = {}) =>
  startSignIn(
    s,
    {
      id: "infisical",
      what: o.profile ?? "Infisical",
      name: "Infisical",
      done: "signed in to Infisical again and shared it with every machine",
    },
    (url) => signInInfisical(s, { ...o, url }),
  );

/** signInGcloud in the daemon (startSignIn). */
export const startGcloudSignIn = (s: Store, o: { signal?: AbortSignal } = {}) =>
  startSignIn(
    s,
    {
      id: "gcloud",
      what: "Google Cloud",
      name: "gcloud",
      done: "signed in to gcloud's application-default login again and shared it with every machine",
    },
    (url) => signInGcloud(s, { ...o, url }),
  );

/** Shared logins, whether this machine uses them, and the machines where they do not work. Never includes the secrets. */
export function listLogins(s: Store) {
  const logins = s.list("login");
  if (!logins.length) return [];
  const nodes = s.list("node");
  return logins.map((l) => {
    const local = state(s, l.id);
    const signedIn = !local.error && local.hash === hash(l);
    const problems = nodes.flatMap((n) =>
      n.loginProblems?.[l.id] ? [{ node: n.id, problem: n.loginProblems[l.id]! }] : [],
    );
    const profiles = l.id === "infisical" && l.sessions ? profileList(l, local.expired) : undefined;
    return {
      id: l.id,
      account: shownAccount(l),
      ...(profiles && { profiles }),
      ...(l.id === "infisical" && l.repos && { repos: l.repos }),
      from: l.from,
      signedIn,
      error: local.error,
      problems,
    };
  });
}

/** The shared Infisical profiles, the default first, with their account, organization and why each does not work here. */
function profileList(l: Extract<StoredLogin, { id: "infisical" }>, expired: State["expired"]) {
  let config: { profiles?: { name?: unknown; email?: unknown; organizationName?: unknown }[] } = {};
  try {
    config = JSON.parse(l.config);
  } catch {
    // The schema only lets a config that parses through.
  }
  return Object.keys(l.sessions ?? {}).map((name) => {
    const { email, organizationName } = config.profiles?.find((p) => p?.name === name) ?? {};
    return {
      name,
      ...(typeof email === "string" && { email }),
      ...(typeof organizationName === "string" && organizationName && { organization: organizationName }),
      ...(expired?.[name] && { problem: expired[name] }),
    };
  });
}

/** Who a login signs in as: for Infisical, every account its shared profiles use. */
function shownAccount(l: StoredLogin) {
  if (l.id !== "infisical" || !l.sessions) return l.account;
  const emails = profileList(l, undefined).flatMap((p) => (p.email ? [p.email] : []));
  return [...new Set([l.account, ...emails])].join(", ");
}
