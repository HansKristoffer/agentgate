import { revision } from "../src/configuration.ts";
import { afterAll, afterEach, expect, test } from "bun:test";
import { API_VERSION, changesSchema, statusSchema, type Status } from "@agentgate/protocol";
import { app, makeCtx, type Listener } from "../src/daemon.ts";
import { fromPreset, newInstance, preset } from "../src/mcp/templates.ts";
import { route } from "../src/llm/routing.ts";
import { writeSkillMd } from "../src/skills.ts";
import { exportBackup, Store } from "../src/store.ts";
import { Telemetry } from "../src/llm/telemetry.ts";
import { CheckoutFiles, readStore } from "../src/checkout-files.ts";
import { repos, tmp, removeTmp } from "./fixtures/git.ts";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { startLagProbe } from "../src/lag.ts";
import { join } from "node:path";
import { host as claudeLocalHost } from "../src/claude-local.ts";

afterAll(removeTmp);

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((fn) => fn()));
});
function fixture(options: Parameters<typeof makeCtx>[1] = {}) {
  const s = new Store(":memory:");
  s.setLocal("node", "test");
  s.setLocal("adminToken", "admin-secret");
  const ctx = makeCtx(s, options);
  const handler = app(ctx);

  cleanup.push(async () => {
    ctx.abort.abort();
    await Promise.allSettled([...ctx.pending]);
    ctx.skills.close();
    ctx.imports.close();
    await ctx.imports.drain();
    await ctx.gateway.close();
    s.close();
  });
  const call = (
    path: string,
    method = "GET",
    body?: unknown,
    listener: Listener = "loopback",
    headers: Record<string, string> = {},
  ) =>
    handler.fetch(
      new Request(`http://127.0.0.1:7878${path}`, {
        method,
        headers: {
          host: "127.0.0.1:7878",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { listener },
    );
  return { s, call, handler, ctx };
}

function localClaude() {
  const home = tmp();
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "me@example.com" } }));
  const original = { ...claudeLocalHost };
  claudeLocalHost.home = home;
  claudeLocalHost.keychain = async () => undefined;
  cleanup.push(async () => {
    Object.assign(claudeLocalHost, original);
  });
  return (value: object) =>
    writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: value }));
}

test("status reports a failed local Claude Code login separately from the healthy pool account", async () => {
  const { s, call } = fixture();
  const write = localClaude();
  let now = s.now();
  s.now = () => now;
  write({
    accessToken: "native-secret",
    refreshToken: "native-refresh",
    expiresAt: 0,
    refreshTokenExpiresAt: now - 1,
    loginEnded: "lineage_expired",
  });
  s.put("account", "a", { id: "a", provider: "claude", label: "me@example.com", email: "me@example.com" });
  const credential = s.put("credential", "a", {
    accountId: "a",
    accessToken: "pool-secret",
    refreshToken: "pool-refresh",
    expiresAt: s.now() + 3600000,
    holder: s.nodeId,
  });
  const text = await (await call("/api/status")).text();
  const status = statusSchema.parse(JSON.parse(text));
  expect(status.localClaudeLogin).toEqual({ email: "me@example.com", state: "needs-login" });
  expect(status.accounts[0]).toMatchObject({ needsLogin: false, state: { kind: "ready" } });
  expect(s.get("credential", "a")).toEqual(credential);
  expect(text).not.toMatch(/native-secret|native-refresh|pool-secret|pool-refresh|lineage_expired/);
  // Expired access alone is refreshable. Older Claude Code versions have no refresh expiry at all.
  for (const oauth of [
    { expiresAt: 0, refreshToken: "refreshable", refreshTokenExpiresAt: now + 3600000 },
    { expiresAt: 0, refreshToken: "refreshable" },
  ]) {
    write(oauth);
    now += 30_000;
    expect(statusSchema.parse(await (await call("/api/status")).json()).localClaudeLogin).toBeUndefined();
  }
  // A terminal marker also counts before the refresh expiry; expiry alone counts without that marker.
  for (const oauth of [
    { loginEnded: "revoked", refreshTokenExpiresAt: now + 3600000 },
    { refreshTokenExpiresAt: now - 1 },
  ]) {
    write(oauth);
    now += 30_000;
    expect(statusSchema.parse(await (await call("/api/status")).json()).localClaudeLogin?.state).toBe("needs-login");
  }
  if (process.platform === "darwin") {
    rmSync(join(claudeLocalHost.home, ".claude", ".credentials.json"));
    claudeLocalHost.keychain = async (service) =>
      service === "Claude Code-credentials"
        ? JSON.stringify({ claudeAiOauth: { loginEnded: "lineage_expired" } })
        : undefined;
    now += 30_000;
    expect(statusSchema.parse(await (await call("/api/status")).json()).localClaudeLogin?.state).toBe("needs-login");
    claudeLocalHost.keychain = async () => {
      throw new Error("locked keychain: native-secret");
    };
    now += 30_000;
    expect(statusSchema.parse(await (await call("/api/status")).json()).localClaudeLogin).toBeUndefined();
  }
});

