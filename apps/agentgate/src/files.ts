import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";

/** Replace a file only after its complete contents have reached disk, through a temp file in the same folder (which
 * buncargo's store relies on). The file is private unless `mode` says otherwise, such as 0o755 for an executable. */
export function atomicWrite(file: string, content: string | Uint8Array, mode?: number) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    if (mode !== undefined) fchmodSync(fd, mode);
    writeFileSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, file);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {
      // After a rename the temp name is gone; this only removes a file a failed write left behind.
    }
  }
}

/** `~` or a leading `~/` as the user's home. */
export const expandHome = (path: string) => path.replace(/^~(?=\/|$)/, homedir());

/** A tool's JSON config file, parsed; `{}` when it does not exist yet. */
export const readJsonFile = (file: string): unknown => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
