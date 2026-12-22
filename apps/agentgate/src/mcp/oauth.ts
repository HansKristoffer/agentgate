import {
  auth,
  RegistrationRejectedError,
  type OAuthClientInformationMixed,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type OAuthTokens,
} from "@modelcontextprotocol/client";
import { z } from "zod";
import { safeJsonParse } from "hanzio";
import { InvalidGrant, NeedsLogin, canRefresh, reclaimHolder, refreshOwned, tokenHash } from "../credentials.ts";
import { defineLocal } from "../local-state.ts";
import { fetchHeaders, sha256Hex, Unavailable } from "../runtime.ts";
import type { McpCredential, Store } from "../store.ts";
import { syncAll } from "../relay.ts";
import { recordHealth, serverHealth } from "./gateway.ts";
import { refuseOAuthLogin } from "./google.ts";
import { resolve } from "./templates.ts";

const SESSION_TTL = 10 * 60_000;
/** The longest one tool call may run. */
export const CALL_LIMIT = 30 * 60_000;
/** How long an upstream may take to send response headers. A server answering in JSON sends them only when the tool
 * is done, so a call (POST) may take as long as a tool call may run; failing it earlier reports a tool that did run as
 * failed, and agents then run it again. */
const headerWait = (method: string | undefined, others: number) =>
  method === "POST" ? CALL_LIMIT : method === "DELETE" ? 2000 : others;
/** A request to an MCP server with `headerWait`'s deadline, except the notification stream (GET): Bun.serve sends an
 * SSE response's headers with its first event, which may come hours later, and the stream lives until its transport
 * closes it. */
export const mcpFetch = (url: string | URL, init: RequestInit = {}, others: number) =>
  init.method === "GET" ? fetch(url, init) : fetchHeaders(url, init, headerWait(init.method, others));

const sessionSchema = z.object({
  id: z.string(),
  loginId: z.string(),
  target: z.string(),
  /** The stored login's id when this one started: another login finished since replaces this one. */
  base: z.string().optional(),
  redirectUri: z.string().optional(),
  client: z.custom<OAuthClientInformationMixed>((v) => typeof v === "object" && v !== null).optional(),
  expiresAt: z.number(),
  verifier: z.string().optional(),
  discovery: z.custom<OAuthDiscoveryState>((v) => typeof v === "object" && v !== null).optional(),
});
// A server can be edited or replaced while its browser sign-in is pending. Never send its code to a different URL.
function loginTarget(s: Store, id: string) {
  const inst = s.get("mcp", id);
  const url = inst && resolve(inst).url;
  return url && sha256Hex(url);
}
/** Logins started here and not finished yet, per OAuth `state`. */
const pendingLogins = defineLocal("oauth-state:", sessionSchema);
/** Drop expired pending logins, and those of `replaced`: a newer login replaces the ones started here before it. */
export function expireLogins(s: Store, replaced?: string) {
  for (const row of s.db
    .query<{ key: string; value: string }, []>("select key, value from local where key like 'oauth-state:%'")
    .all()) {
    const result = sessionSchema.safeParse(safeJsonParse(row.value).data);
    if (!result.success || result.data.expiresAt <= s.now() || result.data.id === replaced)
      s.setLocal(row.key, undefined);
  }
}

/** The SDK handles discovery and PKCE; ownership and persistence are controlled here. Nothing is written to the store:
 * what the SDK saves is staged on top of `snapshot`, and the caller stores it once the flow succeeded. */
class InstanceAuth implements OAuthClientProvider {
  authUrl?: URL;
  staged: Partial<McpCredential> = {};
  private stateValue?: string;
  private interactive: boolean;
  private target?: string;
  private base?: string;
  private verifier?: string;
  private discovery?: OAuthDiscoveryState;

  constructor(
    private s: Store,
    private id: string,
    private snapshot: McpCredential,
    options: { interactive?: boolean; verifier?: string; discovery?: OAuthDiscoveryState } = {},
  ) {
    this.interactive = options.interactive ?? false;
    if (this.interactive) {
      this.target = loginTarget(s, id);
      this.base = s.get("mcpCredential", id)?.loginId;
    }
    this.verifier = options.verifier;
    this.discovery = options.discovery;
  }
  private credential() {
    if (!this.s.get("mcp", this.id)) throw new NeedsLogin(`${this.id}: needs a login`);
    return { ...this.snapshot, ...this.staged };
  }

  private update(patch: Partial<McpCredential>) {
    this.staged = { ...this.staged, ...patch };
  }

