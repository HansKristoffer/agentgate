import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONFIG_DIR, PORT } from "../home.ts";

/**
 * `agentgate mcp`, which every session of a coding tool keeps running, is the program in `blood/`. It takes under a
 * megabyte where Bun takes about 30, so this process becomes it (`execve`) and none of Bun's memory stays. Our binary
 * carries it (`compile` in scripts/targets.ts) and puts it in the agentgate home, as a program has to be a file.
 */

const NAME = "agentgate-mcp-";

/** The program as a file, written first when it isn't there. Its name holds a hash of what is in it. */
async function programFile(): Promise<string> {
  const [carried] = Bun.embeddedFiles as (Blob & { name: string })[];
  if (!carried) return resolve(import.meta.dir, `../../../../dist/mcp/${NAME}${process.platform}-${process.arch}`);
  const dir = join(CONFIG_DIR, "bin");
  const name = carried.name.replace(/\.$/, "");
  const file = join(dir, name);
  if (existsSync(file)) return file;
  const { atomicWrite } = await import("../files.ts");
  mkdirSync(dir, { recursive: true });
  atomicWrite(file, Buffer.from(await carried.arrayBuffer()), 0o755);
  // Those of earlier versions. A session that runs one keeps it.
  for (const old of readdirSync(dir)) if (old.startsWith(NAME) && old !== name) rmSync(join(dir, old), { force: true });
  return file;
}

/** Becomes the program. Only returns, with the reason, when that failed. */
async function becomeProgram(): Promise<string> {
  let reason = "";
  // Twice, as another version of agentgate that starts at the same time may have removed ours.
  for (let i = 0; i < 2; i++) {
    const file = await programFile();
    try {
      process.execve!(file, ["agentgate", "mcp", "--port", String(PORT)], process.env as Record<string, string>);
    } catch (e) {
      reason = `cannot start ${file}: ${(e as { code?: string }).code ?? e}`;
    }
  }
  return Bun.embeddedFiles.length ? reason : `${reason} (build it with \`bun run build:mcp\`)`;
}

// The same words as in cli.ts, which imports this before anything else: loading the rest of the CLI is most of the
// start time, and the program needs none of it.
if (Bun.argv.length === 3 && Bun.argv[2] === "mcp") {
  console.error(`agentgate: ${await becomeProgram()}`);
  process.exit(1);
}
