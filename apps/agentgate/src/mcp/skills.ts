import { Server, type ListToolsResult } from "@modelcontextprotocol/server";
import { isVirtual, projectSkills, safePath } from "@agentgate/protocol";
import { skillSummaries } from "../skills.ts";
import { projectGroups, type Store } from "../store.ts";
import { inProcessSource, toolFail, toolText } from "./source.ts";

const PAGE = 100;
const DESCRIPTION = 1024;
const CHUNK = 128 * 1024; // characters per read
const LISTED_FILES = 500;

/** Skill ids a project may read right now; read on every call, so an unassigned skill stops working mid-session. */
function assigned(s: Store, project: string): string[] {
  const p = s.get("project", project);
  // A virtual project's endpoint is public: only what it names explicitly, never the `*` defaults (see aliasesFor).
  const defaults = p?.inheritDefaults && !isVirtual(project) ? (s.get("project", "*")?.skills ?? []) : [];
  const skills = projectSkills(p, projectGroups(s, project));
  const ids = new Set([...skills, ...defaults]);
  return [...ids].filter((id) => s.has("skill", id)).sort();
}

/** Skills for clients that can't install them (Grok): list them, then read SKILL.md and the files it references. */
function skillsServer(s: Store, project: string): Server {
  const server = new Server(
    { name: "agentgate-skills", version: "1" },
    {
      capabilities: { tools: {} },
      instructions:
        "This server has skills: instructions for specific tasks. Call skills__list, then skills__read a relevant skill's SKILL.md and follow it. Read the files it references with skills__read.",
    },
  );
  server.setRequestHandler("tools/list", async (): Promise<ListToolsResult> => ({
    tools: [
      {
        name: "list",
        description: "List the skills available to you, with what each one is for.",
        inputSchema: {
          type: "object",
          properties: { cursor: { type: "string", description: "nextCursor from the previous page" } },
        },
      },
      {
        name: "read",
        description: "Read a file of a skill. Start with SKILL.md; it lists the skill's other files.",
        inputSchema: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string", description: "Skill id from list" },
            path: { type: "string", description: "File inside the skill, default SKILL.md" },
            offset: { type: "number", description: "nextOffset from a previous read of a long file" },
          },
        },
      },
    ],
  }));
  server.setRequestHandler("tools/call", async (req) => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const ids = assigned(s, project);
    if (req.params.name === "list") {
      const start = Number(args.cursor ?? 0);
      if (!Number.isInteger(start) || start < 0) return toolFail("invalid cursor");
      const descriptions = new Map(skillSummaries(s).map((skill) => [skill.id, skill.description]));
      const page = ids
        .slice(start, start + PAGE)
        .map((id) => ({ id, description: (descriptions.get(id) ?? "").slice(0, DESCRIPTION) }));
      return toolText(
        JSON.stringify({ skills: page, ...(start + PAGE < ids.length && { nextCursor: String(start + PAGE) }) }),
      );
    }
    if (req.params.name !== "read") return toolFail(`unknown tool ${req.params.name}`);
    const id = String(args.id ?? "");
    const path = String(args.path ?? "SKILL.md");
    const offset = Number(args.offset ?? 0);
    if (!ids.includes(id)) return toolFail(`no skill ${id}`);
    if (!safePath(path)) return toolFail("invalid path");
    if (!Number.isInteger(offset) || offset < 0) return toolFail("invalid offset");
    const skill = s.get("skill", id)!;
    const file = skill.files.find((f) => f.path === path);
    if (!file) return toolFail(`${id} has no file ${path}`);
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(file.data, "base64"));
    } catch {
      return toolFail(`${path} is a binary file and can't be read as text`);
    }
    let out = content.slice(offset, offset + CHUNK);
    if (offset + CHUNK < content.length)
      out += `\n\n[truncated: call skills__read again with offset ${offset + CHUNK}]`;

    // The first read of SKILL.md lists the skill's other files, so an agent can ask for them by name.
    if (path === "SKILL.md" && offset === 0 && skill.files.length > 1) {
      const files = skill.files.map((f) => f.path).filter((p) => p !== "SKILL.md");
      const listed = files.slice(0, LISTED_FILES).join("\n");
      const more = files.length > LISTED_FILES ? `\n… and ${files.length - LISTED_FILES} more` : "";
      out += `\n\n---\nFiles in this skill (read with skills__read):\n${listed}${more}`;
    }
    return toolText(out);
  });
  return server;
}

/** The skill tools as a gateway source under the `skills` alias. */
export const skillsSource = (s: Store, project: string) => inProcessSource("skills", skillsServer(s, project));
