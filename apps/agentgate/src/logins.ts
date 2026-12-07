import {
  isHeldLogin,
  LOGIN_KINDS,
  loginIds,
  sharedLoginIds,
  type LoginId,
  type HeldLoginId,
  isSharedLogin,
  type LoginRecord,
  type SharedLoginId,
  type SignInLoginId,
} from "@agentgate/protocol";
import { canRefresh, isHeld, reclaimHolder, refreshOwned, tokenHash } from "./credentials.ts";
import { syncAll } from "./relay.ts";
import { getErrorMessage } from "hanzio";
import { nodesBelow, type Store } from "./store.ts";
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
import { sha256Hex } from "./runtime.ts";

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

/** This machine's login, or why it has none to share. */
async function read(s: Store, id: SharedLoginId): Promise<LoginRecord | string> {
  const kind = LOGIN_KINDS[id];
  const old = nodesBelow(s, "since" in kind ? kind.since : 0);
  if (old.length) return `update agentgate on ${old.join(", ")} first`;
  return ADAPTERS[id].read(s);
}

/** Share this machine's logins with every node. Logins this machine does not use are skipped, never shared. */
export async function shareLogins(s: Store, only?: LoginId) {
  realHome("Sharing this machine's logins");
  if (only && !isSharedLogin(only)) {
    throw new Error("set the Infisical machine identity with agentgate logins identity");
  }

  const out: { id: LoginId; account?: string; skipped?: string }[] = [];
  for (const id of only ? [only] : sharedLoginIds) {
    const login = await read(s, id);
    if (typeof login === "string") {
      out.push({ id, skipped: login });
      continue;
    }
    s.put("login", id, login);
    setLoginState(s, id, { hash: hash(login) });
    out.push({ id, account: shownAccount(login) });
  }
  return out;
}

