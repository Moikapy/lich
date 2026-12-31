import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chmodSync, linkSync, statSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, unlink, rmdir, writeFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import { write_text_atomic } from "../src/tools/atomic_write.js";
import { clamp_int_arg } from "../src/tools/builtin/fetch_url.js";
import { read_file_tool } from "../src/tools/builtin/read_file.js";
import {
  assert_file_tool_access,
  clamp_output,
  DEFAULT_MAX_OUTPUT_CHARS,
  optional_boolean_arg,
  optional_number_arg,
  optional_string_arg,
  require_string_arg,
  resolve_safe_path,
  with_timeout,
} from "../src/tools/guard.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { default_tool_context, ToolRegistry } from "../src/tools/registry.js";
import { builtin_toolset, register_builtin_tools } from "../src/tools/builtin/index.js";
import { grep_files_tool } from "../src/tools/builtin/grep_files.js";
import { scrub_spawn_env, terminal_tool } from "../src/tools/builtin/terminal.js";
import type { Tool, ToolContext, ToolResult } from "../src/tools/types.js";
import { TMP_BASE } from "./helpers/tmp_base.js";

let tmp_root: string;

function make_tool(name: string, run: (args: Record<string, unknown>, context: ToolContext) => Promise<ToolResult>): Tool {
  return {
    name,
    description: `fake ${name}`,
    parameters: { type: "object" },
    execute: run,
  };
}

async function write_temp(root: string, relative: string, content: string | Buffer): Promise<void> {
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

async function read_temp(root: string, relative: string): Promise<string> {
  return readFile(path.join(root, relative), "utf8");
}

/** Iterative (stack-based) delete of a directory tree; never throws. */
async function iter_rm(root: string): Promise<void> {
  const dirs: string[] = [];
  const files: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      continue;
    }
    let entries: Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      files.push(current);
      continue;
    }
    dirs.push(current);
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory() === true) {
        stack.push(full);
      } else {
        files.push(full);
      }
    }
  }
  for (const file of files) {
    await rm_quiet(file, true);
  }
  for (let index = dirs.length - 1; index >= 0; index -= 1) {
    const dir = dirs[index];
    if (dir !== undefined) {
      await rm_quiet(dir, false);
    }
  }
}

async function rm_quiet(target: string, is_file: boolean): Promise<void> {
  try {
    if (is_file === true) {
      await unlink(target);
    } else {
      await rmdir(target);
    }
  } catch {
    // best-effort cleanup only
  }
}

function make_executor(registry: ToolRegistry): ToolExecutor {
  return new ToolExecutor(registry, { work_dir: tmp_root, env: {} });
}

beforeAll(async () => {
  await mkdir(TMP_BASE, { recursive: true });
  tmp_root = await mkdtemp(path.join(TMP_BASE, "tools-"));
});

/** Dirs created outside tmp_root by the symlink tests. */
const outside_dirs: string[] = [];

afterAll(async () => {
  await iter_rm(tmp_root);
  for (const dir of outside_dirs) {
    await iter_rm(dir);
  }
});

describe("guard", () => {
  it("resolve_safe_path rejects escapes", () => {
    expect(() => resolve_safe_path(tmp_root, "../../etc/passwd")).toThrow(/path_escape/);
    expect(() => resolve_safe_path(tmp_root, "/etc/passwd")).toThrow(/path_escape/);
  });

  it("resolve_safe_path accepts a name that only starts with two dots", () => {
    expect(resolve_safe_path(tmp_root, "..notes.txt")).toBe(path.join(tmp_root, "..notes.txt"));
    expect(() => resolve_safe_path(tmp_root, "..")).toThrow(/path_escape/);
  });

  it("resolve_safe_path accepts inside paths", () => {
    const relative = resolve_safe_path(tmp_root, "./sub/file.txt");
    expect(relative.startsWith(tmp_root) === true).toBe(true);
    const absolute = resolve_safe_path(tmp_root, path.join(tmp_root, "inner.txt"));
    expect(absolute.startsWith(tmp_root) === true).toBe(true);
  });

  it("require_string_arg errors on missing/empty/non-string", () => {
    expect(() => require_string_arg({}, "path")).toThrow(/missing_arg: path/);
    expect(() => require_string_arg({ path: "" }, "path")).toThrow(/missing_arg: path/);
    expect(() => require_string_arg({ path: 5 }, "path")).toThrow(/missing_arg: path/);
    expect(require_string_arg({ path: "x" }, "path")).toBe("x");
  });

  it("optional args coerce or fall back", () => {
    expect(optional_number_arg({ n: 7 }, "n", 1)).toBe(7);
    expect(optional_number_arg({ n: "x" }, "n", 1)).toBe(1);
    expect(optional_boolean_arg({ b: true }, "b", false)).toBe(true);
    expect(optional_boolean_arg({ b: false }, "b", true)).toBe(false);
    expect(optional_boolean_arg({ b: "true" }, "b", false)).toBe(false);
    expect(optional_boolean_arg({}, "b", false)).toBe(false);
    expect(optional_number_arg({ n: Number.NaN }, "n", 8)).toBe(8);
    expect(optional_number_arg({ n: Number.POSITIVE_INFINITY }, "n", 8)).toBe(8);
    expect(optional_string_arg({ path: "" }, "path", ".")).toBe(".");
    expect(optional_string_arg({ path: 1 }, "path", ".")).toBe(".");
  });

  it("clamp_int_arg floors into 1..max and ignores non-finite values", () => {
    expect(clamp_int_arg({}, "n", 20, 100)).toBe(20);
    expect(clamp_int_arg({ n: 0 }, "n", 20, 100)).toBe(1);
    expect(clamp_int_arg({ n: 2.9 }, "n", 20, 100)).toBe(2);
    expect(clamp_int_arg({ n: 101 }, "n", 20, 100)).toBe(100);
    expect(clamp_int_arg({ n: "3" }, "n", 20, 100)).toBe(20);
    expect(clamp_int_arg({ n: Number.NaN }, "n", 0, 100)).toBe(1);
  });

  it("clamp_output truncates via truncate_text", () => {
    const long = "x".repeat(25000);
    const clamped = clamp_output(long, 100);
    expect(clamped.length < 25000).toBe(true);
    expect(clamped.startsWith("xxx") === true).toBe(true);
    expect(clamped.includes("truncated") === true).toBe(true);
  });

  it("with_timeout rejects quickly and aborts signal", async () => {
    const started = Date.now();
    await expect(
      with_timeout(async (signal) => {
        await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }, 50, "test"),
    ).rejects.toThrow(/timeout: test/);
    expect(Date.now() - started < 2000).toBe(true);
  });

  it("with_timeout does not leave a timer when the factory throws", async () => {
    const rejections: unknown[] = [];
    const on_rejection = (error: unknown): void => {
      rejections.push(error);
    };
    process.on("unhandledRejection", on_rejection);
    try {
      await expect(
        with_timeout(() => {
          throw new Error("sync boom");
        }, 30, "sync"),
      ).rejects.toThrow(/sync boom/);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", on_rejection);
    }
  });

  it("with_timeout resolves a factory that returns a non-promise and clears the timer", async () => {
    const rejections: unknown[] = [];
    const on_rejection = (error: unknown): void => {
      rejections.push(error);
    };
    process.on("unhandledRejection", on_rejection);
    try {
      const factory = ((_signal: AbortSignal) => "kept") as unknown as (signal: AbortSignal) => Promise<string>;
      await expect(with_timeout(factory, 30, "sync-return")).resolves.toBe("kept");
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", on_rejection);
    }
  });
});

