// What Cloudflare needs as JavaScript: the Worker and the four Durable Object classes. They hand each event to the wasm,
// do what it answers, and decide nothing. How a step works is in relay/step.blood.
import { DurableObject } from "cloudflare:workers";
import module from "../../dist/relay.wasm";
import { load } from "./wasm.js";

const step = load(module);

/** How long a body may take to arrive. A stalled sender would hold its request open, so it is cut off after this. */
const BODY_DEADLINE_MS = 30_000;
/** More than any frame the wasm accepts; it refuses longer ones by their length, and need not have them copied in. */
const FRAME_UNITS = 16 * 1024 * 1024;

const settings = (env) =>
  Object.fromEntries(
    Object.entries(env).flatMap(([name, v]) =>
      name.startsWith("RELAY_") && ["string", "number", "boolean"].includes(typeof v) ? [[name, String(v)]] : [],
    ),
  );
const random = () => [...crypto.getRandomValues(new Uint8Array(48))];
const respond = (reply, raw) => {
  const body = reply.raw ? raw : reply.body;
  return new Response(body.length ? body : null, { status: reply.status, headers: reply.headers });
};
const broken = () =>
  new Response('{"error":"relay error"}', { status: 500, headers: { "content-type": "application/json" } });
const log = (error) => console.error(`relay request failed: ${error?.name} ${error?.message}`);

/** The body, or undefined when it is larger than `max`. */
async function readBody(req, max) {
  // The header is checked first so an oversized sender is refused without reading its body.
  if (Number(req.headers.get("content-length") ?? 0) > max) return undefined;
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let size = 0;
  const deadline = setTimeout(() => void reader.cancel().catch(() => {}), BODY_DEADLINE_MS);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    clearTimeout(deadline);
  }
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/** One Durable Object. A class says which one it is to the wasm; the rest is the same for all. */
class Shell extends DurableObject {
  // In memory only: lost when the object hibernates, which it does not do while a call waits.
  state = {};
  calls = new Map();
  ids = new WeakMap();
  lastId = 0;
  held;

  constructor(object, ctx, env) {
    super(ctx, env);
    this.object = object;
    this.settings = settings(env);
  }
  now() {
    return Date.now();
  }

  /** Runs one step. What it wrote rolls back when it throws; its state and effects count only when it did not. */
  step(event, body) {
    const { sql } = this.ctx.storage;
    const all = { object: this.object, now: this.now(), random: random(), settings: this.settings, state: this.state };
    const out = this.transact(() =>
      step({ ...all, ...event }, body, (query, args) => [...sql.exec(query, ...args).raw()]),
    );
    this.state = out.state;
    // Registered first: an effect may already settle it.
    if (out.next.kind === "wait") out.answer = this.wait(out.next);
    // In the same turn as the writes, so storage keeps both or neither.
    out.stored = out.effects.map((effect) => this.apply(effect, out.raw));
    return out;
  }
  transact(run) {
    return this.ctx.storage.transactionSync(run);
  }
  apply(e, raw) {
    const { storage } = this.ctx;
    if (e.kind === "alarm") return storage.setAlarm(e.at);
    if (e.kind === "wipe") return Promise.all([storage.deleteAlarm(), storage.deleteAll()]);
    if (e.kind === "settle") return this.settle(e.call, respond(e.reply, raw));
    const ws = this.sockets().find((ws) => this.id(ws) === e.socket);
    try {
      if (e.kind === "close") return ws?.close(e.code, e.reason);
      if (!ws) throw new Error("closed");
      ws.send(e.raw ? new TextDecoder().decode(raw) : e.text);
    } catch {
      if (e.call) this.tell({ kind: "failed", call: e.call });
    }
  }

  /** Runs an event to its end: a Response, a value for another object, or nothing. */
  async run(event, req) {
    let release;
    let extra = {};
    let body = event.body;
    delete event.body;
    try {
      for (;;) {
        while (this.held && !release) await this.held;
        const out = this.step({ ...event, sockets: this.open(), ...extra }, body);
        const { next } = out;
        if (next.hold && !release) this.held = new Promise((r) => (release = r));
        await Promise.all(out.stored);
        if (next.kind === "reply") return next.reply.raw ? { ...next.reply, raw: false, body: out.raw } : next.reply;
        if (next.kind === "value") return next.value ?? undefined;
        if (next.kind === "wait") {
          req.signal?.addEventListener("abort", () => this.tell({ kind: "cancelled", call: next.call }));
          return out.answer;
        }
        if (next.kind === "accept") return this.accept(next);
        if (next.kind === "done") return undefined;
        extra = { then: next.then };
        if (next.kind === "read") {
          body = await readBody(req, next.max);
          extra.over = !body;
        } else if (next.kind === "ask") {
          extra.answer = (await this.env[next.object].getByName(next.name)[next.op](...next.args)) ?? null;
        }
      }
    } finally {
      if (release) {
        this.held = undefined;
        release();
      }
    }
  }
  /** An event nobody waits for. False when it failed. */
  tell(event, body) {
    try {
      this.step(event, body);
      return true;
    } catch (error) {
      log(error);
      return false;
    }
  }

