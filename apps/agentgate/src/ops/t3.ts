import { z } from "zod";
import { ChannelError } from "../channel.ts";
import { patchSettings } from "../configuration.ts";
import type { Ctx } from "../daemon.ts";
import { PeerError } from "../handoff/jobs.ts";
import { connectInput, t3State, T3Error } from "../handoff/t3.ts";
import { cancelHandoffOn, connectNode, disconnectNode, pairingLinkNode, requestHandoff } from "../handoff/threads.ts";
import type { Store } from "../store.ts";
import { asUserError, controlOp, plainOr, UserError } from "./registry.ts";

/** T3 Code's and handoffs' control operations. The CLI's `t3`, `handoff` and `handoffs` commands (cli/t3.ts) call
 * these. */

/** T3 Code, the handoffs and the peer calls to another machine word their failures for the caller. The handoff reads
 * (api/t3.ts) show the same. */
export const handoffErrors = plainOr(T3Error, PeerError, ChannelError);
const shown = <T>(fn: () => T) => asUserError(fn, handoffErrors);

const NOT_RUNNING = "agentgate is not running (agentgate serve or service start)";
const node = z.string().min(1).max(512).optional();

/** The running daemon's handoffs, which only it has. */
function handoffs(daemon: Ctx | undefined) {
  if (!daemon) throw new UserError(NOT_RUNNING);
  return daemon.handoffs;
}

/** `node` when another machine, which only the running daemon reaches, over its peer channels. */
function reachable(s: Store, node: string | undefined, daemon: Ctx | undefined) {
  if (node && node !== s.nodeId && !daemon) throw new UserError(NOT_RUNNING);
  return node;
}

// Connecting takes a T3 pairing token, and a pairing link is a credential, so both take local callers only.
controlOp({
  name: "t3 connect",
  summary: "connect a machine's agentgate to its T3 Code",
  input: z.object({ node, connect: connectInput }).strict(),
  needs: "store",
  loopbackOnly: true,
  run: ({ node: at, connect }, { s, daemon }) => shown(() => connectNode(s, reachable(s, at, daemon), connect)),
});

controlOp({
  name: "t3 pair",
  summary: "create a pairing link to connect a T3 Code client to a machine's T3 Code",
  input: z.object({ node, tailscale: z.boolean().optional() }).strict(),
  needs: "store",
  loopbackOnly: true,
  run: ({ node: at, ...options }, { s, daemon }) => shown(() => pairingLinkNode(s, reachable(s, at, daemon), options)),
});

controlOp({
  name: "t3 disconnect",
  summary: "disconnect a machine's agentgate from its T3 Code",
  input: z.object({ node }).strict(),
  needs: "store",
  async run({ node: at }, { s, daemon }) {
    await shown(() => disconnectNode(s, reachable(s, at, daemon)));
    return null;
  },
});

// The app's T3 Code page asks for a sync when it opens; it runs in the background.
controlOp({
  name: "t3 sync",
  summary: "add the GitHub projects one machine's T3 Code has to every other machine's",
  input: z.object({ on: z.boolean().optional() }).strict(),
  needs: "store",
  run({ on }, { s, daemon }) {
    if (on !== undefined) patchSettings(s, { t3ProjectSync: on });
    // A daemon that is not running syncs when it starts.
    if (daemon) void daemon.handoffs.syncProjects().catch(() => {});
    const error = t3State(s).projectSyncError;
    return { on: s.settings().t3ProjectSync, ...(error && { error }) };
  },
});

controlOp({
  name: "t3 history",
  summary: "show a returning thread's messages from other machines in T3 Code (writes T3's database)",
  input: z.object({ on: z.boolean().optional() }).strict(),
  needs: "store",
  run({ on }, { s }) {
    if (on !== undefined) patchSettings(s, { t3HandoffHistory: on });
    return { on: s.settings().t3HandoffHistory };
  },
});

const handle = z.string().min(1).max(512);

controlOp({
  name: "handoff",
  summary: "move a thread with its agent session and code",
  input: z.object({ threadId: handle, node, to: handle.optional() }).strict(),
  needs: "daemon",
  run: (input, { daemon }) => shown(() => requestHandoff(handoffs(daemon), input)),
});

controlOp({
  name: "handoffs cancel",
  summary: "give up a handoff stuck waiting for its destination",
  input: z.object({ id: handle, node }).strict(),
  needs: "daemon",
  run: ({ id, node: at }, { daemon }) => shown(() => cancelHandoffOn(handoffs(daemon), id, at)),
});
