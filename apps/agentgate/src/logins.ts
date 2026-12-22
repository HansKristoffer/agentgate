import {
  isHeldLogin,
  LOGIN_KINDS,
  loginIds,
  sharedLoginIds,
  type LoginId,
  isSharedLogin,
  type LoginRecord,
  type SharedLoginId,
  type SignInLoginId,
} from "@agentgate/protocol";
import { canRefresh, isHeld, reclaimHolder, refreshOwned, tokenHash } from "./credentials.ts";
import { syncAll } from "./relay.ts";
import { checkRevision, revision } from "./configuration.ts";
import { perStore } from "./local-state.ts";
import { plainMessage } from "./ops/registry.ts";
import { nodesBelow, parseData, type Store } from "./store.ts";
import { antigravity } from "./logins/antigravity.ts";
import { gcloud } from "./logins/gcloud.ts";
import { github } from "./logins/github.ts";
import { realHome } from "./logins/host.ts";
import { identity } from "./logins/identity.ts";
import { deleteInfisicalProfile, infisicalLogin, profileList } from "./logins/infisical.ts";
import type { Login, LoginAdapter, SignInOptions } from "./logins/kind.ts";
import { loginState, setLoginState } from "./logins/state.ts";
import { opencode } from "./logins/opencode.ts";
import { vercel } from "./logins/vercel.ts";
import { serialTask, sha256Hex } from "./runtime.ts";

/**
 * Logins of one machine, shared with every paired machine so a new server clones, reads secrets and reaches the same
 * models and clouds as the user. LOGIN_KINDS in @agentgate/protocol lists them and their records; each has an adapter
 * in logins/ that reads it on the machine sharing it and signs every other machine in with it. Nothing is shared until
 * `agentgate logins share` runs on a machine that has the login. The sharing node re-reads it each round, so a
 * refreshed or replaced login follows; every other node signs in with it whenever it changes.
 */

export { host } from "./logins/host.ts";
export { infisicalMcpEnv } from "./logins/identity.ts";
export { bindCheckouts, bindInfisicalRepo, infisicalSite } from "./logins/infisical.ts";

/** Each login's adapter. Adding a login to LOGIN_KINDS without one here does not compile. */
const ADAPTERS = {
  github,
  infisical: infisicalLogin,
  "infisical-identity": identity,
  opencode,
  antigravity,
  vercel,
  gcloud,
} satisfies { [Id in LoginId]: LoginAdapter<Id> };
/** A login's adapter, typed for any login: the record it gets is always that login's (`l.id`). */
const adapter = (id: LoginId) => ADAPTERS[id] as LoginAdapter<LoginId>;

const hash = (l: Login) => sha256Hex(JSON.stringify(l));

function currentState(s: Store, l: Login) {
  const state = loginState(s, l.id);
  return (state.failedHash ?? state.hash) === hash(l) ? state : {};
}

/** This machine's login, or why it has none to share. */
async function read(s: Store, id: SharedLoginId): Promise<LoginRecord | string> {
  const kind = LOGIN_KINDS[id];
  const old = nodesBelow(s, "since" in kind ? kind.since : 0);
  if (old.length) return `update agentgate on ${old.join(", ")} first`;
  try {
    const login = await ADAPTERS[id].read(s);
    // Validate each tool separately, and compare the same normalized fields the store will keep.
    return typeof login === "string" ? login : parseData("login", id, login);
  } catch {
    return `could not read this machine's ${kind.name} login`;
  }
}