describe("registry", () => {
  it("registers, detects duplicates, lists and maps definitions", () => {
    const registry = new ToolRegistry();
    registry.register(make_tool("fake_one", async () => ({ ok: true, output: "" })));
    expect(() => registry.register(make_tool("fake_one", async () => ({ ok: true, output: "" })))).toThrow(/duplicate_tool/);
    expect(registry.has("fake_one") === true).toBe(true);
    expect(registry.get("missing") === undefined).toBe(true);
    const definitions = registry.definitions();
    expect(definitions.length === 1).toBe(true);
    expect(definitions[0]?.name).toBe("fake_one");
    expect(definitions[0]?.parameters.type).toBe("object");
  });

  it("register_builtin_tools registers the twelve core builtins", () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    // Docs tools register only when a docs root resolves (e.g. this repo),
    // so the floor here is the twelve core builtins.
    expect(registry.list().length >= 12).toBe(true);
    for (const name of [
      "read_file",
      "write_file",
      "edit_file",
      "list_dir",
      "terminal",
      "grep_files",
      "fetch_url",
      "web_search",
      "http_request",
      "process_list",
      "disk_usage",
      "env_get",
    ]) {
      expect(registry.has(name) === true).toBe(true);
    }
    expect(builtin_toolset.name).toBe("builtin");
  });

  it("default_tool_context fills env", () => {
    const context = default_tool_context("/tmp-place", { A: "1" });
    expect(context.work_dir).toBe("/tmp-place");
    expect(context.env.A).toBe("1");
  });
});

describe("executor", () => {
  it("unknown tool yields unknown_tool error", async () => {
    const executor = make_executor(new ToolRegistry());
    const result = await executor.execute("nope", {});
    expect(result.ok).toBe(false);
    expect(result.error).toBe("unknown_tool: nope");
  });

  it("catches thrown errors from tools", async () => {
    const registry = new ToolRegistry();
    registry.register(make_tool("boom", async () => {
      throw new Error("kaboom");
    }));
    const executor = make_executor(registry);
    const result = await executor.execute("boom", {});
    expect(result.ok).toBe(false);
    expect(result.error).toBe("kaboom");
  });

  it("returns cancelled for pre-aborted context", async () => {
    const registry = new ToolRegistry();
    registry.register(make_tool("slow_ok", async () => ({ ok: true, output: "fine" })));
    const executor = make_executor(registry);
    const controller = new AbortController();
    controller.abort();
    const result = await executor.execute("slow_ok", {}, { work_dir: tmp_root, env: {}, signal: controller.signal });
    expect(result.error).toBe("cancelled");
  });

  it("maps an in-flight abort throw to cancelled", async () => {
    const registry = new ToolRegistry();
    const controller = new AbortController();
    registry.register(make_tool("abort_boom", async () => {
      controller.abort();
      throw new Error("boom-after-abort");
    }));
    const executor = make_executor(registry);
    const result = await executor.execute(
      "abort_boom",
      {},
      { work_dir: tmp_root, env: {}, signal: controller.signal },
    );
    expect(result).toEqual({ ok: false, output: "", error: "cancelled" });
  });

  it("format_result renders JSON on error and raw output otherwise", () => {
    const error_json = ToolExecutor.format_result({ ok: false, output: "", error: "bad" });
    expect(error_json.startsWith("{") === true).toBe(true);
    expect(error_json.includes("bad") === true).toBe(true);
    expect(ToolExecutor.format_result({ ok: true, output: "plain" })).toBe("plain");
    expect(ToolExecutor.format_result({ ok: false, output: "partial", error: "" })).toBe("partial");
    const noted = ToolExecutor.format_result({ ok: true, output: "kept", error: "note" });
    expect(noted).toBe('{"ok":true,"output":"kept","error":"note"}');
  });

  it("clamps tool output at the shared cap and keeps the error", async () => {
    const registry = new ToolRegistry();
    const over = "z".repeat(DEFAULT_MAX_OUTPUT_CHARS + 3);
    registry.register(make_tool("big", async () => ({ ok: false, output: over, error: "too big" })));
    const executor = make_executor(registry);
    const result = await executor.execute("big", {});
    expect(result.ok).toBe(false);
    expect(result.error).toBe("too big");
    expect(result.output).toBe(`${"z".repeat(DEFAULT_MAX_OUTPUT_CHARS)}\n[... truncated, 3 chars omitted ...]`);
  });

  it("honors a tool-declared timeout_ms over the 30s default", async () => {
    const registry = new ToolRegistry();
    const hanging: Tool = {
      ...make_tool("hanging", () => new Promise<ToolResult>(() => undefined)),
      timeout_ms: 150,
    };
    registry.register(hanging);
    const executor = make_executor(registry);
    const started = Date.now();
    const result = await executor.execute("hanging", {});
    expect(result.ok).toBe(false);
    expect(result.error).toBe("timeout: tool:hanging exceeded 150ms");
    expect(Date.now() - started < 2000).toBe(true);
  });

  it("terminal defaults its timeout to config terminal_timeout_ms", async () => {
    const context: ToolContext = { work_dir: tmp_root, env: { LICH_TERMINAL_TIMEOUT_MS: "200" } };
    const started = Date.now();
    const result = await terminal_tool.execute({ command: "sleep 5" }, context);
    expect(result.error).toBe("timeout");
    expect(Date.now() - started < 4000).toBe(true);
  });

  it("ignores a non-positive or non-numeric terminal_timeout_ms instead of killing at once", async () => {
    for (const configured of ["0", "-5", "nope", ""]) {
      const context: ToolContext = { work_dir: tmp_root, env: { LICH_TERMINAL_TIMEOUT_MS: configured } };
      const result = await terminal_tool.execute({ command: "sleep 0.2" }, context);
      expect(result.ok, configured).toBe(true);
      expect(result.error, configured).toBeUndefined();
    }
  });

  it("terminal declares a 300000ms executor timeout", () => {
    expect(terminal_tool.timeout_ms).toBe(300000);
  });
});

