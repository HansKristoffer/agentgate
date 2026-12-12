import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportBackup, Store } from "../src/store.ts";
import { copyRecords } from "./fixtures/store.ts";
import {
  bindCheckouts,
  forgetLogin,
  host,
  listLogins,
  setInfisicalIdentity,
  shareLogins,
  bindInfisicalRepo,
  removeInfisicalProfile,
  signInLogin,
  startSignIn,
  syncLogins,
  tickLogins,
} from "../src/logins.ts";

const temp = mkdtempSync(join(tmpdir(), "agentgate-logins-"));
const original = { ...host };
const originalFetch = globalThis.fetch;
/** GitHub's answer to the shared token. */
let github = 200;
globalThis.fetch = (async () => new Response("{}", { status: github })) as unknown as typeof fetch;
// Every test points host at its own fakes and homes; none sees another's.
afterEach(() => Object.assign(host, original));
afterAll(() => {
  globalThis.fetch = originalFetch;
  rmSync(temp, { recursive: true, force: true });
});
const node = (name: string) => {
  const s = new Store(":memory:");
  s.setLocal("node", name);
  for (const id of ["a", "b"]) s.put("node", id, { id, protocol: 12 });
  return s;
};

/** A fake gh per home: its github.com token, and every command it ran. */
const gh = new Map<string, { token?: string; calls: string[][] }>();
const on = (home: string) => {
  const me = gh.get(home) ?? { calls: [] };
  gh.set(home, me);
  host.home = home;
  host.gh = async (args, stdin) => {
    me.calls.push(args);
    if (args[1] === "token") return me.token ? { ok: true, out: me.token } : { ok: false, out: "" };
    if (args[0] === "config") return { ok: true, out: "octocat" };
    if (args[1] === "login") me.token = stdin;
    return { ok: true, out: "" };
  };
  host.infisical = async (args) => {
    const cli = infisicalCli.get(home);
    if (!cli) return undefined;
    cli.calls.push(args);
    if (args[0] === "--version") return { ok: true, out: `infisical version ${cli.version}` };
    if (args[0] === "login" && args[1] === "--help")
      return { ok: true, out: "Usage: infisical login\n  --profile string" };
    if (args[1] === "status") {
      const profile = args[args.indexOf("--profile") + 1];
      const status = (args.includes("--profile") && cli.profiles?.[profile!]) || cli.status;
      const session = {
        principalType: "user",
        ...(args.includes("--profile") && { profile }),
        email: "me@example.com",
        status,
        token: { exp: 1793109462 },
      };
      return { ok: cli.status === "authenticated", out: JSON.stringify({ sessions: [session] }) };
    }
    return { ok: false, out: "" };
  };
  host.opencode = async (args, stdin) => {
    const oc = opencode.get(home);
    if (!oc) return undefined;
    oc.calls.push(args);
    const [, cmd, integration, id] = args;
    if (cmd === "export") return { ok: true, out: JSON.stringify(oc.credentials) };
    if (cmd === "logout") oc.credentials = oc.credentials.filter((c) => c.id !== id);
    if (cmd === "switch") for (const c of oc.credentials) if (c.integrationID === integration) c.active = c.id === id;
    // Like OpenCode: an id it has is skipped, and a new key does not take over from one in use.
    if (cmd === "import")
      for (const c of JSON.parse(stdin!) as OpencodeCredential[]) {
        if (oc.credentials.some((h) => h.id === c.id)) continue;
        const inUse = oc.credentials.some((h) => h.integrationID === c.integrationID && h.active);
        oc.credentials.push({ ...c, active: c.active && !inUse });
      }
    return { ok: true, out: "" };
  };
  return me;
};
type OpencodeCredential = {
  id: string;
  integrationID: string;
  label: string;
  active: boolean;
  value: { type: string; key?: string };
};
/** A fake OpenCode per home: its credentials, and every command it ran. */
const opencode = new Map<string, { credentials: OpencodeCredential[]; calls: string[][] }>();
const key = (id: string, integrationID: string, k: string, active = true): OpencodeCredential => ({
  id,
  integrationID,
  label: integrationID,
  active,
  value: { type: "key", key: k },
});
const keys = (home: string) =>
  opencode.get(home)!.credentials.map((c) => [c.id, c.integrationID, c.value.key ?? c.value.type, c.active]);
/** A fake Infisical CLI per home: its version, its session's state, and every command it ran. */
const infisicalCli = new Map<
  string,
  { version: string; status: string; profiles?: Record<string, string>; calls: string[][] }
>();
const cli = (home: string, status = "authenticated", version = "0.43.145") => {
  const me = { version, status, profiles: undefined as Record<string, string> | undefined, calls: [] as string[][] };
  infisicalCli.set(home, me);
  return me;
};
const infisical = (home: string, email: string, session: string) => {
  mkdirSync(join(home, ".infisical"), { recursive: true });
  mkdirSync(join(home, "infisical-keyring"), { recursive: true });
  writeFileSync(
    join(home, ".infisical/infisical-config.json"),
    JSON.stringify({
      loggedInUserEmail: email,
      loggedInUsers: [{ email }, { email: "other@example.com" }],
      vaultBackendType: "file",
      vaultBackendPassphrase: "cGFzcw==",
    }),
  );
  writeFileSync(join(home, "infisical-keyring", email), session);
};

test("a machine without a tool's login shares nothing, and says why for each", async () => {
  const a = node("a"),
    home = join(temp, "empty");
  for (const id of ["a", "b"]) a.put("node", id, { id, protocol: 16 });
  on(home);
  expect(await shareLogins(a)).toEqual([
    { id: "github", skipped: "gh is not logged in to github.com (gh auth login)" },
    { id: "infisical", skipped: "the Infisical CLI is not logged in" },
    { id: "opencode", skipped: "OpenCode is not installed" },
    { id: "antigravity", skipped: "the Antigravity CLI is not logged in (run agy and sign in)" },
    { id: "vercel", skipped: "the Vercel CLI is not logged in (vercel login)" },
    { id: "gcloud", skipped: "gcloud has no application-default login (gcloud auth application-default login)" },
  ]);
  opencode.set(home, { calls: [], credentials: [] });
  expect((await shareLogins(a, "opencode"))[0]!.skipped).toBe("OpenCode has no API keys (opencode auth login)");
  // A login a machine on an older agentgate cannot read waits for it.
  a.put("node", "b", { id: "b", protocol: 12 });
  expect((await shareLogins(a, "gcloud"))[0]!.skipped).toBe("update agentgate on b first");
  expect(a.list("login")).toEqual([]);
  // Infisical in the system keychain cannot be read; the user is told how to move it.
  mkdirSync(join(home, ".infisical"), { recursive: true });
  writeFileSync(
    join(home, ".infisical/infisical-config.json"),
    JSON.stringify({ loggedInUserEmail: "me@example.com", vaultBackendType: "auto" }),
  );
  expect((await shareLogins(a, "infisical"))[0]!.skipped).toContain("infisical vault set file");
});

test("a slow read on the sharing machine cannot restore a login forgotten while it ran", async () => {
  const a = node("a");
  on(join(temp, "read-a")).token = "first";
  await shareLogins(a, "github");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  host.gh = async () => {
    started.resolve();
    await release.promise;
    return { ok: true, out: "changed" };
  };
  const syncing = syncLogins(a);
  await started.promise;
  forgetLogin(a, "github");
  release.resolve();
  await syncing;
  expect(a.has("login", "github")).toBe(false);
  expect(a.local("login:github")).toBeUndefined();
});

