import { isHeldLogin, type HeldLoginId, type LoginRecord } from "@agentgate/protocol";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { exponentialBackoff } from "hanzio";
import { encodeBase64Url, randomToken, sha256 } from "hanzio/crypto";
import type { ProviderName } from "./llm/provider.ts";
import { isLoopback, sleep, Shown, Unavailable, readText, sha256Hex } from "./runtime.ts";
import { defineLocal, perStore } from "./local-state.ts";
import { refreshHash, rotatedAway, rotations, type Credential, type Data, type Store, type Stored } from "./store.ts";
import { awakeFor, lastSeen, listeningFor } from "./sync.ts";

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}
export class InvalidGrant extends Error {}
export class NeedsLogin extends Shown {}

/** The record kinds whose tokens one holder refreshes for every machine: pool accounts, MCP logins, and shared logins
 * with a rotating refresh token (a held login: Vercel's). */
type OwnedKind = "credential" | "mcpCredential" | "login";
/** A held login (LOGIN_KINDS) this machinery refreshes: one that carries its refresh token and holder. */
type HeldLogin = LoginRecord<HeldLoginId> & { refreshToken: string; holder: string };
type OwnedOf<K extends OwnedKind> = K extends "login" ? HeldLogin : Data<K>;
type Owned = OwnedOf<OwnedKind>;
/** Whether a login record is held, as only those carry a refresh token. */
export const isHeld = (l: Data<"login"> | Stored<Data<"login">>): l is Stored<HeldLogin> =>
  isHeldLogin(l.id) && "refreshToken" in l && !!l.refreshToken && "holder" in l && !!l.holder;
/** The owned record, or undefined; a login that is not held (yet) is none. */
function owned<K extends OwnedKind>(s: Store, kind: K, id: string): Stored<OwnedOf<K>> | undefined {
  const c = s.get(kind, id);
  if (kind === "login" && c && !isHeld(c as Data<"login">)) return undefined;
  return c as Stored<OwnedOf<K>> | undefined;
}
const save = <K extends OwnedKind>(s: Store, kind: K, id: string, c: OwnedOf<K> | Stored<OwnedOf<K>>) =>
  s.put(kind, id, c as Data<K>) as OwnedOf<K>;
const label = (s: Store, kind: OwnedKind, id: string) =>
  kind === "credential" ? (s.get("account", id)?.provider ?? "oauth") : kind === "login" ? id : "mcp";
const MIN = 60_000;
const EXPIRED_PULL_WAIT = 3_000;
const flights = perStore(() => new Map<string, Promise<Owned>>());
const accessToken = (c: Owned) =>
  "accessToken" in c ? c.accessToken : "token" in c ? c.token : (c.tokens?.access_token ?? "");
export const tokenHash = (c: Owned) => sha256Hex(accessToken(c));

// The tokens and login id: a change in either is a new login, whoever holds it.
const login = (c: Owned) =>
  JSON.stringify([
    accessToken(c),
    "refreshToken" in c ? c.refreshToken : c.tokens?.refresh_token,
    "loginId" in c ? c.loginId : undefined,
  ]);
// The login and the holder: a change in either means another machine acted on this credential.
const identity = (c: Owned) => `${login(c)}${c.holder}`;
/** How long a failed refresh is not tried again while the token it failed for is still in use. */
const REFRESH_BACKOFF = MIN;
/** The same for a refresh nobody here is waiting for, after `tries` failures in a row: twice as long each time, up to an
 * hour, as a login that cannot be renewed was tried about 800 times a day and each try asks every machine for a newer
 * copy. A shared login waits ten minutes at most: only the background renews it. */
const backgroundBackoff = (kind: OwnedKind, tries: number) =>
  exponentialBackoff(tries, { baseMs: REFRESH_BACKOFF, maxMs: (kind === "login" ? 10 : 60) * MIN, jitter: false });
