import {
  accountSchema,
  groupsFor,
  isProjectGroup,
  isRepository,
  projectSchema,
  nodeSchema,
  settingsSchema,
  skillSchema,
  quotaWindowSchema,
  tokenProviderSchema,
  loginSchema,
  usageSourceSchema,
  MAX_RECORD,
  PROJECT_GROUP_PROTOCOL,
  SHELL_VAR_NAME,
  type Topic,
} from "@agentgate/protocol";
import { getErrorMessage, isRecord, nonEmpty, typedKeys } from "hanzio";
import { OAuthClientInformationSchema, OAuthTokensSchema } from "@modelcontextprotocol/core";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, statfsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { defineLocal } from "./local-state.ts";
import { sha256Hex } from "./runtime.ts";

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

/** `sync` after each of `delays`, the series restarted by every `soon()`: events prompt bounded retries, and a periodic
 * pass repairs what they miss. The daemon exits on an uncaught exception, so a locked or full database is logged by
 * name instead of escaping the timer. */
export function syncSoon(s: Store, label: string, sync: () => void, delays: number[]) {
  let timers: ReturnType<typeof setTimeout>[] = [];
  const run = () => {
    try {
      sync();
    } catch (e) {
      console.error(
        `${label}: sync failed: ${sqliteDetail(e, s.db.filename) ?? (e instanceof Error ? e.name : "failed")}`,
      );
    }
  };
  const close = () => timers.forEach(clearTimeout);
  return {
    soon() {
      close();
      timers = delays.map((ms) => {
        const t = setTimeout(run, ms);
        t.unref?.();
        return t;
      });
    },
    close,
  };
}

const id = z.string().min(1).max(512);
const timestamp = z.number().int().nonnegative();
const OAuth = z.object({
  redirectUri: z.string().optional(),
  client: OAuthClientInformationSchema.passthrough().optional(),
  tokens: OAuthTokensSchema.passthrough().optional(),
});