test("a slow login check cannot delay another service or report a failure for the replacement login", async () => {
  const b = node("b");
  const home = join(temp, "checking-b");
  on(home);
  const login = { id: "github", from: "a", account: "user", token: "first" } as const;
  b.put("login", "github", login);
  b.put("login", "infisical-identity", {
    id: "infisical-identity",
    from: "a",
    account: "client",
    clientSecret: "example",
    siteUrl: "https://example.org",
  });
  const started = Promise.withResolvers<void>();
  const check = Promise.withResolvers<Response>();
  const before = globalThis.fetch;
  globalThis.fetch = (async () => {
    started.resolve();
    return check.promise;
  }) as unknown as typeof fetch;
  const syncing = syncLogins(b);
  try {
    await started.promise;
    expect(existsSync(join(home, ".infisical/universal-auth.json"))).toBe(true);
    b.put("login", "github", { ...login, token: "second" });
  } finally {
    check.resolve(new Response(null, { status: 401 }));
    await syncing;
    globalThis.fetch = before;
  }
  expect(listLogins(b)[0]).toMatchObject({ signedIn: false, problems: [] });
  const bumps: string[] = [];
  b.onChange = (t) => bumps.push(t);
  await syncLogins(b);
  expect(listLogins(b)[0]?.signedIn).toBe(true);
  expect(bumps).toContain("status");
  bumps.length = 0;
  await syncLogins(b);
  expect(bumps).toEqual([]);
});

test("one unreadable local login leaves the other services working and keeps diagnostics private", async () => {
  const b = node("b");
  const home = join(temp, "read-error-b");
  on(home);
  b.put("login", "github", { id: "github", from: "b", account: "user", token: "first" });
  b.put("login", "infisical-identity", {
    id: "infisical-identity",
    from: "a",
    account: "client",
    clientSecret: "example",
    siteUrl: "https://example.org",
  });
  host.gh = async () => {
    throw new Error("private command output");
  };
  await syncLogins(b);
  const logins = listLogins(b);
  expect(logins[0]?.error).toBeDefined();
  expect(JSON.stringify(logins)).not.toContain("private command output");
  expect(logins[1]?.signedIn).toBe(true);
});

test("other machines sign in with a shared login once, and again when the sharing machine's login changes", async () => {
  const a = node("a"),
    b = node("b"),
    homeA = join(temp, "a"),
    homeB = join(temp, "b");
  on(homeA).token = "gho_shared";
  infisical(homeA, "me@example.com", "session-1");
  expect((await shareLogins(a)).map((r) => r.account)).toEqual(["octocat", "me@example.com", undefined]);
  expect(exportBackup(a, false).records.some((r) => r.kind === "login")).toBe(false);

  copyRecords(a, b);
  const ghB = on(homeB);
  await syncLogins(b);
  expect(ghB.token).toBe("gho_shared");
  expect(ghB.calls.some((c) => c.join(" ") === "auth setup-git --hostname github.com")).toBe(true);
  expect(readFileSync(join(homeB, "infisical-keyring/me@example.com"), "utf8")).toBe("session-1");
  expect(JSON.parse(readFileSync(join(homeB, ".infisical/infisical-config.json"), "utf8")).loggedInUsers).toEqual([
    { email: "me@example.com" },
  ]);
  expect(listLogins(b).map((l) => [l.id, l.signedIn])).toEqual([
    ["github", true],
    ["infisical", true],
  ]);

  // Unchanged: nothing is run or written again, so a session Infisical refreshed here is kept.
  ghB.calls.length = 0;
  writeFileSync(join(homeB, "infisical-keyring/me@example.com"), "refreshed-on-b");
  await syncLogins(b);
  expect(ghB.calls.filter((c) => c[1] !== "token")).toEqual([]);
  expect(readFileSync(join(homeB, "infisical-keyring/me@example.com"), "utf8")).toBe("refreshed-on-b");

  // The sharing machine logs in again; its next round shares the new session and b follows.
  on(homeA);
  writeFileSync(join(homeA, "infisical-keyring/me@example.com"), "session-2");
  await syncLogins(a);
  copyRecords(a, b);
  on(homeB);
  await syncLogins(b);
  expect(readFileSync(join(homeB, "infisical-keyring/me@example.com"), "utf8")).toBe("session-2");
  expect(readFileSync(join(homeB, "infisical-keyring/me@example.com.before-agentgate"), "utf8")).toBe("refreshed-on-b");

  forgetLogin(a, "infisical");
  copyRecords(a, b);
  expect(listLogins(b).map((l) => l.id)).toEqual(["github"]);
});

/** Two accounts on A's Infisical CLI, one of them in two organizations, and A's own directory binding. */
const profilesOn = (home: string) => {
  mkdirSync(join(home, ".infisical"), { recursive: true });
  mkdirSync(join(home, "infisical-keyring"), { recursive: true });
  writeFileSync(
    join(home, ".infisical/infisical-config.json"),
    JSON.stringify({
      loggedInUserEmail: "",
      loggedInUsers: [{ email: "me@example.com" }, { email: "work@example.com" }, { email: "gone@example.com" }],
      vaultBackendType: "file",
      activeProfile: "me--acme",
      profiles: [
        {
          name: "me--acme",
          email: "me@example.com",
          organizationSlug: "acme",
          organizationName: "Acme",
          domain: "https://eu.infisical.com/api",
        },
        { name: "me--globex", email: "me@example.com", organizationSlug: "globex" },
        { name: "work", email: "work@example.com", domain: "https://eu.infisical.com" },
        // Listed, but signed out: there is no session to share.
        { name: "gone", email: "gone@example.com" },
      ],
      directoryProfiles: { "/Users/me/code/globex": "me--globex" },
    }),
  );
  for (const name of ["me--acme", "me--globex", "work"]) {
    writeFileSync(join(home, "infisical-keyring", name), `session-${name}`);
  }
};
const current = (s: Store) => {
  for (const id of ["a", "b"]) s.put("node", id, { id, protocol: 13 });
  return s;
};

test("every signed-in Infisical profile reaches every machine, which keeps its own directory bindings", async () => {
  const a = current(node("a")),
    b = current(node("b")),
    homeA = join(temp, "multi-a"),
    homeB = join(temp, "multi-b");
  on(homeA);
  profilesOn(homeA);
  expect((await shareLogins(a, "infisical"))[0]).toMatchObject({ account: "me@example.com, work@example.com" });

  // B binds one checkout to a profile A shares and another to one of its own, which the shared login replaces.
  on(homeB);
  mkdirSync(join(homeB, ".infisical"), { recursive: true });
  writeFileSync(
    join(homeB, ".infisical/infisical-config.json"),
    JSON.stringify({ directoryProfiles: { "/home/me/work": "work", "/home/me/mine": "mine" } }),
  );
  copyRecords(a, b);
  await syncLogins(b);
  for (const name of ["me--acme", "me--globex", "work"]) {
    expect(readFileSync(join(homeB, "infisical-keyring", name), "utf8")).toBe(`session-${name}`);
  }
  expect(existsSync(join(homeB, "infisical-keyring/gone"))).toBe(false);
  const config = JSON.parse(readFileSync(join(homeB, ".infisical/infisical-config.json"), "utf8"));
  expect(config.activeProfile).toBe("me--acme");
  expect(config.profiles.map((p: { name: string }) => p.name)).toEqual(["me--acme", "me--globex", "work"]);
  expect(config.loggedInUsers).toEqual([{ email: "me@example.com" }, { email: "work@example.com" }]);
  expect(config.directoryProfiles).toEqual({ "/home/me/work": "work" });
  expect(listLogins(b)[0]).toMatchObject({
    signedIn: true,
    profiles: [
      { name: "me--acme", email: "me@example.com" },
      { name: "me--globex", email: "me@example.com" },
      { name: "work", email: "work@example.com" },
    ],
  });
});

