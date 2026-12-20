import type { Status } from "@agentgate/protocol";
import { resolve } from "node:path";
import { previewLines, sourceFrom } from "../ops/skills.ts";
import { store } from "../store.ts";
import { cliCommand, die, initialized, management } from "./common.ts";
import { callOp } from "./ops.ts";
import { expandHome } from "../files.ts";

// The family's options, which each of its commands takes.
const options = {
  skill: { type: "string" },
  project: { type: "string", multiple: true },
  yes: { type: "boolean" },
} as const;

/** `skills <sub>` for what is not a control operation (ops/skills.ts): reads, `add`, and preparing a checkout. */
export const commands = [
  cliCommand({
    name: "skills",
    help: [
      ["skills find <query>", "search skills.sh"],
      [
        "skills add <owner/repo|url|folder> [--skill <name>] [--project <owner/repo|group:name|*> ...] [--yes]",
        "show the preview and security audit, then install once you agree",
      ],
      ["skills [ls] | show <name>"],
      ["skills prepare [checkout] [--project <owner/repo>]", "register and apply links before launch"],
      ["skills conflicts", "skill folders that clash with Agentgate's copy, and the ones you kept"],
    ],
    options,
    subs: ["ls", "prepare", "conflicts", "find", "add", "show"],
    async run([sub, ...rest], values) {
      const s = initialized(store());
      const sk = await import("../skills.ts");
      if (sub === "prepare") {
        const projects = values.project ?? [];
        if (projects.length > 1) die("skills prepare accepts one --project");
        const path = resolve(expandHome(rest[0] ?? process.cwd()));
        const result = await management<{ checkout?: string; errors?: { path: string; message: string }[] }>(
          "/checkout",
          "POST",
          { path, project: projects[0] },
        );
        if (!result.checkout) {
          die("No repository/project found. Supply --project owner/repo for a repository without an origin.");
        }
        if (result.errors?.length) die(result.errors.map((e) => `${e.path}: ${e.message}`).join("\n"));
        return console.log(`Prepared ${result.checkout}; start your session now.`);
      }
      if (sub === "conflicts") {
        const st = await management<Status>("/status");
        for (const path of st.skillConflicts) console.log(`${path}  clashes with Agentgate's copy`);
        for (const path of st.skillKept) console.log(`${path}  kept; Agentgate's copy isn't linked here`);
        if (!st.skillConflicts.length && !st.skillKept.length) console.log("No skill conflicts.");
        return;
      }
      if (sub === "find") {
        for (const r of await sk.searchSkills(rest.join(" ") || die("skills find <query>"))) {
          const ref = `${r.source}@${r.skill}`;
          console.log(`${ref.padEnd(60)} ${r.installs} installs`);
        }
        return;
      }
      if (!sub || sub === "ls") {
        const projects = s.list("project");
        for (const skill of sk.skillSummaries(s)) {
          const projectIds = projects
            .filter((project) => project.skills.includes(skill.id))
            .map((project) => project.id);
          const source = skill.source ?? "(hand-written)";
          console.log(`${skill.id.padEnd(32)} ${source.padEnd(40)} ${projectIds.join(" ") || "(no projects)"}`);
        }
        return;
      }
      // The same preview and audit the app shows, then the install once you agree.
      if (sub === "add") {
        const source = sourceFrom(
          rest[0] ??
            die(
              "skills add <owner/repo|url|folder> [--skill <name>] [--project <owner/repo|group:name|*> ...] [--yes]",
            ),
        );
        const projects = values.project ?? [];
        const preview = await callOp("skills preview", { source, skill: values.skill });
        for (const line of previewLines(preview)) console.log(line);
        const ids = preview.skills.filter((k) => !k.conflict).map((k) => k.id);
        if (!ids.length) die("Nothing to install: each of these clashes with a skill you already have");
        if (!values.yes) {
          // An agent or a script cannot answer, and its stdin may stay open and silent.
          if (!process.stdin.isTTY) die("Nothing installed. Run it again with --yes to install these.");
          if (!/^y(es)?$/i.test(prompt(`Install ${ids.join(", ")}? [y/N]`)?.trim() ?? "")) die("Nothing installed.");
        }
        const { installed } = await callOp("skills add", { token: preview.token, ids, projects });
        console.log(`installed ${installed.join(", ")}`);
        if (!projects.length) console.log("Link it with: agentgate skills projects <name> <owner/repo|group:name|*>");
        return;
      }
      if (sub === "show") {
        const id = rest[0] ?? die("skills show <name>");
        const k = sk.skillDetail(s, id) ?? die(`no skill ${id}`);
        console.log(`${k.id}  ${k.source ?? "(hand-written)"}\n${k.files.map((f) => `  ${f.path}`).join("\n")}\n`);
        if (k.skillMd) console.log(k.skillMd);
        return;
      }
    },
  }),
  cliCommand({
    name: "skills repo",
    help: [["skills repo [ls]", "connected skill repositories"]],
    options,
    subs: ["ls"],
    async run() {
      const s = initialized(store());
      const sk = await import("../skills.ts");
      for (const repo of sk.skillRepoSummaries(s)) {
        const error = repo.error ? `  error: ${repo.error}` : "";
        const skipped = repo.skipped.map((reason) => `\n  skipped: ${reason}`).join("");
        const use = repo.conflicts
          .map((id) => `\n  to use its ${id}: agentgate skills repo use ${repo.url} ${id}`)
          .join("");
        console.log(
          `${repo.url.padEnd(48)} ${repo.projects.join(" ")}  ${repo.skills.length} skills${error}${skipped}${use}`,
        );
      }
    },
  }),
];
