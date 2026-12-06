import type { HandoffCancel, T3NodeState, T3PairingLink } from "./handoff.ts";

/** T3 Code's pairing link, its URL and the token `t3 pair` prints, or `create` to have that machine's T3 Code create
 * the link itself. */
type T3Connect = { pairingUrl: string } | { url: string; token: string } | { create: true };

/** T3 Code's and handoffs' control operations the app calls, by name (see control.ts). `node` names another machine,
 * which this daemon forwards the call to; absent means this one. */
export interface T3Ops {
  "t3 connect": { input: { node?: string; connect: T3Connect }; result: T3NodeState };
  "t3 pair": { input: { node?: string; tailscale?: boolean }; result: T3PairingLink };
  "t3 disconnect": { input: { node?: string }; result: null };
  /** Turns T3 project sync on or off when `on` is given, and runs a sync now. `error` is why the last one failed here. */
  "t3 sync": { input: { on?: boolean }; result: { on: boolean; error?: string } };
  "t3 history": { input: { on?: boolean }; result: { on: boolean } };
  /** Moves a thread to `to` (server, here or a machine; default server). `node` is the machine the thread runs on. */
  handoff: {
    input: { threadId: string; node?: string; to?: string };
    result: { handoffId: string; node: string; to: string };
  };
  "handoffs cancel": { input: { id: string; node?: string }; result: HandoffCancel };
}
