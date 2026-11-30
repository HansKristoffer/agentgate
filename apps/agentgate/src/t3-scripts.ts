import { projectSchema } from "@agentgate/protocol";
import { z } from "zod";
import type { Call } from "./handoff/t3.ts";
import { defineLocal } from "./local-state.ts";
import { canonicalProject } from "./mcp/gateway.ts";
import { requireNodeProtocol, type Store } from "./store.ts";

/** A repository's setup command: what T3 Code runs in each new worktree of it, on every machine. It is kept on the
 * synced project record, and each node writes it into its own T3 Code's settings for the T3 projects of that
 * repository. */

/** The node protocol that keeps `setupScript` on project records (see NODE_PROTOCOL in remote.ts). */
export const SETUP_SCRIPT_PROTOCOL = 15;

/** Set, or with no command remove, the setup command of `project` on every machine. */
export function setSetupScript(s: Store, project: string, command: string | undefined) {
  if (command) requireNodeProtocol(s, SETUP_SCRIPT_PROTOCOL, "drop a project's setup command when they save it");
  const { setupScript: _, ...p } = s.get("project", project) ?? projectSchema.parse({ id: project });
  s.put("project", project, command ? { ...p, setupScript: command } : p);
}

/** T3 Code runs the first of a project's scripts marked `runOnWorktreeCreate` when it creates a worktree, so this one
 * goes first in the project's own script list. */
const SCRIPT_ID = "agentgate-setup";
const script = z.object({ id: z.string(), runOnWorktreeCreate: z.boolean().optional() }).passthrough();
/** Per T3 project, the scripts whose `runOnWorktreeCreate` agentgate turned off, so its own setup runs alone; they get
 * it back once the command is removed. Node-local, as T3's settings are. */
const pausedLocal = defineLocal("t3:setupPaused", z.record(z.string(), z.array(z.string())));
type Script = z.infer<typeof script>;
/** The parts of T3's settings this reads. Newer T3 keeps a project's scripts in `projectSettingsOverrides`, older T3 in
 * `projectScriptOverrides`; a patch of the older key works on both, as newer T3 translates it. */
const settingsSchema = z
  .object({
    defaultProjectScripts: z.array(script).default([]),
    projectScriptOverrides: z.record(z.string(), z.array(script).nullable()).optional(),
    projectSettingsOverrides: z
      .record(
        z.string(),
        z
          .object({ defaultProjectScripts: z.array(script).optional() })
          .passthrough()
          .nullable(),
      )
      .optional(),
  })
  .passthrough();
/** Equal whatever the key order: parsing puts known keys first. */
const same = (a: unknown, b: unknown) => Bun.deepEquals(a, b);

/**
 * Give each T3 project of a repository with a setup command that command as its only setup script: the project's other
 * scripts stay, without `runOnWorktreeCreate`, since a T3 that runs every such script would otherwise also run the one
 * this command replaces (`bun install` in a pnpm repository). Once the command is removed, they get it back, and a
 * project left with exactly T3's default scripts goes back to using the defaults. Other projects stay as they are.
 */
export async function syncSetupScripts(s: Store, call: Call, projects: { repo: string; id: string }[]) {
  const settings = settingsSchema.parse(await call("server.getSettings", {}));
  const patch: Record<string, Script[] | null> = {};
  const paused = { ...pausedLocal.get(s) };
  for (const { repo, id } of projects) {
    const command = s.get("project", canonicalProject(s, repo))?.setupScript;
    const current =
      settings.projectSettingsOverrides?.[id]?.defaultProjectScripts ?? settings.projectScriptOverrides?.[id] ?? null;
    const others = (current ?? settings.defaultProjectScripts).filter((x) => x.id !== SCRIPT_ID);
    const was = paused[id] ?? [];

    let next: Script[] | null;
    if (command) {
      // T3 starts the agent alongside a script without `async: false`, before the install it does has finished.
      const setup = {
        id: SCRIPT_ID,
        name: "Setup",
        command,
        icon: "configure",
        runOnWorktreeCreate: true,
        async: false,
      };
      const turnedOff = others.filter((x) => x.runOnWorktreeCreate).map((x) => x.id);
      next = [setup, ...others.map((x) => (x.runOnWorktreeCreate ? { ...x, runOnWorktreeCreate: false } : x))];
      paused[id] = [...new Set([...was, ...turnedOff])].filter((x) => others.some((o) => o.id === x));
    } else if (current?.some((x) => x.id === SCRIPT_ID)) {
      const restored = others.map((x) => (was.includes(x.id) ? { ...x, runOnWorktreeCreate: true } : x));
      next = same(restored, settings.defaultProjectScripts) ? null : restored;
      delete paused[id];
    } else {
      continue;
    }
    if (!same(next, current)) patch[id] = next;
  }
  if (!Object.keys(patch).length) return;
  await call("server.updateSettings", { patch: { projectScriptOverrides: patch } });
  // Remembered only once T3 took the change, so a failed write cannot lose what to give back.
  pausedLocal.set(s, undefined, Object.values(paused).some((ids) => ids.length) ? paused : undefined);
}
