import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { atomicWrite } from "../files.ts";
import { defineLocal } from "../local-state.ts";
import { checkoutTrees } from "../skill-links.ts";
import { nodesBelow, type Store } from "../store.ts";
import { fileText, host, realHome } from "./host.ts";
import { defineLogin, type Login, type SignInOptions } from "./kind.ts";
import { loginState, type LoginState } from "./state.ts";
import { outputLine } from "../runtime.ts";

/**
 * The Infisical CLI's login. The CLI keeps one profile per account, instance or organization, and every profile signed
 * in on the sharing machine is shared, so a project in any of them works everywhere: `--profile`, `INFISICAL_PROFILE`
 * or a directory bound with `infisical profile bind` picks one. Directory bindings name one machine's directories, so
 * each machine keeps its own, and a binding on the sharing machine that covers a checkout of a repository becomes a
 * repository binding: every machine, the sharing one included, binds its checkouts and worktrees of that repository to
 * the same profile.
 */

/** The node protocol that understands every Infisical CLI profile (`sessions`) in the `infisical` login. */
export const INFISICAL_PROFILES_PROTOCOL = 13;
const infisical = () => ({
  config: join(host.home, ".infisical", "infisical-config.json"),
  keyring: join(host.home, "infisical-keyring"),
});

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
function sharedSessions(l: Login<"infisical">): Readonly<Record<string, string>> {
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

/** `infisical login status` first shipped in this release; an older CLI would take `status` as an argument and start a login. */
const INFISICAL_STATUS = "0.43.86";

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
 * here, else the shared default account's (logins.ts then shares the fresh login with every machine). With `add`, sign in to
 * another account or organization as the new profile `profile` instead, which leaves the CLI's default alone. The CLI's
 * browser login answers on this machine's loopback, so it has to run where the browser is: from the app on its own
 * machine, where the CLI opens the browser on macOS and `url` gets the address to open elsewhere, or in a `terminal`
 * on any machine, where the CLI also takes the token the browser shows when it cannot reach a headless server.
 */
async function signIn(s: Store, o: SignInOptions) {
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
    profile = o.profile ?? Object.keys(loginState(s, "infisical").expired ?? {})[0] ?? profileFor(shared.account);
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
  const last = outputLine(text, { cap: 200 });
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
export async function deleteInfisicalProfile(s: Store, profile: string) {
  realHome("Removing an Infisical profile");
  if (!s.get("login", "infisical")) throw new Error("Infisical is not shared");
  const names = profileNames(localInfisical());
  if (!names.includes(profile)) throw new Error(`the Infisical CLI here has no profile ${profile}`);
  if (names.length === 1) throw new Error(`${profile} is the only Infisical profile; stop sharing Infisical instead`);
  const deleted = await host.infisical(["profile", "delete", profile]);
  if (!deleted) throw new Error("install the Infisical CLI to remove a profile");
  if (!deleted.ok) throw new Error(`the Infisical CLI could not delete the profile ${profile}`);
}

/** The shared Infisical profiles, the default first, with their account, organization and why each does not work here. */
export function profileList(l: Login<"infisical">, expired: LoginState["expired"]) {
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
function shownAccount(l: Login<"infisical">) {
  if (!l.sessions) return l.account;
  const emails = profileList(l, undefined).flatMap((p) => (p.email ? [p.email] : []));
  return [...new Set([l.account, ...emails])].join(", ");
}

export const infisicalLogin = defineLogin("infisical", {
  async read(s) {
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
      id: "infisical",
      from: s.nodeId,
      account: email,
      config: shared,
      keyring: sessions[profile]!,
      ...(every && { sessions }),
      ...(repos && Object.keys(repos).length && { repos }),
    };
  },
  apply(l) {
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
  /**
   * Asked of the CLI's own status command, when it has one that never starts a login; never includes a token. A login
   * from before `sessions` is checked as the CLI's default profile, which it is on this machine.
   */
  async check(l) {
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
  },
  signIn,
  tidy: (s) => bindCheckouts(s),
  shownAccount,
});
