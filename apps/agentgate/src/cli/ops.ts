import { ConfigurationConflict } from "@agentgate/protocol";
import type { ControlOps } from "@agentgate/protocol/control";
import {
  controlOps,
  runTerminal,
  shownError,
  type ControlOp,
  type TerminalOp,
  type TerminalResult,
} from "../ops/index.ts";
import { store, type Store } from "../store.ts";
import { die, initialized, management, noDaemon, typedSecret } from "./common.ts";

/**
 * `agentgate <words>` for a registered control operation. It goes through the running daemon, so the daemon's memory
 * and the app's change feed see it at once. With no daemon, an operation that needs only the store runs here.
 */
export async function runOp(op: TerminalOp, words: string[]): Promise<never> {
  // Stdin is read only for an operation that takes it: any other must answer while its stdin stays open and silent.
  // At a terminal, an operation that names a secret prompt asks for it without echo instead.
  const { stdin: reads, secretPrompt } = op.terminal;
  const stdin = !reads
    ? undefined
    : !process.stdin.isTTY
      ? await Bun.stdin.text()
      : secretPrompt
        ? typedSecret(secretPrompt(words))
        : undefined;
  const cwd = process.cwd();
  const answer = await management<TerminalResult>("/ops-terminal", "POST", {
    words,
    ...(stdin !== undefined && { stdin }),
    cwd,
  }).catch((e) => {
    if (noDaemon(e)) return undefined;
    throw e;
  });
  const result = answer ?? (await inProcess(op, (s) => runTerminal(op, words, stdin, cwd, { s })));
  for (const line of result.lines) console.log(line);
  process.exit(result.code);
}

/** Set once no daemon answered: every later call in the same run goes through this process too, so a skill preview and
 * the install that takes its token happen in the same place. */
let local = false;

type Call<N extends string> = N extends keyof ControlOps ? ControlOps[N] : { input: unknown; result: unknown };

/** A control operation by name, typed by the protocol when the app calls it too: through the running daemon, or in this
 * process when none answers and it needs only the store. One that needs the daemon throws the connection error then,
 * which `noDaemon` recognizes. */
export async function callOp<N extends string>(name: N, input: Call<N>["input"]): Promise<Call<N>["result"]> {
  const op: ControlOp | undefined = controlOps.get(name);
  if (!op) throw new Error(`No operation ${name}`);
  if (!local) {
    try {
      return await management<Call<N>["result"]>(`/ops/${encodeURIComponent(name)}`, "POST", input);
    } catch (e) {
      if (!noDaemon(e) || op.needs === "daemon") throw e;
      local = true;
    }
  }
  return inProcess(op, async (s) => (await op.run(op.input.parse(input), { s })) as Call<N>["result"]);
}

async function inProcess<T>(op: ControlOp, run: (s: Store) => Promise<T>): Promise<T> {
  if (op.needs === "daemon") return die("agentgate is not running (agentgate serve or service start)");
  const s = initialized(store());
  try {
    return await run(s);
  } catch (e) {
    // The same text the daemon's routes would answer (daemon.ts onError): refused input, and a conflict's message.
    if (e instanceof ConfigurationConflict) return die(e.message);
    return die(shownError(e) || `The operation failed (${e instanceof Error ? e.name : "error"})`);
  }
}
