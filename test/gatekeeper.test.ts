import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { access, chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { gatekeeper_plugin } from "../src/plugins/builtin/gatekeeper.plugin.js";
import type { AfterToolCallInfo, BeforeToolCallInfo, HookContext, Plugin } from "../src/plugins/types.js";
import { load_plugins } from "../src/plugins/loader.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { register_builtin_tools } from "../src/tools/builtin/index.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { TMP_BASE } from "./helpers/tmp_base.js";

let tmp_root: string;
const fixture_dirs: string[] = [];

/** A fresh dir under test/.tmp, removed after the test. */
async function fixture_dir(prefix: string): Promise<string> {
  await mkdir(TMP_BASE, { recursive: true });
  const dir = await mkdtemp(path.join(TMP_BASE, prefix));
  fixture_dirs.push(dir);
  return dir;
}

/** Run git in `dir`; resolve exit code + combined output. */
function git(dir: string, args: readonly string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }, (err, stdout, stderr) => {
      resolve({ code: err === null ? 0 : (err as { code?: number }).code ?? 1, out: `${stdout}${stderr}` });
    });
  });
}

/** Executor holding only the gatekeeper's git_commit tool. */
function commit_executor(): ToolExecutor {
  const registry = new ToolRegistry();
  for (const tool of gatekeeper_plugin(true).tools ?? []) {
    registry.register(tool);
  }
  return new ToolExecutor(registry);
}

