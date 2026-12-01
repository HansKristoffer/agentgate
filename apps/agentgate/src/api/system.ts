import { statSync } from "node:fs";
import { join } from "node:path";
import { API_VERSION, providerSchema, settingsPatchSchema, type Status } from "@agentgate/protocol";
import { Hono } from "hono";
import { z } from "zod";
import packageInfo from "../../../../package.json";
import { filesErrors } from "../checkout-files.ts";
import { localClaudeLogin } from "../claude-local.ts";
import { patchSettings, revision } from "../configuration.ts";
import { refreshFailure } from "../credentials.ts";
import type { Ctx, Env } from "../daemon.ts";
import { jsonInput as json } from "../http.ts";
import { lag } from "../lag.ts";
import { accountStatus, unknownQuota } from "../llm/pool.ts";
import { providerCapabilities, providerLogins, providers } from "../llm/providers.ts";
import { listLogins } from "../logins.ts";
import { serverHealth } from "../mcp/gateway.ts";
import { usesGcloud } from "../mcp/google.ts";
import { shellVarsStatus } from "../shell-vars.ts";
import { readableEndpoint } from "../mcp/templates.ts";
import { relayStatus, via } from "../relay.ts";
import { agentsMdPath } from "../skill-links.ts";
import { skillRepoSummaries, skillSummaries } from "../skills.ts";
import { exportBackup, importBackup, sent, type Data } from "../store.ts";
import { lastSeen } from "../sync.ts";
import { nodeUpdate } from "../update.ts";
import { input, local } from "./http.ts";
import { shownProject } from "./projects.ts";

const detectedSource = { claude: "~/.claude", codex: "~/.codex", cursor: "~/.cursor" };
/** The coding tools' own logins, read at most every 30 s: ~/.claude.json alone can be megabytes, and the app polls
 * status every second while something is under way. */
const detections = new Map<
  keyof typeof providerLogins,
  { at: number; found: ReturnType<(typeof providerLogins)[keyof typeof providerLogins]["detect"]> }
>();
function detect(provider: keyof typeof providerLogins) {
  const cached = detections.get(provider);
  if (cached && Date.now() - cached.at < 30_000) return cached.found;
  const found = providerLogins[provider].detect();
  detections.set(provider, { at: Date.now(), found });
  return found;
}

/** The coding tools' logins found on this machine that are not in the pool yet. A Claude login the daemon already
 * shows as `localClaudeLogin` is left out. */
function detectedLogins(s: Ctx["s"], hasLocalClaudeLogin: boolean) {
  return providerSchema.options.flatMap((provider) => {
    const found = detect(provider);
    if (!found) return [];

    const email = found.email.toLowerCase();
    const isPooled = s.list("account").some((a) => a.provider === provider && a.email?.toLowerCase() === email);
    if (isPooled || (provider === "claude" && hasLocalClaudeLogin)) return [];

    return [{ provider, ...found, source: detectedSource[provider] }];
  });
}

/** Per-checkout `repoSkills` cache: avoids synchronous directory walks across dozens of checkouts on every `/status`. */
const checkoutSkillCache = new WeakMap<Ctx["skills"], Map<string, { stamp: string; at: number; skills: string[] }>>();
function cachedRepoSkills(skills: Ctx["skills"], path: string, now: number): string[] {
  let cache = checkoutSkillCache.get(skills);
  if (!cache) checkoutSkillCache.set(skills, (cache = new Map()));
  const stamp = [join(path, ".claude", "skills"), join(path, ".agents", "skills")]
    .map((dir) => {
      const st = statSync(dir, { throwIfNoEntry: false });
      return st ? `${st.mtimeMs}:${st.size}` : "";
    })
    .join("|");
  const hit = cache.get(path);
  if (hit && hit.stamp === stamp && now - hit.at < 15_000) return hit.skills;
  const found = skills.repoSkills(path);
  cache.set(path, { stamp, at: now, skills: found });
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
  return found;
}

