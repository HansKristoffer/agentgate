import { NeedsLogin } from "../credentials.ts";
import { googleToken, localAdc } from "../logins/gcloud.ts";
import { Unavailable } from "../runtime.ts";
import type { McpInstance, Store } from "../store.ts";
import { mcpFetch } from "./oauth.ts";
import { resolve } from "./templates.ts";

/**
 * Google's MCP servers (*.googleapis.com) sign in through accounts.google.com, which offers no dynamic client
 * registration, so MCP OAuth cannot log in to them. They use the gcloud login under Shared logins instead (an
 * application-default refresh token, logins/gcloud.ts): Google does not rotate it, so each machine turns its copy into
 * access tokens on its own, without a holder.
 */

export const GCLOUD_SIGN_IN = "agentgate logins signin gcloud";
const SIGN_IN = `needs a login: sign in to gcloud under Shared logins (${GCLOUD_SIGN_IN})`;

type Adc = NonNullable<ReturnType<typeof localAdc>>;
type Token = { token: string; expiresAt: number };
/** The access token per refresh token, shared by concurrent callers, reused until a minute before it expires. */
const tokens = new Map<string, Promise<Token>>();
/** Refresh tokens Google refused, which are never sent again. */
const refused = new Set<string>();

/** Starts one exchange of the refresh token; every caller waiting on it gets its answer, a failure included. */
function mint(adc: Adc, now: number) {
  const key = adc.refresh_token;
  const next = (async () => {
    if (refused.has(key)) throw new NeedsLogin(SIGN_IN);
    const answer = await googleToken(adc);
    if (answer.token) return { token: answer.token, expiresAt: now + ((answer.expiresIn ?? 3600) - 60) * 1000 };
    if (answer.status === 400 && /^invalid_(grant|rapt)$/.test(answer.error ?? "")) {
      refused.add(key);
      throw new NeedsLogin(SIGN_IN);
    }
    throw new Unavailable("Google's token endpoint did not answer");
  })();
  tokens.set(key, next);
  // A failed exchange is not kept: the next request asks again (a refused refresh token stops in `refused`).
  next.catch(() => {
    if (tokens.get(key) === next) tokens.delete(key);
  });
  return next;
}

/** An access token, never `rejected` (one the server just answered 401 to). */
async function accessToken(adc: Adc, now: number, rejected?: string) {
  const cached = tokens.get(adc.refresh_token);
  const current = await (cached ?? mint(adc, now));
  if (current.expiresAt > now && current.token !== rejected) return current.token;
  // Whoever resumes first replaces it; the others take that replacement.
  const latest = tokens.get(adc.refresh_token);
  return (await (latest && latest !== cached ? latest : mint(adc, now))).token;
}

/** Whether the gcloud login signs in to this server: a Google API the user gave no credential header of their own. */
export function signsInWithGcloud(url: string, headers: Record<string, string> = {}) {
  const own = Object.keys(headers).map((k) => k.toLowerCase());
  return (
    new URL(url).hostname.endsWith(".googleapis.com") &&
    !own.includes("authorization") &&
    !own.includes("x-goog-api-key")
  );
}

export function usesGcloud(inst: McpInstance) {
  const r = resolve(inst);
  return !!r.url && signsInWithGcloud(r.url, r.headers);
}

/** MCP OAuth cannot sign in to a server the gcloud login signs in to; the user is told where to sign in instead. */
export function refuseOAuthLogin(inst: McpInstance) {
  if (usesGcloud(inst))
    throw new Error(`${inst.id} uses the gcloud login: sign in under Shared logins (${GCLOUD_SIGN_IN})`);
}

/** The command that signs a server in. */
export const loginCommand = (inst: McpInstance) =>
  usesGcloud(inst) ? GCLOUD_SIGN_IN : `agentgate mcp login ${inst.id}`;

/** Sends each request with an access token from the gcloud login, and the project Google bills for it. */
export function gcloudFetch(s?: Store) {
  const now = () => s?.now() ?? Date.now();
  return async (url: string | URL, init: RequestInit = {}) => {
    const adc = localAdc(s);
    if (!adc || refused.has(adc.refresh_token)) throw new NeedsLogin(SIGN_IN);
    const send = (token: string) => {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${token}`);
      // ADC user logins are refused without a quota project; `gcloud auth application-default set-quota-project`.
      if (adc.quota_project_id && !headers.has("x-goog-user-project"))
        headers.set("x-goog-user-project", adc.quota_project_id);
      return mcpFetch(url, { ...init, headers }, 30_000);
    };
    const first = await accessToken(adc, now());
    const res = await send(first);
    if (res.status !== 401) return res;
    await res.body?.cancel();
    const second = await accessToken(adc, now(), first);
    const retried = await send(second); // 401 guarantees the operation was not accepted
    // A replacement the server refused as well is dropped, so it is not sent again.
    if (retried.status === 401 && (await tokens.get(adc.refresh_token)?.catch(() => undefined))?.token === second)
      tokens.delete(adc.refresh_token);
    return retried;
  };
}
