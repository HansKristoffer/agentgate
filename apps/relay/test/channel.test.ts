import { expect, test } from "bun:test";
import { MiB } from "@agentgate/protocol/relay";
import { ChannelCore, type ChannelSocket } from "../src/channel.ts";

// The forwarding paths the workerd tests cannot reach: a caller that gives up, a socket that fails on send, and the
// per-group byte budget. Workerd does not pass a caller's abort on to a Durable Object.
function channel(mibPerMinute = 1) {
  const sent: string[] = [];
  let broken = false;
  const socket: ChannelSocket = {
    node: "b",
    since: 1,
    send: (text) => {
      if (broken) throw new Error("closed");
      sent.push(text);
    },
    close: () => {},
  };
  const core = new ChannelCore({
    sockets: () => [socket],
    checkAuth: async () => true,
    limits: { requestsPerMinute: 100, mibPerMinute, failedAuthPerMinute: 10 },
  });
  const call = (body: string, signal?: AbortSignal) =>
    core.call(new Request("https://relay.test/call", { method: "POST", body, signal }), "b");
  return { core, socket, sent, call, breakSocket: () => (broken = true) };
}

test("a caller that gives up sends a cancel and gets 499; the late answer goes nowhere", async () => {
  const c = channel();
  const abort = new AbortController();
  const pending = c.call("sealed", abort.signal);
  await Bun.sleep(0);
  const req = JSON.parse(c.sent[0]!);
  expect(req).toMatchObject({ t: "req", body: "sealed" });
  abort.abort();
  const res = await pending;
  expect(res.status).toBe(499);
  expect(JSON.parse(c.sent[1]!)).toEqual({ t: "cancel", id: req.id });
  expect(c.core.message(c.socket, JSON.stringify({ t: "res", id: req.id, body: "late" }))).toBe(true);
});

test("a socket that fails on send answers 502 without a replay", async () => {
  const c = channel();
  c.breakSocket();
  const res = await c.call("sealed");
  expect(res.status).toBe(502);
  expect(await res.json()).toEqual({ error: "that machine disconnected", code: "offline" });
});

test("calls and answers share one byte budget per minute", async () => {
  const c = channel(1);
  const pending = c.call("x".repeat(MiB - 10));
  await Bun.sleep(0);
  const req = JSON.parse(c.sent[0]!);
  // The answer would take the group over its budget, so the caller gets 429 instead.
  c.core.message(c.socket, JSON.stringify({ t: "res", id: req.id, body: "y".repeat(20) }));
  expect((await pending).status).toBe(429);
  const refused = await c.call("z".repeat(20));
  expect(refused.status).toBe(429);
  expect(refused.headers.get("retry-after")).toBe("60");
});
