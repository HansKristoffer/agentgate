import { projectSchema } from "@agentgate/protocol";
import { z } from "zod";
import type { Call } from "./handoff/t3.ts";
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
const script = z.object({ id: z.string() }).passthrough();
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
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Give each T3 project of a repository with a setup command that command as its setup script, and take it out again
 * once the command is removed: a project left with exactly T3's default scripts goes back to using the defaults. Other
 * projects, scripts and settings stay as they are.
 */
export async function syncSetupScripts(s: Store, call: Call, projects: { repo: string; id: string }[]) {
  const settings = settingsSchema.parse(await call("server.getSettings", {}));
  const patch: Record<string, Script[] | null> = {};
  for (const { repo, id } of projects) {
    const command = s.get("project", canonicalProject(s, repo))?.setupScript;
    const current =
      settings.projectSettingsOverrides?.[id]?.defaultProjectScripts ?? settings.projectScriptOverrides?.[id] ?? null;
    const others = (current ?? settings.defaultProjectScripts).filter((x) => x.id !== SCRIPT_ID);
    let next: Script[] | null;
    if (command) {
      next = [{ id: SCRIPT_ID, name: "Setup", command, icon: "configure", runOnWorktreeCreate: true }, ...others];
    } else if (current?.some((x) => x.id === SCRIPT_ID)) {
      next = same(others, settings.defaultProjectScripts) ? null : others;
    } else {
      continue;
    }
    if (!same(next, current)) patch[id] = next;
  }
  if (Object.keys(patch).length) await call("server.updateSettings", { patch: { projectScriptOverrides: patch } });
}