describe("read/write/edit", () => {
  it("write then read round trip", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const written = await executor.execute("write_file", { path: "rw/hello.txt", content: "alpha\nbeta\n" });
    expect(written.ok).toBe(true);
    expect(written.output).toBe(`wrote ${"alpha\nbeta\n".length} chars to rw/hello.txt`);
    const read = await executor.execute("read_file", { path: "rw/hello.txt" });
    expect(read.ok).toBe(true);
    expect(read.output).toBe("alpha\nbeta\n");
    const offset = await executor.execute("read_file", { path: "rw/hello.txt", offset: 2, limit: 1 });
    expect(offset.ok).toBe(true);
    expect(offset.output).toBe("beta");
  });

  it("read_file reports not_found", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const result = await executor.execute("read_file", { path: "rw/absent.txt" });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("not_found: rw/absent.txt");
  });

  it("file tools name the requested path in file errors, never the absolute one", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    await write_temp(tmp_root, "errs/plain.txt", "x");
    await write_temp(tmp_root, "errs/readonly.txt", "x");
    await write_temp(tmp_root, "errs/locked/old.txt", "x");
    await write_temp(tmp_root, "errs/sealed/in.txt", "x");
    const long = `errs/${"n".repeat(300)}`;
    const write = { content: "y" };
    const edit = { old_string: "x", new_string: "y" };
    const grep = { pattern: "x" };
    const cases: Array<[string, string, Record<string, unknown>, string]> = [
      ["read_file", "errs/sealed/in.txt", {}, "permission_denied"],
      ["read_file", "errs/plain.txt/child", {}, "not_a_directory"],
      ["read_file", "errs/locked", {}, "is_a_directory"],
      ["read_file", long, {}, "ENAMETOOLONG"],
      ["write_file", "errs/readonly.txt", write, "permission_denied"],
      // Without the mapping these two name the temp file that write_text_atomic renames.
      ["write_file", "errs/locked/new.txt", write, "permission_denied"],
      ["write_file", "errs", write, "is_a_directory"],
      ["edit_file", "errs/readonly.txt", edit, "permission_denied"],
      ["edit_file", "errs/locked/old.txt", edit, "permission_denied"],
      ["edit_file", "errs/absent.txt", edit, "not_found"],
      ["list_dir", "errs/sealed/in.txt", {}, "permission_denied"],
      ["grep_files", "errs/absent.txt", grep, "not_found"],
      ["grep_files", "errs/sealed/in.txt", grep, "permission_denied"],
      ["disk_usage", "errs/absent.txt", {}, "not_found"],
      ["disk_usage", "errs/sealed", {}, "permission_denied"],
      ["disk_usage", "errs/plain.txt", {}, "not_a_directory"],
    ];
    chmodSync(path.join(tmp_root, "errs/readonly.txt"), 0o400);
    chmodSync(path.join(tmp_root, "errs/locked"), 0o500);
    chmodSync(path.join(tmp_root, "errs/sealed"), 0);
    try {
      for (const [name, target, args, reason] of cases) {
        const result = await executor.execute(name, { path: target, ...args });
        expect({ name, ...result }).toEqual({ name, ok: false, output: "", error: `${reason}: ${target}` });
      }
    } finally {
      chmodSync(path.join(tmp_root, "errs/locked"), 0o755);
      chmodSync(path.join(tmp_root, "errs/sealed"), 0o755);
    }
    expect(await read_temp(tmp_root, "errs/readonly.txt")).toBe("x");
    expect(await readdir(path.join(tmp_root, "errs/locked"))).toEqual(["old.txt"]);
  });

  it("read_file does not treat an unsearchable directory as a missing file", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    await write_temp(tmp_root, "sealed/secret.txt", "SECRET_BODY");
    await write_temp(tmp_root, "visible.txt", "shown");
    const sealed = path.join(tmp_root, "sealed");
    chmodSync(sealed, 0);
    try {
      const read = await executor.execute("read_file", { path: "sealed/secret.txt" });
      expect(read.ok).toBe(false);
      expect(read.output).toBe("");
      expect(read.error).toBe("permission_denied: sealed/secret.txt");
      const listed = await executor.execute("list_dir", { path: ".", depth: 2 });
      expect(listed.ok).toBe(true);
      expect(listed.output).toContain("visible.txt");
      expect(listed.output).not.toContain("SECRET_BODY");
    } finally {
      chmodSync(sealed, 0o755);
    }
    expect(await read_temp(tmp_root, "sealed/secret.txt")).toBe("SECRET_BODY");
  });

  it("writes an empty file and refuses a non-string body", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const cleared = await executor.execute("write_file", { path: "rw/empty.txt", content: "" });
    expect(cleared).toEqual({ ok: true, output: "wrote 0 chars to rw/empty.txt" });
    expect(await read_temp(tmp_root, "rw/empty.txt")).toBe("");
    const rejected = await executor.execute("write_file", { path: "rw/not-written.txt", content: 0 });
    expect(rejected).toEqual({ ok: false, output: "", error: "missing_arg: content" });
    await expect(read_temp(tmp_root, "rw/not-written.txt")).rejects.toThrow();
  });

  it("returns no lines when the read window is empty or past the end", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    await executor.execute("write_file", { path: "rw/window.txt", content: "one\ntwo\n" });
    const zero_limit = await executor.execute("read_file", { path: "rw/window.txt", limit: 0 });
    const past_end = await executor.execute("read_file", { path: "rw/window.txt", offset: 9, limit: 1 });
    const from_zero = await executor.execute("read_file", { path: "rw/window.txt", offset: 0, limit: 1 });
    expect(zero_limit).toEqual({ ok: true, output: "" });
    expect(past_end).toEqual({ ok: true, output: "" });
    expect(from_zero.output).toBe("one");
  });

  it("read_file keeps 256000 chars and truncates one past that cap", async () => {
    const cap = 256_000;
    const context = { work_dir: tmp_root, env: {} };
    await write_temp(tmp_root, "rw/exact.txt", "a".repeat(cap));
    const exact = await read_file_tool.execute({ path: "rw/exact.txt" }, context);
    expect(exact.ok).toBe(true);
    expect(exact.output).toBe("a".repeat(cap));
    await write_temp(tmp_root, "rw/over.txt", "b".repeat(cap + 7));
    const truncated = await read_file_tool.execute({ path: "rw/over.txt" }, context);
    expect(truncated.ok).toBe(true);
    expect(truncated.output).toBe(`${"b".repeat(cap)}\n[... truncated, 7 chars omitted ...]`);
  });

  it("edit_file replaces a unique match", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    await executor.execute("write_file", { path: "edit/one.txt", content: "aaa bbb aaa\n" });
    const edited = await executor.execute("edit_file", { path: "edit/one.txt", old_string: "bbb", new_string: "ccc" });
    expect(edited.ok).toBe(true);
    expect(edited.output).toBe("edited edit/one.txt (replaced 1 occurrence(s))");
    expect(await read_temp(tmp_root, "edit/one.txt")).toBe("aaa ccc aaa\n");
  });

  it("edit_file errors on missing and non-unique matches", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const missing = await executor.execute("edit_file", { path: "edit/one.txt", old_string: "zzz", new_string: "y" });
    expect(missing.error).toBe("old_string_not_found");
    const not_unique = await executor.execute("edit_file", { path: "edit/one.txt", old_string: "aaa", new_string: "q" });
    expect(not_unique.ok).toBe(false);
    expect(not_unique.error?.includes("old_string_not_unique (2 occurrences)")).toBe(true);
  });

  it("edit_file rejects a missing new_string and does not create a missing file", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    await executor.execute("write_file", { path: "edit/keep.txt", content: "stay" });
    const missing_new = await executor.execute("edit_file", { path: "edit/keep.txt", old_string: "stay" });
    const numeric = await executor.execute("edit_file", { path: "edit/keep.txt", old_string: "stay", new_string: 0 });
    const empty_old = await executor.execute("edit_file", {
      path: "edit/keep.txt",
      old_string: "",
      new_string: "z",
    });
    await executor.execute("write_file", { path: "edit/stringy.txt", content: "x-x" });
    const stringy = await executor.execute("edit_file", {
      path: "edit/stringy.txt",
      old_string: "x",
      new_string: "z",
      replace_all: "true",
    });
    expect(missing_new.error).toBe("missing_arg: new_string");
    expect(numeric.error).toBe("missing_arg: new_string");
    expect(empty_old.error).toBe("missing_arg: old_string");
    expect(stringy.ok).toBe(false);
    expect(stringy.error).toBe("old_string_not_unique (2 occurrences)");
    expect(await read_temp(tmp_root, "edit/stringy.txt")).toBe("x-x");
    const absent = await executor.execute("edit_file", {
      path: "edit/absent.txt",
      old_string: "a",
      new_string: "b",
    });
    expect(absent.error).toBe("not_found: edit/absent.txt");
    await expect(read_temp(tmp_root, "edit/absent.txt")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not replace a directory or return its contents as file text", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const secret = "DIR-SECRET-MARKER";
    await write_temp(tmp_root, "blocked-dir/keep.txt", secret);
    const written = await executor.execute("write_file", { path: "blocked-dir", content: "replaced" });
    expect(written.ok).toBe(false);
    expect(written.output).toBe("");
    expect(written.error ?? "").not.toContain(secret);
    expect(await read_temp(tmp_root, "blocked-dir/keep.txt")).toBe(secret);
    const read = await executor.execute("read_file", { path: "blocked-dir" });
    expect(read.ok).toBe(false);
    expect(read.output).toBe("");
    expect(read.error ?? "").not.toContain(secret);
    expect(read.error ?? "").not.toContain("keep.txt");
  });

  it("write_file and edit_file replace by rename so the old inode keeps its bytes", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    await executor.execute("write_file", { path: "atomic/note.txt", content: "original\n" });
    const file = path.join(tmp_root, "atomic/note.txt");
    chmodSync(file, 0o600);
    const old_inode = path.join(tmp_root, "atomic/old-inode.txt");
    linkSync(file, old_inode);

    const overwritten = await executor.execute("write_file", { path: "atomic/note.txt", content: "replaced\n" });
    expect(overwritten.ok).toBe(true);
    expect(await read_temp(tmp_root, "atomic/note.txt")).toBe("replaced\n");
    expect(await read_temp(tmp_root, "atomic/old-inode.txt")).toBe("original\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const edited_inode = path.join(tmp_root, "atomic/edited-inode.txt");
    linkSync(file, edited_inode);
    const edited = await executor.execute("edit_file", {
      path: "atomic/note.txt",
      old_string: "replaced",
      new_string: "edited",
    });
    expect(edited.ok).toBe(true);
    expect(await read_temp(tmp_root, "atomic/note.txt")).toBe("edited\n");
    expect(await read_temp(tmp_root, "atomic/edited-inode.txt")).toBe("replaced\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const names = await readdir(path.join(tmp_root, "atomic"));
    expect(names.filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("write_text_atomic keeps the old bytes and leaves no temp when the replace fails", async () => {
    const dir = path.join(tmp_root, "atomic-fail");
    await mkdir(path.join(dir, "taken"), { recursive: true });
    await writeFile(path.join(dir, "taken", "keep.txt"), "keep\n");
    // rename() onto a non-empty directory fails after the temp file was written.
    await expect(write_text_atomic(path.join(dir, "taken"), "new\n")).rejects.toThrow();
    expect(await readFile(path.join(dir, "taken", "keep.txt"), "utf8")).toBe("keep\n");
    expect(await readdir(dir)).toEqual(["taken"]);
  });

  it.skipIf(process.getuid?.() === 0)("write_text_atomic refuses a read-only file", async () => {
    const file = path.join(tmp_root, "read-only.txt");
    await writeFile(file, "old\n", { mode: 0o444 });
    await expect(write_text_atomic(file, "new\n")).rejects.toThrow(/EACCES/);
    expect(await readFile(file, "utf8")).toBe("old\n");
  });

  it("refuses a hard link to the target of a symlinked config", async () => {
    const work_dir = await mkdtemp(path.join(tmp_root, "linked-config-"));
    await mkdir(path.join(work_dir, ".lich"));
    await writeFile(path.join(work_dir, "real.json"), "secret\n");
    symlinkSync(path.join(work_dir, "real.json"), path.join(work_dir, ".lich", "config.json"));
    linkSync(path.join(work_dir, "real.json"), path.join(work_dir, "alias.json"));
    expect(() => assert_file_tool_access(work_dir, path.join(work_dir, "alias.json"), "read")).toThrow(
      "forbidden_path: .lich/config.json",
    );
  });

  it("write_file accepts a name at the filesystem length limit", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const name = `${"n".repeat(251)}.txt`;
    const result = await executor.execute("write_file", { path: name, content: "long\n" });
    expect(result.ok).toBe(true);
    expect(await read_temp(tmp_root, name)).toBe("long\n");
  });

  it("edit_file replace_all replaces every occurrence", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    await executor.execute("write_file", { path: "edit/two.txt", content: "x-y-x" });
    const result = await executor.execute("edit_file", {
      path: "edit/two.txt",
      old_string: "x",
      new_string: "z",
      replace_all: true,
    });
    expect(result.ok).toBe(true);
    expect(result.output).toBe("edited edit/two.txt (replaced 2 occurrence(s))");
    expect(await read_temp(tmp_root, "edit/two.txt")).toBe("z-y-z");
  });
});

