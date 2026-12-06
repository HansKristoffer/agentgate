import {
  firstServer,
  handoffCancelSchema,
  handoffJobSchema,
  handoffTargets,
  nodeThreadsSchema,
  t3NodeStateSchema,
  t3PairingLinkSchema,
  type HandoffCancel,
  type HandoffJob,
  type NodeThreads,
  type T3NodeState,
  type T3Thread,
} from "@agentgate/protocol";
import { getErrorMessage, getUniqueValues, isTruthy, partition } from "hanzio";
import { lastSeen } from "../sync.ts";
import { defaultHome, peerCall, transport, type Handoffs } from "./jobs.ts";
import { SESSION_DRIVERS } from "./session.ts";
import { cancelHandoff, startHandoff } from "./source.ts";
import { z } from "zod";
import {
  isWorkingStatus,
  T3Error,
  providerHomes,
  connectWith,
  createPairingLink,
  disconnectT3,
  hostedThreadLink,
  t3Client,
  t3State,
  type connectInput,
  type pairingLinkInput,
} from "./t3.ts";

/** Threads on every node, and which node "server", "here" or a node id means. One rule set for the API, CLI,
 * MCP tools and app, so "To server" picks the same machine everywhere. */

// How long T3's provider instances and environment id are reused between listings.
const CACHE = 5 * 60_000;
const RECENT = 10 * 60_000;

/** A thread as `GET /peer/threads` lists it. `needsYou`: T3 holds a pending runtime request (an approval or a question)
 * for it; absent from nodes on older versions. */
type ViewThread = T3Thread & { needsYou?: boolean };

async function localThreads(h: Handoffs): Promise<ViewThread[]> {
  const t3 = t3Client(h.s);
  // The provider instances whose threads a handoff can move: Claude Code's and Codex's.
  const movableIds = () =>
    t3.rpc(async (call) =>
      (await Promise.all(SESSION_DRIVERS.map((d) => providerHomes(call, d, defaultHome(h.options, d))))).flatMap(
        (homes) => homes.map(([id]) => id),
      ),
    );
  // Without the environment id the threads are listed without links rather than not at all.
  const environment = h.cache
    .getOrSet(`environment:${t3.url}`, () => t3.environmentId(), { ttlMs: CACHE })
    .catch(() => undefined);
  const [shell, movable, environmentId] = await Promise.all([
    t3.shell(),
    h.cache.getOrSet("movable", movableIds, { ttlMs: CACHE }),
    environment,
  ]);

  // What T3's sidebar lists outside Settled: top-level threads. Subagents move with their parent. Snoozed beats
  // settled there, so a settled thread that is snoozed is listed, on the shelf.
  const now = h.s.now();
  const listed = shell.threads.filter((t) => {
    const settled = t.settledOverride === "settled";
    const subagent = t.lineage?.relationshipToParent === "subagent";
    return !subagent && (!settled || !!snoozedUntil(t, now));
  });
  const projects = new Map(shell.projects.map((p) => [p.id, projectLabel(p, shell.projects)]));
  return sidebarOrder(listed).map((t) => {
    const running = isWorkingStatus(t.status);
    const wakes = snoozedUntil(t, now);
    return {
      id: t.id,
      title: t.title,
      project: projects.get(t.projectId) ?? t.projectId,
      branch: t.branch,
      worktree: !!t.worktreePath,
      running,
      claude: movable.includes(t.providerInstanceId),
      updatedAt: t.updatedAt,
      node: h.s.nodeId,
      lastActivity: t.latestUserMessageAt ?? t.updatedAt,
      ...(running && t.activityRunStartedAt && { workingSince: t.activityRunStartedAt }),
      ...(wakes && { snoozedUntil: wakes }),
      ...(environmentId && { link: hostedThreadLink(environmentId, t.id) }),
      needsYou: t.pendingRuntimeRequest != null,
    };
  });
}

/** When the thread wakes, while it sits on T3's Snoozed shelf (isSnoozed in T3's client): a wake time still ahead, and
 * no request waiting on the user, which wakes it early.
 * ponytail: T3 also wakes a snoozed thread whose run failed or that got new input since; those stay on the shelf here. */
function snoozedUntil(t: { snoozedUntil?: string | null; pendingRuntimeRequest?: unknown }, now: number) {
  const wakes = Date.parse(t.snoozedUntil ?? "");
  return wakes > now && t.pendingRuntimeRequest == null ? t.snoozedUntil! : undefined;
}

type ProjectShell = {
  title: string;
  repositoryIdentity?: { canonicalKey?: string; displayName?: string; name?: string } | null;
};

/** T3's project label (client-runtime projectGrouping.ts deriveProjectGroupLabel) over the projects of the same
 * repository: a shared title unless it is just the repository's name, else `owner/repo`, else the name.
 * ponytail: T3 also groups projects from its other environments, which this node does not see; for a repository
 * open on several machines T3 may show the shorter name. */
