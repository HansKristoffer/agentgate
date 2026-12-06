import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made: string[] = [];
/** A temporary folder; a test file that makes them runs `afterAll(removeTmp)`. */
export const tmp = (prefix = "agentgate-test-") => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
};
export const removeTmp = () => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
};
