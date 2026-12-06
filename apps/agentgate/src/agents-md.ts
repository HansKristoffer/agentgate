import { MAX_AGENTS_MD, projectSchema } from "@agentgate/protocol";
import { checkRevision } from "./configuration.ts";
import { UserError } from "./ops/registry.ts";
import type { Store } from "./store.ts";

/** The global AGENTS.md: text on the Global defaults project that every machine writes to its agentgate home and
 * links in as Claude Code's CLAUDE.md and Codex and Antigravity's AGENTS.md (`SkillLinks`). */

export const agentsMd = (s: Store) => s.get("project", "*")?.agentsMd ?? "";

/** Replaces the global AGENTS.md on every machine; empty text removes it. `expected` is a Global defaults revision. */
export function setAgentsMd(s: Store, text: string, expected?: string) {
  s.transaction(() => {
    if (expected !== undefined) checkRevision(s, "project", "*", expected);
    if (text === agentsMd(s)) return;
    if (text.length > MAX_AGENTS_MD) throw new UserError(`AGENTS.md is over ${MAX_AGENTS_MD / 1024} KB`);
    const { agentsMd: _, ...defaults } = s.get("project", "*") ?? projectSchema.parse({ id: "*" });
    s.put("project", "*", text ? { ...defaults, agentsMd: text } : defaults);
  });
}