/** Per `<kind>:<id>`. */
const failures = defineLocal(
  "refreshError:",
  z.object({ at: z.number(), tokenHash: z.string(), error: z.string().optional(), tries: z.number().optional() }),
  { topic: "status" },
);
/** Per `<kind>:<id>`: the hash of a refresh token its provider refused, never sent again. */
const refusedTokens = defineLocal("refused:", z.string());

/** Forgets this node's state about a credential whose login was replaced: its failed refresh and refused token. Once
 * the credential is `gone`, also the refresh tokens it rotated away, which guard it against a peer's older copy. */
export function forgetCredential(s: Store, kind: OwnedKind, id: string, gone = false) {
  const key = `${kind}:${id}`;
  failures.set(s, key, undefined);
  refusedTokens.set(s, key, undefined);
  if (gone) rotations.set(s, key, undefined);
}

/** This node's last failed refresh of a credential, while the credential still has the tokens it failed with. Once
 * newer tokens arrive (another machine refreshed, or a new login), the failure is no longer this credential's. */
export function refreshFailure(s: Store, kind: OwnedKind, id: string) {
  const c = owned(s, kind, id);
  const failure = failures.get(s, `${kind}:${id}`);
  return c && failure?.tokenHash === tokenHash(c) ? failure : undefined;
}
/** Whether a pull heard from the other machines: syncAll answers with its errors. */
const heard = (pull: () => Promise<unknown>) =>
  pull().then(
    (errors) => !(Array.isArray(errors) && errors.length),
    () => false,
  );

/** How long before it expires a token is renewed: `most`, or a quarter of its life where that is shorter. One that lives
 * five minutes would otherwise always be due, and be renewed on every tick and before every call. Only MCP logins say
 * how long their tokens live; the other kinds' live for hours. */
function lead(c: object, most: number) {
  const seconds = "tokens" in c ? (c as Data<"mcpCredential">).tokens?.expires_in : undefined;
  return seconds ? Math.min(most, (seconds * 1000) / 4) : most;
}

/** Whether a login is for a server on a loopback address. That is another server on every machine, so a machine that takes
 * the login over from the one it was made on can never renew it. */
const isForOneMachine = (s: Store, c: object) =>
  "instanceId" in c && isLoopback(s.get("mcp", (c as Data<"mcpCredential">).instanceId)?.url);

export function canRefresh(s: Store, c: { holder: string; expiresAt?: number }, force = false): boolean {
  if (c.holder === s.nodeId) return force || (c.expiresAt ?? Infinity) - s.now() < lead(c, 30 * MIN);
  if (isForOneMachine(s, c)) return false;
  // Take over only after syncing for a while without hearing from the holder. A node just back from sleep sees the
  // holder as long gone, and holds a refresh token the holder may already have rotated; using it gets the login
  // revoked for every machine.
  const expiring = force || (c.expiresAt ?? Infinity) - s.now() < lead(c, 10 * MIN);
  return expiring && s.now() - lastSeen(s, c.holder) > 2 * MIN && listeningFor(s) >= 2 * MIN;
}

/** An always-on node takes the holder role from one that sleeps, while no refresh is near, so the login is refreshed by
 * the machine that is around when it expires. A token without an expiry is never near one, as in `canRefresh`. */
export function reclaimHolder(s: Store, kind: OwnedKind, id: string, c: Owned) {
  if (!s.get("node", s.nodeId)?.alwaysOn || c.holder === s.nodeId || s.get("node", c.holder)?.alwaysOn) return;
  if (isForOneMachine(s, c)) return;
  // The scan may have waited on earlier logins. A deletion, replacement or rotation since then wins.
  s.transaction(() => {
    const current = owned(s, kind, id);
    if (!current || current.needsLogin || identity(current) !== identity(c)) return;
    if ((current.expiresAt ?? Infinity) - s.now() > 45 * MIN) save(s, kind, id, { ...current, holder: s.nodeId });
  });
}

