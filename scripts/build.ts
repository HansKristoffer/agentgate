import { mkdirSync } from "node:fs";
import { compile, run, TARGETS } from "./targets.ts";
// Releases sign the macOS binaries with the Developer ID. An ad-hoc signed binary is a new app to macOS after every
// update, so it asks again for privacy grants such as access to ~/Documents, which a headless server cannot answer.
const identity = process.env.APPLE_SIGNING_IDENTITY;
// Paths are relative to the repository root, where `bun run build` runs and where run() starts commands.
mkdirSync("dist", { recursive: true });
const checksums: string[] = [];
for (const target of Object.values(TARGETS)) {
  const file = `agentgate-${target}`;
  await compile(target, `dist/${file}`);
  if (identity && target.startsWith("darwin-")) {
    await run(["codesign", "--force", "--timestamp", "--identifier", "agentgate", "--sign", identity, `dist/${file}`]);
  }
  checksums.push(
    `${new Bun.CryptoHasher("sha256").update(await Bun.file(`dist/${file}`).arrayBuffer()).digest("hex")}  ${file}`,
  );
}
await Bun.write("dist/SHA256SUMS", checksums.join("\n") + "\n");
