import {
  Client,
  ProtocolError,
  ReadBuffer,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  serializeMessage,
  type CallToolRequest,
  type CallToolResult,
  type Implementation,
  type JSONRPCMessage,
  type RequestOptions,
  type Tool,
  type Transport,
} from "@modelcontextprotocol/client";
import { spawn, type ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { Server, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { anySignal, exponentialBackoff, getErrorMessage, isTruthy } from "hanzio";
import { isProjectGroup, isVirtual, projectIdSchema, projectServers } from "@agentgate/protocol";
import { REMOTE_LIMITS, rpcError } from "@agentgate/protocol/remote";
import { z } from "zod";
import { NeedsLogin } from "../credentials.ts";
import { revision } from "../configuration.ts";
import { defineLocal } from "../local-state.ts";
import { infisicalMcpEnv } from "../logins.ts";
import { killGroup, sha256Hex, sleep, Unavailable } from "../runtime.ts";
import { MCP_TEXT_LIMIT } from "../setup.ts";
import { canonicalProject, projectGroups, type McpInstance, type Store } from "../store.ts";
import { gcloudFetch, signsInWithGcloud, usesGcloud } from "./google.ts";
import { CALL_LIMIT, authenticatedFetch, mcpFetch } from "./oauth.ts";
import { SessionServers, type Place } from "./session-servers.ts";
import { skillsSource } from "./skills.ts";
import { resolve } from "./templates.ts";

export const VERSION = "0.1.0";
/** The tool prefix of agentgate's own tools in local sessions (thread handoff); reserved in project mappings. */
export const BUILTIN_ALIAS = "agentgate";
// A shared connection nobody has used for ten minutes is closed; the next call reconnects.
const IDLE_CLOSE = 10 * 60_000;
const MAX_TOOL_NAME = 64; // Codex's limit

/** Antigravity counts its own prefix in the 64 characters and rejects names containing dots. */
export function toolName(alias: string, tool: string, client?: string): string {
  const full = alias ? `${alias}__${tool}` : tool;
  const agy = client === "antigravity-client";
  const limit = agy ? MAX_TOOL_NAME - "mcp_agentgate_".length : MAX_TOOL_NAME;
  const name = agy ? full.replace(/[^a-zA-Z0-9_-]/g, "_") : full;
  if (name === full && name.length <= limit) return name;
  const hash = new Bun.CryptoHasher("sha1").update(full).digest("hex").slice(0, 4);
  return `${name.slice(0, limit - 5)}_${hash}`;
}

/** alias → instance id for a repo: its own prefixes override its groups, which override global defaults. */
export function aliasesFor(s: Store, project: string): Record<string, string> {
  const p = project !== "*" ? s.get("project", canonicalProject(s, project)) : undefined;
  if (isVirtual(project) || isProjectGroup(project)) return { ...p?.mcp };
  const defaults = !p || p.inheritDefaults ? (s.get("project", "*")?.mcp ?? {}) : {};
  return { ...defaults, ...projectServers(p, projectGroups(s, p?.id ?? project)) };
}

/** The servers that a session in `project` has to itself, by alias. */
export function sessionServersFor(s: Store, project: string): Map<string, McpInstance> {
  const mapped = Object.entries(aliasesFor(s, project)).map(([alias, id]) => [alias, s.get("mcp", id)] as const);
  return new Map(mapped.flatMap(([alias, inst]) => (inst?.mode === "perSession" ? [[alias, inst]] : [])));
}

/** Whether this node last reached the server, from Test or a gateway connection. Node-local: a local command or a
 * network path can work on one machine and not another. Holds no error text, so it can never carry a secret. */
const health = defineLocal(
  "mcpHealth:",
  z.object({ ok: z.boolean(), needsLogin: z.boolean().optional(), at: z.number(), binding: z.string().optional() }),
);
// A sign-in can change permissions and the tool list. Renewing the same login leaves both alone.
function loginKey(s: Store, inst: McpInstance) {
  if (inst.template === "infisical") return revision(s, "login", "infisical-identity");
  if (usesGcloud(inst)) return revision(s, "login", "gcloud");
  const c = s.get("mcpCredential", inst.id);
  return c?.tokens ? [c.loginId, !!c.needsLogin] : false;
}

function binding(s: Store, id: string) {
  const inst = s.get("mcp", id);
  return inst && connectionKey(inst, loginKey(s, inst));
}

export function serverHealth(s: Store, id: string) {
  const saved = health.get(s, id);
  if (!saved) return;
  const { binding: checked, ...result } = saved;
  return checked === undefined || checked === binding(s, id) ? result : undefined;
}
/** Every check moves `at`; only a change of outcome is news for the app. */
export function recordHealth(s: Store, id: string, outcome: { ok: boolean; needsLogin?: boolean } | undefined) {
  const before = serverHealth(s, id);
  health.set(s, id, outcome && { ...outcome, at: s.now(), binding: binding(s, id) });
  if (before?.ok !== outcome?.ok || before?.needsLogin !== outcome?.needsLogin) s.bump("status");
}

/** A changed gcloud login may fix the Google servers it signs in to. Forgets that they needed a login, which
 * `maintain` never retries, so sessions connect to them again; true when there was one. */
export function gcloudLoginChanged(s: Store) {
  const stale = s.list("mcp").filter((inst) => usesGcloud(inst) && serverHealth(s, inst.id)?.needsLogin);
  for (const inst of stale) recordHealth(s, inst.id, undefined);
  return stale.length > 0;
}

/**
 * Why a connect failed. Only `auth` asks for a login, and only a typed signal sets it: the OAuth flow's `NeedsLogin`
 * or a 401/403 from an HTTP transport. A server's own text, such as a stdio server printing "Unauthorized", never does.
 */
type ConnectFailure = "auth" | "unreachable" | "failed";

/** A failed connect. Its message is capped, has no HTTP body, and is redacted (`secretValues`), so it may be logged
 * and shown to a local agent. */
class ConnectError extends Error {
  constructor(
    readonly kind: ConnectFailure,
    message: string,
  ) {
    super(message);
  }
}

/** The error and its causes: the SDK wraps a failed version probe's error, which holds the signal. */
function causes(e: unknown): unknown[] {
  const chain = [e];
  // Five levels is enough for the SDK's wrapping, and it also ends a cause chain that loops.
  for (let c = e; c instanceof Error && c.cause !== undefined && chain.length < 5; c = c.cause) chain.push(c.cause);
  return chain;
}

function failureKind(e: unknown): ConnectFailure {
  if (e instanceof ConnectError) return e.kind;
  for (const c of causes(e)) {
    if (c instanceof NeedsLogin) return "auth";
    if (c instanceof SdkHttpError) return c.status === 401 || c.status === 403 ? "auth" : "failed";
    if (c instanceof Unavailable || (c instanceof SdkError && c.code === SdkErrorCode.RequestTimeout))
      return "unreachable";
  }
  return "failed";
}

/** A connect error that a login would fix. */
export const needsLogin = (e: unknown) => failureKind(e) === "auth";

/** The instance resolved for connecting: templates filled in, and Infisical's login for its template. */
function resolved(inst: McpInstance, s?: Store) {
  const r = resolve(inst);
  if (inst.template === "infisical" && s) r.env = { ...infisicalMcpEnv(s), ...r.env };
  return r;
}

/** Values an error's text must not show: the env of the daemon and of the session (`env`), and the server's env, headers,
 * secrets, arguments, URL and OAuth tokens. */
function secretValues(inst: McpInstance, s?: Store, env?: Record<string, string>): string[] {
  const r = resolved(inst, s);
  const credential = s?.get("mcpCredential", inst.id);
  const url = r.url ? URL.parse(r.url) : null;
  return [
    ...Object.values({ ...process.env, ...r.env, ...r.headers, ...inst.secrets }),
    ...Object.values(env ?? {}),
    ...r.args,
    ...(url ? [r.url, url.username, url.password, ...url.searchParams.values()] : []),
    credential?.tokens?.access_token,
    credential?.tokens?.refresh_token,
    credential?.client?.client_secret,
  ]
    .filter((v): v is string => !!v && v.length >= 4)
    .sort((a, b) => b.length - a.length);
}

const redact = (text: string, secrets: string[]) => secrets.reduce((t, v) => t.replaceAll(v, "[redacted]"), text);

/** An error's text for a log line: an HTTP status instead of the response body, redacted and capped. */
const errorText = (e: unknown, secrets: string[]) =>
  redact(e instanceof SdkHttpError ? `HTTP ${e.status}` : getErrorMessage(e), secrets).slice(0, 300);

/** Connect to an instance, whose command runs in `place` or else as the daemon does. With a store, record the outcome as
 * its health and use the instance's OAuth login (refreshing it when needed). Fails with a `ConnectError`. */
export async function connect(inst: McpInstance, place?: Place, s?: Store): Promise<Client> {
  const started = s && binding(s, inst.id);
  try {
    const client = await open(inst, place, s);
    if (s && started === binding(s, inst.id)) recordHealth(s, inst.id, { ok: true });
    return client;
  } catch (e) {
    if (s && started === binding(s, inst.id)) recordHealth(s, inst.id, { ok: false, needsLogin: needsLogin(e) });
    throw e;
  }
}

/**
 * The SDK's stdio transport, except that the server starts in its own process group: closing it also stops what the
 * server started (npx runs node, uvx runs python), which would otherwise outlive the session and the daemon.
 */
export class StdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly stderr = new PassThrough();
  private child?: ChildProcess;
  private buffer = new ReadBuffer();

  constructor(
    private command: string,
    private args: string[],
    private env: NodeJS.ProcessEnv,
    private cwd?: string,
  ) {}

  /** Asks the whole group to end now, before `close` has waited for it to. */
  terminate() {
    try {
      if (this.child?.pid) process.kill(-this.child.pid, "SIGTERM");
    } catch {
      // already exited
    }
  }

  start() {
    return new Promise<void>((resolve, reject) => {
      const child = spawn(this.command, this.args, { env: this.env, cwd: this.cwd, detached: true });
      this.child = child;
      child.once("error", (e) => {
        reject(e);
        this.onerror?.(e);
      });
      child.once("spawn", resolve);
      child.once("close", () => {
        if (this.child === child) this.child = undefined;
        this.onclose?.();
      });
      child.stdout.on("data", (chunk: Buffer) => {
        try {
          this.buffer.append(chunk);
          for (let m = this.buffer.readMessage(); m; m = this.buffer.readMessage()) this.onmessage?.(m);
        } catch (e) {
          this.onerror?.(e instanceof Error ? e : new Error(String(e)));
        }
      });
      child.stdin.on("error", (e) => this.onerror?.(e));
      child.stdout.on("error", (e) => this.onerror?.(e));
      child.stderr.pipe(this.stderr);
    });
  }

  send(message: JSONRPCMessage) {
    const stdin = this.child?.stdin;
    if (!stdin) return Promise.reject(new SdkError(SdkErrorCode.NotConnected, "Not connected"));
    return new Promise<void>((resolve) => {
      if (stdin.write(serializeMessage(message))) resolve();
      else stdin.once("drain", resolve);
    });
  }

  /** Closes stdin, as the SDK does, then sends SIGTERM and then SIGKILL to the whole group, 2 s apart. */
  async close() {
    const child = this.child;
    this.child = undefined;
    this.buffer.clear();
    if (!child?.pid) return;
    const pid = child.pid;
    const running = () => child.exitCode === null && child.signalCode === null;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const wait = () => Promise.race([exited, sleep(2000)]);
    if (running()) {
      child.stdin?.end();
      await wait();
    }
    if (running()) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        // the group is gone
      }
      await wait();
    }
    // Even after the server exited: what it started may still run.
    killGroup({ pid, kill: (signal) => child.kill(signal) });
  }
}

