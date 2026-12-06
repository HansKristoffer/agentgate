import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const asset = `agentgate-${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** install.sh in a scratch folder, with a fake curl that answers the latest release with `binary` and `sums`. */
function installer() {
  const dir = mkdtempSync(join(tmpdir(), "agentgate-installer-")),
    commands = join(dir, "commands"),
    dest = join(dir, "bin");
  mkdirSync(commands);
  mkdirSync(dest);
  // A shell script, not a Bun one: install.sh calls curl three times per run.
  writeFileSync(
    join(commands, "curl"),
    `#!/bin/sh
for arg; do url=$arg; done
case "$url" in
  */latest) printf 'https://github.com/test/agentgate/releases/tag/v-test' ;;
  *) while [ "$1" != -o ]; do shift; done; case "$url" in */SHA256SUMS) cp "${dir}/sums" "$2" ;; *) cp "${dir}/binary" "$2" ;; esac ;;
esac
`,
  );
  chmodSync(join(commands, "curl"), 0o700);
  const release = (binary: string, sum = sha256(binary)) => {
    writeFileSync(join(dir, "binary"), binary);
    writeFileSync(join(dir, "sums"), `${sum}  ${asset}\n`);
  };
  const run = (args: string[] = [], env: Record<string, string> = {}) =>
    Bun.spawnSync(["sh", join(import.meta.dir, "..", "..", "..", "install.sh"), ...args], {
      env: { ...process.env, PATH: `${commands}:${process.env.PATH}`, AGENTGATE_BIN_DIR: dest, ...env },
      stdout: "pipe",
      stderr: "pipe",
    }).exitCode;
  return { dir, dest, release, run, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("installer verifies checksums and preserves the installed binary after corrupt downloads", () => {
  const { dest, release, run, cleanup } = installer();
  try {
    release("new-binary");
    expect(run([], { AGENTGATE_REPO: "test/agentgate" })).toBe(0);
    expect(readFileSync(join(dest, "agentgate"), "utf8")).toBe("new-binary");
    writeFileSync(join(dest, "agentgate"), "previous-binary");
    release("new-binary", "0".repeat(64));
    expect(run([], { AGENTGATE_REPO: "test/agentgate" })).not.toBe(0);
    expect(readFileSync(join(dest, "agentgate"), "utf8")).toBe("previous-binary");
    expect(readdirSync(dest)).toEqual(["agentgate"]);
  } finally {
    cleanup();
  }
});

test("installer with join arguments initializes, joins and starts the service", () => {
  const { dir, release, run, cleanup } = installer();
  const log = join(dir, "calls");
  try {
    release(`#!/bin/sh\necho "$*" >> ${log}\n`);
    expect(run(["join", "agr1.invite"], { AGENTGATE_NAME: "" })).toBe(0);
    expect(readFileSync(log, "utf8")).toBe("init\njoin agr1.invite\nservice install\n");
    rmSync(log);
    expect(run(["join", "agr1.invite"], { AGENTGATE_NAME: "mac-mini" })).toBe(0);
    expect(readFileSync(log, "utf8")).toStartWith("init --name mac-mini\njoin agr1.invite\n");
  } finally {
    cleanup();
  }
});
