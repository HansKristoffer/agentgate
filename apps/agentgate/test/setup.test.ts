import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { host as claudeLocalHost } from "../src/claude-local.ts";
import { service } from "../src/service.ts";
import {
  agentEnvironment,
  antigravityMcp,
  antigravityRouted,
  claudeCode,
  codexConfig,
  cursorMcp,
  keepMcp,
  mcp,
  mcpHere,
  mcpRestoredAt,
  primary,
  primaryCodex,
  routeByDefault,
  routeHere,
  setup,
  stableBinary,
  toolsState,
} from "../src/setup.ts";
import { CONFIG_DIR, DEV, devPort, PORT, Store } from "../src/store.ts";

// No Claude Code, whatever this machine has.
const { version } = claudeCode;
beforeEach(() => void (claudeCode.version = async () => undefined));
afterAll(() => void (claudeCode.version = version));

test("setup makes room for every server's instructions only where Claude Code can use it, and takes it back", async () => {
  const LIMIT = "CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH";
  const dir = mkdtempSync(join(tmpdir(), "agentgate-primary-")),
    file = join(dir, "settings.json");
  const limit = () => JSON.parse(readFileSync(file, "utf8")).env?.[LIMIT];
  try {
    claudeCode.version = async () => "2.1.279";
    await primary(true, dir);
    expect(limit()).toBeUndefined();
    claudeCode.version = async () => "2.1.280";
    await primary(true, dir);
    expect(limit()).toBe("16384");
    await primary(false, dir);
    expect(limit()).toBeUndefined();

    // The user's own value stays.
    writeFileSync(file, JSON.stringify({ env: { [LIMIT]: "9000" } }));
    await primary(true, dir);
    await primary(false, dir);
    expect(limit()).toBe("9000");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("setup preserves unrelated Codex/Claude configuration and is repeatable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentgate-setup-"));
  const paths = { claude: join(dir, "claude"), codex: join(dir, "codex") };
  mkdirSync(paths.codex);
  mkdirSync(paths.claude);
  writeFileSync(
    join(paths.codex, "config.toml"),
    'model = "gpt-5"\nmodel_provider = "old"\n[features]\nfoo = true\n[mcp_servers.other]\ncommand = "other"\n',
  );
  writeFileSync(join(paths.claude, "settings.json"), '{"theme":"dark","env":{"OTHER":"keep"}}');
  await setup(paths);
  await setup(paths);
  const config = Bun.TOML.parse(readFileSync(join(paths.codex, "config.toml"), "utf8")) as any;
  expect(config.model).toBe("gpt-5");
  expect(config.features.foo).toBe(true);
  expect(config.mcp_servers.other.command).toBe("other");
  expect(config.mcp_servers.agentgate.env).toEqual(agentEnvironment());
  expect(JSON.parse(readFileSync(join(paths.claude, "settings.json"), "utf8")).env.OTHER).toBe("keep");
  expect(statSync(join(paths.codex, "config.toml")).mode & 0o777).toBe(0o600);
  rmSync(dir, { recursive: true });
});

test("primary undo restores the previous URL without reverting subsequent settings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentgate-primary-")),
    file = join(dir, "settings.json");
  writeFileSync(file, '{"env":{"ANTHROPIC_BASE_URL":"https://original"}}');
  await primary(true, dir);
  await primary(true, dir);
  const config = JSON.parse(readFileSync(file, "utf8"));
  config.theme = "new";
  writeFileSync(file, JSON.stringify(config));
  expect(JSON.parse(readFileSync(join(dir, ".claude.json"), "utf8")).mcpServers.agentgate.args.at(-1)).toBe("mcp");
  await primary(false, dir);
  expect(JSON.parse(readFileSync(join(dir, ".claude.json"), "utf8")).mcpServers.agentgate).toBeUndefined();
  const restored = JSON.parse(readFileSync(file, "utf8"));
  expect(restored.env.ANTHROPIC_BASE_URL).toBe("https://original");
  expect(restored.theme).toBe("new");
  rmSync(dir, { recursive: true });
});

