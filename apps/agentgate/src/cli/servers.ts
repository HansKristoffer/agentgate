import { isTruthy } from "hanzio";
import { startLogin } from "../mcp/oauth.ts";
import { presets } from "../mcp/templates.ts";
import { serverStatus, tuningNotes } from "../ops/servers.ts";
import { LOCAL_URL, store } from "../store.ts";
import { cliCommand, die, initialized } from "./common.ts";

/** `mcp presets|ls|login`; the shim (`mcp` alone) starts in cli.ts, and the writes are operations (ops/servers.ts). */
export const commands = [
  cliCommand({
    name: "mcp",
    help: [
      ["mcp", "(the stdio shim, started by Claude Code, Codex, Cursor or Antigravity)"],
      ["mcp ls | presets | login <name>"],
    ],
    subs: ["ls", "presets", "login"],
    async run([sub, ...rest]) {
      const s = initialized(store());
      if (sub === "presets") {
        for (const group of [undefined, ...new Set(presets.map((p) => p.group).filter(isTruthy))]) {
          if (group) console.log(`\n${group}`);
          for (const preset of presets.filter((p) => p.group === group)) {
            const target = preset.url ?? [preset.command, ...(preset.args ?? [])].join(" ");
            const note = preset.note ? `  (${preset.note})` : "";
            console.log(`${preset.id.padEnd(20)} ${target}${note}`);
          }
        }
        return;
      }

      if (sub === "ls") {
        const projects = s.list("project");
        for (const server of s.list("mcp")) {
          const shown = serverStatus(s, server);
          const state = shown.needsLogin
            ? "  NEEDS LOGIN"
            : shown.available
              ? "  available"
              : shown.available === false
                ? "  UNREACHABLE"
                : "";
          const used = projects.filter((p) => Object.values(p.mcp).includes(server.id)).map((p) => p.id);
          const label = server.label ? `${server.label}  ` : "";
          const loggedIn = shown.loggedIn ? "  logged in" : "";
          console.log(
            `${server.id.padEnd(20)} ${label}${shown.endpoint.padEnd(48)} ${server.mode}${loggedIn}${state}${tuningNotes(server)}  ${used.join(" ") || "(no projects)"}`,
          );
        }
        return;
      }

      // Not an operation: the sign-in returns to the caller's own address, which an operation does not see (api/servers.ts).
      if (sub === "login") {
        const id = rest[0] ?? die("mcp login <name>");
        const url = await startLogin(s, id, `${LOCAL_URL}/oauth/callback`);
        if (!url) return console.log(`${id}: logged in`);
        console.log(`Open this to log in (the daemon must be running to receive the callback):\n\n  ${url.href}\n`);
        if (process.platform === "darwin") Bun.spawn(["open", url.href]);
        return;
      }
    },
  }),
];
