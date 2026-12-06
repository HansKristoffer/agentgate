// Compiles the daemon sidecar the desktop app bundles, for the target Tauri builds (tauri.conf.json runs this).
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { compile, root, run, tauriTarget, TARGETS } from "./targets.ts";

const target = tauriTarget();
const universal = target === "universal-apple-darwin";
if (!target || (!universal && !TARGETS[target])) throw new Error(`Unsupported Agentgate daemon target: ${target}`);
const dir = resolve(root, "apps/desktop/src-tauri/binaries");
mkdirSync(dir, { recursive: true });
const sidecar = (triple: string) => `${dir}/agentgate-${triple}`;

if (!universal) {
  await compile(TARGETS[target]!, sidecar(target));
} else {
  // Each arch build needs its own slice and the universal bundle one fat sidecar holding both, joined by lipo.
  const slices = ["aarch64-apple-darwin", "x86_64-apple-darwin"];
  for (const slice of slices) await compile(TARGETS[slice]!, sidecar(slice));
  await run(["lipo", "-create", ...slices.map(sidecar), "-output", sidecar(target)]);
}
