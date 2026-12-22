import { statusSchema, type AccountState } from "@agentgate/protocol";
import { accountState, problems } from "@agentgate/protocol/attention";
import { hostname } from "node:os";
import packageInfo from "../../../../package.json";
import { revision } from "../configuration.ts";
import { accountStatus } from "../llm/pool.ts";
import { relayStatus, usesRelay } from "../relay.ts";
import { exportBackup, importBackup, LOCAL_URL, NODE_PROTOCOL, store } from "../store.ts";
import { lastSeen, peers, tailscale } from "../sync.ts";
import { cliCommand, die, initialized } from "./common.ts";
import { callOp } from "./ops.ts";

/** `agentgate status`'s "needs attention" block: what the user must fix by hand, the list the app's overview shows. */
export function attentionLines(st: Parameters<typeof problems>[0]) {
  const list = problems(st);
  return list.length
    ? ["", "needs attention", ...list.map((p) => `  ${p.title}${p.detail ? `: ${p.detail}` : ""}`)]
    : [];
}

const bar = (pct: number) => {
  const n = Math.round(Math.min(100, pct) / 5);
  return `${"█".repeat(n)}${"░".repeat(20 - n)} ${Math.round(pct)}%`;
};
const mins = (t?: number) => (t ? `${Math.max(0, Math.round((t - Date.now()) / 60_000))} min` : "?");
/** Disabled is left to the account's own flag, which `status` prints beside a login problem too. */
function stateFlag(state: AccountState) {
  switch (state.kind) {
    case "needs-login":
      return "NEEDS LOGIN";
    case "waiting-for-holder":
      return `waiting for ${state.holder} to refresh`;
    case "refresh-failed":
      return "REFRESH FAILED";
    case "refreshing":
      return "token expired, refreshes on the next request";
    case "exhausted":
      return `exhausted, resets in ${mins(state.until)}`;
    case "cooling":
      return `backing off (${state.reason}) for ${mins(state.until)}`;
    case "disabled":
    case "ready":
      return undefined;
  }
}

