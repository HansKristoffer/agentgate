import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { getErrorMessage } from "hanzio";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { atomicWrite, backupOriginal, readJsonFile, readText, writeJson } from "./files.ts";
import { defineLocal } from "./local-state.ts";
import { claudeJsonIn, readClaudeLogin } from "./claude-local.ts";
import { runProcess } from "./runtime.ts";
import { CONFIG_DIR, liveOnly, LOCAL_URL, PORT, type Store } from "./store.ts";

export const CLAUDE_DIR = join(CONFIG_DIR, "claude");
export const CODEX_DIR = join(CONFIG_DIR, "codex");
export const PRIMARY_CLAUDE_DIR = join(homedir(), ".claude");
export const PRIMARY_CODEX_DIR = process.env.CODEX_HOME ?? join(homedir(), ".codex");
/** Cursor, the Cursor CLI, and T3's Cursor all read MCP servers from this file. */
const CURSOR_MCP_FILE = join(homedir(), ".cursor", "mcp.json");
/** The Antigravity CLI (agy) reads its global MCP servers, skills and rules (AGENTS.md) from this folder. */
export const ANTIGRAVITY_DIR = join(homedir(), ".gemini", "config");
const ANTIGRAVITY_MCP_FILE = join(ANTIGRAVITY_DIR, "mcp_config.json");
/** T3 Code keeps per-instance Antigravity configs under `<T3CODE_HOME>/userdata/providers/antigravity/<id>/config`. */
export const T3_ANTIGRAVITY_DIR = join(
  process.env.T3CODE_HOME || join(homedir(), ".t3"),
  "userdata",
  "providers",
  "antigravity",
);

/** Each Antigravity provider config directory managed by T3 Code on this machine. */
export function t3AntigravityDirs(dir = T3_ANTIGRAVITY_DIR): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const dirs: string[] = [];
  for (const name of entries) {
    const configDir = join(dir, name, "config");
    if (existsSync(configDir)) dirs.push(configDir);
  }
  return dirs;
}

/** Every Antigravity `mcp_config.json` target whose parent config directory exists on this machine: agy's own
 * `~/.gemini/config/mcp_config.json` plus any T3 Code Antigravity provider instances. */
function antigravityMcpFiles(dirs: AntigravityDirs): string[] {
  const files: string[] = [];
  if (existsSync(dirname(dirs.antigravity))) files.push(dirs.antigravity);
  if (dirs.t3Antigravity) {
    for (const dir of t3AntigravityDirs(dirs.t3Antigravity)) {
      const file = join(dir, "mcp_config.json");
      if (!files.includes(file)) files.push(file);
    }
  }
  return files;
}
export function selfCommand(): string[] {
  return Bun.main.startsWith("/$bunfs/") ? [stableBinary(process.execPath)] : [process.execPath, Bun.main];
}
/** npx, pnpm dlx and bunx run us from a cache they may prune, which would break every config and
 * service written from there. Copy the binary under AGENTGATE_HOME and point at that copy instead. */
export function stableBinary(path: string, dir = join(CONFIG_DIR, "bin")): string {
  // The cache folders of npx (`_npx`), pnpm dlx and bunx.
  if (!/\/(_npx|dlx)\/|\/bunx-/.test(path)) return path;
  const target = join(dir, "agentgate");
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Rename rather than overwrite: the installed service may be running the current copy.
  try {
    copyFileSync(path, temp);
    chmodSync(temp, 0o755);
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
  return target;
}
export function agentEnvironment() {
  return { AGENTGATE_HOME: CONFIG_DIR, AGENTGATE_PORT: String(PORT) };
}
const quote = (s: string) => JSON.stringify(s);

/** Carries a TOML multi-line string's delimiter across lines: returns the delimiter still open at the end of `line`. */
function multilineState(line: string, state: string): string {
  let single = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (state) {
      if (line.startsWith(state, i)) {
        state = "";
        i += 2;
      } else if (state === '"""' && char === "\\") {
        i++;
      }
    } else if (single) {
      if (single === '"' && char === "\\") i++;
      else if (char === single) single = "";
    } else {
      if (char === "#") break;
      if (char === '"' || char === "'") {
        const triple = char.repeat(3);
        if (line.startsWith(triple, i)) {
          state = triple;
          i += 2;
        } else {
          single = char;
        }
      }
    }
  }
  return state;
}

