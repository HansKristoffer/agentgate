import type { DesktopMode, DesktopStatus } from "@agentgate/protocol";
import { getErrorMessage, isRecord, mapValues, pick } from "hanzio";
import { Database } from "bun:sqlite";
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { atomicWrite, readJsonFile, readText } from "./files.ts";
import { defineLocal } from "./local-state.ts";
import { toolsState } from "./setup.ts";
import { CONFIG_DIR, liveOnly, LOCAL_URL, type Store } from "./store.ts";

/** Claude Desktop's undocumented storage, kept in one place (docs/internals/claude-desktop.md). Mutable so tests can use fixtures.
 * Cookie and token values are encrypted with this Mac's Keychain key; they are copied as they are, never decrypted. */
const REAL_DATA = join(homedir(), "Library/Application Support/Claude");
export const DESKTOP = {
  app: "/Applications/Claude.app",
  /** The signed-in profile. */
  data: REAL_DATA,
  /** The third-party ("gateway") profile Desktop switches to with deploymentMode 3p. */
  data3p: join(homedir(), "Library/Application Support/Claude-3p"),
  backups: join(CONFIG_DIR, "desktop-backup"),
  hosts: ["claude.ai", "claude.com", "anthropic.com"],
  keys: ["oauth:tokenCache", "oauth:tokenCacheV2", "lastKnownAccountUuid"],
  quitTimeout: 15_000,
};

/** `read`'s last result while none of the files it depends on changed. The daemon reads Desktop's state every 2 s, and
 * a stat is far cheaper than spawning plutil. */
function unlessChanged<T>(files: (arg: string) => string[], read: (arg: string) => T) {
  let last: { stamp: string; value: T } | undefined;
  return (arg: string) => {
    const stamp = files(arg)
      .map((f) => {
        const st = statSync(f, { throwIfNoEntry: false });
        return st ? `${f}:${st.mtimeMs}:${st.size}` : f;
      })
      .join("|");
    if (last?.stamp !== stamp) last = { stamp, value: read(arg) };
    return last.value;
  };
}

const plist = (app: string) => join(app, "Contents/Info.plist");
const appVersion = unlessChanged(
  (app) => [plist(app)],
  (app) => {
    const r = Bun.spawnSync(["/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw", plist(app)], {
      timeout: 5_000,
    });
    return r.exitCode === 0 ? r.stdout.toString().trim() : undefined;
  },
);

/** Process control, replaced in tests. */
export const host = {
  installed: () => process.platform === "darwin" && existsSync(DESKTOP.app),
  running: () => Bun.spawnSync(["/usr/bin/pgrep", "-x", "Claude"], { timeout: 5_000 }).exitCode === 0,
  async quit() {
    // Not spawnSync: AppleScript waits for Desktop's answer, up to two minutes when it asks about unsaved work, and the
    // daemon would stop serving meanwhile.
    const ask = Bun.spawn(["/usr/bin/osascript", "-e", 'quit app "Claude"'], { stdio: ["ignore", "ignore", "ignore"] });
    try {
      for (const end = Date.now() + DESKTOP.quitTimeout; Date.now() < end; await Bun.sleep(250)) {
        if (!host.running()) return;
      }
    } finally {
      ask.kill();
    }
    // Never force-kill: Desktop may be asking about unsaved work.
    throw new Error("Claude Desktop did not quit. Quit it yourself and try again.");
  },
  open() {
    // `open` hands the caller's environment to the app; give Desktop a clean one so no agent or session variables leak into it.
    Bun.spawn(["/usr/bin/open", "-a", DESKTOP.app], {
      env: { HOME: homedir(), USER: userInfo().username, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      stdio: ["ignore", "ignore", "ignore"],
    });
  },
  version: (): string | undefined => appVersion(DESKTOP.app),
};

const loginSchema = z.object({
  accountUuid: z.string(),
  capturedAt: z.number(),
  desktopVersion: z.string().optional(),
  cookieSchema: z.string(),
  sessionExpiresAt: z.number().optional(),
  /** Cookie rows as SQLite gives them, blobs in base64. */
  cookies: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null(), z.object({ b64: z.string() })]))),
  config: z.record(z.string(), z.unknown()),
});
type Login = z.infer<typeof loginSchema>;
type Row = Login["cookies"][number];
/** A cookie column as SQLite gives it, or as a saved login keeps it (blobs in base64). */
type Cell = Row[string] | Uint8Array;

