import { z } from "zod";
import { getUniqueValues, isTruthy } from "hanzio";
import { loginIdSchema } from "./logins.ts";
import { projectIdSchema, safePath, skillFileSchema, skillIdSchema, skillRepoSchema } from "./skills.ts";
import {
  aliasesSchema,
  modelPolicySchema,
  quotaWindowSchema,
  cooldownSchema,
  failureSchema,
  quotaHealthSchema,
  modelSnapshotSchema,
  capabilitiesSchema,
  providerSchema,
  type Provider,
} from "./proxy.ts";
export * from "./skills.ts";
export * from "./logins.ts";
export * from "./proxy.ts";
export * from "./handoff.ts";
export * from "./health.ts";

export const API_VERSION = 5;
export const accountSchema = z.object({
  id: z.string(),
  provider: providerSchema,
  label: z.string(),
  email: z.string().optional(),
  plan: z.string().optional(),
  enabled: z.boolean().default(true),
  priority: z.number().finite().default(0),
  pinned: z.boolean().optional(),
  policy: modelPolicySchema.optional(),
});
/** An unpadded base64url string that encodes `bytes` bytes, such as a key or a secret. */
const b64url = (bytes: number) =>
  z
    .string()
    .length(Math.ceil((bytes * 4) / 3))
    .regex(/^[A-Za-z0-9_-]+$/);
const remoteSchema = z.object({
  /** Names the relay endpoint: `/mcp/<key>`. */
  key: b64url(16),
  /** What the client sends as `Authorization: Bearer <secret>`. */
  secret: b64url(32),
  /** What the serving node authenticates to the relay with. */
  token: b64url(32),
  enabled: z.boolean(),
  servedBy: z.string().min(1).max(512),
  /** Relay base URL, fixed when the endpoint is created. */
  relay: z.string().url().max(2000),
});
/** A file a repository keeps out of Git, such as `.env.local`, as it travels between machines on the project record
 * (docs/internals/checkout-files.md). A removed file stays as `deleted`, so an offline machine cannot bring it back. */
export const checkoutFileSchema = z.object({
  path: skillFileSchema.shape.path,
  data: skillFileSchema.shape.data.optional(),
  updatedAt: z.string().datetime(),
  deleted: z.literal(true).optional(),
});
export type CheckoutFile = z.infer<typeof checkoutFileSchema>;
const checkoutPath = z.string().max(512).refine(safePath, "unsafe checkout file path");
/** The longest global AGENTS.md, in characters: Claude Code already warns about a CLAUDE.md far shorter. */
export const MAX_AGENTS_MD = 256 * 1024;
export const projectSchema = z.object({
  id: z.string().min(1),
  mcp: z.record(z.string(), z.string()).default({}),
  /** Skill ids linked into this repo's checkouts; on `*`, linked for every session. */
  skills: z
    .array(skillIdSchema)
    .max(5000)
    .default([])
    .transform((ids) => getUniqueValues(ids)),
  /** GitHub repositories whose skills the daemon keeps installed and linked here. Older daemons drop this field. */
  skillRepos: z
    .array(skillRepoSchema)
    .max(100)
    .default([])
    .transform((urls) => getUniqueValues(urls)),
  inheritDefaults: z.boolean().default(true),
  /** Virtual projects only: the public endpoint on the relay. Secrets never leave the daemon in API responses. */
  remote: remoteSchema.optional(),
  seenAt: z.number().int().nonnegative().optional(),
  seenOn: z.string().optional(),
  /** A T3 Code project for this repo exists on some node, under this title; set once by T3 project sync. Older daemons
   * drop this field when they save the project; the node that has it in T3 sets it again. */
  t3Title: z.string().max(500).optional(),
  /** The repository's file store (gitignored files), synced to every machine. Written only once every node runs node
   * protocol 6, since older daemons drop it when they save the project. */
  files: z
    .array(checkoutFileSchema)
    .max(1000)
    .refine((fs) => new Set(fs.map((f) => f.path)).size === fs.length, "duplicate checkout file path")
    .optional(),
  /** Paths `agentgate project files add` keeps in the file store, for repositories without buncargo. */
  fileList: z.array(checkoutPath).max(200).optional(),
  /** Global defaults only: the AGENTS.md every Claude Code and Codex session reads, on every machine (skill-links.ts).
   * Written only once every node runs node protocol 11, since older daemons drop it when they save the project. */
  agentsMd: z.string().max(MAX_AGENTS_MD).optional(),
  /** The command T3 Code runs in each new worktree of this repository, on every machine (t3-scripts.ts). Written only
   * once every node runs node protocol 15, since older daemons drop it when they save the project. */
  setupScript: z.string().min(1).max(4096).optional(),
});
/** A virtual project's endpoint as the API shows it: no key material, plus the serving node's live state. */
const remoteSummarySchema = z.object({
  enabled: z.boolean(),
  servedBy: z.string(),
  url: z.string(),
  /** Known only on the serving node. */
  connected: z.boolean().optional(),
  /** The relay has not acknowledged the current secret yet. */
  updating: z.boolean().optional(),
  error: z.string().optional(),
  /** Servers that could not be reached on the serving node at the last request. */
  failedAliases: z.array(z.string()).optional(),
  lastCall: z.number().optional(),
});
export type RemoteSummary = z.infer<typeof remoteSummarySchema>;
/** File contents are secrets: the API shows only which files there are. */
const publicProjectSchema = projectSchema.extend({
  remote: remoteSummarySchema.optional(),
  files: z.array(z.object({ path: z.string(), updatedAt: z.string() })).optional(),
  /** `PUT /projects` takes it back, so a form opened before another machine's change cannot save over it. */
  revision: z.string().optional(),
});
export type PublicProject = z.infer<typeof publicProjectSchema>;
/** Where a server or skill is used: the whole set, or only what a "Use in" dialog changed, which leaves alone a project
 * another machine added or removed after the dialog opened. */
