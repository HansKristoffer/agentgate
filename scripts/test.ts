// Every check there is, in parts: `bun scripts/test.ts [part or suite ...] [--release]`.
//   check        types, lint and the version in every file that has one
//   unit         the daemon's and the relay's own Blood tests
//   app          the app's own tests; on Linux they need the packages scripts/linux-app.sh names
//   relay-shell  builds dist/relay.wasm and runs the JS shell trap-safety and fuzz tests
// Without a name, all of them. `--release` optimizes what is tested as a release is. Each suite's output is in dist/test/.
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const logs = join(root, "dist/test");
type Suite = {
  part: "check" | "unit" | "app" | "relay-shell";
  name: string;
  run: string[];
};

const args = process.argv.slice(2);
const optimized = args.includes("--release") ? "--release" : "--dev";
const wanted = args.filter((a) => a !== "--release");

const suites: Suite[] = [
  { part: "check", name: "types", run: ["blood", "check"] },
  { part: "check", name: "lint", run: ["blood", "lint", "daemon/main.blood"] },
  { part: "check", name: "versions", run: ["bun", "scripts/test.ts", "--versions"] },
  { part: "unit", name: "daemon", run: ["blood", "test", optimized, "daemon"] },
  { part: "unit", name: "relay", run: ["blood", "test", optimized, "relay/tests"] },
  { part: "app", name: "app", run: ["blood", "test", "app"] },
  {
    part: "relay-shell",
    name: "relay-shell",
    run: ["bun", "test", "--preload", "./relay/worker/preload.ts", "./relay/worker/shell.test.ts"],
  },
  { part: "relay-shell", name: "relay-workers", run: ["bunx", "vitest", "run", "--root", "relay"] },
];

/** Release Please writes the version into every line it is told of; one that was missed would release a wrong one. */
async function versions() {
  const { version } = await Bun.file(join(root, "package.json")).json();
  const files = [
    "daemon/setup/update.blood",
    "daemon/package.blood",
    "app/local.blood",
    "app/package.blood",
    "relay/package.blood",
  ];
  const wrong = files.filter(
    (f) => /"(.*)",? \/\/ x-release-please-version$/m.exec(readFileSync(join(root, f), "utf8"))?.[1] !== version,
  );
  if (wrong.length) throw new Error(`package.json is at ${version}, and these are not: ${wrong.join(", ")}`);
}
if (wanted[0] === "--versions") {
  await versions();
  process.exit(0);
}

const picked = wanted.length ? suites.filter((s) => wanted.includes(s.part) || wanted.includes(s.name)) : suites;
const unknown = wanted.filter((w) => !suites.some((s) => s.part === w || s.name === w));
if (unknown.length) {
  console.error(
    `no such part or suite: ${unknown.join(", ")}\nparts: check unit app relay-shell\nsuites: ${suites.map((s) => s.name).join(" ")}`,
  );
  process.exit(2);
}
mkdirSync(logs, { recursive: true });

let failed = 0;
async function step(name: string, cmd: string[], env: Record<string, string> = {}) {
  const log = join(logs, `${name}.log`);
  const started = Date.now();
  const out = Bun.file(log);
  const child = Bun.spawn([join(import.meta.dir, "env.sh"), ...cmd], {
    cwd: root,
    env: { ...process.env, ...env },
    stdin: "ignore",
    stdout: out,
    stderr: out,
  });
  const code = await child.exited;
  const time = `${((Date.now() - started) / 1000).toFixed(1)} s`;
  if (code === 0) return void console.log(`ok      ${name}, ${time}`);
  failed++;
  console.log(
    `FAILED  ${name}, ${time}; the end of ${log}:\n${readFileSync(log, "utf8").split("\n").slice(-60).join("\n")}`,
  );
}

await step("packages", ["blood", "pkg", "fetch"]);
if (picked.some((s) => s.part === "relay-shell")) await step("build-relay", ["relay/build.sh"]);
for (const s of picked) {
  const env: Record<string, string> = {};
  if (s.part === "app" && process.platform === "linux") {
    const cc = Bun.spawnSync([join(import.meta.dir, "linux-app.sh")], { stderr: "inherit" });
    if (cc.exitCode !== 0) {
      failed++;
      console.log(`FAILED  ${s.name}: scripts/linux-app.sh ended with ${cc.exitCode}`);
      continue;
    }
    env.AGENTGATE_CC = cc.stdout.toString().trim();
  }
  await step(s.name, s.run, env);
}

const time = `${Math.round(process.uptime())} s`;
console.log(failed ? `${failed} failed, in ${time}` : `all passed in ${time}`);
process.exit(failed ? 1 : 0);
