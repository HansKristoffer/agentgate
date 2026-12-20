import { expect, test } from "bun:test";
import { accountStatusSchema, type AccountStatus } from "@agentgate/protocol";
import { accountProblem, problems } from "@agentgate/protocol/attention";
import { attentionLines } from "../src/cli/system.ts";

const account = (id: string, state: object) =>
  accountStatusSchema.parse({
    account: { id, provider: "claude", label: id },
    windows: [],
    active: false,
    exhausted: false,
    needsLogin: false,
    expired: false,
    ...state,
  });
const node = (id: string, online: boolean, state: object) => ({
  id,
  online,
  alwaysOn: false,
  lastSeen: 1,
  ...state,
});

test("a disabled account only asks for sign-in after being enabled again", () => {
  const a = account("work", {
    account: { id: "work", provider: "codex", label: "Work", enabled: false },
    state: { kind: "needs-login" },
  });
  expect(accountProblem(a)).toBe("Disabled");
  expect(accountProblem({ ...a, account: { ...a.account, enabled: true } })).toBe("Needs sign-in");
});

test("needs attention lists what the user must fix and leaves out what clears on its own", () => {
  const found = problems({
    node: "laptop",
    accounts: [
      account("signed-out", { needsLogin: true }),
      account("expired-here", { expired: true }),
      // Another machine holds this login and refreshes it, a reached limit resets, and disabling was a choice.
      account("other-holder", { expired: true, waitingFor: "server" }),
      account("full", { exhausted: true }),
      account("off", { account: { id: "off", provider: "claude", label: "off", enabled: false } }),
      account("paused", {
        account: { id: "paused", provider: "claude", label: "paused", enabled: false },
        needsLogin: true,
      }),
    ],
    servers: [
      {
        id: "posthog",
        label: "PostHog",
        template: "posthog",
        transport: "http",
        mode: "shared",
        endpoint: "",
        loggedIn: false,
        needsLogin: true,
        available: false,
      },
    ],
    skillHealth: { errors: [] },
    skillConflicts: [],
    skillRepos: [],
    fileErrors: {},
    nodes: [
      node("laptop", true, { version: "1.2.0" }),
      node("server", true, { version: "1.1.0", update: { state: "failed", error: "disk full", since: 1 } }),
      // Offline machines fail to sync until they are back.
      node("asleep", false, { version: "1.2.0", syncError: "unreachable" }),
    ],
    // A shared session expires on every machine at once; one row names them all, and signing in again fixes it.
    logins: [
      { id: "github", account: "octocat", from: "laptop", signedIn: true, problems: [], waiting: [] },
      {
        id: "infisical",
        account: "me@example.com",
        from: "laptop",
        signedIn: true,
        problems: [
          { node: "laptop", problem: "the Infisical session expired on 2026-10-27" },
          { node: "server", problem: "the Infisical session expired on 2026-10-27" },
        ],
        waiting: [],
      },
    ],
  });
  expect(found.map((p) => [p.page, p.title])).toEqual([
    ["accounts", "Sign in to signed-out again"],
    ["accounts", "Sign in to expired-here again"],
    ["servers", "Sign in to PostHog"],
    ["nodes", "1 machine on an older version"],
    ["nodes", "Update failed on server"],
    ["nodes", "The Infisical login doesn't work on laptop, server"],
  ]);
  expect(found.at(-1)).toMatchObject({
    detail: "me@example.com: the Infisical session expired on 2026-10-27",
    signIn: "infisical",
  });
});

test("status names machines that skip project groups only when a group exists, including offline peers", () => {
  const status = {
    node: "laptop",
    accounts: [],
    servers: [],
    skillHealth: { errors: [] },
    skillConflicts: [],
    skillRepos: [],
    fileErrors: {},
    logins: [],
    nodes: [
      node("laptop", true, { protocol: 19, version: "0.56.4" }),
      node("server", false, { protocol: 18, version: "0.55.0" }),
      node("another", true, { protocol: 19, version: "0.56.0" }),
    ],
  };
  expect(problems(status)[0]?.title).toBe("2 machines on an older version");
  const grouped = { ...status, projects: [{ id: "group:work" }] };
  const issues = problems(grouped);
  expect(issues).toHaveLength(1);
  expect(issues[0]?.detail).toContain("on server after you update");
  expect(issues[0]?.detail).toContain("Also on an older version · another");
  expect(attentionLines(grouped).join(" ")).toContain("Project groups");
  expect(problems({ ...grouped, nodes: status.nodes.slice(0, 1) })).toEqual([]);
  expect(problems({ ...grouped, nodes: [status.nodes[0]!, node("unknown", false, {})] })[0]?.detail).toContain(
    "on unknown after you update",
  );
});