test("an Infisical login only carries the default profile while a machine runs an agentgate without profiles", async () => {
  const a = current(node("a")),
    b = node("b"),
    homeA = join(temp, "multi-old"),
    homeB = join(temp, "multi-old-b");
  a.put("node", "b", { id: "b", protocol: 12 });
  on(homeA);
  profilesOn(homeA);
  await shareLogins(a, "infisical");
  const shared = a.get("login", "infisical")!;
  expect(shared).toMatchObject({ account: "me@example.com", keyring: "session-me--acme" });
  expect("sessions" in shared).toBe(false);
  // That machine gets the default profile's session, under its profile's name, and only that profile.
  copyRecords(a, b);
  on(homeB);
  await syncLogins(b);
  expect(readFileSync(join(homeB, "infisical-keyring/me--acme"), "utf8")).toBe("session-me--acme");
  const config = JSON.parse(readFileSync(join(homeB, ".infisical/infisical-config.json"), "utf8"));
  expect(config.profiles.map((p: { name: string }) => p.name)).toEqual(["me--acme"]);

  // Once b runs a current agentgate, the sharing machine's next round shares every profile.
  on(homeA);
  a.put("node", "b", { id: "b", protocol: 13 });
  await syncLogins(a);
  expect(Object.keys((a.get("login", "infisical") as { sessions: object }).sessions)).toEqual([
    "me--acme",
    "me--globex",
    "work",
  ]);
});

test("an expired Infisical profile is named where it fails, and signing in picks it", async () => {
  const a = current(node("a")),
    b = current(node("b")),
    homeA = join(temp, "multi-exp-a"),
    homeB = join(temp, "multi-exp-b");
  on(homeA);
  profilesOn(homeA);
  const cliA = cli(homeA);
  cliA.profiles = { work: "expired" };
  await shareLogins(a, "infisical");
  await syncLogins(a);
  copyRecords(a, b);
  on(homeB);
  cli(homeB).profiles = { work: "expired" };
  await syncLogins(b);
  copyRecords(b, a);
  const expired = "work: the Infisical session expired on 2026-10-27";
  expect(listLogins(a)[0]!.problems).toEqual([
    { node: "a", problem: expired },
    { node: "b", problem: expired },
  ]);
  expect(cliA.calls).toContainEqual(["login", "status", "--json", "--profile", "me--globex"]);
  expect(listLogins(a)[0]!.profiles).toEqual([
    { name: "me--acme", email: "me@example.com", organization: "Acme" },
    { name: "me--globex", email: "me@example.com" },
    { name: "work", email: "work@example.com", problem: "the Infisical session expired on 2026-10-27" },
  ]);

  on(homeA);
  const fake = host.infisical;
  host.infisical = async (args, o = {}) => {
    if (args[0] !== "login" || args[1] !== "--profile") return fake(args, o);
    cliA.calls.push(args);
    writeFileSync(join(homeA, "infisical-keyring/work"), "session-work-new");
    cliA.profiles = {};
    return { ok: true, out: "" };
  };
  expect(await signInLogin(a, "infisical")).toBe("work");
  expect(cliA.calls).toContainEqual(["login", "--profile", "work"]);
  expect((a.get("login", "infisical") as { sessions: Record<string, string> }).sessions.work).toBe("session-work-new");
  await expect(signInLogin(a, "infisical", { profile: "nobody" })).rejects.toThrow("has no profile nobody");

  // A browser already signed in as another account finishes the login at once, and the CLI refuses to store it.
  host.infisical = async (args, o = {}) => {
    if (args[0] !== "login" || args[1] !== "--profile") return fake(args, o);
    o.stderr?.(
      "Browser login successful\nProfile 'work' belongs to work@example.com, but you signed in as me@example.com. Nothing was stored.\n",
    );
    return { ok: false, out: "" };
  };
  await expect(signInLogin(a, "infisical", { profile: "work" })).rejects.toThrow(
    "the browser is signed in to Infisical as me@example.com, not the account of profile work",
  );
});

