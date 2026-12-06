import {
  closeSync,
  copyFileSync,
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
import type { z } from "zod";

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

/** A tool's JSON config file about to be edited, parsed; `{}` when it does not exist yet. A file that does not parse
 * throws, so an edit never replaces what it could not read. */
export const readJsonFile = (file: string): unknown => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});

/** A file's text, or undefined when it is missing or unreadable. */
export function readText(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** A JSON file that fits `schema`, or undefined when it is missing, unreadable or does not fit: for files another tool
 * owns, which agentgate only reads. */
export function readJson<S extends z.ZodType>(file: string, schema: S): z.infer<S> | undefined {
  try {
    return schema.safeParse(JSON.parse(readFileSync(file, "utf8"))).data;
  } catch {
    return undefined;
  }
}

/** Writes `value` as indented JSON, through atomicWrite. */
export const writeJson = (file: string, value: unknown) => atomicWrite(file, JSON.stringify(value, null, 2) + "\n");

/** Keeps a file as it was before agentgate's first change to it, beside it as `.before-agentgate`. */
export function backupOriginal(file: string) {
  const backup = `${file}.before-agentgate`;
  if (existsSync(file) && !existsSync(backup)) copyFileSync(file, backup);
}