test("the daemon's state decides, so a login this machine refreshes asks for no sign-in", () => {
  const found = (accounts: AccountStatus[]) =>
    problems({
      node: "laptop",
      accounts,
      servers: [],
      skillHealth: { errors: [] },
      skillConflicts: [],
      skillRepos: [],
      fileErrors: {},
      nodes: [],
      logins: [],
    }).map((p) => p.title);
  expect(found([account("expired-here", { expired: true, state: { kind: "refreshing" } })])).toEqual([]);
  // A kind from a newer daemon reads as absent, so the flags decide as they did before `state`.
  expect(found([account("newer", { expired: true, state: { kind: "hibernating" } })])).toEqual([
    "Sign in to newer again",
  ]);
});

test("machines whose T3 Code isn't connected are named once, and machines without T3 Code are left out", () => {
  const found = problems({
    node: "laptop",
    accounts: [],
    servers: [],
    skillHealth: { errors: [] },
    skillConflicts: [],
    skillRepos: [],
    fileErrors: {},
    nodes: [
      node("laptop", true, { t3: false }),
      node("server", true, { t3: true }),
      // Its pairing doesn't come back while it sleeps.
      node("asleep", false, { t3: false }),
      // No T3 Code there, or a daemon too old to say.
      node("headless", true, {}),
    ],
    logins: [],
  });
  expect(found).toEqual([
    {
      key: "t3",
      page: "t3",
      title: "T3 Code isn't connected on laptop, asleep",
      detail:
        "Projects there don't sync with your other machines, and threads there can't be handed off. Connect it from T3 Code → Machines, or run agentgate t3 connect --node <node>.",
    },
  ]);
});

test("an Infisical login with profiles names the profiles that need a sign-in", () => {
  const why = "work: the Infisical session expired on 2026-10-27; acme: Infisical rejected the session; it was revoked";
  const [found] = problems({
    node: "laptop",
    accounts: [],
    servers: [],
    skillHealth: { errors: [] },
    skillConflicts: [],
    skillRepos: [],
    fileErrors: {},
    nodes: [],
    logins: [
      {
        id: "infisical",
        account: "me@example.com",
        profiles: [
          { name: "me", email: "me@example.com" },
          { name: "work", problem: "the Infisical session expired on 2026-10-27" },
          { name: "acme", problem: "Infisical rejected the session; it was revoked" },
        ],
        from: "laptop",
        signedIn: true,
        problems: [
          { node: "laptop", problem: why },
          { node: "server", problem: why },
        ],
        waiting: [],
      },
    ],
  });
  expect(found).toMatchObject({ detail: "work, acme need a new sign-in", signIn: "infisical" });
});

test("agentgate status prints each problem on one line, and nothing when all is well", () => {
  const status = {
    node: "laptop",
    accounts: [account("work", { refreshError: "invalid_grant" })],
    servers: [],
    skillHealth: { errors: [] },
    skillConflicts: [],
    skillRepos: [],
    fileErrors: {},
    nodes: [node("laptop", true, { version: "1.2.0" })],
    logins: [],
  };
  expect(attentionLines(status)).toEqual(["", "needs attention", "  work couldn't refresh its login: invalid_grant"]);
  expect(attentionLines({ ...status, accounts: [account("work", {})] })).toEqual([]);
  expect(
    attentionLines({
      ...status,
      accounts: [account("work", {})],
      localClaudeLogin: { email: "me@example.com", state: "needs-login" },
    }),
  ).toEqual([
    "",
    "needs attention",
    "  Sign in to Claude Code on this machine: me@example.com: run agentgate accounts claude-code login, then start a new thread",
  ]);
  expect(
    attentionLines({ ...status, accounts: [account("work", {})], localClaudeLogin: { state: "signing-in" } }),
  ).toEqual([]);
});
