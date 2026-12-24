// Drives a built binary the way a machine would, in a home folder of its own: version, init, setup, exports, the daemon
// and its control API, an MCP session through `agentgate mcp`, skills in a checkout, and a clean stop.
//   bun scripts/smoke.ts <binary> [emulator and its arguments ...]
// scripts/check.ts runs it once for every machine a binary is for.
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { freePort } from "./port.ts";

const binary = resolve(process.argv[2] ?? "dist/agentgate");
const [emulator, ...options] = process.argv.slice(3);
const command = emulator ? [Bun.which(emulator)!, ...options, binary] : [binary];
const root = join(import.meta.dir, "..");
const { version } = await Bun.file(join(root, "package.json")).json();
const apiVersion = Number(
  /API_VERSION: u64 = (\d+)/.exec(readFileSync(join(root, "daemon/protocol/ids.blood"), "utf8"))![1],
);

const home = realpathSync(mkdtempSync(join(tmpdir(), "agentgate-smoke-")));
const store = join(home, "store");
const port = String(freePort());
const url = `http://127.0.0.1:${port}`;
// Nothing of this machine's: no logins, no service, no checkout of its own.
const env = { HOME: home, PATH: "/usr/bin:/bin", AGENTGATE_HOME: store, AGENTGATE_PORT: port };
// An emulated machine is slower.
const patience = command.length > 1 ? 10 : 1;

function must(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what);
}
/** One CLI command, which must succeed. */
function cli(...args: string[]) {
  const child = Bun.spawnSync([...command, ...args], { env, cwd: home, timeout: 30_000 * patience });
  must(
    child.exitCode === 0,
    `agentgate ${args.join(" ")} ended with ${child.exitCode ?? child.signalCode}: ${child.stderr}`,
  );
  return child.stdout.toString();
}

let daemon: Bun.Subprocess<"ignore", "ignore", "pipe"> | undefined;
try {
  for (const flag of ["version", "--version"]) must(cli(flag) === `${version}\n`, `the binary is not ${version}`);
  cli("--help");
  cli("init", "--name", "smoke");
  cli("setup");
  must(JSON.parse(cli("export", "--no-secrets")), "no export");
  const codex = Bun.TOML.parse(readFileSync(join(store, "codex/config.toml"), "utf8")) as any;
  const shim = codex.mcp_servers.agentgate;
  must(
    realpathSync(shim.command) === realpathSync(binary) && shim.env.AGENTGATE_PORT === port,
    "setup named another program or port",
  );

  daemon = Bun.spawn([...command, "serve"], { env, cwd: home, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const status = async (): Promise<any> =>
    (await fetch(`${url}/api/status`, { signal: AbortSignal.timeout(2000 * patience) })).json();
  let up: any;
  for (let i = 0; i < 100 * patience && !up && daemon.exitCode === null; i++)
    up = await status().catch(() => Bun.sleep(50));
  must(
    up,
    `the daemon did not start: ${daemon.exitCode === null ? "no answer" : await new Response(daemon.stderr).text()}`,
  );
  must(
    up.node === "smoke" && up.apiVersion === apiVersion && up.daemon.version === version,
    "the daemon's status is not this release's",
  );
  must(cli("status").includes("smoke"), "status does not name the node");

  const mcp = Bun.spawn([...command, "mcp"], {
    env: { ...env, AGENTGATE_PROJECT: "*" },
    cwd: home,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const giveUp = setTimeout(() => mcp.kill(), 20_000 * patience);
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
  must(
    left === 0 && said.includes('"agentgate__agents_md_read"'),
    `agentgate mcp failed (exit ${left}): ${said.slice(0, 500)}`,
  );

  const patch = join(home, "settings.json");
  writeFileSync(patch, JSON.stringify({ strategy: "round-robin", sessionAffinity: true, retryLimit: 0 }));
  cli("proxy", "capabilities");
  cli("proxy", "route", "claude", "--model", "claude-sonnet-4-5");
  cli("requests", "--outcome", "failed");
  cli("requests", "export");
  cli("settings", "set", "--file", patch);
  cli("settings", "show");
  const { settings } = await status();
  must(
    settings.strategy === "round-robin" &&
      settings.sessionAffinity &&
      settings.retryLimit === 0 &&
      settings.threshold === 98,
    "a settings patch changed what it left out",
  );
  must((await fetch(`${url}/`)).status === 404, "something answers at /");
  must(
    (await fetch(`${url}/api/status`, { headers: { origin: "https://example.com" } })).status === 403,
    "a web page may use the control API",
  );

  const checkout = join(home, "checkout");
  mkdirSync(checkout);
  must(Bun.spawnSync(["git", "init", checkout], { env }).exitCode === 0, "git init failed");
  const skill = join(home, "SKILL.md");
  writeFileSync(skill, "---\nname: smoke-skill\ndescription: Smoke test.\n---\n\nUse this skill for the smoke test.\n");
  cli("skills", "new", "smoke-skill", "--file", skill);
  cli("skills", "projects", "smoke-skill", "smoke/repo");
  cli("skills", "prepare", checkout, "--project", "smoke/repo");
  for (const folder of [".agents", ".claude"]) {
    const at = join(checkout, folder, "skills/smoke-skill");
    must(folder === ".agents" ? lstatSync(at).isDirectory() : readlinkSync(at), `${folder} has no skill`);
    must(
      readFileSync(join(at, "SKILL.md"), "utf8").includes("Use this skill for the smoke test."),
      `${folder} has another skill`,
    );
  }

  daemon.kill("SIGTERM");
  const late = setTimeout(() => daemon?.kill("SIGKILL"), 15_000 * patience);
  const code = await daemon.exited;
  clearTimeout(late);
  must(code === 0, `the daemon did not stop cleanly: ${code}: ${await new Response(daemon.stderr).text()}`);
  daemon = undefined;
  console.log(
    `smoke passed: agentgate ${version}${
      command.length > 1
        ? ` on ${command
            .slice(0, -1)
            .map((w) => w.split("/").pop())
            .join(" ")}`
        : ""
    }`,
  );
} finally {
  if (daemon) {
    daemon.kill("SIGKILL");
    await daemon.exited;
  }
  rmSync(home, { recursive: true, force: true });
}