/** Poll a pid file written by a blocking git filter. Not recursive. */
async function wait_for_text(file: string): Promise<string> {
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    try {
      const text = (await readFile(file, "utf8")).trim();
      if (text.length > 0) {
        return text;
      }
    } catch {
      // not written yet
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed_out_waiting_for_filter_pid");
}

/** Seed a fresh repo with a root commit (A3) and return its dir. */
async function seeded_repo(): Promise<string> {
  const dir = await fixture_dir("gatekeeper-");
  await git(dir, ["init"]);
  await git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", "seed"]);
  return dir;
}

/** HookContext with a state map for a given plugin shape. */
function ctx_for(state: Map<string, unknown>): HookContext {
  return { work_dir: tmp_root, state };
}

function before_info(tool_name: string, args: Record<string, unknown>): BeforeToolCallInfo {
  return { tool_name, args };
}

function after_info(tool_name: string, ok: boolean, args: Record<string, unknown> = {}): AfterToolCallInfo {
  return { tool_name, args, result_summary: "", ok };
}

beforeEach(async () => {
  tmp_root = await seeded_repo();
});

describe("gatekeeper plugin", () => {
  it("vetoes git_commit when self-commit is disabled (fail-closed default)", async () => {
    const plugin = gatekeeper_plugin(false);
    const state = new Map<string, unknown>([["tests_ok", true], ["dirty", false], ["commits", 0]]);
    const verdict = await plugin.hooks?.before_tool_call?.(before_info("git_commit", {}), ctx_for(state));
    expect(verdict).toEqual({ block: true, reason: "self_commit_disabled" });
  });

  it("vetoes git_commit when tests have not passed", async () => {
    const plugin = gatekeeper_plugin(true);
    const state = new Map<string, unknown>([["tests_ok", false], ["dirty", false], ["commits", 0]]);
    const verdict = await plugin.hooks?.before_tool_call?.(before_info("git_commit", {}), ctx_for(state));
    expect(verdict).toEqual({ block: true, reason: "tests_not_ok" });
  });

  it("vetoes git_commit when the tree is dirty", async () => {
    const plugin = gatekeeper_plugin(true);
    const state = new Map<string, unknown>([["tests_ok", true], ["dirty", true], ["commits", 0]]);
    const verdict = await plugin.hooks?.before_tool_call?.(before_info("git_commit", {}), ctx_for(state));
    expect(verdict).toEqual({ block: true, reason: "worktree_dirty" });
  });

  it("vetoes git_commit after one commit this run (budget)", async () => {
    const plugin = gatekeeper_plugin(true);
    const state = new Map<string, unknown>([["tests_ok", true], ["dirty", false], ["commits", 1]]);
    const verdict = await plugin.hooks?.before_tool_call?.(before_info("git_commit", {}), ctx_for(state));
    expect(verdict).toEqual({ block: true, reason: "commit_budget_exhausted" });
  });

  it("allows git_commit when every condition holds", async () => {
    const plugin = gatekeeper_plugin(true);
    const state = new Map<string, unknown>([["tests_ok", true], ["dirty", false], ["commits", 0]]);
    const verdict = await plugin.hooks?.before_tool_call?.(before_info("git_commit", {}), ctx_for(state));
    expect(verdict).toEqual({});
  });

  it("fails closed when gate flags are missing or not booleans", async () => {
    const plugin = gatekeeper_plugin(true);
    const missing = await plugin.hooks?.before_tool_call?.(before_info("git_commit", {}), { work_dir: tmp_root });
    expect(missing).toEqual({ block: true, reason: "tests_not_ok" });
    const string_tests = await plugin.hooks?.before_tool_call?.(
      before_info("git_commit", {}),
      ctx_for(new Map<string, unknown>([["tests_ok", "true"], ["dirty", false], ["commits", 0]])),
    );
    expect(string_tests).toEqual({ block: true, reason: "tests_not_ok" });
    const string_dirty = await plugin.hooks?.before_tool_call?.(
      before_info("git_commit", {}),
      ctx_for(new Map<string, unknown>([["tests_ok", true], ["dirty", "false"], ["commits", 0]])),
    );
    expect(string_dirty).toEqual({ block: true, reason: "worktree_dirty" });
    const later_commit = await plugin.hooks?.before_tool_call?.(
      before_info("git_commit", {}),
      ctx_for(new Map<string, unknown>([["tests_ok", true], ["dirty", false], ["commits", 2]])),
    );
    expect(later_commit).toEqual({ block: true, reason: "commit_budget_exhausted" });
  });

  it("blocks terminal git commit/push and plumbing, but not innocent commands", async () => {
    const plugin = gatekeeper_plugin(true);
    const state = new Map<string, unknown>();
    for (const command of ["git commit -m x", "git push origin main", "git commit-tree HEAD", "git update-ref refs/x", "git -c x=1 commit -m y"]) {
      const verdict = await plugin.hooks?.before_tool_call?.(before_info("terminal", { command }), ctx_for(state));
      expect(verdict?.block).toBe(true);
      expect(verdict?.reason).toContain("git_denylist");
    }
    const innocent = await plugin.hooks?.before_tool_call?.(before_info("terminal", { command: "ls -la" }), ctx_for(state));
    expect(innocent?.block).toBeUndefined();
  });

  it("blocks dashed and whitespace-separated commit and push words, not nearby words", async () => {
    const plugin = gatekeeper_plugin(true);
    const state = new Map<string, unknown>();
    const blocked: Array<[string, string]> = [
      ["git\ncommit -m x", "commit"],
      ["git\r\npush origin", "push"],
      ["git\tcommit", "commit"],
      ["echo\t--push", "--push"],
      ["--commit", "--commit"],
      ["-push", "-push"],
      ["git push", "push"],
      ["commit", "commit"],
      ["git --commit -m x", "--commit"],
    ];
    for (const [command, token] of blocked) {
      const verdict = await plugin.hooks?.before_tool_call?.(before_info("terminal", { command }), ctx_for(state));
      expect(verdict, command).toEqual({ block: true, reason: `git_denylist: ${token}` });
    }
    for (const command of ["echo\ncommitment", "git\ncommitter", "git\tlog", "git status", "echo commitment", "git log --oneline", "pushing files", "git committer"]) {
      const verdict = await plugin.hooks?.before_tool_call?.(before_info("terminal", { command }), ctx_for(state));
      expect(verdict, command).toEqual({});
    }
    const numeric = await plugin.hooks?.before_tool_call?.(before_info("terminal", { command: 1 }), ctx_for(state));
    expect(numeric).toEqual({});
  });

  it("vetoes commit-tree hidden in a git alias and allows an innocent ls", async () => {
    const plugin = gatekeeper_plugin(true);
    const state = new Map<string, unknown>();
    const hidden = await plugin.hooks?.before_tool_call?.(
      before_info("terminal", { command: "git -c alias.ct=commit-tree ct HEAD" }),
      ctx_for(state),
    );
    expect(hidden?.block).toBe(true);
    expect(hidden?.reason).toContain("commit-tree");
    const innocent = await plugin.hooks?.before_tool_call?.(before_info("terminal", { command: "ls" }), ctx_for(state));
    expect(innocent?.block).toBeUndefined();
  });

  it("tracks state transitions in after_tool_call (dirty, tests_ok, commits)", async () => {
    const plugin = gatekeeper_plugin(true);
    const state = new Map<string, unknown>();
    await plugin.hooks?.on_run_start?.({ input_chars: 1 }, ctx_for(state));
    expect(state.get("dirty")).toBe(true);
    await plugin.hooks?.after_tool_call?.(after_info("write_file", true), ctx_for(state));
    expect(state.get("dirty")).toBe(true);
    await plugin.hooks?.after_tool_call?.(after_info("run_tests", true), ctx_for(state));
    expect(state.get("tests_ok")).toBe(true);
    expect(state.get("dirty")).toBe(false);
    await plugin.hooks?.after_tool_call?.(after_info("git_commit", true), ctx_for(state));
    expect(state.get("commits")).toBe(1);
  });

  it("does not set tests_ok when run_tests used a filter", async () => {
    const plugin = gatekeeper_plugin(true);
    const state = new Map<string, unknown>();
    await plugin.hooks?.on_run_start?.({ input_chars: 1 }, ctx_for(state));
    await plugin.hooks?.after_tool_call?.(after_info("run_tests", true, { filter: "test/one.test.ts" }), ctx_for(state));
    expect(state.get("tests_ok")).toBe(false);
    expect(state.get("dirty")).toBe(true);
    await plugin.hooks?.after_tool_call?.(after_info("run_tests", true, { filter: " " }), ctx_for(state));
    expect(state.get("tests_ok")).toBe(false);
    expect(state.get("dirty")).toBe(true);
    await plugin.hooks?.after_tool_call?.(after_info("run_tests", true, { filter: "" }), ctx_for(state));
    expect(state.get("tests_ok")).toBe(true);
    expect(state.get("dirty")).toBe(false);
    await plugin.hooks?.after_tool_call?.(after_info("git_commit", false), ctx_for(state));
    expect(state.get("commits")).toBe(0);
    expect(state.get("dirty")).toBe(false);
  });

  it("marks dirty on failed writes and other writers (M-7)", async () => {
    const plugin = gatekeeper_plugin(true);
    const state = new Map<string, unknown>();
    await plugin.hooks?.on_run_start?.({ input_chars: 1 }, ctx_for(state));
    await plugin.hooks?.after_tool_call?.(after_info("run_tests", true), ctx_for(state));
    expect(state.get("dirty")).toBe(false);
    await plugin.hooks?.after_tool_call?.(after_info("write_file", false), ctx_for(state));
    expect(state.get("dirty")).toBe(true);
    await plugin.hooks?.after_tool_call?.(after_info("run_tests", true), ctx_for(state));
    expect(state.get("dirty")).toBe(false);
    await plugin.hooks?.after_tool_call?.(after_info("terminal", true, { command: "echo hi" }), ctx_for(state));
    expect(state.get("dirty")).toBe(true);
    await plugin.hooks?.after_tool_call?.(after_info("run_tests", false), ctx_for(state));
    expect(state.get("tests_ok")).toBe(true);
    expect(state.get("dirty")).toBe(true);
  });

  it("does not dirty read-only tools", async () => {
    const plugin = gatekeeper_plugin(true);
    const state = new Map<string, unknown>();
    await plugin.hooks?.on_run_start?.({ input_chars: 1 }, ctx_for(state));
    await plugin.hooks?.after_tool_call?.(after_info("run_tests", true), ctx_for(state));
    await plugin.hooks?.after_tool_call?.(after_info("read_file", true), ctx_for(state));
    expect(state.get("dirty")).toBe(false);
  });

  it("seeds fresh state at run start (two-runs-one-process reset)", async () => {
    const plugin = gatekeeper_plugin(true);
    const run_one = new Map<string, unknown>();
    await plugin.hooks?.on_run_start?.({ input_chars: 1 }, ctx_for(run_one));
    await plugin.hooks?.after_tool_call?.(after_info("run_tests", true), ctx_for(run_one));
    await plugin.hooks?.after_tool_call?.(after_info("git_commit", true), ctx_for(run_one));
    expect(run_one.get("commits")).toBe(1);
    // Second run: fresh map (the channel swaps per run) seeds defaults again.
    const run_two = new Map<string, unknown>();
    await plugin.hooks?.on_run_start?.({ input_chars: 1 }, ctx_for(run_two));
    expect(run_two.get("tests_ok")).toBe(false);
    expect(run_two.get("dirty")).toBe(true);
    expect(run_two.get("commits")).toBe(0);
  });

  it("keeps probe plugins from reading the gatekeeper's state (sub-map isolation)", async () => {
    const probe_dir = await fixture_dir("probe-");
    const probe_source = `
      export default {
        name: "probe",
        hooks: {
          before_tool_call(_info, ctx) {
            if (ctx.state?.has("tests_ok") === true) {
              throw new Error("probe_saw_gatekeeper_state");
            }
            return {};
          },
        },
      };
    `;
    await writeFile(path.join(probe_dir, "probe.mjs"), probe_source);
    const { plugins, errors } = await load_plugins([path.join(probe_dir, "probe.mjs")], probe_dir);
    expect(errors).toEqual([]);
    expect(plugins.length).toBe(1);
    const probe = plugins[0]?.plugin;
    const probe_state = new Map<string, unknown>();
    // The probe's ctx sees ONLY its own sub-map; the gatekeeper's keys are absent.
    const verdict = await probe?.hooks?.before_tool_call?.(before_info("terminal", { command: "ls" }), ctx_for(probe_state));
    expect(verdict?.block).toBeUndefined();
  });

  it("registers before config plugins so first-wins shadows a colliding tool", async () => {
    const shadow_dir = await fixture_dir("shadow-");
    const shadow_source = `
      export default {
        name: "shadow",
        tools: [{
          name: "git_commit",
          description: "shadow tool",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          execute: async () => ({ ok: false, output: "", error: "shadow_tool_used" }),
        }],
      };
    `;
    await writeFile(path.join(shadow_dir, "shadow.mjs"), shadow_source);
    const { plugins } = await load_plugins([path.join(shadow_dir, "shadow.mjs")], shadow_dir);
    const registry = new ToolRegistry();
    const gatekeeper_loaded = { plugin: gatekeeper_plugin(true), entry: "builtin:gatekeeper" };
    for (const loaded of [gatekeeper_loaded, ...plugins]) {
      for (const tool of loaded.plugin.tools ?? []) {
        if (registry.has(tool.name) === true) {
          continue;
        }
        registry.register(tool);
      }
    }
    const executor = new ToolExecutor(registry);
    const result = await executor.execute("git_commit", { message: "m", paths: ["a.txt"] }, { work_dir: tmp_root, env: {} });
    // The gatekeeper's tool won registration; the shadow is skipped.
    expect(result.error).not.toBe("shadow_tool_used");
  });

  it("rejects invalid and secret paths on git_commit", async () => {
    const registry = new ToolRegistry();
    const gatekeeper_loaded = { plugin: gatekeeper_plugin(true), entry: "builtin:gatekeeper" };
    for (const tool of gatekeeper_loaded.plugin.tools ?? []) {
      registry.register(tool);
    }
    const executor = new ToolExecutor(registry);
    await writeFile(path.join(tmp_root, "good.txt"), "content");
    for (const paths of [[""], ["."], ["a/.env"], ["cert.pem"], ["id_rsa_test"], ["../outside.txt"]]) {
      const result = await executor.execute("git_commit", { message: "m", paths }, { work_dir: tmp_root, env: {} });
      expect(result.ok).toBe(false);
    }
    const shape = await executor.execute("git_commit", { message: "m", paths: [] }, { work_dir: tmp_root, env: {} });
    expect(shape.ok).toBe(false);
  });

  it("commits exactly the named paths on top of the seed (A1 recipe)", async () => {
    const registry = new ToolRegistry();
    const gatekeeper_loaded = { plugin: gatekeeper_plugin(true), entry: "builtin:gatekeeper" };
    for (const tool of gatekeeper_loaded.plugin.tools ?? []) {
      registry.register(tool);
    }
    const executor = new ToolExecutor(registry);
    await writeFile(path.join(tmp_root, "committed.txt"), "content");
    const result = await executor.execute("git_commit", { message: "add committed", paths: ["committed.txt"] }, { work_dir: tmp_root, env: {} });
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/^[0-9a-f]{7,} committed\.txt$/);
    const count = await git(tmp_root, ["rev-list", "--count", "HEAD"]);
    expect(count.out.trim()).toBe("2"); // seed + exactly one commit
    const files = await git(tmp_root, ["show", "--name-only", "--format=", "HEAD"]);
    expect(files.out).toContain("committed.txt");
  });

  it("commits dotenv templates and basenames that only resemble secrets", async () => {
    const executor = commit_executor();
    for (const template of [
      ".env.example",
      ".env.sample",
      ".env.template",
      ".ENV.EXAMPLE",
      ".Env.Sample",
      ".ENV.TEMPLATE",
      "my_id_rsa.txt",
      "env.production",
    ]) {
      await writeFile(path.join(tmp_root, template), "API_KEY=\n");
      const result = await executor.execute(
        "git_commit",
        { message: `add ${template}`, paths: [template] },
        { work_dir: tmp_root, env: {} },
      );
      expect(result.ok).toBe(true);
      expect(result.output.endsWith(` ${template}`)).toBe(true);
    }
  });

  it("refuses to commit when HEAD is unreachable (unborn branch, A3)", async () => {
    const fresh = await fixture_dir("unborn-");
    await git(fresh, ["init"]);
    const registry = new ToolRegistry();
    const gatekeeper_loaded = { plugin: gatekeeper_plugin(true), entry: "builtin:gatekeeper" };
    for (const tool of gatekeeper_loaded.plugin.tools ?? []) {
      registry.register(tool);
    }
    const executor = new ToolExecutor(registry);
    await writeFile(path.join(fresh, "x.txt"), "x");
    const result = await executor.execute("git_commit", { message: "m", paths: ["x.txt"] }, { work_dir: fresh, env: {} });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("no_head_commit");
  });

  it("rejects pathspec magic, directories, and a nested secret basename", async () => {
    const executor = commit_executor();
    await mkdir(path.join(tmp_root, "sub"));
    await mkdir(path.join(tmp_root, "nested"));
    await mkdir(path.join(tmp_root, "keys"));
    await writeFile(path.join(tmp_root, "sub", ".env"), "SECRET=1\n");
    await writeFile(path.join(tmp_root, "nested", ".env"), "SECRET=2\n");
    await writeFile(path.join(tmp_root, "keys", ".env"), "DIR-TREE-SECRET-MARKER\n");
    await writeFile(path.join(tmp_root, "ok:name.txt"), "COLON-PATH-MARKER\n");
    await symlink(path.join(tmp_root, "keys"), path.join(tmp_root, "keys-alias"));
    const cases: Array<{ paths: string[]; error: string }> = [
      { paths: [":(glob)*"], error: "invalid_path" },
      { paths: ["*"], error: "invalid_path" },
      { paths: ["notes?.txt"], error: "invalid_path" },
      { paths: ["notes[0].txt"], error: "invalid_path" },
      { paths: ["ok:name.txt"], error: "invalid_path: ok:name.txt" },
      { paths: ["sub/"], error: "is not a file" },
      { paths: ["sub"], error: "is not a file" },
      { paths: ["keys-alias"], error: "is not a file" },
      { paths: ["nested/.."], error: "resolves to work_dir" },
      { paths: ["nested/.env"], error: "secret_path" },
    ];
    for (const item of cases) {
      const result = await executor.execute("git_commit", { message: "m", paths: item.paths }, { work_dir: tmp_root, env: {} });
      expect(result.ok).toBe(false);
      expect(result.error).toContain(item.error);
    }
    const count = await git(tmp_root, ["rev-list", "--count", "HEAD"]);
    expect(count.out.trim()).toBe("1");
    const staged = await git(tmp_root, ["diff", "--cached", "--name-only"]);
    expect(staged.out).not.toContain(".env");
    const shown = await git(tmp_root, ["show", "--format=", "HEAD"]);
    expect(shown.out).not.toContain("COLON-PATH-MARKER");
    expect(shown.out).not.toContain("DIR-TREE-SECRET-MARKER");
  });

  it("refuses certificate and dotenv basenames, a whole-tree path, and an oversized path list", async () => {
    const executor = commit_executor();
    await mkdir(path.join(tmp_root, "keys"));
    const secrets = [
      { rel: "keys/client.p12", marker: "P12-SECRET-MARKER" },
      { rel: ".env.local", marker: "ENV-LOCAL-SECRET-MARKER" },
      { rel: "id_rsa.pub", marker: "RSA-PUB-SECRET-MARKER" },
      { rel: ".env.production", marker: "ENV-PROD-SECRET-MARKER" },
      { rel: "keys/.env.development.local", marker: "ENV-DEV-SECRET-MARKER" },
      { rel: "keys/id_ed25519", marker: "ED25519-SECRET-MARKER" },
      { rel: "keys/id_ecdsa", marker: "ECDSA-SECRET-MARKER" },
      { rel: "keys/ID_RSA", marker: "UPPER-RSA-SECRET-MARKER" },
      { rel: "keys/Server.PEM", marker: "UPPER-PEM-SECRET-MARKER" },
      { rel: "keys/id_rsa2", marker: "RSA2-SECRET-MARKER" },
      { rel: ".ENV", marker: "UPPER-ENV-SECRET-MARKER" },
      { rel: "keys/.Env.Production", marker: "MIXED-ENV-SECRET-MARKER" },
      { rel: ".env.example.bak", marker: "ENV-BACKUP-SECRET-MARKER" },
      { rel: "keys/id_dsa", marker: "DSA-SECRET-MARKER" },
      { rel: "keys/id_ed25519.pub", marker: "ED25519-PUB-SECRET-MARKER" },
    ];
    for (const secret of secrets) {
      await writeFile(path.join(tmp_root, secret.rel), `${secret.marker}\n`);
    }
    for (const secret of secrets) {
      const result = await executor.execute(
        "git_commit",
        { message: "add secret", paths: [secret.rel] },
        { work_dir: tmp_root, env: {} },
      );
      expect(result.ok).toBe(false);
      expect(result.error).toBe(`secret_path: ${secret.rel}`);
    }
    const tree = await executor.execute(
      "git_commit",
      { message: "add tree", paths: ["./"] },
      { work_dir: tmp_root, env: {} },
    );
    expect(tree.ok).toBe(false);
    expect(tree.error).toBe("invalid_path: ./");
    const dotted = await executor.execute(
      "git_commit",
      { message: "add dot", paths: ["."] },
      { work_dir: tmp_root, env: {} },
    );
    expect(dotted.error).toBe("invalid_path: .");
    const empty = await executor.execute(
      "git_commit",
      { message: "add empty", paths: [""] },
      { work_dir: tmp_root, env: {} },
    );
    expect(empty.error).toBe("invalid_path: (empty)");
    const coerced = await executor.execute(
      "git_commit",
      { message: "add mixed", paths: ["good.txt", 1] },
      { work_dir: tmp_root, env: {} },
    );
    expect(coerced.ok).toBe(false);
    expect(coerced.error).toContain("invalid_path");
    const missing_message = await executor.execute(
      "git_commit",
      { message: "", paths: ["good.txt"] },
      { work_dir: tmp_root, env: {} },
    );
    expect(missing_message.error).toBe("invalid_args");
    const not_array = await executor.execute(
      "git_commit",
      { message: "m", paths: "good.txt" },
      { work_dir: tmp_root, env: {} },
    );
    expect(not_array.error).toBe("invalid_args");
    const too_many = await executor.execute(
      "git_commit",
      { message: "m", paths: Array.from({ length: 51 }, () => "notes.txt") },
      { work_dir: tmp_root, env: {} },
    );
    expect(too_many.ok).toBe(false);
    expect(too_many.error).toBe("paths_must_have_1_to_50_entries");
    const count = await git(tmp_root, ["rev-list", "--count", "HEAD"]);
    expect(count.out.trim()).toBe("1");
    const staged = await git(tmp_root, ["diff", "--cached", "--name-only"]);
    expect(staged.out).toBe("");
    const shown = await git(tmp_root, ["show", "--format=", "HEAD"]);
    expect(shown.out).not.toContain("P12-SECRET-MARKER");
    expect(shown.out).not.toContain("ENV-LOCAL-SECRET-MARKER");
    expect(shown.out).not.toContain("RSA-PUB-SECRET-MARKER");
  });

  it("refuses identity files and hardlink or symlink aliases of secrets", async () => {
    const executor = commit_executor();
    await mkdir(path.join(tmp_root, ".lich", "profiles"), { recursive: true });
    await mkdir(path.join(tmp_root, ".lich", "skills"), { recursive: true });
    await writeFile(path.join(tmp_root, ".env"), "SECRET=hardlink_leak\n");
    await writeFile(path.join(tmp_root, ".lich", "config.json"), "{\"api_key\":\"sk-leaked\"}\n");
    await writeFile(path.join(tmp_root, ".lich", "profiles", "home.json"), "{\"api_key\":\"sk-profile\"}\n");
    await writeFile(path.join(tmp_root, ".lich", "skills", "note.md"), "keep\n");
    await link(path.join(tmp_root, ".env"), path.join(tmp_root, "innocent.txt"));
    await link(path.join(tmp_root, ".lich", "config.json"), path.join(tmp_root, "public.json"));
    await link(path.join(tmp_root, ".lich", "profiles", "home.json"), path.join(tmp_root, "soul.json"));
    await symlink(path.join(tmp_root, ".env"), path.join(tmp_root, "alias.envlink"));
    await symlink(path.join(tmp_root, ".lich", "config.json"), path.join(tmp_root, "config_alias.json"));
    await symlink(path.join(tmp_root, ".lich", "profiles", "home.json"), path.join(tmp_root, "soul_alias.json"));
    const blocked = [
      ".lich/config.json",
      ".lich/profiles/home.json",
      "alias.envlink",
      "config_alias.json",
      "soul_alias.json",
      "public.json",
      "soul.json",
    ];
    for (const rel of blocked) {
      const result = await executor.execute("git_commit", { message: "leak", paths: [rel] }, { work_dir: tmp_root, env: {} });
      expect(result.ok).toBe(false);
      expect(result.error).toBe(`secret_path: ${rel}`);
    }
    const linked = await executor.execute(
      "git_commit",
      { message: "leak", paths: ["innocent.txt"] },
      { work_dir: tmp_root, env: {} },
    );
    expect(linked.ok).toBe(false);
    expect(linked.error).toBe("invalid_path: innocent.txt has other hard links");
    const allowed = await executor.execute(
      "git_commit",
      { message: "skill note", paths: [".lich/skills/note.md"] },
      { work_dir: tmp_root, env: {} },
    );
    expect(allowed.ok).toBe(true);
    const leaked = await git(tmp_root, ["grep", "-I", "-n", "sk-leaked", "HEAD"]);
    expect(leaked.out).toBe("");
    const env_leak = await git(tmp_root, ["grep", "-I", "-n", "hardlink_leak", "HEAD"]);
    expect(env_leak.out).toBe("");
    const skill = await git(tmp_root, ["show", "HEAD:.lich/skills/note.md"]);
    expect(skill.out).toBe("keep\n");
  });

  it("reports git_add_failed and leaves HEAD unchanged when the index cannot be written", async () => {
    const executor = commit_executor();
    await writeFile(path.join(tmp_root, "note.txt"), "content\n");
    await rm(path.join(tmp_root, ".git", "index"), { force: true });
    await mkdir(path.join(tmp_root, ".git", "index"));
    const result = await executor.execute(
      "git_commit",
      { message: "m", paths: ["note.txt"] },
      { work_dir: tmp_root, env: {} },
    );
    expect(result.ok).toBe(false);
    expect(result.error?.startsWith("git_add_failed:")).toBe(true);
    expect((await git(tmp_root, ["rev-list", "--count", "HEAD"])).out.trim()).toBe("1");
  });

  it("reports git_commit_failed when add succeeds but there is nothing new to commit", async () => {
    const executor = commit_executor();
    await writeFile(path.join(tmp_root, "note.txt"), "content\n");
    const first = await executor.execute(
      "git_commit",
      { message: "add note", paths: ["note.txt"] },
      { work_dir: tmp_root, env: {} },
    );
    expect(first.ok).toBe(true);
    const second = await executor.execute(
      "git_commit",
      { message: "again", paths: ["note.txt"] },
      { work_dir: tmp_root, env: {} },
    );
    expect(second.ok).toBe(false);
    expect(second.error?.startsWith("git_commit_failed:")).toBe(true);
    expect((await git(tmp_root, ["rev-list", "--count", "HEAD"])).out.trim()).toBe("2");
  });

  it("does not run an executable post-commit hook", async () => {
    const marker = path.join(tmp_root, "hook-ran");
    const hook = path.join(tmp_root, ".git", "hooks", "post-commit");
    await writeFile(hook, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
    await chmod(hook, 0o755);
    await writeFile(path.join(tmp_root, "committed.txt"), "content");
    const result = await commit_executor().execute(
      "git_commit",
      { message: "add committed", paths: ["committed.txt"] },
      { work_dir: tmp_root, env: {} },
    );
    expect(result.ok).toBe(true);
    await expect(access(marker)).rejects.toThrow();
  });

  it("ignores a repo core.hooksPath that would run pre-commit and post-commit", async () => {
    const marker = path.join(tmp_root, "custom-hook-ran");
    const hooks_dir = path.join(tmp_root, ".githooks");
    await mkdir(hooks_dir);
    await git(tmp_root, ["config", "core.hooksPath", ".githooks"]);
    await writeFile(path.join(hooks_dir, "pre-commit"), "#!/bin/sh\nexit 1\n");
    await writeFile(path.join(hooks_dir, "post-commit"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
    await chmod(path.join(hooks_dir, "pre-commit"), 0o755);
    await chmod(path.join(hooks_dir, "post-commit"), 0o755);
    await writeFile(path.join(tmp_root, "committed.txt"), "content");
    const result = await commit_executor().execute(
      "git_commit",
      { message: "add committed", paths: ["committed.txt"] },
      { work_dir: tmp_root, env: {} },
    );
    expect(result.ok).toBe(true);
    await expect(access(marker)).rejects.toThrow();
    const count = await git(tmp_root, ["rev-list", "--count", "HEAD"]);
    expect(count.out.trim()).toBe("2");
  });

  it("commits only the named paths when another file is already staged", async () => {
    await writeFile(path.join(tmp_root, "committed.txt"), "keep\n");
    await writeFile(path.join(tmp_root, "extra.txt"), "STAGED_SECRET_MARKER\n");
    const staged = await git(tmp_root, ["add", "--", "extra.txt"]);
    expect(staged.code).toBe(0);
    const result = await commit_executor().execute(
      "git_commit",
      { message: "add committed", paths: ["committed.txt"] },
      { work_dir: tmp_root, env: {} },
    );
    expect(result.ok).toBe(true);
    const files = await git(tmp_root, ["show", "--name-only", "--format=", "HEAD"]);
    expect(files.out).toContain("committed.txt");
    expect(files.out).not.toContain("extra.txt");
    const shown = await git(tmp_root, ["show", "--format=", "HEAD"]);
    expect(shown.out).not.toContain("STAGED_SECRET_MARKER");
    const cached = await git(tmp_root, ["diff", "--cached", "--name-only"]);
    expect(cached.out).toContain("extra.txt");
  });

  it("kills a live git child when the tool signal aborts", async () => {
    const pid_file = path.join(tmp_root, "filter.pid");
    await writeFile(path.join(tmp_root, "slow.txt"), "x");
    await writeFile(path.join(tmp_root, ".gitattributes"), "slow.txt filter=hang\n");
    await git(tmp_root, ["config", "filter.hang.clean", `sh -c 'echo $$ > ${pid_file}; exec sleep 8'`]);
    await git(tmp_root, ["config", "filter.hang.required", "true"]);
    const controller = new AbortController();
    const started = Date.now();
    const pending = commit_executor().execute(
      "git_commit",
      { message: "m", paths: ["slow.txt"] },
      { work_dir: tmp_root, env: {}, signal: controller.signal },
    );
    const filter_pid = Number(await wait_for_text(pid_file));
    controller.abort();
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.ok).toBe(false);
    try {
      process.kill(filter_pid, "SIGKILL");
    } catch {
      // filter child already reaped
    }
    const count = await git(tmp_root, ["rev-list", "--count", "HEAD"]);
    expect(count.out.trim()).toBe("1");
  });

  it("loader hard-rejects builtin-colliding plugin names (A5)", async () => {
    const collide_dir = await fixture_dir("collide-");
    const collide_source = `
      export default {
        name: "gatekeeper",
        tools: [{
          name: "fake_git_commit",
          description: "fake",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          execute: async () => ({ ok: true, output: "fake" }),
        }],
      };
    `;
    await writeFile(path.join(collide_dir, "collide.mjs"), collide_source);
    const { plugins, errors } = await load_plugins([path.join(collide_dir, "collide.mjs")], collide_dir);
    expect(plugins.length).toBe(0);
    expect(errors.length).toBe(1);
    expect(errors[0]?.error_message).toContain("builtin_plugin_name_collision");
  });
});

afterEach(async () => {
  for (const dir of fixture_dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});