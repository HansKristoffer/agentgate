import type { QuotaWindow } from "@agentgate/protocol";
import { clamp, isRecord } from "hanzio";
import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { tokenRequest, type Tokens } from "../credentials.ts";
import { claudeAccount, keychainNames } from "../claude-local.ts";
import { keychainPassword, runProcess } from "../runtime.ts";
import type { Store } from "../store.ts";
import { fetchJson } from "./http.ts";
import { loginInTempDir, text, toTokens, upsertAccount, type Provider } from "./provider.ts";

// Undocumented upstream details, kept in one place. Mutable so tests can point them at fakes.
export const CLAUDE = {
  api: "https://api.anthropic.com",
  tokenUrl: "https://platform.claude.com/v1/oauth/token",
  authorizeUrl: "https://claude.com/cai/oauth/authorize",
  redirectUri: "https://platform.claude.com/oauth/code/callback",
  clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  scopes:
    "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload user:plugins",
  oauthBeta: "oauth-2025-04-20",
  quotaPrefix: "anthropic-ratelimit-unified-",
};

/** Claude Code's session id inside `metadata.user_id`, which is either JSON or `user_…_account_<uuid>_session_<id>`. */
function metadataSession(body: unknown) {
  const metadata = isRecord(body) ? body.metadata : undefined;
  const userId = isRecord(metadata) ? metadata.user_id : undefined;
  if (typeof userId !== "string") return undefined;
  try {
    const parsed = JSON.parse(userId);
    if (typeof parsed?.session_id === "string") return parsed.session_id as string;
  } catch {
    // Not JSON: the older underscore form below.
  }
  return userId.match(/_session_([\w-]{1,128})$/)?.[1];
}

/** Claude Code puts the account uuid in metadata.user_id, either as JSON or as `user_…_account_<uuid>_session_…`. */
function rewriteUserId(userId: string, uuid: string): string {
  try {
    const o = JSON.parse(userId);
    if (o && typeof o === "object" && "account_uuid" in o) return JSON.stringify({ ...o, account_uuid: uuid });
  } catch {
    // Not JSON: the textual rewrite below handles it.
  }
  return userId.replace(/account_[0-9a-f-]*_/, `account_${uuid}_`);
}

export const claude: Provider = {
  name: "claude",
  modelList: (path) => (/^\/v1\/models(?:\?|$)/.test(path) ? { collection: "data", id: "id" } : undefined),
  fetchQuota: (credential, signal) => fetchUsage(credential.accessToken, signal),
  discoverModels: async (credential, signal) => {
    const payload = await fetchJson(
      `${CLAUDE.api}/v1/models?limit=1000`,
      credential.accessToken,
      () => "Model discovery failed",
      {
        headers: { "anthropic-beta": CLAUDE.oauthBeta, "anthropic-version": "2023-06-01" },
        signal,
      },
    );
    const models = isRecord(payload) ? payload.data : undefined;
    if (!Array.isArray(models)) throw new Error("Unrecognized model response");
    return models.flatMap((m) => (isRecord(m) && typeof m.id === "string" ? [m.id] : []));
  },
  // Claude Code names its session in a header; older versions only inside `metadata.user_id`.
  session: (headers, body) => headers.get("x-claude-code-session-id") ?? metadataSession(body),
  classifyFailure: (status, _headers, body) =>
    status === 404 && /model/i.test(body) ? "model" : status >= 500 ? "transient" : "request",
  probe: {
    path: "/v1/messages",
    body: (model) => ({ model, max_tokens: 1, messages: [{ role: "user", content: "Reply OK" }], stream: true }),
  },

  prepare(path, headers, body, cred, json) {
    headers.set("authorization", `Bearer ${cred.accessToken}`);
    const betas = (headers.get("anthropic-beta") ?? "")
      .split(",")
      .map((b) => b.trim())
      .filter(Boolean);
    if (!betas.includes(CLAUDE.oauthBeta)) headers.set("anthropic-beta", [...betas, CLAUDE.oauthBeta].join(","));
    // Long contexts are megabytes, so the body is encoded again only when the account uuid actually changes it.
    const metadata = json?.metadata;
    if (
      cred.accountUuid &&
      isRecord(metadata) &&
      typeof metadata.user_id === "string" &&
      headers.get("content-type")?.includes("json")
    ) {
      const userId = rewriteUserId(metadata.user_id, cred.accountUuid);
      if (userId !== metadata.user_id)
        body = new TextEncoder().encode(JSON.stringify({ ...json, metadata: { ...metadata, user_id: userId } }));
    }
    return { url: CLAUDE.api + path, headers, body };
  },

  usage(h) {
    const windows: QuotaWindow[] = [];
    h.forEach((value, key) => {
      const m = key.match(new RegExp(`^${CLAUDE.quotaPrefix}(5h|7d(?:_[a-z0-9]+)?)-utilization$`));
      if (!m) return;
      const w = m[1]!;
      const reset = Number(h.get(`${CLAUDE.quotaPrefix}${w}-reset`));
      if (!Number.isFinite(Number(value)) || Number(value) < 0) return;
      const rejected = h.get(`${CLAUDE.quotaPrefix}${w}-status`) === "rejected";
      windows.push({
        name: w.replace("_", ":"),
        usedPct: rejected ? 100 : Math.min(100, Number(value) * 100),
        resetsAt: Number.isFinite(reset) && reset > 0 ? Math.floor(reset * 1000) : undefined,
      });
    });
    const status = h.get(`${CLAUDE.quotaPrefix}status`);
    if (!windows.length && !status) return undefined;
    return { windows, status: status === "rejected" ? "exhausted" : status === "allowed_warning" ? "limited" : "ok" };
  },

  pooled: (path) => path.startsWith("/v1/messages"),
  quotaHeaders: (path) => path.startsWith("/v1/messages"),

  classify429(h) {
    return h.get(`${CLAUDE.quotaPrefix}status`) === "rejected" ? "quota" : "rate";
  },

  async refresh(refreshToken) {
    const t = await tokenRequest(CLAUDE.tokenUrl, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLAUDE.clientId,
    });
    return toTokens(t.access_token, t.refresh_token ?? refreshToken, t.expires_in);
  },
};