async function open(inst: McpInstance, place?: Place, s?: Store): Promise<Client> {
  const r = resolved(inst, s);
  const client = new Client({ name: "agentgate", version: VERSION });
  let transport: StdioTransport | StreamableHTTPClientTransport;
  let stderr = "";
  if (r.transport === "http") {
    if (!r.url) throw new ConnectError("failed", `${inst.id}: no url`);
    transport = new StreamableHTTPClientTransport(new URL(r.url), {
      requestInit: { headers: r.headers },
      fetch: signsInWithGcloud(r.url, r.headers)
        ? gcloudFetch(s)
        : s
          ? authenticatedFetch(s, inst.id)
          : (url, init) => mcpFetch(url, init, 10000),
    });
  } else {
    if (!r.command) throw new ConnectError("failed", `${inst.id}: no command`);
    const env = { ...(place?.env ?? process.env), ...r.env };
    if (!Bun.which(r.command, { PATH: env.PATH ?? "", cwd: place?.cwd }))
      throw new ConnectError(
        "failed",
        `${inst.id}: '${r.command}' is not installed (install Node for npx or uv for uvx)`,
      );
    transport = new StdioTransport(r.command, r.args ?? [], env, place?.cwd);
  }
  try {
    const pending = client.connect(transport, { timeout: 10000 });
    if (transport instanceof StdioTransport)
      transport.stderr.on("data", (chunk) => {
        stderr = (stderr + String(chunk)).slice(-2048);
      });
    await pending;
    const close = client.close.bind(client);
    client.close = async () => {
      try {
        if (transport instanceof StreamableHTTPClientTransport && transport.sessionId)
          await transport.terminateSession();
      } catch {
        /* disconnected or server does not support DELETE */
      } finally {
        await close();
      }
    };
    return client;
  } catch (e) {
    await transport.close().catch(() => {});
    await client.close().catch(() => {});
    let kind = failureKind(e);
    // On an HTTP transport, a root cause that is neither the SDK's nor the server's error is fetch failing to reach it.
    const root = causes(e).at(-1);
    if (kind === "failed" && r.transport === "http" && !(root instanceof SdkError || root instanceof ProtocolError))
      kind = "unreachable";
    const secrets = secretValues(inst, s, place?.env);
    const tail = stderr.trim() && `; stderr: ${redact(stderr.trim(), secrets).slice(-500)}`;
    throw new ConnectError(kind, `${inst.id}: ${errorText(e, secrets)}${tail}`);
  }
}

