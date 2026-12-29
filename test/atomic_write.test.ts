import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { TMP_BASE } from "./helpers/tmp_base.js";

const TEMP_HEX = "aabbccddeeff0011";
const random_bytes = vi.hoisted(() => vi.fn(() => Buffer.from(TEMP_HEX, "hex")));

vi.mock("node:crypto", async (import_original) => {
  const actual = await import_original<typeof import("node:crypto")>();
  return { ...actual, randomBytes: random_bytes };
});

const { write_text_atomic } = await import("../src/tools/atomic_write.js");

const fixture_dirs: string[] = [];

async function fixture_dir(): Promise<string> {
  await mkdir(TMP_BASE, { recursive: true });
  const dir = await mkdtemp(path.join(TMP_BASE, "atomic-exist-"));
  fixture_dirs.push(dir);
  return dir;
}

describe("write_text_atomic EEXIST", () => {
  it("does not delete a colliding temp file owned by another writer", async () => {
    const dir = await fixture_dir();
    const target = path.join(dir, "note.txt");
    const temp = path.join(dir, `.lich-${TEMP_HEX}.tmp`);
    await writeFile(target, "old\n");
    await writeFile(temp, "owned-by-other\n");
    await expect(write_text_atomic(target, "new\n")).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(temp, "utf8")).toBe("owned-by-other\n");
    expect(await readFile(target, "utf8")).toBe("old\n");
  });
});

afterEach(async () => {
  for (const dir of fixture_dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});