test("signing in to another Infisical account adds it as a new profile and shares it", async () => {
  const a = current(node("a")),
    homeA = join(temp, "multi-add-a");
  on(homeA);
  profilesOn(homeA);
  const cliA = cli(homeA);
  const fake = host.infisical;
  host.infisical = async (args, o = {}) => {
    if (args[0] === "login" && args[1] === "--help")
      return { ok: true, out: "Usage: infisical login\n  --profile string\n  --save-as string" };
    if (args[0] !== "login" || args[1] !== "--save-as") return fake(args, o);
    cliA.calls.push(args);
    const path = join(homeA, ".infisical/infisical-config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.profiles.push({ name: args[2], email: "client@example.com" });
    writeFileSync(path, JSON.stringify(config));
    writeFileSync(join(homeA, "infisical-keyring", args[2]!), "session-client");
    return { ok: true, out: "" };
  };

  // Nothing is shared yet: adding a sign-in is also the way to the first one.
  expect(await signInLogin(a, "infisical", { profile: "client", add: true })).toBe("client");
  // A new profile has no instance yet, so it gets the default profile's instead of the CLI asking on a terminal.
  expect(cliA.calls).toContainEqual(["login", "--save-as", "client", "--domain", "https://eu.infisical.com/api"]);
  const login = a.get("login", "infisical") as { account: string; sessions: Record<string, string> };
  expect(login.account).toBe("me@example.com"); // the CLI's default stays the default
  expect(Object.keys(login.sessions)).toEqual(["me--acme", "me--globex", "work", "client"]);
  expect(listLogins(a)[0]!.profiles!.at(-1)).toEqual({ name: "client", email: "client@example.com" });

  await expect(signInLogin(a, "infisical", { profile: "work", add: true })).rejects.toThrow(
    "already has a profile work",
  );
  await expect(signInLogin(a, "infisical", { profile: "-x", add: true })).rejects.toThrow(
    "name the new Infisical profile",
  );
});

test("removing an Infisical profile deletes it here and shares the profiles left with every machine", async () => {
  const a = current(node("a")),
    homeA = join(temp, "multi-remove-a");
  on(homeA);
  profilesOn(homeA);
  const cliA = cli(homeA);
  await shareLogins(a, "infisical");
  const fake = host.infisical;
  host.infisical = async (args, o = {}) => {
    if (args[0] !== "profile" || args[1] !== "delete") return fake(args, o);
    cliA.calls.push(args);
    const path = join(homeA, ".infisical/infisical-config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.profiles = config.profiles.filter((p: { name: string }) => p.name !== args[2]);
    writeFileSync(path, JSON.stringify(config));
    rmSync(join(homeA, "infisical-keyring", args[2]!));
    return { ok: true, out: "" };
  };

  await removeInfisicalProfile(a, "work");
  expect(cliA.calls).toContainEqual(["profile", "delete", "work"]);
  const login = a.get("login", "infisical") as { sessions: Record<string, string>; config: string };
  expect(Object.keys(login.sessions)).toEqual(["me--acme", "me--globex"]);
  expect(login.config).not.toContain("work@example.com");
  await expect(removeInfisicalProfile(a, "work")).rejects.toThrow("has no profile work");

  // The CLI can still be finishing a profile deletion when another machine stops sharing altogether.
  const deleting = removeInfisicalProfile(a, "me--globex");
  forgetLogin(a, "infisical");
  await expect(deleting).rejects.toThrow();
  expect(a.has("login", "infisical")).toBe(false);
});

/** A registered checkout of `project` at `main`, with a git worktree per extra path. */
const checkout = (s: Store, project: string, main: string, ...worktrees: string[]) => {
  mkdirSync(join(main, ".git"), { recursive: true });
  for (const [i, tree] of worktrees.entries()) {
    mkdirSync(tree, { recursive: true });
    mkdirSync(join(main, ".git/worktrees", `wt${i}`), { recursive: true });
    writeFileSync(join(main, ".git/worktrees", `wt${i}`, "gitdir"), `${join(tree, ".git")}\n`);
  }
  s.setLocal("checkouts", JSON.stringify({ ...JSON.parse(s.local("checkouts") ?? "{}"), [main]: project }));
};
const bindings = (home: string) =>
  JSON.parse(readFileSync(join(home, ".infisical/infisical-config.json"), "utf8")).directoryProfiles;

test("a repository bound to an Infisical profile on the sharing machine is bound in every checkout and worktree", async () => {
  const a = current(node("a")),
    b = current(node("b")),
    homeA = join(temp, "repo-a"),
    homeB = join(temp, "repo-b");
  on(homeA);
  profilesOn(homeA);
  const mainA = join(homeA, "code/globex"),
    treeA = join(homeA, ".t3/worktrees/globex/feature");
  checkout(a, "acme/globex", mainA, treeA);
  checkout(a, "acme/plain", join(homeA, "code/plain"));
  const configA = join(homeA, ".infisical/infisical-config.json");
  const bindA = (directoryProfiles: object) =>
    writeFileSync(configA, JSON.stringify({ ...JSON.parse(readFileSync(configA, "utf8")), directoryProfiles }));
  bindA({ [mainA]: "me--globex" });
  await shareLogins(a, "infisical");
  const repos = (s: Store) => (s.get("login", "infisical") as { repos?: object }).repos;
  expect(repos(a)).toEqual({ "acme/globex": "me--globex" });
  // The sharing machine's own worktree gets the binding too; the user's stays as it was.
  await syncLogins(a);
  expect(bindings(homeA)).toEqual({ [mainA]: "me--globex", [treeA]: "me--globex" });

  // Unbinding the checkout on the sharing machine unbinds the repository, and binding it again brings it back.
  bindA({ [treeA]: "me--globex" });
  await syncLogins(a);
  expect(repos(a)).toBeUndefined();
  expect(bindings(homeA)).toBeUndefined();
  bindA({ [mainA]: "me--globex" });
  await syncLogins(a);
  expect(repos(a)).toEqual({ "acme/globex": "me--globex" });

  on(homeB);
  const mainB = join(homeB, "src/globex"),
    treeB = join(homeB, ".t3/worktrees/globex/fix"),
    otherB = join(homeB, "src/elsewhere");
  checkout(b, "acme/globex", mainB, treeB);
  mkdirSync(join(homeB, ".infisical"), { recursive: true });
  const configB = join(homeB, ".infisical/infisical-config.json");
  writeFileSync(configB, JSON.stringify({ directoryProfiles: { [otherB]: "work" } }));
  copyRecords(a, b);
  await syncLogins(b);
  expect(bindings(homeB)).toEqual({ [mainB]: "me--globex", [otherB]: "work", [treeB]: "me--globex" });

  // Signing in again on B, which shares from there, keeps the repository binding B never made itself.
  await shareLogins(b, "infisical");
  expect(repos(b)).toEqual({ "acme/globex": "me--globex" });
  copyRecords(b, a);
  on(homeA);
  await syncLogins(a);
  expect(bindings(homeA)).toEqual({ [mainA]: "me--globex", [treeA]: "me--globex" });

  // A removed worktree loses its binding; a directory the user binds themselves keeps their choice.
  on(homeB);
  rmSync(treeB, { recursive: true });
  const edited = JSON.parse(readFileSync(configB, "utf8"));
  edited.directoryProfiles[mainB] = "work";
  writeFileSync(configB, JSON.stringify(edited));
  bindCheckouts(b);
  expect(bindings(homeB)).toEqual({ [mainB]: "work", [otherB]: "work" });
  // A new worktree is bound on the next pass.
  const newB = join(homeB, ".t3/worktrees/globex/fix-2");
  checkout(b, "acme/globex", mainB, newB);
  bindCheckouts(b);
  expect(bindings(homeB)[newB]).toBe("me--globex");

  // Forgetting the login takes agentgate's bindings away everywhere and leaves the user's.
  forgetLogin(b, "infisical");
  expect(bindings(homeB)).toEqual({ [mainB]: "work", [otherB]: "work" });
  copyRecords(b, a);
  on(homeA);
  await syncLogins(a);
  expect(bindings(homeA)).toEqual({ [mainA]: "me--globex" });
});

test("a repository bound to an Infisical profile from agentgate is bound on every machine and kept when sharing again", async () => {
  const a = current(node("a")),
    b = current(node("b")),
    homeA = join(temp, "bind-a"),
    homeB = join(temp, "bind-b");
  on(homeA);
  profilesOn(homeA);
  const mainA = join(homeA, "code/globex");
  checkout(a, "acme/globex", mainA);
  await shareLogins(a, "infisical");
  const repos = (s: Store) => (s.get("login", "infisical") as { repos?: object }).repos;

  expect(() => bindInfisicalRepo(a, "acme/globex", "nobody")).toThrow("nobody is not a shared Infisical profile");
  bindInfisicalRepo(a, "acme/globex", "work");
  expect(listLogins(a)[0]!.repos).toEqual({ "acme/globex": "work" });
  // The sharing machine keeps the binding when it reads its login again, and binds its own checkout.
  await syncLogins(a);
  expect(repos(a)).toEqual({ "acme/globex": "work" });
  expect(bindings(homeA)[mainA]).toBe("work");

  on(homeB);
  const mainB = join(homeB, "src/globex");
  checkout(b, "acme/globex", mainB);
  copyRecords(a, b);
  await syncLogins(b);
  expect(bindings(homeB)).toEqual({ [mainB]: "work" });

  // The default again, chosen on another machine, unbinds it everywhere.
  bindInfisicalRepo(b, "Acme/Globex", undefined);
  await syncLogins(b);
  expect(bindings(homeB)).toBeUndefined();
  copyRecords(b, a);
  on(homeA);
  await syncLogins(a);
  expect(repos(a)).toBeUndefined();
  expect(bindings(homeA)[mainA]).toBeUndefined();

  // A repository the sharing machine binds with infisical profile bind follows that binding, so agentgate refuses another.
  const configA = join(homeA, ".infisical/infisical-config.json");
  const config = JSON.parse(readFileSync(configA, "utf8"));
  writeFileSync(configA, JSON.stringify({ ...config, directoryProfiles: { [mainA]: "me--globex" } }));
  await syncLogins(a);
  expect(() => bindInfisicalRepo(a, "acme/globex", undefined)).toThrow("run infisical profile unbind in it first");
  bindInfisicalRepo(a, "acme/globex", "me--globex");
});

test("a machine without the tool a shared login needs says how to get it, and signs in once it has it", async () => {
  const agyToken = (home: string) => join(home, ".gemini/antigravity-cli/antigravity-oauth-token");
  const cases = [
    {
      id: "github",
      share: (home: string) => void (on(home).token = "gho_x"),
      lack: () => void (host.gh = async () => undefined),
      error: "install gh to sign in to GitHub",
    },
    {
      id: "opencode",
      share: (home: string) => {
        on(home);
        opencode.set(home, { calls: [], credentials: [key("cred_or", "openrouter", "sk-or-1")] });
      },
      lack: () => {},
      error: "install OpenCode to use its shared API keys",
    },
    {
      id: "antigravity",
      share: (home: string) => {
        on(home);
        mkdirSync(join(agyToken(home), ".."), { recursive: true });
        const login = { token: { refresh_token: "1//r" }, auth_method: "consumer", id_token_email: "me@example.com" };
        writeFileSync(agyToken(home), JSON.stringify(login));
      },
      lack: () => {
        host.hasAgy = () => false;
        host.installAgy = async () => false;
      },
      error: "installing the Antigravity CLI failed",
    },
  ] as const;
  for (const c of cases) {
    const a = node("a"),
      b = node("b"),
      receiver = join(temp, `lacks-${c.id}`);
    host.platform = "linux";
    c.share(join(temp, `has-${c.id}`));
    expect((await shareLogins(a, c.id))[0]!.skipped).toBeUndefined();
    copyRecords(a, b);
    on(receiver);
    c.lack();
    await syncLogins(b);
    expect(listLogins(b)[0]!.signedIn).toBe(false);
    expect(listLogins(b)[0]!.error).toStartWith(c.error);
    expect(existsSync(join(receiver, ".gemini"))).toBe(false);
    if (c.id !== "github") continue;
    // Once gh is installed, the next round signs in.
    on(receiver);
    await syncLogins(b);
    expect(listLogins(b)[0]).toMatchObject({ signedIn: true, error: undefined });
  }
});

test("forgetting an identity during its first sync removes the file this node just wrote", async () => {
  const a = node("a");
  const home = join(temp, "identity-forgotten");
  on(home);
  const id = "infisical-identity";
  a.put("login", id, { id, from: "b", account: "user", clientSecret: "example", siteUrl: "https://example.org" });
  const syncing = syncLogins(a);
  forgetLogin(a, id);
  await syncing;
  expect(existsSync(join(home, ".infisical/universal-auth.json"))).toBe(false);
});

test("validating an identity cannot undo a replacement another machine made meanwhile", async () => {
  const a = node("a");
  on(join(temp, "identity-replaced"));
  const id = "infisical-identity";
  const checking = Promise.withResolvers<Response>();
  const before = globalThis.fetch;
  globalThis.fetch = (async () => checking.promise) as unknown as typeof fetch;
  try {
    const saving = setInfisicalIdentity(a, {
      clientId: "first",
      clientSecret: "example",
      siteUrl: "https://example.org",
    });
    a.put("login", id, { id, from: "b", account: "newer", clientSecret: "other", siteUrl: "https://example.org" });
    checking.resolve(new Response());
    await expect(saving).rejects.toThrow();
    expect(a.get("login", id)?.account).toBe("newer");
  } finally {
    globalThis.fetch = before;
  }
});

test("an Infisical machine identity is checked, written on every machine, and removed everywhere when forgotten", async () => {
  const a = node("a"),
    b = node("b"),
    homeA = join(temp, "id-a"),
    homeB = join(temp, "id-b");
  const file = (home: string) => join(home, ".infisical", "universal-auth.json");
  const identity = { clientId: "client-1", clientSecret: "secret-1", siteUrl: "https://eu.infisical.com/api" };
  const original = globalThis.fetch;
  const logins: unknown[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    logins.push([url, JSON.parse(String(init.body))]);
    return new Response("{}", { status: JSON.parse(String(init.body)).clientSecret === "secret-1" ? 200 : 401 });
  }) as unknown as typeof fetch;
  try {
    on(homeA);
    await expect(setInfisicalIdentity(a, { ...identity, clientSecret: "wrong" })).rejects.toThrow("did not accept");
    expect(a.list("login")).toEqual([]);

    await setInfisicalIdentity(a, identity);
    expect(logins.at(-1)).toEqual([
      "https://eu.infisical.com/api/v1/auth/universal-auth/login",
      { clientId: "client-1", clientSecret: "secret-1" },
    ]);
    // The machine it was set on uses it too; the secret never shows in the listing.
    const written = { clientId: "client-1", clientSecret: "secret-1", siteUrl: "https://eu.infisical.com" };
    expect(JSON.parse(readFileSync(file(homeA), "utf8"))).toEqual(written);
    expect(JSON.stringify(listLogins(a))).not.toContain("secret-1");

    copyRecords(a, b);
    on(homeB);
    await syncLogins(b);
    expect(JSON.parse(readFileSync(file(homeB), "utf8"))).toEqual(written);
    expect(listLogins(b)).toEqual([
      {
        id: "infisical-identity",
        account: "client-1",
        from: "a",
        signedIn: true,
        error: undefined,
        problems: [],
        waiting: [],
      },
    ]);

    on(homeA);
    forgetLogin(a, "infisical-identity");
    expect(existsSync(file(homeA))).toBe(false);
    copyRecords(a, b);
    on(homeB);
    await syncLogins(b);
    expect(existsSync(file(homeB))).toBe(false);
  } finally {
    globalThis.fetch = original;
  }
});

test("an expired Infisical session shows as not working on every machine that has it, and where", async () => {
  const a = node("a"),
    b = node("b"),
    homeA = join(temp, "exp-a"),
    homeB = join(temp, "exp-b");
  on(homeA);
  infisical(homeA, "me@example.com", "session-1");
  const cliA = cli(homeA, "expired");
  await shareLogins(a, "infisical");
  await syncLogins(a);
  copyRecords(a, b);
  on(homeB);
  cli(homeB, "expired");
  await syncLogins(b);
  copyRecords(b, a);

  // Signed in here from the files' point of view, but not working, and both machines see where.
  const expired = "the Infisical session expired on 2026-10-27";
  expect(listLogins(a)[0]).toMatchObject({
    problems: [
      { node: "a", problem: expired },
      { node: "b", problem: expired },
    ],
  });
  expect(listLogins(b)[0]!.signedIn).toBe(true);
  // The check is the CLI's own status command, which never starts a login.
  expect(cliA.calls).toContainEqual(["login", "status", "--json"]);

  // A CLI too old for `login status` would take it for a login, so it is not asked and nothing is claimed.
  const old = cli(homeB, "expired", "0.43.85");
  await syncLogins(b);
  expect(old.calls).toEqual([["--version"]]);
  copyRecords(b, a);
  expect(listLogins(a)[0]!.problems.map((p) => p.node)).toEqual(["a"]);

  // Forgetting the login clears this machine's report with it.
  on(homeA);
  forgetLogin(a, "infisical");
  expect(a.get("node", "a")!.loginProblems).toBeUndefined();
});

test("signing in to Infisical again shares the fresh session, after which every machine works", async () => {
  const a = node("a"),
    b = node("b"),
    homeA = join(temp, "sign-a"),
    homeB = join(temp, "sign-b");
  on(homeA);
  infisical(homeA, "me@example.com", "session-old");
  const config = join(homeA, ".infisical/infisical-config.json");
  writeFileSync(
    config,
    JSON.stringify({
      ...JSON.parse(readFileSync(config, "utf8")),
      activeProfile: "me@example.com",
      profiles: [
        { name: "other", email: "other@example.com" },
        { name: "me@example.com", email: "me@example.com" },
      ],
    }),
  );
  const cliA = cli(homeA, "expired");
  await shareLogins(a, "infisical");
  await syncLogins(a);
  copyRecords(a, b);
  on(homeB);
  cli(homeB, "expired");
  await syncLogins(b);

  on(homeA);
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const fake = host.infisical;
  host.infisical = async (args, o = {}) => {
    if (args[0] !== "login" || args[1] !== "--profile") return fake(args, o);
    cliA.calls.push(args);
    // A pipe read may end halfway through the callback port.
    o.stderr?.(
      "\n\nTo complete your login, open this address in your browser: https://eu.infisical.com/login?callback_port=42",
    );
    o.stderr?.("42 \n");
    await finished;
    writeFileSync(join(homeA, "infisical-keyring/me@example.com"), "session-new");
    cliA.status = "authenticated";
    return { ok: true, out: "" };
  };

  // The daemon answers with the browser address while the login waits for the browser.
  const pending = new Set<Promise<void>>();
  const starting = startSignIn(a, "infisical", {}, pending);
  expect(await starting).toBe("https://eu.infisical.com/login?callback_port=4242");
  expect(startSignIn(a, "infisical")).toBe(starting);
  expect(pending.size).toBe(1);
  expect(cliA.calls).toContainEqual(["login", "--profile", "me@example.com"]);
  finish();
  // The share follows the finished login in the background, and shutdown can wait for it.
  await Promise.all(pending);
  expect(pending.size).toBe(0);
  expect(a.get("login", "infisical")).toMatchObject({ keyring: "session-new" });
  await syncLogins(a);
  copyRecords(a, b);
  on(homeB);
  infisicalCli.get(homeB)!.status = "authenticated";
  await syncLogins(b);
  expect(readFileSync(join(homeB, "infisical-keyring/me@example.com"), "utf8")).toBe("session-new");
  copyRecords(b, a);
  expect(listLogins(a)[0]!.problems).toEqual([]);
});

test("signing in with an older Infisical CLI explains the required CLI upgrade before starting a login", async () => {
  const a = node("a");
  const home = join(temp, "sign-legacy");
  on(home);
  infisical(home, "me@example.com", "session-old");
  cli(home, "expired", "0.41.98");
  await shareLogins(a, "infisical");
  const fake = host.infisical;
  host.infisical = async (args, options) => {
    if (args[0] !== "login") return fake(args, options);
    if (args.includes("--help")) return { ok: true, out: "Usage: infisical login\n  --domain string" };
    if (args.includes("--profile")) return { ok: false, out: "Error: unknown flag: --profile" };
    writeFileSync(join(home, "infisical-keyring/me@example.com"), "session-new");
    return { ok: true, out: "" };
  };
  await expect(signInLogin(a, "infisical")).rejects.toThrow("update the Infisical CLI");
  expect(a.get("login", "infisical")).toMatchObject({ keyring: "session-old" });
});

test("signing in to Infisical fails plainly when the CLI here has no login for the shared account", async () => {
  const a = node("a"),
    home = join(temp, "sign-none");
  on(home);
  infisical(home, "me@example.com", "session-1");
  cli(home);
  await shareLogins(a, "infisical");
  writeFileSync(
    join(home, ".infisical/infisical-config.json"),
    JSON.stringify({ loggedInUserEmail: "other@example.com", vaultBackendType: "file" }),
  );
  await expect(signInLogin(a, "infisical")).rejects.toThrow("has no login for me@example.com");
});

test("a GitHub token GitHub no longer accepts shows as not working", async () => {
  const a = node("a");
  on(join(temp, "gh-revoked")).token = "gho_revoked";
  await shareLogins(a, "github");
  github = 401;
  try {
    await syncLogins(a);
  } finally {
    github = 200;
  }
  expect(listLogins(a)[0]!.problems).toEqual([
    {
      node: "a",
      problem: "GitHub rejected the shared token; run gh auth login on a, then agentgate logins share github",
    },
  ]);
  await syncLogins(a);
  expect(listLogins(a)[0]!.problems).toEqual([]);
});

test("OpenCode's API keys reach every machine, the shared key takes over, and a changed key replaces the old one", async () => {
  const a = node("a"),
    b = node("b"),
    homeA = join(temp, "oc-a"),
    homeB = join(temp, "oc-b");
  for (const s of [a, b]) for (const id of ["a", "b"]) s.put("node", id, { id, protocol: 10 });
  on(homeA);
  opencode.set(homeA, {
    calls: [],
    credentials: [
      key("cred_or", "openrouter", "sk-or-1"),
      key("cred_rp", "runpod", "rp-1"),
      // A login that refreshes stays on its machine.
      { id: "cred_cp", integrationID: "github-copilot", label: "Copilot", active: true, value: { type: "oauth" } },
    ],
  });
  expect((await shareLogins(a, "opencode"))[0]).toEqual({ id: "opencode", account: "openrouter, runpod" });

  copyRecords(a, b);
  on(homeB);
  opencode.set(homeB, { calls: [], credentials: [key("cred_mine", "openrouter", "sk-or-mine")] });
  await syncLogins(b);
  expect(keys(homeB)).toEqual([
    ["cred_mine", "openrouter", "sk-or-mine", false],
    ["cred_or", "openrouter", "sk-or-1", true],
    ["cred_rp", "runpod", "rp-1", true],
  ]);
  expect(listLogins(b)[0]).toMatchObject({ id: "opencode", signedIn: true });

  // The sharing machine replaces a key under the same id; its next round shares it and b follows.
  on(homeA);
  opencode.get(homeA)!.credentials[0]!.value.key = "sk-or-2";
  await syncLogins(a);
  copyRecords(a, b);
  on(homeB);
  await syncLogins(b);
  expect(keys(homeB).find(([id]) => id === "cred_or")).toEqual(["cred_or", "openrouter", "sk-or-2", true]);
});

test("agy's login goes from a Mac's Keychain to a server's token file, installing agy there first", async () => {
  const a = node("a"),
    b = node("b"),
    c = node("c"),
    homeA = join(temp, "agy-a"),
    homeB = join(temp, "agy-b");
  for (const s of [a, b, c]) for (const id of ["a", "b", "c"]) s.put("node", id, { id, protocol: 12 });
  // go-keyring's encoding of agy's login, as the Mac keeps it.
  const keychain = new Map<string, string>();
  const saved = (refresh: string) =>
    "go-keyring-base64:" +
    Buffer.from(
      JSON.stringify({ token: { access_token: "ya29.x", refresh_token: refresh }, auth_method: "consumer" }),
    ).toString("base64");
  host.keychain = async (service, account) => keychain.get(`${service}/${account}`);
  host.setKeychain = async (service, account, password) => void keychain.set(`${service}/${account}`, password);
  let installs = 0;
  host.hasAgy = () => installs > 0;
  host.installAgy = async () => !!++installs;

  on(homeA);
  host.platform = "darwin";
  keychain.set("gemini/antigravity", saved("1//refresh-1"));
  expect((await shareLogins(a, "antigravity"))[0]).toEqual({ id: "antigravity", account: "" });
  // Only the refresh token travels.
  expect(a.get("login", "antigravity")).toMatchObject({ refreshToken: "1//refresh-1", authMethod: "consumer" });
  expect(JSON.stringify(a.get("login", "antigravity"))).not.toContain("ya29");

  // A headless Linux server without agy installs it and gets the token file agy reads there.
  copyRecords(a, b);
  on(homeB);
  host.platform = "linux";
  await syncLogins(b);
  expect(installs).toBe(1);
  const file = join(homeB, ".gemini/antigravity-cli/antigravity-oauth-token");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    token: { refresh_token: "1//refresh-1", token_type: "Bearer" },
    auth_method: "consumer",
  });
  expect(listLogins(b)[0]).toMatchObject({ id: "antigravity", signedIn: true });

  // agy refreshes its access token into the file; an unchanged login leaves it alone.
  writeFileSync(file, JSON.stringify({ token: { access_token: "ya29.b", refresh_token: "1//refresh-1" } }));
  b.setLocal("login:antigravity", undefined);
  await syncLogins(b);
  expect(readFileSync(file, "utf8")).toContain("ya29.b");

  // Signing in again on the Mac shares the new token, and another Mac saves it in its Keychain.
  on(homeA);
  host.platform = "darwin";
  keychain.set("gemini/antigravity", saved("1//refresh-2"));
  await syncLogins(a);
  keychain.clear();
  copyRecords(a, c);
  on(join(temp, "agy-c"));
  await syncLogins(c);
  const stored = keychain.get("gemini/antigravity")!;
  expect(JSON.parse(Buffer.from(stored.slice("go-keyring-base64:".length), "base64").toString())).toEqual({
    token: { refresh_token: "1//refresh-2", token_type: "Bearer" },
    auth_method: "consumer",
  });
});

