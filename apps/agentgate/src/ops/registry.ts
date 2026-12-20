import type { ControlOps } from "@agentgate/protocol/control";
import type { ProjectChange } from "@agentgate/protocol";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import type { Ctx } from "../daemon.ts";
import type { Store } from "../store.ts";

/**
 * The control plane's operation registry. Each family registers its
 * operations from its own file in this folder, and the CLI words, the app's typed call (`POST /api/ops/<name>`) and
 * the CLI's call through the daemon (`POST /api/ops-terminal`) are all made from that one entry (api/ops.ts).
 */

export class UserError extends Error {} // its message is shown to the caller; anything else is not

export interface ControlOp<S extends z.ZodType = z.ZodType, O = unknown, N extends string = string> {
  name: N; // the CLI words, e.g. "nodes always-on"
  summary: string;
  input: S;
  /** "store": may run in the CLI's own process when no daemon answers. "daemon": needs the running daemon. */
  needs: "store" | "daemon";
  /** Refused on the tailnet listener. */
  loopbackOnly?: boolean;
  run(input: z.output<S>, ctx: { s: Store; daemon?: Ctx }): O | Promise<O>;
  terminal?: {
    usage: string;
    /** The CLI reads stdin only for an operation that says so, so a command run under an agent or a cron job, whose
     * stdin stays open and silent, never waits on it. */
    stdin?: boolean;
    /** With `stdin`: the prompt for a secret the CLI asks for without echo when stdin is a terminal. */
    secretPrompt?: (words: string[]) => string;
    /** The input from the words after the name. Throws a UserError for words it cannot read, which prints the usage. */
    parse(args: string[], stdin: string | undefined, cwd: string | undefined): { input: unknown; json?: boolean };
    print(result: O, asked: { input: z.output<S>; json?: boolean }): string[] | { lines: string[]; code: number };
  };
}

/** What an operation the app calls returns: its result in the protocol's `ControlOps`. `never`, so that registering it
 * does not compile, when its schema would refuse what the app sends. Other operations return anything. */
type Returns<N extends string, S extends z.ZodType> = N extends keyof ControlOps
  ? [ControlOps[N]["input"]] extends [z.input<S>]
    ? ControlOps[N]["result"]
    : never
  : unknown;

export const controlOps = new Map<string, ControlOp>();

/** Registers an operation. */
export function controlOp<S extends z.ZodType, N extends string, O extends Returns<N, S>>(
  op: ControlOp<S, O, N>,
): ControlOp<S, O, N> {
  controlOps.set(op.name, op);
  return op;
}

export type TerminalOp = ControlOp & { terminal: NonNullable<ControlOp["terminal"]> };
export interface TerminalResult {
  lines: string[];
  code: number;
}

/** The entry the CLI words name: the one with the longest name they start with, so `remote enable X` is
 * `remote enable` and not `remote`. The CLI's own commands (cli/) match the same way. */
export function longestNamed<T extends { name: string }>(entries: Iterable<T>, words: readonly string[]) {
  let found: T | undefined;
  for (const entry of entries) {
    const name = entry.name.split(" ");
    if (name.every((word, i) => words[i] === word) && name.length > (found?.name.split(" ").length ?? 0)) found = entry;
  }
  return found;
}

/** The operation the CLI words name. */
export const terminalOpFor = (words: readonly string[]) =>
  longestNamed(
    [...controlOps.values()].filter((op): op is TerminalOp => !!op.terminal),
    words,
  );

/** Runs the operation the words name and returns what to print: in the daemon for `/api/ops-terminal`, or in the
 * CLI's own process when no daemon answers. */
export async function runTerminal(
  op: TerminalOp,
  words: string[],
  stdin: string | undefined,
  cwd: string | undefined,
  ctx: { s: Store; daemon?: Ctx },
): Promise<TerminalResult> {
  const { terminal } = op;
  let asked: ReturnType<typeof terminal.parse>;
  try {
    asked = terminal.parse(words.slice(op.name.split(" ").length), terminal.stdin ? stdin : undefined, cwd);
  } catch (e) {
    if (!(e instanceof UserError)) throw e;
    return { code: 2, lines: [...(e.message ? [e.message] : []), `usage: agentgate ${terminal.usage}`] };
  }
  const input = op.input.parse(asked.input);
  const result = await op.run(input, ctx);
  const printed = terminal.print(result, { input, ...(asked.json && { json: true }) });
  return Array.isArray(printed) ? { lines: printed, code: 0 } : printed;
}

/** The words after an operation's name, read strictly: an unknown or malformed flag prints the usage. */
export function parseWords<const O extends ParseArgsOptionsConfig>(args: string[], options: O) {
  try {
    return parseArgs<{ args: string[]; options: O; allowPositionals: true; strict: true }>({
      args,
      options,
      allowPositionals: true,
      strict: true,
    });
  } catch (e) {
    throw new UserError(e instanceof Error ? e.message : "");
  }
}

/** The three `projects` commands accept either the full list or just the changes, like the app. */
export function projectWords(args: string[]): { name: string; change: ProjectChange } {
  const { positionals, values } = parseWords(args, {
    add: { type: "string", multiple: true },
    remove: { type: "string", multiple: true },
  });
  const [name, ...projects] = positionals;
  if (!name) throw new UserError();
  if (!values.add && !values.remove) return { name, change: { projects } };
  if (projects.length) throw new UserError("Use --add and --remove without a replacement project list");
  const { add = [], remove = [] } = values;
  const added = new Set(add.map((p) => p.toLowerCase()));
  if (remove.some((p) => added.has(p.toLowerCase()))) throw new UserError("Cannot add and remove the same project");
  return { name, change: { add, remove } };
}

/** The word `on` or `off`; any other prints the usage. */
export const onOff = (word: string | undefined) => {
  if (word !== "on" && word !== "off") throw new UserError();
  return word === "on";
};

/** A plain `Error`'s message: the record changes, logins and provider adapters word those for the caller. A subclass,
 * such as a TypeError from `URL` quoting credentials or a SyntaxError quoting a credentials file, stays hidden, and so
 * does a system error: on Bun a file or SQLite error is a plain Error with a `code`, and its message names paths. */
export const plainMessage = (e: unknown) =>
  e instanceof Error && e.constructor === Error && !("code" in e) ? e.message : undefined;

/** For `asUserError`: a plain Error's message (plainMessage), or the message of an error of one of `classes`, which
 * their modules word for the caller. */
export const plainOr =
  (...classes: (abstract new (...args: never[]) => Error)[]) =>
  (e: unknown) =>
    classes.some((c) => e instanceof c) ? (e as Error).message : plainMessage(e);

/** Runs `fn`, sync or async, and rethrows an error `shown` gives a message for as a UserError with that message. */
export function asUserError<T>(fn: () => T, shown: (e: unknown) => string | undefined = plainMessage): T {
  const mapped = (e: unknown) => {
    const message = shown(e);
    return message === undefined ? e : new UserError(message);
  };
  let result: T;
  try {
    result = fn();
  } catch (e) {
    throw mapped(e);
  }
  if (!(result instanceof Promise)) return result;
  return result.catch((e) => {
    throw mapped(e);
  }) as T;
}

/** The text a caller may see for an operation's error: a UserError's message or what the input schema refused.
 * Undefined for any other error, whose text could hold another program's output or a secret. */
export function shownError(e: unknown) {
  if (e instanceof UserError) return e.message;
  if (e instanceof z.ZodError) return z.prettifyError(e);
  return undefined;
}