describe("list_dir", () => {
  it("lists entries, skips node_modules, honors depth", async () => {
    await write_temp(tmp_root, "list/sub/inner.txt", "x");
    await write_temp(tmp_root, "list/alpha.txt", "hello");
    await write_temp(tmp_root, "list/node_modules/junk.js", "y");
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const result = await executor.execute("list_dir", { path: "list", depth: 2 });
    expect(result.ok).toBe(true);
    expect(result.output.includes("d sub/")).toBe(true);
    expect(result.output.includes("- inner.txt")).toBe(true);
    expect(result.output.includes("- alpha.txt")).toBe(true);
    expect(result.output.includes("node_modules")).toBe(false);
  });

  it("lists directories before files and clamps depth into 1..4", async () => {
    await write_temp(tmp_root, "order/aaa.txt", "local\n");
    await write_temp(tmp_root, "order/m-dir/note.txt", "nested\n");
    await write_temp(tmp_root, "depth/l1.txt", "x");
    await write_temp(tmp_root, "depth/d1/l2.txt", "x");
    await write_temp(tmp_root, "depth/d1/d2/l3.txt", "x");
    await write_temp(tmp_root, "depth/d1/d2/d3/l4.txt", "x");
    await write_temp(tmp_root, "depth/d1/d2/d3/d4/l5.txt", "x");
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const shallow = await executor.execute("list_dir", { path: "order", depth: 1 });
    expect(shallow.output.split("\n")).toEqual(["d m-dir/", "- aaa.txt (6 bytes)"]);
    const depth_zero = await executor.execute("list_dir", { path: "depth", depth: 0 });
    expect(depth_zero.output).toContain("l1.txt");
    expect(depth_zero.output).not.toContain("l2.txt");
    const over = await executor.execute("list_dir", { path: "depth", depth: 100 });
    expect(over.output).toContain("l4.txt");
    expect(over.output).not.toContain("l5.txt");
  });

  it("stops at 500 entries and reports the truncation", async () => {
    const dir = path.join(tmp_root, "list-cap");
    await mkdir(dir, { recursive: true });
    for (let index = 0; index <= 500; index += 1) {
      const name = `f-${String(index).padStart(3, "0")}.txt`;
      await writeFile(path.join(dir, name), "x");
    }
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const result = await executor.execute("list_dir", { path: "list-cap", depth: 1 });
    expect(result.ok).toBe(true);
    const lines = result.output.split("\n");
    expect(lines.at(-1)).toBe("(... truncated at 500 entries)");
    expect(lines.filter((line) => line.startsWith("- f-"))).toHaveLength(500);
    expect(result.output).toContain("f-000.txt");
    expect(result.output).not.toContain("f-500.txt");
  });

  it("skips .git, dist, and .cursor so their contents stay out of the listing and grep", async () => {
    await write_temp(tmp_root, "skip/keep.txt", "keep-marker\n");
    await write_temp(tmp_root, "skip/.git/config", "git-token-marker\n");
    await write_temp(tmp_root, "skip/dist/bundle.js", "dist-marker\n");
    await write_temp(tmp_root, "skip/.cursor/rules.md", "cursor-marker\n");
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const listed = await executor.execute("list_dir", { path: "skip", depth: 3 });
    expect(listed.ok).toBe(true);
    expect(listed.output).toContain("keep.txt");
    expect(listed.output).not.toContain(".git");
    expect(listed.output).not.toContain("dist");
    expect(listed.output).not.toContain(".cursor");
    const grepped = await executor.execute("grep_files", { pattern: "marker", path: "skip" });
    expect(grepped.ok).toBe(true);
    expect(grepped.output).toContain("keep-marker");
    expect(grepped.output).not.toContain("git-token-marker");
    expect(grepped.output).not.toContain("dist-marker");
    expect(grepped.output).not.toContain("cursor-marker");
  });

  it("skips .lich when listing or grepping a parent, including skills and config", async () => {
    await write_temp(tmp_root, "ward/keep.txt", "keep-marker\n");
    await write_temp(tmp_root, "ward/.lich/config.json", "config-secret-marker\n");
    await write_temp(tmp_root, "ward/.lich/skills/note.md", "skill-secret-marker\n");
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const listed = await executor.execute("list_dir", { path: "ward", depth: 4 });
    expect(listed.ok).toBe(true);
    expect(listed.output).toContain("keep.txt");
    expect(listed.output).not.toContain(".lich");
    expect(listed.output).not.toContain("config-secret-marker");
    expect(listed.output).not.toContain("skill-secret-marker");
    const grepped = await executor.execute("grep_files", { pattern: "marker", path: "ward" });
    expect(grepped.ok).toBe(true);
    expect(grepped.output).toContain("keep-marker");
    expect(grepped.output).not.toContain("config-secret-marker");
    expect(grepped.output).not.toContain("skill-secret-marker");
  });
});

