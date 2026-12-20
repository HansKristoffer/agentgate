import { useMemo, useState } from "react";
import { Boxes, FolderGit2, Layers, Sparkles } from "lucide-react";
import { groupsFor, isProjectGroup, isRepository, isVirtual, type Project, type Status } from "@agentgate/protocol";
import { groupSyncNotice } from "@agentgate/protocol/attention";
import type { ControlOps } from "@agentgate/protocol/control";
import { Button } from "@heroui/react";
import { Check, Disclosure, Empty, Field, SearchField, Segmented, Toggle, useSearch } from "./ui.tsx";
import {
  aliasOf,
  assignmentChanges,
  groupName,
  projectLabel,
  serverEdits,
  serverSources,
  toggleChoice,
} from "../project-assignment.ts";
import { projectSkillChoices } from "../skill-assignment.ts";

/** `revision` is the saved project's as status showed it when the form opened; a new project has none. */
export type Editing = Pick<Project, "id" | "mcp" | "skills" | "inheritDefaults" | "members"> & {
  virtual?: boolean;
  revision?: string;
};
type Row = { id: string; label: string; detail?: string; dot?: string };

/** A project's servers, skills and, for a group, members. The choices are held here rather than in the form's inputs, so
 * searching or switching tabs never drops one. */
export function ProjectForm({
  data,
  edit,
  picked,
  membersOnly = false,
  save,
}: {
  data: Status;
  edit: Editing;
  /** A repository chosen with Find on this machine. */
  picked: string;
  /** Creating a group inside another item's assignment picker. */
  membersOnly?: boolean;
  save: (project: ControlOps["project set"]["input"]) => void;
}) {
  const virtual = !!edit.virtual || isVirtual(edit.id);
  const group = edit.members !== undefined || isProjectGroup(edit.id);
  const repository = edit.id !== "*" && !virtual && !group;
  const [input, setInput] = useState(edit.id || picked);
  const id = edit.id || (group ? `group:${input}` : virtual ? `@${input}` : input).trim();
  const availableGroups = useMemo(() => data.projects.filter((p) => isProjectGroup(p.id)), [data.projects]);
  const memberships = () => new Set(repository ? groupsFor(availableGroups, id).map((g) => g.id) : []);
  const [openedGroups, setOpenedGroups] = useState(memberships);
  const [groupIds, setGroupIds] = useState(openedGroups);
  const groups = useMemo(() => availableGroups.filter((g) => groupIds.has(g.id)), [availableGroups, groupIds]);
  const missingGroups = [...groupIds].filter((id) => !groups.some((g) => g.id === id));
  const chooseGroups =
    repository &&
    data.daemon.projectAssignments &&
    (availableGroups.length > 0 || groupIds.size > 0 || openedGroups.size > 0);
  // The project the choices start from. Reload moves it to the saved project another machine changed.
  const [base, setBase] = useState(edit);
  const [servers, setServers] = useState(() => new Set(Object.values(edit.mcp)));
  const [skills, setSkills] = useState(() => new Set(edit.skills));
  const [members, setMembers] = useState(() => new Set(edit.members));
  const [inherit, setInherit] = useState(edit.inheritDefaults);
  const saved = edit.id ? data.projects.find((p) => p.id === edit.id) : undefined;
  const reload = (latest: Editing) => {
    setBase(latest);
    setServers(new Set(Object.values(latest.mcp)));
    setSkills(new Set(latest.skills));
    setMembers(new Set(latest.members));
    setInherit(latest.inheritDefaults);
    const ids = memberships();
    setOpenedGroups(ids);
    setGroupIds(ids);
  };
  const [tab, setTab] = useState<"members" | "groups" | "servers" | "skills">(
    group ? "members" : chooseGroups && !edit.id ? "groups" : "servers",
  );
  const global = data.projects.find((p) => p.id === "*");
  const globalServers = useMemo(
    () => new Set(repository ? Object.values(global?.mcp ?? {}) : []),
    [repository, global],
  );
  const name = (id: string) => data.servers.find((s) => s.id === id)?.label ?? id;
  const mappings = useMemo(() => serverEdits(base, servers), [base, servers]);

  // Per-session servers start inside a worktree, which a remote client doesn't have. Servers the project already has lead.
  const serverRows = useMemo(() => {
    const sources = serverSources(
      { id: base.id, mcp: mappings.mcp },
      groups,
      repository && inherit ? global : undefined,
    );
    const available: Row[] = data.servers
      .filter((s) => !virtual || s.mode === "shared")
      .toSorted((a, b) => Number(!aliasOf(base, a.id)) - Number(!aliasOf(base, b.id)))
      .map((s) => {
        const alias = aliasOf(base, s.id);
        return {
          id: s.id,
          label: s.label ?? s.id,
          dot: s.available === true ? "online" : s.available === false ? "offline" : "",
          detail: [
            alias && alias !== s.id && `Tool prefix ${alias}`,
            ...[...(sources.get(s.id) ?? [])].map((source) => `From ${source}`),
          ]
            .filter(Boolean)
            .join(" · "),
        };
      });
    for (const id of new Set([...Object.values(base.mcp), ...servers])) {
      if (!available.some((row) => row.id === id)) {
        available.unshift({ id, label: id, detail: "Unavailable. Uncheck to remove the assignment." });
      }
    }
    return available;
  }, [data.servers, servers, virtual, base, inherit, global, groups, repository, mappings]);
  const { skillRows, folded } = useMemo((): { skillRows: Row[]; folded: string[] } => {
    const skillChoices = projectSkillChoices(data, id, base.skills, groups, skills);
    return {
      folded: skillChoices.filter((c) => c.redundant).map((c) => c.id),
      skillRows: skillChoices.filter((c) => !c.redundant).map((c) => ({ id: c.id, label: c.id, detail: c.detail })),
    };
  }, [data, id, base.skills, groups, skills]);

  const groupRows: Row[] = availableGroups.map((g) => ({
    id: g.id,
    label: groupName(g.id),
    detail: [...new Set(Object.values(g.mcp).map(name)), ...g.skills].join(", ") || "No servers or skills yet",
  }));
  for (const id of missingGroups)
    groupRows.unshift({ id, label: groupName(id), detail: "Group removed. Uncheck to continue." });
  const checkedMembers = new Map([...members].map((id) => [id.toLowerCase(), id]));
  const memberRows: Row[] = group
    ? data.projects
        .filter((p) => isRepository(p.id))
        .map((p) => ({ id: checkedMembers.get(p.id.toLowerCase()) ?? p.id, label: p.id }))
    : [];
  const availableMembers = new Set(memberRows.map((r) => r.id));
  const missing = [...members].filter((id) => !availableMembers.has(id));
  for (const id of missing) memberRows.unshift({ id, label: id, detail: "Unavailable. Uncheck to remove." });
  const newlyMissing = missing.filter((id) => !edit.id || !base.members?.includes(id));
  const changedMembers =
    !edit.id || members.size !== base.members?.length || base.members.some((id) => !members.has(id));

  const { changes: mcp, conflict } = mappings;
  const validate = () => {
    const duplicate = !edit.id && data.projects.find((p) => p.id.toLowerCase() === id.toLowerCase());
    if (duplicate) return `${projectLabel(duplicate.id)} already exists. Edit it in Projects.`;
    if (base.revision && !saved) return "This project was removed on another machine. Close this form and start again.";
    if (missingGroups.length) return `Uncheck removed groups in Groups · ${missingGroups.map(groupName).join(", ")}`;
    if (newlyMissing.length) return `Uncheck unavailable repositories · ${newlyMissing.join(", ")}`;
    const missingServer = [...servers].find((id) => !aliasOf(base, id) && !data.servers.some((s) => s.id === id));
    if (missingServer) return `Uncheck ${missingServer} in MCP servers. It is no longer available.`;
    const missingSkill = [...skills].find((id) => !base.skills.includes(id) && !data.skills.some((k) => k.id === id));
    if (missingSkill) return `Uncheck ${missingSkill} in Skills. It is no longer available.`;
    if (conflict)
      return `${name(conflict.owner)} already uses the tool prefix ${conflict.prefix}. Uncheck one of the two servers to save.`;
    return undefined;
  };
  const warning = validate();
  const changedElsewhere = saved && base.revision && saved.revision !== base.revision;
  const [rows, chosen, setChosen] = (
    {
      members: [memberRows, members, setMembers],
      groups: [groupRows, groupIds, setGroupIds],
      servers: [serverRows, servers, setServers],
      skills: [skillRows, skills, setSkills],
    } as const
  )[tab];
  const empty = {
    members: "Add a project first, or save this group and add repositories later.",
    groups: "No project groups yet.",
    servers: "Connect a server first.",
    skills: folded.length ? "Every skill is already in every session." : "Install a skill first.",
  }[tab];
  const search = useSearch(rows, (r) => `${r.label} ${r.id} ${r.detail ?? ""}`);
  const toggle = (id: string, on: boolean) => setChosen((prev) => toggleChoice(prev, id, on));
  const notice = (group || groupIds.size > 0) && groupSyncNotice(data);
  return (
    <form
      className={group ? "project-form group-form" : "project-form"}
      onSubmit={(e) => {
        e.preventDefault();
        // A group created from an assignment picker has its own submit, inside the original dialog's React tree.
        e.stopPropagation();
        if (warning || changedElsewhere) return;
        const changes = assignmentChanges(openedGroups, groupIds);
        save({
          id,
          ...(group && changedMembers && { members: [...members] }),
          ...((changes.add.length || changes.remove.length) && { groups: changes }),
          ...(Object.keys(mcp).length && { mcp }),
          ...((skills.size !== base.skills.length || base.skills.some((id) => !skills.has(id))) && {
            skills: [...skills],
          }),
          inheritDefaults: edit.id === "*" || (repository && inherit),
          revision: base.revision,
        });
      }}
    >
      {changedElsewhere && (
        <div className="item" role="status">
          <span className="grow">
            <strong>Project changed elsewhere</strong>
            <small>Reload to see the latest changes. This discards your unsaved choices.</small>
          </span>
          <Button variant="tertiary" size="sm" onPress={() => reload(saved)}>
            Reload
          </Button>
        </div>
      )}
      {!edit.id &&
        (virtual || group ? (
          <Field
            label={group ? "Group name" : "Name"}
            description="Lowercase letters, digits and dashes."
            name="id"
            isRequired
            value={input}
            onChange={setInput}
            pattern="[a-z0-9][a-z0-9\-]{0,63}"
            placeholder={group ? "team" : "grok"}
          />
        ) : (
          <Field
            label="Repository"
            name="id"
            isRequired
            value={input}
            onChange={setInput}
            pattern="[^\/\s@][^\/\s]*\/[^\/\s]+"
            placeholder="owner/repo"
          />
        ))}
      {repository && (
        <div className="rows">
          <Toggle
            label="Include global MCP servers"
            description={
              globalServers.size ? [...globalServers].map(name).join(", ") : "Global defaults has no MCP servers yet"
            }
            isSelected={inherit}
            onChange={setInherit}
          />
        </div>
      )}
      {membersOnly ? (
        <p className="note">
          This saves the group in Projects and selects it here. Your direct assignments stay selected.
        </p>
      ) : (
        <Segmented
          label={group ? "Project group" : "Tools"}
          value={tab}
          onChange={(id) => {
            setTab(id);
            search.setQuery("");
          }}
          options={[
            group && {
              id: "members",
              label: (
                <>
                  <FolderGit2 size={14} />
                  Repositories{members.size ? ` · ${members.size}` : ""}
                </>
              ),
            },
            chooseGroups && {
              id: "groups",
              label: (
                <>
                  <Layers size={14} /> Groups{groupIds.size ? ` · ${groupIds.size}` : ""}
                </>
              ),
            },
            {
              id: "servers",
              label: (
                <>
                  <Boxes size={14} />
                  MCP servers{servers.size ? ` · ${servers.size}` : ""}
                </>
              ),
            },
            {
              id: "skills",
              label: (
                <>
                  <Sparkles size={14} />
                  Skills{skills.size ? ` · ${skills.size}` : ""}
                </>
              ),
            },
          ]}
        />
      )}
      {tab === "groups" && (
        <p className="note">Joining a group adds its servers and skills. Leaving keeps your direct assignments.</p>
      )}
      {(rows.length > 6 || search.query) && (
        <SearchField
          search={search}
          label="Search"
          placeholder={`Search ${rows.length} ${tab === "members" ? "repositories" : tab}`}
        />
      )}
      <div className="rows picker">
        {search.shown.map((r) => (
          <Check className="item" key={r.id} isSelected={chosen.has(r.id)} onChange={(on) => toggle(r.id, on)}>
            {r.dot !== undefined && <span className={`dot ${r.dot}`} />}
            <span className="grow">
              <strong>{r.label}</strong>
              {r.detail && (
                <small className="clamp-2" title={r.detail}>
                  {r.detail}
                </small>
              )}
            </span>
          </Check>
        ))}
        {!search.shown.length && <Empty>{search.nothing ? `Nothing matches "${search.query}".` : empty}</Empty>}
      </div>
      {tab === "skills" && folded.length > 0 && (
        <Disclosure summary={`${folded.length} ${folded.length === 1 ? "skill" : "skills"} in every session`}>
          <p className="note">{folded.join(", ")}</p>
        </Disclosure>
      )}
      {warning && (
        <p className="danger" role="alert">
          {warning}
        </p>
      )}
      {notice && <p className="note">{notice}</p>}
      <Button type="submit" size="sm" isDisabled={!!warning || !!changedElsewhere}>
        {membersOnly ? "Create group" : group ? "Save group" : "Save project"}
      </Button>
    </form>
  );
}