export const projectChangeSchema = z.union([
  z.object({ projects: z.array(projectIdSchema).max(5000) }).strict(),
  z.object({ add: z.array(projectIdSchema).max(5000), remove: z.array(projectIdSchema).max(5000) }).strict(),
]);
export type ProjectChange = z.infer<typeof projectChangeSchema>;
/** What the app fetches, one topic each, so a change refetches only what moved. */
export const TOPICS = ["status", "desktop", "threads", "activity"] as const;
export type Topic = (typeof TOPICS)[number];
/** GET /api/changes: answers once the token differs from `after`, or after `wait` seconds (at most 25). */
export const changesSchema = z.object({
  token: z.string(),
  // Each topic's counter. Absent from older daemons: treat every topic as changed. A newer daemon may send topics
  // this build does not know; keep them, ignore them.
  versions: z.record(z.string(), z.number()).optional(),
});
export const nodeSchema = z.object({
  id: z.string(),
  url: z.string().optional(),
  alwaysOn: z.boolean().default(false),
  /** Sync features this node's daemon understands; 2 = remote MCP endpoints. Absent on older daemons. */
  protocol: z.number().int().optional(),
  /** The agentgate release this node's daemon last started as. Absent on older daemons. */
  version: z.string().max(64).optional(),
  /** Whether this node's own ~/.claude and ~/.codex use agentgate (setup --primary). Absent on older daemons. */
  routing: z.object({ claude: z.boolean(), codex: z.boolean() }).optional(),
  /** Shared logins that do not work on this node, by login id, and why. Written only by that node. */
  loginProblems: z.record(z.string(), z.string().max(1000)).optional(),
  /** Whether this node's agentgate is connected to its T3 Code. Absent when the node has no T3 Code, or on older
   * daemons. Written only by that node (publishT3). */
  t3: z.boolean().optional(),
});
/** Nodes running an older agentgate than the newest one among them. A node that reports no version predates
 * version reporting, so it is older too once any node reports one. */