test("primary gives Claude Code a placeholder login only where it has no login or auth of its own, and undo removes it", async () => {
  const cases = [
    { name: "no login", env: {}, auth: "agentgate" },
    // Any auth token makes Claude Code turn off the claude.ai connectors of a signed-in user.
    { name: "signed in", env: {}, signedIn: true, auth: undefined },
    { name: "own auth token", env: { ANTHROPIC_AUTH_TOKEN: "configured-test-value" }, auth: "configured-test-value" },
    { name: "own API key", env: { ANTHROPIC_API_KEY: "configured-test-value" }, auth: undefined },
  ];
  for (const c of cases) {
    const dir = mkdtempSync(join(tmpdir(), "agentgate-primary-"));
    const env = () => JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).env;
    try {
      if (c.signedIn) writeFileSync(join(dir, ".claude.json"), '{"oauthAccount":{"emailAddress":"me@example.com"}}');
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ env: c.env }));
      await primary(true, dir);
      expect(env().ANTHROPIC_AUTH_TOKEN).toBe(c.auth);
      await primary(false, dir);
      expect(env()).toEqual(Object.keys(c.env).length ? c.env : undefined);
      if (c.signedIn) {
        expect(JSON.parse(readFileSync(join(dir, ".claude.json"), "utf8")).oauthAccount.emailAddress).toBe(
          "me@example.com",
        );
      }
    } finally {
      rmSync(dir, { recursive: true });
    }
  }
});

test("a terminal native Claude login falls back to proxy auth until the user signs in again", async () => {
  const originalKeychain = claudeLocalHost.keychain;
  for (const storage of process.platform === "darwin" ? ["file", "keychain"] : ["file"]) {
    const s = new Store(":memory:");
    const tools = ownTools();
    const file = join(tools.dirs.claude, "settings.json");
    const credentials = join(tools.dirs.claude, ".credentials.json");
    const env = () => JSON.parse(readFileSync(file, "utf8")).env;
    s.now = () => 1_800_000_000_000;
    let raw = "";
    claudeLocalHost.keychain = async () => (storage === "keychain" ? raw : undefined);
    const write = (oauth: object) => {
      raw = JSON.stringify({ claudeAiOauth: oauth });
      if (storage === "file") writeFileSync(credentials, raw);
    };
    try {
      writeFileSync(join(tools.dirs.claude, ".claude.json"), '{"oauthAccount":{"emailAddress":"me@example.com"}}');
      write({ loginEnded: "lineage_expired" });
      await primary(true, tools.dirs.claude);
      expect(env().ANTHROPIC_AUTH_TOKEN).toBe("agentgate");

      // A fresh login restores native auth, including the user's Claude connectors.
      write({ expiresAt: 0, refreshTokenExpiresAt: s.now() + 3_600_000 });
      await keepMcp(s, tools.dirs);
      expect(env().ANTHROPIC_AUTH_TOKEN).toBeUndefined();

      // Maintenance must also catch refresh expiry without Claude having written a terminal marker.
      write({ refreshTokenExpiresAt: s.now() - 1 });
      await keepMcp(s, tools.dirs);
      expect(env().ANTHROPIC_AUTH_TOKEN).toBe("agentgate");
      const saved = storage === "file" ? readFileSync(credentials, "utf8") : await claudeLocalHost.keychain("test");
      expect(saved).toBe(JSON.stringify({ claudeAiOauth: { refreshTokenExpiresAt: s.now() - 1 } }));
      await primary(false, tools.dirs.claude);
      expect(env()).toBeUndefined();
    } finally {
      claudeLocalHost.keychain = originalKeychain;
      s.close();
      rmSync(tools.dir, { recursive: true });
    }
  }
});

test("Codex config quotes executable arguments and carries custom configuration", () => {
  const config = Bun.TOML.parse(
    codexConfig("", ["/path with space/bun", "/code/main.ts"], {
      AGENTGATE_HOME: "/custom home",
      AGENTGATE_PORT: "9876",
    }),
  ) as any;
  expect(config.mcp_servers.agentgate.command).toBe("/path with space/bun");
  expect(config.mcp_servers.agentgate.env.AGENTGATE_PORT).toBe("9876");
});

