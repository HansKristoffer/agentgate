// The platforms agentgate ships, and the compile step build.ts, desktop-prepare.ts and npm.ts share.
// `bun scripts/targets.ts <outfile>` compiles the CLI for this machine, as a release does.
import { resolve } from "node:path";
import { mcpProgram } from "./mcp.ts";

export const root = resolve(import.meta.dir, "..");

/** Rust target triple (Tauri's sidecar name) to Bun compile target (`<os>-<cpu>`, also the npm package suffix). */
export const TARGETS: Record<string, string> = {
  "aarch64-apple-darwin": "darwin-arm64",
  "x86_64-apple-darwin": "darwin-x64",
  "x86_64-unknown-linux-gnu": "linux-x64",
  "aarch64-unknown-linux-gnu": "linux-arm64",
};

/** Tauri sets TAURI_ENV_TARGET_TRIPLE when it runs a before-build command; run by hand or in CI, rustc's host. */
export const tauriTarget = () =>
  process.env.TAURI_ENV_TARGET_TRIPLE ??
  Bun.spawnSync(["rustc", "-vV"])
    .stdout.toString()
    .match(/^host: (.+)$/m)?.[1];

export async function run(cmd: string[]) {
  const child = Bun.spawn(cmd, { cwd: root, stdio: ["inherit", "inherit", "inherit"] });
  if ((await child.exited) !== 0) process.exit(1);
}

/** Compiles the CLI for a Bun target such as `darwin-arm64`, with that target's `agentgate mcp` in it (src/mcp/program.ts). */
export const compile = async (target: string, outfile: string) =>
  run([
    process.execPath,
    "build",
    resolve(root, "apps/agentgate/src/cli.ts"),
    await mcpProgram(target),
    "--compile",
    "--minify",
    `--target=bun-${target}`,
    "--outfile",
    outfile,
  ]);

if (import.meta.main) await compile(`${process.platform}-${process.arch}`, Bun.argv[2] ?? "dist/agentgate");
