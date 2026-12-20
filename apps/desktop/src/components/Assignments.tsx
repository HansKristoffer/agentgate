import { useState } from "react";
import {
  groupsFor,
  isProjectGroup,
  isRepository,
  isVirtual,
  type ProjectChange,
  type PublicProject,
  type ServerSummary,
} from "@agentgate/protocol";
import { Button } from "@heroui/react";
import { groupSyncNotice } from "@agentgate/protocol/attention";
import { Plus } from "lucide-react";
import { getUniqueValues } from "hanzio";
import { Check, FormModal, Modal, NoMatches, SearchField, useSearch } from "./ui.tsx";
import { ProjectForm } from "./ProjectForm.tsx";
import { control } from "../api.ts";
import type { ViewProps } from "../types.ts";
import {
  aliasOf,
  assignmentChanges,
  assignmentTargets,
  coveredRepositories,
  groupMembersLabel,
  groupName,
  prefixConflict,
  projectLabel,
  serverChoice,
  serverSources,
  supportsGroups,
  toggleChoice,
} from "../project-assignment.ts";
import { repoClashes } from "../skill-assignment.ts";

export function chosenProjects(form: FormData) {
  const error = form.get("project-error");
  if (error) throw new Error(String(error));
  return form.getAll("project") as string[];
}

type Props = Pick<ViewProps, "data" | "connection" | "perform"> & {
  selected: string[];
  skills?: string[];
  syncedRepo?: boolean;
  server?: Pick<ServerSummary, "id" | "mode">;
};

/** A "Use in" dialog sends only what was changed, leaving other machines' edits alone. */
export function AssignProjects({
  title,
  note = "Repositories appear here after you start a session in them, or add or scan them in Projects.",
  close,
  save,
  ...props
}: Props & {
  title: string;
  note?: string;
  close: () => void;
  save: (change: ProjectChange, chosen: string[]) => Promise<unknown>;
}) {
  return (
    <FormModal
      title={title}
      close={close}
      submit={(f) =>
        void props.perform(
          async () => {
            const now = chosenProjects(f);
            const opened = new Set(f.getAll("project-opened") as string[]);
            await save(assignmentChanges(opened, new Set(now)), now);
            close();
          },
          props.server ? "Saved. Start a new Codex session to see the change." : "Saved. New sessions pick it up.",
        )
      }
    >
      <ProjectChecks {...props} />
      <p className="note">{note}</p>
    </FormModal>
  );
}