test("setup keeps TOML outside its own tables: multiline values, quoted and array tables, and stray triple quotes", () => {
  const multiline =
    'description = """\n[mcp_servers.agentgate]\nordinary text\n"""\n[model_providers."agentgate"]\nname = "replace me"\n[[plugins]]\nname = "keep me"\n';
  const stray = '# A comment mentioning """\nexample = \'"""\'\n[mcp_servers.agentgate]\ncommand = "old"\n';
  for (const source of [multiline, stray]) {
    const before = Bun.TOML.parse(source) as any,
      after = Bun.TOML.parse(codexConfig(source)) as any;
    for (const key of ["description", "plugins", "example"]) expect(after[key]).toEqual(before[key]);
    expect(after.model_providers.agentgate.name).toBe("agentgate");
  }
});

test("binaries run from an npx/dlx/bunx cache are copied to a stable path", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentgate-stable-")),
    cached = join(dir, "_npx", "abc", "agentgate");
  mkdirSync(join(dir, "_npx", "abc"), { recursive: true });
  writeFileSync(cached, "binary");
  expect(stableBinary(join(dir, "agentgate"), join(dir, "bin"))).toBe(join(dir, "agentgate"));
  const stable = stableBinary(cached, join(dir, "bin"));
  expect(stable).toBe(join(dir, "bin", "agentgate"));
  expect(readFileSync(stable, "utf8")).toBe("binary");
  expect(statSync(stable).mode & 0o111).toBeTruthy();
  rmSync(dir, { recursive: true, force: true });
});

test("primary Codex keeps a real Codex login untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentgate-primary-codex-")),
    auth = join(dir, "auth.json");
  writeFileSync(auth, '{"tokens":{}}');
  await primaryCodex(true, dir);
  await primaryCodex(false, dir);
  expect(readFileSync(auth, "utf8")).toBe('{"tokens":{}}');
  rmSync(dir, { recursive: true, force: true });
});

test("primary Codex sends its own login through agentgate and undoes cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentgate-primary-codex-")),
    file = join(dir, "config.toml");
  writeFileSync(file, 'model = "gpt-5"\nmodel_provider = "openai"\n[mcp_servers.mine]\ncommand = "mine"\n');
  await primaryCodex(true, dir);
  await primaryCodex(true, dir);
  const on = Bun.TOML.parse(readFileSync(file, "utf8")) as any;
  expect(on.model_provider).toBe("agentgate");
  expect(on.model_providers.agentgate.requires_openai_auth).toBe(true);
  expect(on.mcp_servers.agentgate.args.at(-1)).toBe("mcp");
  expect(on.mcp_servers.mine.command).toBe("mine");
  expect(on.model).toBe("gpt-5");
  // No login of its own: a placeholder key keeps `codex login status` happy, and goes away with the setup.
  expect(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"))).toEqual({ OPENAI_API_KEY: "agentgate" });
  await primaryCodex(false, dir);
  expect(existsSync(join(dir, "auth.json"))).toBe(false);
  const off = Bun.TOML.parse(readFileSync(file, "utf8")) as any;
  expect(off.model_provider).toBe("openai");
  expect(off.model_providers).toBeUndefined();
  expect(off.mcp_servers.mine.command).toBe("mine");
  rmSync(dir, { recursive: true, force: true });
});

test("setup --mcp adds only the MCP server; toolsState reports routing and MCP separately", async () => {
  const tools = ownTools(),
    dir = tools.dirs.claude;
  const claudeStatus = () => {
    const state = toolsState(tools.dirs);
    return { routing: state.claude, mcp: state.mcp };
  };
  writeFileSync(join(dir, ".claude.json"), '{"mcpServers":{"other":{"command":"x"}},"keep":1}');
  expect(claudeStatus()).toEqual({ routing: false, mcp: false });
  await mcp(true, dir);
  const cfg = JSON.parse(readFileSync(join(dir, ".claude.json"), "utf8"));
  expect(Object.keys(cfg.mcpServers)).toEqual(["other", "agentgate"]);
  expect(cfg.keep).toBe(1);
  expect(claudeStatus()).toEqual({ routing: false, mcp: true });
  await primary(true, dir);
  expect(claudeStatus()).toEqual({ routing: true, mcp: true });
  await mcp(false, dir);
  expect(claudeStatus()).toEqual({ routing: true, mcp: false });
  expect(await mcp(false, dir)).toContain("No agentgate MCP server");
  rmSync(tools.dir, { recursive: true });
});