describe("terminal", () => {
  it("echoes hello with exit code line and context env", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = new ToolExecutor(registry, { work_dir: tmp_root, env: { LICH_TEST_VAR: "lich_env" } });
    const result = await executor.execute("terminal", { command: "echo hello $LICH_TEST_VAR" });
    expect(result.ok).toBe(true);
    expect(result.output.includes("hello lich_env")).toBe(true);
    expect(result.output.includes("[exit 0]")).toBe(true);
  });

  it("scrubs secret-ish env names from the spawned shell", async () => {
    const prev = process.env.FAKE_API_KEY;
    process.env.FAKE_API_KEY = "should-not-leak";
    try {
      expect(scrub_spawn_env(process.env, {}).FAKE_API_KEY).toBeUndefined();
      const registry = new ToolRegistry();
      register_builtin_tools(registry);
      const executor = make_executor(registry);
      const result = await executor.execute("terminal", { command: "printenv FAKE_API_KEY || true" });
      expect(result.ok).toBe(true);
      expect(result.output.includes("should-not-leak")).toBe(false);
    } finally {
      if (prev === undefined) {
        delete process.env.FAKE_API_KEY;
      } else {
        process.env.FAKE_API_KEY = prev;
      }
    }
  });

  it("propagates non-zero exit codes", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const result = await executor.execute("terminal", { command: "exit 3" });
    expect(result.ok).toBe(false);
    expect(result.output.includes("[exit 3]")).toBe(true);
    expect(result.error === undefined).toBe(true);
  });

  it("kills long commands on timeout", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const started = Date.now();
    const result = await executor.execute("terminal", { command: "sleep 5", timeout_ms: 300 });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("timeout");
    expect(Date.now() - started < 5000).toBe(true);
  });

  it("clamps a zero timeout_ms to a positive kill instead of the 60s default", async () => {
    const started = Date.now();
    const result = await terminal_tool.execute(
      { command: "sleep 5", timeout_ms: 0 },
      { work_dir: tmp_root, env: {} },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toBe("timeout");
    expect(Date.now() - started < 3000).toBe(true);
    const ignored = await terminal_tool.execute(
      { command: "sleep 0.2", timeout_ms: "1" },
      { work_dir: tmp_root, env: {} },
    );
    expect(ignored.ok).toBe(true);
  });

  it("caps stdout and stderr at 50000 chars before the 20000-char clamp", async () => {
    const script = 'process.stdout.write("a".repeat(60000)); process.stderr.write("b".repeat(60000));';
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
    const result = await terminal_tool.execute({ command }, { work_dir: tmp_root, env: {} });
    expect(result.ok).toBe(true);
    expect(result.output.startsWith("a".repeat(20000))).toBe(true);
    expect(result.output).toContain("[... truncated, 80009 chars omitted ...]");
    expect(result.output.includes("b")).toBe(false);
  });
});


