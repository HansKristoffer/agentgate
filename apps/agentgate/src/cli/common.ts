import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { fetchHeaders, readJson } from "../runtime.ts";
import { LOCAL_URL, type Store } from "../store.ts";

/** What every command family in this folder shares with `cli.ts`. */

/**
 * A CLI command that is not a control operation (ops/), such as a read that prints, a terminal sign-in or a wait.
 * `cli.ts` matches `name` like an operation's (the longest one the words start with), reads `options` strictly and
 * passes the words after the name to `run`.
 */
export interface CliCommand<O extends ParseArgsOptionsConfig = ParseArgsOptionsConfig> {
  name: string;
  /** Its lines in `agentgate help`: usage, then what it does. */
  help: [usage: string, summary?: string][];
  options?: O;
  /** The words it takes first, when it has sub-commands: any other prints the help. */
  subs?: string[];
  run(args: string[], values: OptionValues<O>): Promise<unknown>;
}

type OptionValues<O extends ParseArgsOptionsConfig> = ReturnType<
  typeof parseArgs<{ args: string[]; options: O; allowPositionals: true; strict: true }>
>["values"];

export const cliCommand = <const O extends ParseArgsOptionsConfig = {}>(command: CliCommand<O>) => command;

/**
 * Reads `args` against only the options a command takes, so a misspelt flag fails instead of being ignored
 * (`export --no-secret` once exported secrets). Throws the message to show, which names `command`.
 */
export function readOptions(args: string[], options: ParseArgsOptionsConfig, command: string | undefined) {
  // Not strict, so the tokens can be checked here with messages that name the command.
  const { values, positionals, tokens } = parseArgs({
    args,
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

export const die = (msg: string): never => {
  console.error(msg);
  process.exit(1);
};

/** A secret typed at the terminal without echo, so it stays out of shell history, process lists and the screen. */
export function typedSecret(label: string) {
  Bun.spawnSync(["stty", "-echo"], { stdin: "inherit" });
  try {
    return prompt(label) ?? "";
  } finally {
    Bun.spawnSync(["stty", "echo"], { stdin: "inherit" });
    console.log();
  }
}

/** Bun's error when nothing listens on the daemon's port. */
export const noDaemon = (e: unknown) => (e as { code?: unknown } | null)?.code === "ECONNREFUSED";

// Longer than the daemon's 90 s limit on account checks (api/accounts.ts), so the CLI never gives up first.
const DAEMON_TIMEOUT_MS = 100_000;

export async function management<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const signal = AbortSignal.timeout(DAEMON_TIMEOUT_MS);
  const res = await fetchHeaders(
    `${LOCAL_URL}/api${path}`,
    {
      method,
      signal,
      redirect: "manual",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    DAEMON_TIMEOUT_MS,
  );
  const result = (await readJson(res.body, 2 * 1024 * 1024, signal)) as T & { error?: string };
  if (!res.ok) throw new Error(result.error ?? "Daemon rejected the operation");
  return result;
}

export function initialized(s: Store) {
  if (!s.local("node")) die("Run `agentgate init` first.");
  return s;
}
