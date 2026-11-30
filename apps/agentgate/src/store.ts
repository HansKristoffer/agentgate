import {
  accountSchema,
  projectSchema,
  nodeSchema,
  settingsSchema,
  skillSchema,
  quotaWindowSchema,
  tokenProviderSchema,
  loginIdSchema,
  projectIdSchema,
  usageSourceSchema,
  MAX_RECORD,
  SHELL_VAR_NAME,
  type Topic,
} from "@agentgate/protocol";
import { getErrorMessage, isRecord, nonEmpty, typedKeys } from "hanzio";
export { SKILL_ID, safePath } from "@agentgate/protocol";
import { OAuthClientInformationSchema, OAuthTokensSchema } from "@modelcontextprotocol/core";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, statfsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { defineLocal } from "./local-state.ts";

/** Running from a git checkout keeps state in its gitignored `.agentgate` on a port derived from its path,
 * so dev daemons, tests and agents never touch the live install. Compiled binaries have no checkout.
 * Explicit AGENTGATE_HOME / AGENTGATE_PORT still win. */
const CHECKOUT = resolve(import.meta.dir, "../../..");
const SANDBOX = existsSync(join(CHECKOUT, ".git")) ? join(CHECKOUT, ".agentgate") : undefined;
export const devPort = (checkout: string) => 17000 + (Bun.hash.crc32(checkout) % 1000);
export const CONFIG_DIR = process.env.AGENTGATE_HOME ?? SANDBOX ?? join(homedir(), ".config", "agentgate");
export const PORT = Number(process.env.AGENTGATE_PORT ?? (SANDBOX ? devPort(CHECKOUT) : 7878));
/** Checkout state, including the compiled sidecar that `bun run dev` points at it with AGENTGATE_DEV=1. */
export const DEV = (SANDBOX !== undefined && CONFIG_DIR === SANDBOX) || process.env.AGENTGATE_DEV === "1";
/** Guard for changes to this machine's real setup: the user service, ~/.claude, ~/.codex, Claude Desktop. */
export function liveOnly(what: string) {
  if (DEV) {
    throw new Error(
      `${what} would change this machine's real setup, which a checkout's dev daemon must not do. Set AGENTGATE_HOME and AGENTGATE_PORT to target an install on purpose.`,
    );
  }
}

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("AGENTGATE_PORT must be an integer between 1 and 65535");
}
export const LOCAL_URL = `http://127.0.0.1:${PORT}`;

/** SQLite says SQLITE_FULL ("database or disk is full") for a full disk, a short write and a full temporary folder
 * (where large writes spill their journal) alike, and macOS counts purgeable space as free where statfs does not. For a
 * SQLite error, its message, code and the free space statfs sees beside `file` and in the temporary folder, so the real
 * cause shows; undefined for any other error. */
export function sqliteDetail(e: unknown, file: string) {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code !== "string" || !code.startsWith("SQLITE_")) return undefined;
  const free = (dir: string) => {
    try {
      const st = statfsSync(dir);
      return `${((st.bavail * st.bsize) / 2 ** 30).toFixed(1)} GiB free in ${dir}`;
    } catch {
      return `${dir} unreadable`;
    }
  };
  return `${getErrorMessage(e)} (${code}; ${free(dirname(file))}, ${free(tmpdir())})`;
}

/** `sync` for a timer: the daemon exits on an uncaught exception, so a locked or full database must not escape it. */
export const timerSync = (s: Store, label: string, sync: () => void) => () => {
  try {
    sync();
  } catch (e) {
    console.error(
      `${label}: sync failed: ${sqliteDetail(e, s.db.filename) ?? (e instanceof Error ? e.name : "failed")}`,
    );
  }
};

const id = z.string().min(1).max(512);
const timestamp = z.number().int().nonnegative();
const OAuth = z.object({
  redirectUri: z.string().optional(),
  client: OAuthClientInformationSchema.passthrough().optional(),
  tokens: OAuthTokensSchema.passthrough().optional(),
});

/** An Infisical CLI keyring file name, which comes from another machine and becomes a file name there. */
const keyringName = z
  .string()
  .min(1)
  .max(320)
  .regex(/^[^/\\\0]+$/)
  .refine((a) => a !== "." && a !== "..");
const keyringEntry = z
  .string()
  .min(1)
  .max(64 * 1024);