/** Connects, lists the tools and disconnects, recording the outcome as the server's health. */
export async function serverTools(s: Store, inst: McpInstance): Promise<Tool[]> {
  const client = await connect(inst, undefined, s);
  try {
    return await listAllTools(client);
  } finally {
    await client.close();
  }
}

/** Every page: the SDK walks them (at most 64) and caches the list it validates tool results against. */
async function listAllTools(c: Client): Promise<Tool[]> {
  const { tools } = await c.listTools();
  if (tools.length > 10000) throw new Error("MCP tool list exceeds 10000 tools");
  return tools;
}

/** The `_meta` key that names the client calling through agentgate, such as Claude Code, for the server's history. */
const CALLER_META_KEY = "dev.agentgate/client";

/** The name `agentgate mcp` had toward the daemon up to 0.57: a caller through it is named by it, never as it. */
const SHIM_CLIENT_NAME = "agentgate-shim";

export interface Source {
  alias: string; // '' passes tool names through unchanged
  client: Client;
  /** The server's settings: its tool allowlist, instructions, result limits and default arguments. */
  instance?: McpInstance;
  invoke?: (params: CallToolRequest["params"], options: RequestOptions) => Promise<CallToolResult>;
  /**
   * The tools from a kept list unless `fresh`. Only the daemon's shared upstream connections keep theirs (`Gateway.tools`):
   * they are the remote servers whose listing is slow, and they say when their tools change. Without it the client is
   * asked every time: local sources (per-session servers, the built-in tools) can change without a notice.
   */
  tools?: (fresh: boolean) => Promise<Tool[]>;
}

const toolsOf = (src: Source, fresh = false) => (src.tools ? src.tools(fresh) : listAllTools(src.client));

/**
 * Claude Code keeps the first 4,096 characters of a server's instructions and drops the rest. The budget stays under
 * that, so the merged text, with its headings and cut notes, still fits.
 */
const INSTRUCTIONS_BUDGET = 4000;
/** The budget for a client that keeps `limit` characters: what `setup` or the user set for Claude Code (MCP_TEXT_LIMIT in
 * setup.ts). */
export function instructionsBudget(limit: string | null | undefined): number {
  const chars = Number(limit);
  // As much under the limit as the default stays under Claude Code's own.
  return Number.isInteger(chars) && chars >= 1000 ? Math.min(chars, 64 * 1024) - 96 : INSTRUCTIONS_BUDGET;
}
const INSTRUCTIONS_CUT = "\n[… agentgate cut the rest to fit the instructions limit]";

/**
 * Every source's instructions under its alias, within `budget`. Each source gets an equal share, and a short one
 * leaves the rest of its share to the others, so a long one loses its tail rather than every later server losing all.
 */
export function mergeInstructions(
  sources: Source[],
  onTrim?: (aliases: string[]) => void,
  budget = INSTRUCTIONS_BUDGET,
): string {
  const parts = sources.flatMap((src) => {
    const text = (src.instance?.instructions ?? src.client.getInstructions())?.trim();
    return text ? [{ alias: src.alias, head: src.alias ? `## ${src.alias}\n` : "", text }] : [];
  });
  // The + 2 is the blank line between parts.
  let left = budget - parts.reduce((n, p) => n + p.head.length + 2, 0);
  const trimmed: string[] = [];
  [...parts]
    .sort((a, b) => a.text.length - b.text.length)
    .forEach((p, i, all) => {
      const share = Math.max(0, Math.floor(left / (all.length - i)));
      if (p.text.length > share) {
        const room = share - INSTRUCTIONS_CUT.length;
        // Cut at the last line break in the second half of the room, so the text does not end mid-line.
        const line = p.text.lastIndexOf("\n", room);
        p.text = room > 0 ? p.text.slice(0, line > room / 2 ? line : room).trimEnd() + INSTRUCTIONS_CUT : "";
        trimmed.push(p.alias);
      }
      left -= p.text.length;
    });
  if (trimmed.length) onTrim?.(trimmed);
  return parts.map((p) => p.head + p.text).join("\n\n");
}

/**
 * Results past this many characters are cut unless the server or tool sets its own limit. Railway logs, PostHog SQL
 * and Cloudflare docs returned 20–50K characters per call, which agents paid for in tokens and rarely read.
 */
export const MAX_RESULT_CHARS = 20_000;