test("local Claude browser sign-in is shared by clicks, repairs only the primary login, and clears its warning", async () => {
  const { s, call, ctx } = fixture();
  const write = localClaude();
  write({ loginEnded: "lineage_expired" });
  await call("/api/status");
  const bin = join(claudeLocalHost.home, ".local/bin");
  mkdirSync(bin, { recursive: true });
  const executable = join(bin, "claude");
  writeFileSync(
    executable,
    `#!${process.execPath}
import { watch, existsSync, writeFileSync, appendFileSync } from 'node:fs';
const home = process.env.HOME;
appendFileSync(home + '/launches', JSON.stringify({ args: process.argv.slice(2), configOverride: !!process.env.CLAUDE_CONFIG_DIR }) + '\\n');
const finish = () => {
  writeFileSync(home + '/.claude/.credentials.json', JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 3600000 } }));
  process.exit(0);
};
const watcher = watch(home, () => {
  if (!existsSync(home + '/finish')) return;
  finish();
});
process.stdin.on('data', (chunk) => { if (chunk.toString().trim() === 'code#test') finish(); else process.exit(1); });
process.stdout.write('https://claude.ai/oauth/authorize?state=test\\n');
`,
  );
  chmodSync(executable, 0o700);
  const previousConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = "/an/isolated/session";
  cleanup.push(async () => {
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousConfig;
  });
  const path = "/api/ops/accounts%20claude-code%20login";
  for (let i = 0; i < 2; i++) {
    const response = await call(path, "POST", {});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ url: "https://claude.ai/oauth/authorize?state=test" });
  }
  expect(
    readFileSync(join(claudeLocalHost.home, "launches"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toEqual([{ args: ["auth", "login", "--claudeai"], configOverride: false }]);
  expect(statusSchema.parse(await (await call("/api/status")).json()).localClaudeLogin?.state).toBe("signing-in");
  writeFileSync(join(claudeLocalHost.home, "finish"), "");
  await Promise.all([...ctx.pending]);
  expect(statusSchema.parse(await (await call("/api/status")).json()).localClaudeLogin).toBeUndefined();
  expect(s.list("credential")).toEqual([]);
  expect(s.changePage(0).records.some((r) => r.kind === "credential")).toBe(false);
  // Some browser flows show a fallback code rather than completing the localhost callback.
  rmSync(join(claudeLocalHost.home, "finish"));
  write({ loginEnded: "lineage_expired" });
  expect((await call(path, "POST", {})).status).toBe(200);
  expect((await call("/api/ops/accounts%20claude-code%20finish", "POST", { code: "code#test" })).status).toBe(200);
  const final = await (await call("/api/status")).text();
  expect(statusSchema.parse(JSON.parse(final)).localClaudeLogin).toBeUndefined();
  expect(final).not.toContain("code#test");
});

test("local Claude sign-in refuses remote calls, stops on cancellation or shutdown, and hides child errors", async () => {
  const { call, ctx } = fixture();
  const write = localClaude();
  write({ loginEnded: "lineage_expired" });
  await call("/api/status");
  let launches = 0;
  let aborted = 0;
  claudeLocalHost.signIn = async (signal, url) => {
    launches++;
    url("https://claude.ai/oauth/authorize?state=test");
    await new Promise<void>((resolve) =>
      signal.addEventListener(
        "abort",
        () => {
          aborted++;
          resolve();
        },
        { once: true },
      ),
    );
    throw new Error("provider error containing native-secret");
  };
  const path = (action: string) => `/api/ops/accounts%20claude-code%20${action}`;
  for (const action of ["login", "cancel", "finish"])
    expect(
      (
        await call(path(action), "POST", action === "finish" ? { code: "code#test" } : {}, "tailnet", {
          authorization: "Bearer admin-secret",
        })
      ).status,
    ).toBe(403);
  expect(launches).toBe(0);
  expect((await call(path("login"), "POST", {})).status).toBe(200);
  expect((await call(path("cancel"), "POST", {})).status).toBe(200);
  expect(aborted).toBe(1);
  expect((await call(path("login"), "POST", {})).status).toBe(200);
  ctx.abort.abort();
  await Promise.all([...ctx.pending]);
  expect(aborted).toBe(2);
  const text = await (await call("/api/status")).text();
  expect(text).not.toContain("native-secret");
  expect(statusSchema.parse(JSON.parse(text)).localClaudeLogin?.state).toBe("needs-login");
});

test("proxy management returns validated capabilities, revision-safe patches, and filtered diagnostics", async () => {
  const { s, call } = fixture();
  s.put("account", "a", { id: "a", provider: "claude", label: "a", priority: 4 });
  s.put("credential", "a", {
    accountId: "a",
    accessToken: "private-token",
    refreshToken: "private-refresh",
    holder: "test",
    expiresAt: s.now() + 3600000,
  });
  const probe = startLagProbe();
  cleanup.push(async () => probe.stop());
  const initial = (await (await call("/api/status")).json()) as Status;
  expect(statusSchema.safeParse(initial).success).toBe(true);
  expect(initial.daemon?.lag).toEqual({ worstMs: 0, p99Ms: 0 });
  expect(initial.daemon?.providers.claude).toEqual({ quota: true, models: true, session: true, probe: true });
  expect(initial.daemon?.providers.codex).toEqual(initial.daemon?.providers.claude);
  expect(initial.daemon?.providers.cursor).toEqual(initial.daemon?.providers.claude);
  const savedResponse = await call("/api/settings", "PATCH", {
    revision: initial.settingsRevision,
    patch: { strategy: "priority", retryLimit: 0 },
  });
  expect(savedResponse.status).toBe(200);
  const saved = (await savedResponse.json()) as { strategy: string; retryLimit: number; revision: string };
  expect(saved).toMatchObject({ strategy: "priority", retryLimit: 0, revision: revision(s, "setting", "settings") });
  expect(s.get("setting", "settings")).not.toHaveProperty("revision");
  expect(
    (await call("/api/settings", "PATCH", { revision: initial.settingsRevision, patch: { threshold: 50 } })).status,
  ).toBe(409);
  const accountRevision = revision(s, "account", "a");
  expect(
    (
      await call("/api/ops/accounts%20policy", "POST", {
        id: "a",
        revision: accountRevision,
        policy: { retryLimit: 0, excludeModels: ["opus"] },
      })
    ).status,
  ).toBe(200);
  expect(s.get("account", "a")).toMatchObject({ label: "a", priority: 4, enabled: true });
  expect(
    (await call("/api/ops/accounts%20rename", "POST", { id: "a", revision: accountRevision, label: "stale" })).status,
  ).toBe(409);
  expect((await call("/api/proxy/route?provider=claude&model=opus")).status).toBe(200);
  const t = new Telemetry(s, "claude");
  t.models("sonnet", "sonnet");
  t.attempt("a", "priority");
  t.headers(200);
  t.finish("success");
  const page = (await (await call("/api/requests?provider=claude&outcome=success&search=sonnet&limit=1")).json()) as {
    requests: { id: string }[];
  };
  expect(page.requests.map((r) => r.id)).toEqual([t.request.id]);
  const detail = await (await call(`/api/requests/${t.request.id}`)).json();
  expect(JSON.stringify(detail)).not.toContain("private-token");
  expect((await call("/api/requests?limit=1000")).status).toBe(400);
  expect((await call("/api/requests/missing")).status).toBe(404);
  expect((await call("/api/accounts/a/verify", "POST", { probe: true })).status).toBe(400);
  const batch = (await (
    await call("/api/accounts/batch", "POST", { ids: ["a", "missing"], action: "disable" })
  ).json()) as { ok: boolean }[];
  expect(batch.map((r) => r.ok)).toEqual([true, false]);
});

test("proxy management retains authentication and browser-origin guards", async () => {
  const { call } = fixture();
  for (const path of ["/api/requests", "/api/proxy/route?provider=claude"]) {
    expect((await call(path, "GET", undefined, "tailnet")).status).toBe(401);
    expect((await call(path, "GET", undefined, "tailnet", { authorization: "Bearer admin-secret" })).status).toBe(200);
    expect((await call(path, "GET", undefined, "loopback", { origin: "https://example.com" })).status).toBe(403);
  }
  expect(
    (
      await call("/api/accounts/batch", "POST", { ids: ["a"], action: "disable" }, "loopback", {
        origin: "https://example.com",
      })
    ).status,
  ).toBe(403);
});

test("cancelled native OAuth attempts cannot finish later", async () => {
  const { call } = fixture();
  const login = (await (await call("/api/ops/accounts%20login%20start", "POST", { provider: "claude" })).json()) as {
    state: string;
  };
  expect((await call("/api/ops/accounts%20login%20cancel", "POST", { state: login.state })).status).toBe(200);
  expect(
    (await call("/api/ops/accounts%20login%20finish", "POST", { state: login.state, code: "unused" })).status,
  ).toBe(400);
});

test("subscription selection switches each provider independently and keeps quota fallback", async () => {
  const { s, call } = fixture();
  for (const provider of ["claude", "codex"] as const) {
    for (const label of ["personal", "work"]) {
      const id = `${provider}-${label}`;
      s.put("account", id, { id, provider, label });
      s.put("credential", id, {
        accountId: id,
        accessToken: id,
        refreshToken: id,
        expiresAt: s.now() + 3600000,
        holder: "test",
      });
    }
    s.setLocal(`active:${provider}`, `${provider}-personal`);
    expect((await call("/api/ops/accounts%20pin", "POST", { id: `${provider}-work` })).status).toBe(200);
    expect(route(s, provider).account).toBe(`${provider}-work`);
  }
  // Switching Claude leaves the Codex preference intact and replaces the old pin.
  expect((await call("/api/ops/accounts%20pin", "POST", { id: "claude-personal" })).status).toBe(200);
  expect(s.get("account", "claude-work")?.pinned).toBe(false);
  expect(route(s, "codex").account).toBe("codex-work");
  // A selected subscription at its limit falls back without clearing the preference.
  s.put("usage", "codex-work", {
    accountId: "codex-work",
    windows: [],
    status: "exhausted",
    exhaustedUntil: s.now() + 60000,
    observedAt: s.now(),
    observedBy: "test",
  });
  expect(route(s, "codex").account).toBe("codex-personal");
  expect(s.get("account", "codex-work")?.pinned).toBe(true);
  // Automatic selection clears the pin and respects the account used most recently.
  s.setLocal("active:claude", "claude-work");
  expect((await call("/api/ops/accounts%20unpin", "POST", { id: "claude-personal" })).status).toBe(200);
  expect(route(s, "claude").account).toBe("claude-work");
  const status = (await (await call("/api/status")).json()) as Status;
  expect(status.accounts.filter((a) => a.account.pinned).map((a) => a.account.id)).toEqual(["codex-work"]);
});

test("web pages, assets, and cookie login are removed", async () => {
  const { call } = fixture();
  for (const path of ["/", "/accounts", "/servers", "/projects", "/nodes", "/settings", "/login", "/style.css"])
    expect((await call(path)).status).toBe(404);
  expect((await call("/login", "POST", { token: "admin-secret" })).status).toBe(404);
  expect(
    (
      await call("/api/status", "GET", undefined, "tailnet", {
        cookie: "agentgate_admin=admin-secret",
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await call("/api/status", "GET", undefined, "tailnet", {
        authorization: "Bearer wrong",
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await call("/api/status", "GET", undefined, "tailnet", {
        authorization: "Bearer admin-secret",
      })
    ).status,
  ).toBe(200);
});

test("browser-origin reads, JSON writes and preflights are rejected before any side effects", async () => {
  const { s, call } = fixture();
  for (const listener of ["loopback", "tailnet"] as const) {
    const browserHeaders: Record<string, string>[] = [
      { origin: "http://127.0.0.1:7878" },
      { origin: "https://evil.test" },
      { "sec-fetch-site": "same-origin" },
    ];
    for (const headers of browserHeaders) {
      const extra = { ...headers, authorization: "Bearer admin-secret" };
      expect((await call("/api/status", "GET", undefined, listener, extra)).status).toBe(403);
      expect(
        (await call("/api/ops/mcp%20add", "POST", { name: "evil", command: "touch /tmp/evil" }, listener, extra))
          .status,
      ).toBe(403);
    }
    const preflight = await call("/api/ops/mcp%20add", "OPTIONS", undefined, listener, { origin: "https://evil.test" });
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
  }
  expect(s.list("mcp")).toEqual([]);
});

test("status contains native data and omits provider, peer and MCP secrets", async () => {
  const { s, call } = fixture();
  s.put("account", "a", { id: "a", provider: "claude", label: "Work" });
  s.put("credential", "a", {
    accountId: "a",
    accessToken: "access-secret",
    refreshToken: "refresh-secret",
    expiresAt: Date.now() + 3600000,
    holder: "test",
  });
  s.put("mcp", "server", {
    ...newInstance({
      id: "server",
      url: "https://user:password@example.com/mcp?key=url-secret",
    }),
    headers: { Authorization: "header-secret" },
    env: { API_KEY: "env-secret" },
  });
  s.put("node", "test", { id: "test" });
  const response = await call("/api/status");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const text = await response.text();
  const status = JSON.parse(text) as Status;
  expect(status.apiVersion).toBe(API_VERSION);
  expect(statusSchema.safeParse(status).success).toBe(true);
  expect(status.servers[0]?.endpoint).toBe("https://example.com/mcp");
  expect(status.accounts[0]?.account.label).toBe("Work");
  expect(status.nodes[0]?.online).toBe(true);
  expect(status).not.toHaveProperty("html");
  for (const secret of [
    "admin-secret",
    "access-secret",
    "refresh-secret",
    "password",
    "url-secret",
    "header-secret",
    "env-secret",
  ])
    expect(text).not.toContain(secret);
});

test("native operations validate JSON and update accounts, projects and server references together", async () => {
  const { s, call } = fixture();
  for (const id of ["a", "b"]) s.put("account", id, { id, label: id, provider: "codex" });
  expect((await call("/api/ops/accounts%20pin", "POST", { id: "a" })).status).toBe(200);
  expect((await call("/api/ops/accounts%20pin", "POST", { id: "b" })).status).toBe(200);
  expect(s.get("account", "a")?.pinned).toBe(false);
  expect((await call("/api/ops/accounts%20pin", "POST", { id: "b", provider: "claude" })).status).toBe(400);
  expect(s.get("account", "b")?.provider).toBe("codex");
  expect((await call("/api/ops/mcp%20add", "POST", { name: "fs", target: "filesystem" })).status).toBe(200);
  expect(
    (
      await call("/api/ops/project%20set", "POST", {
        id: "owner/repo",
        mcp: { files: "fs" },
        inheritDefaults: false,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await call("/api/ops/project%20set", "POST", {
        id: "other/repo",
        mcp: { invalid: "missing" },
      })
    ).status,
  ).toBe(400);
  expect(s.get("project", "other/repo")).toBeUndefined();
  expect((await call("/api/ops/mcp%20rename", "POST", { id: "fs", to: "files" })).status).toBe(200);
  expect(s.get("project", "owner/repo")?.mcp).toEqual({ files: "files" });
  expect((await call("/api/ops/mcp%20rm", "POST", { id: "files" })).status).toBe(200);
  expect(s.get("project", "owner/repo")?.mcp).toEqual({});
});

test("local backup round trips and remote clients cannot export secrets, restore or import local logins", async () => {
  const { s, call } = fixture();
  s.put("account", "a", { id: "a", provider: "claude", label: "a" });
  s.put("credential", "a", {
    accountId: "a",
    accessToken: "access-secret",
    refreshToken: "refresh-secret",
    expiresAt: Date.now() + 3600000,
    holder: "test",
  });
  expect(await (await call("/api/backup")).text()).not.toContain("access-secret");
  const backup = await (await call("/api/backup?secrets=true")).json();
  s.del("account", "a");
  s.del("credential", "a");
  expect((await call("/api/backup", "POST", backup)).status).toBe(200);
  expect(s.get("credential", "a")?.accessToken).toBe("access-secret");
  const invalid = exportBackup(s);
  invalid.records.push({
    ...invalid.records[0]!,
    kind: "account",
    data: { provider: "unsupported" },
  });
  const seq = s.seq();
  expect((await call("/api/backup", "POST", invalid)).status).toBe(400);
  expect(s.seq()).toBe(seq);
  for (const [path, method, body] of [
    ["/api/backup?secrets=true", "GET", undefined],
    ["/api/backup", "POST", backup],
    ["/api/ops/import", "POST", { provider: "claude", dir: "~/.claude" }],
  ] as const) {
    expect(
      (
        await call(path, method, body, "tailnet", {
          authorization: "Bearer admin-secret",
        })
      ).status,
    ).toBe(403);
  }
});

test("malformed JSON and form submissions get clear errors without changing settings", async () => {
  const { s, handler } = fixture();
  for (const [body, type, code] of [
    ["{", "application/json", 400],
    ["threshold=10", "application/x-www-form-urlencoded", 415],
  ] as const) {
    const response = await handler.fetch(
      new Request("http://127.0.0.1:7878/api/settings", {
        method: "PATCH",
        body,
        headers: { host: "127.0.0.1:7878", "content-type": type },
      }),
      { listener: "loopback" },
    );
    expect(response.status).toBe(code);
    expect(((await response.json()) as { error: string }).error).toBeTruthy();
  }
  expect(s.get("setting", "settings")).toBeUndefined();
});

test("Claude Desktop endpoints are local only", async () => {
  const { host } = await import("../src/desktop.ts");
  const installed = host.installed;
  host.installed = () => false; // never read this Mac's real Claude Desktop
  cleanup.push(async () => {
    host.installed = installed;
  });
  const { call } = fixture();
  const remote = { authorization: "Bearer admin-secret" };
  for (const [path, method, body] of [
    ["/api/desktop", "GET"],
    ["/api/desktop/use", "POST", { accountUuid: "x" }],
    ["/api/desktop/gateway", "POST", { on: true }],
    ["/api/desktop/add", "POST", {}],
  ] as const)
    expect((await call(path, method, body, "tailnet", remote)).status).toBe(403);
  const local = await call("/api/desktop");
  expect(local.status).toBe(200);
  expect(await local.json()).toHaveProperty("mode");
  expect((await call("/api/desktop/use", "POST", { accountUuid: "nobody" })).status).toBe(400);
});

test("signed-in Claude Code and Codex logins are detected by identity only, and pre-selected at sign-in", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const claude = await import("../src/llm/claude.ts");
  const codex = await import("../src/llm/codex.ts");
  const dir = mkdtempSync(join((await import("node:os")).tmpdir(), "agentgate-detect-"));
  writeFileSync(
    join(dir, ".claude.json"),
    JSON.stringify({ oauthAccount: { emailAddress: "a@b.dk", organizationType: "claude_max" } }),
  );
  const claims = Buffer.from(
    JSON.stringify({ email: "c@d.dk", "https://api.openai.com/auth": { chatgpt_plan_type: "pro" } }),
  ).toString("base64url");
  writeFileSync(
    join(dir, "auth.json"),
    JSON.stringify({ tokens: { id_token: `x.${claims}.y`, refresh_token: "secret" } }),
  );
  expect(claude.detect(dir)).toEqual({ email: "a@b.dk", plan: "claude_max" });
  expect(codex.detect(dir)).toEqual({ email: "c@d.dk", plan: "pro" });
  expect(codex.detect(join(dir, "missing"))).toBeUndefined();
  for (const mod of [claude, codex]) {
    expect(new URL(mod.authorizeUrl("c", "s", "a@b.dk")).searchParams.get("login_hint")).toBe("a@b.dk");
    expect(new URL(mod.authorizeUrl("c", "s")).searchParams.has("login_hint")).toBe(false);
  }
});

test("checkout writes share the browser guard, JSON validation, and loopback restriction", async () => {
  const { call, ctx } = fixture();
  let registered = 0;
  ctx.skills.register = () => {
    registered++;
    return "/repo";
  };
  const body = { path: "/repo", project: "owner/repo" };
  for (const headers of [{ origin: "https://example.com" }, { "sec-fetch-site": "cross-site" }] as Record<
    string,
    string
  >[]) {
    expect((await call("/api/checkout", "POST", body, "loopback", headers)).status).toBe(403);
  }
  expect((await call("/api/checkout", "POST", body, "loopback", { "content-type": "text/plain" })).status).toBe(415);
  expect((await call("/api/checkout", "POST", { ...body, project: "invalid" })).status).toBe(400);
  expect((await call("/api/checkout", "POST", body, "tailnet", { authorization: "Bearer admin-secret" })).status).toBe(
    404,
  );
  expect(registered).toBe(0);
  expect((await call("/api/checkout", "POST", body)).status).toBe(200);
  expect(registered).toBe(1);
});

test("omitted project skills preserve explicit assignments and malformed status fails validation", async () => {
  const { call, s } = fixture();
  writeSkillMd(s, "x", "instructions");
  s.put("project", "Owner/Repo", { id: "Owner/Repo", skills: ["x"] });
  const save = { id: "owner/repo", mcp: {}, inheritDefaults: false };
  expect((await call("/api/ops/project%20set", "POST", save)).status).toBe(200);
  expect(s.get("project", "Owner/Repo")!.skills).toEqual(["x"]);
  expect(s.get("project", "owner/repo")).toBeUndefined();
  const data = (await (await call("/api/status")).json()) as Status;
  expect(statusSchema.safeParse(data).success).toBe(true);
  expect(statusSchema.safeParse({ ...data, apiVersion: API_VERSION - 1 }).success).toBe(false);
  const { skills, ...missing } = data;
  expect(statusSchema.safeParse(missing).success).toBe(false);
});

test("a one-key settings patch needs no revision; a patch of several still does", async () => {
  const { call, s } = fixture();
  s.put("setting", "settings", { ...s.settings(), threshold: 50 });
  expect((await call("/api/settings", "PATCH", { patch: { t3ProjectSync: true } })).status).toBe(200);
  expect(s.settings()).toMatchObject({ threshold: 50, t3ProjectSync: true });
  expect((await call("/api/settings", "PATCH", { patch: { t3ProjectSync: false, threshold: 60 } })).status).toBe(409);
  expect(s.settings()).toMatchObject({ threshold: 50, t3ProjectSync: true });
});

test("the app's status schema keeps the relay and how each machine is reached", async () => {
  const { s, call } = fixture();
  s.put("node", "test", { id: "test", alwaysOn: false });
  s.put("node", "b", { id: "b", alwaysOn: false });
  s.setLocal("relay:invite", "agentgate-relay.invalid");
  s.setLocal("relaySeen:b", String(s.now()));
  const parsed = statusSchema.parse(await (await call("/api/status")).json());
  expect(parsed.relay).toMatchObject({ reconciling: true, rotating: false });
  expect(parsed.nodes.find((n) => n.id === "b")?.via).toEqual(["relay"]);
});

test("thread handoff routes: T3 connection state, cross-node listing, and connect only from this machine", async () => {
  const { s, call } = fixture();
  s.put("node", "test", { id: "test", alwaysOn: false });
  expect(await (await call("/api/t3")).json()).toEqual({ connected: false });
  expect(
    (
      await call("/api/t3/connect", "POST", { url: "http://127.0.0.1:1", token: "x" }, "tailnet", {
        authorization: "Bearer admin-secret",
      })
    ).status,
  ).toBe(403);
  const nodes = await (await call("/api/threads")).json();
  expect(nodes).toEqual([
    { node: "test", server: false, online: true, t3: { connected: false }, threads: [], jobs: [] },
  ]);
  const started = await call("/api/handoffs", "POST", { threadId: "nope" });
  expect(started.status).toBe(400);
  expect(((await started.json()) as { error: string }).error).toBe("no active thread nope on any node");
  expect((await call("/api/handoffs/nope")).status).toBe(404);
  expect(await (await call("/api/handoffs")).json()).toEqual([]);
});

test("shared logins show in status without their secrets, share only locally and stop sharing from anywhere", async () => {
  const { s, call } = fixture();
  s.put("login", "github", { id: "github", from: "mac", account: "octocat", token: "gho_private" });
  const res = await call("/api/status");
  expect(await res.clone().text()).not.toContain("gho_private");
  expect(((await res.json()) as Status).logins).toEqual([
    { id: "github", account: "octocat", from: "mac", signedIn: false, problems: [] },
  ]);
  const auth = { authorization: "Bearer admin-secret" };
  expect((await call("/api/logins/share", "POST", {}, "tailnet", auth)).status).toBe(403);
  expect((await call("/api/logins/infisical/signin", "POST", {}, "tailnet", auth)).status).toBe(403);
  expect((await call("/api/logins/github", "DELETE", undefined, "tailnet", auth)).status).toBe(200);
  expect(s.list("login")).toEqual([]);
});

test("env files: the app adds one from a local checkout, sees paths only, and removes it everywhere", async () => {
  const { call, ctx } = fixture();
  const root = join(tmp(), ".buncargo", "files");
  ctx.files = new CheckoutFiles(ctx.s, root);
  cleanup.push(async () => ctx.files.close());
  const r = repos("a");
  const other = repos("b");
  writeFileSync(join(r.a, ".env.local"), "API_KEY=private-value\n");
  writeFileSync(join(other.b, ".env"), "x\n");
  const project = `test/${r.url
    .split("/")
    .at(-1)!
    .replace(/\.git$/, "")}`;

  const add = "/api/ops/project%20files%20add";
  const body = { project, paths: [join(r.a, ".env.local")] };
  expect((await call(add, "POST", body, "tailnet", { authorization: "Bearer admin-secret" })).status).toBe(403);
  expect((await call(add, "POST", body)).status).toBe(200);
  const wrong = await call(add, "POST", { project, paths: [join(other.b, ".env")] });
  expect(wrong.status).toBe(400);
  expect(((await wrong.json()) as { error: string }).error).toContain("not test/repo");

  const status = (await (await call("/api/status")).json()) as Status;
  expect(statusSchema.safeParse(status).success).toBe(true);
  expect(status.projects.find((p) => p.id === project)!.files).toEqual([
    { path: ".env.local", updatedAt: expect.any(String) },
  ]);
  expect(JSON.stringify(status)).not.toContain(btoa("API_KEY=private-value\n"));
  expect(status.fileErrors).toEqual({});

  const content = `/api/projects/files/content?id=${encodeURIComponent(project)}&path=.env.local`;
  expect((await call(content, "GET", undefined, "tailnet", { authorization: "Bearer admin-secret" })).status).toBe(403);
  const opened = (await (await call(content)).json()) as { content: string; sha256: string };
  expect(opened.content).toBe("API_KEY=private-value\n");
  const edit = { project, path: ".env.local", content: "API_KEY=new-value\n", sha256: opened.sha256 };
  const set = "/api/ops/project%20files%20set";
  expect((await call(set, "POST", edit, "tailnet", { authorization: "Bearer admin-secret" })).status).toBe(403);
  expect((await call(set, "POST", edit)).status).toBe(200);
  expect(((await (await call(content)).json()) as { content: string }).content).toBe("API_KEY=new-value\n");
  expect((await call(set, "POST", { ...edit, content: "STALE\n" })).status).toBe(400);

  const rm = { project, paths: [".env.local"] };
  expect((await call("/api/ops/project%20files%20rm", "POST", rm)).status).toBe(200);
  expect([...readStore(join(root, `github.com/${project}`)).files.keys()]).toEqual([]);
  const after = (await (await call("/api/status")).json()) as Status;
  expect(after.projects.find((p) => p.id === project)!.files).toEqual([]);
});

test("changes: an old token answers at once, the current one waits for a write and says which topics moved", async () => {
  const { s, call } = fixture();
  const first = changesSchema.parse(await (await call("/api/changes?after=old")).json());
  expect(first.versions?.status).toBe(0);
  const waiting = (async () => (await call(`/api/changes?after=${first.token}`)).json())();
  // The route runs on microtasks, so a zero-delay timer fires only once it is waiting rather than answering.
  const timer = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 0));
  expect(await Promise.race([waiting, timer])).toBe("still waiting");
  s.put("project", "acme/web", { id: "acme/web" });
  const next = changesSchema.parse(await waiting);
  expect(next.token).not.toBe(first.token);
  expect(next.versions?.status).toBe(1);
  expect(next.versions?.desktop).toBe(0);
});

test("large GET JSON control responses compress with gzip only when the client accepts it", async () => {
  const { s, call } = fixture();
  for (let i = 0; i < 40; i++) {
    s.put("project", `acme/repo-${i}`, { id: `acme/repo-${i}` });
  }
  const plain = await call("/api/status");
  expect(plain.status).toBe(200);
  expect(plain.headers.get("content-encoding")).toBeNull();
  const plainBytes = new Uint8Array(await plain.arrayBuffer());
  expect(plainBytes.byteLength).toBeGreaterThanOrEqual(2048);

  const gz = await call("/api/status", "GET", undefined, "loopback", { "accept-encoding": "gzip" });
  expect(gz.status).toBe(200);
  expect(gz.headers.get("content-encoding")).toBe("gzip");
  expect(gz.headers.get("vary")).toContain("accept-encoding");
  const compressed = new Uint8Array(await gz.arrayBuffer());
  expect(compressed.byteLength).toBeLessThan(plainBytes.byteLength);
  const decoded = new TextDecoder().decode(Bun.gunzipSync(compressed));
  expect(statusSchema.parse(JSON.parse(decoded)).projects.length).toBeGreaterThanOrEqual(40);
});

test("signing in to a Google server points to the gcloud login under Shared logins", async () => {
  const { s, call } = fixture();
  s.put("mcp", "logs", fromPreset(preset("cloud-logging")!, "logs"));
  const res = await call("/api/servers/logs/login", "POST");
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("agentgate logins signin gcloud");
});
