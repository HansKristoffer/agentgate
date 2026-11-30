#!/usr/bin/env bun
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { getErrorMessage } from "hanzio";
import packageInfo from "../../../package.json";
import * as accounts from "./cli/accounts.ts";
import { die, ShowHelp, type Run } from "./cli/common.ts";
import * as desktop from "./cli/desktop.ts";
import * as nodes from "./cli/nodes.ts";
import { runOp } from "./cli/ops.ts";
import * as projects from "./cli/projects.ts";
import * as servers from "./cli/servers.ts";
import * as skills from "./cli/skills.ts";
import * as system from "./cli/system.ts";
import * as t3 from "./cli/t3.ts";
import { controlOps, terminalOpFor } from "./ops/index.ts";
import { store } from "./store.ts";
import { LOGIN_KINDS, sharedLoginIds, signInLoginIds } from "@agentgate/protocol";

const HELP = `agentgate — pooled Claude, Codex and Cursor subscriptions and per-repo MCP servers, shared over Tailscale or a relay

  init [--always-on] [--name srv]             create the store, name this node
  serve                                       run the daemon in the foreground
  version | --version                         print this copy's version
  status                                      quota bars, active accounts, nodes
  login claude|codex|cursor [--label work]    log in in a temporary dir and import it (cursor: browser sign-in)
  accounts                                    list the pooled accounts
  accounts quota|verify|models|refresh|reset-cooldown <id> [...] (daemon operations)
  accounts verify <id> --probe --model <model>  quota-consuming inference check
  settings show | set --file patch.json      revision-safe partial settings edit
  proxy route <claude|codex|cursor> [--model <id>]   explain selection without sending traffic
  proxy capabilities                         daemon version and provider features
  requests [<request-id>|export] [--provider|--account|--model|--outcome|--failure|--search]
                                             structured local request diagnostics
  tokens [today|7d|30d|all]                  tokens used per model on this machine (default: today)
  mcp                                         (the stdio shim, started by Claude Code, Codex, Cursor or Antigravity)
  mcp ls | presets | login <name>
  skills find <query>                         search skills.sh
  skills add <owner/repo|url|folder> [--skill <name>] [--project <owner/repo|*> ...] [--yes]
                                              show the preview and security audit, then install once you agree
  skills [ls] | show <name> | repo [ls]
  skills prepare [checkout] [--project <owner/repo>] register and apply links before launch
  skills conflicts                            skill folders that clash with Agentgate's copy, and the ones you kept
  project ls | show <owner/repo>              projects, and a project's tool prefixes and revision
  project files ls | cat <path>               in a checkout: its synced gitignored files (.env.local), or one's contents
  remote ls | show @name                      virtual projects' endpoints, or one's URL and secret
  nodes                                       paired machines, how each connects, and pending updates
  relay [status]                              relay sync state and errors
  t3 connect [<pairing link> | --url <url> --token <token>] [--node <node>]   connect a machine's agentgate to its T3 Code; with no link, its T3 Code creates one
  t3 pair [--tailscale] [--node <node>]   create a pairing link to connect a T3 Code client to a machine's T3 Code
  t3 [status] | disconnect [--node <node>]
  t3 sync [on|off]                            add the GitHub projects one machine's T3 Code has to every other machine's
  t3 history [on|off]                         show a returning thread's messages from other machines in T3 Code (writes T3's database)
  threads [--node <node>]                     active T3 Code threads on every machine
  handoff <thread> [--to server|here|<node>] [--no-wait]   move a thread with its Claude session and code
  handoffs                                    recent handoffs and their state
  handoffs cancel <id> [--node <node>]        give up a handoff stuck waiting for its destination
  logins                                      logins shared with every machine: ${sharedLoginIds.map((id) => LOGIN_KINDS[id].name).join(", ")}
  logins share [${sharedLoginIds.join("|")}]   share this machine's logins; every machine signs in with them
  logins signin ${signInLoginIds.join("|")}   sign in here again in the browser (gcloud: gcloud auth application-default login), then share it
  logins signin infisical [profile] [--new]   an Infisical CLI profile (default: the next expired one), or with --new another account or organization as a new profile
  logins remove infisical <profile>           delete an Infisical CLI profile here and revoke its session, then share the rest
  logins forget ${sharedLoginIds.join("|")}   stop sharing (machines stay signed in)
  logins identity --client-id <id> [--site <url>]   an Infisical machine identity for every machine (asks for the secret; the site defaults to the Infisical CLI's)
  logins forget infisical-identity            remove it from every machine
  env [ls]                                    shell variables shared with every machine (names only)
  env set NAME | rm NAME... | get NAME        set one (asks for the value, or reads stdin), remove some, or print one
  env setup [--undo]                          load them in this machine's shells, as the daemon does by itself (--undo: stop)
  setup --primary [off] [--node <node>]       route your normal ~/.claude and ~/.codex (and Cursor's and Antigravity's MCP) through agentgate,
                                              here or on a paired node; the first service install does this for you
  setup --mcp [off]                           only agentgate's MCP servers, in Claude Code, Claude Desktop's Code tab, Cursor and Antigravity
  setup                                       separate Claude/Codex folders for T3 Code instead, and print their T3 settings
  desktop                                     Claude Desktop: mode, account in use, saved logins (macOS)
  desktop add [email] | use <account> | capture | forget <account>
  desktop gateway on|off                      Desktop's Code tab uses the pool (no Chat, separate profile)
  service install [--no-routing] | start | restart | stop | logs   the first install also routes your own tools
  update [node]                               install the latest release and restart the service, here or on a paired node
  export [--no-secrets] > backup.json | import-backup backup.json
  admin-token                                 print the token for native app control over the tailnet
${[...controlOps.values()]
  .flatMap((op) => (op.terminal ? [`  ${op.terminal.usage.padEnd(43)} ${op.summary}`] : []))
  .join("\n")}`;

