import { useMemo, useState } from "react";
import { truncate, typedSwitch } from "hanzio";
import { ArrowRight, Copy, FileText, FolderGit2, Plus, Sparkles } from "lucide-react";
import { confirmDialog } from "@hanskristoffer/taurio/runtime";
import { slugify, type SkillPreview, type SkillSearchResult } from "@agentgate/protocol";
import { Button, Input, TextField, toast } from "@heroui/react";
import {
  Badge,
  Check,
  Empty,
  Field,
  Modal,
  Panel,
  HeaderActions,
  RowMenu,
  Segmented,
  Working,
  usePending,
} from "../components/ui.tsx";
import { AssignProjects, ProjectChecks } from "../components/Assignments.tsx";
import type { ViewProps } from "../types.ts";
import { control, request } from "../api.ts";
import { ago, field, idPath, confirmDelete } from "./utils.ts";

const TEMPLATE = `---
name: my-skill
description: What this skill does, and when the agent should use it.
---

Instructions for the agent.
`;
const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KB`);
const places = (ids: string[]) =>
  ids.includes("*") ? "Every session" : ids.length ? ids.join(", ") : "Not linked to any project yet";
/** The projects a skill is linked into, as tags; Global defaults puts it in every session. */
function Where({ ids }: { ids: string[] }) {
  if (!ids.length) return <small>Not linked to any project yet</small>;
  return (
    <div className="uses">
      <span title="Projects">
        <FolderGit2 size={13} aria-label="Projects" />
        {ids.includes("*") ? <Badge>Every session</Badge> : ids.map((id) => <Badge key={id}>{id}</Badge>)}
      </span>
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

export function Skills({ data, connection, perform }: ViewProps) {
  const pending = usePending();
  const [add, setAdd] = useState<"browse" | "source" | "repo" | "write">();
  const [results, setResults] = useState<SkillSearchResult[]>();
  const [preview, setPreview] = useState<{
    source: string;
    skill?: string;
    token: string;
    skills: SkillPreview[];
  }>();
  const [editor, setEditor] = useState<Editor>();
  const [instructions, setInstructions] = useState<{ text: string; revision?: string }>();
  const defaults = data.projects.find((p) => p.id === "*");
  const agentsMd = defaults?.agentsMd ?? "";
  const agentsMdPath = data.agentsMdPath;
  const [skillName, setSkillName] = useState("");
  const [assign, setAssign] = useState<string>();
  const [repoAssign, setRepoAssign] = useState<string>();
  const assignedRepo = data.skillRepos.find((r) => r.url === repoAssign);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const shown = needle
    ? data.skills.filter((k) => `${k.id} ${k.description}`.toLowerCase().includes(needle))
    : data.skills;
  const usedByMap = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const p of data.projects) {
      for (const id of p.skills) {
        const list = map.get(id);
        if (list) list.push(p.id);
        else map.set(id, [p.id]);
      }
    }
    return map;
  }, [data.projects]);
  const repoUrls = useMemo(() => new Set(data.skillRepos.map((r) => r.url)), [data.skillRepos]);
  const load = (source: string, skill?: string) =>
    perform(async () => {
      const fetched = await control(connection, "skills preview", { source, skill });
      setAdd(undefined);
      setPreview({ source, skill, ...fetched });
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
          else await control(connection, "skills new", { id, skillMd });
          setEditor(undefined);
          setAdd(undefined);
          if (!draft.id) setAssign(id);
        }, "Skill saved");
      }}
    >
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
      <Button type="submit" size="sm">
        Save skill
      </Button>
    </form>
  );
  const resolveConflict = (path: string, use: "agentgate" | "keep") =>
    control(connection, "skills resolve", { path, use });
  const keepExisting = (path: string) =>
    void perform(() => resolveConflict(path, "keep"), "Kept. Agentgate leaves this skill alone on this machine.");
  const useAgentgates = async (path: string) => {
    const ok = await confirmDialog(
      `Move ${path} into Agentgate's skill-backups folder and link Agentgate's copy in its place?`,
      { okLabel: "Use Agentgate's" },
    );
    if (ok)
      void perform(async () => {
        const { backup } = await resolveConflict(path, "agentgate");
        toast(`Agentgate's copy is linked. The old one is in ${backup}`);
      });
  };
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
              <Button size="sm" onPress={() => useAgentgates(path)}>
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
              <Button size="sm" variant="tertiary" onPress={() => useAgentgates(path)}>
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
                <Button
                  isIconOnly
                  size="sm"
                  variant="ghost"
                  aria-label="Copy path"
                  className="-ml-1.5 size-5 min-w-0 rounded-md text-(--muted) opacity-0 group-hover:opacity-100 hover:text-(--foreground) focus-visible:opacity-100"
                  onPress={() => void navigator.clipboard.writeText(agentsMdPath).then(() => toast("Copied the path"))}
                >
                  <Copy size={12} />
                </Button>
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
        {data.skills.length > 6 && (
          <div className="item">
            <TextField aria-label="Search skills" value={query} onChange={setQuery} className="field grow">
              <Input type="search" placeholder={`Search ${data.skills.length} skills`} />
            </TextField>
          </div>
        )}
        {needle && !shown.length && <Empty>Nothing matches "{query}".</Empty>}
        {!data.skills.length && (
          <Empty>
            <Sparkles size={22} />
            <strong>Install your first skill</strong>
            <p>
              Browse skills.sh, add one from a GitHub repository or folder, or write your own. Then choose which
              projects use it.
            </p>
          </Empty>
        )}
        {shown.map((skill) => (
          <div className="item" key={skill.id}>
            <div className="machine-icon">
              <Sparkles size={16} />
            </div>
            <div className="grow">
              <div className="row group">
                <strong>{skill.id}</strong>
                {/* Sits right after the name in its own room, so nothing shifts or hides when it appears on hover. */}
                <Button
                  isIconOnly
                  size="sm"
                  variant="ghost"
                  aria-label={`Copy ${skill.id}`}
                  className="-ml-1.5 size-5 min-w-0 rounded-md text-(--muted) opacity-0 group-hover:opacity-100 hover:text-(--foreground) focus-visible:opacity-100"
                  onPress={() => void navigator.clipboard.writeText(skill.id).then(() => toast(`Copied ${skill.id}`))}
                >
                  <Copy size={12} />
                </Button>
                {pending.has(`update:${skill.id}`) && <Working>Updating</Working>}
              </div>
              {skill.description && <small className="clamp-2">{skill.description}</small>}
              <small>{sourceMeta(skill.source, skill.size)}</small>
              <Where ids={usedByMap.get(skill.id) ?? []} />
            </div>
            <RowMenu
              label={`More for ${skill.id}`}
              items={[
                { label: "Choose projects", onAction: () => setAssign(skill.id) },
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
                  onAction: async () => {
                    if (await confirmDelete(skill.id))
                      void perform(() => control(connection, "skills rm", { id: skill.id }), "Skill deleted");
                  },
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
                  {places(repo.projects)} · {repo.skills.length} {repo.skills.length === 1 ? "skill" : "skills"} ·{" "}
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
                  ...repo.conflicts.map((id) => ({
                    label: `Use this repo's ${id}`,
                    onAction: async () => {
                      const from = data.skills.find((k) => k.id === id)?.source;
                      if (
                        await confirmDialog(
                          `Replace ${id}${from ? ` from ${repoName(from)}` : ""} with ${repoName(repo.url)}'s copy on every paired machine? It is then used where ${repoName(repo.url)} is.`,
                          { okLabel: "Replace" },
                        )
                      )
                        void perform(
                          () => control(connection, "skills repo use", { url: repo.url, id }),
                          `${id} now comes from ${repoName(repo.url)}`,
                        );
                    },
                  })),
                  { label: "Choose projects", onAction: () => setRepoAssign(repo.url) },
                  {
                    label: "Disconnect",
                    danger: true,
                    onAction: async () => {
                      if (
                        await confirmDialog(
                          `Disconnect ${repoName(repo.url)}? Its skills are removed from every paired machine.`,
                          { destructive: true, okLabel: "Disconnect" },
                        )
                      )
                        void perform(
                          () => control(connection, "skills repo rm", { url: repo.url }),
                          "Repository disconnected",
                        );
                    },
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
                  const projects = f.getAll("project") as string[];
                  void perform(async () => {
                    if (!projects.length) throw new Error("Choose every session or at least one project");
                    await control(connection, "skills repo add", { url: field(f, "url"), projects });
                    setAdd(undefined);
                  }, "Repository connected");
                }}
              >
                <Field
                  label="Repository"
                  name="url"
                  isRequired
                  description="A public repository. Agentgate installs every skill in its .claude/skills and .agents/skills folders and keeps them in sync."
                  placeholder="https://github.com/owner/repo"
                />
                <p className="note">
                  Skills can run scripts in your sessions and are copied to every paired machine. New commits are
                  installed automatically, so connect only repositories you trust.
                </p>
                <ProjectChecks data={data} selected={[]} />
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
          title={`Where ${repoName(repoAssign)} is used`}
          note="All of the repository's skills are linked to the projects you add and unlinked from the ones you remove."
          close={() => setRepoAssign(undefined)}
          save={(change, chosen) =>
            void perform(async () => {
              if (!chosen.length) throw new Error("Choose at least one project, or disconnect the repository");
              await control(connection, "skills repo projects", { url: repoAssign, change });
              setRepoAssign(undefined);
            }, "Saved. New sessions pick it up.")
          }
        >
          <ProjectChecks data={data} skills={assignedRepo?.skills} selected={assignedRepo?.projects ?? []} />
        </AssignProjects>
      )}
      {preview && (
        <Modal title={preview.source} close={() => setPreview(undefined)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const ids = f.getAll("skill") as string[];
              void perform(
                async () => {
                  if (!ids.length) throw new Error("Choose at least one skill");
                  await control(connection, "skills add", {
                    token: preview.token,
                    ids,
                    projects: f.getAll("project") as string[],
                  });
                  setPreview(undefined);
                },
                ids.length === 1 ? "Skill installed" : `${ids.length} skills installed`,
              );
            }}
          >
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
                    name="skill"
                    value={k.id}
                    isDisabled={!!k.conflict}
                    defaultSelected={!k.conflict && (preview.skills.length === 1 || !k.installed)}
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
            <ProjectChecks data={data} selected={[]} skills={preview.skills.map((k) => k.id)} />
            <Button type="submit" size="sm">
              <Plus size={15} />
              Install
            </Button>
          </form>
        </Modal>
      )}
      {assign && (
        <AssignProjects
          title={`Where ${assign} is used`}
          close={() => setAssign(undefined)}
          save={(change) =>
            void perform(async () => {
              await control(connection, "skills projects", { id: assign, change });
              setAssign(undefined);
            }, "Saved. New sessions pick it up.")
          }
        >
          <ProjectChecks
            data={data}
            skills={[assign]}
            selected={data.projects.filter((p) => p.skills.includes(assign)).map((p) => p.id)}
          />
        </AssignProjects>
      )}
      {editor && (
        <Modal title={`Edit ${editor.id}`} size="lg" close={() => setEditor(undefined)}>
          {editorForm(editor)}
        </Modal>
      )}
      {instructions && (
        <Modal title="Edit AGENTS.md" size="lg" close={() => setInstructions(undefined)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const text = String(new FormData(e.currentTarget).get("text") ?? "");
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
            <Button type="submit" size="sm">
              Save
            </Button>
          </form>
        </Modal>
      )}
    </>
  );
}
