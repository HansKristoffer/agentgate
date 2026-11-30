import { ConfigurationConflict, SkillConflict } from "@agentgate/protocol";
import { runTerminal, shownError, type TerminalOp, type TerminalResult } from "../ops/index.ts";
import { store } from "../store.ts";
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
  const result = answer ?? (await here(op, words, stdin, cwd));
  for (const line of result.lines) console.log(line);
  process.exit(result.code);
}

async function here(op: TerminalOp, words: string[], stdin: string | undefined, cwd: string) {
  if (op.needs === "daemon") return die("agentgate is not running (agentgate serve or service start)");
  const s = initialized(store());
  try {
    return await runTerminal(op, words, stdin, cwd, { s });
  } catch (e) {
    // The same text the daemon's routes would answer (daemon.ts onError): refused input, and a conflict's message.
    if (e instanceof SkillConflict || e instanceof ConfigurationConflict) return die(e.message);
    return die(shownError(e) || `The operation failed (${e instanceof Error ? e.name : "error"})`);
  }
}
