import { REMOTE_LIMITS, endpointUpdate, remoteResponseFrame, sha256Hex } from "@agentgate/protocol/remote";
import { safeEqual } from "hanzio/crypto";
import { relayNode } from "@agentgate/protocol/relay";
import type { EndpointOp } from "./app.ts";
import { readBounded } from "./body.ts";
import { Forwarder, json } from "./forward.ts";
import { Window, type Config, type Reply } from "./group.ts";

/**
 * One remote endpoint: a virtual project's tools, for clients like Grok, at a public POST URL (`/mcp/:key`) behind a
 * bearer secret, forwarded over the one hibernatable WebSocket its serving node keeps open. Unlike groups, the relay
 * reads this traffic in the clear.
 */

interface EndpointDeps {
  config: Config;
  admission: {
    reserve(id: string, ipHash: string, limits: { max: number; perIpPerDay: number }): Promise<Reply | undefined>;
    release(id: string): Promise<void>;
  };
  limits: { max: number; perIpPerDay: number; requestsPerMinute: number };
}

interface Meta {
  key: string;
  tokenHash: string;
  secretHash: string;
  enabled: number;
  lastActive: number;
  admitted: number;
}
interface Attachment {
  node: string;
  since: number;
}

/** A create that stopped between recording the endpoint and reserving its slot is deleted by its alarm after this. */
const PENDING_MS = 10 * 60_000;
/** A node socket sending more frames than this in a minute is closed. */
const SOCKET_MESSAGES_PER_MINUTE = 1200;
const rpcError = (status: number, message: string, headers: Record<string, string> = {}) =>
  json(status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null }, headers);
const bearer = (req: Request) => req.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];

export class EndpointCore {
  private calls = new Forwarder<WebSocket>(REMOTE_LIMITS.timeoutMs, {
    timeout: () => rpcError(504, "the serving machine did not answer in time"),
    cancelled: () => rpcError(499, "client closed the request"),
    offline: () => rpcError(502, "the serving machine disconnected"),
  });
  private requests = new Window();
  private failures = new Window();
  private socketRates = new WeakMap<WebSocket, Window>();

  constructor(
    private ctx: DurableObjectState,
    private deps: EndpointDeps,
  ) {
    // Keepalives never wake a hibernated endpoint.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private get sql() {
    return this.ctx.storage.sql;
  }

  private meta(): Meta | undefined {
    if (!this.sql.exec("select 1 from sqlite_master where type = 'table' and name = 'meta'").toArray().length)
      return undefined;
    return this.sql.exec("select * from meta").toArray()[0] as unknown as Meta | undefined;
  }

  /** Only when the node changes the endpoint. Columns are named: an endpoint from the software factory's time (since
   * removed) has a `kind` column too. */
  private save(m: Meta) {
    this.sql.exec(
      "create table if not exists meta (key text, tokenHash text, secretHash text, enabled integer, lastActive integer, admitted integer)",
    );
    this.sql.exec("delete from meta");
    this.sql.exec(
      "insert into meta (key, tokenHash, secretHash, enabled, lastActive, admitted) values (?, ?, ?, ?, ?, ?)",
      m.key,
      m.tokenHash,
      m.secretHash,
      m.enabled,
      m.lastActive,
      m.admitted,
    );
  }

  /** On the request path: one column of the one row. */
  private touch(now: number) {
    this.sql.exec("update meta set lastActive = ?", now);
  }

