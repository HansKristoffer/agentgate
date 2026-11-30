import {
  isHeldLogin,
  LOGIN_KINDS,
  loginIds,
  sharedLoginIds,
  type LoginId,
  type HeldLoginId,
  type LoginRecord,
  type SignInLoginId,
} from "@agentgate/protocol";
import { canRefresh, isHeld, reclaimHolder, refreshOwned, tokenHash, type HeldLogin } from "./credentials.ts";
import { syncAll } from "./relay.ts";
import { getErrorMessage } from "hanzio";
import { nodesBelow, requireNodeProtocol, type Store } from "./store.ts";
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

/** The node protocol that understands `login` records (see NODE_PROTOCOL in remote.ts). */
export const LOGINS_PROTOCOL = 4;
export const ANTIGRAVITY_PROTOCOL = LOGIN_KINDS.antigravity.since;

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

const hash = (l: Login) => new Bun.CryptoHasher("sha256").update(JSON.stringify(l)).digest("hex");

/** This machine's login, or why it has none to share. */
async function read(s: Store, id: LoginId): Promise<LoginRecord | string> {
  const old = nodesBelow(s, LOGIN_KINDS[id].since);
  if (old.length) return `update agentgate on ${old.join(", ")} first`;
  const own = adapter(id).read;
  if (!own) throw new Error(`the ${LOGIN_KINDS[id].name} is entered, not shared`);
  return own(s);
}

/** Share this machine's logins with every node. Logins this machine does not use are skipped, never shared. */
export async function shareLogins(s: Store, only?: LoginId) {
  realHome("Sharing this machine's logins");
  requireNodeProtocol(s, LOGINS_PROTOCOL, "can't sync this login");
  if (only && !LOGIN_KINDS[only].shared) {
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
  requireNodeProtocol(s, LOGIN_KINDS["infisical-identity"].since, "can't sync this login");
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
  for (const l of s.list("login")) {
    const { error, problem } = loginState(s, l.id);
    if (error ?? problem) problems[l.id] = (error ?? problem)!;
  }
  const me = s.get("node", s.nodeId);
  const next = Object.keys(problems).length ? problems : undefined;
  if (me && JSON.stringify(me.loginProblems) !== JSON.stringify(next)) {
    s.put("node", s.nodeId, { ...me, loginProblems: next });
  }
}

/** One daemon round: the sharing node re-reads its logins, every other node signs in with any that changed. */
export async function syncLogins(s: Store) {
  for (const l of s.list("login")) {
    const own = adapter(l.id);
    if (l.from === s.nodeId && own.read) {
      const current = await read(s, l.id);
      if (typeof current === "string") {
        setLoginState(s, l.id, { error: `${current}; other machines keep the last shared login` });
        continue;
      }
      if (hash(current) !== hash(l)) s.put("login", l.id, current);
      // A login agentgate owns here too (a held one) is written back once the tool changed it.
      if (own.stale?.(current, s)) {
        try {
          await own.apply(current, s);
        } catch (e) {
          setLoginState(s, l.id, { error: getErrorMessage(e) });
          continue;
        }
      }
      setLoginState(s, l.id, { hash: hash(current), ...(await own.check?.(current, s.now())) });
      continue;
    }

    if (loginState(s, l.id).hash !== hash(l) || own.stale?.(l, s)) {
      try {
        await own.apply(l, s);
        s.log(l.id, l.account, "", 0, 0, `signed in with the login shared from ${l.from}`);
      } catch (e) {
        setLoginState(s, l.id, { error: getErrorMessage(e) });
        continue;
      }
    }
    // Signed in is not the same as working: a shared Infisical session expires on every machine at once.
    setLoginState(s, l.id, { hash: hash(l), ...(await own.check?.(l, s.now())) });
  }
  for (const id of loginIds) adapter(id).tidy?.(s, s.get("login", id));
  publish(s);
}

/**
 * Refresh a held login (LOGIN_KINDS `held`) the way pool accounts and MCP logins are refreshed: only its holder does,
 * a while before it expires or when another machine asked for it, an always-on node takes the holder role from one
 * that sleeps, and a refresh token the provider refused marks it as needing a login (credentials.ts).
 */
export async function refreshLogin(
  s: Store,
  id: HeldLoginId,
  force = false,
  pull: () => Promise<unknown> = () => syncAll(s),
) {
  const l = s.get("login", id);
  if (!l || !isHeld(l) || l.needsLogin) return;
  const requested = s.get("refreshRequest", `login:${id}`)?.tokenHash === tokenHash(l);
  const valid = l.expiresAt === undefined || l.expiresAt > s.now();
  if (!force && !canRefresh(s, l) && !(requested && l.holder === s.nodeId) && valid) return;
  const refresh = ADAPTERS[id].refresh;
  await refreshOwned(s, "login", id, (c) => refresh(c, s) as Promise<HeldLogin>, pull, force || requested);
}

/** One minute's round of every held login, as tickMcp does for MCP logins. `pull` hears from the other machines. */
export async function tickLogins(s: Store, signal?: AbortSignal, pull?: () => Promise<unknown>) {
  for (const l of s.list("login")) {
    if (signal?.aborted) break;
    if (!isHeldLogin(l.id) || !isHeld(l) || l.needsLogin) continue;
    reclaimHolder(s, "login", l.id, l);
    await refreshLogin(s, l.id, false, pull).catch(() => {});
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
export const signInInfisical = (s: Store, o: SignInOptions = {}) => signInLogin(s, "infisical", o);
export const signInGcloud = (s: Store, o: SignInOptions = {}) => signInLogin(s, "gcloud", o);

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
  const name = id === "infisical" ? "Infisical" : LOGIN_KINDS[id].name;
  const what = id === "infisical" ? (o.profile ?? name) : name;
  if (signingIn && signingIn.what !== what) {
    throw new Error(`a sign-in to ${signingIn.what} is still waiting for the browser; finish that first`);
  }
  if (signingIn) return signingIn.promise;
  const promise = new Promise<string | undefined>((resolve, reject) => {
    signInLogin(s, id, { ...o, url: resolve })
      .then(
        (signedIn) => {
          s.log(id, signedIn, "", 0, 0, `signed in to ${name} again and shared it with every machine`);
          resolve(undefined);
        },
        (e) => {
          s.log(id, s.get("login", id)?.account ?? "", "", 0, 0, `${name} sign-in failed: ${getErrorMessage(e)}`);
          reject(e);
        },
      )
      .finally(() => (signingIn = undefined));
  });
  signingIn = { promise, what };
  return promise;
}
export const startInfisicalSignIn = (s: Store, o: Omit<SignInOptions, "terminal" | "url"> = {}) =>
  startSignIn(s, "infisical", o);

/** Shared logins, whether this machine uses them, and the machines where they do not work. Never includes the secrets. */
export function listLogins(s: Store) {
  const logins = s.list("login");
  if (!logins.length) return [];
  const nodes = s.list("node");
  return logins.map((l) => {
    const local = loginState(s, l.id);
    const signedIn = !local.error && local.hash === hash(l);
    const problems = nodes.flatMap((n) =>
      n.loginProblems?.[l.id] ? [{ node: n.id, problem: n.loginProblems[l.id]! }] : [],
    );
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
    };
  });
}

/** Who a login signs in as. */
const shownAccount = (l: Login) => adapter(l.id).shownAccount?.(l) ?? l.account;