export function outdatedNodes<T extends { id: string; version?: string }>(nodes: T[]): T[] {
  const compare = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
  const newest = nodes
    .map((n) => n.version)
    .filter(isTruthy)
    .sort(compare)
    .at(-1);
  return newest ? nodes.filter((n) => !n.version || compare(n.version, newest) < 0) : [];
}
export const settingsSchema = z.object({
  threshold: z.number().min(1).max(100).default(98),
  whenExhausted: z.enum(["fail", "wait"]).default("fail"),
  retryLimit: z.number().int().min(0).max(10).default(3),
  logRetention: z.number().int().min(100).max(100000).default(5000),
  logRetentionBytes: z
    .number()
    .int()
    .min(65536)
    .max(256 * 1024 * 1024)
    .default(16 * 1024 * 1024),
  strategy: z.enum(["automatic", "priority", "round-robin"]).default("automatic"),
  sessionAffinity: z.boolean().default(false),
  affinityTtlMs: z.number().int().min(1000).max(86400000).default(1800000),
  maxAccounts: z.number().int().min(1).max(1000).default(100),
  bootstrapTimeoutMs: z.number().int().min(1000).max(900000).default(660000),
  aliases: aliasesSchema.default([]),
  codexQuotaPolling: z.boolean().default(false),
  /** Every node with T3 Code connected adds the GitHub projects the others' T3 Code has. */
  t3ProjectSync: z.boolean().default(false),
  /** A thread that comes back to a machine gets the messages it had elsewhere written into T3 Code's own database. */
  t3HandoffHistory: z.boolean().default(true),
});
/** Remove defaults before making patches optional: omission must never reset a field. */
export const accountPatchSchema = z
  .object({
    label: accountSchema.shape.label.optional(),
    enabled: accountSchema.shape.enabled.removeDefault().optional(),
    priority: accountSchema.shape.priority.removeDefault().optional(),
    pinned: accountSchema.shape.pinned,
    policy: accountSchema.shape.policy,
  })
  .strict();
export const settingsPatchSchema = z
  .object({
    threshold: settingsSchema.shape.threshold.removeDefault().optional(),
    whenExhausted: settingsSchema.shape.whenExhausted.removeDefault().optional(),
    retryLimit: settingsSchema.shape.retryLimit.removeDefault().optional(),
    logRetention: settingsSchema.shape.logRetention.removeDefault().optional(),
    logRetentionBytes: settingsSchema.shape.logRetentionBytes.removeDefault().optional(),
    strategy: settingsSchema.shape.strategy.removeDefault().optional(),
    sessionAffinity: settingsSchema.shape.sessionAffinity.removeDefault().optional(),
    affinityTtlMs: settingsSchema.shape.affinityTtlMs.removeDefault().optional(),
    maxAccounts: settingsSchema.shape.maxAccounts.removeDefault().optional(),
    bootstrapTimeoutMs: settingsSchema.shape.bootstrapTimeoutMs.removeDefault().optional(),
    aliases: settingsSchema.shape.aliases.removeDefault().optional(),
    codexQuotaPolling: settingsSchema.shape.codexQuotaPolling.removeDefault().optional(),
    t3ProjectSync: settingsSchema.shape.t3ProjectSync.removeDefault().optional(),
    t3HandoffHistory: settingsSchema.shape.t3HandoffHistory.removeDefault().optional(),
  })
  .strict();
export type Account = z.infer<typeof accountSchema>;
export type Project = z.infer<typeof projectSchema>;
export type Settings = z.infer<typeof settingsSchema>;
/** Saved settings plus the revision produced by the same transaction. */
export type SettingsUpdateResult = Settings & { revision: string };
/** What an account can do right now. The daemon derives it once (`accountStatus` in llm/pool.ts) so every surface labels
 * an account the same way. Login problems come first, then the user's choice, then quota. */
const accountStateSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ready") }),
  z.object({ kind: z.literal("needs-login") }),
  /** This machine's copy expired; the machine holding the login refreshes it and sync brings it here. */
  z.object({ kind: z.literal("waiting-for-holder"), holder: z.string() }),
  z.object({ kind: z.literal("refresh-failed") }),
  /** Expired, and this machine holds the login, so it refreshes on the next request. */
  z.object({ kind: z.literal("refreshing") }),
  z.object({ kind: z.literal("disabled") }),
  z.object({ kind: z.literal("exhausted"), until: z.number().optional() }),
  /** Benched as a whole after an upstream rejection, until `until`. */
  z.object({ kind: z.literal("cooling"), until: z.number(), reason: failureSchema }),
]);
export type AccountState = z.infer<typeof accountStateSchema>;
/** Where an account's usage was last read: a model response's headers, a usage poll, or `accounts exhaust`. */
export const usageSourceSchema = z.enum(["headers", "poll", "manual"]);
export const accountStatusSchema = z.object({
  account: accountSchema,
  windows: z.array(quotaWindowSchema),
  revision: z.string().optional(),
  quotaState: z.enum(["unknown", "stale", "fresh"]).optional(),
  quotaHealth: quotaHealthSchema.optional(),
  cooldowns: z.array(cooldownSchema).optional(),
  models: modelSnapshotSchema.optional(),
  modelError: z.string().optional(),
  active: z.boolean(),
  exhausted: z.boolean(),
  needsLogin: z.boolean(),
  expired: z.boolean(),
  exhaustedUntil: z.number().optional(),
  observedAt: z.number().optional(),
  observedBy: z.string().optional(),
  observationSource: usageSourceSchema.optional(),
  holder: z.string().optional(),
  /** This machine's copy has expired, and the machine holding the login refreshes it; nothing to sign in to. */
  waitingFor: z.string().optional(),
  expiresAt: z.number().optional(),
  refreshError: z.string().optional(),
  /** Absent from older daemons, and a kind this version does not know reads as absent too. Read it through
   * `accountState` (attention.ts), which falls back to the flags above. */
  state: accountStateSchema.optional().catch(undefined),
});
export type AccountStatus = z.infer<typeof accountStatusSchema>;
const serverSummarySchema = z.object({
  id: z.string(),
  /** The name the user gave it; `id` is its slug and tool prefix. */
  label: z.string().optional(),
  template: z.string(),
  transport: z.enum(["http", "stdio"]),
  mode: z.enum(["shared", "perSession"]),
  endpoint: z.string(),
  loggedIn: z.boolean(),
  needsLogin: z.boolean(),
  /** It signs in with the shared gcloud login (Google's servers), not its own MCP login. */
  gcloud: z.boolean().optional(),
  /** Whether this node reached it when it last connected (Test or a session); absent until then. */
  available: z.boolean().optional(),
  checkedAt: z.number().optional(),
  refreshError: z.string().optional(),
});
export type ServerSummary = z.infer<typeof serverSummarySchema>;
const skillSummarySchema = z.object({
  id: skillIdSchema,
  description: z.string(),
  /** What `npx skills add` was given; absent for skills written by hand. */
  source: z.string().optional(),
  hash: z.string().optional(),
  contentHash: z.string().optional(),
  updatedAt: z.number(),
  size: z.number().int().nonnegative(),
});
export type SkillSummary = z.infer<typeof skillSummarySchema>;
/** A skill found by `npx skills add`, not yet installed. */
export interface SkillPreview {
  id: string;
  description: string;
  files: number;
  size: number;
  hash?: string;
  /** The skills.sh audit, e.g. `{ gen: "low", socket: "0 alerts", details: url }`. */
  security?: Record<string, string>;
  installed: boolean;
  conflict?: string;
}
export interface SkillPreviewResponse {
  token: string;
  skills: SkillPreview[];
}
/** A connected GitHub repository; `projects` are where its skills are linked when they first appear. */
const skillRepoSummarySchema = z.object({
  url: z.string(),
  projects: z.array(z.string()),
  skills: z.array(z.string()),
  commit: z.string().optional(),
  syncedAt: z.number().optional(),
  error: z.string().optional(),
  /** Skills in the repository that could not be installed, with the reason. */
  skipped: z.array(z.string()),
  /** The skipped skills another source has the name of; `skills repo use` replaces that skill with this one. */
  conflicts: z.array(z.string()).default([]),
});
export type SkillRepoSummary = z.infer<typeof skillRepoSummarySchema>;
const skillHealthSchema = z.object({
  attemptedAt: z.number().optional(),
  succeededAt: z.number().optional(),
  errors: z.array(z.object({ path: z.string(), message: z.string() })),
});
export type SkillHealth = z.infer<typeof skillHealthSchema>;
export interface SkillSearchResult {
  source: string;
  skill: string;
  installs: number;
}
export interface Preset {
  id: string;
  label: string;
  url?: string;
  command?: string;
  args?: string[];
  note?: string;
  /** A heading the app lists the preset under. */
  group?: string;
}
const sharedLoginSchema = z.object({
  id: loginIdSchema,
  account: z.string(),
  /** Infisical: every shared CLI profile, the default first, and why it does not work on this machine. */
  profiles: z
    .array(
      z.object({
        name: z.string(),
        email: z.string().optional(),
        organization: z.string().optional(),
        problem: z.string().optional(),
      }),
    )
    .optional(),
  /** Infisical: the profile each repository's checkouts use on every machine, by project id. */
  repos: z.record(z.string(), z.string()).optional(),
  /** A held login (LOGIN_KINDS `held`): the machine that refreshes it for every machine. */
  holder: z.string().optional(),
  from: z.string(),
  signedIn: z.boolean(),
  error: z.string().optional(),
  /** Machines, this one included, where the login is in place but does not work, e.g. an expired Infisical session. */
  problems: z.array(z.object({ node: z.string(), problem: z.string() })).default([]),
});
export type SharedLogin = z.infer<typeof sharedLoginSchema>;
/** A shell variable's name: what POSIX shells accept, which every machine exports. */
export const SHELL_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Shell variables shared with every machine (names only), and how this node's shells read them. */
export const shellVarsSchema = z.object({
  vars: z.array(z.object({ name: z.string(), from: z.string(), updatedAt: z.number() })),
  setup: z.object({
    /** The file of `export` lines this node keeps up to date. */
    file: z.string(),
    /** The shell startup files that should load it, and whether each does. */
    hooks: z.array(z.object({ path: z.string(), on: z.boolean() })),
    /** Linux: whether user services, T3 Code's agent sessions among them, get BASH_ENV pointing at the file; `taken`
     * when the user set BASH_ENV to something else. Absent where it does not apply. */
    bashEnv: z.enum(["on", "off", "taken"]).optional(),
    /** Linux: user services that started before BASH_ENV was set, so the agent sessions they start miss the variables
     * until they restart. */
    restart: z.array(z.string()).optional(),
    /** The user took the hooks out on this node, so its daemon no longer puts them in by itself. */
    off: z.boolean().optional(),
  }),
});
export type ShellVars = z.infer<typeof shellVarsSchema>;
/** An update this node started on another one (or itself), until that node runs the new release. */
export const nodeUpdateSchema = z.object({
  /** `installed`: the node has the release but its service does not run that binary; restart agentgate there. */
  state: z.enum(["installing", "restarting", "installed", "failed"]),
  version: z.string().optional(),
  error: z.string().optional(),
  since: z.number(),
});
export type NodeUpdate = z.infer<typeof nodeUpdateSchema>;
const relayStatusSchema = z.object({
  url: z.string(),
  hosted: z.boolean(),
  generation: z.string().optional(),
  cursor: z.number(),
  pushed: z.number(),
  reconciling: z.boolean(),
  rotating: z.boolean(),
  /** When the daemon finished a rotation nobody saw the join command for; `pair --relay` shows it and clears this. */
  rotatedAt: z.number().optional(),
  cleanupPending: z.boolean(),
  pushError: z.string().optional(),
  pullError: z.string().optional(),
  /** Entries that could not be decrypted or validated since the last full read. */
  skipped: z.number().optional(),
});
export interface LoginStart {
  state: string;
  url: string;
  provider: Provider;
}
export interface ToolPreview {
  name: string;
  description?: string;
  error?: string;
  /** Characters of the definition an agent loads to call the tool: its name, description and input schema. */
  chars?: number;
}
/**
 * A tool definition past this many characters (about 2,000 tokens) is flagged in previews. Claude Code, Codex, Cursor
 * and Antigravity show the agent tool names and load a tool's whole definition when it wants to call the tool.
 */
