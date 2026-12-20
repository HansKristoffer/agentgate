import { groupsFor, isRepository, isVirtual, type Status } from "@agentgate/protocol";
import { groupName } from "./project-assignment.ts";

/** The skills a project's form offers, the ones it already has first. `redundant`: in every session already and not
 * the project's own, so the form folds it into a note instead of a checkbox that would change nothing. */
export function projectSkillChoices(
  data: Pick<Status, "skills" | "projects" | "checkouts">,
  project: string,
  opened: string[],
  groups = groupsFor(data.projects, project),
  selected: ReadonlySet<string> = new Set(opened),
) {
  // Public endpoints only receive explicit choices. Groups can keep a skill if it later stops being global.
  const global = new Set(project !== "*" && !isVirtual(project) ? data.projects.find((p) => p.id === "*")?.skills : []);
  const repository = new Set(
    data.checkouts
      .filter((c) => project === "*" || c.project.toLowerCase() === project.toLowerCase())
      .flatMap((c) => c.skills),
  );
  const catalog = new Set(data.skills.map((k) => k.id));
  // Keep the order stable as choices change. A selection that disappeared in a poll must still be removable.
  // In a group, show the skills its members don't already have in every session first.
  const available = [...catalog].sort((a, b) => Number(global.has(a)) - Number(global.has(b)));
  const ids = new Set([...opened, ...available, ...selected]);
  return [...ids].map((id) => ({
    id,
    selected: selected.has(id),
    redundant: isRepository(project) && global.has(id) && !selected.has(id) && !opened.includes(id),
    detail: [
      ...groups.filter((g) => g.skills.includes(id)).map((g) => `From group ${groupName(g.id)}`),
      global.has(id) ? "Also available in every session" : undefined,
      repository.has(id)
        ? project === "*"
          ? "A local repository has its own skill with this name. Claude Code runs this one instead."
          : "Also present in a local repository checkout"
        : undefined,
      !catalog.has(id) ? "Unavailable in the synced catalog. Uncheck to remove the assignment." : undefined,
    ]
      .filter(Boolean)
      .join(" · "),
  }));
}

/** Local checkouts that carry their own skill under one of these names. A skill for every session is
 * linked into ~/.claude/skills, and Claude Code ranks personal skills above project ones, so ours wins there. */
export function repoClashes(data: Pick<Status, "checkouts">, ids: string[]) {
  return data.checkouts.flatMap((c) =>
    c.skills.filter((id) => ids.includes(id)).map((skill) => ({ skill, path: c.path, project: c.project })),
  );
}