/** Only this node's outstanding requests for tokens it still holds. A request can arrive after the refresh. */
export function requestedRefreshes(s: Store) {
  return s.list("refreshRequest").filter((r) => {
    const c = owned(s, r.targetKind, r.targetId);
    return c && !c.needsLogin && c.holder === s.nodeId && r.tokenHash === tokenHash(c);
  });
}

function requestRefresh(s: Store, kind: OwnedKind, id: string, c: Owned) {
  const key = `${kind}:${id}`;
  const prev = s.get("refreshRequest", key);
  if (prev?.tokenHash === tokenHash(c) && s.now() - prev.requestedAt < MIN) return;
  s.put("refreshRequest", key, { targetKind: kind, targetId: id, tokenHash: tokenHash(c), requestedAt: s.now() });
}

/** Ownership, cross-process lease and guarded persistence shared by both OAuth integrations. `background` when nobody
 * here waits for the token: a tick, or another machine's request. */
export function refreshOwned<K extends OwnedKind>(
  s: Store,
  kind: K,
  id: string,
  refresh: (c: Stored<OwnedOf<K>>) => Promise<OwnedOf<K>>,
  pull: () => Promise<unknown>,
  force = true,
  background = false,
): Promise<OwnedOf<K> | Stored<OwnedOf<K>>> {
  const active = flights(s);
  const key = `${kind}:${id}`;
  const running = active.get(key);
  if (running) return running as Promise<OwnedOf<K> | Stored<OwnedOf<K>>>;
  const task = (async (): Promise<OwnedOf<K> | Stored<OwnedOf<K>>> => {
    let c = owned(s, kind, id);
    if (!c || c.needsLogin) throw new NeedsLogin(`${id}: needs a login`);
    // A holder back from sleep may have lost the role meanwhile, and the taker rotated the refresh token this one holds.
    // Using it gets the login revoked for every machine, so hear from the others first. Nobody answering right after a
    // wake says little (the network may not be back yet); after two minutes awake, they are offline and this node goes on.
    if (c.holder === s.nodeId && listeningFor(s) === 0) {
      const requested = accessToken(c);
      const answered = await heard(pull);
      c = owned(s, kind, id);
      if (!c || c.needsLogin) throw new NeedsLogin(`${id}: needs a login`);
      // The 401 or refresh request was for the copy we started with.
      if (force && accessToken(c) !== requested && (c.expiresAt ?? Infinity) > s.now()) return c;
      if (c.holder === s.nodeId && !answered && awakeFor(s) < 2 * MIN) {
        if (!force && (c.expiresAt ?? Infinity) > s.now()) return c;
        throw new Unavailable(`${id}: waiting to hear from the other machines before refreshing`);
      }
    }
    if (!canRefresh(s, c, force)) {
      const before = identity(c);
      await pull().catch(() => {});
      c = owned(s, kind, id);
      if (!c || c.needsLogin) throw new NeedsLogin(`${id}: needs a login`);
      const valid = !c.expiresAt || c.expiresAt > s.now();
      if (valid && identity(c) !== before) return c;
      // A holder back from sleep lands here with the taker's copy, pulled above. Unless a refresh was forced (a 401, or
      // a request for these tokens), a valid copy serves; the holder only needs asking once it nears expiry.
      if (valid && !force) {
        if ((c.expiresAt ?? Infinity) - s.now() < lead(c, 10 * MIN)) requestRefresh(s, kind, id, c);
        return c;
      }
      requestRefresh(s, kind, id, c);
      throw new Unavailable(`${id}: waiting for the credential holder to refresh`);
    }
    // These tokens just failed to refresh: retrying on every request would hold each one on a failing token endpoint.
    const failed = refreshFailure(s, kind, id);
    const wait = background ? backgroundBackoff(kind, failed?.tries ?? 1) : REFRESH_BACKOFF;
    if (failed && s.now() - failed.at < wait) {
      if (c.expiresAt && c.expiresAt > s.now()) return c;
      throw new Unavailable(`${id}: token refresh failed`);
    }
    const beforeLease = identity(c);
    const owner = crypto.randomUUID();
    const leaseKey = `refresh-lease:${key}`;
    const deadline = Date.now() + 30_000;
    while (!s.acquireLease(leaseKey, owner)) {
      if (Date.now() > deadline) throw new Unavailable(`${id}: refresh is busy`);
      const previous = identity(c);
      await sleep(100);
      const current = owned(s, kind, id);
      if (!current || current.needsLogin) throw new NeedsLogin(`${id}: needs a login`);
      if (identity(current) !== previous) return current;
    }
    const renew = setInterval(() => s.acquireLease(leaseKey, owner), 10_000);
    renew.unref();
    try {
      c = owned(s, kind, id);
      if (!c || c.needsLogin) throw new NeedsLogin(`${id}: needs a login`);
      if (identity(c) !== beforeLease) return c;
      if (!canRefresh(s, c, force)) throw new Unavailable(`${id}: credential holder changed`);
      const original = c;
      const refusedHash = refusedTokens.get(s, key);
      const refreshId = refreshHash(kind, original) ?? tokenHash(original);
      // Older versions remembered the access token hash instead.
      const alreadyRefused = refusedHash === refreshId || refusedHash === tokenHash(original);
      try {
        // Refused once already: sending it again only tells the provider a revoked token is in use.
        if (alreadyRefused) throw new InvalidGrant("refresh token was refused");
        const next = await refresh(original);
        return s.transaction(() => {
          const current = owned(s, kind, id);
          if (!current) throw new NeedsLogin(`${id}: needs a login`);
          // Only a new login wins here. A holder change, or another machine marking these same tokens dead, that synced
          // in meanwhile does not: the provider just rotated the refresh token, and these tokens are the only working ones.
          if (login(current) !== login(original)) {
            if (current.needsLogin) throw new NeedsLogin(`${id}: needs a login`);
            return current;
          }
          const saved = save(s, kind, id, { ...next, holder: s.nodeId, needsLogin: false });
          // Remembered so a copy that still carries the old refresh token cannot overwrite these (Store.merge).
          const away = refreshHash(kind, original);
          if (away && away !== refreshHash(kind, saved)) {
            rotations.set(s, key, [...rotatedAway(s, kind, id).filter((h) => h !== away), away].slice(-5));
          }
          const requested = s.get("refreshRequest", key);
          if (requested?.tokenHash === tokenHash(original)) s.del("refreshRequest", key);
          failures.set(s, key, undefined);
          refusedTokens.set(s, key, undefined);
          s.event(
            label(s, kind, id),
            id,
            original.holder === s.nodeId ? "refresh" : `refresh (took over from ${original.holder})`,
          );
          return saved;
        });
      } catch (e) {
        if (e instanceof NeedsLogin || e instanceof Unavailable) throw e;
        // Remember the refusal before recovery can return another machine's copy, even one with the same refresh token.
        const refused = e instanceof InvalidGrant;
        if (refused) refusedTokens.set(s, key, refreshId);
        const synced = await heard(pull);
        const current = owned(s, kind, id);
        if (!current || current.needsLogin) throw new NeedsLogin(`${id}: needs a login`);
        if (identity(current) !== identity(original)) return current;
        // Refused, and no machine has a newer copy. One that did not answer may: marking this login dead would then
        // overwrite that copy everywhere. So it waits until every machine answered, or, as a takeover does, until this
        // one has been awake for two minutes without hearing from them.
        if (refused && (synced || awakeFor(s) >= 2 * MIN)) {
          save(s, kind, id, { ...current, needsLogin: true });
          s.event(label(s, kind, id), id, "invalid_grant; needs login");
          throw new NeedsLogin(`${id}: needs a login`);
        }
        failures.set(s, key, {
          at: s.now(),
          tokenHash: tokenHash(original),
          error: "token refresh failed; retrying while the current token is valid",
          tries: (failed?.tries ?? 0) + 1,
        });
        if (!alreadyRefused) {
          const note = refused
            ? "refresh token refused; waiting to hear from the other machines"
            : "token refresh failed";
          s.event(label(s, kind, id), id, note);
        }
        // Forced or not, a token that is still valid serves better than an error.
        if (current.expiresAt && current.expiresAt > s.now()) return current;
        throw new Unavailable(`${id}: token refresh failed`);
      }
    } finally {
      clearInterval(renew);
      s.releaseLease(leaseKey, owner);
    }
  })().finally(() => active.delete(key));
  active.set(key, task);
  return task;
}