const resultLimit = (inst: McpInstance | undefined, tool: string) =>
  inst ? (inst.toolOptions?.[tool]?.maxResultChars ?? inst.maxResultChars ?? MAX_RESULT_CHARS) : 0;

const textLength = (result: CallToolResult) =>
  result.content.reduce((n, c) => n + (c.type === "text" ? c.text.length : 0), 0);

/** The result's text cut to `max` characters, with a note telling the agent how to ask for less. Structured content
 * goes too: it repeats the text, and agentgate offers no output schema that would require it. */
export function capResult(result: CallToolResult, max: number): CallToolResult {
  const total = textLength(result);
  if (total <= max) return result;
  let left = max;
  const content: CallToolResult["content"] = [];
  for (const c of result.content) {
    if (c.type !== "text") content.push(c);
    else if (left > 0) {
      content.push({ ...c, text: c.text.slice(0, left) });
      left -= c.text.length;
    }
  }
  content.push({
    type: "text",
    text: `\n\n[agentgate cut this result at ${max} of ${total} characters. Ask for less: a smaller limit, a filter, a shorter time range, or an offset.]`,
  });
  const { structuredContent: _, ...rest } = result;
  return { ...rest, content };
}

/**
 * A tool call without the SDK's output-schema check. A proxy passes the server's result on as it came: the check
 * failed valid Railway results over one extra property, and the agent lost them.
 */
export const callTool = (client: Client, params: CallToolRequest["params"], options: RequestOptions) =>
  client.request({ method: "tools/call", params }, options) as Promise<CallToolResult>;

/** The size of a tool's definition as the gateway offers it (`offer`), which an agent loads before calling it. */
export const definitionChars = ({ name, description, inputSchema }: Tool) =>
  JSON.stringify({ name, description, inputSchema }).length;

/** A source's tools as the session sees them: past its allowlist, under their full names. */
function offer(src: Source, tools: Tool[], client?: string) {
  const offered = src.instance?.tools && new Set(src.instance.tools);
  return tools.flatMap(({ outputSchema: _, ...t }) => {
    if (offered && !offered.has(t.name)) return [];
    const name = toolName(src.alias, t.name, client);
    // No output schema: results pass through unchecked, so a client must not check them against one either.
    return [{ name, tool: t.name, listed: { ...t, name } }];
  });
}

/** One forwarded tool call, for the log. Never the arguments or the result. */
interface CallRecord {
  alias: string;
  tool: string;
  ms: number;
  chars: number;
  cut?: number;
  failed?: boolean;
}

