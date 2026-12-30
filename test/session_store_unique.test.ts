/**
 * open_session must fail closed when every candidate path is already taken,
 * and must not create a file it could not prove unique.
 */
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const access = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, access };
});

import { open_session } from "../src/session/store.js";
import { TMP_BASE } from "./helpers/tmp_base.js";

const created: string[] = [];

afterEach(async () => {
  access.mockClear();
  for (const dir of created.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("open_session unique path", () => {
  it("fails closed after every candidate id is already taken", async () => {
    await mkdir(TMP_BASE, { recursive: true });
    const dir = await mkdtemp(path.join(TMP_BASE, "session-collide-"));
    created.push(dir);
    await expect(open_session(dir, "alpha")).rejects.toThrow(/^could not create unique session file in /);
    expect(access).toHaveBeenCalledTimes(8);
    const names = await readdir(dir);
    expect(names.filter((name) => name.endsWith(".jsonl"))).toEqual([]);
  });
});