function projectLabel(project: ProjectShell, all: ProjectShell[]) {
  const key = project.repositoryIdentity?.canonicalKey;
  const members = key ? all.filter((p) => p.repositoryIdentity?.canonicalKey === key) : [project];
  const unique = (values: (string | undefined)[]) => getUniqueValues(values.filter(isTruthy));
  const titles = unique(members.map((m) => m.title));
  const displayNames = unique(members.map((m) => m.repositoryIdentity?.displayName));
  const names = unique(members.map((m) => m.repositoryIdentity?.name));
  if (titles.length === 1 && !displayNames.includes(titles[0]!) && !names.includes(titles[0]!)) return titles[0]!;
  if (displayNames.length === 1) return displayNames[0]!;
  if (names.length === 1) return names[0]!;
  return project.title;
}

type Ordered = {
  id: string;
  createdAt: string;
  unsettledAt?: string | null;
  pinnedAt?: string | null;
  pinOrderKey?: string | null;
  activeOrderKey?: string | null;
};

const time = (iso?: string | null) => (iso ? Date.parse(iso) || 0 : 0);
// Order keys are fractional indexes compared code unit by code unit, as T3 does; localeCompare would differ.
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Threads the user dragged into place, in key order, and the others newest first by `anchor`. */
function arranged<T extends Ordered>(threads: T[], key: (t: T) => string | null | undefined, anchor: (t: T) => number) {
  const [keyed, loose] = partition(threads, (t) => key(t) != null);
  return {
    keyed: keyed.sort((a, b) => byCode(key(a)!, key(b)!) || a.id.localeCompare(b.id)),
    loose: loose.sort((a, b) => anchor(b) - anchor(a) || a.id.localeCompare(b.id)),
  };
}

/** T3's default sidebar order (client-runtime threadSort.ts): pinned threads first, arranged ones before the rest;
 * then the others, the rest before arranged ones. Stable while threads run, unlike updatedAt.
 * ponytail: T3's optional "Working" shelf (a client setting) is not mirrored; threads stay in their inbox place. */
export function sidebarOrder<T extends Ordered>(threads: T[]): T[] {
  const pinned = arranged(
    threads.filter((t) => t.pinnedAt),
    (t) => t.pinOrderKey,
    (t) => time(t.createdAt),
  );
  const active = arranged(
    threads.filter((t) => !t.pinnedAt),
    (t) => t.activeOrderKey,
    (t) => Math.max(time(t.createdAt), time(t.unsettledAt)),
  );
  return [...pinned.keyed, ...pinned.loose, ...active.loose, ...active.keyed];
}

/** What this node tells the others (`GET /peer/threads`): its T3 connection, active threads and recent handoffs it drove. */
export async function localView(
  h: Handoffs,
): Promise<{ t3: T3NodeState; threads: ViewThread[]; jobs: HandoffJob[]; error?: string }> {
  const recent = (j: { step: string; updatedAt: number }) =>
    !["done", "failed"].includes(j.step) || h.s.now() - j.updatedAt < RECENT;
  const jobs = h
    .list("source")
    .filter(recent)
    .map((j) => h.view(j));
  const t3 = t3State(h.s);
  if (!t3.connected) return { t3, threads: [], jobs };
  try {
    return { t3, threads: await localThreads(h), jobs };
  } catch (e) {
    return { t3: { ...t3, error: getErrorMessage(e) }, threads: [], jobs };
  }
}

/** One node's view, local or via its peer route. */
async function nodeView(h: Handoffs, n: { id: string; alwaysOn: boolean }): Promise<NodeThreads> {
  return n.id === h.s.nodeId
    ? { node: n.id, server: n.alwaysOn, online: true, ...(await localView(h)) }
    : peerView(h, n);
}

/** Every node's view. Unreachable nodes are listed with the reason instead of failing the whole answer. */
export async function allNodes(h: Handoffs): Promise<NodeThreads[]> {
  return Promise.all(h.s.list("node").map((n) => nodeView(h, n)));
}

/** A node's answer to `GET /peer/threads`. Unknown fields from newer nodes are dropped; a node whose answer does not
 * fit is listed with an error, never the reason the others go missing. */
const peerAnswer = nodeThreadsSchema.pick({ t3: true, jobs: true, error: true }).extend({
  threads: z.array(nodeThreadsSchema.shape.threads.element.extend({ needsYou: z.boolean().optional() })),
});

/** How long a node's view is reused: the app, the board and the MCP tools each read every node's at once. */
const VIEW_TTL = 2000;
const viewKey = (node: string) => `view:${node}`;

/** Drops a node's reused view once that node says its threads changed (sync.ts followPeers). */
export function forgetView(h: Handoffs, node: string) {
  h.cache.delete(viewKey(node));
}