/** init, serve, status, settings, setup, service, update, export, import-backup and admin-token. */
export const commands = [
  cliCommand({
    name: "init",
    help: [["init [--always-on] [--name srv]", "create the store, name this node"]],
    options: { name: { type: "string" }, "always-on": { type: "boolean" } },
    async run(_args, values) {
      const s = store();
      const name = values.name ?? s.local("node") ?? hostname().split(".")[0]!.toLowerCase();
      const old = s.local("node");
      if (old && old !== name) {
        const isTied = peers(s).length || usesRelay(s) || s.list("credential").length || s.list("mcpCredential").length;
        if (isTied) die("cannot rename a paired node, relay member or credential holder; keep its existing name");
        s.del("node", old);
      }
      s.setLocal("node", name);
      // A new store: the first `service install` routes this machine's own Claude Code, Codex and Cursor.
      if (!old) {
        const { routingChoice } = await import("../setup.ts");
        if (!routingChoice.get(s)) routingChoice.set(s, undefined, "pending");
      }
      if (!s.local("adminToken")) s.setLocal("adminToken", crypto.randomUUID().replace(/-/g, ""));
      const ts = await tailscale();
      const prev = s.get("node", name);
      s.put("node", name, {
        id: name,
        url: ts?.url ?? prev?.url,
        alwaysOn: !!values["always-on"] || !!prev?.alwaysOn,
        protocol: NODE_PROTOCOL,
      });
      console.log(`node ${name}${values["always-on"] ? " (always on)" : ""}, store ${s.db.filename}`);
      console.log(
        ts
          ? `tailnet: ${ts.url}`
          : "Tailscale not found; the daemon will keep looking for it. Without Tailscale, connect machines with `agentgate pair --relay`.",
      );
      return;
    },
  }),
  cliCommand({
    name: "serve",
    help: [["serve", "run the daemon in the foreground"]],
    async run() {
      const s = store();
      initialized(s);
      (await import("../service.ts")).stampLogs();
      // Bun reports these on stderr without the timestamp; the daemon still exits so the service restarts it.
      for (const event of ["uncaughtException", "unhandledRejection"] as const) {
        process.on(event, (e: unknown) => {
          console.error(`${event}: ${e instanceof Error ? e.stack : String(e)}`);
          process.exit(1);
        });
      }

      const daemon = await (await import("../daemon.ts")).serve(s);
      let shuttingDown = false;
      const shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        void daemon.stop().then(() => {
          s.close();
          process.exit(0);
        });
      };
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
    },
  }),
  cliCommand({
    name: "status",
    help: [["status", "quota bars, active accounts, nodes"]],
    async run() {
      const s = store();
      initialized(s);
      // Some state (cooldowns, skill links, file sync) only the running daemon knows; without it, accounts read here.
      const res = await fetch(`${LOCAL_URL}/api/status`, { signal: AbortSignal.timeout(5000) }).catch(() => undefined);
      const up = !!res?.ok;
      const daemonStatus = res?.ok ? statusSchema.safeParse(await res.json().catch(() => undefined)).data : undefined;
      const statuses = daemonStatus?.accounts ?? s.list("account").map((a) => accountStatus(s, a));
      for (const p of ["claude", "codex", "cursor"] as const) {
        console.log(`\n${p}`);
        const accounts = statuses.filter((st) => st.account.provider === p);
        if (!accounts.length) console.log("  (no accounts)");
        for (const st of accounts) {
          const a = st.account;
          const state = accountState(st);
          const flags = [st.active && "active", a.pinned && "pinned", !a.enabled && "disabled", stateFlag(state)]
            .filter(Boolean)
            .join(", ");
          console.log(
            `  ${a.id}  ${a.label}${flags ? `  [${flags}]` : ""}  holder ${st.holder ?? "-"}, token expires in ${mins(st.expiresAt)}`,
          );
          for (const w of st.windows) {
            console.log(`    ${w.name.padEnd(10)} ${bar(w.usedPct)}  resets in ${mins(w.resetsAt)}`);
          }
          if (!st.windows.length && state.kind !== "needs-login") {
            console.log("    no quota data yet (or unrecognised quota headers)");
          }
        }
      }
      if (daemonStatus) for (const line of attentionLines(daemonStatus)) console.log(line);
      console.log("\nnodes");
      for (const n of s.list("node")) {
        const isThis = n.id === s.nodeId;
        let sync = "";
        if (!isThis) {
          const seen = lastSeen(s, n.id);
          const peer = peers(s).find((p) => p.node === n.id);
          const when = seen ? `${Math.round((Date.now() - seen) / 1000)}s ago` : "never";
          sync = `last seen ${when}, cursor ${peer?.cursor ?? "-"}${s.local(`syncError:${n.id}`) ? ", sync failed" : ""}`;
        }
        console.log(
          `  ${n.id}${isThis ? " (this node)" : ""}${n.alwaysOn ? " always-on" : ""}  ${n.url ?? ""}  ${sync}`,
        );
      }

      const relay = relayStatus(s);
      if (relay) {
        const state = `${relay.reconciling ? ", reconciling" : ""}${relay.rotating ? ", rotating" : ""}${relay.cleanupPending ? ", cleanup pending" : ""}`;
        const errors = `${relay.pushError ? `\n  upload: ${relay.pushError}` : ""}${relay.pullError ? `\n  download: ${relay.pullError}` : ""}`;
        console.log(`\nrelay ${relay.url}${relay.hosted ? " (hosted)" : ""}${state}${errors}`);
      }

      const t3 = (await import("../handoff/t3.ts")).t3State(s);
      const t3Line = !t3.url
        ? "not connected (agentgate t3 connect)"
        : t3.connected
          ? `${t3.url}${t3.repair ? ", pair again soon" : ""}`
          : "token expired, pair again";
      console.log(`\nT3 Code: ${t3Line}`);

      const setupMod = await import("../setup.ts");
      const tools = setupMod.toolsState();
      const uses = (on: boolean) => (on ? "uses agentgate" : "does not use agentgate");
      const others = [
        ["Cursor", tools.cursorMcp],
        ["Antigravity", tools.antigravityMcp],
      ] as const;
      const otherLines = others
        .filter(([, on]) => on !== undefined)
        .map(([name, on]) => `\n${name} MCP servers ${on ? "on" : "off"}`)
        .join("");
      console.log(
        `\nClaude Code ${uses(tools.claude)}, MCP servers ${tools.mcp ? "on" : "off"}\nCodex ${uses(tools.codex)}${otherLines}`,
      );
      if (!tools.claude || !tools.codex) console.log("  to route them: agentgate setup --primary");
      const restored = setupMod.mcpRestoredAt.get(s) ?? 0;
      if (tools.mcp && restored > Date.now() - 86_400_000) {
        console.log(
          `  agentgate put its MCP server back in Claude Code at ${new Date(restored).toLocaleTimeString()}; to remove it for good: agentgate setup --mcp off`,
        );
      }
      console.log(`\ndaemon: ${up ? `running at ${LOCAL_URL}` : "not running (agentgate service start)"}`);
      const lag = daemonStatus?.daemon.lag;
      if (lag) console.log(`Event loop: worst ${lag.worstMs} ms, p99 ${lag.p99Ms} ms in the last minute`);
    },
  }),
  cliCommand({
    name: "settings",
    help: [["settings show | set --file patch.json", "revision-safe partial settings edit"]],
    options: { file: { type: "string" } },
    async run([sub], values) {
      const s = store();
      initialized(s);
      if (!sub || sub === "show") return console.log(JSON.stringify(s.settings(), null, 2));
      if (sub !== "set") die("settings show | settings set --file patch.json");
      const expected = revision(s, "setting", "settings");
      const patch = await Bun.file(values.file ?? die("--file patch.json is required")).json();
      return console.log(JSON.stringify(await callOp("settings set", { revision: expected, patch }), null, 2));
    },
  }),
  cliCommand({
    name: "setup",
    help: [
      [
        "setup --primary [off] [--node <node>]",
        "route your normal ~/.claude and ~/.codex (and Cursor's and Antigravity's MCP) through agentgate, here or on a paired node; the first service install does this for you",
      ],
      [
        "setup --mcp [off]",
        "only agentgate's MCP servers, in Claude Code, Claude Desktop's Code tab, Cursor and Antigravity",
      ],
      ["setup", "separate Claude/Codex folders for T3 Code instead, and print their T3 settings"],
    ],
    options: { primary: { type: "boolean" }, mcp: { type: "boolean" }, node: { type: "string" } },
    async run([sub], values) {
      const s = store();
      const setupMod = await import("../setup.ts");
      if (values.primary && values.node) {
        initialized(s);
        const routed = await callOp("nodes route", { node: values.node, on: sub !== "off" });
        return console.log(routed.message);
      }
      if (values.primary) return console.log((await setupMod.routeHere(s, sub !== "off")).message);
      if (values.mcp) return console.log(await setupMod.mcpHere(s, sub !== "off"));
      return console.log(await setupMod.setup());
    },
  }),
  cliCommand({
    name: "service",
    help: [
      [
        "service install [--no-routing] | start | restart | stop | logs",
        "the first install also routes your own tools",
      ],
    ],
    options: { "no-routing": { type: "boolean" } },
    async run([sub], values) {
      const s = store();
      const code = await (await import("../service.ts")).service(sub ?? "");
      if (sub === "install" && code === 0) {
        const routed = await (await import("../setup.ts")).routeByDefault(s, !values["no-routing"]);
        if (routed) console.log(routed);
      }
      return process.exit(code);
    },
  }),
  cliCommand({
    name: "update",
    help: [["update [node]", "install the latest release and restart the service, here or on a paired node"]],
    async run([sub]) {
      const s = store();
      if (sub) {
        initialized(s);
        const r = await callOp("nodes update", { node: sub });
        if (!r.version) return console.log(`${sub} is up to date`);
        if (!r.restarting)
          return console.log(`${sub} installed agentgate ${r.version}; restart agentgate there to use it`);

        console.log(`${sub} installed agentgate ${r.version} and is restarting`);
        const back = await (await import("../update.ts")).waitForVersion(s, sub, r.version);
        return console.log(
          back ? `${sub} runs agentgate ${r.version}` : `${sub} is still restarting; check with agentgate nodes`,
        );
      }
      const update = await import("../update.ts");
      const { target, version, restart } = await update.updateSelf().catch((e: Error) => die(e.message));
      console.log(version ? `installed agentgate ${version} at ${target}` : "agentgate is up to date");
      // A global npm or bun install that PATH finds first would keep running the old CLI.
      const copy = update.pathCopy();
      const latest = version ?? packageInfo.version;
      if (copy && copy.version !== latest) {
        const command = copy.install(latest);
        console.log(`${copy.path} is agentgate ${copy.version ?? "(unknown)"}; running ${command.join(" ")}`);
        let ok = false;
        try {
          ok = Bun.spawnSync(command, { stdio: ["ignore", "inherit", "inherit"] }).exitCode === 0;
        } catch {
          // A command that cannot start is a failure, reported below.
        }
        if (!ok) console.log(`that failed; run it yourself: ${command.join(" ")}`);
      }
      if (!version) return;
      if (restart) {
        const code = await (await import("../service.ts")).service("restart");
        if (code === 0 && s.local("node")) {
          const back = await update.waitForVersion(s, s.nodeId, version);
          console.log(
            back ? `this node runs agentgate ${version}` : "agentgate is still restarting; check with agentgate nodes",
          );
        }
        return process.exit(code);
      }
      return console.log("restart agentgate to use it");
    },
  }),
  cliCommand({
    name: "export",
    help: [["export [--no-secrets] > backup.json", "a backup of this store, with secrets unless --no-secrets"]],
    options: { "no-secrets": { type: "boolean" } },
    async run(_args, values) {
      const s = store();
      return console.log(JSON.stringify(exportBackup(s, !values["no-secrets"]), null, 2));
    },
  }),
  cliCommand({
    name: "import-backup",
    help: [["import-backup backup.json", "restore a backup into this store; logins that work here stay"]],
    async run([sub]) {
      const s = store();
      const { restored, kept } = importBackup(s, await Bun.file(sub ?? die("import-backup <file>")).json());
      const left = kept ? `; left ${kept} that are current here, such as working logins` : "";
      return console.log(`restored ${restored} records${left}`);
    },
  }),
  cliCommand({
    name: "admin-token",
    help: [["admin-token", "print the token for native app control over the tailnet"]],
    async run() {
      const s = store();
      return console.log(initialized(s).local("adminToken"));
    },
  }),
];
