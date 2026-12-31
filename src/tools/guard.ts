import fs from "node:fs";
import path from "node:path";
import { truncate_text } from "../util/json.js";
import type { ToolResult } from "./types.js";

export const DEFAULT_MAX_OUTPUT_CHARS = 20000;
export const DEFAULT_TOOL_TIMEOUT_MS = 30000;

/** True when `candidate` is `base` or a descendant (lexical). */
function is_inside(base: string, candidate: string): boolean {
  const relative = path.relative(base, candidate);
  const escapes = relative === ".." || relative.startsWith(`..${path.sep}`);
  return escapes === false && path.isAbsolute(relative) === false;
}

/** Walk up from `target` until an existing path is found (non-recursive). */
function deepest_existing(target: string): string {
  let current = target;
  while (fs.existsSync(current) === false) {
    const parent = path.dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }
  return current;
}

/**
 * Resolve `target` against `base_dir` and confine it inside `base_dir`.
 * After the lexical check, realpath the deepest existing ancestor and the base,
 * then re-test containment. When `for_write` is set, reject symlink leaves.
 */
export function resolve_safe_path(base_dir: string, target: string, for_write = false): string {
  const base = path.resolve(base_dir);
  const resolved = path.resolve(base, target);
  if (is_inside(base, resolved) === false) {
    throw new Error(`path_escape: ${target} escapes ${base_dir}`);
  }
  const real_base = fs.realpathSync(base);
  const existing = deepest_existing(resolved);
  const real_existing = fs.realpathSync(existing);
  const suffix = path.relative(existing, resolved);
  const real_resolved = suffix.length === 0 ? real_existing : path.resolve(real_existing, suffix);
  if (is_inside(real_base, real_resolved) === false) {
    throw new Error(`path_escape: ${target} escapes ${base_dir}`);
  }
  if (for_write === true) {
    reject_symlink_leaf(resolved, target, base_dir);
  }
  return real_resolved;
}

/** Writes must not follow a symlink leaf (create/overwrite only regular paths). */
function reject_symlink_leaf(resolved: string, target: string, base_dir: string): void {
  let info: fs.Stats;
  try {
    info = fs.lstatSync(resolved);
  } catch (err) {
    if (is_enoent(err) === true) {
      return;
    }
    throw err;
  }
  if (info.isSymbolicLink() === true) {
    throw new Error(`path_escape: ${target} escapes ${base_dir}`);
  }
}

/**
 * Deny `.lich/config.json` and `.lich/profiles/` to file tools (with work_dir =
 * home these are the global identity files); allow `.lich/` writes only under
 * `skills/` and `plugins/`; deny `.env*` basenames on writes. Hard links to the
 * identity files are refused by inode, not by the requested path string.
 */
export function assert_file_tool_access(work_dir: string, resolved: string, mode: "read" | "write"): void {
  const base = fs.realpathSync(path.resolve(work_dir));
  const rel = path.relative(base, resolved);
  const parts = rel.split(path.sep).filter((part) => part.length > 0);
  if (parts[0] === ".lich" && parts[1] === "config.json" && parts.length === 2) {
    throw new Error("forbidden_path: .lich/config.json");
  }
  if (parts[0] === ".lich" && parts[1] === "profiles") {
    throw new Error("forbidden_path: .lich/profiles");
  }
  if (mode === "write" && parts[0] === ".lich") {
    const allowed = parts[1] === "skills" || parts[1] === "plugins";
    if (allowed === false) {
      throw new Error("forbidden_path: .lich writes limited to skills/ and plugins/");
    }
  }
  if (mode === "write") {
    const leaf = path.basename(resolved);
    if (leaf === ".env" || leaf.startsWith(".env.")) {
      throw new Error("forbidden_path: .env*");
    }
  }
  deny_hardlinked_secret(base, resolved);
}

/** Follows symlinks, so a symlinked identity file is compared by its real inode. */
function stat_regular(target: string): fs.Stats | undefined {
  try {
    const info = fs.statSync(target);
    return info.isFile() === true ? info : undefined;
  } catch (err) {
    if (is_enoent(err) === true) {
      return undefined;
    }
    throw err;
  }
}

/** Everything under `.lich/profiles`; empty when the folder is absent. */
function profile_files(base: string): string[] {
  const root = path.join(base, ".lich", "profiles");
  try {
    return fs.readdirSync(root, { recursive: true, encoding: "utf8" }).map((name) => path.join(root, name));
  } catch (err) {
    if (is_enoent(err) === true) {
      return [];
    }
    throw err;
  }
}

/**
 * Refuse another hard link of an identity file. `.env*` needs no such check:
 * reads are allowed, and writes replace the name (`write_text_atomic`), so an
 * alias can never change the original.
 */
