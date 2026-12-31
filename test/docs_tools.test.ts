import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import { register_builtin_tools } from "../src/tools/builtin/index.js";
import { docs_search_tool, reset_docs_search_cache } from "../src/tools/builtin/docs_search.js";
import { DOCS_UNAVAILABLE, docs_read_tool, reset_docs_cache, set_docs_root_resolver } from "../src/tools/builtin/docs_read.js";
import { ToolRegistry } from "../src/tools/registry.js";
import type { ToolContext, ToolResult } from "../src/tools/types.js";
import { TMP_BASE } from "./helpers/tmp_base.js";

let tmp_root: string;
let fixture_base: string;
let fixture_docs: string;
let empty_dir: string;
let original_cwd: string;

function fixture_context(): ToolContext {
  return { work_dir: empty_dir, env: { LICH_DOCS_DIR: fixture_docs } };
}

const GATEWAY_MD = [
  "# Gateway guide",
  "",
  "The webhook adapter forwards platform events to the agent.",
  "The gateway delivers payloads onward.",
  "",
  "## Webhook events",
  "",
  "The gateway delivers webhook payloads to the endpoint for processing.",
  "",
].join("\n");

const TOOLS_MD = ["# Tools reference", "", "The docs_read tool reads bundled docs files on demand.", ""].join("\n");

const INDEX_MD = [
  "# Lich test docs",
  "",
  "Welcome to the docs fixture for the library.",
  "",
  "## Installation",
  "",
  "Install the library with bun. The library ships docs.",
  "",
].join("\n");

const OVERVIEW_MD = ["# Overview", "", "architecture and the gateway", ""].join("\n");

function expect_ok(result: ToolResult, needle: string): void {
  expect(result.ok).toBe(true);
  expect(result.output).toContain(needle);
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
    await remove_quiet(file, true);
  }
  for (let index = dirs.length - 1; index >= 0; index -= 1) {
    const dir = dirs[index];
    if (dir !== undefined) {
      await remove_quiet(dir, false);
    }
  }
}