/** Status, the change feed, settings and backups. */
export function system(ctx: Ctx) {
  const { s } = ctx;
  const app = new Hono<Env>();
  // The app waits here and refreshes when something changed (changes.ts).
  app.get("/changes", async (c) => {
    const seconds = Number(c.req.query("wait") ?? 25) || 0;
    const wait = Math.min(25, Math.max(0, seconds));
    await ctx.changes.wait(c.req.query("after"), wait * 1000, AbortSignal.any([c.req.raw.signal, ctx.abort.signal]));
    return c.json(ctx.changes.snapshot());
  });
  app.get("/status", async (c) => {
    const claudeLogin = await localClaudeLogin(s);
    const status: Status = {
      apiVersion: API_VERSION,
      daemon: {
        version: packageInfo.version,
        build: process.env.AGENTGATE_BUILD ?? "development",
        providers: providerCapabilities(),
        lag: lag(),
      },
      settingsRevision: revision(s, "setting", "settings"),
      node: s.nodeId,
      accounts: s.list("account").map((a) => accountStatus(s, a)),
      localClaudeLogin: claudeLogin,
      detected: detectedLogins(s, !!claudeLogin),
      servers: s.list("mcp").map((i) => {
        const health = serverHealth(s, i.id);
        const cred = s.get("mcpCredential", i.id);
        return {
          id: i.id,
          label: i.label,
          template: i.template,
          transport: i.transport,
          mode: i.mode,
          endpoint: readableEndpoint(i.url),
          loggedIn: !!cred?.tokens,
          needsLogin: !!cred?.needsLogin || !!health?.needsLogin,
          gcloud: usesGcloud(i) || undefined,
          available: health?.ok,
          checkedAt: health?.at,
          refreshError: refreshFailure(s, "mcpCredential", i.id) ? "Token refresh failed" : undefined,
        };
      }),
      projects: s.list("project").map((p) => shownProject(ctx, p)),
      skills: skillSummaries(s),
      skillConflicts: ctx.skills.conflicts(),
      skillKept: ctx.skills.kept(),
      agentsMdPath: agentsMdPath(),
      skillHealth: ctx.skills.health(),
      skillRepos: skillRepoSummaries(s),
      fileErrors: filesErrors(s),
      checkouts: Object.entries(ctx.skills.checkouts()).map(([path, project]) => ({
        path,
        project,
        skills: cachedRepoSkills(ctx.skills, path, s.now()),
        mirror: ctx.skills.mirroring(path),
      })),
      settings: sent<Data<"setting">>(s.settings()),
      nodes: s.list("node").map((n) => ({
        ...n,
        lastSeen: lastSeen(s, n.id),
        online: n.id === s.nodeId || s.now() - lastSeen(s, n.id) < 60_000,
        syncError: s.local(`syncError:${n.id}`) ? "Sync failed" : undefined,
        via: n.id === s.nodeId ? [] : via(s, n.id),
        update: nodeUpdate(s, n.id),
      })),
      relay: relayStatus(s),
      logins: listLogins(s),
      shellVars: shellVarsStatus(s),
      unknownQuota: unknownQuota(s, Object.values(providers)),
    };
    return c.json(status);
  });
  app.patch("/settings", async (c) => {
    const f = z
      .object({ revision: z.string().length(64).optional(), patch: settingsPatchSchema })
      .strict()
      .parse(await json(c.req.raw));
    return c.json(patchSettings(s, f.patch, f.revision));
  });
  app.get("/backup", (c) => {
    local(c.env.listener);
    return c.json(exportBackup(s, c.req.query("secrets") === "true"));
  });
  app.post("/backup", async (c) => {
    local(c.env.listener);
    const backup = await json(c.req.raw);
    return c.json({ restored: input(() => importBackup(s, backup)) });
  });
  return app;
}
