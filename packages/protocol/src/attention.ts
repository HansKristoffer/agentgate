import {
  isProjectGroup,
  outdatedNodes,
  PROJECT_GROUP_PROTOCOL,
  type AccountState,
  type AccountStatus,
  type Status,
} from "./index.ts";
import { isSignInLogin, LOGIN_KINDS, type SignInLoginId } from "./logins.ts";

export type Page = "accounts" | "servers" | "skills" | "projects" | "nodes" | "t3";
/** `signIn`: signing in to this login again, from the daemon's own machine, fixes it. */
type Problem = { key: string; page: Page; title: string; detail?: string; signIn?: SignInLoginId };

/** The daemon's `state`, or for a daemon too old to send one, the derivation the app used before it did. */
export const accountState = (a: AccountStatus): AccountState =>
  a.state ??
  (a.waitingFor
    ? { kind: "waiting-for-holder", holder: a.waitingFor }
    : a.needsLogin || a.expired
      ? { kind: "needs-login" }
      : a.refreshError
        ? { kind: "refresh-failed" }
        : !a.account.enabled
          ? { kind: "disabled" }
          : a.exhausted
            ? { kind: "exhausted", until: a.exhaustedUntil }
            : { kind: "ready" });

/** What an account needs before it can serve sessions again, or undefined while it works. Overview and Accounts both
 * label accounts with it. */
export function accountProblem(a: AccountStatus) {
  if (!a.account.enabled) return "Disabled";
  const state = accountState(a);
  switch (state.kind) {
    case "waiting-for-holder":
      return `Waiting for ${state.holder}`;
    case "needs-login":
      return "Needs sign-in";
    case "refresh-failed":
      return "Refresh failed";
    case "disabled":
      return "Disabled";
    case "exhausted":
      return "Limit reached";
    case "cooling":
      return state.reason === "rate" ? "Rate limited" : "Backing off";
    case "refreshing":
    case "ready":
      return undefined;
  }
}

/** Older peers do not block editing. Name the ones where the assignments won't take effect yet. */
const skipsGroups = (n: Status["nodes"][number], node: string) =>
  n.id !== node && (n.protocol ?? 0) < PROJECT_GROUP_PROTOCOL;

export function groupSyncNotice({ nodes, node }: Pick<Status, "nodes" | "node">) {
  const older = nodes.filter((n) => skipsGroups(n, node));
  if (older.length)
    return `Project groups will take effect on ${older.map((n) => n.id).join(", ")} after you update Agentgate there.`;
  return undefined;
}

/** Everything the user has to fix by hand, each pointing at the page where they fix it. States that clear on their own
 * (a reached limit, an offline laptop, an expired login a machine refreshes by itself) or that the user chose (a
 * disabled account) are left out. */