/** Share this machine's logins with every node. Logins this machine does not use are skipped, never shared. */
export async function shareLogins(s: Store, only?: LoginId) {
  realHome("Sharing this machine's logins");
  if (only && !isSharedLogin(only)) {
    throw new Error("set the Infisical machine identity with agentgate logins identity");
  }

  const out: { id: LoginId; account?: string; skipped?: string }[] = [];
  for (const id of only ? [only] : sharedLoginIds) {
    const before = revision(s, "login", id);
    const login = await read(s, id);
    if (typeof login === "string") {
      out.push({ id, skipped: login });
      continue;
    }
    const saved = s.transaction(() => {
      if (revision(s, "login", id) !== before) {
        out.push({ id, skipped: "The shared login changed while reading it. Try again." });
        return;
      }
      const record = s.put("login", id, login);
      setLoginState(s, id, { hash: hash(record) });
      out.push({ id, account: shownAccount(record) });
      return record;
    });
    // The CLI can share while the daemon is stopped. Leave only the access token with the tool before returning.
    if (saved && isHeld(saved)) await syncLogins(s, [id]);
  }
  return out;
}

/** Check an Infisical machine identity with Infisical, then keep it on every machine. */
export async function setInfisicalIdentity(
  s: Store,
  input: { clientId: string; clientSecret: string; siteUrl: string },
) {
  realHome("Setting the Infisical machine identity");
  const id = "infisical-identity";
  const before = revision(s, "login", id);
  const siteUrl = new URL(input.siteUrl).origin;
  const res = await fetch(`${siteUrl}/api/v1/auth/universal-auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ clientId: input.clientId, clientSecret: input.clientSecret }),
  }).catch(() => {
    throw new Error(`Infisical at ${siteUrl} is not reachable`);
  });
  await res.body?.cancel();
  if (!res.ok) throw new Error(`Infisical at ${siteUrl} did not accept this client id and secret (${res.status})`);
  s.transaction(() => {
    checkRevision(s, "login", id, before);
    s.put("login", id, { id, from: s.nodeId, account: input.clientId, clientSecret: input.clientSecret, siteUrl });
  });
  await syncLogins(s, [id]);
}

/** Stop sharing a login. Machines already signed in stay signed in; the machine identity leaves every machine. */
export function forgetLogin(s: Store, id: LoginId) {
  if (!s.get("login", id)) throw new Error(`${id} is not shared`);
  s.del("login", id);
  if (s.get("refreshRequest", `login:${id}`)) s.del("refreshRequest", `login:${id}`);
  adapter(id).tidy?.(s, undefined);
  setLoginState(s, id, undefined);
  publish(s);
}

/** This node's login problems on its own node record, so every machine shows where a shared login does not work. */
function publish(s: Store) {
  const problems: Record<string, string> = {};
  const checked: Record<string, number> = {};
  for (const l of s.list("login")) {
    const { error, problem } = currentState(s, l);
    if (!(error ?? problem)) continue;
    problems[l.id] = (error ?? problem)!;
    checked[l.id] = s.record("login", l.id)!.rev;
  }
  const me = s.get("node", s.nodeId);
  const any = Object.keys(problems).length > 0;
  const next = { loginProblems: any ? problems : undefined, loginChecked: any ? checked : undefined };
  if (
    me &&
    JSON.stringify([me.loginProblems, me.loginChecked]) !== JSON.stringify([next.loginProblems, next.loginChecked])
  ) {
    s.put("node", s.nodeId, { ...me, ...next });
  }
}

/** A tool may take seconds to answer. Neither its local copy nor its health check may replace a newer login. */
async function syncLogin(s: Store, id: LoginId, original: Login) {
  const own = adapter(id);
  let version = revision(s, "login", id);
  const current = () => revision(s, "login", id) === version;
  const sharing = original.from === s.nodeId && isSharedLogin(id);
  let login = original;
  if (sharing) {
    const local = await read(s, id);
    if (!current()) return;
    if (typeof local === "string") {
      setLoginState(s, id, {
        failedHash: hash(login),
        error: `${local}. Other machines keep the last shared login.`.slice(0, 1000),
      });
      return;
    }
    if (hash(local) !== hash(login)) {
      s.transaction(() => {
        if (!current()) return;
        login = s.put("login", id, local);
        version = revision(s, "login", id);
      });
      if (!current()) return;
    }
  }
  const digest = hash(login);
  const state = loginState(s, id);
  if ((!sharing && (state.hash !== digest || state.error)) || own.stale?.(login, s)) {
    try {
      // Record a synchronous file write in the same turn, before a forget can run its cleanup.
      const applied = own.apply(login, s);
      if (applied) await applied;
    } catch (e) {
      // Remember the previous file we wrote so forgetting a failed replacement can still remove it.
      if (current())
        setLoginState(s, id, {
          hash: state.hash,
          failedHash: digest,
          error: plainMessage(e)?.slice(0, 1000) ?? "Could not apply the shared login",
        });
      return;
    }
    if (!current()) return;
    if (!sharing) s.event(id, login.account, `signed in with the login shared from ${login.from}`);
  }
  // The tool is signed in locally even while a remote health check is still pending.
  if (state.hash !== digest || state.error) setLoginState(s, id, { hash: digest });
  if (!own.check) return;
  const health = await own.check(login, s);
  if (current()) setLoginState(s, id, { hash: digest, ...health });
}

// Serialize writes to each tool's files independently. A slow install or status check must not block other logins.
const rounds = perStore(() => new Map<LoginId, () => Promise<void>>());
export async function syncLogins(s: Store, ids: readonly LoginId[] = loginIds) {
  const tasks = rounds(s);
  await Promise.all(
    ids.map((id) => {
      let task = tasks.get(id);
      if (!task) {
        task = serialTask(async () => {
          const login = s.get("login", id);
          if (login) await syncLogin(s, id, login);
          adapter(id).tidy?.(s, s.get("login", id));
          if (!s.has("login", id)) setLoginState(s, id, undefined);
        });
        tasks.set(id, task);
      }
      return task().catch((e) => s.event(id, "", `login sync failed: ${e instanceof Error ? e.name : "error"}`));
    }),
  );
  publish(s);
}

/**
 * Refresh a held login (LOGIN_KINDS `held`) the way pool accounts and MCP logins are refreshed: only its holder does,
 * a while before it expires or when another machine asked for it, an always-on node takes the holder role from one
 * that sleeps, and a refresh token the provider refused marks it as needing a login (credentials.ts).
 */
export async function refreshLogin(s: Store, id: string, pull: () => Promise<unknown> = () => syncAll(s)) {
  const l = s.get("login", id);
  if (!l || !isHeld(l) || l.needsLogin) return;
  const requested = s.get("refreshRequest", `login:${id}`)?.tokenHash === tokenHash(l);
  const valid = l.expiresAt === undefined || l.expiresAt > s.now();
  if (!canRefresh(s, l) && !(requested && l.holder === s.nodeId) && valid) return;
  const refresh = ADAPTERS[l.id].refresh;
  await refreshOwned(s, "login", id, (c) => refresh(c, s), pull, requested, true);
}

/** One minute's round of every held login, as tickMcp does for MCP logins. `pull` hears from the other machines. */
export async function tickLogins(s: Store, signal?: AbortSignal, pull?: () => Promise<unknown>) {
  for (const l of s.list("login")) {
    if (signal?.aborted) break;
    if (!isHeldLogin(l.id) || !isHeld(l) || l.needsLogin) continue;
    reclaimHolder(s, "login", l.id, l);
    await refreshLogin(s, l.id, pull).catch(() => {});
  }
}

/**
 * Sign a login here in again in the browser, then share the fresh login with every machine. Its browser login answers
 * on this machine's loopback, so it has to run where the browser is: from the app on its own machine, or in a
 * `terminal` on any machine. Answers with what it signed in to: an Infisical profile, else the shared account.
 */
export async function signInLogin(s: Store, id: SignInLoginId, o: SignInOptions = {}) {
  const before = revision(s, "login", id);
  const signedIn = await ADAPTERS[id].signIn(s, o);
  o.signal?.throwIfAborted();
  if (!s.has("login", id) && revision(s, "login", id) !== before)
    throw new Error("Sharing was stopped during sign-in. The login stays on this machine.");
  const [result] = await shareLogins(s, id);
  if (result?.skipped) throw new Error(result.skipped);
  return signedIn ?? result?.account ?? "";
}

/** Delete an Infisical CLI profile here, which also revokes its session with Infisical, then share the profiles left
 * with every machine; they take the shared CLI config, so the profile leaves them too. */
export async function removeInfisicalProfile(s: Store, profile: string) {
  const before = revision(s, "login", "infisical");
  await deleteInfisicalProfile(s, profile);
  checkRevision(s, "login", "infisical", before);
  const [result] = await shareLogins(s, "infisical");
  if (result?.skipped) throw new Error(result.skipped);
}

const signingIn = new WeakMap<Store, { promise: Promise<string | undefined>; what: string; key: string }>();
/**
 * Starts signInLogin in the daemon and answers with the browser address once the tool prints it. The login waits for
 * the browser after the request ends, so `signal` (the daemon stopping) is what ends it early. One runs at a time, as a
 * tool's browser login answers on a fixed loopback port.
 */
export function startSignIn(
  s: Store,
  id: SignInLoginId,
  o: Omit<SignInOptions, "terminal" | "url"> = {},
  pending?: Set<Promise<void>>,
) {
  const name = LOGIN_KINDS[id].name;
  const what = o.profile ?? name;
  const key = JSON.stringify([id, o.profile, !!o.add]);
  const running = signingIn.get(s);
  if (running) {
    if (running.key === key) return running.promise;
    throw new Error(`Finish signing in to ${running.what} in the browser first.`);
  }
  const { promise, resolve, reject } = Promise.withResolvers<string | undefined>();
  const work = signInLogin(s, id, { ...o, url: resolve })
    .then(
      (signedIn) => {
        s.event(id, signedIn, `signed in to ${name} again and shared it with every machine`);
        resolve(undefined);
      },
      (e) => {
        s.event(id, "", `${name} sign-in failed: ${plainMessage(e)?.slice(0, 1000) ?? "login failed"}`);
        reject(e);
      },
    )
    .finally(() => {
      signingIn.delete(s);
      pending?.delete(work);
    });
  pending?.add(work);
  signingIn.set(s, { promise, what, key });
  return promise;
}

/** Shared logins, whether this machine uses them, and the machines where they do not work. Never includes the secrets. */
export function listLogins(s: Store) {
  const logins = s.list("login");
  if (!logins.length) return [];
  const nodes = s.list("node");
  return logins.map((l) => {
    const local = currentState(s, l);
    const signedIn = !local.error && local.hash === hash(l);
    // A problem a machine found with an older version of the login says nothing about this one; that machine has not
    // checked this one yet, usually because it is offline. Older daemons do not say which version they checked.
    const rev = s.record("login", l.id)!.rev;
    const reported = nodes.flatMap((n) => {
      const problem = n.loginProblems?.[l.id];
      const checked = n.loginChecked?.[l.id];
      return problem ? [{ node: n.id, problem, current: checked === undefined || checked >= rev }] : [];
    });
    const problems = reported.filter((p) => p.current).map(({ node, problem }) => ({ node, problem }));
    const waiting = reported.filter((p) => !p.current).map((p) => p.node);
    const profiles = l.id === "infisical" && l.sessions ? profileList(l, local.expired) : undefined;
    return {
      id: l.id,
      account: shownAccount(l),
      ...(profiles && { profiles }),
      ...(l.id === "infisical" && l.repos && { repos: l.repos }),
      ...(isHeld(l) && { holder: l.holder }),
      from: l.from,
      signedIn,
      error: local.error,
      problems,
      waiting,
    };
  });
}

/** Who a login signs in as. */
const shownAccount = (l: Login) => adapter(l.id).shownAccount?.(l) ?? l.account;