export const schemas = {
  account: accountSchema,
  credential: z.object({
    accountId: z.string(),
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    expiresAt: timestamp,
    accountUuid: z.string().optional(),
    chatgptAccountId: z.string().optional(),
    holder: z.string(),
    needsLogin: z.boolean().optional(),
  }),
  mcpCredential: OAuth.extend({
    instanceId: id,
    holder: id,
    expiresAt: timestamp.optional(),
    needsLogin: z.boolean().optional(),
    loginId: id.optional(),
  }),
  refreshRequest: z.object({
    targetKind: z.enum(["credential", "mcpCredential"]),
    targetId: id,
    tokenHash: id,
    requestedAt: timestamp,
  }),
  usage: z.object({
    accountId: z.string(),
    observedAt: timestamp,
    observedBy: z.string(),
    windows: z.array(quotaWindowSchema),
    status: z.enum(["ok", "limited", "exhausted"]),
    exhaustedUntil: timestamp.optional(),
    source: usageSourceSchema.optional(),
  }),
  mcp: z.object({
    id: z.string(),
    /** The name the user typed, shown in the app; `id` is its slug and the tool prefix. */
    label: z.string().max(100).optional(),
    template: z.string(),
    transport: z.enum(["http", "stdio"]),
    url: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    secrets: z.record(z.string(), z.string()).default({}),
    fields: z.record(z.string(), z.string()).default({}),
    mode: z.enum(["shared", "perSession"]).default("shared"),
    /** Only these tools (the server's names) are offered to agents; absent offers every tool. */
    tools: z.array(z.string().max(200)).max(1000).optional(),
    /** Replaces the server's own instructions to agents; empty hides them. */
    instructions: z.string().max(4000).optional(),
    /** Results longer than this many characters are cut; 0 never cuts. Absent: `MAX_RESULT_CHARS` (mcp/gateway.ts). */
    maxResultChars: z.number().int().nonnegative().optional(),
    /** Per tool, by the server's name: its own result limit, and arguments a call gets unless the agent passes them. */
    toolOptions: z
      .record(
        z.string().max(200),
        z.object({
          maxResultChars: z.number().int().nonnegative().optional(),
          defaults: z.record(z.string(), z.unknown()).optional(),
        }),
      )
      .optional(),
    /** MCP OAuth state from the SDK (client registration and tokens), set once a login was started. */
    oauth: OAuth.optional(), // accepted only to migrate pre-v1 databases/backups
  }),
  skill: skillSchema,
  project: projectSchema,
  node: nodeSchema,
  setting: settingsSchema,
  /** A GitHub, Infisical, Antigravity or Vercel CLI login, gcloud's application-default credentials, an Infisical machine
   * identity, or OpenCode's API keys, shared with every node (logins.ts). */
  login: z.discriminatedUnion("id", [
    z.object({
      id: z.literal(loginIdSchema.enum.github),
      from: id,
      account: z.string().max(320),
      token: z.string().min(1).max(4096),
    }),
    z.object({
      id: z.literal(loginIdSchema.enum.infisical),
      from: id,
      // The default profile's email, which names its keyring file in a config from before profiles.
      account: keyringName,
      config: z
        .string()
        .max(64 * 1024)
        .refine((c) => {
          try {
            return !!JSON.parse(c);
          } catch {
            return false;
          }
        }),
      /** The default profile's session, all an older node reads. */
      keyring: keyringEntry,
      /** Every shared profile's session by profile name, the name of its keyring file. Written only once every node runs
       * node protocol 13, since older daemons drop it (INFISICAL_PROFILES_PROTOCOL in logins.ts). */
      sessions: z
        .record(keyringName, keyringEntry)
        .refine((r) => Object.keys(r).length <= 50, "more than 50 Infisical profiles")
        .optional(),
      /** The profile the sharing machine binds each repository to (`infisical profile bind`), which every machine binds
       * its checkouts and worktrees of it to. Written with `sessions`. */
      repos: z
        .record(projectIdSchema, keyringName)
        .refine((r) => Object.keys(r).length <= 1000, "more than 1000 Infisical repository bindings")
        .optional(),
    }),
    /** An Infisical machine identity (Universal Auth) set in agentgate; `account` is its client id. */
    z.object({
      id: z.literal(loginIdSchema.enum["infisical-identity"]),
      from: id,
      account: z.string().max(512),
      clientSecret: z.string().min(1).max(4096),
      siteUrl: z.string().url().max(2048),
    }),
    /** OpenCode's API keys (`opencode auth export`); `account` names their providers. */
    z.object({
      id: z.literal(loginIdSchema.enum.opencode),
      from: id,
      account: z.string().max(320),
      credentials: z
        .array(
          z.object({
            // Both go on OpenCode's command line, so neither may read as a flag.
            id: z.string().regex(/^[A-Za-z0-9_][\w.:@-]{0,255}$/),
            integrationID: z.string().regex(/^[A-Za-z0-9_][\w.:@-]{0,255}$/),
            label: z.string().max(256),
            active: z.boolean(),
            key: z.string().min(1).max(4096),
          }),
        )
        .min(1)
        .max(64),
    }),
    /** The Antigravity CLI's (agy) Google OAuth refresh token; `account` is its Google account when known. */
    z.object({
      id: z.literal(loginIdSchema.enum.antigravity),
      from: id,
      account: z.string().max(320),
      refreshToken: z.string().min(1).max(4096),
      authMethod: z.string().max(64),
    }),
    /** The Vercel CLI's access token, without its refresh token, which only the sharing node uses; `expiresAt` is in
     * seconds, absent for a token that does not expire. */
    z.object({
      id: z.literal(loginIdSchema.enum.vercel),
      from: id,
      account: z.string().max(320),
      token: z.string().min(1).max(4096),
      expiresAt: z.number().int().positive().optional(),
    }),
    /** gcloud's application-default credentials file, as JSON text; `account` is its Google account when known. */
    z.object({
      id: z.literal(loginIdSchema.enum.gcloud),
      from: id,
      account: z.string().max(320),
      credentials: z
        .string()
        .max(16 * 1024)
        .refine((c) => {
          try {
            return JSON.parse(c)?.type === "authorized_user";
          } catch {
            return false;
          }
        }),
    }),
  ]),
  /** One node's hourly token totals for one UTC day, `<node>:<YYYY-MM-DD>`, written only by that node (llm/token-history.ts). */
  tokens: z.object({
    id,
    node: id,
    rows: z
      .array(
        z.object({
          hour: timestamp,
          // `antigravity` rows only once every node knows them (ANTIGRAVITY_PROTOCOL in logins.ts).
          provider: tokenProviderSchema,
          model: z.string().max(512),
          account: z.string().max(512).optional(),
          input: timestamp,
          output: timestamp,
          cacheRead: timestamp,
          cacheWrite: timestamp,
        }),
      )
      .max(20000),
  }),
  /** A shell variable every node exports to its shells, by name (shell-vars.ts). */
  shellVar: z.object({
    id: z.string().regex(SHELL_VAR_NAME),
    value: z
      .string()
      .max(32 * 1024)
      .refine((v) => !v.includes("\0"), "a shell variable cannot hold a NUL byte"),
  }),
};