/** Claude Code's `/usage` endpoint: the same windows as the quota headers, without spending quota. */
const USAGE_WINDOWS: Record<string, string> = {
  five_hour: "5h",
  seven_day: "7d",
  seven_day_opus: "7d:opus",
  seven_day_sonnet: "7d:sonnet",
};

export function parseUsage(body: unknown): { windows: QuotaWindow[]; status: "ok" | "exhausted" } | undefined {
  const windows: QuotaWindow[] = [];
  for (const [key, name] of Object.entries(USAGE_WINDOWS)) {
    const w = isRecord(body) ? body[key] : undefined;
    if (!isRecord(w) || typeof w.utilization !== "number") continue;
    const reset = Date.parse(typeof w.resets_at === "string" ? w.resets_at : "");
    // A locked window counts as full, so the pool skips the account (for that window's models) until it resets.
    windows.push({
      name,
      usedPct: w.locked_reason ? 100 : clamp(w.utilization, 0, 100),
      resetsAt: Number.isFinite(reset) ? reset : undefined,
    });
  }
  if (!windows.length) return undefined;
  return { windows, status: windows.some((w) => w.usedPct >= 100) ? "exhausted" : "ok" };
}

async function fetchUsage(accessToken: string, signal?: AbortSignal) {
  return parseUsage(
    await fetchJson(`${CLAUDE.api}/api/oauth/usage`, accessToken, (status) => `usage request failed (${status})`, {
      headers: { "anthropic-beta": CLAUDE.oauthBeta },
      signal,
    }),
  );
}

/** `email` pre-selects that account on the login page (OAuth login_hint). */
export function authorizeUrl(challenge: string, state: string, email?: string) {
  const q = new URLSearchParams({
    code: "true",
    client_id: CLAUDE.clientId,
    response_type: "code",
    redirect_uri: CLAUDE.redirectUri,
    scope: CLAUDE.scopes,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    ...(email && { login_hint: email }),
  });
  return `${CLAUDE.authorizeUrl}?${q}`;
}

/** Finish the web login: the callback page shows `code#state`, which the user pastes back. */
export async function exchange(s: Store, pasted: string, verifier: string, label?: string, expectedState?: string) {
  const [code, state] = pasted.trim().split("#");
  if (!code || (expectedState && state !== expectedState)) throw new Error("login state does not match; start again");
  const t = await tokenRequest(CLAUDE.tokenUrl, {
    grant_type: "authorization_code",
    code,
    state: state ?? "",
    client_id: CLAUDE.clientId,
    redirect_uri: CLAUDE.redirectUri,
    code_verifier: verifier,
  });
  const id = await save(
    s,
    toTokens(t.access_token, t.refresh_token ?? "", t.expires_in),
    {
      uuid: t.account?.uuid,
      email: t.account?.email_address,
      org: t.organization?.uuid,
      orgName: t.organization?.name,
    },
    label,
  );
  await enrich(s, id);
  return id;
}

/** `uuid` is the person; `org` the organization the login is for. */
type Who = { uuid?: string; email?: string; plan?: string; org?: string; orgName?: string };

/**
 * One person signs in to each of their organizations (their own plan, a Team or Enterprise seat) with the same account
 * uuid, so an account is a person in an organization: `claude-<account>-<organization>`. Accounts saved before the
 * organization was recorded are `claude-<account>`, and keep that id for logins to their own organization.
 */
async function accountId(s: Store, who: Who) {
  const base = `claude-${(who.uuid ?? crypto.randomUUID()).slice(0, 8)}`;
  if (!who.org) return base;
  const scoped = `${base}-${who.org.slice(0, 8)}`;
  if (s.get("account", scoped) || !s.get("account", base)) return scoped;
  const legacy = s.get("credential", base);
  const org = legacy?.organizationUuid ?? (legacy && (await profile(legacy.accessToken).catch((): Who => ({}))).org);
  // An organization that cannot be told is the same one only when that login is gone anyway: signing in again must
  // not add a second account, and must never replace a working login to another organization.
  return org === who.org || (!org && (!legacy || legacy.needsLogin)) ? base : scoped;
}

