import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Alert, Button, toast } from "@heroui/react";
import { isTruthy, typedSwitch, typedSwitchGroup } from "hanzio";
import { ArrowLeft, ArrowRight, Copy, GitBranch, LoaderCircle, Monitor, SquareTerminal } from "lucide-react";
import {
  firstServer,
  handoffCancelSchema,
  handoffJobSchema,
  handoffTargets,
  nodeThreadsSchema,
  type HandoffJob,
  type NodeThreads,
  type T3PairingLink,
  type T3Thread,
} from "@agentgate/protocol";
import { problems } from "@agentgate/protocol/attention";
import {
  Badge,
  Disclosure,
  Empty,
  Field,
  HeaderActions,
  Modal,
  Panel,
  RowMenu,
  Toggle,
  ActionButton,
} from "../components/ui.tsx";
import type { ViewProps } from "../types.ts";
import { openExternal, request } from "../api.ts";
import { ago, elapsed, field, since } from "./utils.ts";
import { useDaemon } from "../useDaemon.ts";

type Started = { handoffId: string; node: string };

const STEPS: Record<string, string> = {
  resolve: "Starting",
  stop: "Stopping agent",
  package: "Packing code and session",
  send: "Sending",
  finish: "Archiving here",
};
const TIMINGS: Record<string, string> = {
  resolve: "Resolve",
  stop: "Stop",
  package: "Pack",
  send: "Send",
  prepare: "Prepare",
  apply: "Apply code",
  place: "Place session",
  import: "Import",
  setup: "Setup",
  ready: "Ready",
  continue: "Continue",
};
const SHOW_FINISHED = 60_000;

const timings = (job: HandoffJob) =>
  job.timings
    .filter((t) => TIMINGS[t.step])
    .map((t) => `${TIMINGS[t.step]}${t.node === job.from ? "" : ` on ${t.node}`} ${(t.ms / 1000).toFixed(1)} s`)
    .join(" · ");

/** What a handoff is doing, or how it ended. B prepares while A stops and packs, so those steps mention it. */
function progress(j: HandoffJob) {
  if (j.status === "failed") return `Failed: ${j.error}`;
  if (j.status !== "running") return `Running on ${j.to} · ${ago(j.updatedAt)}`;
  const step = j.step === "await" ? `Importing on ${j.to}` : (STEPS[j.step] ?? j.step);
  return ["resolve", "stop", "package"].includes(j.step) ? `${step} · Preparing ${j.to}` : step;
}

function connection(v: NodeThreads) {
  if (v.error) return v.error;
  if (!v.t3?.url) return "Not connected";
  if (!v.t3.connected) return "Re-pair needed";
  if (v.t3.error) return v.t3.error;
  const days = Math.max(0, Math.floor(((v.t3.expiresAt ?? 0) - Date.now()) / 86_400_000));
  return v.t3.repair ? `Token expires in ${days} days, pair again` : "Connected";
}

const needsT3 = (v: NodeThreads) => !v.t3?.connected || !!v.t3.repair;

/** Why a machine's T3 Code can't be connected or paired from here. Both move a pairing token, so only the app on this
 * machine offers them (the API refuses remote callers too), and only for a machine whose daemon answers. */
function cannotConnect(v: NodeThreads, local: boolean) {
  if (!local) return "Connect T3 Code from the app on this machine; a remote connection can't move pairing links";
  return v.error ? `${v.error}. Pair it with this machine first (Machines page).` : undefined;
}

/** Each machine's T3 Code connection, and connecting it, from here or for another machine. Each machine's T3 Code
 * creates its own pairing links (`t3 pair`): agentgate redeems one to connect, or shows one to connect a T3 Code client. */