/** Check an Infisical machine identity with Infisical, then keep it on every machine. */
export async function setInfisicalIdentity(
  s: Store,
  input: { clientId: string; clientSecret: string; siteUrl: string },
) {
  realHome("Setting the Infisical machine identity");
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
  const id = "infisical-identity";
  s.put("login", id, { id, from: s.nodeId, account: input.clientId, clientSecret: input.clientSecret, siteUrl });
  await syncLogins(s);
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
    const { error, problem } = loginState(s, l.id);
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

/** One daemon round: the sharing node re-reads its logins, every other node signs in with any that changed. */
export async function syncLogins(s: Store) {
  for (const l of s.list("login")) {
    const own = adapter(l.id);
    const sharing = l.from === s.nodeId && isSharedLogin(l.id);
    let login: Login = l;
    if (sharing) {
      const current = await read(s, l.id);
      if (typeof current === "string") {
        setLoginState(s, l.id, { error: `${current}; other machines keep the last shared login` });
        continue;
      }
      if (hash(current) !== hash(l)) s.put("login", l.id, current);
      login = current;
    }
    // Every other node applies a login that changed; the sharing node, only one agentgate owns there too (a held one)
    // once the tool changed it.
    if ((!sharing && loginState(s, l.id).hash !== hash(l)) || own.stale?.(login, s)) {
      try {
        await own.apply(login, s);
        if (!sharing) s.event(l.id, l.account, `signed in with the login shared from ${l.from}`);
      } catch (e) {
        setLoginState(s, l.id, { error: getErrorMessage(e) });
        continue;
      }
    }
    // Signed in is not the same as working: a shared Infisical session expires on every machine at once.
    setLoginState(s, l.id, { hash: hash(login), ...(await own.check?.(login, s.now())) });
  }
  for (const id of loginIds) adapter(id).tidy?.(s, s.get("login", id));
  publish(s);
}

/**
 * Refresh a held login (LOGIN_KINDS `held`) the way pool accounts and MCP logins are refreshed: only its holder does,
 * a while before it expires or when another machine asked for it, an always-on node takes the holder role from one
 * that sleeps, and a refresh token the provider refused marks it as needing a login (credentials.ts).
 */
async function refreshLogin(s: Store, id: HeldLoginId, pull: () => Promise<unknown>) {
  const l = s.get("login", id);
  if (!l || !isHeld(l) || l.needsLogin) return;
  const requested = s.get("refreshRequest", `login:${id}`)?.tokenHash === tokenHash(l);
  const valid = l.expiresAt === undefined || l.expiresAt > s.now();
  if (!canRefresh(s, l) && !(requested && l.holder === s.nodeId) && valid) return;
  const refresh = ADAPTERS[id].refresh;
  await refreshOwned(s, "login", id, (c) => refresh(c, s), pull, requested);
}

/** One minute's round of every held login, as tickMcp does for MCP logins. `pull` hears from the other machines. */
export async function tickLogins(s: Store, signal?: AbortSignal, pull?: () => Promise<unknown>) {
  for (const l of s.list("login")) {
    if (signal?.aborted) break;
    if (!isHeldLogin(l.id) || !isHeld(l) || l.needsLogin) continue;
    reclaimHolder(s, "login", l.id, l);
    await refreshLogin(s, l.id, pull ?? (() => syncAll(s))).catch(() => {});
  }
}

/**
 * Sign a login here in again in the browser, then share the fresh login with every machine. Its browser login answers
 * on this machine's loopback, so it has to run where the browser is: from the app on its own machine, or in a
 * `terminal` on any machine. Answers with what it signed in to: an Infisical profile, else the shared account.
 */
export async function signInLogin(s: Store, id: SignInLoginId, o: SignInOptions = {}) {
  const signedIn = await ADAPTERS[id].signIn(s, o);
  const [result] = await shareLogins(s, id);
  if (result?.skipped) throw new Error(result.skipped);
  return signedIn ?? result?.account ?? "";
}

/** Delete an Infisical CLI profile here, which also revokes its session with Infisical, then share the profiles left
 * with every machine; they take the shared CLI config, so the profile leaves them too. */
export async function removeInfisicalProfile(s: Store, profile: string) {
  await deleteInfisicalProfile(s, profile);
  const [result] = await shareLogins(s, "infisical");
  if (result?.skipped) throw new Error(result.skipped);
}

let signingIn: { promise: Promise<string | undefined>; what: string } | undefined;
/**
 * Starts signInLogin in the daemon and answers with the browser address once the tool prints it. The login waits for
 * the browser after the request ends, so `signal` (the daemon stopping) is what ends it early. One runs at a time, as a
 * tool's browser login answers on a fixed loopback port.
 */
export function startSignIn(s: Store, id: SignInLoginId, o: Omit<SignInOptions, "terminal" | "url"> = {}) {
  const name = LOGIN_KINDS[id].name;
  const what = o.profile ?? name;
  if (signingIn && signingIn.what !== what) {
    throw new Error(`a sign-in to ${signingIn.what} is still waiting for the browser; finish that first`);
  }
  if (signingIn) return signingIn.promise;
  const promise = new Promise<string | undefined>((resolve, reject) => {
    signInLogin(s, id, { ...o, url: resolve })
      .then(
        (signedIn) => {
          s.event(id, signedIn, `signed in to ${name} again and shared it with every machine`);
          resolve(undefined);
        },
        (e) => {
          s.event(id, s.get("login", id)?.account ?? "", `${name} sign-in failed: ${getErrorMessage(e)}`);
          reject(e);
        },
      )
      .finally(() => (signingIn = undefined));
  });
  signingIn = { promise, what };
  return promise;
}

/** Shared logins, whether this machine uses them, and the machines where they do not work. Never includes the secrets. */
export function listLogins(s: Store) {
  const logins = s.list("login");
  if (!logins.length) return [];
  const nodes = s.list("node");
  return logins.map((l) => {
    const local = loginState(s, l.id);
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
