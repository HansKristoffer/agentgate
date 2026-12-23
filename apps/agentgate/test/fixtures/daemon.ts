import { Client } from "@modelcontextprotocol/client";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { app, makeCtx, type Ctx, type Listener } from "../../src/daemon.ts";
import { Store } from "../../src/store.ts";
import { MCP, mcpHome, mcpTransport } from "./mcp-program.ts";

const stops: (() => unknown)[] = [];
/** Runs `fn` once the current test ends, newest first. A test file using this fixture runs `afterEach(cleanup)`. */
export const onCleanup = (fn: () => unknown) => void stops.push(fn);
export async function cleanup() {
  for (const fn of stops.splice(0).reverse()) await fn();
}

/** Stops everything `makeCtx` started, in the order the daemon's own shutdown does. */
export async function closeCtx(ctx: Ctx) {
  ctx.abort.abort();
  await Promise.allSettled([...ctx.pending]);
  ctx.skills.close();
  ctx.files.close();
  ctx.imports.close();
  ctx.remote.close();
  ctx.channel.close();
  ctx.health.stop();
  await ctx.gateway.close();
  await ctx.handoffs.close();
  await ctx.imports.drain();
}

export const ADMIN_TOKEN = "admin-secret";

/**
 * An in-process daemon for the node `node` (default `a`), with an admin token and its own node record. `call` is a
 * raw request to the app; `op` and `words` are what the desktop app and the CLI send for a control operation.
 * `serve()` also listens on a real loopback port, for the CLI and MCP shims.
 */
export function testDaemon(
  opts: { node?: string; s?: Store; options?: Parameters<typeof makeCtx>[1]; listener?: Listener } = {},
) {
  const name = opts.node ?? "a";
  const s = opts.s ?? new Store(":memory:");
  s.setLocal("node", name);
  s.setLocal("adminToken", ADMIN_TOKEN);
  if (!s.get("node", name)) s.put("node", name, { id: name });
  const ctx = makeCtx(s, opts.options);
  const handler = app(ctx);
  let served: ReturnType<typeof Bun.serve> | undefined;
  onCleanup(async () => {
    served?.stop(true);
    await closeCtx(ctx);
    s.close();
  });

  const call = (
    path: string,
    method = "GET",
    body?: unknown,
    listener: Listener = "loopback",
    headers: Record<string, string> = {},
  ) =>
    handler.fetch(
      new Request(`http://127.0.0.1:7878${path}`, {
        method,
        headers: {
          host: "127.0.0.1:7878",
          ...(body !== undefined && { "content-type": "application/json" }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { listener },
    );
  /** The app's `control(conn, name, input)`, with the admin token when it comes over the tailnet. */
  const op = async <T = unknown>(name: string, input: unknown = {}, listener: Listener = "loopback") => {
    const auth: Record<string, string> = listener === "tailnet" ? { authorization: `Bearer ${ADMIN_TOKEN}` } : {};
    const res = await call(`/api/ops/${encodeURIComponent(name)}`, "POST", input, listener, auth);
    return { status: res.status, body: (await res.json()) as T };
  };
  /** What the CLI sends the running daemon for `agentgate <words>`. */
  const words = async (...w: string[]) => {
    const res = await call("/api/ops-terminal", "POST", { words: w });
    return { status: res.status, body: (await res.json()) as { code: number; lines: string[]; error?: string } };
  };
  /** Each request the served port answered, as `METHOD /path`. */
  const requests: string[] = [];
  /** Listens on a loopback port (once) and gives its URL. */
  const serve = () => {
    served ??= Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: (req) => {
        requests.push(`${req.method} ${new URL(req.url).pathname}`);
        return handler.fetch(req, { listener: opts.listener ?? "loopback" });
      },
    });
    return { port: served.port!, url: `http://127.0.0.1:${served.port}` };
  };
  return { s, ctx, handler, call, op, words, serve, requests };
}

interface Timings {
  reconnectMs?: number;
  handshakeMs?: number;
}

/** An MCP client connected through an `agentgate mcp` to the daemon at `url`, as a coding tool's session would be; closed
 * after the test. */
export async function shimClient(
  url: string,
  env: Record<string, string>,
  options: Timings = {},
  cwd = tmpdir(),
  client = new Client({ name: "t", version: "0" }),
) {
  const { port } = new URL(url);
  const transport = mcpTransport([...MCP, port], { ...programEnv(url, mcpHome(), options), ...env }, cwd);
  onCleanup(() => client.close());
  await client.connect(transport);
  return { client, pid: transport.pid! };
}

/** The environment that points an `agentgate mcp` at the test daemon on `url`. */
export function programEnv(url: string, home: string, options: Timings = {}) {
  return {
    AGENTGATE_HOME: home,
    AGENTGATE_PORT: new URL(url).port,
    AGENTGATE_DEV: "1",
    ...(options.reconnectMs && { AGENTGATE_MCP_RECONNECT_MS: String(options.reconnectMs) }),
    ...(options.handshakeMs && { AGENTGATE_MCP_HANDSHAKE_MS: String(options.handshakeMs) }),
  };
}

/** The CLI from this checkout, with its own home and the daemon port given. */
export async function cli(home: string, port: number, ...words: string[]) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/cli.ts"), ...words], {
    env: { ...process.env, AGENTGATE_HOME: home, AGENTGATE_PORT: String(port), AGENTGATE_DEV: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  onCleanup(() => child.kill());
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err };
}

/** A loopback port nothing listens on: a CLI given it runs operations in its own process, and a fetch is refused. */
export function closedPort() {
  const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = closed.port!;
  closed.stop(true);
  return port;
}