test.skipIf(!!process.env.AGENTGATE_HOME)(
  "a checkout keeps its own state and refuses to change the machine's real setup",
  async () => {
    expect(DEV).toBe(true);
    expect(CONFIG_DIR).toBe(join(import.meta.dir, "../../../.agentgate"));
    expect(PORT).toBe(devPort(join(import.meta.dir, "../../..")));
    expect(PORT).toBeGreaterThanOrEqual(17000);
    expect(PORT).toBeLessThan(18000);
    await expect(service("install")).rejects.toThrow("real setup");
    await expect(mcp(true)).rejects.toThrow("real setup");
    await expect(cursorMcp(true)).rejects.toThrow("real setup");
    await expect(antigravityMcp(true)).rejects.toThrow("real setup");
    await expect(primaryCodex(true)).rejects.toThrow("real setup");
  },
);

test("Cursor MCP setup keeps the other servers in mcp.json", async () => {
  const tools = ownTools({ cursor: true }),
    file = tools.dirs.cursor;
  const mcpFileEnabled = (cursor: string) => toolsState({ ...tools.dirs, cursor }).cursorMcp;
  writeFileSync(file, '{"keep":true,"mcpServers":{"grafana":{"command":"grafana"}}}\n');
  expect(mcpFileEnabled(file)).toBe(false);
  expect(await cursorMcp(true, file)).toContain("Cursor");
  const on = JSON.parse(readFileSync(file, "utf8"));
  expect(on.keep).toBe(true);
  expect(on.mcpServers.grafana.command).toBe("grafana");
  expect(on.mcpServers.agentgate.args.at(-1)).toBe("mcp");
  expect(on.mcpServers.agentgate.env).toEqual(agentEnvironment());
  expect(on.mcpServers.agentgate.type).toBeUndefined();
  expect(mcpFileEnabled(file)).toBe(true);
  await cursorMcp(true, file);
  expect(await cursorMcp(false, file)).toContain("Removed");
  const off = JSON.parse(readFileSync(file, "utf8"));
  expect(off.mcpServers.grafana.command).toBe("grafana");
  expect(off.mcpServers.agentgate).toBeUndefined();
  expect(await cursorMcp(false, file)).toContain("No agentgate MCP server");
  expect(mcpFileEnabled(join(dirname(file), "missing.json"))).toBe(false);
  expect(mcpFileEnabled(join(tools.dir, "no-cursor", "mcp.json"))).toBeUndefined(); // no Cursor on this machine
  writeFileSync(file, '{"mcpServers":[]}\n');
  await expect(cursorMcp(true, file)).rejects.toThrow("mcpServers must be an object");
  rmSync(tools.dir, { recursive: true, force: true });
});

/** Temporary stand-ins for ~/.claude, ~/.codex and ~/.cursor/mcp.json; Codex and Cursor exist only when asked. */
function ownTools(installed: { codex?: boolean; cursor?: boolean; antigravity?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agentgate-own-")),
    dirs = {
      claude: join(dir, "claude"),
      codex: join(dir, "codex"),
      cursor: join(dir, "cursor", "mcp.json"),
      antigravity: join(dir, "gemini", "config", "mcp_config.json"),
    };
  mkdirSync(dirs.claude);
  if (installed.codex) mkdirSync(dirs.codex);
  if (installed.cursor) mkdirSync(join(dir, "cursor"));
  if (installed.antigravity) mkdirSync(dirname(dirs.antigravity), { recursive: true });
  const read = (file: string) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined);
  return {
    dir,
    dirs,
    baseUrl: () => read(join(dirs.claude, "settings.json"))?.env?.ANTHROPIC_BASE_URL,
    claudeMcp: () => read(join(dirs.claude, ".claude.json"))?.mcpServers?.agentgate,
  };
}