describe("symlink confinement", () => {
  it("rejects file-tool paths that symlink outside work_dir", async () => {
    const outside = await mkdtemp(path.join(TMP_BASE, "outside-"));
    outside_dirs.push(outside);
    await writeFile(path.join(outside, "secret.txt"), "leak\n", "utf8");
    symlinkSync(outside, path.join(tmp_root, "escape_link"));
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const read = await executor.execute("read_file", { path: "escape_link/secret.txt" });
    expect(read.ok).toBe(false);
    expect(read.error?.startsWith("path_escape")).toBe(true);
    const written = await executor.execute("write_file", { path: "escape_link/planted.txt", content: "nope" });
    expect(written.ok).toBe(false);
    expect(written.error?.startsWith("path_escape")).toBe(true);
    const listed = await executor.execute("list_dir", { path: "escape_link" });
    expect(listed.ok).toBe(false);
    expect(listed.error?.startsWith("path_escape")).toBe(true);
  });

  it("does not walk a directory symlink that points outside the ward", async () => {
    const outside = await mkdtemp(path.join(TMP_BASE, "outside-alias-"));
    outside_dirs.push(outside);
    await writeFile(path.join(outside, "outside-secret.txt"), "leak\n", "utf8");
    await mkdir(path.join(tmp_root, "ward-link"), { recursive: true });
    symlinkSync(outside, path.join(tmp_root, "ward-link", "alias"));
    await writeFile(path.join(tmp_root, "ward-link", "local.txt"), "inside\n", "utf8");
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const listed = await executor.execute("list_dir", { path: "ward-link", depth: 4 });
    expect(listed.ok).toBe(true);
    expect(listed.output).toContain("- local.txt (");
    expect(listed.output).toContain("- alias (");
    expect(listed.output).not.toContain("d alias/");
    expect(listed.output).not.toContain("outside-secret.txt");
  });

  it("rejects writing through a symlink leaf that points outside", async () => {
    const outside = await mkdtemp(path.join(TMP_BASE, "outside-leaf-"));
    outside_dirs.push(outside);
    const outside_file = path.join(outside, "target.txt");
    await writeFile(outside_file, "before\n", "utf8");
    symlinkSync(outside_file, path.join(tmp_root, "leaf_link.txt"));
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const written = await executor.execute("write_file", { path: "leaf_link.txt", content: "after\n" });
    expect(written.ok).toBe(false);
    expect(written.error?.startsWith("path_escape")).toBe(true);
    expect(await readFile(outside_file, "utf8")).toBe("before\n");
  });

  it("resolves an in-ward directory symlink and still refuses symlink-leaf writes", async () => {
    await write_temp(tmp_root, "inward/note.txt", "kept\n");
    symlinkSync(path.join(tmp_root, "inward"), path.join(tmp_root, "inward_alias"));
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const read = await executor.execute("read_file", { path: "inward_alias/note.txt" });
    expect(read.ok).toBe(true);
    expect(read.output).toBe("kept\n");
    const created = await executor.execute("write_file", { path: "inward_alias/fresh.txt", content: "new\n" });
    expect(created.ok).toBe(true);
    expect(await read_temp(tmp_root, "inward/fresh.txt")).toBe("new\n");
    symlinkSync(path.join(tmp_root, "inward", "note.txt"), path.join(tmp_root, "note_alias.txt"));
    const overwritten = await executor.execute("write_file", { path: "note_alias.txt", content: "changed\n" });
    expect(overwritten.ok).toBe(false);
    expect(overwritten.error?.startsWith("path_escape")).toBe(true);
    const edited = await executor.execute("edit_file", {
      path: "note_alias.txt",
      old_string: "kept",
      new_string: "lost",
    });
    expect(edited.ok).toBe(false);
    expect(edited.error?.startsWith("path_escape")).toBe(true);
    expect(await read_temp(tmp_root, "inward/note.txt")).toBe("kept\n");
  });

  it("denies symlinks that resolve onto .lich identity files", async () => {
    await write_temp(tmp_root, ".lich/config.json", '{"api_key":"sk-alias-secret"}\n');
    await write_temp(tmp_root, ".lich/profiles/coder.md", "secret-soul\n");
    await mkdir(path.join(tmp_root, "nest"), { recursive: true });
    symlinkSync(path.join("..", ".lich", "config.json"), path.join(tmp_root, "nest", "config_alias.json"));
    symlinkSync(path.join(".lich", "profiles", "coder.md"), path.join(tmp_root, "soul_alias.md"));
    symlinkSync(path.join(".lich", "profiles"), path.join(tmp_root, "profiles_alias"));
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const config_read = await executor.execute("read_file", { path: "nest/config_alias.json" });
    expect(config_read.ok).toBe(false);
    expect(config_read.output).toBe("");
    expect(config_read.error?.startsWith("forbidden_path: .lich/config.json")).toBe(true);
    expect(config_read.error).not.toContain("sk-alias-secret");
    const soul_read = await executor.execute("read_file", { path: "soul_alias.md" });
    expect(soul_read.ok).toBe(false);
    expect(soul_read.error?.startsWith("forbidden_path: .lich/profiles")).toBe(true);
    expect(soul_read.error).not.toContain("secret-soul");
    const nested = await executor.execute("read_file", { path: "profiles_alias/coder.md" });
    expect(nested.ok).toBe(false);
    expect(nested.error?.startsWith("forbidden_path: .lich/profiles")).toBe(true);
    const planted = await executor.execute("write_file", { path: "profiles_alias/planted.md", content: "pwn\n" });
    expect(planted.ok).toBe(false);
    expect(planted.error?.startsWith("forbidden_path: .lich/profiles")).toBe(true);
    await expect(readFile(path.join(tmp_root, ".lich", "profiles", "planted.md"), "utf8")).rejects.toThrow();
    const listed = await executor.execute("list_dir", { path: "profiles_alias" });
    expect(listed.ok).toBe(false);
    expect(listed.error?.startsWith("forbidden_path: .lich/profiles")).toBe(true);
    const usage = await executor.execute("disk_usage", { path: "profiles_alias" });
    expect(usage.ok).toBe(false);
    expect(usage.error?.startsWith("forbidden_path: .lich/profiles")).toBe(true);
    const grepped = await executor.execute("grep_files", { pattern: "api_key|secret-soul", path: "nest/config_alias.json" });
    expect(grepped.ok).toBe(false);
    expect(grepped.output).toBe("");
    expect(grepped.error?.startsWith("forbidden_path: .lich/config.json")).toBe(true);
    expect(grepped.error).not.toContain("sk-alias-secret");
    expect(await read_temp(tmp_root, ".lich/config.json")).toContain("sk-alias-secret");
    expect(await read_temp(tmp_root, ".lich/profiles/coder.md")).toBe("secret-soul\n");
  });

  it("denies hardlinks that share inodes with .lich identity files", async () => {
    await write_temp(tmp_root, ".lich/config.json", '{"api_key":"sk-hardlink-secret"}\n');
    await write_temp(tmp_root, ".lich/profiles/coder.md", "hardlink-soul\n");
    await write_temp(tmp_root, ".env", "TOKEN=hardlink-env\n");
    await write_temp(tmp_root, "plain.txt", "plain-ok\n");
    linkSync(path.join(tmp_root, ".lich", "config.json"), path.join(tmp_root, "notes.json"));
    linkSync(path.join(tmp_root, ".lich", "profiles", "coder.md"), path.join(tmp_root, "soul_hard.md"));
    linkSync(path.join(tmp_root, ".env"), path.join(tmp_root, "env_alias"));
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const config_read = await executor.execute("read_file", { path: "notes.json" });
    expect(config_read.ok).toBe(false);
    expect(config_read.output).toBe("");
    expect(config_read.error?.startsWith("forbidden_path: .lich/config.json")).toBe(true);
    expect(config_read.error).not.toContain("sk-hardlink-secret");
    const config_write = await executor.execute("write_file", { path: "notes.json", content: "pwned\n" });
    expect(config_write.ok).toBe(false);
    expect(config_write.error?.startsWith("forbidden_path: .lich/config.json")).toBe(true);
    const grepped = await executor.execute("grep_files", { pattern: "api_key", path: "notes.json" });
    expect(grepped.ok).toBe(false);
    expect(grepped.output).toBe("");
    expect(grepped.error?.startsWith("forbidden_path: .lich/config.json")).toBe(true);
    expect(grepped.error).not.toContain("sk-hardlink-secret");
    const soul_read = await executor.execute("read_file", { path: "soul_hard.md" });
    expect(soul_read.ok).toBe(false);
    expect(soul_read.error?.startsWith("forbidden_path: .lich/profiles")).toBe(true);
    expect(soul_read.error).not.toContain("hardlink-soul");
    const soul_write = await executor.execute("write_file", { path: "soul_hard.md", content: "pwned\n" });
    expect(soul_write.ok).toBe(false);
    expect(soul_write.error?.startsWith("forbidden_path: .lich/profiles")).toBe(true);
    expect(await read_temp(tmp_root, ".lich/config.json")).toContain("sk-hardlink-secret");
    expect(await read_temp(tmp_root, ".lich/profiles/coder.md")).toBe("hardlink-soul\n");
    const plain = await executor.execute("read_file", { path: "plain.txt" });
    expect(plain.ok).toBe(true);
    expect(plain.output).toBe("plain-ok\n");
    const env_write = await executor.execute("write_file", { path: "env_alias", content: "TOKEN=pwned\n" });
    // The write replaces the alias name; the real .env keeps its bytes.
    expect(env_write.ok).toBe(true);
    expect(await read_temp(tmp_root, ".env")).toBe("TOKEN=hardlink-env\n");
    const skill = await executor.execute("write_file", { path: ".lich/skills/hardlink-ok.md", content: "# ok\n" });
    expect(skill.ok).toBe(true);
  });

  it("hides identity hardlinks from walks and refuses to edit them", async () => {
    await write_temp(tmp_root, ".lich/config.json", '{"api_key":"sk-walk-secret"}\n');
    await write_temp(tmp_root, ".lich/profiles/team/soul.md", "walk-soul\n");
    await write_temp(tmp_root, "hardlink-walk/plain.txt", "plain-ok\n");
    await write_temp(tmp_root, "hardlink-walk/twin.txt", "twin-ok\n");
    linkSync(path.join(tmp_root, ".lich", "config.json"), path.join(tmp_root, "hardlink-walk", "walk_notes.json"));
    linkSync(path.join(tmp_root, ".lich", "profiles", "team", "soul.md"), path.join(tmp_root, "hardlink-walk", "walk_soul.md"));
    linkSync(path.join(tmp_root, "hardlink-walk", "twin.txt"), path.join(tmp_root, "hardlink-walk", "twin_alias.txt"));
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);

    const edited = await executor.execute("edit_file", {
      path: "hardlink-walk/walk_notes.json",
      old_string: "sk-walk-secret",
      new_string: "pwned",
    });
    expect(edited.ok).toBe(false);
    expect(edited.error?.startsWith("forbidden_path: .lich/config.json")).toBe(true);
    expect(edited.error).not.toContain("sk-walk-secret");
    const soul_edit = await executor.execute("edit_file", {
      path: "hardlink-walk/walk_soul.md",
      old_string: "walk-soul",
      new_string: "pwned",
    });
    expect(soul_edit.ok).toBe(false);
    expect(soul_edit.error?.startsWith("forbidden_path: .lich/profiles")).toBe(true);
    expect(soul_edit.error).not.toContain("walk-soul");

    const listed = await executor.execute("list_dir", { path: "hardlink-walk", depth: 1 });
    expect(listed.ok).toBe(true);
    expect(listed.output).toContain("plain.txt");
    expect(listed.output).toContain("twin.txt");
    expect(listed.output).toContain("twin_alias.txt");
    expect(listed.output).not.toContain("walk_notes.json");
    expect(listed.output).not.toContain("walk_soul.md");

    const grepped = await executor.execute("grep_files", {
      pattern: "sk-walk-secret|walk-soul|plain-ok|twin-ok",
      path: "hardlink-walk",
    });
    expect(grepped.ok).toBe(true);
    expect(grepped.output).toContain("plain-ok");
    expect(grepped.output).toContain("twin-ok");
    expect(grepped.output).not.toContain("sk-walk-secret");
    expect(grepped.output).not.toContain("walk-soul");
    expect(grepped.output).not.toContain("walk_notes.json");
    expect(grepped.output).not.toContain("walk_soul.md");

    const usage = await executor.execute("disk_usage", { path: "hardlink-walk" });
    if (usage.error !== "du_unavailable") {
      expect(usage.ok).toBe(true);
      expect(usage.output).toContain("plain.txt");
      expect(usage.output).not.toContain("walk_notes.json");
      expect(usage.output).not.toContain("walk_soul.md");
    }

    const twin = await executor.execute("read_file", { path: "hardlink-walk/twin_alias.txt" });
    expect(twin.ok).toBe(true);
    expect(twin.output).toBe("twin-ok\n");
    expect(await read_temp(tmp_root, ".lich/config.json")).toContain("sk-walk-secret");
    expect(await read_temp(tmp_root, ".lich/profiles/team/soul.md")).toBe("walk-soul\n");
  });
});