/** Record kinds the software factory wrote before it was removed. Older peers and backups may still carry them: sync
 * and import skip them, and a store drops its own when it opens. */
const RETIRED_KINDS = ["secret", "factoryFolder"];
export const isRetired = (record: unknown) =>
  isRecord(record) && typeof record.kind === "string" && RETIRED_KINDS.includes(record.kind);

/** The nodes whose daemon does not advertise `protocol` yet, the gate before writing a field or record kind they would
 * drop or stall on. A node record without one comes from a daemon older than protocols. */
export function nodesBelow(s: Store, protocol: number) {
  return s
    .list("node")
    .filter((n) => (n.protocol ?? 0) < protocol)
    .map((n) => n.id);
}

/** Throws "Update agentgate on <nodes> first: older versions <what>" while any node is below `protocol`. */
export function requireNodeProtocol(s: Store, protocol: number, what: string) {
  const old = nodesBelow(s, protocol);
  if (old.length) throw new Error(`Update agentgate on ${old.join(", ")} first: older versions ${what}`);
}

/** Kinds whose data is a credential through and through: `export --no-secrets` and the seeded dev store leave them out. */
export const SECRET_KINDS: Kind[] = ["credential", "mcpCredential", "refreshRequest", "login", "shellVar"];

export type Kind = keyof typeof schemas;
export type Data<K extends Kind> = z.infer<(typeof schemas)[K]>;
export type Account = Stored<Data<"account">>;
export type Credential = Stored<Data<"credential">>;
export type Usage = Stored<Data<"usage">>;
export type McpInstance = Stored<Data<"mcp">>;
export type Project = Stored<Data<"project">>;
export type Settings = Stored<Data<"setting">>;
export type McpCredential = Stored<Data<"mcpCredential">>;
export type Skill = Stored<Data<"skill">>;
/** What `get` and `list` return. Later reads share the value, so it is read-only: copy it before changing it. */
export type Stored<T> = T extends readonly (infer U)[]
  ? readonly Stored<U>[]
  : T extends object
    ? { readonly [P in keyof T]: Stored<T[P]> }
    : T;