const pendingAddSchema = z.object({
  since: z.number(),
  expected: z.string().optional(),
  /** The account Desktop was signed in to before, put back when the add is cancelled or times out. */
  previous: z.string().optional(),
});
type PendingAdd = z.infer<typeof pendingAddSchema>;

/** Node-local state, keyed `desktop:*`. */
const local = {
  /** Each saved login, by account uuid. */
  login: defineLocal("desktop:login:", loginSchema),
  /** The account agentgate last put in Desktop. */
  current: defineLocal("desktop:current", z.string()),
  /** An add waiting for the user to sign in. */
  pendingAdd: defineLocal("desktop:pendingAdd", pendingAddSchema),
  /** The last add was signed in to another account than asked for. */
  addMismatch: defineLocal("desktop:addMismatch", z.object({ expected: z.string(), accountUuid: z.string() })),
  /** The account the last add saved, and when, so a waiting CLI sees the daemon finished it. */
  lastAdd: defineLocal("desktop:lastAdd", z.object({ accountUuid: z.string(), at: z.number() })),
  /** The id of agentgate's entry in Desktop's gateway configuration library. */
  gatewayEntry: defineLocal("desktop:gatewayEntry", z.string()),
  /** The folder of the one backup taken before the first change. */
  backup: defineLocal("desktop:backup", z.string()),
  /** Set while Desktop's cookies and config.json are being replaced: they may belong to two accounts until it is cleared. */
  switching: defineLocal("desktop:switching", z.object({ target: z.string().nullable() })),
  /** The gateway files as they were before a change that has not finished (gatewayPaths order; null for none). */
  gatewayBefore: defineLocal("desktop:gatewayBefore", z.array(z.string().nullable())),
};

const MIN = 60_000;
const ADD_TIMEOUT = 10 * MIN;
const cookiesFile = () => join(DESKTOP.data, "Cookies");
const configFile = () => join(DESKTOP.data, "config.json");
const gatewayFile = () => join(DESKTOP.data3p, "claude_desktop_config.json");
const libraryDir = () => join(DESKTOP.data3p, "configLibrary");
const gatewayUrl = () => `${LOCAL_URL}/anthropic`;

function readJson(file: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = readJsonFile(file);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    throw new Error(`${file} is not valid JSON; fix or remove it, then try again`);
  }
  if (!isRecord(value)) throw new Error(`${file}: expected an object`);
  return value;
}
/** File writes, replaced in tests to simulate a failing disk. */
export const files = { write: atomicWrite };
const writeJson = (file: string, value: unknown) => files.write(file, JSON.stringify(value, null, 2));

/** `host_key` is exactly one of the hosts or a subdomain of it ("notclaude.ai" does not match). */
function hostFilter() {
  return {
    where: `(${DESKTOP.hosts.map(() => "host_key = ? or host_key like ?").join(" or ")})`,
    params: DESKTOP.hosts.flatMap((h) => [h, `%.${h}`]),
  };
}

function openCookies(readonly: boolean) {
  if (!existsSync(cookiesFile())) throw new Error("Claude Desktop has no cookie store yet; open it and sign in once");
  const db = new Database(cookiesFile(), readonly ? { readonly: true } : undefined);
  db.run("pragma busy_timeout = 5000");
  return db;
}
const schemaOf = (db: Database) =>
  String(db.query<{ value: unknown }, []>("select value from meta where key = 'version'").get()?.value ?? "");

/** Chromium stores times as microseconds since 1601. */
const chromeTime = (t: unknown) =>
  typeof t === "number" && t > 0 ? Math.floor(t / 1000) - 11_644_473_600_000 : undefined;

/** The login Desktop has now, or undefined when it is signed out. Safe while Desktop runs. Reads `cookies` when the
 * caller has the store open already, and leaves closing it to them. */