  wait({ call, ms }) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.tell({ kind: "timeout", call })) this.settle(call, broken());
      }, ms);
      this.calls.set(call, { resolve, timer });
    });
  }
  settle(call, response) {
    const waiting = this.calls.get(call);
    if (!waiting) return;
    clearTimeout(waiting.timer);
    this.calls.delete(call);
    waiting.resolve(response);
  }

  sockets() {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
  }
  id(ws) {
    if (!this.ids.has(ws)) this.ids.set(ws, ++this.lastId);
    return this.ids.get(ws);
  }
  open() {
    return this.sockets().map((ws) => ({ ...ws.deserializeAttachment(), id: this.id(ws) }));
  }
  accept({ node, since }) {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ node, since });
    return new Response(null, { status: 101, webSocket: client });
  }

  async fetch(req) {
    const answer = await this.run({ kind: "request", headers: Object.fromEntries(req.headers) }, req);
    return answer instanceof Response ? answer : respond(answer);
  }
  async alarm() {
    await this.run({ kind: "alarm" });
  }
  webSocketMessage(ws, message) {
    const isText = typeof message === "string";
    const event = { kind: "message", socket: this.id(ws), text: isText, units: message.length ?? 0 };
    if (!this.tell(event, isText && message.length <= FRAME_UNITS ? message : undefined)) ws.close(1011, "relay error");
  }
  webSocketClose(ws) {
    this.tell({ kind: "closed", socket: this.id(ws) });
  }
  webSocketError(ws) {
    this.tell({ kind: "closed", socket: this.id(ws) });
  }
}

export class RelayGroup extends Shell {
  constructor(ctx, env) {
    super("group", ctx, env);
  }
  /** A request from the Worker; `body` is its bytes. */
  serve(request, body) {
    return this.run({ kind: "request", request, body });
  }
  /** The same for a channel, and for a Worker of the version before this one, which sends and expects parsed JSON. */
  async handle({ body, query = {}, ...request }) {
    const json = body === undefined ? undefined : JSON.stringify(body);
    const r = await this.serve({ ...request, query: String(new URLSearchParams(query)) }, json);
    const retry = r.headers.find(([name]) => name === "retry-after")?.[1];
    const parsed = JSON.parse(typeof r.body === "string" ? r.body : new TextDecoder().decode(r.body));
    return { status: r.status, body: parsed, ...(retry && { retryAfter: Number(retry) }) };
  }
}

export class RelayAdmission extends Shell {
  constructor(ctx, env) {
    super("admission", ctx, env);
  }
  reserve(id, ip, limits) {
    return this.run({ kind: "reserve", id, ip, limits });
  }
  release(id) {
    return this.run({ kind: "release", id });
  }
  count() {
    return this.run({ kind: "count" });
  }
}

/** An object that keeps its nodes' sockets. */
class Sockets extends Shell {
  constructor(object, ctx, env) {
    super(object, ctx, env);
    // Keepalives never wake a hibernated object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
}
export class RemoteEndpoint extends Sockets {
  constructor(ctx, env) {
    super("endpoint", ctx, env);
  }
}
export class RelayChannel extends Sockets {
  constructor(ctx, env) {
    super("channel", ctx, env);
  }
  // It stores nothing, so it opens no database either.
  transact(run) {
    return run();
  }
}

/** The Worker: one step says what the request is and where it goes. */
async function route(req, env) {
  const headers = Object.fromEntries(req.headers);
  const event = {
    object: "app",
    kind: "request",
    now: 0,
    random: [],
    settings: settings(env),
    method: req.method,
    url: req.url,
    headers,
  };
  const { next } = step(event);
  if (next.kind === "reply") return respond(next.reply);
  if (env.IP_LIMITER && !(await env.IP_LIMITER.limit({ key: next.limit })).success) return respond(next.limited);
  const object = env[next.object].getByName(next.name);
  if (next.headers) {
    const { method, body, signal } = req;
    return object.fetch(new Request(req.url, { method, headers: next.headers, body, signal }));
  }
  const body = next.max ? await readBody(req, next.max) : undefined;
  if (next.max && !body) return respond(next.over);
  return respond(await object.serve(next.request, body));
}

export default {
  async fetch(req, env) {
    try {
      const res = await route(req, env);
      return req.method === "HEAD" ? new Response(null, res) : res;
    } catch (error) {
      log(error);
      return broken();
    }
  },
};