/** The same picker for new and existing servers, skills and synced skill repositories. */
export function ProjectChecks({ data, connection, perform, selected, skills = [], server, syncedRepo }: Props) {
  const [opened] = useState(() => new Set(selected));
  const [chosen, setChosen] = useState(opened);
  const [creating, setCreating] = useState(false);
  const perSession = server?.mode === "perSession";
  const targets = assignmentTargets(data.projects, opened, perSession);
  const groups = targets.filter((p) => isProjectGroup(p.id));
  const canGroup = supportsGroups(data);
  const search = useSearch(targets, (p) => [p.id, ...(p.members ?? [])].join(" "));
  const selectedIds = targets.filter((p) => chosen.has(p.id)).map((p) => p.id);
  const global = data.projects.find((p) => p.id === "*");
  if (chosen.has("*")) selectedIds.unshift("*");
  const missing = [...chosen].filter(
    (id) => !selectedIds.includes(id) && !(perSession && isVirtual(id) && !opened.has(id)),
  );
  // A connected repository can have different individual skills unlinked in each project.
  const covered = syncedRepo ? [] : coveredRepositories(targets, chosen, server?.id);
  const toggle = (id: string, on: boolean) => setChosen((prev) => toggleChoice(prev, id, on));
  const without = targets.filter((p) => isRepository(p.id) && !p.inheritDefaults).length;
  const clashes = repoClashes(data, skills);
  const names = getUniqueValues(clashes.map((c) => c.skill)).join(", ");
  const repos = getUniqueValues(clashes.map((c) => c.project)).join(", ");
  const globalDetail = server
    ? `Every repository${without ? ` except ${without} that opted out` : ""}`
    : clashes.length
      ? `Claude Code would use this copy of ${names} instead of the local one in ${repos}.`
      : "All repositories, on every machine";
  const inherited = (p: PublicProject) => {
    if (!isRepository(p.id)) return [];
    const memberOf = groupsFor(groups, p.id);
    if (!server) {
      const sources = memberOf.filter((g) => chosen.has(g.id)).map((g) => `group ${groupName(g.id)}`);
      if (chosen.has("*")) sources.push("Every session");
      return sources;
    }
    const visible = serverSources(
      serverChoice(p, server.id, chosen),
      memberOf.map((g) => serverChoice(g, server.id, chosen)),
      p.inheritDefaults && chosen.has("*")
        ? serverChoice(global ?? { id: "*", mcp: {} }, server.id, chosen)
        : undefined,
    );
    return [...(visible.get(server.id) ?? [])];
  };
  const row = (p: PublicProject) => {
    const alias = server && aliasOf(p, server.id);
    const from = inherited(p);
    const taken = server && prefixConflict(p, server.id);
    const detail = [
      taken,
      isProjectGroup(p.id) && groupMembersLabel(p.members),
      alias && alias !== server?.id && `Tool prefix ${alias}`,
      from.length && `${chosen.has(p.id) ? "Also via" : "Via"} ${from.join(", ")}`,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <Check
        className="item"
        key={p.id}
        isDisabled={!!taken && !chosen.has(p.id)}
        isSelected={chosen.has(p.id)}
        onChange={(on) => toggle(p.id, on)}
      >
        <span className="grow">
          <strong>{projectLabel(p.id)}</strong>
          {detail && (
            <small className="clamp-2" title={detail}>
              {detail}
            </small>
          )}
        </span>
      </Check>
    );
  };
  const section = (title: string, matches: (id: string) => boolean) => {
    const rows = search.shown.filter((p) => matches(p.id));
    return (
      rows.length > 0 && (
        <div role="group" aria-label={title}>
          <div className="assignment-heading">{title}</div>
          {rows.map(row)}
        </div>
      )
    );
  };
  const globalAlias = server && global && aliasOf(global, server.id);
  const globalConflict = server && global && prefixConflict(global, server.id);
  const notice = selectedIds.some(isProjectGroup) && groupSyncNotice(data);
  return (
    <fieldset className="checklist assignments">
      <legend className="row">
        <span className="grow">Use in{selectedIds.length ? ` · ${selectedIds.length} selected` : ""}</span>
        {canGroup && (
          <Button type="button" size="sm" variant="ghost" onPress={() => setCreating(true)}>
            <Plus size={14} /> New group
          </Button>
        )}
      </legend>
      {[...opened].map((id) => (
        <input type="hidden" key={id} name="project-opened" value={id} />
      ))}
      {selectedIds.map((id) => (
        <input type="hidden" key={id} name="project" value={id} />
      ))}
      {(targets.length > 6 || search.query) && (
        <SearchField search={search} label="Search groups and projects" placeholder="Search groups and projects" />
      )}
      <div className="rows">
        {!search.query.trim() && (
          <Check
            className="item"
            isDisabled={!!globalConflict && !chosen.has("*")}
            isSelected={chosen.has("*")}
            onChange={(on) => toggle("*", on)}
          >
            <span className="grow">
              <strong>{server ? "Global defaults" : "Every session"}</strong>
              <small>
                {globalConflict ?? globalDetail}
                {globalAlias && globalAlias !== server?.id && ` · Tool prefix ${globalAlias}`}
              </small>
            </span>
          </Check>
        )}
        {section("Project groups", isProjectGroup)}
        {section("Repositories", isRepository)}
        {section("Virtual projects", isVirtual)}
        <NoMatches search={search} />
      </div>
      {missing.length > 0 && (
        <div className="row" role="alert">
          <input type="hidden" name="project-error" value="Remove unavailable selections before saving." />
          <small className="danger grow">Unavailable · {missing.map(projectLabel).join(", ")}</small>
          <Button type="button" size="sm" variant="tertiary" onPress={() => setChosen(new Set(selectedIds))}>
            Remove unavailable
          </Button>
        </div>
      )}
      {covered.length ? (
        <div className="row group-foot">
          <small className="grow">
            {covered.length === 1 ? "One direct assignment is" : `${covered.length} direct assignments are`} covered by
            a selected group.
          </small>
          <Button
            type="button"
            size="sm"
            variant="tertiary"
            onPress={() => setChosen(new Set([...chosen].filter((id) => !covered.includes(id))))}
          >
            Clear duplicates
          </Button>
        </div>
      ) : (
        <small className="group-foot">
          {!canGroup
            ? `Update Agentgate on ${data.node} to use project groups.`
            : groups.length
              ? "Group members inherit this automatically. Check a repository to keep a direct assignment too."
              : "Create a group to share this with current and future members."}
        </small>
      )}
      {perSession && [...chosen].some(isVirtual) && (
        <small className="group-foot">Virtual projects have no worktree and won’t be assigned.</small>
      )}
      {notice && <small className="group-foot">{notice} Keep direct assignments until then.</small>}
      {creating && (
        <Modal title="New project group" close={() => setCreating(false)}>
          <ProjectForm
            data={data}
            edit={{ id: "", members: selectedIds.filter(isRepository), mcp: {}, skills: [], inheritDefaults: false }}
            picked=""
            membersOnly
            save={(input) =>
              void perform(async () => {
                const { id } = await control(connection, "project set", input);
                toggle(id, true);
                search.setQuery("");
                setCreating(false);
              }, "Group created and selected")
            }
          />
        </Modal>
      )}
    </fieldset>
  );
}
