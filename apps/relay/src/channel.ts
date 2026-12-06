import { CHANNEL_LIMITS, MiB, channelResponseFrame, relayNode } from "@agentgate/protocol/relay";
import { safeEqual } from "hanzio/crypto";
import { readBounded } from "./body.ts";
import { Forwarder, json } from "./forward.ts";
import { Window } from "./group.ts";

/**
 * A group's node channel: a member calls another member, and the call is forwarded over the WebSocket the target
 * keeps open. Bodies are sealed by the daemons; the relay checks only the group token and sizes, and stores nothing.
 * Runs on Durable Objects (index.ts) and in-process for Bun tests (test/memory.ts), which supply the sockets.
 */

export interface ChannelSocket {
  readonly node: string;
  readonly since: number;
  send(text: string): void;
  close(code: number, reason: string): void;
}
interface ChannelLimits {
  requestsPerMinute: number;
  mibPerMinute: number;
  failedAuthPerMinute: number;
}
interface ChannelDeps {
  /** Open sockets of this group's nodes. */
  sockets(): ChannelSocket[];
  /** Whether the token hash belongs to this group (asked of the group object once, then remembered). */
  checkAuth(authHash: string, ipHash: string): Promise<boolean>;
  limits: ChannelLimits;
  now?: () => number;
}
export class ChannelCore {
  private authHash?: string;
  private calls = new Forwarder<ChannelSocket>(CHANNEL_LIMITS.timeoutMs, {
    timeout: () => json(504, { error: "that machine did not answer in time", code: "timeout" }),
    cancelled: () => json(499, { error: "caller closed the call" }),
    offline: () => json(502, { error: "that machine disconnected", code: "offline" }),
  });
  private requests = new Window();
  private failures = new Window();
  private bytes = new Window();

  constructor(private deps: ChannelDeps) {}
  private now() {
    return (this.deps.now ?? Date.now)();
  }

  /** Undefined when the token is this group's; otherwise the refusal. */
  async authorize(authHash: string, ipHash: string): Promise<Response | undefined> {
    if (this.authHash && safeEqual(this.authHash, authHash)) return undefined;
    if (!this.authHash && (await this.deps.checkAuth(authHash, ipHash))) {
      this.authHash = authHash;
      return undefined;
    }
    const limited = this.failures.hit(this.deps.limits.failedAuthPerMinute, this.now());
    return limited
      ? json(429, { error: "too many failed attempts" }, { "retry-after": String(limited) })
      : json(401, { error: "unauthorized" });
  }

  /** The newest open socket of a node. A node's new connection closes its older ones. */
  socket(node: string): ChannelSocket | undefined {
    let best: ChannelSocket | undefined;
    for (const s of this.deps.sockets()) if (s.node === node && (!best || s.since > best.since)) best = s;
    return best;
  }

  /** Validate a connect before the adapter accepts the socket; closes the node's older sockets. */
  connect(node: string): Response | undefined {
    if (!relayNode.safeParse(node).success) return json(400, { error: "invalid node", code: "shape" });
    for (const s of this.deps.sockets()) if (s.node === node) s.close(4000, "replaced by a newer connection");
    return undefined;
  }

  async call(req: Request, target: string): Promise<Response> {
    const now = this.now();
    const limited = this.requests.hit(this.deps.limits.requestsPerMinute, now);
    if (limited)
      return json(429, { error: "too many calls for this group", code: "rate" }, { "retry-after": String(limited) });

    if (!relayNode.safeParse(target).success) return json(400, { error: "invalid node", code: "shape" });
    const socket = this.socket(target);
    if (!socket) return json(503, { error: "that machine is not connected to the relay", code: "offline" });
    if (this.calls.inFlight(socket) >= CHANNEL_LIMITS.inFlight)
      return json(503, { error: "too many calls in flight", code: "busy" }, { "retry-after": "1" });

    const bytes = await readBounded(req, CHANNEL_LIMITS.bodyBytes);
    if (!bytes) return json(413, { error: "call too large", code: "size" });
    const body = new TextDecoder().decode(bytes);
    const budget = this.bytes.hit(this.deps.limits.mibPerMinute * MiB, now, body.length);
    if (budget)
      return json(429, { error: "too much data for this group", code: "rate" }, { "retry-after": String(budget) });
    return this.calls.forward(req, socket, { body });
  }

  /** A frame from a node's socket. False when the socket must be closed. */
  message(socket: ChannelSocket, text: string): boolean {
    // The body is sealed text inside a small JSON frame; the slack covers the frame's own fields.
    if (text.length > CHANNEL_LIMITS.bodyBytes + 1024) return false;
    let frame;
    try {
      frame = channelResponseFrame.parse(JSON.parse(text));
    } catch {
      return false;
    }
    if (!this.calls.awaits(frame.id, socket)) return true;
    if (this.bytes.hit(this.deps.limits.mibPerMinute * MiB, this.now(), frame.body.length)) {
      this.calls.settle(
        frame.id,
        json(429, { error: "too much data for this group", code: "rate" }, { "retry-after": "60" }),
      );
      return true;
    }
    this.calls.settle(
      frame.id,
      new Response(frame.body, { status: 200, headers: { "content-type": "text/plain", "cache-control": "no-store" } }),
    );
    return true;
  }

  closed(socket: ChannelSocket) {
    this.calls.fail(socket);
  }
}
