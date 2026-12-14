import { z } from "zod";
import { sortBy, sumBy } from "hanzio";

export const SKILL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
/** Any name a person types as an id: "PostHog Work" → "posthog-work", "Café" → "cafe". Empty when nothing usable is left. */
export const slugify = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // the accents NFKD split off: é becomes e
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 64)
    .replace(/^-+|-+$/g, "");
/** `*`, a GitHub `owner/repo`, or a virtual project `@name` (GitHub owners can't start with `@`). */
const PROJECT_ID = /^(\*|[^/\s@][^/\s]*\/[^/\s]+|@[a-z0-9][a-z0-9-]{0,63})$/;
export const isVirtual = (project: string) => project.startsWith("@");
/** Encoded payload, about 2.8 MiB decoded, leaving room in one `MAX_RECORD` for paths and metadata. Older daemons took
 * 3 MiB: relay pulls skip a record they refuse, but their peer pulls stop at it until they update. */
export const MAX_SKILL = 3.75 * 1024 * 1024;
export const SKILL_TOO_LARGE = "skill exceeds 3.75 MiB of encoded data (about 2.8 MiB of files)";
export const MAX_SKILL_FILES = 5000;
export const MAX_RECORD = 4 * 1024 * 1024;
export const SKILL_MARKER = ".agentgate-rev";
export const skillIdSchema = z.string().regex(SKILL_ID);
/** A connected skill repository, normalized to its lowercase https URL. */
const SKILL_REPO = /^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9._-]+$/;
export const skillRepoSchema = z.string().max(256).regex(SKILL_REPO);
export const projectIdSchema = z.string().max(512).regex(PROJECT_ID);
/** Groups can be assigned tools, but cannot be checkouts, MCP sessions or public endpoints. */
export const projectGroupIdSchema = z.string().regex(/^group:[a-z0-9][a-z0-9-]{0,63}$/);
export const isProjectGroup = (id: string) => id.startsWith("group:") && !id.includes("/");
export const isRepository = (id: string) => id !== "*" && !isVirtual(id) && !isProjectGroup(id);
export const assignmentIdSchema = z.union([projectIdSchema, projectGroupIdSchema]);
export const groupMembersSchema = z.array(projectIdSchema.refine(isRepository, "Choose a repository")).max(5000);

export function groupsFor<T extends { id: string; members?: readonly string[] }>(projects: readonly T[], id: string) {
  if (!isRepository(id)) return [];
  const key = id.toLowerCase();
  return projects.filter((p) => isProjectGroup(p.id) && p.members?.some((m) => m.toLowerCase() === key));
}

/** Direct mappings win. Among groups the first by id wins, regardless of sync order. */
type Mappings = { id: string; mcp: Record<string, string> };
export function projectServers(project: Mappings | undefined, groups: readonly Mappings[]) {
  const ordered = groups.toSorted((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return { ...Object.fromEntries(ordered.flatMap((g) => Object.entries(g.mcp))), ...project?.mcp };
}

type Skills = { skills: readonly string[] };
export function projectSkills(project: Skills | undefined, groups: readonly Skills[]) {
  return [...new Set([...(project?.skills ?? []), ...groups.flatMap((g) => g.skills)])];
}

export const decodedSize = (data: string) => {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
};
export const safePath = (path: string) =>
  !path.startsWith("/") &&
  !/[\\\x00-\x1f]/.test(path) &&
  path.split("/").length <= 32 &&
  path.split("/").every((part) => !!part && part !== "." && part !== ".." && part !== ".git" && part !== SKILL_MARKER);
const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/;
export const skillFileSchema = z.object({
  path: z.string().max(512).refine(safePath, "unsafe or reserved skill file path"),
  data: z
    .string()
    .max(MAX_SKILL)
    .refine((value) => base64.test(value), "invalid base64 skill file"),
  executable: z.boolean().optional(),
});
export const skillSchema = z
  .object({
    id: skillIdSchema,
    description: z.string().max(8192).default(""),
    source: z.string().max(2048).optional(),
    selector: z.string().max(256).optional(),
    hash: z.string().max(128).optional(),
    contentHash: z.string().max(128).optional(),
    size: z.number().int().nonnegative().optional(),
    updatedAt: z.number().int().nonnegative(),
    files: z.array(skillFileSchema).min(1).max(MAX_SKILL_FILES),
  })
  .superRefine((skill, ctx) => {
    const paths = new Set<string>();
    const directories = new Set<string>();
    let encoded = 0;
    for (const [index, file] of skill.files.entries()) {
      encoded += file.data.length;
      const path = file.path.normalize("NFC").toLowerCase();
      if (paths.has(path)) {
        ctx.addIssue({
          code: "custom",
          path: ["files", index, "path"],
          message: "duplicate or case-colliding skill path",
        });
      }
      paths.add(path);

      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join("/"));
    }
    if ([...paths].some((path) => directories.has(path))) {
      ctx.addIssue({ code: "custom", path: ["files"], message: "skill file/directory collision" });
    }

    const md = skill.files.find((file) => file.path === "SKILL.md");
    if (!md || !md.data || (base64.test(md.data) && !atob(md.data).trim())) {
      ctx.addIssue({ code: "custom", path: ["files"], message: "a nonempty root SKILL.md is required" });
    }

    if (encoded > MAX_SKILL) {
      ctx.addIssue({
        code: "custom",
        path: ["files"],
        message: SKILL_TOO_LARGE,
      });
    }

    if (new TextEncoder().encode(JSON.stringify(skill)).byteLength > MAX_RECORD) {
      ctx.addIssue({ code: "custom", message: "skill record exceeds 4 MiB" });
    }
  })
  .transform((skill) => ({
    ...skill,
    files: sortBy(
      skill.files.map(
        (file) => ({ ...file, executable: file.executable || undefined }) as z.infer<typeof skillFileSchema>,
      ),
      "path",
    ),
    size: sumBy(skill.files, (file) => decodedSize(file.data)),
  }));
