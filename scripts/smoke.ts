import { API_VERSION } from "../packages/protocol/src/index.ts";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const binary = resolve(Bun.argv[2] ?? "dist/agentgate");
const home = mkdtempSync(join(tmpdir(), "agentgate-smoke-"));
let daemon: ReturnType<typeof Bun.spawn> | undefined;

// Runs one CLI command against the throwaway home and fails on any non-zero exit.
function runCli(args: string[]) {
  const child = Bun.spawnSync([binary, ...args], {
    env: { ...process.env, AGENTGATE_HOME: home, AGENTGATE_PORT: "19878" },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (child.exitCode !== 0) throw new Error(`${args.join(" ")}: ${child.stderr}`);
}

try {
  for (const args of [["--help"], ["init", "--name", "smoke"], ["setup"], ["export", "--no-secrets"]]) {
    runCli(args);
  }

  const config = Bun.TOML.parse(await Bun.file(join(home, "codex", "config.toml")).text()) as {
    mcp_servers: {
      agentgate: {
        command: string;
        args: string[];
        env: { AGENTGATE_HOME: string; AGENTGATE_PORT: string };
      };
    };
  };
  const shim = config.mcp_servers.agentgate;
  if (realpathSync(shim.command) !== realpathSync(binary) || shim.env.AGENTGATE_PORT !== "19878") {
    throw new Error("compiled shim command/config mismatch");
  }

  daemon = Bun.spawn([binary, "serve"], {
    env: { ...process.env, AGENTGATE_HOME: home, AGENTGATE_PORT: "19878" },
    stdout: "ignore",
    stderr: "pipe",
  });
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const response = await fetch("http://127.0.0.1:19878/api/status", {
        signal: AbortSignal.timeout(500),
      });
      const status = (await response.json()) as {
        node: string;
        apiVersion: number;
        html?: string;
      };
      if (!response.ok || status.node !== "smoke" || status.apiVersion !== API_VERSION || status.html !== undefined)
        throw new Error("invalid native status");
      ready = true;
      break;
    } catch {
      await Bun.sleep(50);
    }
  }
  if (!ready) throw new Error("compiled daemon did not become ready");
  // The binary carries `agentgate mcp` as a program of its own, which it puts in the home and becomes.
  const mcp = Bun.spawn([binary, "mcp"], {
    env: { ...process.env, AGENTGATE_HOME: home, AGENTGATE_PORT: "19878", AGENTGATE_PROJECT: "*" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const giveUp = setTimeout(() => mcp.kill(), 20_000);
  for (const message of [
    {
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "smoke", version: "0" } },
    },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
  ])
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  await mcp.stdin.flush();
  let said = "";
  for await (const chunk of mcp.stdout.pipeThrough(new TextDecoderStream())) {
    said += chunk;
    if (/"id":2\b.*\n/.test(said)) break;
  }
  await mcp.stdin.end();
  const left = await mcp.exited;
  clearTimeout(giveUp);
  const programs = readdirSync(join(home, "bin")).filter((name) => name.startsWith("agentgate-mcp-"));
  if (left !== 0 || !said.includes('"agentgate__agents_md_read"') || programs.length !== 1)
    throw new Error(`compiled agentgate mcp failed (exit ${left}, programs ${programs}): ${said.slice(0, 500)}`);

  const proxyPatch = join(home, "proxy-settings.json");
  await Bun.write(proxyPatch, JSON.stringify({ strategy: "round-robin", sessionAffinity: true, retryLimit: 0 }));
  for (const args of [
    ["proxy", "capabilities"],
    ["proxy", "route", "claude", "--model", "claude-sonnet-4-5"],
    ["requests", "--outcome", "failed"],
    ["requests", "export"],
    ["settings", "set", "--file", proxyPatch],
    ["settings", "show"],
  ]) {
    runCli(args);
  }

  const configured = (await (await fetch("http://127.0.0.1:19878/api/status")).json()) as {
    settings: { strategy: string; sessionAffinity: boolean; retryLimit: number; threshold: number };
  };
  const { settings } = configured;
  if (
    settings.strategy !== "round-robin" ||
    !settings.sessionAffinity ||
    settings.retryLimit !== 0 ||
    settings.threshold !== 98
  ) {
    throw new Error("compiled proxy configuration patch changed omitted settings");
  }

  if ((await fetch("http://127.0.0.1:19878/")).status !== 404) throw new Error("web UI is still present");

  const browserOrigin = await fetch("http://127.0.0.1:19878/api/status", {
    headers: { origin: "https://example.com" },
  });
  if (browserOrigin.status !== 403) throw new Error("browser control API access allowed");

  const checkout = join(home, "checkout");
  mkdirSync(checkout);
  const gitInit = Bun.spawnSync(["git", "init", checkout], { stdout: "pipe", stderr: "pipe" });
  if (gitInit.exitCode !== 0) throw new Error("could not initialize smoke checkout");

  const markdown = join(home, "SKILL.md");
  await Bun.write(
    markdown,
    "---\nname: smoke-skill\ndescription: Compiled CLI skill smoke test.\n---\n\nUse this skill for the smoke test.\n",
  );
  for (const args of [
    ["skills", "new", "smoke-skill", "--file", markdown],
    ["skills", "projects", "smoke-skill", "smoke/repo"],
    ["skills", "prepare", checkout, "--project", "smoke/repo"],
  ]) {
    runCli(args);
  }

  for (const folder of [".agents", ".claude"]) {
    const skillDir = join(checkout, folder, "skills", "smoke-skill");
    const kindOk = folder === ".agents" ? lstatSync(skillDir).isDirectory() : Boolean(readlinkSync(skillDir));
    const readable = (await Bun.file(join(skillDir, "SKILL.md")).text()).includes("Compiled CLI skill smoke test.");
    if (!kindOk || !readable) throw new Error(`compiled skills prepare did not publish ${folder} skill`);
  }

  daemon.kill("SIGTERM");
  await daemon.exited;
  daemon = undefined;
  console.log(
    "compiled CLI smoke passed (init, setup, exports, shim config, headless daemon, mcp session, native API, skill creation/assignment/preparation, no web UI)",
  );
} finally {
  if (daemon) {
    daemon.kill();
    await daemon.exited;
  }
  rmSync(home, { recursive: true, force: true });
}
