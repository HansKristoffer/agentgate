import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Which install this process belongs to. Apart from store.ts, so `agentgate mcp` can read it before the rest loads. */

/** Running from a git checkout keeps state in its gitignored `.agentgate` on a port derived from its path,
 * so dev daemons, tests and agents never touch the live install. Compiled binaries have no checkout.
 * Explicit AGENTGATE_HOME / AGENTGATE_PORT still win. */
const CHECKOUT = resolve(import.meta.dir, "../../..");
const SANDBOX = existsSync(join(CHECKOUT, ".git")) ? join(CHECKOUT, ".agentgate") : undefined;
export const devPort = (checkout: string) => 17000 + (Bun.hash.crc32(checkout) % 1000);
export const CONFIG_DIR = process.env.AGENTGATE_HOME ?? SANDBOX ?? join(homedir(), ".config", "agentgate");
export const PORT = Number(process.env.AGENTGATE_PORT ?? (SANDBOX ? devPort(CHECKOUT) : 7878));
/** Checkout state, including the compiled sidecar that `bun run dev` points at it with AGENTGATE_DEV=1. */
export const DEV = (SANDBOX !== undefined && CONFIG_DIR === SANDBOX) || process.env.AGENTGATE_DEV === "1";

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("AGENTGATE_PORT must be an integer between 1 and 65535");
}
export const LOCAL_URL = `http://127.0.0.1:${PORT}`;
