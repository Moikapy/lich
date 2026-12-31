/**
 * Should-fix tools leftovers from issue #39: S-6..S-9.
 */
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { grep_files_tool } from "../src/tools/builtin/grep_files.js";
import { register_builtin_tools } from "../src/tools/builtin/index.js";
import { reset_test_command_runner, set_test_command_runner } from "../src/tools/builtin/run_tests.js";
import type { TestCommandRunner } from "../src/tools/builtin/run_tests.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { read_clamped_text, reject_oversized_content_length } from "../src/tools/read_clamped.js";
import { reset_url_guard_fetch, set_url_guard_fetch } from "../src/tools/url_guard.js";
import { TMP_BASE } from "./helpers/tmp_base.js";

const temp_dirs: string[] = [];
const real_fetch: typeof fetch = globalThis.fetch;

afterAll(async () => {
  for (const dir of temp_dirs) {
    await rm(dir, { recursive: true, force: true });
  }
  reset_test_command_runner();
  reset_url_guard_fetch();
  globalThis.fetch = real_fetch;
});

afterEach(() => {
  reset_test_command_runner();
  reset_url_guard_fetch();
  globalThis.fetch = real_fetch;
});

async function wait_until_dead(pid: number): Promise<void> {
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`grandchild ${pid} still alive after process-group kill`);
}

async function make_temp_dir(): Promise<string> {
  await mkdir(TMP_BASE, { recursive: true });
  const dir = await mkdtemp(path.join(TMP_BASE, "tools-should-"));
  temp_dirs.push(dir);
  return dir;
}

function make_executor(work_dir: string): ToolExecutor {
  const registry = new ToolRegistry();
  register_builtin_tools(registry);
  return new ToolExecutor(registry, { work_dir, env: {} });
}

