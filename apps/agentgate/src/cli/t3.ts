import type { HandoffJob, NodeThreads } from "@agentgate/protocol";
import { store } from "../store.ts";
import { cliCommand, die, initialized, management } from "./common.ts";
import { callOp } from "./ops.ts";

/** t3, threads, handoff and handoffs. Their changes are operations (ops/t3.ts); these print, and `handoff` waits. */
export const commands = [
  cliCommand({
    name: "t3",
    help: [
      [
        "t3 connect [<pairing link> | --url <url> --token <token>] [--node <node>]",
        "connect a machine's agentgate to its T3 Code; with no link, its T3 Code creates one",
      ],
      [
        "t3 pair [--tailscale] [--node <node>]",
        "create a pairing link to connect a T3 Code client to a machine's T3 Code",
      ],
      ["t3 [status] | disconnect [--node <node>]"],
      ["t3 sync [on|off]", "add the GitHub projects one machine's T3 Code has to every other machine's"],
      [
        "t3 history [on|off]",
        "show a returning thread's messages from other machines in T3 Code (writes T3's database)",
      ],
    ],
    // Every t3 command takes these, though only connect, pair and disconnect read them.
    options: {
      node: { type: "string" },
      url: { type: "string" },
      token: { type: "string" },
      tailscale: { type: "boolean" },
    },
    subs: ["status", "connect", "pair", "disconnect", "sync", "history"],
    async run([sub, ...rest], values) {
      const s = initialized(store());
      const t3 = await import("../handoff/t3.ts");
      // Another machine (--node) is set up through this machine's daemon, which forwards the link to it.
      const node = values.node && values.node !== s.nodeId ? values.node : undefined;
      const at = node ? { node } : {};
      if (sub === "connect") {
        // No link: that machine's T3 Code creates one with `t3 pair`.
        const url = values.url;
        const connect = rest[0]
          ? { pairingUrl: rest[0] }
          : url
            ? { url, token: values.token ?? die("--token is required") }
            : { create: true as const };
        const state = await callOp("t3 connect", { ...at, connect });
        const label = state.label ? ` (${state.label})` : "";
        const expires = new Date(state.expiresAt!).toISOString().slice(0, 10);
        return console.log(`connected ${node ?? "this machine"} to T3 Code${label}; the token expires ${expires}`);
      }
      if (sub === "pair") {
        const link = await callOp("t3 pair", { ...at, ...(values.tailscale && { tailscale: true }) });
        console.log(link.url);
        if (link.expiresAt) console.log(`single use, expires ${link.expiresAt}`);
        for (const note of link.notes) console.log(note);
        return;
      }
      if (sub === "disconnect") {
        await callOp("t3 disconnect", at);
        return console.log("disconnected");
      }
      if (sub === "sync") {
        if (rest[0] && rest[0] !== "on" && rest[0] !== "off") die("t3 sync [on|off]");
        const sync = await callOp("t3 sync", rest[0] ? { on: rest[0] === "on" } : {});
        const state = sync.on ? "on" : "off";
        return console.log(`T3 project sync is ${state} on every machine${sync.error ? `; here: ${sync.error}` : ""}`);
      }
      if (sub === "history") {
        if (rest[0] && rest[0] !== "on" && rest[0] !== "off") die("t3 history [on|off]");
        const history = await callOp("t3 history", rest[0] ? { on: rest[0] === "on" } : {});
        return console.log(
          `Copying a returning thread's messages into T3 Code is ${history.on ? "on" : "off"} on every machine. It writes T3 Code's own database, which T3 Code does not support; turn it off if T3 Code misbehaves after a handoff.`,
        );
      }
      const st = t3.t3State(s);
      if (!st.url) return console.log("T3 Code is not connected. With T3 Code running, run: agentgate t3 connect");

      const token = st.connected
        ? `connected, token expires ${new Date(st.expiresAt!).toISOString().slice(0, 10)}`
        : "token expired";
      const repair = st.repair ? "; pair again soon: agentgate t3 connect" : "";
      return console.log(`T3 Code${st.label ? ` ${st.label}` : ""} at ${st.url}: ${token}${repair}`);
    },
  }),
  cliCommand({
    name: "threads",
    help: [["threads [--node <node>]", "active T3 Code threads on every machine"]],
    options: { node: { type: "string" } },
    async run(_args, values) {
      initialized(store());
      const nodes = await management<NodeThreads[]>("/threads");
      for (const n of nodes.filter((n) => !values.node || n.node === values.node)) {
        const problem = n.error ? `  ${n.error}` : !n.t3?.connected ? "  T3 Code not connected" : "";
        console.log(`\n${n.node}${n.server ? " (server)" : ""}${problem}`);

        for (const thread of n.threads) {
          const state = (thread.snoozedUntil ? "snoozed" : thread.running ? "running" : "idle").padEnd(8);
          const branch = thread.branch ? `@${thread.branch}` : "";
          const notClaude = thread.claude ? "" : "  (cannot be handed off)";
          const link = thread.link ? `  ${thread.link}` : "";
          console.log(
            `  ${thread.id.padEnd(40)} ${state} ${thread.project}${branch}  ${thread.title}${notClaude}${link}`,
          );
        }
      }
      return;
    },
  }),
  cliCommand({
    name: "handoff",
    help: [["handoff <thread> [--to server|here|<node>] [--no-wait]", "move a thread with its agent session and code"]],
    options: { to: { type: "string" }, "no-wait": { type: "boolean" } },
    async run([sub], values) {
      initialized(store());
      const threadId = sub ?? die("handoff <thread> [--to server|here|<node>] [--no-wait]");
      const started = await callOp("handoff", { threadId, to: values.to ?? "server" });
      if (values["no-wait"]) return console.log(started.handoffId);
      console.log(`handing ${threadId} from ${started.node} to ${started.to} (${started.handoffId})`);
      let last = "";
      for (;;) {
        const job = await management<HandoffJob>(
          `/handoffs/${started.handoffId}?node=${encodeURIComponent(started.node)}`,
        );
        if (job.step !== last) {
          console.log(`  ${job.step}`);
          last = job.step;
        }
        if (job.status === "failed") die(`handoff failed: ${job.error}`);
        if (job.status === "imported" || job.status === "done") {
          for (const w of job.warnings) console.warn(`warning: ${w}`);
          console.log(
            job.timings
              .map((x) => `${x.step}${x.node === started.node ? "" : ` on ${x.node}`} ${(x.ms / 1000).toFixed(1)} s`)
              .join(" · "),
          );
          return console.log(`now on ${started.to} as thread ${job.destThreadId}`);
        }
        await Bun.sleep(1000);
      }
    },
  }),
  cliCommand({
    name: "handoffs",
    help: [
      ["handoffs", "recent handoffs and their state"],
      ["handoffs cancel <id> [--node <node>]", "give up a handoff stuck waiting for its destination"],
    ],
    options: { node: { type: "string" } },
    async run([sub, ...rest], values) {
      initialized(store());
      if (sub === "cancel") {
        const id = rest[0] ?? die("handoffs cancel <id> [--node <node>]");
        const r = await callOp("handoffs cancel", { id, ...(values.node && { node: values.node }) });
        return console.log(r.message);
      }
      for (const job of await management<HandoffJob[]>("/handoffs")) {
        const created = new Date(job.createdAt).toISOString().slice(0, 16);
        const error = job.error ? `\n    ${job.error}` : "";
        const warnings = job.warnings.map((warning) => `\n    warning: ${warning}`).join("");
        console.log(
          `${created}  ${job.id}  ${job.from} → ${job.to}  ${job.status.padEnd(8)} ${job.step.padEnd(9)} ${job.title ?? job.thread}${error}${warnings}`,
        );
      }
      return;
    },
  }),
];