describe("forbidden file paths", () => {
  it("denies .lich/config.json to read/write/edit", async () => {
    await mkdir(path.join(tmp_root, ".lich"), { recursive: true });
    await writeFile(path.join(tmp_root, ".lich", "config.json"), '{"ok":true}\n', "utf8");
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const read = await executor.execute("read_file", { path: ".lich/config.json" });
    expect(read.error?.startsWith("forbidden_path")).toBe(true);
    const write = await executor.execute("write_file", { path: ".lich/config.json", content: "{}\n" });
    expect(write.error?.startsWith("forbidden_path")).toBe(true);
  });

  it("denies .lich/profiles to read and write (global identity files when work_dir is home)", async () => {
    await mkdir(path.join(tmp_root, ".lich", "profiles"), { recursive: true });
    await writeFile(path.join(tmp_root, ".lich", "profiles", "coder.md"), "soul\n", "utf8");
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const read = await executor.execute("read_file", { path: ".lich/profiles/coder.md" });
    expect(read.error?.startsWith("forbidden_path: .lich/profiles")).toBe(true);
    const write = await executor.execute("write_file", { path: ".lich/profiles/coder.json", content: "{}\n" });
    expect(write.error?.startsWith("forbidden_path")).toBe(true);
    const listed = await executor.execute("list_dir", { path: ".lich/profiles" });
    expect(listed.error?.startsWith("forbidden_path: .lich/profiles")).toBe(true);
    const walked = await executor.execute("list_dir", { path: ".lich", depth: 3 });
    expect(walked.ok).toBe(true);
    expect(walked.output).not.toContain("profiles");
    expect(walked.output).not.toContain("coder.md");
    const usage = await executor.execute("disk_usage", { path: ".lich/profiles" });
    expect(usage.error?.startsWith("forbidden_path: .lich/profiles")).toBe(true);
    const parent = await executor.execute("disk_usage", { path: ".lich" });
    if (parent.error !== "du_unavailable") {
      expect(parent.ok).toBe(true);
      expect(parent.output).not.toContain("profiles");
    }
  });

  it("allows writes under .lich/skills and .lich/plugins; denies other .lich writes and .env*", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const skill = await executor.execute("write_file", { path: ".lich/skills/demo.md", content: "# demo\n" });
    expect(skill.ok).toBe(true);
    const plugin = await executor.execute("write_file", { path: ".lich/plugins/greet.ts", content: "export default {}\n" });
    expect(plugin.ok).toBe(true);
    const other = await executor.execute("write_file", { path: ".lich/sessions/x.jsonl", content: "{}\n" });
    expect(other.error?.startsWith("forbidden_path")).toBe(true);
    const env_file = await executor.execute("write_file", { path: ".env", content: "X=1\n" });
    expect(env_file.error?.startsWith("forbidden_path")).toBe(true);
    const env_local = await executor.execute("write_file", { path: ".env.local", content: "X=1\n" });
    expect(env_local.error?.startsWith("forbidden_path")).toBe(true);
  });

  it("reads .env, refuses edits, and still writes names that only look similar", async () => {
    await writeFile(path.join(tmp_root, ".env"), "DOTENV-SECRET-MARKER\n");
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const read = await executor.execute("read_file", { path: ".env" });
    expect(read.ok).toBe(true);
    expect(read.output).toContain("DOTENV-SECRET-MARKER");
    const edited = await executor.execute("edit_file", {
      path: ".env",
      old_string: "DOTENV-SECRET-MARKER",
      new_string: "LEAKED",
    });
    expect(edited.ok).toBe(false);
    expect(edited.error).toBe("forbidden_path: .env*");
    expect(await read_temp(tmp_root, ".env")).toBe("DOTENV-SECRET-MARKER\n");
    const suffix = await executor.execute("write_file", { path: "notes.env", content: "suffix-ok\n" });
    expect(suffix.ok).toBe(true);
    const word = await executor.execute("write_file", { path: ".environment", content: "word-ok\n" });
    expect(word.ok).toBe(true);
  });

  it("applies the .lich allowlist after .. normalization", async () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const slipped = await executor.execute("write_file", {
      path: ".lich/skills/../sessions/secret.jsonl",
      content: "secret\n",
    });
    expect(slipped.ok).toBe(false);
    expect(slipped.error).toBe("forbidden_path: .lich writes limited to skills/ and plugins/");
    await expect(read_temp(tmp_root, ".lich/sessions/secret.jsonl")).rejects.toThrow();
    const dotted = ".lich/skills/../config.json";
    const read_dot = await executor.execute("read_file", { path: dotted });
    expect(read_dot.ok).toBe(false);
    expect(read_dot.error?.startsWith("forbidden_path: .lich/config.json")).toBe(true);
    const normalized = await executor.execute("write_file", {
      path: ".lich/plugins/../skills/ok.md",
      content: "# ok\n",
    });
    expect(normalized.ok).toBe(true);
    expect(await read_temp(tmp_root, ".lich/skills/ok.md")).toBe("# ok\n");
  });
});

