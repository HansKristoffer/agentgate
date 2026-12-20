import { validId } from "./mcp/templates.ts";
import { getUniqueValues } from "hanzio";
import { canonicalProject, type Account, type Credential, type Project, type Store } from "./store.ts";
import { assignmentIdSchema, isProjectGroup, isVirtual } from "@agentgate/protocol";
import { checkRevision } from "./configuration.ts";
import { BUILTIN_ALIAS } from "./mcp/gateway.ts";
import { forgetCredential } from "./credentials.ts";
import { resetCooldown } from "./llm/policy.ts";
import { quotaHealthState } from "./llm/quota.ts";
import { modelErrors, modelSnapshots, resetRouting } from "./llm/routing.ts";

/** Record changes with more than one caller: a control operation (ops/) and the daemon's own code, or two families.
 * A change only one operation makes lives with that operation. */

export function saveAccount(s: Store, account: Account, credential: Credential) {
  return s.transaction(() => {
    s.put("account", account.id, account);
    s.put("credential", account.id, credential);
    s.del("usage", account.id);
    s.del("refreshRequest", `credential:${account.id}`);
    forgetAccount(s, account.id);
    return account.id;
  });
}

/** Forgets this node's state about an account that signed in again: its failed refresh, model discovery and quota
 * health, its cooldowns and session routing. `gone`: the account was deleted (`forgetCredential`). */
export function forgetAccount(s: Store, id: string, gone = false) {
  forgetCredential(s, "credential", id, gone);
  modelSnapshots.set(s, id, undefined);
  modelErrors.set(s, id, undefined);
  quotaHealthState.set(s, id, undefined);
  resetCooldown(s, id);
  resetRouting(s, id);
}

export function setAccount(s: Store, id: string, patch: Partial<Account>) {
  return s.transaction(() => {
    const account = s.get("account", id);
    if (!account) throw new Error(`no account ${id}`);

    // One pinned account per provider: pinning this one unpins the others of its provider.
    if (patch.pinned) {
      for (const a of s.list("account")) {
        if (a.pinned && a.provider === account.provider && a.id !== id) s.put("account", a.id, { ...a, pinned: false });
      }
    }
    return s.put("account", id, { ...account, ...patch, id });
  });
}

/** `expected` is the revision the caller's form started from (configuration.ts); the CLI leaves it out. */
export function saveProject(s: Store, id: string, patch: Partial<Project>, expected?: string) {
  id = canonicalProject(s, assignmentIdSchema.parse(id));
  if (expected !== undefined) checkRevision(s, "project", id, expected);
  const virtual = isVirtual(id);
  const group = isProjectGroup(id);
  const prev = s.get("project", id);
  if (group && !patch.members && !prev) throw new Error(`No project group ${id}`);
  for (const [alias, target] of Object.entries(patch.mcp ?? {})) {
    // A project may sync before the tools it references. Validate only new assignments.
    if (prev?.mcp[alias] === target) continue;
    if (!validId(alias)) throw new Error(`invalid tool prefix ${alias}`);
    if (virtual && alias === "skills") throw new Error("the prefix skills is reserved for the built-in skill tools");
    if (!virtual && alias === BUILTIN_ALIAS) {
      throw new Error(`the prefix ${BUILTIN_ALIAS} is reserved for agentgate's own tools`);
    }
    const server = s.get("mcp", target);
    if (!server) throw new Error(`no MCP instance ${target}`);
    if (virtual && server.mode === "perSession")
      throw new Error(`${target} starts in each session's worktree, which ${id} does not have`);
  }

  for (const skill of patch.skills ?? []) {
    if (!prev?.skills.includes(skill) && !s.has("skill", skill)) throw new Error(`no skill ${skill}`);
  }

  // Virtual projects list their servers explicitly; `*` defaults never leak into a public endpoint.
  const next = {
    ...prev,
    ...patch,
    ...(patch.skills && { skills: getUniqueValues(patch.skills) }),
    ...((virtual || group) && { inheritDefaults: false }),
    id,
  };
  // An unchanged form or a membership-only edit must not supersede an offline deletion.
  if (prev && Bun.deepEquals(next, prev)) return prev;
  return s.put("project", id, next);
}
