import {
  groupsFor,
  isProjectGroup,
  isRepository,
  isVirtual,
  PROJECT_GROUP_PROTOCOL,
  projectServers,
  projectSkills,
  type Project,
  type PublicProject,
  type Status,
} from "@agentgate/protocol";

export const groupName = (id: string) => id.slice("group:".length);
export const projectLabel = (id: string) => (isProjectGroup(id) ? `Group · ${groupName(id)}` : id);
export const groupMembersLabel = (members: string[] = []) => {
  if (!members.length) return "No repositories yet";
  const names = members.join(", ");
  return members.length > 3 ? `${members.length} repositories · ${names}` : names;
};

/** Some remote daemons can edit groups but still require a separate assignment after creation. */
export const supportsGroups = ({ daemon, node, nodes }: Pick<Status, "daemon" | "node" | "nodes">) =>
  daemon.projectAssignments || nodes.some((n) => n.id === node && (n.protocol ?? 0) >= PROJECT_GROUP_PROTOCOL);

/** Compare against what the form opened with, never a later status poll. */
export function assignmentChanges(opened: ReadonlySet<string>, selected: ReadonlySet<string>) {
  return {
    add: [...selected].filter((id) => !opened.has(id)),
    remove: [...opened].filter((id) => !selected.has(id)),
  };
}

export function toggleChoice(current: ReadonlySet<string>, id: string, on: boolean) {
  const next = new Set(current);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}

/** The tool prefix a project gives a server, if it uses it. */
export const aliasOf = (p: Pick<Project, "mcp">, server: string) =>
  Object.entries(p.mcp).find(([, id]) => id === server)?.[0];

/** Include inherited projects in search without turning them into direct assignments when editing. */
export function projectUsage(projects: PublicProject[], kind: "mcp" | "skills") {
  const groups = projects.filter((p) => isProjectGroup(p.id));
  const usage = new Map<string, { direct: string[]; search: string[] }>();
  const entry = (id: string) => {
    const row = usage.get(id) ?? { direct: [], search: [] };
    usage.set(id, row);
    return row;
  };
  for (const p of projects) {
    const direct = new Set(kind === "mcp" ? Object.values(p.mcp) : p.skills);
    for (const id of direct) {
      const row = entry(id);
      row.direct.push(p.id);
      row.search.push(p.id === "*" ? (kind === "mcp" ? "Global defaults" : "Every session") : p.id);
    }
    const from = groupsFor(groups, p.id);
    if (!from.length) continue;
    const ids = kind === "mcp" ? Object.values(projectServers(p, from)) : projectSkills(p, from);
    for (const id of new Set(ids)) {
      if (!direct.has(id)) entry(id).search.push(p.id);
    }
  }
  return usage;
}

/** The picker's visible order stays put when a box changes. Per-session servers require a real worktree. */
export function assignmentTargets(projects: PublicProject[], opened: ReadonlySet<string>, perSession: boolean) {
  const selectedFirst = (a: PublicProject, b: PublicProject) => Number(opened.has(b.id)) - Number(opened.has(a.id));
  return [
    ...projects.filter((p) => isProjectGroup(p.id)).sort(selectedFirst),
    ...projects.filter((p) => isRepository(p.id)).sort(selectedFirst),
    ...(perSession ? [] : projects.filter((p) => isVirtual(p.id)).sort(selectedFirst)),
  ];
}

type Mappings = Pick<Project, "id" | "mcp">;

export function prefixConflict(p: Mappings, server: string) {
  if (!aliasOf(p, server) && Object.hasOwn(p.mcp, server)) return `Prefix ${server} is in use by ${p.mcp[server]}`;
  return undefined;
}

/** Retain every existing prefix until the corresponding server is unchecked. A new one uses the server id. */
export function serverEdits(base: Mappings, servers: ReadonlySet<string>) {
  const mcp = { ...base.mcp };
  const changes: Record<string, string | null> = {};
  for (const [prefix, id] of Object.entries(mcp)) {
    if (!servers.has(id)) {
      delete mcp[prefix];
      changes[prefix] = null;
    }
  }
  let conflict;
  for (const id of servers) {
    if (aliasOf(base, id)) continue;
    if (Object.hasOwn(mcp, id)) {
      conflict = { prefix: id, owner: mcp[id]! };
      break;
    }
    changes[id] = mcp[id] = id;
  }
  return { mcp, changes, conflict };
}

/** Don't credit a group or the defaults for a prefix that another mapping overrides. */
export function serverSources(project: Mappings, groups: Mappings[], defaults?: Mappings) {
  const inherited = projectServers(undefined, groups);
  const from = new Map<string, Set<string>>();
  for (const source of defaults ? [...groups, defaults] : groups) {
    for (const [prefix, id] of Object.entries(source.mcp)) {
      if (Object.hasOwn(inherited, prefix) && inherited[prefix] !== id) continue;
      if (Object.hasOwn(project.mcp, prefix) && project.mcp[prefix] !== id) continue;
      const sources = from.get(id) ?? new Set<string>();
      sources.add(source.id === "*" ? "Global defaults" : `group ${groupName(source.id)}`);
      from.set(id, sources);
    }
  }
  return from;
}

/** Preview the saved prefixes as the user checks or unchecks assignments. Custom prefixes survive an edit. */
export function serverChoice(p: Mappings, id: string, chosen: ReadonlySet<string>) {
  const selected = chosen.has(p.id);
  if (selected === !!aliasOf(p, id)) return p;
  const mcp = selected
    ? { [id]: id, ...p.mcp }
    : Object.fromEntries(Object.entries(p.mcp).filter(([, value]) => value !== id));
  return { id: p.id, mcp };
}

/** Direct choices a selected group can replace. Never drop a custom prefix, even if the group offers the same server. */
export function coveredRepositories(projects: PublicProject[], chosen: ReadonlySet<string>, server?: string) {
  const groups = projects.filter((p) => isProjectGroup(p.id));
  if (!groups.some((g) => chosen.has(g.id))) return [];
  const covered: string[] = [];
  for (const p of projects) {
    if (!isRepository(p.id) || !chosen.has(p.id)) continue;
    const from = groupsFor(groups, p.id);
    if (!from.some((g) => chosen.has(g.id))) continue;
    if (server) {
      if (Object.entries(p.mcp).some(([prefix, id]) => id === server && prefix !== server)) continue;
      const inherited = projectServers(
        undefined,
        from.map((g) => serverChoice(g, server, chosen)),
      );
      if (inherited[server] !== server) continue;
    }
    covered.push(p.id);
  }
  return covered;
}
