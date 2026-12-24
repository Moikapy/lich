import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { edit_file_tool } from "../src/tools/builtin/edit_file.js";
import { write_file_tool } from "../src/tools/builtin/write_file.js";
import { default_tool_context } from "../src/tools/registry.js";
import { TMP_BASE } from "./helpers/tmp_base.js";

const real_lstat = fs.lstatSync;
const roots: string[] = [];

function install_lstat_spy(): void {
  vi.spyOn(fs, "lstatSync").mockImplementation((target, options) => {
    if (String(target).endsWith(`${path.sep}blocked.txt`)) {
      throw Object.assign(new Error("EACCES: permission denied, lstat"), { code: "EACCES" });
    }
    return real_lstat.call(fs, target, options);
  });
}

async function make_root(): Promise<string> {
  await mkdir(TMP_BASE, { recursive: true });
  const root = await mkdtemp(path.join(TMP_BASE, "eacces-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  vi.restoreAllMocks();
  const pending = roots.splice(0);
  for (const root of pending) {
    await rm(root, { recursive: true, force: true });
  }
});

describe("write and edit when lstat is not ENOENT", () => {
  it("does not create a file when lstat fails with EACCES", async () => {
    install_lstat_spy();
    const root = await make_root();
    const result = await write_file_tool.execute(
      { path: "blocked.txt", content: "SECRET_BODY" },
      default_tool_context(root),
    );
    expect(result.ok).toBe(false);
    expect(result.output).toBe("");
    expect(result.error?.includes("EACCES")).toBe(true);
    expect(result.error?.includes("SECRET_BODY")).toBe(false);
    await expect(readFile(path.join(root, "blocked.txt"), "utf8")).rejects.toThrow();
  });

  it("still writes a missing leaf whose lstat is ENOENT", async () => {
    install_lstat_spy();
    const root = await make_root();
    const result = await write_file_tool.execute(
      { path: "open.txt", content: "kept" },
      default_tool_context(root),
    );
    expect(result.ok).toBe(true);
    expect(await readFile(path.join(root, "open.txt"), "utf8")).toBe("kept");
  });

  it("does not edit a file when lstat fails with EACCES", async () => {
    install_lstat_spy();
    const root = await make_root();
    await writeFile(path.join(root, "blocked.txt"), "keep SECRET_BODY", "utf8");
    const result = await edit_file_tool.execute(
      { path: "blocked.txt", old_string: "keep", new_string: "drop" },
      default_tool_context(root),
    );
    expect(result.ok).toBe(false);
    expect(result.output).toBe("");
    expect(result.error?.startsWith("not_found")).toBe(false);
    expect(result.error?.includes("EACCES")).toBe(true);
    expect(result.error?.includes("SECRET_BODY")).toBe(false);
    expect(await readFile(path.join(root, "blocked.txt"), "utf8")).toBe("keep SECRET_BODY");
  });
});