async function remove_quiet(target: string, is_file: boolean): Promise<void> {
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

beforeAll(async () => {
  original_cwd = process.cwd();
  await mkdir(TMP_BASE, { recursive: true });
  tmp_root = await mkdtemp(path.join(TMP_BASE, "docs-tools-"));
  empty_dir = await mkdtemp(path.join(tmp_root, "empty-"));
  fixture_base = path.join(tmp_root, "docs-fixture");
  fixture_docs = path.join(fixture_base, "docs");
  await mkdir(path.join(fixture_docs, "guide"), { recursive: true });
  await writeFile(path.join(fixture_docs, "index.md"), INDEX_MD);
  await writeFile(path.join(fixture_docs, "guide", "gateway.md"), GATEWAY_MD);
  await writeFile(path.join(fixture_docs, "guide", "tools.md"), TOOLS_MD);
  await writeFile(path.join(fixture_docs, "guide", "overview.md"), OVERVIEW_MD);
});

afterAll(async () => {
  process.chdir(original_cwd);
  await iter_rm(tmp_root);
});

beforeEach(() => {
  delete process.env["LICH_DOCS_DIR"];
  set_docs_root_resolver(undefined);
  reset_docs_cache();
  reset_docs_search_cache();
});

afterEach(() => {
  if (process.cwd() !== original_cwd) {
    process.chdir(original_cwd);
  }
  delete process.env["LICH_DOCS_DIR"];
  set_docs_root_resolver(undefined);
  reset_docs_cache();
  reset_docs_search_cache();
});

describe("docs tool registration", () => {
  it("registers both tools when LICH_DOCS_DIR points at the fixture parent", () => {
    process.env["LICH_DOCS_DIR"] = fixture_base;
    reset_docs_cache();
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    expect(registry.has("docs_read")).toBe(true);
    expect(registry.has("docs_search")).toBe(true);
  });

  it("registers both tools when LICH_DOCS_DIR points at the docs dir itself", () => {
    process.env["LICH_DOCS_DIR"] = fixture_docs;
    reset_docs_cache();
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    expect(registry.has("docs_read")).toBe(true);
    expect(registry.has("docs_search")).toBe(true);
  });

  it("resolves work_dir/docs when env is unset", () => {
    const registry = new ToolRegistry();
    register_builtin_tools(registry, { work_dir: fixture_base, env: {} });
    expect(registry.has("docs_read")).toBe(true);
    expect(registry.has("docs_search")).toBe(true);
  });

  it("skips docs tools silently when no docs root resolves", () => {
    set_docs_root_resolver(() => undefined);
    process.chdir(empty_dir);
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    expect(registry.has("docs_read")).toBe(false);
    expect(registry.has("docs_search")).toBe(false);
    expect(registry.has("read_file")).toBe(true);
  });

  it("resolves the package docs fallback for plain registration", () => {
    process.chdir(original_cwd);
    const registry = new ToolRegistry();
    register_builtin_tools(registry);
    expect(registry.has("docs_read")).toBe(true);
    expect(registry.has("docs_search")).toBe(true);
  });
});

describe("docs_read", () => {
  it("reads a doc with and without the .md suffix", async () => {
    const with_suffix = await docs_read_tool.execute({ path: "guide/gateway.md" }, fixture_context());
    expect_ok(with_suffix, "# lich doc: guide/gateway.md");
    expect_ok(with_suffix, "The webhook adapter forwards platform events");
    const without_suffix = await docs_read_tool.execute({ path: "guide/gateway" }, fixture_context());
    expect_ok(without_suffix, "The gateway delivers payloads onward.");
  });

  it("slices by 1-based offset and line limit", async () => {
    const sliced = await docs_read_tool.execute({ path: "guide/gateway.md", offset: 2, limit: 1 }, fixture_context());
    expect(sliced.ok).toBe(true);
    expect(sliced.output).toBe("# lich doc: guide/gateway.md\n");
    const beyond = await docs_read_tool.execute({ path: "guide/gateway.md", offset: 99, limit: 5 }, fixture_context());
    expect(beyond.ok).toBe(true);
    expect(beyond.output).toBe("# lich doc: guide/gateway.md\n");
  });

  it("floors offset and limit into the file and ignores non-numeric windows", async () => {
    const context = fixture_context();
    const first_line = "# lich doc: guide/gateway.md\n# Gateway guide";
    const adapter_line = "The webhook adapter forwards platform events to the agent.";
    for (const offset of [0, -4]) {
      const from_start = await docs_read_tool.execute(
        { path: "guide/gateway.md", offset, limit: 1 },
        context,
      );
      expect(from_start.ok).toBe(true);
      expect(from_start.output).toBe(first_line);
    }
    const both_floored = await docs_read_tool.execute(
      { path: "guide/gateway.md", offset: 0, limit: 0 },
      context,
    );
    expect(both_floored.output).toBe(first_line);
    const negative = await docs_read_tool.execute(
      { path: "guide/gateway.md", offset: -4, limit: -2 },
      context,
    );
    expect(negative.output).toBe(first_line);
    const fractional = await docs_read_tool.execute(
      { path: "guide/gateway.md", offset: 3.9, limit: 1.9 },
      context,
    );
    expect(fractional.output).toBe(`# lich doc: guide/gateway.md\n${adapter_line}`);
    for (const limit of [0, -2]) {
      const one_line = await docs_read_tool.execute(
        { path: "guide/gateway.md", offset: 3, limit },
        context,
      );
      expect(one_line.ok).toBe(true);
      expect(one_line.output).toBe(`# lich doc: guide/gateway.md\n${adapter_line}`);
    }
    const string_offset = await docs_read_tool.execute(
      { path: "guide/gateway.md", offset: "3", limit: 1 },
      context,
    );
    expect(string_offset.output).toBe(first_line);
    expect(string_offset.output).not.toContain(adapter_line);
    const string_limit = await docs_read_tool.execute(
      { path: "guide/gateway.md", offset: 3, limit: "1" },
      context,
    );
    expect(string_limit.output).toContain(adapter_line);
    expect(string_limit.output).toContain("## Webhook events");
  });

  it("lists at most eight sorted docs when a path is missing", async () => {
    const root = path.join(tmp_root, "list-cap-docs");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "index.md"), "# index\n");
    await writeFile(path.join(root, "notes.txt"), "not a doc\n");
    await writeFile(path.join(root, "SKIP.MD"), "# skipped\n");
    for (let index = 0; index <= 7; index += 1) {
      await writeFile(path.join(root, `m${index}.md`), `# m${index}\n`);
    }
    const context: ToolContext = { work_dir: empty_dir, env: { LICH_DOCS_DIR: root } };
    const missing = await docs_read_tool.execute({ path: "missing.md" }, context);
    expect(missing.ok).toBe(false);
    expect(missing.error).toBe(
      "not_found: missing.md (available: index.md, m0.md, m1.md, m2.md, m3.md, m4.md, m5.md, m6.md)",
    );
  });

  it("reports not_found with available paths listed", async () => {
    const missing = await docs_read_tool.execute({ path: "guide/absent.md" }, fixture_context());
    expect(missing.ok).toBe(false);
    expect(missing.error?.startsWith("not_found: guide/absent.md (available: ")).toBe(true);
    expect(missing.error).toContain("guide/gateway.md");
    expect(missing.error).toContain("guide/tools.md");
    expect(missing.error).toContain("index.md");
  });

  it("names an unreadable doc without the absolute docs path", async () => {
    const root = await mkdtemp(path.join(tmp_root, "docs-sealed-"));
    await writeFile(path.join(root, "index.md"), "# Index\n");
    await writeFile(path.join(root, "sealed.md"), "hidden\n", { mode: 0 });
    const context: ToolContext = { work_dir: empty_dir, env: { LICH_DOCS_DIR: root } };
    const result = await docs_read_tool.execute({ path: "sealed.md" }, context);
    expect(result).toEqual({ ok: false, output: "", error: "permission_denied: sealed.md" });
  });

  it("rejects path escapes and absolute paths", async () => {
    const escape = await docs_read_tool.execute({ path: "../../etc/passwd" }, fixture_context());
    expect(escape.ok).toBe(false);
    expect(escape.error).toContain("path_escape");
    const absolute = await docs_read_tool.execute({ path: "/etc/passwd" }, fixture_context());
    expect(absolute.ok).toBe(false);
    expect(absolute.error).toContain("path_escape");
  });

  it("fails with docs_unavailable when no root resolves", async () => {
    set_docs_root_resolver(() => undefined);
    const context: ToolContext = { work_dir: empty_dir, env: {} };
    const result = await docs_read_tool.execute({ path: "index.md" }, context);
    expect(result.ok).toBe(false);
    expect(result.error).toBe(DOCS_UNAVAILABLE);
  });

  it("does not follow a symlink out of the docs root", async () => {
    const root = await mkdtemp(path.join(tmp_root, "docs-symlink-"));
    const outside = await mkdtemp(path.join(tmp_root, "docs-outside-"));
    await writeFile(path.join(root, "index.md"), "# Index\n\ninside the docs root\n");
    await writeFile(path.join(outside, "secret.md"), "zqxoutside marker\n");
    await writeFile(path.join(outside, "nested.md"), "zqxnested marker\n");
    await symlink(path.join(outside, "secret.md"), path.join(root, "leak.md"));
    await symlink(outside, path.join(root, "outside-dir"));
    reset_docs_cache();
    reset_docs_search_cache();
    const context: ToolContext = { work_dir: empty_dir, env: { LICH_DOCS_DIR: root } };
    const leaked = await docs_read_tool.execute({ path: "leak.md" }, context);
    expect(leaked.ok).toBe(false);
    expect(leaked.error).toContain("path_escape");
    expect(leaked.output).not.toContain("zqxoutside");
    expect(leaked.error ?? "").not.toContain("zqxoutside");
    const nested = await docs_read_tool.execute({ path: "outside-dir/nested.md" }, context);
    expect(nested.ok).toBe(false);
    expect(nested.error).toContain("path_escape");
    expect(`${nested.output}\n${nested.error ?? ""}`).not.toContain("zqxnested");
    const searched = await docs_search_tool.execute({ query: "zqxoutside" }, context);
    expect(searched.ok).toBe(true);
    expect(searched.output).toBe("no results for: zqxoutside");
    const inside = await docs_read_tool.execute({ path: "index.md" }, context);
    expect_ok(inside, "inside the docs root");
  });
});