/** One MCP server in front of many: the tools of every source under their aliases. */
export function mergedServer(
  instructions: string,
  sources: () => Promise<Source[]>,
  {
    onError = () => {},
    resolveSource,
    callError,
    activity,
    onCall,
  }: {
    onError?: (alias: string, e: unknown) => void;
    /** Finds a call's source without listing every source again. */
    resolveSource?: (alias: string) => Promise<Source | undefined>;
    /** What a failed call throws to the client instead of the source's error; the error passes through without it. */
    callError?: (alias: string, e: unknown) => Error;
    activity?: (change: number) => void;
    onCall?: (call: CallRecord) => void;
  } = {},
): Server {
  const server = new Server(
    { name: "agentgate", version: VERSION },
    { capabilities: { tools: { listChanged: true } }, instructions },
  );
  let routes = new Map<string, { alias: string; tool: string }>();
  let listing: Promise<Tool[]> | undefined;

  /** One listing at a time: parallel first calls of a session share it instead of each listing every server. */
  function list(options: { fresh?: boolean } = {}): Promise<Tool[]> {
    if (listing && !options.fresh) return listing;
    const current = listSources(options).finally(() => {
      if (listing === current) listing = undefined;
    });
    listing = current;
    return current;
  }

  async function listSources(options: { fresh?: boolean }): Promise<Tool[]> {
    const next = new Map<string, { alias: string; tool: string }>();
    const all: Tool[] = [];
    const pages = await Promise.all(
      (await sources()).map(async (src) => {
        try {
          return { src, tools: await toolsOf(src, options.fresh) };
        } catch (e) {
          onError(src.alias, e);
          return { src, tools: [] };
        }
      }),
    );
    for (const { src, tools } of pages)
      for (const t of offer(src, tools, server.getClientVersion()?.name)) {
        if (next.has(t.name)) throw new Error(`duplicate MCP tool name ${t.name}`);
        next.set(t.name, { alias: src.alias, tool: t.tool });
        all.push(t.listed);
      }
    routes = next;
    return all.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Routes a call by its name's alias prefix, listing only that source. A remote endpoint builds a server per request,
   * so without this every call would connect and list every mapped server first. A hash-shortened name keeps its
   * alias, so it resolves here too; only an alias holding `__` falls through to the full listing.
   */
  async function routeOne(name: string) {
    const at = name.indexOf("__");
    if (!resolveSource || at <= 0) return;
    const alias = name.slice(0, at);
    try {
      const src = await resolveSource(alias);
      if (!src) return;
      const tools = await toolsOf(src);
      const found = offer(src, tools, server.getClientVersion()?.name).find((t) => t.name === name);
      if (found) routes.set(name, { alias, tool: found.tool });
    } catch (e) {
      throw callError ? callError(alias, e) : e;
    }
  }

  server.setRequestHandler("tools/list", async () => ({ tools: await list() }));
  server.setRequestHandler("tools/call", async (req, ctx) => {
    if (!routes.has(req.params.name)) await routeOne(req.params.name);
    if (!routes.has(req.params.name)) await list();
    // A kept list can miss a tool a server added without saying so; ask again once before giving up.
    if (!routes.has(req.params.name)) await list({ fresh: true });
    const route = routes.get(req.params.name);
    if (!route)
      return { isError: true, content: [{ type: "text", text: `agentgate: unavailable tool ${req.params.name}` }] };
    activity?.(1);
    const started = performance.now();
    const call: CallRecord = { alias: route.alias, tool: route.tool, ms: 0, chars: 0 };
    try {
      const source = resolveSource
        ? await resolveSource(route.alias)
        : (await sources()).find((s) => s.alias === route.alias);
      if (!source || (source.instance?.tools && !source.instance.tools.includes(route.tool))) {
        call.failed = true;
        return { isError: true, content: [{ type: "text", text: `agentgate: unavailable tool ${req.params.name}` }] };
      }
      const progressToken = req.params._meta?.progressToken;
      const options: RequestOptions = {
        // The SDK does not abort handlers when the HTTP request goes away, so the request's own signal is combined in:
        // a client that dropped the call cancels it upstream.
        signal: anySignal(ctx.mcpReq.signal, ctx.http?.req?.signal),
        timeout: 5 * 60_000,
        maxTotalTimeout: CALL_LIMIT,
        resetTimeoutOnProgress: true,
        onprogress:
          progressToken === undefined
            ? undefined
            : (p) => {
                void ctx.mcpReq
                  .notify({ method: "notifications/progress", params: { ...p, progressToken } })
                  .catch(() => {});
              },
      };
      const defaults = source.instance?.toolOptions?.[route.tool]?.defaults;
      const params = {
        ...req.params,
        name: route.tool,
        ...(defaults && { arguments: { ...defaults, ...req.params.arguments } }),
        _meta: withCaller(req.params._meta, server.getClientVersion()),
      };
      const result = await (source.invoke ? source.invoke(params, options) : callTool(source.client, params, options));
      call.chars = textLength(result);
      const max = resultLimit(source.instance, route.tool);
      if (!max || call.chars <= max) return result;
      call.cut = max;
      return capResult(result, max);
    } catch (e) {
      call.failed = true;
      throw callError ? callError(route.alias, e) : e;
    } finally {
      activity?.(-1);
      call.ms = Math.round(performance.now() - started);
      onCall?.(call);
    }
  });

  return server;
}

/**
 * The request's `_meta` with the calling client named under `CALLER_META_KEY`, so the server behind agentgate can
 * tell Claude Code from Codex. A name already there, which an `agentgate mcp` up to 0.57 set, stays; its own is never the
 * name.
 */
function withCaller(meta: Record<string, unknown> | undefined, caller: Implementation | undefined) {
  if (!caller || caller.name === SHIM_CLIENT_NAME || meta?.[CALLER_META_KEY]) return meta;
  const { name, title, version } = caller;
  return { ...meta, [CALLER_META_KEY]: { name, version, ...(title && { title }) } };
}

/** An open shared connection, with its tool list once asked for (`keepListing`). */
interface Connected {
  kind: "connected";
  client: Client;
  tools?: Promise<Tool[]>;
}

/** Lists the connection's tools and keeps the listing while it has not failed. */
function keepListing(state: Connected): Promise<Tool[]> {
  const listing = listAllTools(state.client);
  state.tools = listing;
  listing.catch(() => {
    if (state.tools === listing) state.tools = undefined;
  });
  return listing;
}

/** One shared connection. A closed one leaves the map, and a changed config replaces it with a new entry. */
interface Upstream {
  state:
    | { kind: "connecting"; connecting: Promise<Client>; failures: number }
    | Connected
    /** `failures` connects failed in a row; the next may be tried at `retryAt`. */
    | { kind: "backoff"; failures: number; retryAt: number }
    /** Replaced or idle; its client closes once its last call ends. */
    | { kind: "retired"; client?: Client };
  /** What the connection depends on (`connectionKey`). */
  config: string;
  lastUsed: number;
  calls: number;
}

/** The fields a connection depends on: a new label, tool filter or result limit keeps the connection. */
export const connectionKey = (inst: McpInstance, login: ReturnType<typeof loginKey>) => {
  const { template, transport, url, headers, command, args, env } = resolve(inst);
  // Only the digest can go in the local health record. The resolved inputs can contain secrets.
  return sha256Hex(JSON.stringify({ template, transport, url, headers, command, args, env, login }));
};

/** A server that failed to connect is tried again after `baseMs` (30 s here), doubling to 5 minutes, not on every
 * listing. */
export const retryDelay = (failures: number, baseMs = 30_000) =>
  exponentialBackoff(failures, { baseMs, maxMs: 5 * 60_000, jitter: false });

/** A connect skipped because the server failed recently; already logged when it failed. */
class Backoff extends Error {}

/** The daemon side: shared upstream connections, and one merged server per session. */
export class Gateway {
  upstreams = new Map<string, Upstream>();
  private sessions = new Map<
    string,
    {
      transport: WebStandardStreamableHTTPServerTransport;
      server: Server;
      project: string;
      /** When it was last used, and its calls in flight, which the idle sweep leaves alone. */
      usage: { lastUsed: number; calls: number };
      /** What the session's tool list depends on (`toolsKey`), as of its last notice. */
      tools: string;
      /** Its own servers, for a session that `agentgate mcp` started. */
      own?: SessionServers;
      /** Its open notification streams: while there is one, the coding tool is there. */
      streams: number;
      gone?: ReturnType<typeof setTimeout>;
    }
  >();
  private trimmed = new Set<string>();
  private closed = false;
  private retired = new Set<Upstream>();
  private closing = new Set<Promise<void>>();
  /** agentgate's own tools for local sessions, set by the daemon. Never offered on a virtual project's public endpoint. */
  builtin?: () => Promise<Source>;
  private builtinSource?: Promise<Source>;
  /** How long a new session waits for its servers to connect: `agentgate mcp` gives up on the handshake after 5 s, and
   * one slow or hung server must not cost the session every tool. */
  sessionWait = 3000;
  /** How long a session without a notification stream keeps its own servers. `agentgate mcp` asks for the stream again
   * after a second, and one that was killed never does. */
  goneAfter = 30_000;

  constructor(private s: Store) {}

  /** One connection per shared instance, opened on first use and reopened when its config changes. */
  async shared(inst: McpInstance): Promise<Client> {
    if (this.closed) throw new Error("MCP gateway is closed");
    const config = connectionKey(inst, loginKey(this.s, inst));
    if (this.s.get("mcp", inst.id) !== inst && binding(this.s, inst.id) !== config)
      throw new Error("MCP configuration changed. List tools again.");
    let u = this.upstreams.get(inst.id);
    if (u && u.config !== config) {
      this.upstreams.delete(inst.id);
      this.discard(u);
      u = undefined;
    }
    const now = this.s.now();
    if (u) u.lastUsed = now;
    if (u?.state.kind === "connected") return u.state.client;
    if (u?.state.kind === "connecting") return u.state.connecting;
    let failures = 0;
    if (u?.state.kind === "backoff") {
      // A Test that reached the server since (app or CLI) ends the wait.
      if (now < u.state.retryAt && !serverHealth(this.s, inst.id)?.ok)
        throw new Backoff(`${inst.id}: unavailable, next try in ${Math.ceil((u.state.retryAt - now) / 1000)} s`);
      failures = u.state.failures;
    }
    const connecting = connect(inst, undefined, this.s).then(
      async (c) => {
        if (this.closed || entry.state.kind !== "connecting" || this.upstreams.get(inst.id) !== entry) {
          await c.close();
          throw new Error("MCP configuration changed during connection");
        }
        const connected: Connected = { kind: "connected", client: c };
        entry.state = connected;
        c.setNotificationHandler("notifications/tools/list_changed", () => {
          connected.tools = undefined;
          this.toolsChanged(inst.id);
        });
        // Listed while the session that asked for the connection is still starting, so its tools/list is ready.
        void keepListing(connected).catch(() => {});
        c.onclose = () => {
          if (entry.state !== connected) return;
          entry.state = { kind: "retired" };
          if (this.upstreams.get(inst.id) === entry) this.upstreams.delete(inst.id);
        };
        return c;
      },
      (e) => {
        if (entry.state.kind === "connecting")
          entry.state = { kind: "backoff", failures: failures + 1, retryAt: this.s.now() + retryDelay(failures + 1) };
        throw e;
      },
    );
    const state = { kind: "connecting" as const, connecting, failures };
    const entry: Upstream = u ?? { config, lastUsed: now, calls: 0, state };
    entry.state = state;
    this.upstreams.set(inst.id, entry);
    return connecting;
  }

  /**
   * A shared server's tools, listed once per connection and kept until it says they changed or `fresh` asks again,
   * so a session's tools/list and its first calls don't ask every server again: asking every upstream on each listing
   * cost 650–800 ms, bound by the slowest server. A failed listing is not kept.
   */
  async tools(inst: McpInstance, fresh = false): Promise<Tool[]> {
    const client = await this.shared(inst);
    const state = this.upstreams.get(inst.id)?.state;
    if (state?.kind !== "connected" || state.client !== client) return listAllTools(client);
    return (!fresh && state.tools) || keepListing(state);
  }

  /** Takes an upstream out of use; its client closes now, or when its last call ends. */
  private async retire(u: Upstream) {
    const connecting = u.state.kind === "connecting" ? u.state.connecting : undefined;
    const client = "client" in u.state ? u.state.client : undefined;
    u.state = { kind: "retired", client };
    if (u.calls) this.retired.add(u);
    else if (connecting) await connecting.catch(() => {});
    else await client?.close().catch(() => {});
  }

  /** Vacate the slot synchronously, so concurrent listings share a single replacement while the old client closes. */
  private discard(u: Upstream) {
    const closing = this.retire(u);
    this.closing.add(closing);
    void closing.finally(() => this.closing.delete(closing));
  }

  private async source(project: string, alias: string): Promise<Source | undefined> {
    const id = aliasesFor(this.s, project)[alias];
    const inst = id && this.s.get("mcp", id);
    if (!inst || inst.mode !== "shared") return;
    const client = await this.shared(inst);
    return {
      alias,
      client,
      instance: inst,
      tools: (fresh) => this.tools(inst, fresh),
      invoke: async (params, options) => {
        // Recheck immediately before sending. A notification is not an authorization check.
        const currentId = aliasesFor(this.s, project)[alias];
        if (currentId !== inst.id) throw new Error("project mapping changed; list tools again");
        const current = this.s.get("mcp", currentId);
        if (!current || current.mode !== "shared") throw new Error("MCP server removed");
        if (current.tools && !current.tools.includes(params.name)) throw new Error("tool no longer offered");
        const entry = this.upstreams.get(currentId);
        const state = entry?.state;
        if (
          !entry ||
          state?.kind !== "connected" ||
          state.client !== client ||
          entry.config !== binding(this.s, currentId)
        )
          throw new Error("MCP configuration changed. List tools again.");
        entry.calls++;
        entry.lastUsed = this.s.now();
        try {
          return await callTool(client, params, options);
        } finally {
          entry.calls--;
          entry.lastUsed = this.s.now();
          if (entry.state.kind === "retired" && !entry.calls) {
            await client.close().catch(() => {});
            this.retired.delete(entry);
          }
        }
      },
    };
  }

  /**
   * The project's mapped shared servers, and agentgate's `builtin` tools in place of a mapping under their alias. A
   * server that fails to connect is logged, unless it is waiting out a backoff, and left out; with `wait`, so is one
   * that did not connect within it, which keeps connecting for the next listing.
   */
  private async projectSources(
    project: string,
    builtin: Source | undefined,
    { wait, onFail }: { wait?: number; onFail?: (alias: string) => void } = {},
  ): Promise<Source[]> {
    const out = await Promise.all(
      Object.keys(aliasesFor(this.s, project))
        .filter((alias) => alias !== builtin?.alias)
        .map((alias) => {
          const source = this.source(project, alias).catch((e) => {
            onFail?.(alias);
            if (!(e instanceof Backoff)) this.s.event("mcp", alias, `${project}: connect failed: ${e}`);
            return undefined;
          });
          return wait === undefined ? source : Promise.race([source, sleep(wait).then(() => undefined)]);
        }),
    );
    return [...out.filter(isTruthy), ...(builtin ? [builtin] : [])];
  }

  private builtinTools(): Promise<Source | undefined> {
    if (!this.builtin || this.closed) return Promise.resolve(undefined);
    return (this.builtinSource ??= this.builtin().catch((e) => {
      this.builtinSource = undefined;
      throw e;
    }));
  }

  private async localSources(project: string, wait?: number): Promise<Source[]> {
    return this.projectSources(project, await this.builtinTools().catch(() => undefined), { wait });
  }

  /** Streamable HTTP endpoint of the sessions, and for programs that start one with `/mcp?project=owner/repo`. */
  async handle(req: Request): Promise<Response> {
    const sid = req.headers.get("mcp-session-id");
    if (sid) {
      const sess = this.sessions.get(sid);
      if (!sess) return Response.json(rpcError(-32001, "session not found"), { status: 404 });
      // A streamed response returns before its call ends; the call counts itself (`activity`) until then.
      sess.usage.lastUsed = this.s.now();
      const response = await sess.transport.handleRequest(req);
      if (req.method === "GET" && response.ok) this.streaming(sid, req.signal);
      return response;
    }
    const params = new URL(req.url).searchParams;
    const project = params.get("project") || "*";
    if (project !== "*" && !projectIdSchema.safeParse(project).success)
      return new Response("invalid project", { status: 400 });
    return this.start(req, project, params.get("instructions"));
  }

  /**
   * Starts the session of an `agentgate mcp`: `initialize` is what the coding tool said, and gets its answer. The
   * session's own servers run in `place`.
   */
  async startSession(project: string, place: Place, initialize: unknown): Promise<Response> {
    const own = new SessionServers(
      place,
      () => sessionServersFor(this.s, project),
      (alias, e) => this.s.event("mcp", alias, this.failure(project, alias, e, place.env)),
    );
    const request = new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(initialize),
    });
    return this.start(request, project, place.env[MCP_TEXT_LIMIT], own);
  }

  /** Counts a session's open notification stream. */
  private streaming(id: string, signal: AbortSignal) {
    const sess = this.sessions.get(id);
    if (!sess) return;
    sess.streams++;
    clearTimeout(sess.gone);
    const ended = () => {
      if (!--sess.streams) this.leaving(id);
    };
    if (signal.aborted) ended();
    else signal.addEventListener("abort", ended, { once: true });
  }

  /** Ends a session with servers of its own unless it opens a notification stream within `goneAfter`. */
  private leaving(id: string) {
    const sess = this.sessions.get(id);
    if (!sess?.own || this.closed) return;
    clearTimeout(sess.gone);
    sess.gone = setTimeout(() => {
      if (sess.streams) return;
      if (sess.usage.calls) this.leaving(id);
      else void sess.server.close().catch(() => {});
    }, this.goneAfter);
  }

  private async start(req: Request, project: string, textLimit: string | null | undefined, own?: SessionServers) {
    if (this.closed) return new Response("gateway stopped", { status: 503 });
    if (this.sessions.size >= 256) return new Response("too many MCP sessions", { status: 503 });
    const onTrim = (aliases: string[]) => {
      const key = `${project} ${aliases.join(" ")}`;
      if (this.trimmed.has(key)) return;
      this.trimmed.add(key);
      this.s.event("mcp", "", `${project}: instructions of ${aliases.join(", ")} cut to fit`);
    };
    let announce = () => {};
    const starting = own?.reconcile().then(() => announce());
    const [shared] = await Promise.all([
      this.localSources(project, this.sessionWait),
      starting && Promise.race([starting, sleep(this.sessionWait)]),
    ]);
    if (this.closed) {
      await own?.close();
      return new Response("gateway stopped", { status: 503 });
    }
    const known = [...shared, ...(own?.sources() ?? [])];
    const instructions = mergeInstructions(known, onTrim, instructionsBudget(textLimit));
    const tools = this.toolsKey(project);
    const usage = { lastUsed: this.s.now(), calls: 0 };
    const sources = async () => {
      const [shared] = await Promise.all([this.localSources(project), own?.reconcile()]);
      return [...shared, ...(own?.sources() ?? [])];
    };
    const server = mergedServer(instructions, sources, {
      onError: (alias, e) => this.s.event("mcp", alias, this.failure(project, alias, e, own?.place.env)),
      resolveSource: async (alias) => {
        if (alias === BUILTIN_ALIAS && this.builtin) return this.builtinTools();
        if (!own || !sessionServersFor(this.s, project).has(alias)) return this.source(project, alias);
        await own.reconcile();
        return own.source(alias);
      },
      activity: (delta) => {
        usage.calls += delta;
        usage.lastUsed = this.s.now();
      },
      onCall: (c) =>
        this.s.event(
          "mcp",
          c.alias,
          `${c.tool} ${c.ms} ms, ${c.chars} chars${c.cut ? `, cut to ${c.cut}` : ""}${c.failed ? ", failed" : ""}`,
        ),
    });
    // Servers still starting when the session does show up later.
    if (own && known.length < shared.length + sessionServersFor(this.s, project).size)
      announce = () => void server.sendToolListChanged().catch(() => {});
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (id) => {
        this.seen(project);
        this.sessions.set(id, { transport, server, project, tools, usage, own, streams: 0 });
        // One that stopped waiting for this answer never opens a stream either.
        this.leaving(id);
      },
    });
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id) {
        clearTimeout(this.sessions.get(id)?.gone);
        this.sessions.delete(id);
      }
      if (!own) return;
      const closing = own.close();
      this.closing.add(closing);
      void closing.finally(() => this.closing.delete(closing));
    };
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(req);
      if (response.status >= 400 && !transport.sessionId) await server.close();
      return response;
    } catch (e) {
      await server.close().catch(() => {});
      throw e;
    }
  }

  /**
   * The endpoint of a virtual project, for remote clients through the relay: stateless JSON, one server and
   * transport per POST, shared instances plus the built-in skill tools. Never reachable through an HTTP listener.
   */
  async handleRemote(
    project: string,
    body: string,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<{ status: number; contentType?: string; body: string; failed: string[] }> {
    const error = (status: number, code: number, message: string) => ({
      status,
      contentType: "application/json",
      body: JSON.stringify(rpcError(code, message)),
      failed: [],
    });
    if (this.closed) return error(503, -32000, "agentgate is stopping");
    // MCP requests keep their own limit, whatever the relay enforces.
    if (Buffer.byteLength(body) > REMOTE_LIMITS.requestBytes) return error(413, -32000, "request too large");
    let message: unknown;
    try {
      message = JSON.parse(body);
    } catch {
      return error(400, -32700, "Parse error");
    }
    if (Array.isArray(message)) return error(400, -32600, "JSON-RPC batches are not supported");
    const failed = new Set<string>();
    const skills = await skillsSource(this.s, project);
    const sources = () => this.projectSources(project, skills, { onFail: (alias) => failed.add(alias) });
    // Instructions only matter to `initialize`; skip connecting every upstream twice for other requests.
    const instructions =
      (message as { method?: unknown })?.method === "initialize" ? mergeInstructions(await sources()) : "";
    const server = mergedServer(instructions, sources, {
      onError: (alias, e) => {
        failed.add(alias);
        this.s.event("mcp", alias, this.failure(project, alias, e));
      },
      resolveSource: async (alias) => (alias === skills.alias ? skills : this.source(project, alias)),
      // The endpoint is public: a connect error carries the server's stderr and local details, and a server's own
      // error text is the server's to share. Both are logged here; the client learns only which server failed.
      callError: (alias, e) => {
        const connecting = e instanceof ConnectError || e instanceof Backoff;
        if (connecting) failed.add(alias);
        if (!(e instanceof Backoff))
          this.s.event(
            "mcp",
            alias,
            connecting ? `${project}: connect failed: ${e.message}` : this.failure(project, alias, e),
          );
        return new Error(`${alias} failed`);
      },
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      // We always answer with JSON, so a client that only accepts JSON is fine; the SDK insists on both types.
      const request = new Request("http://agentgate.invalid/mcp", {
        method: "POST",
        body,
        signal,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(headers["mcp-protocol-version"] && { "mcp-protocol-version": headers["mcp-protocol-version"] }),
        },
      });
      const aborted = new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      aborted.catch(() => {});
      const response = await Promise.race([transport.handleRequest(request), aborted]);
      return {
        status: response.status,
        contentType: response.headers.get("content-type") ?? undefined,
        // Read before closing the server, which would cut a JSON response short.
        body: await response.text(),
        failed: [...failed],
      };
    } finally {
      await server.close().catch(() => {});
      await skills.client.close().catch(() => {});
    }
  }

  /** A source's error for the log: without an HTTP body, redacted with its server's values. */
  private failure(project: string, alias: string, e: unknown, env?: Record<string, string>) {
    const inst = this.s.get("mcp", aliasesFor(this.s, project)[alias] ?? "");
    return `${project}: ${errorText(e, inst ? secretValues(inst, this.s, env) : [])}`;
  }

  /** What a session's tool list depends on: its project's mapping, the mapped servers' settings and which are signed
   * in. */
  private toolsKey(project: string): string {
    return JSON.stringify(
      Object.entries(aliasesFor(this.s, project)).map(([alias, id]) => {
        const inst = this.s.get("mcp", id);
        return [alias, id, inst, inst && loginKey(this.s, inst)];
      }),
    );
  }

  /**
   * Tells the sessions whose tools may have changed to list them again: after a store change, those whose mapping,
   * servers or sign-ins differ; with `instance`, those using that server, which
   * said its tools changed. A client re-lists on every notice, and store changes that leave tools alone (a session
   * being recorded, a token refresh) are frequent.
   */
  toolsChanged(instance?: string) {
    if (!instance) {
      for (const [id, u] of this.upstreams) {
        if (u.config === binding(this.s, id) && this.s.get("mcp", id)?.mode === "shared") continue;
        this.upstreams.delete(id);
        this.discard(u);
      }
    }
    for (const session of this.sessions.values()) {
      if (instance) {
        if (!Object.values(aliasesFor(this.s, session.project)).includes(instance)) continue;
      } else {
        const key = this.toolsKey(session.project);
        if (key === session.tools) continue;
        session.tools = key;
      }
      // Stops the servers it no longer has even if the tool never asks for its tools again.
      void session.own?.reconcile();
      session.server.sendToolListChanged().catch(() => {});
    }
  }

  /**
   * A repo's first session creates its project, so the app can list it. Later sessions write nothing: every put raises
   * the synced revision, which would let a busy machine outrank another machine's offline edit.
   */
  private seen(project: string) {
    if (project === "*") return;
    const id = canonicalProject(this.s, project);
    if (!this.s.get("project", id)) this.s.put("project", id, { id });
  }

  /** Retry failed mapped servers even when clients have stopped listing their tools. Never replay a tool call. */
  async maintain() {
    if (this.closed) return;
    const tasks: Promise<unknown>[] = [];
    for (const [id, u] of this.upstreams)
      if (!u.calls && u.state.kind !== "connecting" && this.s.now() - u.lastUsed > IDLE_CLOSE) {
        this.upstreams.delete(id);
        tasks.push(this.retire(u));
      }
    // A session nobody has called for half an hour is closed. A tool that still listens gets a new one with its next
    // call, but servers of its own would lose what they hold.
    for (const [id, session] of this.sessions)
      if (
        !(session.own?.sources().length && session.streams) &&
        !session.usage.calls &&
        this.s.now() - session.usage.lastUsed > 30 * 60_000
      ) {
        this.sessions.delete(id);
        tasks.push(session.server.close().catch(() => {}));
      }
    await Promise.allSettled(tasks);
    if (this.closed) return;
    const mapped = new Set(this.s.list("project").flatMap((p) => Object.values(p.mcp)));
    await Promise.all(
      this.s.list("mcp").map(async (inst) => {
        const health = serverHealth(this.s, inst.id);
        if (inst.mode !== "shared" || !mapped.has(inst.id) || health?.ok !== false) return;
        if (health.needsLogin || this.s.get("mcpCredential", inst.id)?.needsLogin) return;
        if (this.s.now() - health.at < retryDelay(1)) return;
        try {
          await this.shared(inst);
          this.toolsChanged(inst.id);
        } catch (e) {
          if (!(e instanceof Backoff) && !this.closed) this.s.event("mcp", inst.id, `connect failed: ${e}`);
        }
      }),
    );
  }

  async close() {
    this.closed = true;
    const tasks: Promise<unknown>[] = [...this.closing];
    for (const u of new Set([...this.upstreams.values(), ...this.retired])) {
      if (u.state.kind === "connecting") tasks.push(u.state.connecting.catch(() => {}));
      const client = "client" in u.state ? u.state.client : undefined;
      u.state = { kind: "retired" };
      if (client) tasks.push(client.close());
    }
    for (const { server } of this.sessions.values()) tasks.push(server.close());
    if (this.builtinSource) tasks.push(this.builtinSource.then((src) => src.client.close()));
    await Promise.allSettled(tasks);
    // The sessions' own servers, which closing the sessions above started to end.
    await Promise.allSettled([...this.closing]);
    this.upstreams.clear();
    this.retired.clear();
    this.sessions.clear();
  }
}
