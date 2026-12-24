// Whether a built binary may be released: `bun scripts/check.ts <target>`, which scripts/build.sh runs after each build.
// `agentgate update` up to 0.57 puts whatever it downloaded in place of the old binary without starting it, so a binary
// that a supported machine cannot run would take the daemon there down until someone installs another by hand. A binary
// that passes gets its hash in dist/agentgate-<target>.checked, without which scripts/pack.ts makes no release.
import { rmSync } from "node:fs";
import { join } from "node:path";

const target = process.argv[2]!;
const file = join(import.meta.dir, "../dist", `agentgate-${target}`);
const receipt = `${file}.checked`;
rmSync(receipt, { force: true });
const bytes = Buffer.from(await Bun.file(file).arrayBuffer());
function refuse(why: string): never {
  console.error(`${file} must not be released: ${why}`);
  process.exit(1);
}
const run = (...cmd: string[]) => Bun.spawnSync(cmd, { stdout: "inherit", stderr: "inherit" }).exitCode === 0;
const said = (...cmd: string[]) => Bun.spawnSync(cmd).stdout.toString();
const smoke = (...emulator: string[]) => {
  if (!run("bun", join(import.meta.dir, "smoke.ts"), file, ...emulator))
    refuse(`it fails on ${emulator.join(" ") || "this machine"}`);
};

/** A 64-bit little-endian ELF program for `machine` that needs nothing from the system it runs on. */
function mustBeStatic(machine: number) {
  if (bytes.readUInt32BE(0) !== 0x7f454c46 || bytes[4] !== 2 || bytes[5] !== 1)
    refuse("it is not a 64-bit ELF program");
  if (bytes.readUInt16LE(18) !== machine) refuse("it is for another CPU");
  const [at, size, count] = [Number(bytes.readBigUInt64LE(32)), bytes.readUInt16LE(54), bytes.readUInt16LE(56)];
  // PT_DYNAMIC and PT_INTERP: libraries, and the loader that finds them.
  for (let i = 0; i < count; i++)
    if ([2, 3].includes(bytes.readUInt32LE(at + i * size))) refuse("it needs the system's C library");
}
/** Signed whole, for `cpu`, and for macOS 13 at the latest. */
function mustRunOnMac(cpu: string) {
  if (said("lipo", "-archs", file).trim() !== cpu) refuse("it is for another CPU");
  const oldest = /minos (\d+)/.exec(said("otool", "-l", file))?.[1];
  if (!oldest || Number(oldest) > 13) refuse(`it needs macOS ${oldest}`);
  if (!run("codesign", "--verify", "--strict", file)) refuse("its signature is broken");
}

const native = `${process.platform}-${process.arch}` === target;
if (target === "linux-x64") {
  mustBeStatic(62);
  // The first 64-bit PCs, without AVX, SSE4 or POPCNT.
  smoke("qemu-x86_64-static", "-cpu", "qemu64");
} else if (target === "linux-arm64") {
  mustBeStatic(183);
  // Armv8.0, as in a Raspberry Pi 3 and 4: no atomics or dot product.
  smoke("qemu-aarch64-static", "-cpu", "cortex-a53");
} else if (target === "darwin-arm64") mustRunOnMac("arm64");
else if (target === "darwin-x64") {
  mustRunOnMac("x86_64");
  smoke("arch", "-x86_64");
} else refuse("there is no such target");
if (native) smoke();
await Bun.write(receipt, `${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}\n`);
