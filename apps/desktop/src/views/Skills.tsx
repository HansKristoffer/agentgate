import { useMemo, useState } from "react";
import { truncate, typedSwitch } from "hanzio";
import { ArrowRight, FileText, FolderGit2, Plus, Sparkles } from "lucide-react";
import { slugify, type SkillPreviewResponse, type SkillSearchResult } from "@agentgate/protocol";
import { Button, Input, TextField, toast } from "@heroui/react";
import {
  Badge,
  Check,
  CopyButton,
  Empty,
  Field,
  FormModal,
  Modal,
  NoMatches,
  Panel,
  HeaderActions,
  RowMenu,
  SearchField,
  Segmented,
  Tags,
  Working,
  usePending,
  useSearch,
} from "../components/ui.tsx";
import { AssignProjects, chosenProjects, ProjectChecks } from "../components/Assignments.tsx";
import { projectLabel, projectUsage, toggleChoice } from "../project-assignment.ts";
import type { ViewProps } from "../types.ts";
import { control, request } from "../api.ts";
import { ago, askFirst, field, idPath, confirmDelete } from "./utils.ts";

const TEMPLATE = `---
name: my-skill
description: What this skill does, and when the agent should use it.
---

Instructions for the agent.
`;
const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KB`);
const places = (ids: string[]) => ids.map((id) => (id === "*" ? "Every session" : projectLabel(id)));
/** The projects a skill is linked into, as tags; Global defaults puts it in every session. */
function Where({ ids }: { ids: string[] }) {
  if (!ids.length) return <small>Not assigned yet</small>;
  return (
    <div className="uses">
      <Tags icon={FolderGit2} title="Groups and projects" tags={places(ids)} />
    </div>
  );
}
type Editor = { id?: string; skillMd: string; revision?: string };
/** A clash at a coding tool's own instructions file rather than at a skill folder (skill-links.ts). */
const isInstructions = (path: string) => /[/\\](CLAUDE|AGENTS)\.md$/.test(path);
const repoName = (url: string) => url.replace("https://github.com/", "");
/** Where a skill came from: skills.sh installs are recorded as owner/repo, everything else by its repository or folder. */
const sourceMeta = (source: string | undefined, bytes: number) => {
  const sz = size(bytes);
  if (!source) return `Hand-written · ${sz}`;
  if (/^[\w.-]+\/[\w.-]+(@.+)?$/.test(source)) return `skills.sh · ${source} · ${sz}`;
  if (/^[/~.]/.test(source)) return `Local folder · ${sz}`;
  return `${repoName(source).replace(/\.git$/, "")} · ${sz}`;
};

export function Skills(props: ViewProps) {
  const { data, connection, perform } = props;
  const pending = usePending();
  const [add, setAdd] = useState<"browse" | "source" | "repo" | "write">();
  const [results, setResults] = useState<SkillSearchResult[]>();
  const [preview, setPreview] = useState<SkillPreviewResponse & { source: string; selected: Set<string> }>();
  const [editor, setEditor] = useState<Editor>();
  const [instructions, setInstructions] = useState<{ text: string; revision?: string }>();
  const defaults = data.projects.find((p) => p.id === "*");
  const agentsMd = defaults?.agentsMd ?? "";
  const agentsMdPath = data.agentsMdPath;
  const [skillName, setSkillName] = useState("");
  const [assign, setAssign] = useState<string>();
  const [repoAssign, setRepoAssign] = useState<string>();
  const assignedRepo = data.skillRepos.find((r) => r.url === repoAssign);
  const usage = useMemo(() => projectUsage(data.projects, "skills"), [data.projects]);
  const search = useSearch(data.skills, (k) =>
    [k.id, k.description, k.source, ...(usage.get(k.id)?.search ?? [])].join(" "),
  );
  const repoUrls = useMemo(() => new Set(data.skillRepos.map((r) => r.url)), [data.skillRepos]);
  const load = (source: string, skill?: string) =>
    perform(async () => {
      const fetched = await control(connection, "skills preview", { source, skill });
      setAdd(undefined);
      const selected = fetched.skills.filter((k) => !k.conflict && (fetched.skills.length === 1 || !k.installed));
      setPreview({ source, ...fetched, selected: new Set(selected.map((k) => k.id)) });
    });
  const editorForm = (draft: Editor) => (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const id = draft.id ?? slugify(skillName);
        let skillMd = String(f.get("skillMd") ?? "");
        // Agents read the name from the frontmatter, so a new skill's must match the slug it is saved under.
        if (!draft.id && skillMd.startsWith("---")) skillMd = skillMd.replace(/^name:.*$/m, `name: ${id}`);
        void perform(async () => {
          if (!id) throw new Error("Use at least one letter or digit in the name");
          if (!draft.id && data.skills.some((k) => k.id === id)) throw new Error(`${id} already exists`);
          if (draft.id) await control(connection, "skills edit", { id, skillMd, revision: draft.revision });
          else {
            const projects = chosenProjects(f);
            await control(connection, "skills new", { id, skillMd, ...(projects.length && { projects }) });
          }
          setEditor(undefined);
          setAdd(undefined);
          if (!draft.id && !data.daemon.projectAssignments) setAssign(id);
        }, "Skill saved");
      }}
    >
      <div className="assignment-setup">
        <div>
          {!draft.id && (
            <Field
              label="Name"
              isRequired
              value={skillName}
              onChange={setSkillName}
              placeholder="e.g. Release checklist"
              description={
                slugify(skillName)
                  ? `Agents see it as ${slugify(skillName)}.`
                  : "Any name. Agents see a short version of it."
              }
            />
          )}
          <Field
            multiline
            className="field skill-md"
            label="SKILL.md"
            name="skillMd"
            isRequired
            defaultValue={draft.skillMd}
          />
        </div>
        {!draft.id && data.daemon.projectAssignments && (
          <ProjectChecks {...props} selected={[]} skills={[slugify(skillName)]} />
        )}
      </div>
      <Button type="submit" size="sm">
        Save skill
      </Button>
    </form>
  );
  const resolveConflict = (path: string, use: "agentgate" | "keep") =>
    control(connection, "skills resolve", { path, use });
  const keepExisting = (path: string) =>
    void perform(() => resolveConflict(path, "keep"), "Kept. Agentgate leaves this skill alone on this machine.");
  const useAgentgates = (path: string) =>
    askFirst(
      `Move ${path} into Agentgate's skill-backups folder and link Agentgate's copy in its place?`,
      { okLabel: "Use Agentgate's" },
      () =>
        perform(async () => {
          const { backup } = await resolveConflict(path, "agentgate");
          toast(`Agentgate's copy is linked. The old one is in ${backup}`);
        }),
    );
  return (
    <>
      <HeaderActions>
        <Button
          size="sm"
          onPress={() => {
            setSkillName("");
            setAdd("browse");
          }}
        >
          <Plus size={15} />
          Add skills
        </Button>
      </HeaderActions>
      {(data.skillHealth.errors.length > 0 || data.skillConflicts.length > 0) && (
        <Panel
          title="Skills need attention"
          detail={
            data.skillConflicts.length
              ? "Choose which copy to keep; Agentgate retries the rest automatically"
              : "Agentgate retries these automatically"
          }
        >
          {data.skillHealth.errors.map((error, index) => (
            <div className="item" key={`${error.path}:${index}`}>
              <span className="grow">
                <strong>{error.path}</strong>
                <small className="danger">{error.message}</small>
              </span>
            </div>
          ))}
          {/* A folder we didn't create already holds a skill by this name, so we only replace it when asked. */}
          {data.skillConflicts.map((path) => (
            <div className="item" key={path}>
              <span className="grow">
                <strong>{path}</strong>
                <small className="danger">
                  {isInstructions(path)
                    ? "Your own instructions file is here, so Agentgate's AGENTS.md isn't linked."
                    : "Another skill with this name is already here, so Agentgate's copy isn't linked."}
                </small>
              </span>
              <Button size="sm" variant="tertiary" onPress={() => keepExisting(path)}>
                Keep this one
              </Button>
              <Button size="sm" onPress={useAgentgates(path)}>
                Use Agentgate's
              </Button>
            </div>
          ))}
        </Panel>
      )}
      {data.skillKept.length > 0 && (
        <Panel title="Kept on this machine" detail="Kept instead of Agentgate's copy of the same skill">
          {data.skillKept.map((path) => (
            <div className="item" key={path}>
              <span className="grow">
                <strong>{path}</strong>
                <small>Agentgate's copy isn't linked here.</small>
              </span>
              <Button size="sm" variant="tertiary" onPress={useAgentgates(path)}>
                Use Agentgate's
              </Button>
            </div>
          ))}
        </Panel>
      )}
      {agentsMdPath && (
        <Panel title="AGENTS.md" detail="Global instructions synced to every machine. Edit here or directly on disk">
          <div className="item">
            <div className="machine-icon">
              <FileText size={16} />
            </div>
            <div className="grow">
              <div className="row group">
                <strong>{agentsMdPath}</strong>
                <CopyButton subtle text={agentsMdPath} done="Copied the path" label="Copy path" />
              </div>
              <small>
                {agentsMd.trim()
                  ? `${truncate(agentsMd.trim().split("\n")[0]!, 120)} · ${size(new TextEncoder().encode(agentsMd).length)}`
                  : "Empty, so sessions get nothing from it yet."}
              </small>
            </div>
            <Button
              size="sm"
              variant="tertiary"
              onPress={() => setInstructions({ text: agentsMd, revision: defaults?.revision })}
            >
              Edit
            </Button>
          </div>
        </Panel>
      )}
      <Panel
        foot={`Project skills are linked into ${data.checkouts.length} local ${data.checkouts.length === 1 ? "checkout" : "checkouts"} on this machine. A repository is added when a session starts in it, or when you scan a folder in Projects.`}
      >
        {(data.skills.length > 6 || search.query) && (
          <div className="item">
            <SearchField
              search={search}
              label="Search skills"
              placeholder="Search skills, sources, groups or repositories"
              className="field grow"
            />
          </div>
        )}
        <NoMatches search={search} />
        {!data.skills.length && (
          <Empty>
            <Sparkles size={22} />
            <strong>Install your first skill</strong>
            <p>
              Browse skills.sh, add one from a GitHub repository or folder, or write your own. Choose which groups and
              projects use it before you save.
            </p>
          </Empty>
        )}
        {search.shown.map((skill) => (
          <div className="item" key={skill.id}>
            <div className="machine-icon">
              <Sparkles size={16} />
            </div>
            <div className="grow">
              <div className="row group">
                <strong>{skill.id}</strong>
                {/* Sits right after the name in its own room, so nothing shifts or hides when it appears on hover. */}
                <CopyButton subtle text={skill.id} done={`Copied ${skill.id}`} label={`Copy ${skill.id}`} />
                {pending.has(`update:${skill.id}`) && <Working>Updating</Working>}
              </div>
              {skill.description && <small className="clamp-2">{skill.description}</small>}
              <small>{sourceMeta(skill.source, skill.size)}</small>
              <Where ids={usage.get(skill.id)?.direct ?? []} />
            </div>
            {!usage.get(skill.id)?.direct.length && (
              <Button size="sm" variant="tertiary" onPress={() => setAssign(skill.id)}>
                Assign
              </Button>
            )}
            <RowMenu
              label={`More for ${skill.id}`}
              items={[
                { label: "Choose groups and projects", onAction: () => setAssign(skill.id) },
                // A skill with a source follows it; only hand-written skills can be edited.
                !skill.source && {
                  label: "Edit",
                  onAction: () =>
                    void perform(async () => {
                      const { skillMd, revision } = await request<{ skillMd: string; revision: string }>(
                        connection,
                        `/skills/${idPath(skill.id)}`,
                      );
                      setEditor({ id: skill.id, skillMd, revision });
                    }),
                },
                !!skill.source && {
                  label: "Update from source",
                  onAction: () =>
                    void perform(
                      async () => {
                        const [result] = await control(connection, "skills update", { id: skill.id });
                        toast(result?.outcome === "updated" ? `${skill.id} updated` : `${skill.id} is up to date`);
                      },
                      undefined,
                      `update:${skill.id}`,
                    ),
                },
                !(skill.source && repoUrls.has(skill.source)) && {
                  label: "Delete",
                  danger: true,
                  onAction: confirmDelete(skill.id, () =>
                    perform(() => control(connection, "skills rm", { id: skill.id }), "Skill deleted"),
                  ),
                },
              ]}
            />
          </div>
        ))}
      </Panel>
      {data.skillRepos.length > 0 && (
        <Panel
          title="GitHub repositories"
          detail="Checked every 10 minutes across machines; added and removed skills sync automatically"
        >
          {data.skillRepos.map((repo) => (
            <div className="item" key={repo.url}>
              <div className="machine-icon">
                <FolderGit2 size={16} />
              </div>
              <div className="grow">
                <div className="row">
                  <strong>{repoName(repo.url)}</strong>
                  {pending.has(`sync:${repo.url}`) ? (
                    <Working>Syncing</Working>
                  ) : (
                    repo.error && <Badge>Sync failed</Badge>
                  )}
                </div>
                <small>
                  {places(repo.projects).join(", ")} · {repo.skills.length}{" "}
                  {repo.skills.length === 1 ? "skill" : "skills"} ·{" "}
                  {repo.syncedAt ? `checked ${ago(repo.syncedAt)}` : "not checked on this machine yet"}
                </small>
                {repo.error && <small className="danger">{repo.error}</small>}
                {repo.skipped.map((reason) => (
                  <small key={reason} className="danger">
                    Skipped {reason}
                  </small>
                ))}
              </div>
              <RowMenu
                label={`More for ${repoName(repo.url)}`}
                items={[
                  {
                    label: "Sync now",
                    onAction: () =>
                      void perform(
                        async () => {
                          const [result] = await control(connection, "skills repo sync", { url: repo.url });
                          toast(
                            result?.outcome === "updated"
                              ? `${repoName(repo.url)} synced`
                              : `${repoName(repo.url)} is up to date`,
                          );
                        },
                        undefined,
                        `sync:${repo.url}`,
                      ),
                  },
                  ...repo.conflicts.map((id) => {
                    const from = data.skills.find((k) => k.id === id)?.source;
                    return {
                      label: `Use this repo's ${id}`,
                      onAction: askFirst(
                        `Replace ${id}${from ? ` from ${repoName(from)}` : ""} with ${repoName(repo.url)}'s copy on every paired machine? It is then used where ${repoName(repo.url)} is.`,
                        { okLabel: "Replace" },
                        () =>
                          perform(
                            () => control(connection, "skills repo use", { url: repo.url, id }),
                            `${id} now comes from ${repoName(repo.url)}`,
                          ),
                      ),
                    };
                  }),
                  { label: "Choose groups and projects", onAction: () => setRepoAssign(repo.url) },
                  {
                    label: "Disconnect",
                    danger: true,
                    onAction: askFirst(
                      `Disconnect ${repoName(repo.url)}? Its skills are removed from every paired machine.`,
                      { destructive: true, okLabel: "Disconnect" },
                      () =>
                        perform(
                          () => control(connection, "skills repo rm", { url: repo.url }),
                          "Repository disconnected",
                        ),
                    ),
                  },
                ]}
              />
            </div>
          ))}
        </Panel>
      )}
      {add && (
        <Modal title="Add skills" size={add === "write" ? "lg" : undefined} close={() => setAdd(undefined)}>
          <Segmented
            label="Where the skills come from"
            value={add}
            onChange={setAdd}
            options={[
              { id: "browse", label: "skills.sh" },
              { id: "source", label: "Source" },
              { id: "repo", label: "Synced repo" },
              { id: "write", label: "Write" },
            ]}
          />
          {typedSwitch(add, {
            browse: () => (
              <>
                <form
                  className="inline-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const q = field(new FormData(e.currentTarget), "q");
                    void perform(async () =>
                      setResults(
                        await request<SkillSearchResult[]>(connection, `/skills/search?q=${encodeURIComponent(q)}`),
                      ),
                    );
                  }}
                >
                  <TextField name="q" isRequired minLength={2} aria-label="Search skills" className="grow">
                    <Input placeholder="react, testing, postgres…" />
                  </TextField>
                  <Button type="submit" size="sm" variant="tertiary">
                    Search
                  </Button>
                </form>
                {results && (
                  <div className="tool-list">
                    {results.length ? (
                      results.map((r) => (
                        <div key={`${r.source}@${r.skill}`} className="row">
                          <span className="grow">
                            <code>{r.skill}</code>
                            <p>
                              {r.source} · {r.installs.toLocaleString()} installs
                              {data.skills.some((k) => k.id === r.skill) && " · installed"}
                            </p>
                          </span>
                          <Button size="sm" variant="ghost" onPress={() => void load(r.source, r.skill)}>
                            Preview
                          </Button>
                        </div>
                      ))
                    ) : (
                      <Empty>No skills found.</Empty>
                    )}
                  </div>
                )}
              </>
            ),
            source: () => (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void load(field(new FormData(e.currentTarget), "source"));
                }}
              >
                <Field
                  label="Source"
                  name="source"
                  isRequired
                  description="A GitHub owner/repo (optionally @skill), a Git or GitHub URL, or a folder on the daemon's machine. Fetched with npx skills."
                  placeholder="vercel-labs/agent-skills"
                />
                <Button type="submit" size="sm">
                  Find skills
                  <ArrowRight size={15} />
                </Button>
              </form>
            ),
            repo: () => (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  void perform(async () => {
                    const projects = chosenProjects(f);
                    if (!projects.length) throw new Error("Choose Every session, a group or a project");
                    await control(connection, "skills repo add", { url: field(f, "url"), projects });
                    setAdd(undefined);
                  }, "Repository connected");
                }}
              >
                <div className="assignment-setup">
                  <div>
                    <Field
                      label="Repository"
                      name="url"
                      isRequired
                      description="Agentgate syncs all skills in .claude/skills/, .agents/skills/ and skills/ at the root of a public repository."
                      placeholder="https://github.com/owner/repo"
                    />
                    <p className="note">
                      Skills can run scripts in your sessions and are copied to every paired machine. New commits are
                      installed automatically, so connect only repositories you trust.
                    </p>
                  </div>
                  <ProjectChecks {...props} syncedRepo selected={[]} />
                </div>
                <Button type="submit" size="sm">
                  <Plus size={15} />
                  Connect
                </Button>
              </form>
            ),
            write: () => editorForm({ skillMd: TEMPLATE }),
          })}
        </Modal>
      )}
      {repoAssign && (
        <AssignProjects
          {...props}
          syncedRepo
          skills={assignedRepo?.skills}
          selected={assignedRepo?.projects ?? []}
          title={`Where ${repoName(repoAssign)} is used`}
          note="All of the repository's skills are linked to the groups and projects you add and unlinked from the ones you remove."
          close={() => setRepoAssign(undefined)}
          save={(change, chosen) => {
            if (!chosen.length) throw new Error("Choose at least one group or project, or disconnect the repository");
            return control(connection, "skills repo projects", { url: repoAssign, change });
          }}
        />
      )}
      {preview && (
        <FormModal
          title={preview.source}
          close={() => setPreview(undefined)}
          button={
            <>
              <Plus size={15} />
              Install
            </>
          }
          submit={(f) => {
            const ids = [...preview.selected];
            void perform(
              async () => {
                if (!ids.length) throw new Error("Choose at least one skill");
                await control(connection, "skills add", {
                  token: preview.token,
                  ids,
                  projects: chosenProjects(f),
                });
                setPreview(undefined);
              },
              ids.length === 1 ? "Skill installed" : `${ids.length} skills installed`,
            );
          }}
        >
          <div className="assignment-setup">
            <div>
              <p className="note">
                Skills can run scripts in your sessions and are copied to every paired machine. Install only sources you
                trust.
              </p>
              <fieldset className="checklist">
                <legend>Skills</legend>
                <div className="rows">
                  {preview.skills.map((k) => (
                    <Check
                      className="item"
                      key={k.id}
                      isDisabled={!!k.conflict}
                      isSelected={preview.selected.has(k.id)}
                      onChange={(on) => setPreview({ ...preview, selected: toggleChoice(preview.selected, k.id, on) })}
                    >
                      <span className="grow">
                        <span className="row">
                          <strong>{k.id}</strong>
                          {k.installed && <Badge>{k.conflict ?? "Installed · updates it"}</Badge>}
                          {k.security &&
                            Object.entries(k.security)
                              .filter(([key]) => key !== "details")
                              .map(([key, value]) => (
                                <Badge key={key} good={/^(safe|low|0 alerts)$/i.test(value)}>
                                  {key}: {value}
                                </Badge>
                              ))}
                        </span>
                        {k.description && <small className="clamp-2">{k.description}</small>}
                        <small>
                          {k.files} {k.files === 1 ? "file" : "files"} · {size(k.size)}
                        </small>
                      </span>
                    </Check>
                  ))}
                </div>
              </fieldset>
            </div>
            <ProjectChecks {...props} selected={[]} skills={[...preview.selected]} />
          </div>
        </FormModal>
      )}
      {assign && (
        <AssignProjects
          {...props}
          skills={[assign]}
          selected={usage.get(assign)?.direct ?? []}
          title={`Where ${assign} is used`}
          close={() => setAssign(undefined)}
          save={(change) => control(connection, "skills projects", { id: assign, change })}
        />
      )}
      {editor && (
        <Modal title={`Edit ${editor.id}`} size="lg" close={() => setEditor(undefined)}>
          {editorForm(editor)}
        </Modal>
      )}
      {instructions && (
        <FormModal
          title="Edit AGENTS.md"
          size="lg"
          close={() => setInstructions(undefined)}
          submit={(f) => {
            const text = String(f.get("text") ?? "");
            void perform(async () => {
              await control(connection, "agents-md set", { text, revision: instructions.revision });
              setInstructions(undefined);
            }, "AGENTS.md saved. New sessions on every machine use it.");
          }}
        >
          <Field
            multiline
            className="field skill-md"
            label="AGENTS.md"
            name="text"
            defaultValue={instructions.text}
            description="Leave empty to remove it from every session."
          />
        </FormModal>
      )}
    </>
  );
}