export function readLogin(cookies?: Database): Login | undefined {
  const config = readJson(configFile());
  const accountUuid = config.lastKnownAccountUuid;
  if (typeof accountUuid !== "string" || !accountUuid) return undefined;
  const db = cookies ?? openCookies(true);
  try {
    const { where, params } = hostFilter();
    const raw = db.query<Record<string, unknown>, string[]>(`select * from cookies where ${where}`).all(...params);
    // No session cookie yet: Chromium flushes cookies to disk up to ~30 s after a sign-in.
    const session =
      raw.find((r) => r.name === "sessionKey") ?? raw.find((r) => String(r.name).startsWith("sessionKey"));
    if (!session) return undefined;
    const cookies = raw.map((r) =>
      mapValues(r, (v) =>
        v instanceof Uint8Array ? { b64: Buffer.from(v).toString("base64") } : (v as string | number | null),
      ),
    );
    return {
      accountUuid,
      capturedAt: Date.now(),
      desktopVersion: host.version(),
      cookieSchema: schemaOf(db),
      sessionExpiresAt: chromeTime(session.expires_utc),
      cookies,
      config: pick(config, DESKTOP.keys),
    };
  } finally {
    if (!cookies) db.close();
  }
}

const currentSchema = () => {
  const db = openCookies(true);
  try {
    return schemaOf(db);
  } finally {
    db.close();
  }
};
const major = (v: string | undefined) => v?.split(".")[0];

/** Why a saved login cannot go back into this Desktop, or undefined when it can.
 * ponytail: same major version, not the exact build. Desktop updates often, and the cookie schema check catches storage changes. */
function incompatible(login: Login, schema: string, version = host.version()): string | undefined {
  if (login.cookieSchema !== schema) {
    return "Saved with a Claude Desktop that stores logins differently; connect this account again";
  }
  if (login.desktopVersion && version && major(login.desktopVersion) !== major(version)) {
    return `Saved with Claude Desktop ${login.desktopVersion}; connect this account again`;
  }
  return undefined;
}

/** Desktop holds login data readLogin cannot use, e.g. a sign-in still being written to disk. Replacing it would lose it. */
function unreadable(): boolean {
  const config = readJson(configFile());
  if (DESKTOP.keys.some((k) => k !== "lastKnownAccountUuid" && config[k])) return true;
  const db = openCookies(true);
  try {
    const { where, params } = hostFilter();
    return !!db.query(`select 1 from cookies where (${where}) and name like 'sessionKey%' limit 1`).get(...params);
  } finally {
    db.close();
  }
}

/** writeLogin could not put the old cookies back after a failed config write: Desktop now mixes two accounts. */
export class HalfSwitched extends Error {
  constructor(cause: unknown) {
    super(getErrorMessage(cause), { cause });
  }
}

/** Replace Desktop's claude.ai cookies and token keys. Desktop must not be running.
 * Cookies and tokens must always belong to the same account, so a failed config write puts the old cookies back. */
function writeLogin(login: Login | undefined) {
  if (host.running()) throw new Error("Claude Desktop is still running");
  const config = readJson(configFile()); // a broken config.json stops the switch before anything changes
  const db = openCookies(false);
  try {
    if (login) {
      const problem = incompatible(login, schemaOf(db));
      if (problem) throw new Error(problem);
    }
    const { where, params } = hostFilter();
    const before = db.query<Record<string, Cell>, string[]>(`select * from cookies where ${where}`).all(...params);
    const replace = (rows: Record<string, Cell>[]) =>
      db
        .transaction(() => {
          // Accounts carry different cookie sets, so delete them all before inserting (not an upsert by name).
          db.query(`delete from cookies where ${where}`).run(...params);
          for (const row of rows) {
            const cols = Object.keys(row);
            db.query(
              `insert into cookies (${cols.map((c) => `"${c.replace(/"/g, "")}"`).join(",")}) values (${cols.map(() => "?").join(",")})`,
            ).run(
              ...cols.map((c) => {
                const v = row[c] ?? null;
                return v && typeof v === "object" && !(v instanceof Uint8Array) ? Buffer.from(v.b64, "base64") : v;
              }),
            );
          }
        })
        .immediate();
    replace(login?.cookies ?? []);
    for (const k of DESKTOP.keys) delete config[k];
    try {
      writeJson(configFile(), { ...config, ...login?.config });
    } catch (e) {
      try {
        replace(before);
      } catch {
        throw new HalfSwitched(e);
      }
      throw e;
    }
  } finally {
    db.close();
  }
}

