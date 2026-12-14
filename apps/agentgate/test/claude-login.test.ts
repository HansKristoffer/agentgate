import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE, importFrom } from "../src/llm/claude.ts";
import { Store } from "../src/store.ts";

const person = "471a6875-0000-4000-8000-000000000000";
const own = "aaaaaaaa-0000-4000-8000-000000000000";
const team = "bbbbbbbb-0000-4000-8000-000000000000";
const api = CLAUDE.api;
afterEach(() => {
  CLAUDE.api = api;
});

/** A Claude Code config dir signed in to `org` as `person`. */
function login(org: string, orgName: string, token: string) {
  const dir = mkdtempSync(join(tmpdir(), "agentgate-claude-"));
  writeFileSync(
    join(dir, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: `r-${token}`, expiresAt: 1 } }),
  );
  writeFileSync(
    join(dir, ".claude.json"),
    JSON.stringify({
      oauthAccount: {
        accountUuid: person,
        emailAddress: "rw@example.com",
        organizationUuid: org,
        organizationName: orgName,
      },
    }),
  );
  return dir;
}

test("one person's individual and organization logins are separate pool accounts", async () => {
  const s = new Store(":memory:");
  const mine = await importFrom(s, login(own, "Personal", "a"));
  const work = await importFrom(s, login(team, "Kanpla", "b"));
  expect(mine).not.toBe(work);
  expect(s.get("credential", mine)?.accessToken).toBe("a");
  expect(s.get("credential", work)?.accessToken).toBe("b");
  expect(s.get("account", work)?.label).toBe("rw@example.com (Kanpla)");
  // Signing in to the organization again replaces only that login.
  expect(await importFrom(s, login(team, "Kanpla", "c"))).toBe(work);
  expect(s.get("credential", mine)?.accessToken).toBe("a");
  s.close();
});

test("an account saved before organizations were recorded keeps its id for its own organization only", async () => {
  const s = new Store(":memory:");
  const legacy = "claude-471a6875";
  const server = Bun.serve({
    port: 0,
    fetch: (req) =>
      req.headers.get("authorization") === "Bearer old"
        ? Response.json({ account: { uuid: person }, organization: { uuid: own } })
        : new Response("no", { status: 401 }),
  });
  CLAUDE.api = server.url.origin;
  try {
    s.put("account", legacy, { id: legacy, provider: "claude", enabled: true, priority: 0, label: "Individual" });
    s.put("credential", legacy, {
      accountId: legacy,
      accessToken: "old",
      refreshToken: "r-old",
      expiresAt: 1,
      accountUuid: person,
      holder: s.nodeId,
    });
    const work = await importFrom(s, login(team, "Kanpla", "b"));
    expect(work).not.toBe(legacy);
    expect(s.get("credential", legacy)?.accessToken).toBe("old");
    expect(await importFrom(s, login(own, "Personal", "a"))).toBe(legacy);
    expect(s.get("account", legacy)?.label).toBe("Individual");

    // A signed-out legacy login whose organization cannot be read is signed in again, not duplicated.
    s.put("credential", legacy, {
      ...s.get("credential", legacy)!,
      accessToken: "dead",
      organizationUuid: undefined,
      needsLogin: true,
    });
    expect(await importFrom(s, login(own, "Personal", "d"))).toBe(legacy);
    expect(s.list("account").length).toBe(2);
  } finally {
    server.stop(true);
    s.close();
  }
});