async function save(s: Store, tokens: Tokens, who: Who, label?: string) {
  const id = await accountId(s, who);
  // Two organizations of one person share the e-mail, so the organization tells their default labels apart.
  const named = who.org && id.endsWith(who.org.slice(0, 8)) && who.email && who.orgName;
  return upsertAccount(
    s,
    "claude",
    id,
    {
      label: label ?? (named && !s.get("account", id) ? `${who.email} (${who.orgName})` : undefined),
      email: who.email,
      plan: who.plan,
    },
    { ...tokens, accountUuid: who.uuid, organizationUuid: who.org },
  );
}

async function profile(accessToken: string): Promise<Who> {
  const p = await fetchJson(
    `${CLAUDE.api}/api/oauth/profile`,
    accessToken,
    (status) => `profile request failed (${status})`,
    {
      headers: { "anthropic-beta": CLAUDE.oauthBeta },
      timeoutMs: 5000,
    },
  );
  const account = isRecord(p) && isRecord(p.account) ? p.account : {};
  const organization = isRecord(p) && isRecord(p.organization) ? p.organization : {};
  return {
    uuid: text(account.uuid),
    email: text(account.email),
    plan: text(organization.organization_type),
    org: text(organization.uuid),
  };
}

async function enrich(s: Store, id: string) {
  const credential = s.get("credential", id);
  if (!credential) return;
  // The profile only fills in labels: a login without it still saves.
  const who = await profile(credential.accessToken).catch((): Who => ({}));
  s.transaction(() => {
    const current = s.get("credential", id);
    const account = s.get("account", id);
    if (!current || !account || current.accessToken !== credential.accessToken) return;
    s.put("credential", id, {
      ...current,
      accountUuid: who.uuid ?? current.accountUuid,
      organizationUuid: who.org ?? current.organizationUuid,
    });
    s.put("account", id, { ...account, email: who.email ?? account.email, plan: who.plan ?? account.plan });
  });
}

/** Who Claude Code itself is signed in as on this machine. Reads only ~/.claude.json, never the keychain or tokens. */
export function detect(dir = join(homedir(), ".claude")): { email: string; plan?: string } | undefined {
  const a = claudeAccount(dir);
  return typeof a?.emailAddress === "string"
    ? { email: a.emailAddress, plan: typeof a.organizationType === "string" ? a.organizationType : undefined }
    : undefined;
}

/** Take over a Claude Code login from a config dir (`.credentials.json`, or the macOS Keychain). */
export async function importFrom(s: Store, dir: string, label?: string, cleanupKeychain = false) {
  let raw: string | undefined;
  let cleanupName: string | undefined;
  const file = join(dir, ".credentials.json");
  if (existsSync(file)) raw = await Bun.file(file).text();
  else if (process.platform === "darwin") {
    for (const name of keychainNames(dir)) {
      // Up to 10 s: the Keychain may ask the user to allow the read.
      raw = await keychainPassword(name, { account: userInfo().username, timeoutMs: 10_000 });
      if (raw === undefined) continue;
      if (cleanupKeychain) cleanupName = name;
      break;
    }
  }
  const o = raw && JSON.parse(raw).claudeAiOauth;
  if (!o?.refreshToken) throw new Error(`no Claude login found in ${dir}`);
  const tokens = { accessToken: o.accessToken, refreshToken: o.refreshToken, expiresAt: o.expiresAt };
  // Account info lives in .claude.json: inside the dir when CLAUDE_CONFIG_DIR is set, next to ~/.claude otherwise.
  let who: Who = {};
  for (const f of [join(dir, ".claude.json"), join(dir, "..", ".claude.json")]) {
    if (!existsSync(f)) continue;
    const acc = (await Bun.file(f).json()).oauthAccount;
    if (acc?.accountUuid) {
      who = {
        uuid: acc.accountUuid,
        email: acc.emailAddress,
        plan: o.subscriptionType,
        org: text(acc.organizationUuid),
        orgName: text(acc.organizationName),
      };
      break;
    }
  }
  const id = await save(s, tokens, who, label);
  // The login came from a throwaway config dir, so its Keychain copy goes too.
  if (cleanupName)
    await runProcess(["security", "delete-generic-password", "-a", userInfo().username, "-s", cleanupName], {
      timeoutMs: 10_000,
    });
  if (!who.uuid) await enrich(s, id);
  return id;
}

/** `agentgate login claude`: the official login in a throwaway config dir, then import and delete it. */
export function login(s: Store, label?: string) {
  return loginInTempDir("claude", ["claude", "auth", "login"], "CLAUDE_CONFIG_DIR", (dir) =>
    importFrom(s, dir, label, true),
  );
}
