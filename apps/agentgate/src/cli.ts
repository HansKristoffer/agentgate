#!/usr/bin/env bun
import type { ParseArgsOptionsConfig } from "node:util";
import { getErrorMessage } from "hanzio";
import packageInfo from "../../../package.json";
import * as accounts from "./cli/accounts.ts";
import { die, readOptions, type CliCommand } from "./cli/common.ts";
import * as desktop from "./cli/desktop.ts";
import * as nodes from "./cli/nodes.ts";
import { runOp } from "./cli/ops.ts";
import * as projects from "./cli/projects.ts";
import * as servers from "./cli/servers.ts";
import * as skills from "./cli/skills.ts";
import * as system from "./cli/system.ts";
import * as t3 from "./cli/t3.ts";
import { controlOps, longestNamed, terminalOpFor } from "./ops/index.ts";
import { store } from "./store.ts";

/** The commands that are not control operations, each family's from its file in cli/. */
const cliCommands: CliCommand[] = [
  ...system.commands,
  ...accounts.commands,
  ...servers.commands,
  ...skills.commands,
  ...projects.commands,
  ...nodes.commands,
  ...t3.commands,
  ...desktop.commands,
];

/** Every command's help lines, the CLI's own and then the operations', grouped by their first word. */
function help() {
  const lines: CliCommand["help"] = [
    ["version | --version", "print this copy's version"],
    ...cliCommands.flatMap((c) => c.help),
    ["env", "the same as env ls"],
    ...[...controlOps.values()].flatMap((op) =>
      op.terminal ? [[op.terminal.usage, op.summary] satisfies CliCommand["help"][number]] : [],
    ),
  ];
  const groups = Map.groupBy(lines, ([usage]) => usage.split(" ")[0]);
  const body = [...groups.values()].flat().map(([usage, summary = ""]) => `  ${usage.padEnd(43)} ${summary}`.trimEnd());
  return `agentgate — pooled Claude, Codex and Cursor subscriptions and per-repo MCP servers, shared over Tailscale or a relay\n\n${body.join("\n")}`;
}

/**
 * The CLI command the words name, by its name first, and its options read: only those it takes, plus `--help` and `-h`
 * everywhere. Throws the message to show for an unknown or malformed option.
 */
export function parseFor(argv: string[]) {
  const command = longestNamed(cliCommands, argv);
  const args = command ? argv.slice(command.name.split(" ").length) : argv;
  const options = { ...command?.options, help: { type: "boolean", short: "h" } } satisfies ParseArgsOptionsConfig;
  const { values, positionals } = readOptions(
    args,
    options,
    argv.find((a) => !a.startsWith("-")),
  );
  return { command, values, args: positionals };
}

async function main() {
  let argv = Bun.argv.slice(2);
  if (argv.length === 1 && ["--version", "-V", "version"].includes(argv[0]!)) return console.log(packageInfo.version);
  // Bare `env` lists, like `env ls`.
  if (argv.length === 1 && argv[0] === "env") argv = ["env", "ls"];
  // A registered operation parses its own words (ops/).
  const op = terminalOpFor(argv);
  if (op) return runOp(op, argv);
  // The shim, which Claude Code, Codex, Cursor and Antigravity start as `agentgate mcp`, must never block or print to
  // stdout: it speaks MCP there. Only the word alone starts it, so `mcp typo` prints the help instead of waiting.
  if (argv.length === 1 && argv[0] === "mcp") return (await import("./mcp/shim.ts")).runShim();

  let parsed;
  try {
    parsed = parseFor(argv);
  } catch (e) {
    console.error(getErrorMessage(e));
    process.exit(2);
  }
  const { command, values, args } = parsed;
  if (values.help || (!command && !args.length)) return console.log(help());
  if (!command || (command.subs && args[0] !== undefined && !command.subs.includes(args[0]))) return die(help());

  const s = store();
  // The daemon writes its version on its node record when it starts.
  const daemon = s.get("node", s.nodeId)?.version;
  if (daemon && daemon !== packageInfo.version && !["serve", "init", "update"].includes(command.name)) {
    console.error((await import("./update.ts")).versionNotice(daemon));
  }
  await command.run(args, values);
}

if (import.meta.main) main().catch((e) => die(String(e?.message ?? e)));