  /** The newest open socket. Older ones are closed on connect, so a late close never affects the current one. */
  private socket(): WebSocket | undefined {
    let best: WebSocket | undefined;
    let since = -1;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (ws.readyState === WebSocket.OPEN && a && a.since > since) {
        best = ws;
        since = a.since;
      }
    }
    return best;
  }

  async fetch(req: Request): Promise<Response> {
    const op = req.headers.get("x-agentgate-op") as EndpointOp;
    const key = req.headers.get("x-agentgate-key")!;
    const ipHash = req.headers.get("x-agentgate-ip") ?? "";
    if (op === "mcp") return this.mcp(req);
    // Node operations: the token is checked against the stored hash; the first PUT stores it.
    const token = bearer(req);
    if (!token) return json(401, { error: "unauthorized" });
    const tokenHash = await sha256Hex(token);
    if (op === "update") return this.update(req, key, tokenHash, ipHash);
    const m = this.meta();
    if (!m?.admitted) return json(404, { error: "no such endpoint" });
    if (!safeEqual(m.tokenHash, tokenHash)) return this.unauthorized(json(401, { error: "unauthorized" }));
    if (op === "delete") {
      await this.destroy(m.key);
      return json(200, { ok: true });
    }
    if (op === "connect") return this.connect(req);
    return json(400, { error: "unknown operation" });
  }

  private unauthorized(res: Response): Response {
    const limited = this.failures.hit(this.deps.config.failedAuthPerMinute, Date.now());
    return limited ? json(429, { error: "too many failed attempts" }, { "retry-after": String(limited) }) : res;
  }

  private async update(req: Request, key: string, tokenHash: string, ipHash: string): Promise<Response> {
    // An endpoint's update is a few small fields; anything larger is not one.
    const bytes = await readBounded(req, 4096);
    let body: unknown;
    try {
      body = JSON.parse(bytes ? new TextDecoder().decode(bytes) : "");
    } catch {
      return json(400, { error: "invalid JSON" });
    }

    const parsed = endpointUpdate.safeParse(body);
    if (!parsed.success) return json(400, { error: "invalid endpoint update" });

    // Serialized: the admission call below awaits another object.
    return this.ctx.blockConcurrencyWhile(async () => {
      const m = this.meta();
      const now = Date.now();
      if (m?.admitted && !safeEqual(m.tokenHash, tokenHash))
        return this.unauthorized(json(401, { error: "unauthorized" }));

      const record = {
        key,
        tokenHash,
        secretHash: parsed.data.secretHash,
        enabled: parsed.data.enabled ? 1 : 0,
        lastActive: now,
      };
      if (!m?.admitted) {
        // Record, then reserve: the alarm deletes a create that stopped between the two.
        await this.ctx.storage.setAlarm(now + PENDING_MS);
        this.save({ ...record, admitted: 0 });
        const refused = await this.deps.admission.reserve(`e:${key}`, ipHash, this.deps.limits);
        if (refused) {
          await this.ctx.storage.deleteAll();
          return json(
            refused.status,
            refused.body,
            refused.retryAfter ? { "retry-after": String(refused.retryAfter) } : {},
          );
        }
      }

      this.save({ ...record, admitted: 1 });
      await this.ctx.storage.setAlarm(now + this.deps.config.retentionMs);
      return json(200, { ok: true });
    });
  }

  private connect(req: Request): Response {
    if (req.headers.get("upgrade") !== "websocket") return json(426, { error: "expected a WebSocket upgrade" });
    const node = relayNode.safeParse(req.headers.get("x-agentgate-node"));
    if (!node.success) return json(400, { error: "invalid node" });
    for (const ws of this.ctx.getWebSockets()) ws.close(4000, "replaced by a newer connection");
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ node: node.data, since: Date.now() } satisfies Attachment);
    this.touch(Date.now());
    return new Response(null, { status: 101, webSocket: client });
  }

  private admit(): Meta | Response {
    const m = this.meta();
    if (!m?.admitted) return rpcError(404, "no such endpoint");
    const limited = this.requests.hit(this.deps.limits.requestsPerMinute, Date.now());
    if (limited) return rpcError(429, "too many requests", { "retry-after": String(limited) });
    return m;
  }

  /** The socket to forward on. Checked before the body is read. */
  private open(m: Meta): WebSocket | Response {
    if (!m.enabled) return rpcError(403, "this endpoint is disabled");
    const ws = this.socket();
    if (!ws) return rpcError(503, "the machine serving this endpoint is offline", { "retry-after": "30" });
    if (this.calls.inFlight(ws) >= REMOTE_LIMITS.inFlight)
      return rpcError(503, "too many requests in flight", { "retry-after": "1" });
    return ws;
  }

  private async mcp(req: Request): Promise<Response> {
    const m = this.admit();
    if (m instanceof Response) return m;
    // Authenticate before reading the body.
    const secret = bearer(req);
    if (!secret || !safeEqual(m.secretHash, await sha256Hex(secret)))
      return this.unauthorized(rpcError(401, "unauthorized"));
    const ws = this.open(m);
    if (ws instanceof Response) return ws;
    const bytes = await readBounded(req, REMOTE_LIMITS.requestBytes);
    if (!bytes) return rpcError(413, "request too large");
    const body = new TextDecoder().decode(bytes);
    if (body.trimStart().startsWith("[")) return rpcError(400, "JSON-RPC batches are not supported");
    const headers: Record<string, string> = {};
    const version = req.headers.get("mcp-protocol-version");
    if (version) headers["mcp-protocol-version"] = version.slice(0, 64);
    const now = Date.now();
    const response = this.calls.forward(req, ws, { headers, body });
    this.touch(now);
    return response;
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const rate = this.socketRates.get(ws) ?? new Window();
    this.socketRates.set(ws, rate);
    if (rate.hit(SOCKET_MESSAGES_PER_MINUTE, Date.now())) return ws.close(1008, "too many messages");
    if (typeof message !== "string" || message.length > REMOTE_LIMITS.frameBytes)
      return ws.close(1009, "frame too large");
    let frame;
    try {
      frame = remoteResponseFrame.parse(JSON.parse(message));
    } catch {
      return ws.close(1008, "invalid frame");
    }
    if (!this.calls.awaits(frame.id, ws)) return;
    const headers: Record<string, string> = { "cache-control": "no-store" };
    if (frame.headers["content-type"]) headers["content-type"] = frame.headers["content-type"];
    if (frame.retry) headers["retry-after"] = "1";
    this.calls.settle(frame.id, new Response(frame.body || null, { status: frame.status, headers }));
  }

  webSocketClose(ws: WebSocket) {
    this.calls.fail(ws);
  }
  webSocketError(ws: WebSocket) {
    this.calls.fail(ws);
  }

  /** Retention counts from the last request or connection; a connected node keeps its endpoint alive. */
  async alarm() {
    const m = this.meta();
    const now = Date.now();
    if (!m) return;
    if (!m.admitted) return this.destroy(m.key);

    if (this.socket()) {
      this.touch(now);
      await this.ctx.storage.setAlarm(now + this.deps.config.retentionMs);
      return;
    }

    const due = m.lastActive + this.deps.config.retentionMs;
    if (now >= due) return this.destroy(m.key);
    await this.ctx.storage.setAlarm(due);
  }

  private async destroy(key: string) {
    for (const ws of this.ctx.getWebSockets()) ws.close(4001, "endpoint deleted");
    this.calls.fail(undefined, () => rpcError(404, "no such endpoint"));
    await this.deps.admission.release(`e:${key}`);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