function MachinesDialog({
  views,
  here,
  local,
  conn,
  perform,
  connected,
  close,
}: Pick<ViewProps, "local" | "perform"> & {
  views: NodeThreads[];
  here: string;
  conn: ViewProps["connection"];
  connected: () => Promise<void>;
  close: () => void;
}) {
  // The machine whose paste form is open: the way to connect when its T3 Code can't create a link itself.
  const [pairingNode, setPairingNode] = useState<string>();
  const [link, setLink] = useState<T3PairingLink & { node: string }>();
  const elsewhere = pairingNode !== here;
  const at = (node: string) => `?node=${encodeURIComponent(node)}`;

  const connect = (node: string) =>
    perform(async () => {
      try {
        await request(conn, `/t3/connect${at(node)}`, "POST", { create: true });
      } catch (e) {
        setPairingNode(node);
        throw e;
      }
      setPairingNode(undefined);
      await connected();
    }, `T3 Code connected on ${node}`);
  const createLink = (node: string, tailscale: boolean) =>
    perform(async () => {
      setLink({
        node,
        ...(await request<T3PairingLink>(conn, `/t3/pairing-link${at(node)}`, "POST", tailscale ? { tailscale } : {})),
      });
    });

  const submit = (e: FormEvent<HTMLFormElement>, node: string) => {
    e.preventDefault();
    const pairingUrl = field(new FormData(e.currentTarget), "pairingUrl");
    void perform(async () => {
      await request(conn, `/t3/connect?node=${encodeURIComponent(node)}`, "POST", { pairingUrl });
      await connected();
      close();
    }, `T3 Code connected on ${node}`);
  };
  const disconnect = (node: string) =>
    perform(async () => {
      await request(conn, `/t3?node=${encodeURIComponent(node)}`, "DELETE");
      await connected();
    }, `T3 Code disconnected on ${node}`);

  return (
    <Modal title="Machines" close={close}>
      <p className="muted">
        Each machine's agentgate talks to the T3 Code running next to it. Set up any of them from here.
      </p>
      <Panel>
        {views.map((v) => (
          <div className="item" key={v.node}>
            <div className="machine-icon">
              <Monitor size={16} />
            </div>
            <div className="grow">
              {/* Wrapping puts the badges under a long name instead of squeezing it a few letters per line. */}
              <div className="row wrap">
                <strong>{v.node}</strong>
                {v.node === here && <Badge>This machine</Badge>}
                {v.server && <Badge>Server</Badge>}
              </div>
              <small>
                {connection(v)}
                {v.t3?.label ? ` · ${v.t3.label}` : ""}
              </small>
            </div>
            {needsT3(v) ? (
              <span title={cannotConnect(v, local)}>
                <Button
                  size="sm"
                  variant="tertiary"
                  isDisabled={!!cannotConnect(v, local)}
                  onPress={() => void connect(v.node)}
                >
                  Connect T3 Code
                </Button>
              </span>
            ) : (
              <Badge good={!v.error}>{v.error ? "Unavailable" : "Connected"}</Badge>
            )}
            {(!cannotConnect(v, local) || (v.t3?.url && !v.error)) && (
              <RowMenu
                label={`More for ${v.node}`}
                items={[
                  !cannotConnect(v, local) && {
                    label: "Create pairing link",
                    onAction: () => void createLink(v.node, false),
                  },
                  !cannotConnect(v, local) && {
                    label: "Create pairing link over Tailscale",
                    onAction: () => void createLink(v.node, true),
                  },
                  !cannotConnect(v, local) && {
                    label: "Connect with a pasted link",
                    onAction: () => setPairingNode(v.node),
                  },
                  !!v.t3?.url &&
                    !v.error && { label: "Disconnect T3 Code", danger: true, onAction: () => void disconnect(v.node) },
                ]}
              />
            )}
          </div>
        ))}
      </Panel>
      {link && (
        <Panel title={`Pairing link for ${link.node}`}>
          <div className="item">
            <span className="grow">
              <small>
                <code>{link.url}</code>
              </small>
              <small>
                Open it in T3 Code on the machine you connect from, under Settings → Connections. It works once
                {link.expiresAt
                  ? `, until ${new Date(link.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
                  : ""}
                .
              </small>
              {link.notes.map((n) => (
                <small key={n}>{n}</small>
              ))}
            </span>
            <Button
              isIconOnly
              size="sm"
              variant="ghost"
              aria-label="Copy pairing link"
              onPress={() => void perform(() => navigator.clipboard.writeText(link.url), "Pairing link copied")}
            >
              <Copy size={15} />
            </Button>
          </div>
        </Panel>
      )}
      {pairingNode && (
        <>
          <ol className="steps">
            <li>
              <strong>Turn on Network access in T3 Code{elsewhere ? ` on ${pairingNode}` : ""}</strong>
              <p>
                Settings → Connections. T3 Code only offers pairing links while it is on. agentgate itself connects on
                that machine only.
              </p>
            </li>
            <li>
              <strong>Create a pairing link there</strong>
              <p>
                Authorized clients → Create link. Name it Agentgate and choose Standard: agentgate needs to view and
                operate threads, not to manage access or the relay.
              </p>
            </li>
            <li>
              <strong>Paste it below within five minutes</strong>
              <p>
                Any of the links works
                {elsewhere ? `; agentgate sends it to ${pairingNode} over your paired connection` : ""}. Then you can
                turn Network access off again; agentgate keeps working for 30 days and tells you when to pair again.
              </p>
            </li>
          </ol>
          <Panel>
            <form className="item" onSubmit={(e) => submit(e, pairingNode)}>
              <Field
                className="field grow"
                label={`Pairing link from ${pairingNode}`}
                name="pairingUrl"
                isRequired
                placeholder="http://192.168.1.10:3773/pair#token=…"
              />
              <Button type="submit" size="sm">
                Connect
              </Button>
            </form>
          </Panel>
        </>
      )}
    </Modal>
  );
}

/** When a snoozed thread wakes, as T3 says it: a time today, a weekday and time later on. "Indefinitely" is year 9999. */
function wakeLabel(iso: string) {
  const at = new Date(iso);
  if (at.getFullYear() >= 9999) return "Snoozed";
  const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const today = at.toDateString() === new Date().toDateString();
  return `Until ${today ? time : `${at.toLocaleDateString([], { weekday: "short" })} ${time}`}`;
}

/** A thread laid out cleanly with project + status, title, and branch · machine. */
function ThreadRow({
  thread: t,
  machine,
  here,
  action,
}: {
  thread: T3Thread;
  machine: NodeThreads;
  here: string;
  action: ReactNode;
}) {
  const where = machine.node === here ? " (this machine)" : machine.server ? " (server)" : "";
  return (
    <div className="item">
      <div className="grow thread">
        <div className="thread-line">
          <span>
            <span>{t.project}</span>
          </span>
          {t.snoozedUntil ? (
            <span>{wakeLabel(t.snoozedUntil)}</span>
          ) : t.running ? (
            <span className="working">
              <LoaderCircle size={12} className="spin" />
              Working{t.workingSince ? ` ${elapsed(t.workingSince)}` : ""}
            </span>
          ) : (
            <span>{since(t.lastActivity)}</span>
          )}
        </div>
        <strong>{t.title}</strong>
        <div className="thread-line thread-meta">
          <span>
            <GitBranch size={12} />
            <span>{t.branch ?? "Main checkout"}</span>
          </span>
          <span>
            <Monitor size={12} />
            <span>
              {machine.node}
              {where}
            </span>
          </span>
        </div>
      </div>
      {t.link && (
        <Button size="sm" variant="tertiary" onPress={() => void openExternal(t.link!)}>
          <SquareTerminal size={14} />
          Open
        </Button>
      )}
      {action}
    </div>
  );
}

/** The handoffs this app started on each daemon (by URL), until they finish, and their last answers: the node driving
 * one may stop listing it while it runs. Outside the view, so leaving the page and coming back keeps following them. */
const tracking = new Map<string, { started: Started[]; jobs: Record<string, HandoffJob> }>();
function trackingOf(url: string) {
  let track = tracking.get(url);
  if (!track) tracking.set(url, (track = { started: [], jobs: {} }));
  return track;
}

/** Threads on every machine with one action each: "To here" for a thread elsewhere, "To server" for one here. */
export function T3Code({ data, connection: conn, perform, local }: ViewProps) {
  const [machinesOpen, setMachinesOpen] = useState(false);
  const here = data.node;
  const track = trackingOf(conn.url);
  const [following, setFollowing] = useState(track.started.length > 0);
  const read = async () => {
    // Validated like status: the daemon may be another machine's, on another version.
    const parsed = nodeThreadsSchema.array().safeParse(await request(conn, "/threads"));
    if (!parsed.success)
      throw new Error("A machine returned incompatible thread data. Update Agentgate on every machine.");
    const job = async (s: Started) => {
      const answer = await request(conn, `/handoffs/${s.handoffId}?node=${encodeURIComponent(s.node)}`).catch(
        () => undefined,
      );
      return handoffJobSchema.safeParse(answer).data;
    };
    const found = (await Promise.all(track.started.map(job))).filter(isTruthy);
    for (const j of found) track.jobs[j.id] = j;
    const finished = new Set(found.filter((j) => j.status !== "running").map((j) => j.id));
    track.started = track.started.filter((s) => !finished.has(s.handoffId));
    setFollowing(track.started.length > 0);
    return { nodes: parsed.data, jobs: { ...track.jobs } };
  };
  const threads = useDaemon(read, {
    topics: ["threads"],
    key: "threads",
    every: following ? 1_500 : 15_000,
    staleTime: following ? 0 : 5_000,
  });
  const { error, reload } = threads;
  // Opening the page catches T3 Code up with projects added on other machines.
  useEffect(() => {
    if (data.settings.t3ProjectSync) void request(conn, "/t3/projects/sync", "POST").catch(() => {});
  }, [conn]);

  const views = threads.data?.nodes ?? [];
  // A job may come from the listing and from this app's own tracking; the newer copy wins.
  const all = new Map<string, HandoffJob>();
  for (const j of [...views.flatMap((v) => v.jobs), ...Object.values(threads.data?.jobs ?? {})]) {
    if ((all.get(j.id)?.updatedAt ?? 0) <= j.updatedAt) all.set(j.id, j);
  }
  const recent = [...all.values()].filter(
    (j) => j.role === "source" && (j.status === "running" || Date.now() - j.updatedAt < SHOW_FINISHED),
  );
  const runningFor = (t: T3Thread) =>
    recent.find((j) => j.thread === t.id && j.from === t.node && j.status === "running");
  const listed = views.flatMap((v) => v.threads.map((t) => ({ t, v })));
  const snoozed = listed
    .filter(({ t }) => t.snoozedUntil)
    .sort((a, b) => Date.parse(a.t.snoozedUntil!) - Date.parse(b.t.snoozedUntil!));
  const servers = views.filter((v) => v.server);
  const self = views.find((v) => v.node === here);
  const online = views.filter((v) => v.online).length;
  const canConnect = !!self && !cannotConnect(self, local) && needsT3(self);
  // The same warning Overview shows, from each machine's own report rather than the threads listing, which leaves out
  // machines that don't answer and flags machines without T3 Code.
  const noT3 = problems(data).find((p) => p.key === "t3");

  // Precompute handoff targets once per node instead of once per thread.
  const targetsByNode = useMemo(() => new Map(views.map((v) => [v.node, handoffTargets(views, v.node)])), [views]);

  const action = (t: T3Thread) => {
    const list = targetsByNode.get(t.node) ?? [];
    const toHere = t.node !== here;
    const target = toHere ? list.find((x) => x.node === here) : firstServer(list);
    if (!toHere && !list.some((x) => x.server)) return null; // no other server: nothing to offer
    const job = runningFor(t);
    const reason = !t.claude
      ? "Only Claude Code and Codex threads can be handed off"
      : job
        ? "A handoff of this thread is already running"
        : !target
          ? list
              .filter((x) => x.server)
              .map((x) => `${x.node}: ${x.reason}`)
              .join("; ")
          : !target.available
            ? target.reason
            : undefined;
    return (
      <span title={reason}>
        <ActionButton
          size="sm"
          variant="tertiary"
          isDisabled={!!reason}
          pendingKey={`handoff:${t.id}`}
          onPress={() =>
            void perform(
              async () => {
                const body = { threadId: t.id, node: t.node, to: toHere ? "here" : "server" };
                const r = await request<Started>(conn, "/handoffs", "POST", body);
                track.started.push({ handoffId: r.handoffId, node: r.node });
                setFollowing(true);
                void reload();
                toast(`Handing ${t.title} to ${toHere ? here : target!.node}`);
              },
              undefined,
              `handoff:${t.id}`,
            )
          }
        >
          {/* The arrow points where the thread goes: back to this machine, or off to the server. */}
          {toHere ? (
            <>
              <ArrowLeft size={14} />
              To here
            </>
          ) : (
            <>
              To server
              <ArrowRight size={14} />
            </>
          )}
        </ActionButton>
      </span>
    );
  };

  return (
    <>
      <HeaderActions>
        <Button size="sm" variant="tertiary" onPress={() => setMachinesOpen(true)}>
          <Monitor size={15} />
          {threads.data ? `Machines (${online}/${views.length})` : "Machines"}
        </Button>
      </HeaderActions>
      {machinesOpen && (
        <MachinesDialog
          views={views}
          here={here}
          local={local}
          conn={conn}
          perform={perform}
          connected={reload}
          close={() => setMachinesOpen(false)}
        />
      )}
      {noT3 && (
        <Alert status="warning" className="callout">
          <Alert.Content>
            <Alert.Title>{noT3.title}</Alert.Title>
            <Alert.Description>
              Projects there don't sync with your other machines, and threads there can't be handed off.
            </Alert.Description>
          </Alert.Content>
          <Button size="sm" onPress={() => setMachinesOpen(true)}>
            Connect
          </Button>
        </Alert>
      )}
      {recent.length > 0 && (
        <Panel title="Recent handoffs">
          {recent.map((j) => (
            <div className="item" key={j.id}>
              <div className="grow">
                <strong>{j.title ?? j.thread}</strong>
                <small>
                  {j.from} → {j.to} · {progress(j)}
                </small>
                {j.status !== "running" && j.status !== "failed" && <small>{timings(j)}</small>}
                {j.warnings.map((w) => (
                  <small key={w}>{w}</small>
                ))}
              </div>
              {/* A destination that went away leaves the source waiting; giving up lets the thread move again. */}
              {j.status === "running" && j.step === "await" && (
                <ActionButton
                  size="sm"
                  variant="tertiary"
                  pendingKey={`handoff-cancel:${j.id}`}
                  onPress={() =>
                    void perform(
                      async () => {
                        const path = `/handoffs/${j.id}/cancel?node=${encodeURIComponent(j.node)}`;
                        toast(handoffCancelSchema.parse(await request(conn, path, "POST")).message);
                        await reload();
                      },
                      undefined,
                      `handoff-cancel:${j.id}`,
                    )
                  }
                >
                  Cancel
                </ActionButton>
              )}
              <Badge good={j.status === "imported" || j.status === "done"}>
                {typedSwitch(j.status, {
                  running: () => "Moving",
                  failed: () => "Failed",
                  ...typedSwitchGroup(j.status, ["imported", "done"], () => "Done"),
                })}
              </Badge>
            </div>
          ))}
        </Panel>
      )}
      <Panel
        title="Active threads"
        foot={
          threads.data && !servers.length
            ? "Mark a machine as always on (in its ⋯ menu on Machines) to use To server."
            : undefined
        }
      >
        {error && (
          <div className="item">
            <small>{error}</small>
          </div>
        )}
        {!threads.data ? (
          // Before the first answer: whether T3 Code is connected is not known yet.
          !error && <Empty>Loading threads…</Empty>
        ) : !views.some((v) => v.threads.length) ? (
          <Empty>
            <SquareTerminal size={22} />
            <strong>
              {self?.t3?.connected ? "No active threads" : "Connect T3 Code on this machine to see its threads"}
            </strong>
            {canConnect && (
              <Button size="sm" variant="tertiary" onPress={() => setMachinesOpen(true)}>
                Connect T3 Code
              </Button>
            )}
          </Empty>
        ) : (
          <>
            {listed
              .filter(({ t }) => !t.snoozedUntil)
              .map(({ t, v }) => (
                <ThreadRow key={`${v.node}:${t.id}`} thread={t} machine={v} here={here} action={action(t)} />
              ))}
            {snoozed.length > 0 && (
              // Folded away like T3's own Snoozed shelf, soonest to wake first.
              <Disclosure summary={`Snoozed ${snoozed.length}`}>
                {snoozed.map(({ t, v }) => (
                  <ThreadRow key={`${v.node}:${t.id}`} thread={t} machine={v} here={here} action={action(t)} />
                ))}
              </Disclosure>
            )}
          </>
        )}
      </Panel>
      <Panel title="Options">
        <Toggle
          label="Keep projects in sync"
          description="Every machine with T3 Code connected adds the GitHub projects your other machines have, cloning them into its clone folder. Removing a project stays on that machine."
          isSelected={data.settings.t3ProjectSync}
          onChange={(on) =>
            perform(
              // One key needs no revision, so a change to another setting never refuses this toggle.
              () => request(conn, "/settings", "PATCH", { patch: { t3ProjectSync: on } }),
              undefined,
              "t3ProjectSync",
            )
          }
        />
        {views
          .filter((v) => v.t3?.projectSyncError)
          .map((v) => (
            <div className="item" key={v.node}>
              <small>
                {v.node}: {v.t3?.projectSyncError}
              </small>
            </div>
          ))}
        <Toggle
          label="Show messages from other machines"
          description="A thread that comes back shows the messages it got on your other machines. agentgate writes them into T3 Code's own database, which T3 Code does not support; turn this off if T3 Code misbehaves after a handoff."
          isSelected={data.settings.t3HandoffHistory}
          onChange={(on) =>
            perform(
              () => request(conn, "/settings", "PATCH", { patch: { t3HandoffHistory: on } }),
              undefined,
              "t3HandoffHistory",
            )
          }
        />
      </Panel>
    </>
  );
}