export function problems(
  data: Pick<
    Status,
    | "accounts"
    | "localClaudeLogin"
    | "servers"
    | "skillHealth"
    | "skillConflicts"
    | "skillRepos"
    | "fileErrors"
    | "nodes"
    | "relay"
    | "logins"
    | "node"
    | "shellVars"
  > & { projects?: { id: string }[] },
): Problem[] {
  const list: Problem[] = [];
  if (data.localClaudeLogin?.state === "needs-login") {
    const who = data.localClaudeLogin.email ? `${data.localClaudeLogin.email}: ` : "";
    list.push({
      key: "claude-code:login",
      page: "accounts",
      title: "Sign in to Claude Code on this machine",
      detail: `${who}run agentgate accounts claude-code login, then start a new thread`,
    });
  }
  for (const a of data.accounts) {
    if (!a.account.enabled) continue;
    const { kind } = accountState(a);
    if (kind === "needs-login") {
      list.push({ key: `account:${a.account.id}`, page: "accounts", title: `Sign in to ${a.account.label} again` });
    } else if (kind === "refresh-failed") {
      list.push({
        key: `account:${a.account.id}`,
        page: "accounts",
        title: `${a.account.label} couldn't refresh its login`,
        detail: a.refreshError,
      });
    }
  }

  for (const s of data.servers) {
    const name = s.label ?? s.id;
    const key = `server:${s.id}`;
    if (s.needsLogin) {
      list.push({ key, page: "servers", title: `Sign in to ${name}` });
    } else if (s.available === false || s.refreshError) {
      list.push({ key, page: "servers", title: `${name} can't connect`, detail: s.refreshError });
    }
  }

  const skillErrors = data.skillHealth.errors.length + data.skillConflicts.length;
  if (skillErrors) {
    list.push({
      key: "skills",
      page: "skills",
      title: `${skillErrors} ${skillErrors === 1 ? "skill" : "skills"} couldn't be linked`,
      detail: [...data.skillHealth.errors.map((e) => e.path), ...data.skillConflicts].join(", "),
    });
  }

  for (const r of data.skillRepos.filter((r) => r.error)) {
    list.push({
      key: `repo:${r.url}`,
      page: "skills",
      title: `${r.url.replace("https://github.com/", "")} couldn't sync`,
      detail: r.error,
    });
  }

  for (const [project, error] of Object.entries(data.fileErrors)) {
    list.push({
      key: `files:${project}`,
      page: "projects",
      title: `Env files for ${project} aren't syncing`,
      detail: error,
    });
  }

  const outdated = outdatedNodes(data.nodes);
  const groupNotice = data.projects?.some((p) => isProjectGroup(p.id)) && groupSyncNotice(data);
  if (outdated.length || groupNotice) {
    const others = outdated.filter((n) => !skipsGroups(n, data.node)).map((n) => n.id);
    list.push({
      key: "outdated",
      page: "nodes",
      title: groupNotice
        ? "Update Agentgate to use project groups on every machine"
        : `${outdated.length} ${outdated.length === 1 ? "machine" : "machines"} on an older version`,
      detail: groupNotice
        ? groupNotice + (others.length ? ` Also on an older version · ${others.join(", ")}.` : "")
        : `${outdated.map((n) => n.id).join(", ")}. Paired machines work best on the same release.`,
    });
  }

  // A running service keeps the environment it started with: only a restart gives its agent sessions the variables.
  for (const service of data.shellVars?.setup.restart ?? []) {
    list.push({
      key: `restart:${service}`,
      page: "nodes",
      title: `${service} on ${data.node} started before the shell variables, so its agent sessions miss them`,
      detail: `Restart it: systemctl --user restart ${service}`,
    });
  }

  for (const n of data.nodes) {
    if (n.update?.state === "failed") {
      list.push({ key: `update:${n.id}`, page: "nodes", title: `Update failed on ${n.id}`, detail: n.update.error });
    } else if (n.online && n.syncError) {
      // An offline machine fails to sync until it is back, which is expected.
      list.push({ key: `sync:${n.id}`, page: "nodes", title: `${n.id} isn't syncing`, detail: n.syncError });
    }
  }

  // In place but not working, e.g. a shared Infisical session that expired on every machine at once.
  for (const l of data.logins.filter((l) => l.problems.length)) {
    const nodes = l.problems.map((p) => p.node).join(", ");
    const reasons = [...new Set(l.problems.map((p) => p.problem))];
    // One reason reads once; differing reasons are listed per machine.
    const why = reasons.length === 1 ? reasons[0] : l.problems.map((p) => `${p.node}: ${p.problem}`).join("; ");
    // Infisical names its profiles that need a sign-in here, rather than every profile's reason on every machine.
    const expired = l.profiles?.filter((p) => p.problem).map((p) => p.name) ?? [];
    list.push({
      key: `login:${l.id}`,
      page: "nodes",
      title: `The ${LOGIN_KINDS[l.id].name} login doesn't work on ${nodes}`,
      detail: expired.length
        ? `${expired.join(", ")} ${expired.length === 1 ? "needs" : "need"} a new sign-in`
        : `${l.account}: ${why}`,
      ...(isSignInLogin(l.id) && { signIn: l.id }),
    });
  }
  // Without it a machine neither shares nor receives T3 projects, and its threads can't be handed off. Machines that
  // have no T3 Code don't report (publishT3).
  const noT3 = data.nodes.filter((n) => n.t3 === false).map((n) => n.id);
  if (noT3.length) {
    list.push({
      key: "t3",
      page: "t3",
      title: `T3 Code isn't connected on ${noT3.join(", ")}`,
      detail: `Projects there don't sync with your other machines, and threads there can't be handed off. Connect it from T3 Code → Machines, or run agentgate t3 connect --node ${noT3.length === 1 ? noT3[0] : "<node>"}.`,
    });
  }
  const relay = data.relay?.pushError ?? data.relay?.pullError;
  if (relay) list.push({ key: "relay", page: "nodes", title: "The relay isn't syncing", detail: relay });

  return list;
}