/** The config minus agentgate's tables and the top-level model_provider line. */
function withoutAgentgate(existing: string): string {
  Bun.TOML.parse(existing);
  const lines = existing.split("\n");
  const kept: string[] = [];
  let table = "";
  let multiline = "";
  for (const line of lines) {
    if (!multiline) {
      const header = line.match(/^\s*(\[\[?[^\]]+\]\]?)\s*(?:#.*)?$/);
      if (header) {
        // Parse quoted table names with the same parser that will read the resulting config.
        const shape = Bun.TOML.parse(`${header[1]}\n__agentgate_probe = 1`) as Record<string, unknown>;
        if (Object.hasOwn(shape, "model_providers") && Object.hasOwn(shape.model_providers as object, "agentgate")) {
          table = "model_providers.agentgate";
        } else if (Object.hasOwn(shape, "mcp_servers") && Object.hasOwn(shape.mcp_servers as object, "agentgate")) {
          table = "mcp_servers.agentgate";
        } else {
          table = "other";
        }
      }
    }
    const wasMultiline = !!multiline;
    // A section-looking line inside a multiline value is ordinary content.
    multiline = multilineState(line, multiline);
    if (/^(model_providers\.agentgate|mcp_servers\.agentgate)(\.|$)/.test(table)) continue;
    if (!table && !wasMultiline && /^\s*model_provider\s*=/.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n").trim();
}

/** Own just the agentgate tables and provider choice; preserve other TOML sections verbatim.
 * `primary` is the user's own ~/.codex: Codex sends its own login along, the proxy's last resort. */
export function codexConfig(existing = "", command = selfCommand(), env = agentEnvironment(), primary = false): string {
  const kept = withoutAgentgate(existing);
  const [executable, ...args] = [...command, "mcp"];
  // Only the user's own ~/.codex keeps its login as the proxy's last resort (see primaryCodex).
  const login = primary ? "requires_openai_auth = true\n" : "";
  const provider = `[model_providers.agentgate]\nname = "agentgate"\nbase_url = ${quote(`${LOCAL_URL}/codex/backend-api/codex`)}\nwire_api = "responses"\n${login}`;
  const envPairs = Object.entries(env)
    .map(([k, v]) => `${k} = ${quote(v)}`)
    .join(", ");
  const mcp = `\n[mcp_servers.agentgate]\ncommand = ${quote(executable!)}\nargs = [${args.map(quote).join(", ")}]\nenv = { ${envPairs} }\n`;
  const text = `model_provider = "agentgate"\n${kept}\n\n${provider}${mcp}`;
  Bun.TOML.parse(text);
  return text;
}
const object = z.record(z.string(), z.unknown());
/** The keys of a Claude Code or Cursor JSON config that agentgate edits; every other key is written back as it was. */
const configFile = z.looseObject({ mcpServers: object.optional(), env: object.optional() });
const json = (file: string) => {
  const parsed = configFile.safeParse(readJsonFile(file));
  if (parsed.success) return parsed.data;
  const field = parsed.error.issues[0]?.path.join(".");
  throw new Error(field ? `${file}: ${field} must be an object` : `${file}: expected a configuration object`);
};
/** What `setup --primary` replaced, so `off` can put it back. */
const undoFile = (file: string) => {
  const parsed = z.object({ hadValue: z.boolean(), value: z.string().optional() }).safeParse(readJsonFile(file));
  if (!parsed.success) throw new Error(`${file}: not an undo file agentgate wrote`);
  return parsed.data;
};
/** A config to show, not to edit: one that does not parse reads as empty. */
const readConfig = (file: string) => {
  try {
    return json(file);
  } catch {
    return {};
  }
};

/** agentgate's MCP server as Claude Code, Cursor and Antigravity store it (Claude's adds `type: "stdio"`). */
function agentgateServer() {
  const [command, ...args] = [...selfCommand(), "mcp"];
  return { command, args, env: agentEnvironment() };
}

/** Edits the `env` of a Claude Code settings.json in `dir`: `edit` changes the copy it gets and says whether it did.
 * A changed file is written after a first-run backup, without `env` once it is empty. A file that is not a
 * configuration object throws. */
export function editClaudeEnv(dir: string, edit: (env: Record<string, unknown>) => boolean) {
  const file = join(dir, "settings.json");
  const settings = json(file);
  const env = { ...settings.env };
  if (!edit(env)) return false;
  settings.env = env;
  if (!Object.keys(env).length) delete settings.env;
  backupOriginal(file);
  writeJson(file, settings);
  return true;
}

/** How many characters Claude Code keeps of a server's instructions: 4,096 unless this says otherwise, which the merged
 * instructions of every server share (`instructionsBudget` in mcp/gateway.ts). */
export const MCP_TEXT_LIMIT = "CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH";
/** Claude Code uses the one number for tool descriptions as well, and this is its default for those loaded through tool
 * search, so none of them gets shorter. */
const RAISED_TEXT_LIMIT = "16384";
/** Claude Code's version, a seam for tests; undefined when it is not installed or does not say. */
export const claudeCode = {
  async version(): Promise<string | undefined> {
    const bin = Bun.which("claude");
    const r = bin ? await runProcess([bin, "--version"], { timeoutMs: 10_000 }).catch(() => undefined) : undefined;
    return r?.ok ? r.out.match(/^\d+\.\d+\.\d+/)?.[0] : undefined;
  },
};
/** The environment that makes room for every server's instructions. An older Claude Code ignores it and keeps 4,096
 * characters whatever agentgate sends, so there it would cost the last servers all of theirs. */
async function textLimitEnv(): Promise<Record<string, string>> {
  const version = await claudeCode.version();
  const reads = !!version && version.localeCompare("2.1.280", "en", { numeric: true }) >= 0;
  return reads ? { [MCP_TEXT_LIMIT]: RAISED_TEXT_LIMIT } : {};
}

/** The token Claude Code sends when it has no login of its own; the proxy replaces it with a pool account's. */
export const PLACEHOLDER_TOKEN = "agentgate";

/** A saved identity counts unless Claude Code's credentials say the login has ended. */
const ownClaudeLogin = async (dir: string, now: number) => {
  try {
    const saved = existsSync(join(dir, ".credentials.json")) || !!json(claudeJsonIn(dir)).oauthAccount;
    return saved && (await readClaudeLogin(dir, now))?.state !== "needs-login";
  } catch {
    // An unreadable config is not a login of its own.
    return false;
  }
};

/** Claude Code needs a usable login even though the proxy replaces it. Missing or ended logins (`ownLogin` false) get
 * the placeholder; a healthy native login keeps Claude's connectors, which any auth token disables. User-configured
 * auth stays theirs. Returns whether it changed `env`. */
function proxyAuth(env: Record<string, unknown>, ownLogin: boolean) {
  const placeholder = env.ANTHROPIC_AUTH_TOKEN === PLACEHOLDER_TOKEN;
  if (env.ANTHROPIC_API_KEY || (env.ANTHROPIC_AUTH_TOKEN && !placeholder)) return false;
  if (ownLogin !== placeholder) return false;
  if (ownLogin) delete env.ANTHROPIC_AUTH_TOKEN;
  else env.ANTHROPIC_AUTH_TOKEN = PLACEHOLDER_TOKEN;
  return true;
}

export async function setup(paths = { claude: CLAUDE_DIR, codex: CODEX_DIR }): Promise<string> {
  const codexFile = join(paths.codex, "config.toml");
  const claudeFile = join(paths.claude, ".claude.json");
  const settingsFile = join(paths.claude, "settings.json");
  // Read and validate all files before changing any of them.
  const toml = codexConfig(existsSync(codexFile) ? readFileSync(codexFile, "utf8") : "");
  const cfg = json(claudeFile);
  const settings = json(settingsFile);
  cfg.mcpServers = { ...cfg.mcpServers, agentgate: { type: "stdio", ...agentgateServer() } };
  cfg.hasCompletedOnboarding = true;
  settings.env = {
    ...(await textLimitEnv()),
    ...settings.env,
    ANTHROPIC_BASE_URL: `${LOCAL_URL}/anthropic`,
    ANTHROPIC_AUTH_TOKEN: PLACEHOLDER_TOKEN,
  };
  for (const file of [codexFile, claudeFile, settingsFile]) backupOriginal(file);
  atomicWrite(codexFile, toml);
  writeJson(claudeFile, cfg);
  writeJson(settingsFile, settings);
  return `Wrote Claude and Codex configuration. Existing settings and first-run backups are preserved.\n\nIn T3 Code → Settings → Providers:\n  Claude: CLAUDE_CONFIG_DIR = ${paths.claude}\n  Codex: CODEX_HOME = ${paths.codex}\n\nKeep the daemon running (agentgate service install). Pin an account in the native app or with agentgate accounts pin <id>.`;
}

/** This machine's own coding tools, which `setup --primary` routes. */
type OwnDirs = {
  claude: string;
  codex: string;
  cursor: string;
  antigravity: string;
  /** T3 Code's Antigravity instances; tests leave it out. */
  t3Antigravity?: string;
};
type AntigravityDirs = Pick<OwnDirs, "antigravity" | "t3Antigravity">;

const OWN: OwnDirs = {
  claude: PRIMARY_CLAUDE_DIR,
  codex: PRIMARY_CODEX_DIR,
  cursor: CURSOR_MCP_FILE,
  antigravity: ANTIGRAVITY_MCP_FILE,
  t3Antigravity: T3_ANTIGRAVITY_DIR,
};

/** Node-local: the user's choice for `setup --primary` ("pending" until a new store's first service install routes). */
export const routingChoice = defineLocal("setup:routing", z.string());
/** Node-local: the user's choice for `setup --mcp`, which `keepMcp` follows. */
const mcpChoice = defineLocal("setup:mcp", z.string());
/** When `keepMcp` last put the Claude Code entry back, for `status`: `claude mcp remove agentgate` looks the same. */
export const mcpRestoredAt = defineLocal("setup:mcpRestoredAt", z.number());

const recordMcp = (s: Store, on: boolean) => {
  mcpChoice.set(s, undefined, on ? "on" : "off");
  mcpRestoredAt.set(s, undefined, undefined);
};

/** Runs each tool's step in turn. A failure says what did change, since a tool changed before it stays changed. */
async function runSteps(verb: string, steps: [name: string, step: () => Promise<string>][]) {
  const done: string[] = [];
  for (const [name, step] of steps) {
    try {
      done.push(await step());
    } catch (e) {
      const rest = steps.slice(done.length + 1).map(([n]) => n);
      throw new Error(
        [
          `Could not ${verb} ${name}: ${getErrorMessage(e)}`,
          ...(done.length ? ["Done before that:", ...done] : []),
          ...(rest.length ? [`Left ${rest.join(" and ")} unchanged.`] : []),
        ].join("\n"),
        { cause: e },
      );
    }
  }
  return done.join("\n");
}

const otherMcpSteps = (on: boolean, dirs: OwnDirs): [string, () => Promise<string>][] => [
  ["Cursor", () => cursorMcp(on, dirs.cursor)],
  ["Antigravity", () => antigravityMcp(on, dirs)],
];

/** `setup --primary [off]` on this machine: Claude Code, Codex, and the MCP servers of Cursor and Antigravity. Records the choice, so a later
 * `service install` or the daemon never undoes it, and the result on this node, so every machine's Machines view shows it. */
export async function routeHere(s: Store, on: boolean, dirs: OwnDirs = OWN) {
  try {
    const message = await runSteps(on ? "route" : "undo routing for", [
      ["Claude Code", () => primary(on, dirs.claude)],
      ["Codex", () => primaryCodex(on, dirs.codex)],
      ...otherMcpSteps(on, dirs),
    ]);
    return { node: s.nodeId, message };
  } finally {
    // The choice holds even when a step failed, so a later `service install` never routes behind the user's back.
    routingChoice.set(s, undefined, on ? "on" : "off");
    recordMcp(s, on);
    publishRouting(s);
  }
}

/** `setup --mcp [off]`: only the MCP server, in Claude Code, Cursor and Antigravity. Recorded for `keepMcp`, even when a
 * step failed. */
export async function mcpHere(s: Store, on: boolean, dirs: OwnDirs = OWN) {
  try {
    return await runSteps(on ? "add agentgate's MCP server to" : "remove agentgate's MCP server from", [
      ["Claude Code", () => mcp(on, dirs.claude)],
      ...otherMcpSteps(on, dirs),
    ]);
  } finally {
    recordMcp(s, on);
  }
}

/** `init` marks a new store "pending"; its first `service install` then routes this machine's own tools, once the
 * daemon answers, so Claude Code and Codex never point at a port nobody listens on. Stores from before, and users who
 * chose either way with `setup --primary [off]` or `--no-routing`, are left alone. */
export async function routeByDefault(s: Store, on = true, dirs: OwnDirs = OWN): Promise<string | undefined> {
  if (routingChoice.get(s) !== "pending") return;
  if (!on) {
    routingChoice.set(s, undefined, "off");
    return "Left Claude Code, Codex, Cursor and Antigravity as they were. Route them later with agentgate setup --primary.";
  }
  // routeHere records the choice even when it fails, so this runs once.
  try {
    return (await routeHere(s, true, dirs)).message;
  } catch (e) {
    return `${getErrorMessage(e)}\nFix that, then run agentgate setup --primary.`;
  }
}

const mcpEntry = z.looseObject({ command: z.unknown(), args: z.unknown(), env: object.optional() });
type McpEntry = z.infer<typeof mcpEntry> | undefined;

/** Keep this install's MCP entries working, from the daemon's routing tick. Claude Code can write ~/.claude.json back
 * from a stale copy and drop agentgate's server: put it back while the user wants it (they turned it on, or, on stores
 * from before the choice was recorded, routing is on). After the binary or port moved, point this install's entries at
 * the current ones. An entry naming another AGENTGATE_HOME belongs to another install and stays. Returns what changed. */
export async function keepMcp(s: Store, dirs: OwnDirs = OWN): Promise<string[]> {
  if (dirs === OWN) liveOnly("Keeping agentgate's MCP server in your own coding tools");
  const current = agentgateServer();
  const stale = (e: McpEntry) =>
    e?.env?.AGENTGATE_HOME === current.env.AGENTGATE_HOME &&
    (e.command !== current.command ||
      JSON.stringify(e.args) !== JSON.stringify(current.args) ||
      e.env.AGENTGATE_PORT !== current.env.AGENTGATE_PORT);
  const changed: string[] = [];
  const routed = claudeRouted(dirs.claude);
  const choice = mcpChoice.get(s);
  const wanted = () => (choice ? choice === "on" : routed);
  // Keep routed installs usable when their native login ends, and restore native auth after sign-in so connectors work.
  if (routed) {
    const ownLogin = await ownClaudeLogin(dirs.claude, s.now());
    if (editClaudeEnv(dirs.claude, (env) => proxyAuth(env, ownLogin))) {
      changed.push(`Updated agentgate's Claude proxy authentication in ${join(dirs.claude, "settings.json")}`);
    }
  }
  const claudeJson = claudeJsonIn(dirs.claude);
  // A missing file is Claude Code mid-rewrite or not set up at all; writing one from scratch would lose its state.
  if (existsSync(claudeJson)) {
    const entry = mcpEntry.safeParse(json(claudeJson).mcpServers?.agentgate).data;
    if (entry ? stale(entry) : wanted()) {
      await mcp(true, dirs.claude);
      if (!entry) mcpRestoredAt.set(s, undefined, s.now());
      changed.push(`${entry ? "Updated" : "Put back"} agentgate's MCP server in ${claudeJson}`);
    }
  }
  const codexFile = join(dirs.codex, "config.toml");
  if (existsSync(codexFile)) {
    const existing = readFileSync(codexFile, "utf8");
    const cfg = Bun.TOML.parse(existing) as { model_provider?: string; mcp_servers?: { agentgate?: McpEntry } };
    // Only while `setup --primary` routes Codex: rewriting would otherwise switch the user's provider back.
    if (cfg.model_provider === "agentgate" && stale(cfg.mcp_servers?.agentgate)) {
      atomicWrite(codexFile, codexConfig(existing, undefined, undefined, true));
      changed.push(`Updated agentgate's MCP server in ${codexFile}`);
    }
  }
  const jsonTargets: [string, string][] = [
    ["Cursor", dirs.cursor],
    ...antigravityMcpFiles(dirs).map((file): [string, string] => ["Antigravity", file]),
  ];
  for (const [name, file] of jsonTargets) {
    const entry = mcpEntry.safeParse(mcpFile(file).servers.agentgate).data;
    // A tool that arrived after `setup` (agy or a T3 Antigravity instance makes its folder on its first run), or one
    // this version added, gets the server while the user wants it.
    const missing = !entry && existsSync(dirname(file)) && wanted();
    if (stale(entry) || missing) {
      await jsonMcp(name, true, file);
      changed.push(`${entry ? "Updated" : "Added"} agentgate's MCP server in ${file}`);
    }
  }
  return changed;
}

/** Keep this node's record in step with its own config, which the CLI or a hand edit may change behind the daemon. */
export function publishRouting(s: Store) {
  const me = s.get("node", s.nodeId);
  const routing = primaryState();
  if (me && (me.routing?.claude !== routing.claude || me.routing?.codex !== routing.codex)) {
    s.put("node", s.nodeId, { ...me, routing });
  }
}

const CLAUDE_URL = `${LOCAL_URL}/anthropic`;
const claudeRouted = (dir: string) => readConfig(join(dir, "settings.json")).env?.ANTHROPIC_BASE_URL === CLAUDE_URL;
function codexRouted(dir: string) {
  try {
    const cfg = Bun.TOML.parse(readFileSync(join(dir, "config.toml"), "utf8")) as { model_provider?: string };
    return cfg.model_provider === "agentgate";
  } catch {
    return false;
  }
}

/** Whether `setup --primary` currently routes your own ~/.claude and ~/.codex through this daemon. */
export const primaryState = (dirs: Pick<OwnDirs, "claude" | "codex"> = OWN) => ({
  claude: claudeRouted(dirs.claude),
  codex: codexRouted(dirs.codex),
});

/** What this machine's own coding tools use now, however that came about (setup, keepMcp, a hand edit or an older
 * version): routing for Claude Code and Codex, and agentgate's MCP server in Claude Code, Cursor and every Antigravity
 * config. The last two are undefined on a machine without that tool. */
export function toolsState(dirs: OwnDirs = OWN) {
  const agy = antigravityMcpFiles(dirs);
  return {
    ...primaryState(dirs),
    mcp: !!readConfig(claudeJsonIn(dirs.claude)).mcpServers?.agentgate,
    cursorMcp: mcpFileEnabled(dirs.cursor),
    antigravityMcp: agy.length ? agy.every((file) => mcpFileEnabled(file)) : undefined,
  };
}

/** A tool's `mcpServers` JSON config; agy ships an empty one. */
function mcpFile(file: string): { root: Record<string, unknown>; servers: Record<string, unknown> } {
  if (!readText(file)?.trim()) return { root: {}, servers: {} };
  const root = json(file);
  return { root, servers: { ...root.mcpServers } };
}

/** Puts agentgate's MCP server into a tool's `mcpServers` JSON config, or takes it out; the other servers stay. False
 * when there was none to take out. */
function writeMcpServer(file: string, on: boolean, server: object) {
  const { root, servers } = mcpFile(file);
  if (on) servers.agentgate = server;
  else if (servers.agentgate) delete servers.agentgate;
  else return false;
  backupOriginal(file);
  writeJson(file, { ...root, mcpServers: servers });
  return true;
}

/** Whether a tool's JSON config has agentgate's MCP server; undefined when this machine has no such tool, which `jsonMcp` skips. */
function mcpFileEnabled(file: string): boolean | undefined {
  if (!existsSync(dirname(file))) return undefined;
  try {
    return !!mcpFile(file).servers.agentgate;
  } catch {
    return false;
  }
}

/** The agentgate MCP shim in Cursor's or Antigravity's config, which has no Claude-only `type`. A machine without the
 * tool's folder has no such tool and is skipped. */
async function jsonMcp(name: string, on: boolean, file: string): Promise<string> {
  if (on && !existsSync(dirname(file))) return `No ${name} at ${dirname(file)}; skipped ${name}.`;
  if (!writeMcpServer(file, on, agentgateServer())) return `No agentgate MCP server in ${file}.`;
  return on
    ? `New ${name} sessions get agentgate's MCP servers. Undo: agentgate setup --mcp off.`
    : `Removed the agentgate MCP server from ${file}.`;
}

/** Cursor, the Cursor CLI, and T3's Cursor. */
export async function cursorMcp(on: boolean, file = CURSOR_MCP_FILE) {
  if (file === CURSOR_MCP_FILE) liveOnly("Changing your own Cursor config");
  return jsonMcp("Cursor", on, file);
}

/** The Antigravity CLI (agy) and any T3 Code Antigravity provider instances on this machine. */
export async function antigravityMcp(on: boolean, dirs: AntigravityDirs = OWN): Promise<string> {
  if (dirs === OWN) liveOnly("Changing your own Antigravity config");
  const files = antigravityMcpFiles(dirs);
  if (!files.length) return jsonMcp("Antigravity", on, dirs.antigravity);
  const removed: string[] = [];
  for (const target of files) {
    const result = await jsonMcp("Antigravity", on, target);
    if (!on && result.startsWith("Removed")) removed.push(target);
  }
  if (on) return "New Antigravity sessions get agentgate's MCP servers. Undo: agentgate setup --mcp off.";
  return removed.length
    ? `Removed the agentgate MCP server from ${removed.join(", ")}.`
    : `No agentgate MCP server in ${files.join(", ")}.`;
}

/** Whether Antigravity's config has this install's MCP server, so it also gets the global skills and AGENTS.md. Another
 * install's entry, such as the live one seen from a checkout's daemon, does not count. */
export function antigravityRouted(file = ANTIGRAVITY_MCP_FILE) {
  try {
    const entry = mcpEntry.safeParse(mcpFile(file).servers.agentgate).data;
    return entry?.env?.AGENTGATE_HOME === CONFIG_DIR;
  } catch {
    return false;
  }
}

/** Just the agentgate MCP server in Claude Code's user config. Claude Desktop's Code tab loads the same file. */
export async function mcp(on: boolean, dir = PRIMARY_CLAUDE_DIR): Promise<string> {
  if (dir === PRIMARY_CLAUDE_DIR) liveOnly("Changing your own Claude Code config");
  const file = claudeJsonIn(dir);
  if (!writeMcpServer(file, on, { type: "stdio", ...agentgateServer() })) return `No agentgate MCP server in ${file}.`;
  return on
    ? `New Claude Code sessions, including Claude Desktop's Code tab, get agentgate's MCP servers. Undo: agentgate setup --mcp off.`
    : `Removed the agentgate MCP server from ${file}.`;
}

export async function primary(on: boolean, dir = PRIMARY_CLAUDE_DIR): Promise<string> {
  const file = join(dir, "settings.json");
  const undo = `${file}.agentgate-undo`;
  await mcp(on, dir);
  if (on) {
    const ownLogin = await ownClaudeLogin(dir, Date.now());
    const textLimit = await textLimitEnv();
    editClaudeEnv(dir, (env) => {
      if (!existsSync(undo)) {
        const previous = { hadValue: Object.hasOwn(env, "ANTHROPIC_BASE_URL"), value: env.ANTHROPIC_BASE_URL };
        atomicWrite(undo, JSON.stringify(previous));
      }
      env.ANTHROPIC_BASE_URL = CLAUDE_URL;
      for (const [name, value] of Object.entries(textLimit)) env[name] ??= value;
      proxyAuth(env, ownLogin);
      return true;
    });
    return `New Claude sessions in ${dir} use agentgate. Undo: agentgate setup --primary off.\nKeep the daemon running.`;
  }
  const previous = existsSync(undo) ? undoFile(undo) : { hadValue: false, value: undefined };
  const restored = editClaudeEnv(dir, (env) => {
    if (!existsSync(undo) && env.ANTHROPIC_BASE_URL !== CLAUDE_URL) return false;
    if (env.ANTHROPIC_BASE_URL === CLAUDE_URL) {
      if (previous.hadValue) env.ANTHROPIC_BASE_URL = previous.value;
      else delete env.ANTHROPIC_BASE_URL;
    }
    if (env.ANTHROPIC_AUTH_TOKEN === PLACEHOLDER_TOKEN) delete env.ANTHROPIC_AUTH_TOKEN;
    if (env[MCP_TEXT_LIMIT] === RAISED_TEXT_LIMIT) delete env[MCP_TEXT_LIMIT];
    return true;
  });
  if (!restored) return `No agentgate setup change to undo in ${file}.`;
  if (existsSync(undo)) unlinkSync(undo);
  return `Restored the previous base URL in ${file}; other settings are preserved.`;
}

const PLACEHOLDER_AUTH = JSON.stringify({ OPENAI_API_KEY: PLACEHOLDER_TOKEN }) + "\n";

/** The Codex half of `setup --primary`: point the user's own ~/.codex at the daemon, keeping its login as last resort. */
export async function primaryCodex(on: boolean, dir = PRIMARY_CODEX_DIR): Promise<string> {
  if (dir === PRIMARY_CODEX_DIR) liveOnly("Changing your own Codex config");
  const file = join(dir, "config.toml");
  const undo = `${file}.agentgate-undo`;
  const auth = join(dir, "auth.json");
  if (!existsSync(dir)) return `No Codex home at ${dir}; skipped Codex.`;
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const current = (Bun.TOML.parse(existing) as { model_provider?: string }).model_provider;
  if (on) {
    if (!existsSync(undo)) {
      atomicWrite(undo, JSON.stringify({ hadValue: current !== undefined && current !== "agentgate", value: current }));
    }
    backupOriginal(file);
    atomicWrite(file, codexConfig(existing, undefined, undefined, true));
    // Like Claude above: a server set up from scratch has no Codex login, so `codex login status` (which T3 Code
    // checks before offering Codex) says "Not logged in". The proxy swaps this placeholder key for a pool account.
    if (!existsSync(auth) && !/^\s*cli_auth_credentials_store\s*=\s*"keyring"/m.test(existing)) {
      atomicWrite(auth, PLACEHOLDER_AUTH);
    }
    return `New Codex sessions in ${dir} use agentgate. Undo: agentgate setup --primary off.`;
  }
  if (current !== "agentgate") {
    if (existsSync(undo)) unlinkSync(undo);
    return `No agentgate setup change to undo in ${file}.`;
  }
  const previous = existsSync(undo) ? undoFile(undo) : { hadValue: false, value: undefined };
  const kept = withoutAgentgate(existing);
  if (existsSync(auth) && readFileSync(auth, "utf8") === PLACEHOLDER_AUTH) unlinkSync(auth);
  const restored =
    previous.hadValue && previous.value !== undefined ? `model_provider = ${quote(previous.value)}\n` : "";
  atomicWrite(file, `${restored}${kept}\n`);
  if (existsSync(undo)) unlinkSync(undo);
  return `Restored the previous Codex provider in ${file}; other settings are preserved.`;
}