test("a new store's first service install routes the own tools once, skipping the ones not installed", async () => {
  const s = new Store(":memory:"),
    tools = ownTools({ codex: true });
  s.setLocal("setup:routing", "pending");
  const message = await routeByDefault(s, true, tools.dirs);
  expect(message).toContain("skipped Cursor");
  expect(tools.baseUrl()).toBe(`http://127.0.0.1:${PORT}/anthropic`);
  expect(tools.claudeMcp().args.at(-1)).toBe("mcp");
  expect((Bun.TOML.parse(readFileSync(join(tools.dirs.codex, "config.toml"), "utf8")) as any).model_provider).toBe(
    "agentgate",
  );
  expect(existsSync(join(tools.dir, "cursor"))).toBe(false);
  expect(s.local("setup:routing")).toBe("on");
  rmSync(tools.dir, { recursive: true });
});

test("a first routing that fails partway says what it changed and is never retried by a later service install", async () => {
  const s = new Store(":memory:"),
    tools = ownTools({ codex: true, cursor: true });
  writeFileSync(join(tools.dirs.codex, "config.toml"), "not = [valid toml");
  s.setLocal("setup:routing", "pending");
  const message = await routeByDefault(s, true, tools.dirs);
  expect(message).toContain("Could not route Codex");
  expect(message).toContain(`New Claude sessions in ${tools.dirs.claude} use agentgate`);
  expect(message).toContain("Left Cursor and Antigravity unchanged.");
  expect(message).toContain("agentgate setup --primary");
  expect(tools.baseUrl()).toBe(`http://127.0.0.1:${PORT}/anthropic`);
  expect(existsSync(tools.dirs.cursor)).toBe(false);
  expect(s.local("setup:routing")).toBe("on");
  // The user fixes Codex's config; reinstalling the service (as an app update does) still changes nothing.
  writeFileSync(join(tools.dirs.codex, "config.toml"), "");
  expect(await routeByDefault(s, true, tools.dirs)).toBeUndefined();
  expect(existsSync(tools.dirs.cursor)).toBe(false);
  rmSync(tools.dir, { recursive: true });
});

test("service install --no-routing, and stores from before the default, leave the own tools alone", async () => {
  const s = new Store(":memory:"),
    tools = ownTools({ codex: true, cursor: true });
  expect(await routeByDefault(s, true, tools.dirs)).toBeUndefined();
  s.setLocal("setup:routing", "pending");
  expect(await routeByDefault(s, false, tools.dirs)).toContain("agentgate setup --primary");
  expect(await routeByDefault(s, true, tools.dirs)).toBeUndefined();
  expect(s.local("setup:routing")).toBe("off");
  expect(tools.baseUrl()).toBeUndefined();
  expect(existsSync(tools.dirs.cursor)).toBe(false);
  rmSync(tools.dir, { recursive: true });
});

test("the daemon puts back an MCP server Claude Code dropped, unless the user turned it off", async () => {
  const s = new Store(":memory:"),
    tools = ownTools({ cursor: true }),
    file = join(tools.dirs.claude, ".claude.json");
  const drop = () => {
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    delete cfg.mcpServers.agentgate;
    writeFileSync(file, JSON.stringify({ ...cfg, projects: { "/code": {} } }));
  };
  await routeHere(s, true, tools.dirs);
  expect(await keepMcp(s, tools.dirs)).toEqual([]);
  drop();
  expect(await keepMcp(s, tools.dirs)).toEqual([`Put back agentgate's MCP server in ${file}`]);
  expect(tools.claudeMcp().args.at(-1)).toBe("mcp");
  expect(JSON.parse(readFileSync(file, "utf8")).projects).toEqual({ "/code": {} });
  expect(mcpRestoredAt.get(s)).toBeDefined();
  await mcpHere(s, false, tools.dirs);
  expect(mcpRestoredAt.get(s)).toBeUndefined();
  expect(toolsState(tools.dirs).cursorMcp).toBe(false);
  expect(await keepMcp(s, tools.dirs)).toEqual([]);
  expect(tools.claudeMcp()).toBeUndefined();
  // Before the choice was recorded, routing being on is what counts.
  await mcpHere(s, true, tools.dirs);
  drop();
  s.setLocal("setup:mcp", undefined);
  expect(await keepMcp(s, tools.dirs)).toHaveLength(1);
  await primary(false, tools.dirs.claude);
  s.setLocal("setup:mcp", undefined);
  expect(await keepMcp(s, tools.dirs)).toEqual([]);
  rmSync(file);
  s.setLocal("setup:mcp", "on");
  expect(await keepMcp(s, tools.dirs)).toEqual([]);
  expect(existsSync(file)).toBe(false);
  rmSync(tools.dir, { recursive: true });
});

