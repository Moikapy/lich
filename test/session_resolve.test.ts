/**
 * resolve_session_path: latest by mtime, exact id, unique prefix, errors.
 */
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolve_session_path, SessionResolveError } from "../src/session/resolve.js";
import { TMP_BASE } from "./helpers/tmp_base.js";

const created: string[] = [];

async function make_session_dir(): Promise<string> {
  await mkdir(TMP_BASE, { recursive: true });
  const dir = await mkdtemp(path.join(TMP_BASE, "session-resolve-"));
  created.push(dir);
  return dir;
}

async function touch_jsonl(dir: string, id: string, mtime_sec: number): Promise<void> {
  const file_path = path.join(dir, `${id}.jsonl`);
  await writeFile(file_path, "", "utf8");
  await utimes(file_path, mtime_sec, mtime_sec);
}

afterEach(async () => {
  for (const dir of created.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("resolve_session_path", () => {
  it("resolves latest to the newest .jsonl by mtime", async () => {
    const dir = await make_session_dir();
    await touch_jsonl(dir, "old-1", 100);
    await touch_jsonl(dir, "new-2", 200);
    await touch_jsonl(dir, "mid-3", 150);
    await expect(resolve_session_path(dir, "latest")).resolves.toBe(path.join(dir, "new-2.jsonl"));
  });

  it("treats latest as the keyword even when a transcript is named latest", async () => {
    const dir = await make_session_dir();
    await touch_jsonl(dir, "latest", 100);
    await touch_jsonl(dir, "newer-turn", 300);
    await expect(resolve_session_path(dir, "latest")).resolves.toBe(path.join(dir, "newer-turn.jsonl"));
  });

  it("does not resume one session when the prefix is empty", async () => {
    const dir = await make_session_dir();
    await touch_jsonl(dir, "alpha", 100);
    await expect(resolve_session_path(dir, "")).rejects.toMatchObject({ name: "SessionResolveError", kind: "missing" });
    await touch_jsonl(dir, "beta", 200);
    await expect(resolve_session_path(dir, "")).rejects.toMatchObject({
      name: "SessionResolveError",
      kind: "ambiguous",
    });
  });

  it("resolves an exact session id", async () => {
    const dir = await make_session_dir();
    await touch_jsonl(dir, "m1abc-1-tui", 100);
    await touch_jsonl(dir, "m1abc-2-tui", 200);
    await expect(resolve_session_path(dir, "m1abc-1-tui")).resolves.toBe(path.join(dir, "m1abc-1-tui.jsonl"));
  });

  it("prefers exact id over a longer prefix match", async () => {
    const dir = await make_session_dir();
    await touch_jsonl(dir, "abc", 100);
    await touch_jsonl(dir, "abc-2", 200);
    await expect(resolve_session_path(dir, "abc")).resolves.toBe(path.join(dir, "abc.jsonl"));
  });

  it("resolves a unique filename prefix", async () => {
    const dir = await make_session_dir();
    await touch_jsonl(dir, "m1abc-1-tui", 100);
    await touch_jsonl(dir, "m2def-1-tui", 200);
    await expect(resolve_session_path(dir, "m1abc")).resolves.toBe(path.join(dir, "m1abc-1-tui.jsonl"));
  });

  it("errors when a prefix matches more than one session", async () => {
    const dir = await make_session_dir();
    await touch_jsonl(dir, "abc-1-tui", 100);
    await touch_jsonl(dir, "abc-2-tui", 200);
    await expect(resolve_session_path(dir, "abc")).rejects.toThrow(/ambiguous session prefix.*"abc".*abc-2-tui.*abc-1-tui/);
  });

  it("errors when missing and lists closest candidates by mtime", async () => {
    const dir = await make_session_dir();
    await touch_jsonl(dir, "keep-1", 100);
    await touch_jsonl(dir, "keep-2", 200);
    await expect(resolve_session_path(dir, "missing")).rejects.toThrow(
      /session not found: "missing".*candidates: keep-2, keep-1/,
    );
  });

  it("errors for latest when the session dir is empty and includes dir", async () => {
    const dir = await make_session_dir();
    try {
      await resolve_session_path(dir, "latest");
      expect.unreachable("expected resolve_session_path to throw");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message.includes(`session not found: "latest" in ${dir}`)).toBe(true);
      expect(message.includes("candidates: (none)")).toBe(true);
    }
  });

  it("propagates non-ENOENT readdir errors", async () => {
    const dir = await make_session_dir();
    const not_a_dir = path.join(dir, "plain-file");
    await writeFile(not_a_dir, "x", "utf8");
    await expect(resolve_session_path(not_a_dir, "latest")).rejects.toMatchObject({ code: "ENOTDIR" });
  });

  it("picks latest from real transcripts and skips directories, other files, and broken symlinks", async () => {
    const dir = await make_session_dir();
    await mkdir(path.join(dir, "decoy.jsonl"));
    await writeFile(path.join(dir, "notes.txt"), "nope", "utf8");
    await symlink(path.join(dir, "missing.jsonl"), path.join(dir, "gone.jsonl"));
    await touch_jsonl(dir, "real", 100);
    await expect(resolve_session_path(dir, "latest")).resolves.toBe(path.join(dir, "real.jsonl"));
    await expect(resolve_session_path(dir, "gone")).rejects.toBeInstanceOf(SessionResolveError);
  });

  it("reports a missing directory as session not found", async () => {
    const dir = await make_session_dir();
    const missing = path.join(dir, "no-such");
    await expect(resolve_session_path(missing, "latest")).rejects.toMatchObject({
      name: "SessionResolveError",
      kind: "missing",
    });
  });

  it("lists only the five newest candidates when a prefix is ambiguous", async () => {
    const dir = await make_session_dir();
    for (let index = 1; index <= 6; index += 1) {
      await touch_jsonl(dir, `a${index}`, index * 10);
    }
    try {
      await resolve_session_path(dir, "a");
      expect.unreachable("expected an ambiguous prefix");
    } catch (error) {
      expect(error).toMatchObject({ name: "SessionResolveError", kind: "ambiguous" });
      const message = error instanceof Error ? error.message : String(error);
      // Check only the listed ids: the message also carries the directory path,
      // which may contain "a1" by chance.
      expect(message.split("matches: ")[1]).toBe("a6, a5, a4, a3, a2");
    }
  });
});