export async function drainRefresh(s: Store) {
  await Promise.allSettled(flights(s).values());
}

type Refresh = (provider: ProviderName, refreshToken: string) => Promise<Tokens>;
export class Credentials {
  constructor(
    private s: Store,
    private refreshFn: Refresh,
    private pull: () => Promise<unknown>,
  ) {}

  async token(accountId: string): Promise<Credential> {
    const c = this.s.get("credential", accountId);
    if (!c || c.needsLogin) throw new NeedsLogin(accountId);
    const requested = this.s.get("refreshRequest", `credential:${accountId}`)?.tokenHash === tokenHash(c);
    if (canRefresh(this.s, c) || (requested && c.holder === this.s.nodeId)) return this.refresh(accountId, requested);
    // Another machine holds this login and has most likely refreshed it while this one slept: fetch its copy.
    if (c.expiresAt <= this.s.now()) return this.refresh(accountId, false);
    return c;
  }
  /** Waits for other machines' copies only briefly, so a request another account could serve is not held up by a slow
   * peer; the pull itself goes on. The wait never keeps the process alive on its own. */
  private pullBriefly = () => Promise.race([this.pull(), delay(EXPIRED_PULL_WAIT, ["no answer yet"], { ref: false })]);

  refresh(accountId: string, force = true, pull = this.pullBriefly): Promise<Credential> {
    return refreshOwned(
      this.s,
      "credential",
      accountId,
      async (c) => {
        const account = this.s.get("account", accountId);
        if (!account) throw new NeedsLogin(accountId);
        const t = await this.refreshFn(account.provider, c.refreshToken);
        return { ...c, ...t };
      },
      pull,
      force,
    );
  }

