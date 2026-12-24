import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mcpProgram } from "../../../../scripts/mcp.ts";
import { tmp } from "./tmp.ts";

/** The program that `agentgate mcp` becomes, up to its port. Built here when its source changed. AGENTGATE_TEST_MCP names
 * another platform's that this machine can run: `darwin-x64` on an Apple silicon Mac. */
export const MCP = [
  await mcpProgram(process.env.AGENTGATE_TEST_MCP || `${process.platform}-${process.arch}`),
  "mcp",
  "--port",
];

/** `agentgate mcp` from this checkout's source, as a coding tool starts it. */
export const SOURCE_MCP = [process.execPath, resolve(import.meta.dir, "../../src/cli.ts"), "mcp"];

/**
 * The environment of an `agentgate mcp` a test starts. Only a run from source finds a dev daemon by itself: a compiled
 * one goes to the live daemon, and writes to it as it starts. So this throws unless `env` names a scratch home, a port
 * that isn't the live one and dev mode.
 */
export function isolated(env: Record<string, string>) {
  const { AGENTGATE_HOME: home = "", AGENTGATE_PORT: port = "", AGENTGATE_DEV: dev } = env;
  const scratch = [realpathSync(tmpdir()), tmpdir(), "/tmp"].some((dir) =>
    resolve(home).startsWith(`${resolve(dir)}/`),
  );
  if (
    !scratch ||
    resolve(home).startsWith(join(homedir(), ".config")) ||
    !/^\d+$/.test(port) ||
    port === "7878" ||
    dev !== "1"
  )
    throw new Error(
      "a program under test needs a scratch AGENTGATE_HOME, its test daemon's AGENTGATE_PORT and AGENTGATE_DEV=1",
    );
  return { ...process.env, ...env } as Record<string, string>;
}

/** A scratch AGENTGATE_HOME. */
export const mcpHome = tmp;

/** A client transport that starts `command` as a coding tool would. */
export const mcpTransport = (command: string[], env: Record<string, string>, cwd: string) =>
  new StdioClientTransport({
    command: command[0]!,
    args: command.slice(1),
    env: isolated(env),
    cwd,
    stderr: "pipe",
  });