export const LARGE_TOOL_DEFINITION = 8_000;
/** A definition size for people: 1.2 KB, 42 KB. */
export const definitionSize = (chars: number) =>
  `${chars < 10_000 ? (chars / 1000).toFixed(1) : Math.round(chars / 1000)} KB`;
export interface Connection {
  url: string;
  token?: string;
}

/** A Claude Desktop login saved on this Mac (never synced). */
export interface DesktopLogin {
  accountUuid: string;
  /** The pool account with the same Claude account, when there is one. */
  accountId?: string;
  label?: string;
  email?: string;
  capturedAt: number;
  sessionExpiresAt?: number;
  expired: boolean;
  /** Set when this login cannot be used, e.g. after a Desktop update changed its storage. */
  problem?: string;
}
/** How Claude Desktop uses Claude: its own sign-in, agentgate's pool (gateway mode), or another gateway. */
export type DesktopMode = "signed-in" | "pool" | "other-gateway";
export interface DesktopStatus {
  /** macOS with Claude.app installed. */
  available: boolean;
  version?: string;
  running: boolean;
  mode: DesktopMode;
  /** The account Desktop is signed in to now (signed-in mode). */
  current?: { accountUuid: string; accountId?: string; label?: string; email?: string; saved: boolean };
  /** Desktop was signed in through agentgate and is now signed out, e.g. after Log out in Desktop. */
  signedOut: boolean;
  logins: DesktopLogin[];
  /** An "add account" is waiting for the user to sign in in Desktop. */
  pendingAdd?: { since: number; expected?: string };
  /** The last "add account" asked for `expected` but Desktop was signed in to another account (which was saved anyway). */
  addMismatch?: { expected: string; accountUuid: string; accountId?: string; label?: string; email?: string };
  /** Claude Code's ~/.claude/settings.json uses the pool (setup --primary). */
  routing: boolean;
  /** ~/.claude.json has the agentgate MCP server (setup --mcp or --primary). */
  mcp: boolean;
  /** ~/.cursor/mcp.json has the agentgate MCP server (setup --mcp or --primary). Absent when the machine has no Cursor. */
  cursorMcp?: boolean;
  /** ~/.gemini/config/mcp_config.json has it. Absent when the machine has no Antigravity CLI. */
  antigravityMcp?: boolean;
}
export const localClaudeLoginSchema = z.object({
  email: z.string().optional(),
  state: z.enum(["needs-login", "signing-in"]),
  error: z.string().optional(),
});
export type LocalClaudeLogin = z.infer<typeof localClaudeLoginSchema>;