function deny_hardlinked_secret(base: string, resolved: string): void {
  const info = stat_regular(resolved);
  if (info === undefined || info.nlink <= 1) {
    return;
  }
  const same_file = (target: string): boolean => {
    const other = stat_regular(target);
    return other !== undefined && other.dev === info.dev && other.ino === info.ino;
  };
  if (same_file(path.join(base, ".lich", "config.json")) === true) {
    throw new Error("forbidden_path: .lich/config.json");
  }
  if (profile_files(base).some(same_file) === true) {
    throw new Error("forbidden_path: .lich/profiles");
  }
}

/** True when `assert_file_tool_access` would refuse `resolved`. */
export function file_tool_denied(work_dir: string, resolved: string, mode: "read" | "write"): boolean {
  try {
    assert_file_tool_access(work_dir, resolved, mode);
    return false;
  } catch {
    return true;
  }
}

/** Read a required non-empty string argument, or throw `missing_arg`. */
export function require_string_arg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`missing_arg: ${key}`);
  }
  return value;
}

/** Read an optional string argument, falling back when absent/empty/non-string. */
export function optional_string_arg(args: Record<string, unknown>, key: string, fallback: string): string {
  const value = args[key];
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return fallback;
}

/** Read an optional finite number argument, falling back when absent/invalid. */
export function optional_number_arg(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = args[key];
  if (typeof value === "number" && Number.isFinite(value) === true) {
    return value;
  }
  return fallback;
}

/** Read an optional boolean argument, falling back when absent/invalid. */
export function optional_boolean_arg(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (typeof value === "boolean") {
    return value;
  }
  return fallback;
}

/** Error thrown by `with_timeout` when the deadline elapses. */
export class ToolTimeoutError extends Error {
  constructor(label: string, timeout_ms: number) {
    super(`timeout: ${label} exceeded ${timeout_ms}ms`);
    this.name = "ToolTimeoutError";
  }
}

/**
 * Race `promise_factory` against a deadline. The abort signal passed to the
 * factory fires (first) when the deadline elapses; the timer is always
 * cleared afterwards so no handle leaks.
 */
export function with_timeout<T>(
  promise_factory: (signal: AbortSignal) => Promise<T>,
  timeout_ms: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  const holder: { timer?: ReturnType<typeof setTimeout> } = {};
  const timeout_promise = new Promise<never>((_resolve, reject) => {
    holder.timer = setTimeout(() => {
      controller.abort();
      reject(new ToolTimeoutError(label, timeout_ms));
    }, timeout_ms);
  });
  // A factory that throws, or returns a non-promise, must not skip the timer
  // cleanup. Otherwise the timeout rejects with nobody listening and Node exits.
  const raced = Promise.resolve().then(() => promise_factory(controller.signal));
  raced.catch(() => undefined);
  return Promise.race([raced, timeout_promise]).finally(() => {
    const timer = holder.timer;
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

/** Clamp tool output to `max_chars` (delegates to util truncate_text). */
export function clamp_output(text: string, max_chars: number = DEFAULT_MAX_OUTPUT_CHARS): string {
  return truncate_text(text, max_chars);
}

/** Detect Node fs ENOENT errors without depending on error subclass shape. */
export function is_enoent(err: unknown): boolean {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  return code === "ENOENT";
}

/** Convert any thrown value into a failed ToolResult carrying its message. */
export function error_result(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return { ok: false, output: "", error: message };
}

/** Stable names for the common file errors; any other code is shown as it is. */
const FILE_ERROR_NAMES: Readonly<Record<string, string>> = {
  ENOENT: "not_found",
  EACCES: "permission_denied",
  EPERM: "permission_denied",
  ENOTDIR: "not_a_directory",
  EISDIR: "is_a_directory",
};

/**
 * Node's file errors quote the absolute path, or the temp file of an atomic
 * write. Name the path the caller asked for instead. Other errors pass through.
 */
export function file_error(err: unknown, target: string): unknown {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" ? new Error(`${FILE_ERROR_NAMES[code] ?? code}: ${target}`) : err;
}

/** Run file work on `target`, rethrowing failures as `file_error`. */
export async function with_file_errors<T>(target: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    throw file_error(err, target);
  }
}

/** Content of a tool message: raw output, or JSON when the result carries an error text. */
export function format_tool_result_content(result: ToolResult): string {
  if (result.error !== undefined && result.error.length > 0) {
    return JSON.stringify({ ok: result.ok, output: result.output, error: result.error });
  }
  return result.output;
}

/** Run a tool body, converting thrown errors into failed ToolResults. */
export async function capture_errors(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (err) {
    return error_result(err);
  }
}