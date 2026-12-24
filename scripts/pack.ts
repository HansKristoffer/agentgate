// Makes a release of the binaries in dist/: SHA256SUMS, THIRD-PARTY-NOTICES.txt and the npm packages, one per platform
// plus `@hanskristoffer/agentpool`, which depends on all of them optionally and runs the one npm installed.
//   bun scripts/pack.ts                 all four platforms
//   bun scripts/pack.ts --publish       the same, and publishes the packages (only the release workflow does)
//   bun scripts/pack.ts linux-x64 ...   only these, to try them here
//   bun scripts/pack.ts --notices       only THIRD-PARTY-NOTICES.txt, for the Mac app
// Only binaries that scripts/check.ts passed are packed.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const dist = join(root, "dist");
const args = process.argv.slice(2);
const publish = args.includes("--publish");
const only = args.filter((a) => !["--publish", "--notices"].includes(a));
const ALL = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"];
const targets = only.length ? only : ALL;
if (targets.some((t) => !ALL.includes(t)) || (publish && only.length))
  throw new Error("usage: bun scripts/pack.ts [--publish | --notices | <target> ...]");
const { version } = await Bun.file(join(root, "package.json")).json();

// What is in the binaries. Blood's notices come with the compiler that built them.
const found = Bun.spawnSync([join(import.meta.dir, "env.sh"), "sh", "-c", "command -v blood"]);
const bloodBin = found.stdout.toString().trim();
if (found.exitCode !== 0 || !bloodBin)
  throw new Error(`cannot locate blood via scripts/env.sh: ${found.stderr.toString().trim()}`);
const compiler = resolve(bloodBin, "..");
const text = (path: string) => readFileSync(path, "utf8").trim();
mkdirSync(dist, { recursive: true });
const notices = join(dist, "THIRD-PARTY-NOTICES.txt");
writeFileSync(
  notices,
  [
    "agentgate contains the following work of others.",
    `Blood's standard library and packages\n\n${text(join(compiler, "LICENSE"))}`,
    text(join(compiler, "THIRD-PARTY-NOTICES.md")),
    `Unicode data, as named above\n\n${text(join(compiler, "UNICODE-LICENSE.txt"))}`,
    `musl, in the Linux binaries\n\n${text(join(root, "licenses/musl.txt"))}`,
    `Lucide's icons, in the Mac app\n\n${text(join(root, "licenses/lucide.txt"))}`,
  ].join(`\n\n${"=".repeat(80)}\n\n`) + "\n",
);

if (args.includes("--notices")) process.exit(0);

const sums: string[] = [];
for (const target of targets) {
  const file = join(dist, `agentgate-${target}`);
  const sum = new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex");
  const checked = existsSync(`${file}.checked`) ? text(`${file}.checked`) : "";
  if (sum !== checked) throw new Error(`${file} is not the binary scripts/check.ts passed`);
  sums.push(`${sum}  agentgate-${target}`);
}
writeFileSync(join(dist, "SHA256SUMS"), `${sums.join("\n")}\n`);

const homepage = "https://github.com/HansKristoffer/agentgate#readme";
const shared = {
  version,
  license: "UNLICENSED",
  repository: { type: "git", url: "git+https://github.com/HansKristoffer/agentgate.git" },
  homepage,
  bugs: { url: "https://github.com/HansKristoffer/agentgate/issues" },
  files: ["bin", "THIRD-PARTY-NOTICES.txt"],
};
const npm = join(dist, "npm");
rmSync(npm, { recursive: true, force: true });
const artifacts = join(npm, "artifacts");
mkdirSync(artifacts, { recursive: true });
const names: string[] = [];
function make(
  name: string,
  manifest: object,
  readme: string,
  program: string,
  from: { file: string } | { text: string },
) {
  const dir = join(npm, name);
  mkdirSync(join(dir, "bin"), { recursive: true });
  const bin = join(dir, "bin", program);
  if ("file" in from) copyFileSync(from.file, bin);
  else writeFileSync(bin, from.text);
  chmodSync(bin, 0o755);
  copyFileSync(notices, join(dir, "THIRD-PARTY-NOTICES.txt"));
  writeFileSync(join(dir, "README.md"), readme);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...shared, ...manifest }, null, 2));
  names.push(name);
}
for (const target of targets) {
  const [os, cpu] = target.split("-");
  const name = `agentpool-${target}`;
  make(
    name,
    { name, description: `agentgate binary for ${target}`, os: [os], cpu: [cpu], preferUnplugged: true },
    `# ${name}\n\nPlatform binary for [Agentgate](${homepage}). Install \`@hanskristoffer/agentpool\` to select the right binary automatically.\n`,
    "agentgate",
    { file: join(dist, `agentgate-${target}`) },
  );
}
// Last, so that it never points at packages that are not there yet. It lists all four whatever is packed here.
make(
  "agentpool",
  {
    name: "@hanskristoffer/agentpool",
    description: "Pools Claude and Codex subscriptions, hosts MCP servers per repo, and shares them between machines.",
    engines: { node: ">=20" },
    bin: { agentpool: "bin/agentpool.js", agentgate: "bin/agentpool.js" },
    optionalDependencies: Object.fromEntries(ALL.map((target) => [`agentpool-${target}`, version])),
  },
  readFileSync(join(root, "README.md"), "utf8"),
  "agentpool.js",
  {
    text: `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const pkg = \`agentpool-\${process.platform}-\${process.arch}\`;
let binary;
try { binary = require.resolve(\`\${pkg}/bin/agentgate\`); }
catch { console.error(\`agentpool: \${pkg} is not installed; this platform may be unsupported (macOS/Linux, x64/arm64), or optional dependencies were skipped.\`); process.exit(1); }
const child = spawnSync(binary, process.argv.slice(2), { stdio: "inherit" });
if (child.error) throw child.error;
if (child.signal) process.kill(process.pid, child.signal);
process.exit(child.status ?? 1);
`,
  },
);

for (const name of names) {
  const dir = join(npm, name);
  const packed = Bun.spawnSync(["npm", "pack", "--json", "--ignore-scripts", "--pack-destination", artifacts], {
    cwd: dir,
  });
  if (packed.exitCode !== 0) throw new Error(`cannot pack ${name}: ${packed.stderr}`);
  const [artifact] = JSON.parse(packed.stdout.toString());
  const inside = artifact.files.map((f: { path: string }) => f.path);
  if (
    ![name === "agentpool" ? "bin/agentpool.js" : "bin/agentgate", "README.md", "THIRD-PARTY-NOTICES.txt"].every((f) =>
      inside.includes(f),
    )
  )
    throw new Error(`${name} lacks a file: ${inside}`);
  console.log(`packed ${artifact.name}@${version}, ${(artifact.size / 1e6).toFixed(1)} MB`);
  if (!publish) continue;
  // A version already on npm is skipped, so a failed release can be run again.
  const existing = await fetch(`https://registry.npmjs.org/${encodeURIComponent(artifact.name)}/${version}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (existing.ok) {
    console.log(`${artifact.name}@${version} is already published`);
    continue;
  }
  if (existing.status !== 404)
    throw new Error(`cannot check ${artifact.name}: the registry answered ${existing.status}`);
  const sent = Bun.spawnSync(
    ["npm", "publish", join(artifacts, artifact.filename), "--ignore-scripts", "--access", "public", "--provenance"],
    { cwd: dir, stdio: ["inherit", "inherit", "inherit"] },
  );
  if (sent.exitCode !== 0) process.exit(1);
}