export const schemas = {
  account: accountSchema,
  credential: z.object({
    accountId: z.string(),
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    expiresAt: timestamp,
    accountUuid: z.string().optional(),
    /** Claude: the organization the login is for. One person (accountUuid) can be in several. */
    organizationUuid: z.string().optional(),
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
    targetKind: z.enum(["credential", "mcpCredential", "login"]),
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
  /** A login shared with every node; LOGIN_KINDS in @agentgate/protocol lists them, logins.ts shares them. */
  login: loginSchema,
  /** One node's hourly token totals for one UTC day, `<node>:<YYYY-MM-DD>`, written only by that node (llm/token-history.ts). */
  tokens: z.object({
    id,
    node: id,
    rows: z
      .array(
        z.object({
          hour: timestamp,
          // `antigravity` rows only once every node knows the Antigravity login (LOGIN_KINDS in @agentgate/protocol).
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

/** Record kinds the software factory wrote before it was removed. The relay and older backups may still carry them:
 * relay reads and backup imports skip them, and a store drops its own when it opens (RETIRED). */
const RETIRED_KINDS = ["secret", "factoryFolder"];
export const isRetired = (record: unknown) =>
  isRecord(record) && typeof record.kind === "string" && RETIRED_KINDS.includes(record.kind);
const factorySkill = (r: { kind: string; data: unknown }) =>
  r.kind === "skill" && isRecord(r.data) && typeof r.data.source === "string" && r.data.source.startsWith("factory:");

/** Every table and index, created on open when missing. Only `records` syncs; the rest is node-local. */
const SCHEMA = [
  `create table if not exists records (
    kind text not null, id text not null, rev integer not null, node text not null,
    updated_at integer not null, deleted integer not null default 0, data text not null,
    seq integer not null, primary key (kind, id))`,
  "create index if not exists records_seq on records(seq)",
  "create table if not exists local_seq (value integer not null)",
  "create table if not exists peers (node text primary key, url text, token text, cursor integer default 0, last_seen integer)",
  // Hourly token totals per model, node-local and never trimmed: a year is a few thousand rows.
  "create table if not exists token_usage (hour integer not null, provider text not null, model text not null, input integer not null, output integer not null, cache_read integer not null, cache_write integer not null, primary key (hour, provider, model))",
  // Cursor's own usage history per account, replaced window by window when it is read again (llm/cursor.ts).
  "create table if not exists cursor_tokens (account text not null, hour integer not null, model text not null, input integer not null, output integer not null, cache_read integer not null, cache_write integer not null, primary key (account, hour, model))",
  // Antigravity's usage per conversation file, replaced whenever the file changes (llm/token-history.ts).
  "create table if not exists antigravity_tokens (file text not null, hour integer not null, model text not null, input integer not null, output integer not null, cache_read integer not null, cache_write integer not null, primary key (file, hour, model))",
  // The rows of every `tokens` record, an index for reads that the records refill (llm/telemetry.ts).
  "create table if not exists token_records (record text not null, node text not null, hour integer not null, provider text not null, model text not null, account text not null, input integer not null, output integer not null, cache_read integer not null, cache_write integer not null, primary key (hour, record, provider, model, account)) without rowid",
  "create index if not exists token_records_record on token_records(record)",
  // Cursor's few rows are read apart from the rest, to count each account's hour once.
  "create index if not exists token_records_cursor on token_records(hour) where provider = 'cursor'",
  // Node-local settings that are never synced (node name, admin token, pairing code, active account).
  "create table if not exists local (key text primary key, value text)",
  // Thread handoff jobs this node drives or receives (handoff/jobs.ts).
  "create table if not exists handoffs (id text not null, role text not null, thread text not null, target text not null, step text not null, state text not null, error text, created_at integer not null, updated_at integer not null, primary key (role, id))",
  // Proxied requests and their attempts, trimmed by `logRetention` (llm/telemetry.ts).
  "create table if not exists proxy_requests (seq integer primary key autoincrement, id text unique not null, at integer not null, provider text not null, account text not null, model text not null, outcome text not null, failure text, bytes integer not null, data text not null)",
  "create table if not exists proxy_attempts (id text primary key, request_id text not null, number integer not null, bytes integer not null, data text not null)",
  "create index if not exists proxy_requests_time on proxy_requests(at)",
  "create index if not exists proxy_attempts_request on proxy_attempts(request_id)",
  // The relay's read counters per group, and at most one unacknowledged chunk per group: its exact request body,
  // resent byte for byte (relay.ts).
  "create table if not exists relay_counters (grp text not null, generation text not null, node text not null, key text not null, counter integer not null, primary key (grp, generation, node, key))",
  "create table if not exists relay_pending (grp text primary key, generation text not null, checkpoint integer not null, body text not null)",
];

/** What older versions kept, dropped on every open. Idempotent and not a migration, so an older agentgate still opens
 * the store. An entry can go once every install has run it. */
const RETIRED = [
  "drop table if exists request_log",
  ...["factory_items", "factory_runs", "factory_events", "factory_writebacks", "session_usage"].map(
    (table) => `drop table if exists ${table}`,
  ),
  `delete from records where kind in (${RETIRED_KINDS.map((k) => `'${k}'`).join(", ")})`,
  "delete from local where key in ('factoryFolder', 't3:knownRepos', 'tokens:antigravityPublished') or key like 'factory:%'",
];

/** Sync features this daemon understands. Every supported node runs 12 or later, so only the later ones are gated:
 * 13 every Infisical CLI profile in the `infisical` login (logins.ts), 14 `shellVar` records (shell-vars.ts), 15 the
 * `vercel` and `gcloud` logins (logins.ts), `setupScript` on project records (t3-scripts.ts), 16 held logins: the
 * `vercel` login with its refresh token and holder, and `login` refresh requests (credentials.ts), 17 Codex sessions in
 * thread handoffs (handoff/session.ts), 18 the rest of agy's saved login in the `antigravity` login, which a Gemini
 * Enterprise sign-in needs (logins/antigravity.ts), 19 project group membership (older nodes skip groups until
 * they upgrade). Never reuse a number. */
export const NODE_PROTOCOL = 19;

/** The nodes whose daemon does not advertise `protocol` yet, the gate before writing a field or record kind they would
 * drop or stall on. A node record without one comes from a daemon older than protocols. */
export function nodesBelow(s: Store, protocol: number) {
  return s
    .list("node")
    .filter((n) => (n.protocol ?? 0) < protocol)
    .map((n) => n.id);
}

/** GitHub owner/repo names are case-insensitive: a clone of `geysier/Gey-Mono` is the stored `Geysier/gey-mono`. */
export function canonicalProject(s: Store, project: string): string {
  if (project === "*" || s.get("project", project)) return project;
  const lower = project.toLowerCase();
  return s.list("project").find((p) => p.id.toLowerCase() === lower)?.id ?? project;
}

/** Called on every MCP tool call. Read only the group keys, without loading every project's env files. */
export function projectGroups(s: Store, project: string, groups?: readonly Project[]) {
  if (!isRepository(project)) return [];
  groups ??= s.db
    .query<{ id: string }, []>(
      "select id from records where kind = 'project' and id glob 'group:*' and deleted = 0 order by id",
    )
    .all()
    .flatMap(({ id }) => s.get("project", id) ?? []);
  const assigned = groupsFor(groups, project);
  // A group can sync before a member's record. Only an explicit deletion should suppress its assignments.
  if (assigned.length && !s.has("project", project) && projectDeleted(s, project)) return [];
  return assigned;
}

export function projectDeleted(s: Store, project: string) {
  return !!s.db
    .query("select 1 from records where kind = 'project' and id = ? collate nocase and deleted = 1")
    .get(project);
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
type Settings = Stored<Data<"setting">>;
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

const recordSchema = z.object({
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

/** Keep the group id only in the envelope for sync and backups. Older readers require an id in the data,
 * so they skip the group instead of forwarding it without members. */
function groupData(data: string) {
  const { id, ...group } = JSON.parse(data);
  return group;
}

export function parseData<K extends Kind>(kind: K, key: string, input: unknown): Data<K> {
  id.parse(key);
  if (kind === "project" && isProjectGroup(key) && isRecord(input)) {
    if (!Array.isArray(input.members)) throw new Error("Missing project group members");
    input = { id: key, ...input };
  }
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

/** Only unreadable data may be skipped. A failed database write must roll back the entire sync page and cursor. */
export class InvalidRecordData extends Error {}

function storedData(r: Rec) {
  if (r.deleted) return "{}";
  try {
    return JSON.stringify(parseData(r.kind, r.id, JSON.parse(r.data)));
  } catch {
    throw new InvalidRecordData("invalid record data");
  }
}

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
    this.transaction(() => {
      const version = this.db.query<{ user_version: number }, []>("pragma user_version").get()!.user_version;
      // An agentgate refuses a store above the version it knows, so this stays 2 until older versions cannot read it.
      if (version > 2) throw new Error("database was created by a newer agentgate version");
      for (const sql of [...SCHEMA, ...RETIRED]) this.db.run(sql);
      // Earlier peer pulls could have skipped groups. The relay already re-reads on every startup.
      if (
        this.db.query("select 1 from peers where cursor > 0").get() &&
        !this.local("sync:projectGroups") &&
        (this.get("node", this.nodeId)?.protocol ?? 0) < PROJECT_GROUP_PROTOCOL
      ) {
        this.db.run("update peers set cursor = 0");
        this.setLocal("sync:projectGroups", "1");
      }
      if (!this.db.query("select 1 from local_seq").get()) this.db.run("insert into local_seq values (0)");
      if (version < 2) this.db.run("pragma user_version = 2");
    });
  }

  transaction<T>(fn: () => T): T {
    try {
      return this.db.transaction(fn).immediate();
    } catch (e) {
      // A rollback reuses sequence numbers, including those of records read inside the failed transaction.
      this.cache.clear();
      this.node = undefined;
      throw e;
    }
  }

  close() {
    this.closed = true;
    this.db.close();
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
          if (!row.deleted && row.kind === "project" && isProjectGroup(row.id)) {
            row.data = JSON.stringify(groupData(row.data));
          }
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
        if (cur && !newer(envelope, cur)) return;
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
          this.event(
            r.kind === "credential" ? "oauth" : r.kind === "login" ? r.id : "mcp",
            r.id,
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
    // Defending a rotated credential also writes a revision that peers need to pull immediately.
    if (took !== undefined) for (const topic of topicsOf(envelope.kind)) this.bump(topic);
    return took === true;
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

  /** An event for the daemon's log (a token refresh, a refused login, an MCP connect failure), as
   * `<source> <subject>: <note>`. Notes never carry secrets. */
  event(source: string, subject: string, note: string) {
    console.error(`${source}${subject ? ` ${subject}` : ""}: ${note}`);
  }
}

/** sha256 of a credential record's refresh token, if it has one. */
export function refreshHash(kind: Kind, data: unknown): string | undefined {
  const d = data as { refreshToken?: unknown; tokens?: { refresh_token?: unknown } } | null;
  const token =
    kind === "credential" || kind === "login"
      ? d?.refreshToken
      : kind === "mcpCredential"
        ? d?.tokens?.refresh_token
        : "";
  return typeof token === "string" && token ? sha256Hex(token) : undefined;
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
  if (!["credential", "mcpCredential", "login"].includes(incoming.kind) || incoming.deleted) return false;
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

const PLACEHOLDER_URL = "https://configure.invalid/mcp";
const PLACEHOLDER_COMMAND = "configure-command";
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
      ? { url: PLACEHOLDER_URL, headers: {} }
      : { command: PLACEHOLDER_COMMAND, args: [], env: {} }),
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
      const data = r.kind === "project" && isProjectGroup(r.id) ? groupData(r.data) : JSON.parse(r.data);
      // Endpoint keys and env files are secrets.
      if (!secrets && r.kind === "project") {
        delete data.remote;
        delete data.files;
      }
      return { kind: r.kind, id: r.id, data: !secrets && r.kind === "mcp" ? publicMcp(data) : data };
    });
  return { agentgate: 4, secrets, exportedAt: new Date(s.now()).toISOString(), from: s.nodeId, records };
}

/** Kinds a running setup keeps current by itself. A backup only fills in the ones missing here: its refresh tokens may
 * have been used since, and a restored copy wins on every paired machine, which would sign them all out. */
const LIVE_KINDS: Kind[] = ["credential", "mcpCredential", "refreshRequest", "login", "node", "usage", "tokens"];

/** Whether a restore leaves the record here as it is. */
function keeps(s: Store, { kind, id, data }: { kind: Kind; id: string; data: Data<Kind> }) {
  // A machine removed since the backup stays removed; an old record of it would hold back features on the others.
  if (kind === "node") return !!s.record(kind, id);
  const here = s.get(kind, id);
  if (!here) return false;
  if (LIVE_KINDS.includes(kind)) return !("needsLogin" in here && here.needsLogin);
  // An inventory (`export --no-secrets`) names servers without their address or command.
  const { url, command } = kind === "mcp" ? (data as McpInstance) : {};
  return url === PLACEHOLDER_URL || command === PLACEHOLDER_COMMAND;
}

/** Restores a backup over what is here: configuration comes from the backup, working logins stay. Returns how many
 * records it restored and how many it left alone. */
export function importBackup(s: Store, input: unknown) {
  const backup = z
    .object({
      agentgate: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
      records: z
        .array(z.object({ kind: z.string(), id, data: z.unknown() }))
        .max(100000)
        // The software factory's records and the skills it installed from its folder, which nothing updates now.
        .transform((rs) => rs.filter((r) => !isRetired(r) && !factorySkill(r)))
        .pipe(z.array(z.object({ kind: recordSchema.shape.kind, id, data: z.unknown() }))),
    })
    .parse(input);
  const records = backup.records.map((r) => ({ ...r, data: parseData(r.kind, r.id, r.data) }));
  return s.transaction(() => {
    let kept = 0;
    for (const r of records) {
      if (keeps(s, r)) {
        kept++;
      } else if (r.kind === "mcp") {
        const { oauth, ...config } = r.data as McpInstance;
        s.put("mcp", r.id, config);
        if (oauth && !s.get("mcpCredential", r.id)) {
          s.put("mcpCredential", r.id, { ...oauth, instanceId: r.id, holder: s.nodeId });
        }
      } else if (r.kind === "project") {
        // The endpoint's keys and the env files are secrets an inventory leaves out, and newer here in any other backup.
        const { remote, files } = s.get("project", r.id) ?? {};
        s.put("project", r.id, { ...(r.data as Data<"project">), ...(remote && { remote }), ...(files && { files }) });
      } else {
        s.put(r.kind, r.id, r.data);
      }
    }
    return { restored: records.length - kept, kept };
  });
}