  get redirectUrl() {
    return this.credential().redirectUri;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "agentgate",
      redirect_uris: [this.redirectUrl ?? ""],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  /** The SDK starts a new login when a refresh fails for any reason, a network error or a 5xx included. Only a login
   * without a refresh token needs one; a refused refresh token arrives as invalidateCredentials. */
  private noLogin(): never {
    if (this.credential().tokens?.refresh_token) throw new Error(`${this.id}: token refresh failed`);
    throw new NeedsLogin(`${this.id}: needs a login`);
  }

  state() {
    if (!this.interactive) this.noLogin();
    const state = crypto.randomUUID();
    const c = this.credential();
    this.stateValue = state;
    // The new client and redirect stay with the pending login until it finishes; the stored login keeps working.
    pendingLogins.set(this.s, state, {
      id: this.id,
      loginId: c.loginId!, // an interactive login starts from a snapshot with a new loginId (startLogin)
      target: this.target!,
      base: this.base,
      redirectUri: c.redirectUri,
      client: c.client as OAuthClientInformationMixed | undefined,
      expiresAt: this.s.now() + SESSION_TTL,
    });
    return state;
  }

  clientInformation() {
    return this.credential().client as OAuthClientInformationMixed | undefined;
  }

  saveClientInformation(client: OAuthClientInformationMixed) {
    this.update({ client });
  }

  tokens() {
    return this.credential().tokens as OAuthTokens | undefined;
  }

  saveTokens(tokens: OAuthTokens) {
    // The SDK saves stored tokens again once to stamp their issuer; that is not a new login.
    if (tokens.access_token === this.credential().tokens?.access_token) return this.update({ tokens });
    this.update({
      tokens,
      expiresAt: tokens.expires_in ? this.s.now() + tokens.expires_in * 1000 : undefined,
      needsLogin: false,
    });
  }

  redirectToAuthorization(url: URL) {
    if (!this.interactive) this.noLogin();
    this.authUrl = url;
  }

  saveCodeVerifier(verifier: string) {
    if (!this.stateValue) throw new Error("no pending login");
    const pending = pendingLogins.get(this.s, this.stateValue);
    if (!pending) throw new Error("login expired; start it again");
    pendingLogins.set(this.s, this.stateValue, { ...pending, verifier, discovery: this.discovery });
  }

  codeVerifier() {
    if (!this.verifier) throw new Error("login expired; start it again");
    return this.verifier;
  }

  /** Kept with the pending login, so the code goes to the authorization server the browser was sent to. */
  discoveryState() {
    return this.discovery;
  }

  saveDiscoveryState(state: OAuthDiscoveryState) {
    this.discovery = state;
  }

  /** A refused token fails the refresh (credentials.ts decides what that means); a refused client is dropped. */
  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    if (scope === "all" || scope === "tokens") throw new InvalidGrant("MCP refresh token is no longer valid");
    if (scope === "client") this.update({ client: undefined });
  }
}

/** `background` when nobody here waits for the token (`refreshOwned`). */
export async function refreshMcp(s: Store, id: string, force = false, background = false): Promise<McpCredential> {
  const credential = s.get("mcpCredential", id);
  if (!credential?.tokens || credential.needsLogin) throw new NeedsLogin(`${id}: needs a login`);
  const requested = s.get("refreshRequest", `mcpCredential:${id}`)?.tokenHash === tokenHash(credential);
  if (
    !force &&
    !canRefresh(s, credential) &&
    !(requested && credential.holder === s.nodeId) &&
    (credential.expiresAt === undefined || credential.expiresAt > s.now())
  )
    return credential;
  const updated = await refreshOwned(
    s,
    "mcpCredential",
    id,
    async (c) => {
      const inst = s.get("mcp", id);
      const url = inst && resolve(inst).url;
      if (!url) throw new NeedsLogin(id);
      const provider = new InstanceAuth(s, id, c);
      const signal = AbortSignal.timeout(30_000);
      const result = await auth(provider, {
        serverUrl: url,
        fetchFn: (url, init) => fetchHeaders(url, { ...init, signal }),
      });
      if (result !== "AUTHORIZED" || !provider.staged.tokens) throw new NeedsLogin(`${id}: needs a login`);
      return { ...c, ...provider.staged };
    },
    () => syncAll(s),
    force || requested,
    background,
  );
  // Only a committed refresh can fix a failed sign-in. A healthy connection stays healthy across renewals.
  if (
    updated.loginId === credential.loginId &&
    updated.tokens?.access_token !== credential.tokens.access_token &&
    serverHealth(s, id)?.needsLogin
  )
    recordHealth(s, id, undefined);
  return updated;
}

/** Never let an independent SDK transport rotate a shared token itself. */
export function authenticatedFetch(s: Store, id: string) {
  const target = loginTarget(s, id);
  const loginId = s.get("mcpCredential", id)?.loginId;
  // A retired connection can still have a request in flight. Its 401 must never switch identities or endpoints.
  const currentLogin = () => {
    const c = s.get("mcpCredential", id);
    if (loginId !== c?.loginId || target !== loginTarget(s, id))
      throw new Unavailable("MCP configuration changed. List tools again.");
    return c;
  };
  return async (url: string | URL, init: RequestInit = {}) => {
    let c = currentLogin();
    if (c?.tokens) c = await refreshMcp(s, id);
    const send = (token?: string) => {
      currentLogin();
      const headers = new Headers(init.headers);
      if (token) headers.set("authorization", `Bearer ${token}`);
      return mcpFetch(url, { ...init, headers }, 30000);
    };
    const res = await send(c?.tokens?.access_token);
    if (res.status !== 401 || !c?.tokens) return res;
    await res.body?.cancel();
    const current = currentLogin();
    const next = await refreshMcp(s, id, current?.tokens?.access_token === c.tokens.access_token);
    if (!next.tokens || next.needsLogin) throw new NeedsLogin(`${id}: needs a login`);
    // The same token back means the refresh is backing off after a failure, not that the login is gone.
    if (next.tokens.access_token === c.tokens.access_token) throw new Unavailable(`${id}: token refresh failed`);
    return send(next.tokens.access_token); // 401 guarantees the operation was not accepted
  };
}

