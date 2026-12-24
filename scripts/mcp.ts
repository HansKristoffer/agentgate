// Builds `agentgate mcp` (apps/agentgate/blood) into dist/mcp for the platforms this machine can build:
//   bun scripts/mcp.ts [--test] [<os>-<cpu> ...]
// `--test` runs its unit tests first. The build scripts and the tests call `mcpProgram`, which builds only what is
// missing or out of date.
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const source = join(root, "apps/agentgate/blood");
/** Not `.blood`, the folder Blood keeps its database in. */
const files = () => readdirSync(source).filter((name) => /^\w+\.blood$/.test(name));
const host = `${process.platform}-${process.arch}`;

/** The Blood release we build with, and its archives by our name for the machine they run on. The hashes are the pin:
 * what this compiler builds handles every session's tools. package.blood names the version too. */
const BLOOD = "0.0.21";
const ARCHIVES: Record<string, { name: string; sha256: string }> = {
  "linux-x64": {
    name: "linux-x86_64",
    sha256: "d04da5052614a835d88a8b8f8e6a49d1a0351bdb8d20b0428f71d397247ab53c",
  },
  "linux-arm64": {
    name: "linux-arm64",
    sha256: "6b64e1616218c160e4d42788cf559bff881f454b457e60e7df96f60ffa298870",
  },
  "darwin-arm64": {
    name: "macos-arm64",
    sha256: "6e9ab48ee402bbec2d22ac5fcf414ab01d2fe5faec5a52c6204df1d299245f5a",
  },
};

/** Our targets as Blood names them. On Linux with musl, whose programs carry their C library: one built against this
 * machine's glibc would not start on a distribution with an older one. */
const TRIPLES: Record<string, string> = {
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
};
/** Without it no program compiles for an Intel Mac: https://github.com/anomalyco/blood/issues/179. */
const OPTIONS: Record<string, string[]> = { "darwin-x64": ["--lto", "full"] };
const buildable = Object.keys(TRIPLES).filter((t) => t === host || (host === "darwin-arm64" && t === "darwin-x64"));

const env = {
  ...process.env,
  BLOOD_HOME: join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "agentgate", `blood-${BLOOD}`),
  BLOOD_TOOLCHAIN: "local",
  BLOOD_CALLS: "off",
  // The oldest machines we support, not this one.
  BLOOD_CPU: "generic",
  MACOSX_DEPLOYMENT_TARGET: "13.0",
};

/** The compiler, downloaded on first use. */
async function compiler(): Promise<string> {
  const dir = join(env.BLOOD_HOME, "compiler");
  const blood = join(dir, "blood");
  if (existsSync(blood)) return blood;
  const archive = ARCHIVES[host];
  if (!archive) throw new Error(`agentgate mcp cannot be built on ${host}: Blood has no compiler for it`);
  console.log(`downloading Blood ${BLOOD}`);
  const file = `blood-${BLOOD}-${archive.name}.tar.gz`;
  const response = await fetch(`https://github.com/anomalyco/blood/releases/download/v${BLOOD}/${file}`);
  if (!response.ok) throw new Error(`cannot download ${file}: HTTP ${response.status}`);
  const bytes = await response.arrayBuffer();
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  if (sha256 !== archive.sha256) throw new Error(`${file} is not the release we pinned: its SHA-256 is ${sha256}`);
  mkdirSync(env.BLOOD_HOME, { recursive: true });
  const fresh = mkdtempSync(join(env.BLOOD_HOME, "new-"));
  await Bun.write(join(fresh, file), bytes);
  await run(["tar", "-xzf", join(fresh, file), "-C", fresh], fresh);
  rmSync(join(fresh, file));
  // Another build may have been first.
  if (!existsSync(blood)) renameSync(fresh, dir);
  return blood;
}

async function run(cmd: string[], cwd: string) {
  const child = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0)
    throw new Error(
      `building agentgate mcp failed. It needs Clang 16 or later${process.platform === "linux" ? ", and musl (apt install clang musl-dev)" : ""}.\n${out}${err}`,
    );
}

/** What a build depends on: the source and the compiler. */
async function stamp() {
  const hash = new Bun.CryptoHasher("sha256").update(BLOOD);
  for (const name of files().sort()) hash.update(name).update(await Bun.file(join(source, name)).bytes());
  // This file too: its options shape the program.
  return hash.update(await Bun.file(import.meta.path).bytes()).digest("hex");
}

/** `fn` in a copy of the source, as Blood keeps its database beside it and several builds may run at once. */
async function inCopy(fn: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "agentgate-mcp-"));
  try {
    for (const name of files()) cpSync(join(source, name), join(dir, name));
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The program for a target such as `linux-x64`, built when it is missing or older than its source. */
export async function mcpProgram(target: string): Promise<string> {
  const file = join(root, "dist/mcp", `agentgate-mcp-${target}`);
  const wanted = await stamp();
  const built = Bun.file(`${file}.stamp`);
  if (existsSync(file) && (await built.exists()) && (await built.text()) === wanted) return file;
  if (!buildable.includes(target))
    throw new Error(
      `${file} is missing or out of date, and ${host} cannot build it. The release builds it on ${target}`,
    );
  const blood = await compiler();
  mkdirSync(join(root, "dist/mcp"), { recursive: true });
  await inCopy(async (dir) => {
    await run(
      [
        blood,
        "build",
        "shim.main",
        "--target",
        TRIPLES[target]!,
        ...(OPTIONS[target] ?? []),
        "-o",
        join(dir, "program"),
      ],
      dir,
    );
    chmodSync(join(dir, "program"), 0o755);
    const fresh = `${file}.${process.pid}`;
    cpSync(join(dir, "program"), fresh);
    renameSync(fresh, file);
    await Bun.write(built, wanted);
  });
  return file;
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.includes("--test")) {
    const blood = await compiler();
    await inCopy(async (dir) => {
      await run([blood, "check"], dir);
      await run([blood, "test"], dir);
    });
  }
  const targets = args.filter((a) => a !== "--test");
  for (const target of targets.length ? targets : buildable) console.log(await mcpProgram(target));
}
