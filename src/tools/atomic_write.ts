/**
 * Replace a text file by writing a sibling temp file and renaming it over the
 * destination. `writeFile` on the destination truncates first, so a full disk
 * or a crash mid-write destroys the previous contents.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { is_enoent } from "../util/fs.js";

/** Sibling temp name. Not derived from the target, whose name may be at the length limit. */
function temp_path(file_path: string): string {
  return path.join(path.dirname(file_path), `.lich-${randomBytes(8).toString("hex")}.tmp`);
}

async function existing_mode(file_path: string): Promise<number | undefined> {
  try {
    return (await stat(file_path)).mode;
  } catch (error) {
    if (is_enoent(error) === true) {
      return undefined;
    }
    throw error;
  }
}

/** Write `text` to `file_path`, keeping the previous inode until the rename. */
export async function write_text_atomic(file_path: string, text: string): Promise<void> {
  const temp = temp_path(file_path);
  const mode = await existing_mode(file_path);
  const bits = mode === undefined ? undefined : mode & 0o777;
  if (mode !== undefined) {
    // rename() ignores the target's own mode; a read-only file must stay refused.
    await access(file_path, constants.W_OK);
  }
  try {
    await writeFile(temp, text, { encoding: "utf8", flag: "wx", mode: bits });
    if (bits !== undefined) {
      await chmod(temp, bits);
    }
    await rename(temp, file_path);
  } catch (error) {
    // EEXIST: another writer owns that name, so it is not ours to delete.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      await rm(temp, { force: true });
    }
    throw error;
  }
}