test("a Gemini Enterprise agy login keeps its project and tier on every machine, once every machine can", async () => {
  const a = node("a"),
    b = node("b"),
    homeA = join(temp, "agy-ent-a"),
    homeB = join(temp, "agy-ent-b");
  const tokenFile = (home: string) => join(home, ".gemini/antigravity-cli/antigravity-oauth-token");
  const business = { project_id: "acme-gemini", user_tier: "standard-tier", id_token_email: "me@acme.com" };
  host.platform = "linux";
  host.hasAgy = () => true;
  on(homeA);
  mkdirSync(join(tokenFile(homeA), ".."), { recursive: true });
  writeFileSync(
    tokenFile(homeA),
    JSON.stringify({ token: { access_token: "ya29.x", refresh_token: "1//work" }, auth_method: "gcp", ...business }),
  );

  // b runs an older agentgate, which would drop the Enterprise part: the login goes as before.
  await shareLogins(a, "antigravity");
  expect(a.get("login", "antigravity")).toMatchObject({ account: "me@acme.com", authMethod: "gcp" });
  expect(a.get("login", "antigravity")).not.toHaveProperty("saved");

  // Once b updates, a's next round shares it whole, and b gets a login agy can use, fixing the one it had.
  for (const s of [a, b]) for (const id of ["a", "b"]) s.put("node", id, { id, protocol: 18 });
  await syncLogins(a);
  expect(JSON.stringify(a.get("login", "antigravity"))).not.toContain("ya29");
  copyRecords(a, b);
  on(homeB);
  mkdirSync(join(tokenFile(homeB), ".."), { recursive: true });
  writeFileSync(tokenFile(homeB), JSON.stringify({ token: { refresh_token: "1//work" }, auth_method: "gcp" }));
  await syncLogins(b);
  expect(JSON.parse(readFileSync(tokenFile(homeB), "utf8"))).toEqual({
    ...business,
    token: { refresh_token: "1//work", token_type: "Bearer" },
    auth_method: "gcp",
  });
});

