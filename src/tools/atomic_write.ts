/**
 * Replace a text file by writing a sibling temp file and renaming it over the
 * destination. `writeFile` on the destination truncates first, so a full disk
 * or a crash mid-write destroys the previous contents.
 */
import { chmod, rename, rm, stat, writeFile } from "node:fs/promises";
import { is_enoent } from "../util/fs.js";

let temp_counter = 0;

function temp_path(file_path: string): string {
  temp_counter += 1;
  return `${file_path}.${process.pid}.${temp_counter}.tmp`;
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
  try {
    await writeFile(temp, text, { encoding: "utf8", flag: "wx", mode: bits });
    if (bits !== undefined) {
      await chmod(temp, bits);
    }
    await rename(temp, file_path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}