test("maintenance keeps the proxy placeholder only while Claude Code has no login, without enabling MCP or changing other routing", async () => {
  const s = new Store(":memory:");
  const tools = ownTools();
  const file = join(tools.dirs.claude, "settings.json");
  try {
    await routeHere(s, true, tools.dirs);
    await mcpHere(s, false, tools.dirs);
    expect(JSON.parse(readFileSync(file, "utf8")).env.ANTHROPIC_AUTH_TOKEN).toBe("agentgate");
    expect(await keepMcp(s, tools.dirs)).toEqual([]);
    // Signing in, or an install 0.32.0 gave the placeholder despite a login, drops it again.
    writeFileSync(join(tools.dirs.claude, ".credentials.json"), "{}");
    expect(await keepMcp(s, tools.dirs)).toEqual([`Updated agentgate's Claude proxy authentication in ${file}`]);
    expect(JSON.parse(readFileSync(file, "utf8")).env).toEqual({
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORT}/anthropic`,
    });
    expect(tools.claudeMcp()).toBeUndefined();
    expect(await keepMcp(s, tools.dirs)).toEqual([]);
    await primary(false, tools.dirs.claude);
    expect(await keepMcp(s, tools.dirs)).toEqual([]);
    expect(JSON.parse(readFileSync(file, "utf8")).env).toBeUndefined();
    writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://other.example" } }));
    expect(await keepMcp(s, tools.dirs)).toEqual([]);
    expect(JSON.parse(readFileSync(file, "utf8")).env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
  } finally {
    s.close();
    rmSync(tools.dir, { recursive: true });
  }
});

test("after the binary or port moved, the daemon points this install's MCP entries at the current ones", async () => {
  const s = new Store(":memory:"),
    tools = ownTools({ codex: true, cursor: true }),
    codexFile = join(tools.dirs.codex, "config.toml");
  await routeHere(s, true, tools.dirs);
  const move = (entry: object) => Object.assign(entry, { command: "/old/agentgate", args: ["mcp"] });
  const claudeJson = join(tools.dirs.claude, ".claude.json");
  const claude = JSON.parse(readFileSync(claudeJson, "utf8"));
  move(claude.mcpServers.agentgate);
  writeFileSync(claudeJson, JSON.stringify(claude));
  writeFileSync(codexFile, readFileSync(codexFile, "utf8").replace(/^command = .*$/m, 'command = "/old/agentgate"'));
  const cursor = JSON.parse(readFileSync(tools.dirs.cursor, "utf8"));
  cursor.mcpServers.agentgate.env.AGENTGATE_PORT = "1";
  // Another install's entry (another AGENTGATE_HOME) is left as it is.
  cursor.mcpServers.other = { command: "/other", args: ["mcp"], env: { AGENTGATE_HOME: "/elsewhere" } };
  writeFileSync(tools.dirs.cursor, JSON.stringify(cursor));

  expect(await keepMcp(s, tools.dirs)).toHaveLength(3);
  expect(tools.claudeMcp().command).not.toBe("/old/agentgate");
  const codex = Bun.TOML.parse(readFileSync(codexFile, "utf8")) as {
    mcp_servers: { agentgate: { command: string } };
    model_providers: { agentgate: { requires_openai_auth: boolean } };
  };
  expect(codex.mcp_servers.agentgate.command).not.toBe("/old/agentgate");
  expect(codex.model_providers.agentgate.requires_openai_auth).toBe(true);
  const after = JSON.parse(readFileSync(tools.dirs.cursor, "utf8"));
  expect(after.mcpServers.agentgate.env).toEqual(agentEnvironment());
  expect(after.mcpServers.other.command).toBe("/other");
  expect(mcpRestoredAt.get(s)).toBeUndefined();
  expect(await keepMcp(s, tools.dirs)).toEqual([]);

  // Codex switched to another provider by hand is not taken back, even with an outdated entry.
  writeFileSync(
    codexFile,
    readFileSync(codexFile, "utf8")
      .replace('model_provider = "agentgate"', 'model_provider = "openai"')
      .replace(/^command = .*$/m, 'command = "/old/agentgate"'),
  );
  expect(await keepMcp(s, tools.dirs)).toEqual([]);
  rmSync(tools.dir, { recursive: true });
});

test("Antigravity gets the MCP server in agy's empty config, and on a machine routed before the MCP choice was recorded", async () => {
  const s = new Store(":memory:"),
    tools = ownTools({ antigravity: true }),
    file = tools.dirs.antigravity;
  writeFileSync(file, ""); // as agy ships it
  expect((await routeHere(s, true, tools.dirs)).message).toContain("New Antigravity sessions");
  expect(JSON.parse(readFileSync(file, "utf8")).mcpServers.agentgate.env).toEqual(agentEnvironment());
  // This install's entry is what turns on the global skills and AGENTS.md; another install's does not.
  expect(antigravityRouted(file)).toBe(true);
  writeFileSync(
    file,
    JSON.stringify({
      mcpServers: { agentgate: { command: "/x", args: ["mcp"], env: { AGENTGATE_HOME: "/elsewhere" } } },
    }),
  );
  expect(antigravityRouted(file)).toBe(false);
  await mcpHere(s, false, tools.dirs);
  expect(antigravityRouted(file)).toBe(false);

  // A machine routed before the choice was recorded gets it too, on this version's first pass.
  const old = new Store(":memory:"),
    routed = ownTools({ antigravity: true });
  await primary(true, routed.dirs.claude);
  expect(await keepMcp(old, routed.dirs)).toEqual([`Added agentgate's MCP server in ${routed.dirs.antigravity}`]);
  for (const t of [tools, routed]) rmSync(t.dir, { recursive: true });
});

test("T3 Code's Antigravity provider instances get MCP config alongside ~/.gemini/config and stay synced", async () => {
  const s = new Store(":memory:");
  const tools = ownTools({ antigravity: true });
  const t3Antigravity = join(tools.dir, "t3-providers", "antigravity");
  const inst1 = join(t3Antigravity, "hash-one", "config", "mcp_config.json");
  const inst2 = join(t3Antigravity, "hash-two", "config", "mcp_config.json");
  mkdirSync(dirname(inst1), { recursive: true });
  writeFileSync(tools.dirs.antigravity, "");
  writeFileSync(inst1, ""); // 0-byte file as T3 creates it
  const dirs = { ...tools.dirs, t3Antigravity };

  try {
    expect(toolsState(dirs).antigravityMcp).toBe(false);
    await routeHere(s, true, dirs);
    expect(antigravityRouted(dirs.antigravity)).toBe(true);
    expect(antigravityRouted(inst1)).toBe(true);
    expect(toolsState(dirs).antigravityMcp).toBe(true);

    // A second T3 Antigravity instance added later shows as missing until keepMcp adds it.
    mkdirSync(dirname(inst2), { recursive: true });
    writeFileSync(inst2, '{"mcpServers":{"other":{"command":"other"}}}\n');
    expect(toolsState(dirs).antigravityMcp).toBe(false);
    expect(await keepMcp(s, dirs)).toEqual([`Added agentgate's MCP server in ${inst2}`]);
    const inst2Cfg = JSON.parse(readFileSync(inst2, "utf8"));
    expect(inst2Cfg.mcpServers.other.command).toBe("other");
    expect(inst2Cfg.mcpServers.agentgate.env).toEqual(agentEnvironment());
    expect(toolsState(dirs).antigravityMcp).toBe(true);

    // Turning MCP off removes agentgate from all Antigravity configs without touching other servers.
    await mcpHere(s, false, dirs);
    expect(antigravityRouted(dirs.antigravity)).toBe(false);
    expect(antigravityRouted(inst1)).toBe(false);
    expect(antigravityRouted(inst2)).toBe(false);
    expect(JSON.parse(readFileSync(inst2, "utf8")).mcpServers.other.command).toBe("other");
    expect(toolsState(dirs).antigravityMcp).toBe(false);
  } finally {
    s.close();
    rmSync(tools.dir, { recursive: true, force: true });
  }
});