/** What `/status` returns. The app validates a remote daemon's answer with it and keeps only the fields named here. */
export const statusSchema = z.object({
  apiVersion: z.literal(API_VERSION),
  node: z.string(),
  accounts: z.array(accountStatusSchema),
  /** Claude Code's own login on this node, separate from every pooled credential. Absent when no problem is known. */
  localClaudeLogin: localClaudeLoginSchema.optional(),
  /** Claude Code / Codex logins on the daemon's machine that are not in the pool yet. Identity only, no tokens. */
  detected: z.array(
    z.object({ provider: providerSchema, email: z.string(), plan: z.string().optional(), source: z.string() }),
  ),
  servers: z.array(serverSummarySchema),
  projects: z.array(publicProjectSchema),
  skills: z.array(skillSummarySchema),
  /** Skill links this node skipped because something else already uses the name. */
  skillConflicts: z.array(z.string()),
  /** Clashes the user settled by keeping what was there; Agentgate's copy isn't linked at these paths. */
  skillKept: z.array(z.string()).default([]),
  /** Where this node keeps the global AGENTS.md; edits saved there sync to every machine. Absent on older daemons. */
  agentsMdPath: z.string().optional(),
  skillRepos: z.array(skillRepoSummarySchema).default([]),
  skillHealth: skillHealthSchema,
  /** Why a project's env files are not syncing from this node, by project id (checkout-files.ts). */
  fileErrors: z.record(z.string(), z.string()).default({}),
  /** Local checkouts that receive project skills on this node, with the skills the repository itself contains. */
  checkouts: z.array(
    z.object({ path: z.string(), project: z.string(), skills: z.array(z.string()), mirror: z.boolean() }),
  ),
  nodes: z.array(
    nodeSchema.extend({
      lastSeen: z.number(),
      online: z.boolean(),
      syncError: z.string().optional(),
      /** Observed paths to this node; not proof of membership. */
      via: z.array(z.enum(["tailnet", "relay"])).optional(),
      update: nodeUpdateSchema.optional(),
    }),
  ),
  relay: relayStatusSchema.optional(),
  unknownQuota: z.record(z.string(), z.string().optional()),
  settings: settingsSchema,
  settingsRevision: z.string().optional(),
  daemon: z
    .object({
      version: z.string(),
      build: z.string(),
      providers: z.object({ claude: capabilitiesSchema, codex: capabilitiesSchema, cursor: capabilitiesSchema }),
      /** How late the daemon's event loop ran over the last minute (lag.ts). An older daemon leaves it out. */
      lag: z.object({ worstMs: z.number(), p99Ms: z.number() }).optional(),
    })
    .optional(),
  /** GitHub and Infisical CLI logins shared with every machine, and whether this one is signed in. No tokens. */
  logins: z.array(sharedLoginSchema).default([]),
  /** Absent on daemons from before shell variables. */
  shellVars: shellVarsSchema.optional(),
});
export type Status = z.infer<typeof statusSchema>;