test("an old machine that has been away for a day does not hold back a Gemini Enterprise agy login", async () => {
  const a = node("a"),
    b = node("b"),
    homeA = join(temp, "agy-away-a"),
    homeB = join(temp, "agy-away-b");
  const tokenFile = (home: string) => join(home, ".gemini/antigravity-cli/antigravity-oauth-token");
  const business = { project_id: "acme-gemini", user_tier: "standard-tier" };
  host.platform = "linux";
  host.hasAgy = () => true;
  for (const s of [a, b]) {
    for (const id of ["a", "b"]) s.put("node", id, { id, protocol: 18 });
    s.put("node", "c", { id: "c", protocol: 17 });
  }
  on(homeA);
  mkdirSync(join(tokenFile(homeA), ".."), { recursive: true });
  writeFileSync(
    tokenFile(homeA),
    JSON.stringify({ token: { refresh_token: "1//work" }, auth_method: "gcp", ...business }),
  );

  // c, still on the old release, was last heard from two days ago: it does not count.
  a.setLocal("seen:c", String(a.now() - 2 * 86_400_000));
  await shareLogins(a, "antigravity");
  expect(a.get("login", "antigravity")).toMatchObject({ saved: business });
  copyRecords(a, b);
  on(homeB);
  await syncLogins(b);
  const full = readFileSync(tokenFile(homeB), "utf8");
  expect(JSON.parse(full)).toMatchObject(business);

  // c comes back still old: the login goes out without the project again, and b keeps the copy that works.
  a.setLocal("seen:c", String(a.now()));
  on(homeA);
  await syncLogins(a);
  expect(a.get("login", "antigravity")).not.toHaveProperty("saved");
  copyRecords(a, b);
  on(homeB);
  await syncLogins(b);
  expect(readFileSync(tokenFile(homeB), "utf8")).toBe(full);

  // Once c updates, a new revision carries the project again, so c gets it too.
  a.put("node", "c", { id: "c", protocol: 18 });
  on(homeA);
  await syncLogins(a);
  expect(a.get("login", "antigravity")).toMatchObject({ saved: business });
});