  async tick(signal?: AbortSignal) {
    for (const c of this.s.list("credential")) {
      if (signal?.aborted) break;
      if (c.needsLogin) continue;
      reclaimHolder(this.s, "credential", c.accountId, c);
      await this.token(c.accountId).catch(() => {});
    }
  }
}

export async function pkce() {
  const verifier = randomToken(32);
  const challenge = encodeBase64Url(await sha256(verifier));
  return { verifier, challenge, state: randomToken(32) };
}

const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
  id_token: z.string().optional(),
  account_id: z.string().optional(),
  account: z.object({ uuid: z.string().optional(), email_address: z.string().optional() }).optional(),
  organization: z.object({ uuid: z.string().optional(), name: z.string().optional() }).optional(),
});

/** POST a token request; maps OAuth errors that mean "this refresh token is dead" to InvalidGrant. */
export async function tokenRequest(url: string, body: Record<string, string>, form = false) {
  // One deadline for the headers and the body. A stall throws TimeoutError, never Unavailable: refresh bookkeeping
  // (refreshOwned) tells the two apart.
  const deadline = AbortSignal.timeout(30_000);
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": form ? "application/x-www-form-urlencoded" : "application/json",
      accept: "application/json",
    },
    body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
    signal: deadline,
  });
  const text = await readText(res.body, 1024 * 1024, deadline);
  if (res.ok) return tokenResponse.parse(JSON.parse(text));
  // The wording providers use for a refresh token that can no longer be used.
  if (/invalid_grant|refresh_token_(reused|expired|invalidated)/.test(text)) {
    throw new InvalidGrant("refresh token is no longer valid");
  }
  throw new Error(`token endpoint returned ${res.status}`);
}
