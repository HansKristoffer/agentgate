import { useMemo, useState } from "react";
import { Boxes, FolderGit2, Sparkles } from "lucide-react";
import { groupsFor, isProjectGroup, isRepository, isVirtual, type Project, type Status } from "@agentgate/protocol";
import type { ControlOps } from "@agentgate/protocol/control";
import { Button } from "@heroui/react";
import { Check, Empty, Field, SearchField, Segmented, Toggle, useSearch } from "./ui.tsx";
import { aliasOf } from "./Assignments.tsx";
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
  save,
}: {
  data: Status;
  edit: Editing;
  /** A repository chosen with Find on this machine. */
  picked: string;
  save: (project: ControlOps["project set"]["input"]) => void;
}) {
  const virtual = edit.virtual || isVirtual(edit.id);
  const group = edit.members !== undefined || isProjectGroup(edit.id);
  const repository = edit.id !== "*" && !virtual && !group;
  const groups = useMemo(
    () => (repository ? groupsFor(data.projects, edit.id || picked) : []),
    [repository, data.projects, edit.id, picked],
  );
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
  };
  const [tab, setTab] = useState<"members" | "servers" | "skills">(group ? "members" : "servers");
  const global = data.projects.find((p) => p.id === "*");
  const globalServers = useMemo(
    () => new Set(repository ? Object.values(global?.mcp ?? {}) : []),
    [repository, global],
  );
  const name = (id: string) => data.servers.find((s) => s.id === id)?.label ?? id;

  // Per-session servers start inside a worktree, which a remote client doesn't have. Servers the project already has lead.
  const serverRows = useMemo(() => {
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
            ...groups.filter((g) => aliasOf(g, s.id)).map((g) => `Assigned to ${g.id}`),
            inherit && globalServers.has(s.id) && "Already included from Global defaults",
          ]
            .filter(Boolean)
            .join(" · "),
        };
      });
    if (group) {
      for (const id of new Set(Object.values(base.mcp))) {
        if (!available.some((row) => row.id === id)) {
          available.unshift({ id, label: id, detail: "Unavailable. Uncheck to remove the assignment." });
        }
      }
    }
    return available;
  }, [data.servers, virtual, base, inherit, globalServers, groups, group]);
  const { skillRows, folded } = useMemo((): { skillRows: Row[]; folded: string[] } => {
    const skillChoices = projectSkillChoices(data, edit.id, base.skills);
    return {
      folded: skillChoices.filter((c) => c.redundant).map((c) => c.id),
      skillRows: skillChoices.filter((c) => !c.redundant).map((c) => ({ id: c.id, label: c.id, detail: c.detail })),
    };
  }, [data, edit.id, base.skills]);

  const memberRows: Row[] = data.projects.filter((p) => isRepository(p.id)).map((p) => ({ id: p.id, label: p.id }));
  const missing = [...members].filter((id) => !memberRows.some((row) => row.id === id));
  for (const id of missing) memberRows.unshift({ id, label: id, detail: "Unavailable. Uncheck to remove." });

  // Only an explicit deselection removes a prefix. A group's server may still be syncing.
  const mcp: Record<string, string | null> = {};
  for (const [prefix, id] of Object.entries(base.mcp)) {
    if (!servers.has(id)) mcp[prefix] = null;
  }
  let conflict: string | undefined;
  for (const id of servers) {
    if (aliasOf(base, id)) continue;
    const owner = base.mcp[id];
    if (owner && servers.has(owner)) {
      conflict = `${name(owner)} already uses the tool prefix ${id}. Uncheck one of the two servers to save.`;
      break;
    }
    mcp[id] = id;
  }
  const warning = missing.length
    ? `${missing.join(", ")} unavailable. Uncheck missing repositories to save.`
    : conflict;
  const [rows, chosen, setChosen] =
    tab === "members"
      ? ([memberRows, members, setMembers] as const)
      : tab === "servers"
        ? ([serverRows, servers, setServers] as const)
        : ([skillRows, skills, setSkills] as const);
  const search = useSearch(rows, (r) => `${r.label} ${r.id}`);
  const toggle = (id: string, on: boolean) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  return (
    <form
      className={group ? "project-form group-form" : "project-form"}
      onSubmit={(e) => {
        e.preventDefault();
        if (warning) return;
        const typed = String(new FormData(e.currentTarget).get("id") ?? "").trim();
        save({
          id: edit.id || (group ? `group:${typed}` : virtual ? `@${typed}` : typed),
          ...(group && { members: [...members] }),
          ...(Object.keys(mcp).length && { mcp }),
          ...((skills.size !== base.skills.length || base.skills.some((id) => !skills.has(id))) && {
            skills: [...skills],
          }),
          inheritDefaults: !virtual && (edit.id === "*" || inherit),
          revision: base.revision,
        });
      }}
    >
      {saved && base.revision && saved.revision !== base.revision && (
        <div className="item" role="status">
          <span className="grow">
            <strong>Project changed elsewhere</strong>
            <small>
              Saving is refused until you reload, which starts from the latest and drops your unsaved choices.
            </small>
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
            pattern="[a-z0-9][a-z0-9\-]{0,63}"
            placeholder={group ? "team" : "grok"}
          />
        ) : (
          <Field
            label="Repository"
            name="id"
            isRequired
            key={picked}
            defaultValue={picked}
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
      {rows.length > 6 && (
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
              {r.detail && <small>{r.detail}</small>}
            </span>
          </Check>
        ))}
        {!search.shown.length && (
          <Empty>
            {search.nothing
              ? `Nothing matches "${search.query}".`
              : tab === "members"
                ? "Add a project first, or save this group and add repositories later."
                : tab === "servers"
                  ? "Connect a server first."
                  : folded.length
                    ? "Every skill is already in every session."
                    : "Install a skill first."}
          </Empty>
        )}
      </div>
      {tab === "skills" && folded.length > 0 && (
        <p className="note">Already in every session, so not listed: {folded.join(", ")}.</p>
      )}
      {warning && (
        <p className="danger" role="alert">
          {warning}
        </p>
      )}
      <Button type="submit" size="sm" isDisabled={!!warning}>
        {group ? "Save group" : "Save project"}
      </Button>
    </form>
  );
}