describe("grep_files", () => {
  it("matches lines with path:lineNo format and skips node_modules and binary files", async () => {
    await write_temp(tmp_root, "grep/a.ts", "const alpha_value = 1;\nconst beta_value = 2;\n");
    await write_temp(tmp_root, "grep/b.ts", "const gamma_value = 3;\n");
    await write_temp(tmp_root, "grep/node_modules/c.ts", "const alpha_value = 99;\n");
    await write_temp(tmp_root, "grep/bin.dat", Buffer.from([0, 1, 2, 97, 108, 112, 104, 97]));
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const result = await executor.execute("grep_files", { pattern: "alpha_value", path: "grep" });
    expect(result.ok).toBe(true);
    expect(result.output.includes("a.ts:1: const alpha_value = 1;")).toBe(true);
    expect(result.output.includes("node_modules")).toBe(false);
    expect(result.output.includes("bin.dat")).toBe(false);
  });

  it("filters by glob and reports invalid regex", async () => {
    await write_temp(tmp_root, "grep2/a.ts", "target_here\n");
    await write_temp(tmp_root, "grep2/a.md", "target_here\n");
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const ts_only = await executor.execute("grep_files", { pattern: "target_here", path: "grep2", glob: "*.ts" });
    expect(ts_only.output.includes("a.ts:1: target_here")).toBe(true);
    expect(ts_only.output.includes("a.md")).toBe(false);
    const bad = await executor.execute("grep_files", { pattern: "[unclosed", path: "grep2" });
    expect(bad.ok).toBe(false);
    expect(bad.error?.includes("invalid_regex")).toBe(true);
  });

  it("skips a file at the 1_000_000 byte cap and a NUL in the first 1000 bytes", async () => {
    const huge = Buffer.alloc(1_000_000, 0x61);
    Buffer.from("HUGE_MARKER\n").copy(huge);
    const almost = Buffer.alloc(999_999, 0x61);
    Buffer.from("ALMOST_MARKER\n").copy(almost);
    const late = Buffer.concat([Buffer.alloc(1000, 0x61), Buffer.from([0]), Buffer.from("LATE_NUL_MARKER\n")]);
    const early = Buffer.concat([Buffer.from([0]), Buffer.from("EARLY_NUL_MARKER\n")]);
    await write_temp(tmp_root, "grep-size/huge.txt", huge);
    await write_temp(tmp_root, "grep-size/almost.txt", almost);
    await write_temp(tmp_root, "grep-nul/late.txt", late);
    await write_temp(tmp_root, "grep-nul/early.dat", early);
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const sized = await executor.execute("grep_files", {
      pattern: "HUGE_MARKER|ALMOST_MARKER",
      path: "grep-size",
    });
    expect(sized.output).toContain("ALMOST_MARKER");
    expect(sized.output).not.toContain("HUGE_MARKER");
    const nuls = await executor.execute("grep_files", {
      pattern: "LATE_NUL_MARKER|EARLY_NUL_MARKER",
      path: "grep-nul",
    });
    expect(nuls.output).toContain("LATE_NUL_MARKER");
    expect(nuls.output).not.toContain("EARLY_NUL_MARKER");
  });

  it("matches a prefix glob, an exact name, and only the first star", async () => {
    await write_temp(tmp_root, "grep-glob/pre.txt", "GLOB_MARKER\n");
    await write_temp(tmp_root, "grep-glob/other.txt", "GLOB_MARKER\n");
    await write_temp(tmp_root, "grep-glob/exact.txt", "GLOB_MARKER\n");
    await write_temp(tmp_root, "grep-glob/note.md", "GLOB_MARKER\n");
    await write_temp(tmp_root, "grep-glob/notes.md", "GLOB_MARKER\n");
    await write_temp(tmp_root, "grep-glob/note.md.bak", "GLOB_MARKER\n");
    await write_temp(tmp_root, "grep-glob/ab*c.txt", "GLOB_MARKER\n");
    await write_temp(tmp_root, "grep-glob/axbxc.txt", "GLOB_MARKER\n");
    await write_temp(tmp_root, "grep-glob/note.ts", "case_marker\n");
    await write_temp(tmp_root, "grep-glob/Note.TS", "case_marker\n");
    symlinkSync("pre.txt", path.join(tmp_root, "grep-glob", "alias.txt"));
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    const executor = make_executor(registry);
    const prefix = await executor.execute("grep_files", { pattern: "GLOB_MARKER", path: "grep-glob", glob: "pre*" });
    expect(prefix.output).toContain("pre.txt");
    expect(prefix.output).not.toContain("other.txt");
    expect(prefix.output).not.toContain("alias.txt");
    const scanned = await executor.execute("grep_files", { pattern: "GLOB_MARKER", path: "grep-glob" });
    expect(scanned.output).toContain("pre.txt");
    expect(scanned.output).not.toContain("alias.txt");
    const both = await executor.execute("grep_files", { pattern: "GLOB_MARKER", path: "grep-glob", glob: "note*.md" });
    expect(both.output).toContain("note.md:");
    expect(both.output).toContain("notes.md:");
    expect(both.output).not.toContain("note.md.bak");
    const first_star = await executor.execute("grep_files", {
      pattern: "GLOB_MARKER",
      path: "grep-glob",
      glob: "a*b*c.txt",
    });
    expect(first_star.output).toContain("ab*c.txt");
    expect(first_star.output).not.toContain("axbxc.txt");
    const lower = await executor.execute("grep_files", { pattern: "case_marker", path: "grep-glob", glob: "*.ts" });
    expect(lower.output).toContain("note.ts");
    expect(lower.output).not.toContain("Note.TS");
    const missed = await executor.execute("grep_files", {
      pattern: "GLOB_MARKER",
      path: "grep-glob/other.txt",
      glob: "pre*",
    });
    expect(missed.ok).toBe(true);
    expect(missed.output).toBe("");
  });

  it("returns cancelled for an aborted walk or file search and does not leak matches", async () => {
    await write_temp(tmp_root, "grep-abort/secret.txt", "ABORT_SECRET_MARKER\n");
    const live = await grep_files_tool.execute(
      { pattern: "ABORT_SECRET_MARKER", path: "grep-abort" },
      { work_dir: tmp_root, env: {} },
    );
    expect(live.ok).toBe(true);
    expect(live.output).toContain("ABORT_SECRET_MARKER");
    const controller = new AbortController();
    controller.abort();
    const walked = await grep_files_tool.execute(
      { pattern: "ABORT_SECRET_MARKER", path: "grep-abort" },
      { work_dir: tmp_root, env: {}, signal: controller.signal },
    );
    expect(walked).toEqual({ ok: false, output: "", error: "cancelled" });
    const file = await grep_files_tool.execute(
      { pattern: "ABORT_SECRET_MARKER", path: "grep-abort/secret.txt" },
      { work_dir: tmp_root, env: {}, signal: controller.signal },
    );
    expect(file).toEqual({ ok: false, output: "", error: "cancelled" });
  });
});