const OPTIONS = {
  name: { type: "string" },
  model: { type: "string" },
  provider: { type: "string" },
  account: { type: "string" },
  outcome: { type: "string" },
  failure: { type: "string" },
  search: { type: "string" },
  since: { type: "string" },
  until: { type: "string" },
  limit: { type: "string" },
  cursor: { type: "string" },
  probe: { type: "boolean" },
  "always-on": { type: "boolean" },
  node: { type: "string" },
  label: { type: "string" },
  from: { type: "string" },
  "no-secrets": { type: "boolean" },
  primary: { type: "boolean" },
  mcp: { type: "boolean" },
  skill: { type: "string" },
  project: { type: "string", multiple: true },
  file: { type: "string" },
  tailscale: { type: "boolean" },
  "client-id": { type: "string" },
  new: { type: "boolean" },
  site: { type: "string" },
  to: { type: "string" },
  url: { type: "string" },
  token: { type: "string" },
  "no-wait": { type: "boolean" },
  "no-routing": { type: "boolean" },
  yes: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} satisfies ParseArgsOptionsConfig;

/** The options each command reads; `--help` works everywhere. */
const COMMAND_OPTIONS: Record<string, (keyof typeof OPTIONS)[]> = {
  init: ["name", "always-on"],
  login: ["label"],
  accounts: ["probe", "model"],
  settings: ["file"],
  proxy: ["model"],
  requests: ["provider", "account", "model", "outcome", "failure", "search", "since", "until", "limit", "cursor"],
  skills: ["skill", "project", "yes"],
  logins: ["client-id", "site", "new"],
  t3: ["node", "url", "token", "tailscale"],
  threads: ["node"],
  handoff: ["to", "no-wait"],
  handoffs: ["node"],
  setup: ["primary", "mcp", "node"],
  service: ["no-routing"],
  export: ["no-secrets"],
};

/**
 * Parses argv against only the options its command reads, so a misspelt flag fails instead of being ignored
 * (`export --no-secret` once exported secrets). Throws the message to show.
 */
export function parseFor(argv: string[]) {
  const command = argv.find((a) => !a.startsWith("-"));
  const options: ParseArgsOptionsConfig = { help: OPTIONS.help };
  for (const key of COMMAND_OPTIONS[command ?? ""] ?? []) options[key] = OPTIONS[key];
  // Not strict, so the tokens can be checked here with messages that name the command.
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    options,
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const usage = command ? `"agentgate ${command}"` : '"agentgate"';
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    const type = options[token.name]?.type;
    if (!type) throw new Error(`Unknown option ${token.rawName} for ${usage}`);
    // Non-strict parsing takes the next word as the value even when it is a flag: `init --name --always-on`.
    const flagAsValue = !token.inlineValue && token.value?.startsWith("-");
    if (type === "string" && (token.value === undefined || flagAsValue)) {
      throw new Error(`${token.rawName} needs a value for ${usage}`);
    }
    if (type === "boolean" && token.value !== undefined) {
      throw new Error(`${token.rawName} takes no value for ${usage}`);
    }
  }
  return { values, positionals };
}

/** Which family runs each command (cli/). */
const FAMILIES: Record<string, Run> = {
  login: accounts.run,
  accounts: accounts.run,
  proxy: accounts.run,
  tokens: accounts.run,
  requests: accounts.run,
  logins: accounts.run,
  mcp: servers.run,
  skills: skills.run,
  project: projects.run,
  remote: projects.run,
  nodes: nodes.run,
  relay: nodes.run,
  desktop: desktop.run,
  t3: t3.run,
  threads: t3.run,
  handoff: t3.run,
  handoffs: t3.run,
  init: system.run,
  serve: system.run,
  status: system.run,
  settings: system.run,
  setup: system.run,
  service: system.run,
  update: system.run,
  export: system.run,
  "import-backup": system.run,
  "admin-token": system.run,
};

async function main() {
  let argv = Bun.argv.slice(2);
  if (argv.length === 1 && ["--version", "-V", "version"].includes(argv[0]!)) return console.log(packageInfo.version);
  // Bare `env` lists, like `env ls`.
  if (argv.length === 1 && argv[0] === "env") argv = ["env", "ls"];
  // A registered operation parses its own words (ops/).
  const op = terminalOpFor(argv);
  if (op) return runOp(op, argv);

  let parsed;
  try {
    parsed = parseFor(argv);
  } catch (e) {
    console.error(getErrorMessage(e));
    process.exit(2);
  }
  const { values: opts, positionals: pos } = parsed;
  const [cmd, sub] = pos;
  if (!cmd || opts.help) return console.log(HELP);

  // The shim must never block or print to stdout: it speaks MCP there.
  if (cmd === "mcp" && !sub) return (await import("./mcp/shim.ts")).runShim();

  const s = store();
  // The daemon writes its version on its node record when it starts.
  const daemon = s.get("node", s.nodeId)?.version;
  if (daemon && daemon !== packageInfo.version && !["serve", "init", "update"].includes(cmd)) {
    console.error((await import("./update.ts")).versionNotice(daemon));
  }

  const family = Object.hasOwn(FAMILIES, cmd) ? FAMILIES[cmd]! : die(HELP);
  try {
    await family(cmd, pos.slice(1), opts);
  } catch (e) {
    if (e instanceof ShowHelp) die(HELP);
    throw e;
  }
}

if (import.meta.main) main().catch((e) => die(String(e?.message ?? e)));