/** A stored value going out in an answer: the protocol's types are mutable, and nothing changes the value between here
 * and the JSON it is sent as. */
export const sent = <T>(value: Stored<T>) => value as T;

export const recordSchema = z.object({
  kind: z.enum(nonEmpty(typedKeys(schemas))),
  id,
  rev: z.number().int().nonnegative(),
  node: id,
  updated_at: timestamp,
  deleted: z.union([z.literal(0), z.literal(1)]),
  data: z.string().max(MAX_RECORD),
  seq: timestamp.optional(),
});
export type Rec = z.infer<typeof recordSchema>;

export function parseData<K extends Kind>(kind: K, key: string, input: unknown): Data<K> {
  id.parse(key);
  const parsed = schemas[kind].parse(input) as Data<K>;
  const value = parsed as Record<string, unknown>;
  const payloadId = value.id ?? value.accountId ?? value.instanceId;
  if (payloadId !== undefined && payloadId !== key) throw new Error(`${kind}: record ID does not match its data`);
  if (kind === "setting" && key !== "settings") throw new Error("invalid settings ID");
  if (kind === "refreshRequest" && key !== `${value.targetKind}:${value.targetId}`) {
    throw new Error("invalid refresh request ID");
  }
  if (kind === "tokens" && !key.startsWith(`${value.node}:`)) throw new Error("invalid token usage ID");
  return parsed;
}

/** A record's envelope without its data, which `merge` parses only once it has decided to take the record. */
export function parseEnvelope(input: unknown): Rec {
  const r = recordSchema.parse(input);
  if (Buffer.byteLength(r.data) > MAX_RECORD) throw new Error("record exceeds 4 MiB");
  return r;
}

/** The record's data as it is stored: validated and re-serialized, or `{}` for a tombstone. */
const storedData = (r: Rec) => (r.deleted ? "{}" : JSON.stringify(parseData(r.kind, r.id, JSON.parse(r.data))));

export class Store {
  db: Database;
  closed = false;
  /** Overridable clock, so tests can fake time. */
  now = () => Date.now();
  /** Set by the daemon's change hub (changes.ts); the CLI leaves it unset. Called synchronously, possibly inside a
   * transaction, so the listener must defer its own work. */
  onChange?: (topic: Topic) => void;
  /** Parsed records by kind and id, each with the `seq` of the row it came from. Every local write and merge gives the
   * row a new `seq`, as does a write from another process, so a read that finds a different `seq` parses again. */
  private readonly cache = new Map<Kind, Map<string, Cached>>();
  private node?: string;