/** Another node's view through `GET /peer/threads`, or why it cannot be read. */
async function peerView(
  h: Handoffs,
  n: { id: string; alwaysOn: boolean },
): Promise<NodeThreads & { threads: ViewThread[] }> {
  // A node heard from within the last minute counts as online.
  const online = h.s.now() - lastSeen(h.s, n.id) < 60_000;
  const base = { node: n.id, server: n.alwaysOn, online, threads: [], jobs: [] };
  if (!transport(h.s, n.id)) return { ...base, error: "not paired with this machine over Tailscale or a relay" };
  if (!online) return { ...base, error: "offline" };
  const read = () =>
    peerCall(h.s, n.id, "/threads", peerAnswer, { timeout: 8000 }).catch((e) => ({ error: getErrorMessage(e) }));
  return { ...base, ...(await h.cache.getOrSet(viewKey(n.id), read, { ttlMs: VIEW_TTL })) };
}

export async function resolveTarget(
  h: Handoffs,
  threadNode: string,
  to: string,
  views?: NodeThreads[],
): Promise<string> {
  if (to === "server") {
    const candidates =
      views ??
      (await Promise.all(
        h.s
          .list("node")
          .filter((n) => n.alwaysOn && n.id !== threadNode)
          .map((n) => nodeView(h, n)),
      ));
    const list = handoffTargets(candidates, threadNode);
    const pick = firstServer(list);
    if (pick) return pick.node;
    const servers = list.filter((t) => t.server);
    throw new T3Error(
      servers.length
        ? `no server available: ${servers.map((t) => `${t.node} (${t.reason})`).join(", ")}`
        : "no server: mark an always-on node with agentgate init --always-on or on the Machines screen",
    );
  }
  const node = to === "here" ? h.s.nodeId : to;
  if (node === threadNode) throw new T3Error(`the thread already runs on ${node}`);
  const candidates = views ?? (await Promise.all([h.s.get("node", node)].filter(isTruthy).map((n) => nodeView(h, n))));
  const target = handoffTargets(candidates, threadNode).find((t) => t.node === node);
  if (!target) throw new T3Error(`no node ${node}`);
  if (!target.available) throw new T3Error(`${node}: ${target.reason}`);
  return node;
}

/** Hand a thread on any node to `to`. The thread's own daemon drives it; "here" keeps meaning the node asked. */
export async function requestHandoff(h: Handoffs, input: { threadId: string; node?: string; to?: string }) {
  const views = input.node ? undefined : await allNodes(h);
  const node = input.node ?? views!.find((v) => v.threads.some((t) => t.id === input.threadId))?.node;
  if (!node) throw new T3Error(`no active thread ${input.threadId} on any node`);
  const to = await resolveTarget(h, node, input.to ?? "server", views);
  const handoffId =
    node === h.s.nodeId
      ? await startHandoff(h, input.threadId, to)
      : (
          await peerCall(h.s, node, "/handoff/request", z.object({ handoffId: z.string() }), {
            json: { threadId: input.threadId, to },
            timeout: 60_000,
          })
        ).handoffId;
  return { handoffId, node, to };
}

/** Connect a node's agentgate to the T3 Code next to it. For another node the pairing token travels over the peer
 * channel, like every other credential, and that node redeems it with its own T3 Code. */
export async function connectNode(h: Handoffs, node: string | undefined, input: z.infer<typeof connectInput>) {
  if (!node || node === h.s.nodeId) return connectWith(h.s, input);
  return peerCall(h.s, node, "/t3/connect", t3NodeStateSchema, { json: input, timeout: 90_000 });
}

/** A new pairing link from a node's T3 Code, to connect a T3 Code client to it. */
export async function pairingLinkNode(h: Handoffs, node: string | undefined, input: z.infer<typeof pairingLinkInput>) {
  if (!node || node === h.s.nodeId) return createPairingLink(h.s, input);
  return peerCall(h.s, node, "/t3/pairing-link", t3PairingLinkSchema, { json: input, timeout: 90_000 });
}

export async function disconnectNode(h: Handoffs, node: string | undefined) {
  if (!node || node === h.s.nodeId) return disconnectT3(h.s);
  await peerCall(h.s, node, "/t3/disconnect", z.unknown(), { method: "POST" });
}

/** A job by id, here or on the node that drives it. Falls back to this node's destination copy if the source went away. */
export async function handoffJob(h: Handoffs, id: string, node?: string): Promise<HandoffJob | undefined> {
  if (!node || node === h.s.nodeId) {
    const job = h.load("source", id) ?? h.load("destination", id);
    return job && h.view(job);
  }
  try {
    return await peerCall(h.s, node, `/handoff/${encodeURIComponent(id)}/job`, handoffJobSchema);
  } catch (e) {
    const local = h.load("destination", id);
    if (local && local.state.source === node) return h.view(local);
    throw e;
  }
}

/** Cancel a handoff that waits for its destination, here or on the node that drives it (see cancelHandoff). */
export async function cancelHandoffOn(h: Handoffs, id: string, node?: string): Promise<HandoffCancel> {
  if (!node || node === h.s.nodeId) return cancelHandoff(h, id);
  // That node asks the destination in turn, with its own deadline.
  return peerCall(h.s, node, `/handoff/${encodeURIComponent(id)}/cancel`, handoffCancelSchema, {
    method: "POST",
    timeout: 60_000,
  });
}