test("on Linux the shared agy login also reaches the data folder T3 Code runs agy with", async () => {
  const a = node("a"),
    b = node("b"),
    homeA = join(temp, "agy-t3-a"),
    homeB = join(temp, "agy-t3-b");
  const ownFile = (home: string) => join(home, ".gemini/antigravity-cli/antigravity-oauth-token");
  const t3File = join(homeB, ".t3/userdata/providers/antigravity/abc/antigravity-acp/antigravity-oauth-token");
  const business = { project_id: "acme-gemini", user_tier: "standard-tier" };
  host.platform = "linux";
  host.hasAgy = () => true;
  for (const s of [a, b]) for (const id of ["a", "b"]) s.put("node", id, { id, protocol: 18 });
  on(homeA);
  mkdirSync(join(ownFile(homeA), ".."), { recursive: true });
  writeFileSync(
    ownFile(homeA),
    JSON.stringify({ token: { refresh_token: "1//work" }, auth_method: "gcp", ...business }),
  );
  await shareLogins(a, "antigravity");

  // T3 on b signed agy in with a personal login of its own.
  mkdirSync(join(t3File, ".."), { recursive: true });
  writeFileSync(t3File, JSON.stringify({ token: { refresh_token: "1//personal" }, auth_method: "consumer" }));
  copyRecords(a, b);
  on(homeB);
  await syncLogins(b);
  const shared = { ...business, token: { refresh_token: "1//work", token_type: "Bearer" }, auth_method: "gcp" };
  expect(JSON.parse(readFileSync(ownFile(homeB), "utf8"))).toEqual(shared);
  expect(JSON.parse(readFileSync(t3File, "utf8"))).toEqual(shared);

  // T3 may create another profile long after the shared login arrived.
  const later = t3File.replace("/abc/", "/def/");
  mkdirSync(join(later, ".."), { recursive: true });
  await syncLogins(b);
  expect(JSON.parse(readFileSync(later, "utf8"))).toEqual(shared);
});

const protocol15 = (...stores: Store[]) => {
  for (const s of stores) for (const id of ["a", "b", "c"]) s.put("node", id, { id, protocol: 15 });
};

test("Vercel can rotate the login during whoami, and sharing without a daemon keeps the new pair safe", async () => {
  const a = node("a");
  for (const id of ["a", "b"]) a.put("node", id, { id, protocol: 16 });
  const home = join(temp, "vercel-read");
  on(home);
  host.platform = "linux";
  const file = join(home, ".local/share/com.vercel.cli/auth.json");
  mkdirSync(join(file, ".."), { recursive: true });
  const save = (n: number) => writeFileSync(file, JSON.stringify({ token: "access" + n, refreshToken: "refresh" + n }));
  save(1);
  host.vercel = async () => {
    save(2);
    return { ok: true, out: "user" };
  };
  await shareLogins(a, "vercel");
  expect(a.get("login", "vercel")).toMatchObject({ account: "user", token: "access2", refreshToken: "refresh2" });
  const local = JSON.parse(readFileSync(file, "utf8"));
  expect(local.token).toBe("access2");
  expect(local.refreshToken).toBeUndefined();
});

