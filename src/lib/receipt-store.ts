// Receipt files on this computer: Bagman's data folder, receipts/, each file named by its SHA-256 and its kind. The
// same file added twice is kept once. Nothing outside that folder is read or written, and only names FILE_NAME takes.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FILE_NAME, type FileKind } from "./receipts.ts";

export const receiptsDir = () => join(process.env.BAGMAN_DATA_DIR || join(process.cwd(), ".bagman-data"), "receipts");

export function saveFile(data: Uint8Array, ext: FileKind["ext"], dir = receiptsDir()): string {
  const name = `${createHash("sha256").update(data).digest("hex")}.${ext}`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, name);
  if (!existsSync(path)) {
    writeFileSync(`${path}.tmp`, data, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
  return name;
}

export function readStored(name: string, dir = receiptsDir()): Buffer | null {
  if (!FILE_NAME.test(name)) return null;
  try { return readFileSync(join(dir, name)); } catch { return null; }
}

/** Removes a file no receipt uses any more. `inUse` is every file name still listed on a receipt. */
export function dropUnused(names: string[], inUse: Set<string>, dir = receiptsDir()) {
  for (const n of names) if (FILE_NAME.test(n) && !inUse.has(n)) { try { unlinkSync(join(dir, n)); } catch { /* already gone */ } }
}