describe("docs_search", () => {
  it("ranks the webhook section first for a webhook query", async () => {
    const result = await docs_search_tool.execute({ query: "webhook" }, fixture_context());
    expect(result.ok).toBe(true);
    expect(result.output.startsWith("1. guide/gateway.md — ## Webhook events (score 14)")).toBe(true);
    expect(result.output.includes("(score 11)")).toBe(true);
  });

  it("scores heading, filename, and body hits with stable ordering", async () => {
    const result = await docs_search_tool.execute({ query: "gateway" }, fixture_context());
    expect(result.ok).toBe(true);
    expect(result.output.startsWith("1. guide/gateway.md — # guide/gateway.md (score 17)")).toBe(true);
    expect(result.output.includes("2. guide/gateway.md — ## Webhook events (score 13)")).toBe(true);
    expect(result.output.includes("3. guide/overview.md — # guide/overview.md (score 11)")).toBe(true);
  });

  it("awards the exact-phrase bonus", async () => {
    const result = await docs_search_tool.execute({ query: "delivers payloads" }, fixture_context());
    expect(result.ok).toBe(true);
    expect(result.output.startsWith("1. guide/gateway.md — # guide/gateway.md (score 12)")).toBe(true);
    expect(result.output.includes("(score 2)")).toBe(true);
  });

  it("reports no results for unknown queries", async () => {
    const result = await docs_search_tool.execute({ query: "xzyqqqq" }, fixture_context());
    expect_ok(result, "no results for: xzyqqqq");
  });

  it("caps results at max_results", async () => {
    const result = await docs_search_tool.execute({ query: "gateway", max_results: 1 }, fixture_context());
    expect_ok(result, "(score 17)");
    expect(result.output.includes("2. ")).toBe(false);
  });

  it("requires a non-empty query", async () => {
    const no_arg = await docs_search_tool.execute({}, fixture_context());
    expect(no_arg.ok).toBe(false);
    expect(no_arg.error).toContain("missing_arg: query");
  });

  it("fails with docs_unavailable when no root resolves", async () => {
    set_docs_root_resolver(() => undefined);
    const context: ToolContext = { work_dir: empty_dir, env: {} };
    const result = await docs_search_tool.execute({ query: "gateway" }, context);
    expect(result.ok).toBe(false);
    expect(result.error).toBe(DOCS_UNAVAILABLE);
  });

  it("does not read .vitepress or files past walk depth 4", async () => {
    const root = path.join(tmp_root, "walk-docs");
    await mkdir(path.join(root, ".vitepress"), { recursive: true });
    await mkdir(path.join(root, "deep", "a", "b", "c", "d"), { recursive: true });
    await writeFile(path.join(root, "index.md"), "# index\n");
    await writeFile(path.join(root, ".vitepress", "hidden.md"), "# secret zqxvite\n");
    await writeFile(path.join(root, "deep", "a", "b", "c", "kept.md"), "# kept zqxkept\n");
    await writeFile(path.join(root, "deep", "a", "b", "c", "d", "dropped.md"), "# dropped zqxdrop\n");
    await writeFile(path.join(root, "notes.txt"), "not markdown zqxtxt\n");
    const context: ToolContext = { work_dir: empty_dir, env: { LICH_DOCS_DIR: root } };
    const kept = await docs_read_tool.execute({ path: "deep/a/b/c/kept.md" }, context);
    expect_ok(kept, "zqxkept");
    const dropped = await docs_read_tool.execute({ path: "deep/a/b/c/d/dropped.md" }, context);
    expect(dropped.ok).toBe(false);
    expect(dropped.error).toContain("not_found: deep/a/b/c/d/dropped.md");
    expect(dropped.error).not.toContain("zqxdrop");
    const hidden = await docs_read_tool.execute({ path: ".vitepress/hidden.md" }, context);
    expect(hidden.ok).toBe(false);
    expect(hidden.error).toContain("not_found: .vitepress/hidden.md");
    expect(hidden.error).not.toContain("zqxvite");
    const hidden_search = await docs_search_tool.execute({ query: "zqxvite" }, context);
    expect_ok(hidden_search, "no results for: zqxvite");
    const dropped_search = await docs_search_tool.execute({ query: "zqxdrop" }, context);
    expect_ok(dropped_search, "no results for: zqxdrop");
    const kept_search = await docs_search_tool.execute({ query: "zqxkept" }, context);
    expect_ok(kept_search, "deep/a/b/c/kept.md");
  });

  it("ignores a stop-word-only query", async () => {
    const result = await docs_search_tool.execute({ query: "how to" }, fixture_context());
    expect_ok(result, "no results for: how to");
  });

  it("floors max_results at 1 and caps it at 20", async () => {
    const root = path.join(tmp_root, "search-cap-docs");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "index.md"), "# index\n");
    for (let index = 0; index < 21; index += 1) {
      const name = `cap-${String(index).padStart(2, "0")}.md`;
      await writeFile(path.join(root, name), "zqxcapterm\n");
    }
    const context: ToolContext = { work_dir: empty_dir, env: { LICH_DOCS_DIR: root } };
    const capped = await docs_search_tool.execute({ query: "zqxcapterm", max_results: 100 }, context);
    expect(capped.ok).toBe(true);
    expect(capped.output).toContain("20. cap-19.md");
    expect(capped.output).not.toContain("cap-20.md");
    expect(capped.output).not.toContain("21. ");
    const floored = await docs_search_tool.execute({ query: "zqxcapterm", max_results: 0 }, context);
    expect(floored.output).toContain("1. cap-00.md");
    expect(floored.output).not.toContain("2. ");
    const truncated = await docs_search_tool.execute({ query: "zqxcapterm", max_results: 2.9 }, context);
    expect(truncated.output).toContain("2. cap-01.md");
    expect(truncated.output).not.toContain("3. ");
    const fallback = await docs_search_tool.execute({ query: "zqxcapterm", max_results: "9" }, context);
    expect(fallback.output).toContain("5. cap-04.md");
    expect(fallback.output).not.toContain("6. ");
  });

  it("collapses excerpt whitespace and keeps a heading whose body is empty", async () => {
    const root = path.join(tmp_root, "excerpt-docs");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "index.md"), "# index\n");
    await writeFile(path.join(root, "note.md"), "## zqxhead\n\n");
    await writeFile(path.join(root, "gap.md"), "# gap\n\nzqxgap\n\n  tail\n");
    const context: ToolContext = { work_dir: empty_dir, env: { LICH_DOCS_DIR: root } };
    const heading = await docs_search_tool.execute({ query: "zqxhead" }, context);
    expect(heading.ok).toBe(true);
    expect(heading.output).toContain("note.md — ## zqxhead (score 3)");
    const gap = await docs_search_tool.execute({ query: "zqxgap" }, context);
    expect(gap.ok).toBe(true);
    expect(gap.output).toContain("zqxgap tail");
    expect(gap.output).not.toContain("zqxgap\n");
  });

  it("re-reads skills on every search and keeps the package index cached", async () => {
    const docs = path.join(tmp_root, "cache-docs");
    const work = path.join(tmp_root, "cache-work");
    const skills = path.join(work, ".lich", "skills");
    await mkdir(docs, { recursive: true });
    await mkdir(skills, { recursive: true });
    await writeFile(path.join(docs, "index.md"), "# index\n\nstable package sentence\n");
    await writeFile(path.join(skills, "note.md"), "# skill\n\nALPHAONLYTOKEN\n");
    const context: ToolContext = { work_dir: work, env: { LICH_DOCS_DIR: docs } };
    const first = await docs_search_tool.execute({ query: "ALPHAONLYTOKEN" }, context);
    expect_ok(first, "ALPHAONLYTOKEN");
    await writeFile(path.join(skills, "note.md"), "# skill\n\nBETAONLYTOKEN\n");
    await writeFile(path.join(docs, "index.md"), "# index\n\nFRESHPACKAGEWORD\n");
    const fresh_skill = await docs_search_tool.execute({ query: "BETAONLYTOKEN" }, context);
    const stale_skill = await docs_search_tool.execute({ query: "ALPHAONLYTOKEN" }, context);
    const stale_docs = await docs_search_tool.execute({ query: "FRESHPACKAGEWORD" }, context);
    expect_ok(fresh_skill, "BETAONLYTOKEN");
    expect(stale_skill.output).toBe("no results for: ALPHAONLYTOKEN");
    expect(stale_docs.output).toBe("no results for: FRESHPACKAGEWORD");
    reset_docs_search_cache();
    const reread = await docs_search_tool.execute({ query: "FRESHPACKAGEWORD" }, context);
    expect_ok(reread, "FRESHPACKAGEWORD");
  });

  it("does not invent a file-head section when the doc starts with a heading", async () => {
    const root = path.join(tmp_root, "headless-docs");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "index.md"), "# Index\n\nnothing\n");
    await writeFile(path.join(root, "headless.md"), "## Only heading\n\nuniquequork lives here\n");
    const context: ToolContext = { work_dir: empty_dir, env: { LICH_DOCS_DIR: root } };
    const result = await docs_search_tool.execute({ query: "headless" }, context);
    expect(result.ok).toBe(true);
    expect(result.output).toBe("1. headless.md — ## Only heading (score 2)\n   uniquequork lives here");
  });
});