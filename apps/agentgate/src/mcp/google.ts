import { NeedsLogin } from "../credentials.ts";
import { googleToken, googleTokenRefused, localAdc } from "../logins/gcloud.ts";
import { sha256Hex, Unavailable } from "../runtime.ts";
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
/** The access token per login, reused until a minute before it expires. googleToken shares pending exchanges. */
const tokens = new Map<string, Token>();

/** A shared sign-in can be replaced while Google is answering. The pending call belongs to the old login. */
function checkLogin(adc: Adc, s?: Store) {
  const current = localAdc(s);
  if (current?.refresh_token !== adc.refresh_token || current.quota_project_id !== adc.quota_project_id)
    throw new Unavailable("The gcloud login changed. List tools again.");
}

/** An access token, never `rejected` (one the server just answered 401 to). */
async function accessToken(adc: Adc, key: string, s?: Store, rejected?: string) {
  const now = s?.now() ?? Date.now();
  const cached = tokens.get(key);
  if (cached && cached.expiresAt > now && cached.token !== rejected && !googleTokenRefused(adc, s)) return cached.token;
  tokens.delete(key);
  const answer = await googleToken(adc, s);
  checkLogin(adc, s);
  if (answer.refused) throw new NeedsLogin(SIGN_IN);
  if (!answer.token) throw new Unavailable("Google's token endpoint did not answer");
  if (answer.token === rejected) throw new Unavailable("Google did not replace the refused access token");
  tokens.set(key, { token: answer.token, expiresAt: now + ((answer.expiresIn ?? 3600) - 60) * 1000 });
  return answer.token;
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
  return async (url: string | URL, init: RequestInit = {}) => {
    const adc = localAdc(s);
    if (!adc) throw new NeedsLogin(SIGN_IN);
    const send = (token: string) => {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${token}`);
      // ADC user logins are refused without a quota project; `gcloud auth application-default set-quota-project`.
      if (adc.quota_project_id && !headers.has("x-goog-user-project"))
        headers.set("x-goog-user-project", adc.quota_project_id);
      return mcpFetch(url, { ...init, headers }, 30_000);
    };
    const key = sha256Hex(adc.refresh_token);
    const first = await accessToken(adc, key, s);
    const res = await send(first);
    if (res.status !== 401) return res;
    await res.body?.cancel();
    checkLogin(adc, s);
    const second = await accessToken(adc, key, s, first);
    const retried = await send(second); // 401 guarantees the operation was not accepted
    // A replacement the server refused as well is dropped, so it is not sent again.
    if (retried.status === 401 && tokens.get(key)?.token === second) tokens.delete(key);
    return retried;
  };
}