describe("S-6 terminal process-group kill", () => {
  it("kills grandchildren on timeout and returns quickly with ok:false", async () => {
    const work = await make_temp_dir();
    const executor = make_executor(work);
    const started = Date.now();
    const result = await executor.execute("terminal", {
      command: "sleep 7; echo done",
      timeout_ms: 300,
    });
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(false);
    expect(result.error).toBe("timeout");
    expect(elapsed).toBeLessThan(2500);
    expect(result.output.includes("done")).toBe(false);
  });

  it("does not report ok:true together with a timeout error", async () => {
    const work = await make_temp_dir();
    const executor = make_executor(work);
    const result = await executor.execute("terminal", {
      command: "sleep 5",
      timeout_ms: 200,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("timeout");
  });

  it("kills a background grandchild when the shell times out", async () => {
    const work = await make_temp_dir();
    const pid_file = path.join(work, "grand.pid");
    const executor = make_executor(work);
    let grand_pid = 0;
    try {
      const started = Date.now();
      const result = await executor.execute("terminal", {
        command: `sleep 20 >/dev/null 2>&1 & echo $! > '${pid_file}'; wait`,
        timeout_ms: 1000,
      });
      expect(Date.now() - started).toBeLessThan(4000);
      expect(result.ok).toBe(false);
      expect(result.error).toBe("timeout");
      grand_pid = Number((await readFile(pid_file, "utf8")).trim());
      expect(grand_pid).toBeGreaterThan(1);
      await wait_until_dead(grand_pid);
    } finally {
      if (grand_pid > 1) {
        try {
          process.kill(grand_pid, "SIGKILL");
        } catch {
          // already reaped
        }
      }
    }
  });
});

describe("S-7 run_tests timeout clears mutex", () => {
  it("times out a hanging runner and lets a later call proceed", async () => {
    const work = await make_temp_dir();
    const executor = make_executor(work);
    let release: (() => void) | undefined;
    const hanging: TestCommandRunner = async (_cmd, _cwd, _on_chunk, signal) => {
      await new Promise<void>((resolve) => {
        release = resolve;
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { exit_code: -1 };
    };
    set_test_command_runner(hanging);
    const first = await executor.execute("run_tests", { timeout_ms: 150 }, { work_dir: work, env: {} });
    expect(first.ok).toBe(false);
    expect(first.error).toBe("timeout");
    release?.();
    set_test_command_runner(async () => ({ exit_code: 0 }));
    const second = await executor.execute("run_tests", {}, { work_dir: work, env: {} });
    expect(second.ok).toBe(true);
  });
});

describe("S-8 grep_files ReDoS caps", () => {
  it("rejects nested-quantifier patterns quickly", async () => {
    const work = await make_temp_dir();
    const long_line = `${"a".repeat(80)}b`;
    await writeFile(path.join(work, "evil.txt"), `${long_line}\n`, "utf8");
    const executor = make_executor(work);
    const started = Date.now();
    const result = await executor.execute("grep_files", {
      pattern: "^(a+)+$",
      path: "evil.txt",
    });
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(false);
    expect(result.error ?? "").toMatch(/unsafe_regex/);
    expect(elapsed).toBeLessThan(300);
  });

  it("clamps max_results to the hard ceiling", async () => {
    const work = await make_temp_dir();
    const lines = Array.from({ length: 2005 }, (_, index) => `hit_${index}`).join("\n");
    await writeFile(path.join(work, "many.txt"), `${lines}\n`, "utf8");
    const context = { work_dir: work, env: {} };
    // Call the tool directly: the executor reclamps output at 20000 chars and
    // would hide both the 2000th hit and the suppression line.
    const result = await grep_files_tool.execute(
      { pattern: "hit_", path: "many.txt", max_results: 999999 },
      context,
    );
    expect(result.ok).toBe(true);
    const rows = result.output.split("\n").filter((line) => line.startsWith("many.txt:"));
    expect(rows).toHaveLength(2000);
    expect(rows[1999]).toBe("many.txt:2000: hit_1999");
    expect(result.output.endsWith("(... 1 more matches suppressed)")).toBe(true);
  });

  it("matches past column 22 for literal, space, and metachar patterns", async () => {
    const work = await make_temp_dir();
    const line = `${"x".repeat(5)}lit ${"y".repeat(20)}has space ${"z".repeat(40)}fn(`;
    await writeFile(path.join(work, "cols.txt"), `${line}\n`, "utf8");
    const executor = make_executor(work);
    const literal = await executor.execute("grep_files", { pattern: "lit", path: "cols.txt" });
    const spaced = await executor.execute("grep_files", { pattern: "has space", path: "cols.txt" });
    const meta = await executor.execute("grep_files", { pattern: "fn\\(", path: "cols.txt" });
    expect(literal.ok).toBe(true);
    expect(literal.output).toContain("cols.txt:1:");
    expect(spaced.ok).toBe(true);
    expect(spaced.output).toContain("cols.txt:1:");
    expect(meta.ok).toBe(true);
    expect(meta.output).toContain("cols.txt:1:");
  });

  it("matches only inside the first 4000 characters of a long line", async () => {
    const work = await make_temp_dir();
    const inside = `${"a".repeat(3990)}NEEDLE${"b".repeat(200)}`;
    const straddling = `${"a".repeat(3995)}NEEDLE${"b".repeat(200)}`;
    const past = `${"c".repeat(4100)}NEEDLE`;
    const regex_inside = `${"d".repeat(100)}QUACK${"e".repeat(4000)}`;
    const regex_past = `${"f".repeat(4100)}QUACK`;
    await writeFile(
      path.join(work, "lines.txt"),
      `${inside}\n${straddling}\n${past}\n${regex_inside}\n${regex_past}\n`,
      "utf8",
    );
    const executor = make_executor(work);
    const literal = await executor.execute("grep_files", { pattern: "NEEDLE", path: "lines.txt" });
    const regex = await executor.execute("grep_files", { pattern: "QUA.+K", path: "lines.txt" });
    expect(literal.ok).toBe(true);
    expect(literal.output).toContain("lines.txt:1:");
    expect(literal.output).not.toContain("lines.txt:2:");
    expect(literal.output).not.toContain("lines.txt:3:");
    expect(regex.ok).toBe(true);
    expect(regex.output).toContain("lines.txt:4:");
    expect(regex.output).not.toContain("lines.txt:5:");
  });

  it("rejects other nested quantifiers before reading a file", async () => {
    const work = await make_temp_dir();
    const executor = make_executor(work);
    for (const pattern of ["(a*)*", "(a+)*", "(?:a+)+"]) {
      const result = await executor.execute("grep_files", { pattern, path: "missing.txt" });
      expect(result.ok).toBe(false);
      expect(result.error).toBe(`unsafe_regex: nested quantifiers are not supported (${pattern})`);
    }
  });

  it("still searches a single quantified group and an alternation", async () => {
    const work = await make_temp_dir();
    await writeFile(path.join(work, "ok.txt"), "aaa\nabab\n", "utf8");
    const executor = make_executor(work);
    const group = await executor.execute("grep_files", { pattern: "(a+)", path: "ok.txt" });
    const alternation = await executor.execute("grep_files", { pattern: "(a|b)+", path: "ok.txt" });
    expect(group.ok).toBe(true);
    expect(group.output).toContain("ok.txt:1: aaa");
    expect(alternation.ok).toBe(true);
    expect(alternation.output).toContain("ok.txt:1: aaa");
    expect(alternation.output).toContain("ok.txt:2: abab");
  });

  it("floors max_results at one and ignores a non-numeric cap", async () => {
    const work = await make_temp_dir();
    await writeFile(path.join(work, "many.txt"), "hit\nhit\nhit\n", "utf8");
    const executor = make_executor(work);
    const floored = await executor.execute("grep_files", { pattern: "hit", path: "many.txt", max_results: 0 });
    const fractional = await executor.execute("grep_files", { pattern: "hit", path: "many.txt", max_results: 2.9 });
    const text_cap = await executor.execute("grep_files", {
      pattern: "hit",
      path: "many.txt",
      max_results: "2",
    });
    expect(floored.ok).toBe(true);
    expect(floored.output).toBe("many.txt:1: hit\n(... 1 more matches suppressed)");
    expect(fractional.output).toBe(
      "many.txt:1: hit\nmany.txt:2: hit\n(... 1 more matches suppressed)",
    );
    expect(text_cap.output).toBe("many.txt:1: hit\nmany.txt:2: hit\nmany.txt:3: hit");
  });

  it("skips a single file whose name misses the glob", async () => {
    const work = await make_temp_dir();
    await writeFile(path.join(work, "note.md"), "hello\n", "utf8");
    const executor = make_executor(work);
    const missed = await executor.execute("grep_files", { pattern: "hello", path: "note.md", glob: "*.ts" });
    const matched = await executor.execute("grep_files", { pattern: "hello", path: "note.md", glob: "*.md" });
    expect(missed.ok).toBe(true);
    expect(missed.output).toBe("");
    expect(matched.ok).toBe(true);
    expect(matched.output).toContain("note.md:1: hello");
  });
});

describe("S-9 HTTP stream clamp", () => {
  it("rejects oversized content-length before buffering", () => {
    const response = new Response("tiny", {
      status: 200,
      headers: { "content-length": String(50_000_000) },
    });
    expect(() => reject_oversized_content_length(response, 1000)).toThrow(/body_too_large/);
  });

  it("allows a content-length at the budget and ignores a non-numeric one", () => {
    const with_length = (value: string): Response =>
      new Response("abcd", { headers: { "content-length": value } });
    expect(() => reject_oversized_content_length(with_length("4"), 4)).not.toThrow();
    expect(() => reject_oversized_content_length(with_length("5"), 4)).toThrow(/body_too_large/);
    expect(() => reject_oversized_content_length(with_length("1000"), 1000)).not.toThrow();
    expect(() => reject_oversized_content_length(with_length("1001"), 1000)).toThrow(
      "body_too_large: content-length 1001 exceeds 1000",
    );
    expect(() => reject_oversized_content_length(with_length("nope"), 1)).not.toThrow();
    expect(() => reject_oversized_content_length(with_length(""), 1)).not.toThrow();
    expect(() => reject_oversized_content_length(with_length("-1"), 1)).not.toThrow();
    expect(() => reject_oversized_content_length(new Response("abcd"), 1)).not.toThrow();
  });

  it("stops a multibyte chunk at the byte budget and survives a cancel failure", async () => {
    const euro = Buffer.from("€");
    expect(euro.byteLength).toBe(3);
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(euro);
        if (pulls > 1) {
          controller.close();
        }
      },
      cancel() {
        return Promise.reject(new Error("cancel failed"));
      },
    });
    const clamped = await read_clamped_text(new Response(stream), 4);
    expect(clamped.bytes_read).toBe(4);
    expect(clamped.truncated).toBe(true);
    expect(clamped.text.match(/€/g)?.length).toBe(1);
  });

  it("streams only up to the byte budget from a ReadableStream body", async () => {
    const chunk = new Uint8Array(1000).fill(65);
    let reads = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        if (reads > 20) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
    });
    const response = new Response(stream, { status: 200, headers: { "content-type": "text/plain" } });
    const clamped = await read_clamped_text(response, 2500);
    expect(clamped.bytes_read).toBe(2500);
    expect(clamped.truncated).toBe(true);
    expect(clamped.text.length).toBe(2500);
    expect(reads).toBeLessThan(10);
  });

  it("keeps a body that ends on the byte budget", async () => {
    const payload = new Uint8Array(8).fill(66);
    let opened = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (opened === false) {
          opened = true;
          controller.enqueue(payload);
          return;
        }
        controller.close();
      },
    });
    const clamped = await read_clamped_text(new Response(stream), payload.byteLength);
    expect(clamped.truncated).toBe(false);
    expect(clamped.bytes_read).toBe(payload.byteLength);
    expect(clamped.text).toBe("B".repeat(payload.byteLength));
  });

  it("clamps text when the response has no body stream", async () => {
    const empty = await read_clamped_text(new Response(null), 4);
    expect(empty).toEqual({ text: "", bytes_read: 0, truncated: false });
    const over = await read_clamped_text({ body: null, text: async () => "abcdef" } as Response, 4);
    expect(over).toEqual({ text: "abcd", bytes_read: 4, truncated: true });
    const exact = await read_clamped_text({ body: null, text: async () => "abcd" } as Response, 4);
    expect(exact).toEqual({ text: "abcd", bytes_read: 4, truncated: false });
  });

  it("rejects when the body stream errors", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error("stream broke");
      },
    });
    await expect(read_clamped_text(new Response(stream), 100)).rejects.toThrow(/stream broke/);
  });

  it("fetch_url clamps when content-length exceeds the byte budget", async () => {
    const work = await make_temp_dir();
    const executor = make_executor(work);
    const payload = "H".repeat(5000);
    set_url_guard_fetch(async () =>
      new Response(payload, {
        status: 200,
        headers: { "content-type": "text/plain", "content-length": String(payload.length) },
      }),
    );
    const result = await executor.execute("fetch_url", { url: "https://example.com/huge", max_chars: 40 });
    expect(result.ok).toBe(true);
    expect(result.output.length).toBeLessThan(payload.length);
    expect(result.output.includes("H")).toBe(true);
  });

  it("http_request streams a capped body via mock", async () => {
    const work = await make_temp_dir();
    const executor = make_executor(work);
    const payload = "Z".repeat(5000);
    set_url_guard_fetch(async () =>
      new Response(payload, { status: 200, headers: { "content-type": "text/plain" } }),
    );
    const result = await executor.execute("http_request", {
      url: "https://example.com/data",
      max_chars: 100,
    });
    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.output.includes("ZZZZ")).toBe(true);
    expect(result.output.length).toBeLessThan(payload.length);
  });

  it("web_search clamps the HTML body before parsing", async () => {
    const work = await make_temp_dir();
    const executor = make_executor(work);
    const html = [
      "<html><body>",
      '<a class="result__a" href="https://example.com">Example</a>',
      "x".repeat(1000),
      "</body></html>",
    ].join("");
    globalThis.fetch = (async () =>
      new Response(html, { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
    const result = await executor.execute("web_search", { query: "example" });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("Example");
  });
});