/** One copy of everything this module touches, taken before its first change. */
function backupOnce(s: Store) {
  if (local.backup.get(s)) return;
  const dir = join(DESKTOP.backups, new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(DESKTOP.backups, 0o700);
  // VACUUM INTO, not a file copy: changes still in Cookies-wal (e.g. after a crash) belong in the backup too.
  if (existsSync(cookiesFile())) {
    const db = openCookies(true);
    try {
      db.run("vacuum into ?", [join(dir, "Cookies")]);
    } finally {
      db.close();
    }
  }
  for (const [from, to] of [
    [configFile(), "config.json"],
    [DESKTOP.data3p, "Claude-3p"],
  ] as const) {
    if (existsSync(from)) cpSync(from, join(dir, to), { recursive: true });
  }
  local.backup.set(s, undefined, dir);
}

const saved = (s: Store, uuid: string) => local.login.get(s, uuid);

/** The pool account for a Claude account uuid, if it is in the pool. */
function poolAccount(s: Store, uuid: string) {
  const id = s.list("credential").find((c) => c.accountUuid === uuid)?.accountId;
  return id ? s.get("account", id) : undefined;
}

function save(s: Store, login: Login) {
  local.login.set(s, login.accountUuid, login);
  local.current.set(s, undefined, login.accountUuid);
  return login.accountUuid;
}

function log(s: Store, uuid: string | undefined, note: string) {
  s.event("claude-desktop", (uuid && poolAccount(s, uuid)?.id) ?? "", note);
}
const nameOf = (s: Store, uuid: string) => {
  const account = poolAccount(s, uuid);
  return account?.label ?? account?.email ?? uuid.slice(0, 8);
};

const LEASE = "desktop:switch";
const INTERRUPTED = "An earlier Claude Desktop switch was interrupted. Switch accounts once in Agentgate to finish it.";

/** Run synchronous `fn` with the switch lock held; undefined when another process holds it. Saving a login goes through here. */
function locked<T>(s: Store, fn: () => T): T | undefined {
  const owner = crypto.randomUUID();
  if (!s.acquireLease(LEASE, owner, 2 * MIN)) return undefined;
  try {
    return fn();
  } finally {
    s.releaseLease(LEASE, owner);
  }
}

/** Replace Desktop's login, recording the switch first so a crash between the cookie and config writes can be finished later. */
function switchLogin(s: Store, target: string | null) {
  // Already set: an earlier switch left Desktop half-switched, and only a switch that finishes makes it whole again.
  const halfSwitched = !!local.switching.get(s);
  local.switching.set(s, undefined, { target });
  try {
    writeLogin(target ? saved(s, target) : undefined);
  } catch (e) {
    // Otherwise writeLogin failed before changing anything or put the old login back, so Desktop is still whole.
    if (!halfSwitched && !(e instanceof HalfSwitched)) local.switching.set(s, undefined, undefined);
    throw e;
  }
  local.switching.set(s, undefined, undefined);
}

/** Run `fn` with Desktop quit, then reopen it. One switch at a time, across the CLI and the daemon. */
async function withDesktopClosed<T>(s: Store, fn: () => T | Promise<T>): Promise<T> {
  if (DESKTOP.data === REAL_DATA) liveOnly("Changing Claude Desktop");
  if (!host.installed()) throw new Error("Claude Desktop is not installed on this Mac");
  const owner = crypto.randomUUID();
  const lock = () => s.acquireLease(LEASE, owner, 2 * MIN);
  if (!lock()) throw new Error("Another Claude Desktop change is in progress");
  let mine = true;
  try {
    if (host.running()) await host.quit();
    try {
      backupOnce(s);
      // A large first backup can outlast the lease; never change Desktop after another process took it over.
      if (!(mine = lock())) throw new Error("Another Claude Desktop change started meanwhile; nothing was changed");
      // Undo a gateway change and finish a login switch that a crash left halfway, before anything reads Desktop's files.
      const gatewayBefore = local.gatewayBefore.get(s);
      if (gatewayBefore) restoreGateway(s, gatewayBefore);
      const journal = local.switching.get(s);
      if (journal) {
        const { target } = journal;
        // The login being left was saved before the crash; if the target can't go back in (e.g. after a Desktop update), sign out on this Mac.
        // If that fails too, the record stays, so nothing saves Desktop's mixed login until a later switch finishes.
        try {
          switchLogin(s, target);
        } catch {
          switchLogin(s, null);
        }
      }
      return await fn();
    } finally {
      // Reopen even after a failure, so Desktop is never left closed; but not once another process owns it.
      if (mine && (mine = lock())) host.open();
    }
  } finally {
    if (mine) s.releaseLease(LEASE, owner);
  }
}

/** Save the login Desktop has now. */
export function capture(s: Store): string {
  const uuid = locked(s, () => {
    if (local.switching.get(s)) throw new Error(INTERRUPTED);
    const login = readLogin();
    if (!login) {
      throw new Error("Claude Desktop is not signed in (or has not saved its sign-in yet; wait a few seconds)");
    }
    return save(s, login);
  });
  if (!uuid) throw new Error("A Claude Desktop change is in progress; try again in a moment");
  log(s, uuid, `saved Claude Desktop login for ${nameOf(s, uuid)}`);
  return uuid;
}

/** Save the login Desktop is about to leave. Refuses when Desktop has one that cannot be saved, instead of erasing it. */
function saveOutgoing(s: Store): Login | undefined {
  const current = readLogin();
  if (current) {
    save(s, current);
    return current;
  }
  if (unreadable()) {
    throw new Error(
      "Claude Desktop has a sign-in Agentgate can't read yet, so nothing was changed. If you just signed in, wait half a minute and try again.",
    );
  }
  return undefined;
}

/** A saved login that can go into this Desktop now, or an error saying why not. */
function usable(s: Store, uuid: string): Login {
  const login = saved(s, uuid);
  if (!login) throw new Error("No saved Claude Desktop login for that account; connect it first");
  if (login.sessionExpiresAt && login.sessionExpiresAt <= Date.now()) {
    throw new Error("That saved login has expired; connect the account again");
  }
  const problem = incompatible(login, currentSchema());
  if (problem) throw new Error(problem);
  return login;
}

/** Switch Desktop to a saved login. The login it leaves is saved first, so switching back always works. */
export async function use(s: Store, uuid: string): Promise<void> {
  usable(s, uuid); // check before quitting Desktop
  await withDesktopClosed(s, () => {
    const current = saveOutgoing(s);
    // Already on this account (e.g. leaving pool mode): its login on disk is the newest; restoring the saved copy would put back old tokens.
    if (current?.accountUuid !== uuid) {
      usable(s, uuid);
      switchLogin(s, uuid);
    }
    setGatewayMode(s, false);
    local.current.set(s, undefined, uuid);
    clearAdd(s);
  });
  log(s, uuid, `switched Claude Desktop to ${nameOf(s, uuid)}`);
}

/** Sign Desktop out on this Mac only (no request to Anthropic, so saved logins stay valid) and wait for the next sign-in. */
export async function add(s: Store, expected?: string): Promise<void> {
  await withDesktopClosed(s, () => {
    const previous = saveOutgoing(s)?.accountUuid;
    switchLogin(s, null);
    setGatewayMode(s, false);
    local.current.set(s, undefined, undefined);
    clearAdd(s);
    local.pendingAdd.set(s, undefined, { since: Date.now(), expected, previous });
  });
}

function clearAdd(s: Store) {
  local.pendingAdd.set(s, undefined, undefined);
  local.addMismatch.set(s, undefined, undefined);
}

/** Whether an add is waiting for the user to sign in. */
export const adding = (s: Store) => !!local.pendingAdd.get(s);

/** Stop waiting for a sign-in and put Desktop back on the account it had, and dismiss a "signed in with a different
 * account" notice. */
export async function cancelAdd(s: Store) {
  const pending = local.pendingAdd.get(s);
  clearAdd(s);
  if (pending) await signBackIn(s, pending.previous);
}

/** Switch Desktop back to the account an unfinished add signed out. When that can't be done, mark Desktop as signed out
 * of it, so the app and `agentgate desktop` say so instead of showing nothing. */
async function signBackIn(s: Store, previous: string | undefined) {
  if (!previous) return;
  try {
    if (saved(s, previous) && host.installed()) return await use(s, previous);
  } catch (e) {
    local.current.set(s, undefined, previous);
    throw e;
  }
  local.current.set(s, undefined, previous);
}

/** The user was asked to sign in as `expected` (an email) but signed in as `uuid`. Unknown when neither account is in the pool. */
function mismatch(s: Store, expected: string, uuid: string): boolean {
  const e = expected.toLowerCase();
  const wanted = s.list("account").find((a) => a.provider === "claude" && a.email?.toLowerCase() === e);
  const wantedUuid = wanted && s.get("credential", wanted.id)?.accountUuid;
  if (wantedUuid) return wantedUuid !== uuid;
  const got = poolAccount(s, uuid)?.email?.toLowerCase();
  return !!got && got !== e;
}

/** Called every few seconds by the daemon (and the CLI while it waits): save the login once the user has signed in. */
export async function pollDesktopLogin(s: Store): Promise<string | undefined> {
  if (!adding(s)) return undefined;
  let expired: PendingAdd | undefined;
  // Under the switch lock: mid-switch, Desktop's files can hold one account's cookies and another's tokens.
  const uuid = locked(s, () => {
    const pending = local.pendingAdd.get(s);
    if (!pending || local.switching.get(s)) return undefined;
    if (Date.now() - pending.since > ADD_TIMEOUT) {
      clearAdd(s);
      expired = pending;
      return undefined;
    }
    const login = readLogin();
    if (!login) return undefined;
    clearAdd(s);
    // A different account than asked for is still a real sign-in: keep it, and say so.
    if (pending.expected && mismatch(s, pending.expected, login.accountUuid)) {
      local.addMismatch.set(s, undefined, { expected: pending.expected, accountUuid: login.accountUuid });
    }
    // Whoever saved it (the daemon or a waiting CLI), the other can tell the add finished.
    local.lastAdd.set(s, undefined, { accountUuid: login.accountUuid, at: Date.now() });
    return save(s, login);
  });
  if (uuid) log(s, uuid, `connected ${nameOf(s, uuid)} to Claude Desktop`);
  // Nobody signed in: put back the account the add signed out (after the lock, which the switch takes itself).
  if (expired) {
    await signBackIn(s, expired.previous).catch(() =>
      log(s, expired!.previous, "could not switch Claude Desktop back after an unfinished add"),
    );
  }
  return uuid;
}

/** The account the last add saved, if it finished after `since`. */
export function addedSince(s: Store, since: number): string | undefined {
  const last = local.lastAdd.get(s);
  return last && last.at >= since ? last.accountUuid : undefined;
}

export function forget(s: Store, uuid: string) {
  if (!s.local(local.login.key(uuid))) throw new Error("No saved Claude Desktop login for that account");
  local.login.set(s, uuid, undefined);
}

const gatewayPaths = () => [gatewayFile(), join(libraryDir(), "_meta.json")];

/** Put the gateway files back as recorded before a change that failed or was cut short by a crash. */
function restoreGateway(s: Store, before: (string | null)[]) {
  gatewayPaths().forEach((f, i) => {
    const b = before[i];
    if (typeof b === "string") atomicWrite(f, b);
    else rmSync(f, { force: true });
  });
  local.gatewayBefore.set(s, undefined, undefined);
}

/** Write the gateway profile's mode. Desktop must not be running. A failed write puts the user's previous gateway setup back. */
function setGatewayMode(s: Store, on: boolean) {
  const before = gatewayPaths().map((f) => readText(f) ?? null);
  local.gatewayBefore.set(s, undefined, before);
  try {
    writeGatewayMode(s, on);
  } catch (e) {
    restoreGateway(s, before);
    throw e;
  }
  local.gatewayBefore.set(s, undefined, undefined);
}

function writeGatewayMode(s: Store, on: boolean) {
  const config = readJson(gatewayFile());
  if (on) {
    const id = local.gatewayEntry.get(s) ?? crypto.randomUUID();
    local.gatewayEntry.set(s, undefined, id);
    writeJson(join(libraryDir(), `${id}.json`), {
      inferenceProvider: "gateway",
      inferenceGatewayBaseUrl: gatewayUrl(),
      inferenceGatewayApiKey: "agentgate",
      inferenceGatewayAuthScheme: "bearer",
    });
    // Keep any other configurations the user has; only add ours and select it.
    const meta = readJson(join(libraryDir(), "_meta.json"));
    const entries = (Array.isArray(meta.entries) ? (meta.entries as unknown[]) : []).filter(
      (e) => !isRecord(e) || e.id !== id,
    );
    writeJson(join(libraryDir(), "_meta.json"), {
      ...meta,
      appliedId: id,
      entries: [...entries, { id, name: "Agentgate", provider: "gateway" }],
    });
    writeJson(gatewayFile(), { ...config, deploymentMode: "3p" });
  } else if (config.deploymentMode === "3p") {
    writeJson(gatewayFile(), { ...config, deploymentMode: "1p" });
  }
}

/** Gateway mode: Desktop's Code tab sends its requests through the pool. */
export async function gateway(s: Store, on: boolean): Promise<void> {
  await withDesktopClosed(s, () => setGatewayMode(s, on));
  log(
    s,
    undefined,
    on ? "Claude Desktop now uses the pool (gateway mode)" : "Claude Desktop uses its own sign-in again",
  );
}

export function mode(): DesktopMode {
  const config = readJson(gatewayFile());
  if (config.deploymentMode !== "3p") return "signed-in";
  try {
    const meta = readJson(join(libraryDir(), "_meta.json"));
    const entry = readJson(join(libraryDir(), `${String(meta.appliedId).replace(/[/\\]/g, "")}.json`));
    return entry.inferenceGatewayBaseUrl === gatewayUrl() ? "pool" : "other-gateway";
  } catch {
    return "other-gateway";
  }
}

/** What the app's Claude Desktop panel shows. The coding tools' routing and MCP state rides along for the Settings
 * view; it is read only here, when asked, never by the daemon's 2 s poll (desktopState). */
export function status(s: Store): DesktopStatus {
  const tools = toolsState();
  return {
    routing: tools.claude,
    mcp: tools.mcp,
    cursorMcp: tools.cursorMcp,
    antigravityMcp: tools.antigravityMcp,
    ...desktopState(s),
  };
}

type OwnStatus = Omit<DesktopStatus, "routing" | "mcp" | "cursorMcp" | "antigravityMcp">;

/** Claude Desktop's own part of status(), which the daemon polls for changes. */
export function desktopState(s: Store): OwnStatus {
  if (!host.installed()) return { available: false, running: false, mode: "signed-in", logins: [], signedOut: false };
  let cookies: Database | undefined;
  try {
    cookies = openCookies(true);
  } catch {
    // Without a cookie store, Desktop shows as signed out.
  }
  try {
    return installedStatus(s, cookies);
  } finally {
    cookies?.close();
  }
}

/** desktopState() for an installed Desktop. `cookies` is its cookie store, opened once for the whole call, or undefined
 * when it would not open. */
function installedStatus(s: Store, cookies: Database | undefined): OwnStatus {
  const now = Date.now();
  const version = host.version();
  let schema = "";
  try {
    if (cookies) schema = schemaOf(cookies);
  } catch {
    // Without a readable schema, saved logins show no compatibility problem.
  }
  const who = (uuid: string) => {
    const a = poolAccount(s, uuid);
    return { accountUuid: uuid, accountId: a?.id, label: a?.label, email: a?.email };
  };
  const prefix = local.login.key();
  const logins = s.localPrefixed(prefix).flatMap(([k]) => {
    const l = local.login.get(s, k.slice(prefix.length));
    if (!l) return [];
    const expired = !!l.sessionExpiresAt && l.sessionExpiresAt <= now;
    return {
      ...who(l.accountUuid),
      capturedAt: l.capturedAt,
      sessionExpiresAt: l.sessionExpiresAt,
      expired,
      problem: schema ? incompatible(l, schema, version) : undefined,
    };
  });
  let current: DesktopStatus["current"];
  let signedIn = false;
  try {
    const uuid = readJson(configFile()).lastKnownAccountUuid;
    signedIn = !!cookies && !!readLogin(cookies);
    if (signedIn && typeof uuid === "string") {
      current = { ...who(uuid), saved: logins.some((l) => l.accountUuid === uuid) };
    }
  } catch {
    // Unreadable files leave the current account unknown.
  }
  const pending = local.pendingAdd.get(s);
  const mismatch = local.addMismatch.get(s);
  let m: DesktopMode = "signed-in";
  try {
    m = mode();
  } catch {
    // An unreadable gateway profile is shown as the default mode.
  }
  return {
    available: true,
    version,
    running: host.running(),
    mode: m,
    current,
    logins,
    pendingAdd: pending ? pick(pending, ["since", "expected"]) : undefined,
    addMismatch: mismatch ? { expected: mismatch.expected, ...who(mismatch.accountUuid) } : undefined,
    // Desktop was on an account agentgate put there and now has none: the user signed out in Desktop.
    signedOut: m === "signed-in" && !signedIn && !pending && !!local.current.get(s),
  };
}