export async function startLogin(s: Store, id: string, callbackUrl: string): Promise<URL | undefined> {
  const inst = s.get("mcp", id);
  if (!inst?.url) throw new Error(`${id} is not an HTTP server`);
  refuseOAuthLogin(inst);
  expireLogins(s, id);
  // Every login registers a new client. A server may delete a registration (unused ones are swept, a revoked app's
  // goes with it), and its authorize page then shows invalid_client in the browser instead of telling us, so a kept
  // client id would fail every later login the same way. Nothing is stored until the login finishes: an abandoned
  // browser login must not sign the server out on every machine.
  const fresh = { instanceId: id, redirectUri: callbackUrl, holder: s.nodeId, loginId: crypto.randomUUID() };
  const provider = new InstanceAuth(s, id, fresh, { interactive: true });
  const signal = AbortSignal.timeout(30_000);
  const result = await auth(provider, {
    serverUrl: resolve(inst).url!,
    fetchFn: (url, init) => fetchHeaders(url, { ...init, signal }),
  }).catch((e) => {
    s.event("mcp", id, `sign-in failed: ${errorName(e)}`);
    throw new Error(signInFailure(id, e));
  });
  return result === "REDIRECT" ? provider.authUrl : undefined;
}

/** The error's class and code: its message can quote the server's URL, and with it a credential in the query. */
const errorName = (e: unknown) =>
  e instanceof Error ? `${e.name}${"code" in e && typeof e.code === "string" ? ` ${e.code}` : ""}` : "error";

/** Why a sign-in could not start, in words that hold none of the error's text. */
function signInFailure(id: string, e: unknown) {
  if (e instanceof RegistrationRejectedError)
    return `${id} does not let agentgate register for a sign-in. If it takes an API key, add it as a header.`;
  // fetch could not reach it (refused, unknown host: a TypeError with a code) or the deadline passed.
  const unreachable =
    e instanceof Unavailable ||
    (e instanceof Error && (e.name === "TimeoutError" || (e instanceof TypeError && "code" in e)));
  if (unreachable) return `Could not reach ${id}. Check that the server is running and its URL is right.`;
  return `${id} did not start a sign-in. If it takes an API key, add it as a header.`;
}

export async function finishLogin(s: Store, state: string, code: string, iss?: string): Promise<string> {
  const pending = s.transaction(() => {
    const session = pendingLogins.get(s, state);
    pendingLogins.set(s, state, undefined);
    return session;
  });
  // Even a refused callback consumes its state. Throwing in the transaction would restore it.
  if (!pending) throw new Error("Unknown or expired login. Start it again.");
  if (
    pending.expiresAt <= s.now() ||
    pending.target !== loginTarget(s, pending.id) ||
    pending.base !== s.get("mcpCredential", pending.id)?.loginId ||
    !pending.verifier
  )
    throw new Error("The login expired. Start it again.");
  const inst = s.get("mcp", pending.id);
  if (!inst?.url) throw new Error(`no MCP instance ${pending.id}`);
  const fresh = {
    instanceId: pending.id,
    redirectUri: pending.redirectUri,
    client: pending.client,
    holder: s.nodeId,
    loginId: pending.loginId,
  };
  const provider = new InstanceAuth(s, pending.id, fresh, {
    interactive: true,
    verifier: pending.verifier,
    discovery: pending.discovery,
  });
  const signal = AbortSignal.timeout(30_000);
  const result = await auth(provider, {
    serverUrl: resolve(inst).url!,
    authorizationCode: code,
    iss,
    fetchFn: (url, init) => fetchHeaders(url, { ...init, signal }),
  });
  if (result !== "AUTHORIZED" || !provider.staged.tokens) throw new Error("authorization did not issue tokens");
  s.transaction(() => {
    const current = s.get("mcpCredential", pending.id);
    if (current?.loginId !== pending.base || pending.target !== loginTarget(s, pending.id))
      throw new Error("login replaced or server deleted; start again");
    s.put("mcpCredential", pending.id, { ...fresh, ...provider.staged, holder: s.nodeId, needsLogin: false });
    recordHealth(s, pending.id, undefined);
  });
  return pending.id;
}

export async function tickMcp(s: Store, signal?: AbortSignal) {
  for (const c of s.list("mcpCredential")) {
    if (signal?.aborted) break;
    if (c.needsLogin || !c.tokens) continue;
    reclaimHolder(s, "mcpCredential", c.instanceId, c);
    await refreshMcp(s, c.instanceId, false, true).catch(() => {});
  }
}