  constructor(path = join(CONFIG_DIR, "agentgate.db")) {
    if (path !== ":memory:") {
      const dir = dirname(path);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    this.db = new Database(path, { create: true });
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.run("pragma journal_mode = wal");
    this.db.run("pragma busy_timeout = 5000");
    this.db.run(`create table if not exists records (
      kind text not null, id text not null, rev integer not null, node text not null,
      updated_at integer not null, deleted integer not null default 0, data text not null,
      seq integer not null, primary key (kind, id))`);
    this.db.run("create index if not exists records_seq on records(seq)");
    this.db.run("create table if not exists local_seq (value integer not null)");
    this.db
      .transaction(() => {
        if (!this.db.query("select 1 from local_seq").get()) this.db.run("insert into local_seq values (0)");
      })
      .immediate();
    this.db.run(
      "create table if not exists peers (node text primary key, url text, token text, cursor integer default 0, last_seen integer)",
    );
    this.db.run(
      "create table if not exists request_log (at integer, provider text, account text, model text, status integer, ms integer, note text)",
    );
    // Hourly token totals per model, node-local and never trimmed: a year is a few thousand rows.
    this.db.run(
      "create table if not exists token_usage (hour integer not null, provider text not null, model text not null, input integer not null, output integer not null, cache_read integer not null, cache_write integer not null, primary key (hour, provider, model))",
    );
    // Cursor's own usage history per account, replaced window by window when it is read again (llm/cursor.ts).
    this.db.run(
      "create table if not exists cursor_tokens (account text not null, hour integer not null, model text not null, input integer not null, output integer not null, cache_read integer not null, cache_write integer not null, primary key (account, hour, model))",
    );
    // Antigravity's usage per conversation file, replaced whenever the file changes (llm/token-history.ts).
    this.db.run(
      "create table if not exists antigravity_tokens (file text not null, hour integer not null, model text not null, input integer not null, output integer not null, cache_read integer not null, cache_write integer not null, primary key (file, hour, model))",
    );
    // Node-local settings that are never synced (node name, admin token, pairing code, active account).
    this.db.run("create table if not exists local (key text primary key, value text)");
    // Thread handoff jobs this node drives or receives (handoff/jobs.ts). Node-local, never synced.
    this.db.run(
      "create table if not exists handoffs (id text not null, role text not null, thread text not null, target text not null, step text not null, state text not null, error text, created_at integer not null, updated_at integer not null, primary key (role, id))",
    );
    this.migrate();
    this.dropFactory();
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  close() {
    this.closed = true;
    this.db.close();
  }

  /** What the software factory kept before it was removed. Not a migration, so an older agentgate still opens the store. */
  private dropFactory() {
    this.transaction(() => {
      for (const table of ["factory_items", "factory_runs", "factory_events", "factory_writebacks", "session_usage"]) {
        this.db.run(`drop table if exists ${table}`);
      }
      this.db.run(`delete from records where kind in (${RETIRED_KINDS.map((k) => `'${k}'`).join(", ")})`);
      this.db.run("delete from local where key = 'factoryFolder' or key like 'factory:%'");
    });
  }

  private migrate() {
    this.transaction(() => {
      const version = this.db.query<{ user_version: number }, []>("pragma user_version").get()!.user_version;
      if (version > 2) throw new Error("database was created by a newer agentgate version");
      if (version === 0) {
        for (const row of this.db.query<Rec, []>("select * from records where kind = 'mcp' and deleted = 0").all()) {
          const inst = parseData("mcp", row.id, JSON.parse(row.data));
          if (inst.oauth) {
            this.put("mcpCredential", inst.id, { ...inst.oauth, instanceId: inst.id, holder: row.node });
            const { oauth, ...config } = inst;
            this.put("mcp", inst.id, config);
          }
        }
        this.db.run("pragma user_version = 1");
      }
      if (version < 2) {
        this.db.run(
          "create table if not exists proxy_requests (seq integer primary key autoincrement, id text unique not null, at integer not null, provider text not null, account text not null, model text not null, outcome text not null, failure text, bytes integer not null, data text not null)",
        );
        this.db.run(
          "create table if not exists proxy_attempts (id text primary key, request_id text not null, number integer not null, bytes integer not null, data text not null)",
        );
        this.db.run("create index if not exists proxy_requests_time on proxy_requests(at)");
        this.db.run("create index if not exists proxy_attempts_request on proxy_attempts(request_id)");
        // Re-publish existing relay records in the versioned encrypted payload format.
        for (const [key] of this.localPrefixed("relay:")) {
          if (key.endsWith(":pushed") || key === "relay:pushed") this.setLocal(key, undefined);
        }
        if (this.db.query("select name from sqlite_master where type='table' and name='relay_pending'").get()) {
          this.db.run("delete from relay_pending");
        }
        this.db.run("pragma user_version = 2");
      }
    });
  }

  /** Kept, since every write reads it. `init` renames the node through `setLocal`, which drops it, or from the CLI
   * while the daemon runs, which the daemon learns through `externalWrite`. */
  get nodeId(): string {
    return (this.node ??= this.local("node") ?? "unnamed");
  }

  /** Another process (the CLI) committed to this database. */
  externalWrite() {
    this.node = undefined;
  }

  local(key: string): string | undefined {
    return this.db.query<{ value: string }, [string]>("select value from local where key = ?").get(key)?.value;
  }

  /** A key range rather than `like`, so the primary key serves it. */
  localPrefixed(prefix: string): [string, string][] {
    const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    return this.db
      .query<{ key: string; value: string }, [string, string]>(
        "select key, value from local where key >= ? and key < ? order by key",
      )
      .all(prefix, end)
      .map((r) => [r.key, r.value]);
  }

  setLocal(key: string, value: string | undefined) {
    if (key === "node") this.node = undefined;
    if (value === undefined) {
      this.db.run("delete from local where key = ?", [key]);
    } else {
      this.db.run("insert or replace into local values (?, ?)", [key, value]);
    }
  }

  /** Marks a topic changed. No-op without a listener. */
  bump(topic: Topic) {
    this.onChange?.(topic);
  }

  seq(): number {
    return this.db.query<{ value: number }, []>("select value from local_seq").get()!.value;
  }

  private nextSeq(): number {
    return this.db.query<{ value: number }, []>("update local_seq set value = value + 1 returning value").get()!.value;
  }

  record(kind: Kind, id: string): Rec | undefined {
    return (
      this.db.query<Rec, [string, string]>("select * from records where kind = ? and id = ?").get(kind, id) ?? undefined
    );
  }

  /** Existence without parsing: a skill record can be megabytes of base64 that `get` would validate. */
  has(kind: Kind, id: string): boolean {
    return !!this.db.query("select 1 from records where kind = ? and id = ? and deleted = 0").get(kind, id);
  }

  get<K extends Kind>(kind: K, id: string): Stored<Data<K>> | undefined {
    const cache = this.cacheOf(kind);
    const row = this.db
      .query<{ seq: number; deleted: number }, [string, string]>(
        "select seq, deleted from records where kind = ? and id = ?",
      )
      .get(kind, id);
    if (!row || row.deleted) {
      cache.delete(id);
    } else if (cache.get(id)?.seq !== row.seq) {
      const r = this.record(kind, id);
      if (r) this.remember(cache, r);
      else cache.delete(id);
    }

    return cache.get(id)?.value as Stored<Data<K>> | undefined;
  }

  list<K extends Kind>(kind: K): Stored<Data<K>>[] {
    const cache = this.cacheOf(kind);
    const rows = this.db
      .query<{ id: string; seq: number }, [string]>(
        "select id, seq from records where kind = ? and deleted = 0 order by id",
      )
      .all(kind);
    const stale = rows.filter((r) => cache.get(r.id)?.seq !== r.seq).map((r) => r.id);
    if (stale.length) {
      for (const id of stale) cache.delete(id);
      const changed = this.db
        .query<Rec, [string, string]>("select * from records where kind = ? and id in (select value from json_each(?))")
        .all(kind, JSON.stringify(stale));
      for (const r of changed) this.remember(cache, r);
    }
    // Rebuilt from this list, which drops records deleted since the last one.
    const live = new Map<string, Cached>();
    for (const { id } of rows) {
      const entry = cache.get(id);
      if (entry) live.set(id, entry);
    }
    this.cache.set(kind, live);
    return Array.from(live.values(), (entry) => entry.value as Stored<Data<K>>);
  }

  private cacheOf(kind: Kind) {
    const cache = this.cache.get(kind) ?? new Map<string, Cached>();
    this.cache.set(kind, cache);
    return cache;
  }

  /** Caches a row read after its `seq`: another process may have written between the two reads, so the entry keeps the
   * `seq` of the row it was parsed from. */
  private remember(cache: Map<string, Cached>, r: Rec) {
    if (r.deleted) cache.delete(r.id);
    else cache.set(r.id, { seq: r.seq!, value: deepFreeze(schemas[r.kind].parse(JSON.parse(r.data))) });
  }

  put<K extends Kind>(
    kind: K,
    id: string,
    data: Data<K> | Stored<z.input<(typeof schemas)[K]>> | Stored<Data<K>>,
  ): Data<K> {
    const parsed = parseData(kind, id, data);
    this.write(kind, id, JSON.stringify(parsed), 0);
    return parsed;
  }

  del(kind: Kind, id: string) {
    if (this.record(kind, id)) this.write(kind, id, "{}", 1);
  }

  private write(kind: Kind, id: string, data: string, deleted: number) {
    if (Buffer.byteLength(data) > MAX_RECORD) throw new Error("record exceeds 4 MiB");
    this.db
      .transaction(() => {
        const prev = this.record(kind, id);
        this.db.run("insert or replace into records values (?, ?, ?, ?, ?, ?, ?, ?)", [
          kind,
          id,
          (prev?.rev ?? 0) + 1,
          this.nodeId,
          this.now(),
          deleted,
          data,
          this.nextSeq(),
        ]);
      })
      .immediate();
    for (const topic of topicsOf(kind)) this.bump(topic);
  }

  settings(): Settings {
    return this.get("setting", "settings") ?? schemas.setting.parse({});
  }

  /** Change feed for peers and the relay: records (secrets and tombstones included) newer than `since`, read in one
   * snapshot. A cursor acknowledges only records actually present in this page, bounded by bytes and by count. */
  changePage(
    since: number,
    maxBytes = 8 * 1024 * 1024,
    maxRecords = Infinity,
  ): { records: Rec[]; seq: number; more: boolean } {
    timestamp.parse(since);
    return this.db.transaction(() => {
      const high = this.seq();
      const records: Rec[] = [];
      let bytes = 0;
      const statement = this.db.prepare<Rec, [number, number]>(
        "select * from records where seq > ? and seq <= ? order by seq",
      );
      try {
        for (const row of statement.iterate(since, high)) {
          if (records.length === maxRecords) return { records, seq: records.at(-1)!.seq!, more: true };
          const size = Buffer.byteLength(JSON.stringify(row)) + 1;
          if (bytes + size > maxBytes) {
            if (!records.length) throw new Error("one record exceeds the sync page limit");
            return { records, seq: records.at(-1)!.seq!, more: true };
          }
          records.push(row);
          bytes += size;
        }
      } finally {
        statement.finalize();
      }
      return { records, seq: high, more: false };
    })();
  }

  /** Last-writer-wins by (rev, updated_at, node). Returns true when the incoming record was taken. Its data is parsed
   * only when it wins, so a full read that mostly sees versions this node has does not validate data it discards; an
   * invalid record that would win still throws. */
  merge(input: Rec): boolean {
    const envelope = parseEnvelope(input);
    const took = this.db
      .transaction(() => {
        const cur = this.db
          .query<Version, [string, string]>("select rev, updated_at, node from records where kind = ? and id = ?")
          .get(envelope.kind, envelope.id);
        if (cur && !newer(envelope, cur)) return false;
        const r = { ...envelope, data: storedData(envelope) };
        if (cur && staleRotation(this, r)) {
          // A copy carrying a refresh token this node already rotated away from (a peer that slept through the
          // rotation, then took over or marked the login dead) would wipe the only working tokens everywhere. Keep
          // ours and save it above that copy's revision, so it wins plain last-writer-wins on every peer.
          this.db.run("insert or replace into records values (?, ?, ?, ?, ?, 0, ?, ?)", [
            r.kind,
            r.id,
            Math.max(r.rev, cur.rev) + 1,
            this.nodeId,
            this.now(),
            this.record(r.kind, r.id)!.data,
            this.nextSeq(),
          ]);
          this.log(
            r.kind === "credential" ? "oauth" : "mcp",
            r.id,
            "",
            0,
            0,
            `kept newer tokens over ${r.node}'s copy`,
          );
          return false;
        }
        this.db.run("insert or replace into records values (?, ?, ?, ?, ?, ?, ?, ?)", [
          r.kind,
          r.id,
          r.rev,
          r.node,
          r.updated_at,
          r.deleted,
          r.data,
          this.nextSeq(),
        ]);
        return true;
      })
      .immediate();
    if (took) for (const topic of topicsOf(envelope.kind)) this.bump(topic);
    return took;
  }

  /** A lease shared by CLI and daemon processes using this database. */
  acquireLease(key: string, owner: string, ttl = 60_000): boolean {
    return this.transaction(() => {
      const raw = this.local(key);
      const lease = raw ? (JSON.parse(raw) as { owner: string; expires: number }) : undefined;
      if (lease && lease.owner !== owner && lease.expires > this.now()) return false;
      this.setLocal(key, JSON.stringify({ owner, expires: this.now() + ttl }));
      return true;
    });
  }

  releaseLease(key: string, owner: string) {
    this.transaction(() => {
      const raw = this.local(key);
      if (raw && JSON.parse(raw).owner === owner) this.setLocal(key, undefined);
    });
  }

  /** A request, or with a note an event (a token refresh, a refused login, an MCP connect failure), which also goes to
   * the daemon's log, since no client shows request_log. Notes never carry secrets. */
  log(provider: string, account: string, model: string, status: number, ms: number, note = "") {
    this.db.run("insert into request_log values (?, ?, ?, ?, ?, ?, ?)", [
      this.now(),
      provider,
      account,
      model,
      status,
      ms,
      note,
    ]);
    if (note) console.error(`${provider}${account ? ` ${account}` : ""}: ${note}`);
  }

  trimLog() {
    this.db.run("delete from request_log where rowid <= (select max(rowid) from request_log) - ?", [
      this.settings().logRetention,
    ]);
  }
}

/** sha256 of a credential record's refresh token, if it has one. */
export function refreshHash(kind: Kind, data: unknown): string | undefined {
  const d = data as { refreshToken?: unknown; tokens?: { refresh_token?: unknown } } | null;
  const token = kind === "credential" ? d?.refreshToken : kind === "mcpCredential" ? d?.tokens?.refresh_token : "";
  return typeof token === "string" && token ? new Bun.CryptoHasher("sha256").update(token).digest("hex") : undefined;
}

/** The topics whose views show records of `kind`. */
export function topicsOf(kind: Kind): Topic[] {
  if (kind === "tokens") return ["activity"];
  return ["status"];
}

/** Hashes of the refresh tokens this node rotated away from, per `<kind>:<id>`, oldest first (credentials.ts). */
export const rotations = defineLocal("rotated:", z.array(z.string()));
/** Read inside `merge`, so an unreadable row counts as no rotations instead of failing every sync page. */
export const rotatedAway = (s: Store, kind: Kind, id: string) => rotations.get(s, `${kind}:${id}`) ?? [];

/** Whether `incoming` carries a refresh token this node rotated away from while its own copy holds newer, working
 * tokens. A new login has a token this node never rotated, so it always wins. */
function staleRotation(s: Store, incoming: Rec) {
  if ((incoming.kind !== "credential" && incoming.kind !== "mcpCredential") || incoming.deleted) return false;
  const cur = s.record(incoming.kind, incoming.id);
  if (!cur || cur.deleted) return false;
  const ours = JSON.parse(cur.data);
  const theirs = refreshHash(incoming.kind, JSON.parse(incoming.data));
  const mine = refreshHash(cur.kind, ours);
  if (!theirs || !mine || theirs === mine || ours.needsLogin) return false;
  const rotated = rotatedAway(s, incoming.kind, incoming.id);
  return rotated.includes(theirs) && !rotated.includes(mine);
}

interface Cached {
  seq: number;
  value: unknown;
}

/** Cached values are handed to every later reader, so a change to one would show in all of them; frozen, it throws. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

type Version = Pick<Rec, "rev" | "updated_at" | "node">;
function newer(a: Version, b: Version): boolean {
  if (a.rev !== b.rev) return a.rev > b.rev;
  if (a.updated_at !== b.updated_at) return a.updated_at > b.updated_at;
  return a.node > b.node;
}

let shared: Store | undefined;
export const store = () => (shared ??= new Store());

/** A public inventory deliberately omits all arbitrary strings that may carry credentials. */
function publicMcp(inst: McpInstance) {
  return {
    id: inst.id,
    label: inst.label,
    template: inst.template,
    transport: inst.transport,
    mode: inst.mode,
    secrets: {},
    fields: {},
    ...(inst.transport === "http"
      ? { url: "https://configure.invalid/mcp", headers: {} }
      : { command: "configure-command", args: [], env: {} }),
  };
}

export function exportBackup(s: Store, secrets = true) {
  const rows = s.db
    .query<Pick<Rec, "kind" | "id" | "data">, []>(
      "select kind, id, data from records where deleted = 0 order by kind, id",
    )
    .all();
  const records = rows
    .filter((r) => secrets || !SECRET_KINDS.includes(r.kind))
    .map((r) => {
      const data = JSON.parse(r.data);
      // Endpoint keys and env files are secrets.
      if (!secrets && r.kind === "project") {
        delete data.remote;
        delete data.files;
      }
      return { kind: r.kind, id: r.id, data: !secrets && r.kind === "mcp" ? publicMcp(data) : data };
    });
  return { agentgate: 4, secrets, exportedAt: new Date(s.now()).toISOString(), from: s.nodeId, records };
}

export function importBackup(s: Store, input: unknown) {
  const backup = z
    .object({
      agentgate: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
      records: z
        .array(z.object({ kind: z.string(), id, data: z.unknown() }))
        .max(100000)
        .transform((rs) => rs.filter((r) => !isRetired(r)))
        .pipe(z.array(z.object({ kind: recordSchema.shape.kind, id, data: z.unknown() }))),
    })
    .parse(input);
  const records = backup.records.map((r) => ({ ...r, data: parseData(r.kind, r.id, r.data) }));
  return s.transaction(() => {
    for (const r of records) {
      if (r.kind === "mcp") {
        const { oauth, ...config } = r.data as McpInstance;
        s.put("mcp", r.id, config);
        if (oauth) s.put("mcpCredential", r.id, { ...oauth, instanceId: r.id, holder: s.nodeId });
      } else {
        s.put(r.kind, r.id, r.data);
      }
    }
    return records.length;
  });
}