test("Vercel's login is held: its holder refreshes it for every machine, and no machine's CLI keeps the refresh token", async () => {
  const a = node("a"),
    b = node("b");
  for (const s of [a, b]) for (const id of ["a", "b"]) s.put("node", id, { id, protocol: 16 });
  const homeA = join(temp, "held-a"),
    homeB = join(temp, "held-b");
  const macAuth = join(homeA, "Library/Application Support/com.vercel.cli/auth.json");
  const linuxAuth = join(homeB, ".local/share/com.vercel.cli/auth.json");
  const auth = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  const login = (file: string, token: string, refreshToken?: string) => {
    mkdirSync(join(file, ".."), { recursive: true });
    const expiresAt = Math.floor(a.now() / 1000) + 8 * 3600;
    writeFileSync(file, JSON.stringify({ token, expiresAt, refreshToken, cachedUser: { username: "kp" } }));
  };
  // Vercel's token endpoint: each refresh answers a new pair, and a refresh token it refused stays refused.
  const refreshed: string[] = [];
  let refuse = false;
  const before = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url) !== "https://api.vercel.com/login/oauth/token") return new Response("{}");
    const body = new URLSearchParams(String(init?.body));
    expect(body.get("client_id")).toBe("cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp");
    refreshed.push(body.get("refresh_token")!);
    if (refuse) return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    const n = refreshed.length + 1;
    return new Response(JSON.stringify({ access_token: `t${n}`, refresh_token: `r${n}`, expires_in: 28800 }));
  }) as unknown as typeof fetch;
  // Both machines have been awake and syncing for a while, and each heard from the other just now.
  for (const [s, other] of [
    [a, "b"],
    [b, "a"],
  ] as const) {
    for (const [key, ago] of [
      ["sync:round", 0],
      ["sync:listeningSince", 5],
      ["sync:turn", 0],
      ["sync:awakeSince", 5],
    ] as const) {
      s.setLocal(key, String(s.now() - ago * 60_000));
    }
    s.setLocal(`seen:${other}`, String(s.now()));
  }
  const held = (s: Store) =>
    s.get("login", "vercel") as {
      token: string;
      refreshToken?: string;
      holder?: string;
      expiresAt?: number;
      needsLogin?: boolean;
    };
  try {
    // The Mac shares its CLI login: agentgate takes the refresh token over and leaves the CLI the access token alone.
    on(homeA);
    host.platform = "darwin";
    login(macAuth, "t1", "r1");
    expect((await shareLogins(a, "vercel"))[0]).toEqual({ id: "vercel", account: "kp" });
    expect(held(a)).toMatchObject({ token: "t1", refreshToken: "r1", holder: "a" });
    await syncLogins(a);
    expect(auth(macAuth).token).toBe("t1");
    expect(auth(macAuth).refreshToken).toBeUndefined();
    await syncLogins(a);
    expect(held(a)).toMatchObject({ token: "t1", refreshToken: "r1" });

    // A server gets the access token alone, so its CLI can never refresh it.
    copyRecords(a, b);
    on(homeB);
    host.platform = "linux";
    await syncLogins(b);
    expect(auth(linuxAuth).token).toBe("t1");
    expect(auth(linuxAuth).refreshToken).toBeUndefined();

    // Near its expiry the holder refreshes; the server neither refreshes nor takes over while it hears from the holder.
    for (const s of [a, b]) s.put("login", "vercel", { ...held(a), expiresAt: a.now() + 5 * 60_000 } as never);
    await tickLogins(b);
    expect(refreshed).toEqual([]);
    on(homeA);
    host.platform = "darwin";
    await tickLogins(a);
    expect(refreshed).toEqual(["r1"]);
    expect(held(a)).toMatchObject({ token: "t2", refreshToken: "r2", holder: "a" });
    await syncLogins(a);
    expect(auth(macAuth)).toMatchObject({ token: "t2" });
    copyRecords(a, b);
    on(homeB);
    host.platform = "linux";
    await syncLogins(b);
    expect(auth(linuxAuth).token).toBe("t2");

    // An always-on server takes the holder role from the laptop while no refresh is near.
    b.put("node", "b", { ...b.get("node", "b")!, alwaysOn: true });
    await tickLogins(b);
    expect(held(b).holder).toBe("b");

    // A login of the server's own (vercel login there) is kept, and the server says why it does not use the shared one.
    login(linuxAuth, "own", "own-refresh");
    await syncLogins(b);
    expect(auth(linuxAuth).token).toBe("own");
    expect(listLogins(b)[0]!.error).toContain("has a login of its own");
    // vercel logout there: the shared login comes back.
    rmSync(linuxAuth);
    await syncLogins(b);
    expect(auth(linuxAuth).token).toBe("t2");

    // Vercel refuses the refresh token: every machine shows it, and nobody sends it again.
    refuse = true;
    b.put("login", "vercel", { ...held(b), expiresAt: b.now() + 60_000 } as never);
    await tickLogins(b);
    expect(held(b).needsLogin).toBe(true);
    expect(refreshed).toEqual(["r1", "r2"]);
    await syncLogins(b);
    expect(listLogins(b)[0]!.problems[0]!.problem).toContain("run vercel login on one machine");

    // Signing in again on the Mac shares the new login, which agentgate holds again.
    refuse = false;
    copyRecords(b, a);
    on(homeA);
    host.platform = "darwin";
    login(macAuth, "t9", "r9");
    await syncLogins(a);
    expect(held(a)).toMatchObject({ token: "t9", refreshToken: "r9", holder: "a" });
    expect(held(a).needsLogin).toBeUndefined();
    expect(auth(macAuth).refreshToken).toBeUndefined();

    // A record from 0.46.0 keeps working: its seconds read as milliseconds.
    a.put("login", "vercel", { id: "vercel", from: "a", account: "kp", token: "old", expiresAt: 1_800_000_000 });
    expect(held(a).expiresAt).toBe(1_800_000_000_000);

    // The CLI keeping its login in the keyring cannot be shared.
    writeFileSync(join(macAuth, "../config.json"), JSON.stringify({ credStorage: "keyring" }));
    expect((await shareLogins(a, "vercel"))[0]!.skipped).toContain('"credStorage": "file"');
  } finally {
    globalThis.fetch = before;
  }
});

test("gcloud's application-default login reaches every machine, shows when Google ends it, and signing in shares a new one", async () => {
  const a = node("a"),
    b = node("b");
  protocol15(a, b);
  const homeA = join(temp, "gcloud-a"),
    homeB = join(temp, "gcloud-b");
  const adcPath = (home: string) => join(home, ".config/gcloud/application_default_credentials.json");
  const adc = (refresh: string) =>
    JSON.stringify({
      type: "authorized_user",
      client_id: "cid",
      client_secret: "csecret",
      refresh_token: refresh,
      account: "",
      universe_domain: "googleapis.com",
    });
  const revoked = new Set<string>();
  const before = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).includes("oauth2.googleapis.com")) {
      const refresh = new URLSearchParams(String(init?.body)).get("refresh_token")!;
      return revoked.has(refresh)
        ? new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })
        : new Response(JSON.stringify({ access_token: `ya29.${refresh}` }));
    }
    return new Response(JSON.stringify({ email: "hk@example.com" }));
  }) as unknown as typeof fetch;
  try {
    on(homeA);
    mkdirSync(join(adcPath(homeA), ".."), { recursive: true });
    writeFileSync(adcPath(homeA), adc("1//r1"));
    expect((await shareLogins(a, "gcloud"))[0]).toEqual({ id: "gcloud", account: "hk@example.com" });

    // Another machine's own ADC file is kept aside the first time.
    mkdirSync(join(adcPath(homeB), ".."), { recursive: true });
    writeFileSync(adcPath(homeB), adc("1//mine"));
    copyRecords(a, b);
    on(homeB);
    await syncLogins(b);
    expect(readFileSync(adcPath(homeB), "utf8")).toBe(adc("1//r1"));
    expect(readFileSync(`${adcPath(homeB)}.before-agentgate`, "utf8")).toBe(adc("1//mine"));
    expect(listLogins(b)[0]).toMatchObject({ id: "gcloud", signedIn: true, problems: [] });

    // Google ends the session: every machine says so and how to fix it.
    revoked.add("1//r1");
    await syncLogins(b);
    copyRecords(b, a);
    expect(listLogins(a)[0]!.problems[0]).toMatchObject({ node: "b" });
    expect(listLogins(a)[0]!.problems[0]!.problem).toContain("agentgate logins signin gcloud");

    // Signing in again runs gcloud's browser login here and shares the new login.
    on(homeA);
    let opened: string | undefined;
    host.gcloud = async (args, o) => {
      expect(args).toEqual(["auth", "application-default", "login"]);
      o?.stderr?.("Your browser has been opened to visit:\n\n    https://accounts.google.com/o/oauth2/auth?x=1\n");
      writeFileSync(adcPath(homeA), adc("1//r2"));
      return { ok: true, out: "" };
    };
    expect(await signInLogin(a, "gcloud", { url: (u) => (opened = u) })).toBe("hk@example.com");
    expect(opened).toBe("https://accounts.google.com/o/oauth2/auth?x=1");
    // b's problem was with the old login, so until b (offline) checks the new one it is waiting, not broken.
    expect(listLogins(a)[0]).toMatchObject({ problems: [], waiting: ["b"] });
    copyRecords(a, b);
    on(homeB);
    await syncLogins(b);
    expect(readFileSync(adcPath(homeB), "utf8")).toBe(adc("1//r2"));
    expect(listLogins(b)[0]!.problems).toEqual([]);
    copyRecords(b, a);
    expect(listLogins(a)[0]).toMatchObject({ problems: [], waiting: [] });
  } finally {
    globalThis.fetch = before;
  }
});
