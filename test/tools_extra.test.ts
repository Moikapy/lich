import { spawn } from "node:child_process";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import dns from "node:dns/promises";
import { existsSync, readFileSync, type Dirent } from "node:fs";
import { mkdir, mkdtemp, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { register_builtin_tools } from "../src/tools/builtin/index.js";
import { TMP_BASE } from "./helpers/tmp_base.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { http_request_tool } from "../src/tools/builtin/http_request.js";
import { is_blocked_ip, reset_url_guard_fetch, safe_fetch, set_url_guard_fetch } from "../src/tools/url_guard.js";

let tmp_root: string;
let executor: ToolExecutor;

function fake_response(body: string, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  const status = init.status ?? 200;
  return new Response(body, { status, headers: init.headers ?? {} });
}

/** String bodies default to text/plain; drop that so a missing type stays unknown. */
function response_without_type(body: string, headers: Record<string, string> = {}): Response {
  const response = new Response(body, { headers });
  response.headers.delete("content-type");
  return response;
}

/** /proc cmdline is empty until exec finishes (#118). Poll only until `needle` appears. */
async function cmdline_containing(pid: number, needle: string): Promise<string> {
  const cmdline_path = `/proc/${pid}/cmdline`;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (existsSync(cmdline_path)) {
      const text = readFileSync(cmdline_path).toString("utf8");
      if (text.includes(needle)) {
        return text;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return "";
}

const real_fetch: typeof fetch = globalThis.fetch;

/** Stub both url_guard (safe_fetch) and global fetch (web_search). */
function stub_fetch(mock_fn: typeof fetch): void {
  set_url_guard_fetch(mock_fn);
  globalThis.fetch = mock_fn as typeof fetch;
}

/** Restore both fetch seams. */
function restore_fetch(): void {
  reset_url_guard_fetch();
  globalThis.fetch = real_fetch;
}

async function write_temp(relative: string, content: string | Buffer): Promise<void> {
  const target = path.join(tmp_root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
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
    await remove_quiet(file);
  }
  for (let index = dirs.length - 1; index >= 0; index -= 1) {
    const dir = dirs[index];
    if (dir !== undefined) {
      await remove_quiet(dir);
    }
  }
}

async function remove_quiet(target: string): Promise<void> {
  try {
    await unlink(target);
  } catch {
    try {
      await rmdir(target);
    } catch {
      // best-effort cleanup only
    }
  }
}

const DDG_HTML = [
  "<html><body>",
  '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fen&amp;rut=abc">Node.js &amp; More</a>',
  '<a class="result__a" href="https://github.com/nodejs/node">nodejs/node &#x27;repo&#x27;</a>',
  "</body></html>",
].join("\n");

beforeAll(async () => {
  await mkdir(TMP_BASE, { recursive: true });
  tmp_root = await mkdtemp(path.join(TMP_BASE, "tools-extra-"));
  const registry = new ToolRegistry();
  register_builtin_tools(registry);
  executor = new ToolExecutor(registry, { work_dir: tmp_root, env: {} });
});

beforeEach(() => {
  process.env.LICH_TEST_SECRET_1 = "hush-hush";
  process.env.LICH_TEST_PLAIN = "plain-value";
  vi.spyOn(dns, "lookup").mockImplementation(async (_hostname: string, options?: unknown) => {
    if (typeof options === "object" && options !== null && (options as { all?: boolean }).all === true) {
      return [{ address: "93.184.216.34", family: 4 }] as never;
    }
    return { address: "93.184.216.34", family: 4 } as never;
  });
});

afterEach(() => {
  restore_fetch();
  reset_url_guard_fetch();
  vi.restoreAllMocks();
  delete process.env.LICH_TEST_SECRET_1;
  delete process.env.LICH_TEST_PLAIN;
});

afterAll(async () => {
  await iter_rm(tmp_root);
});

describe("fetch_url", () => {
  it("returns status header, html marker, and clamped body", async () => {
    stub_fetch(vi.fn(async () =>
      fake_response("<html><body>hello world</body></html>", { headers: { "content-type": "text/html; charset=utf-8" } }),
    ));
    const result = await executor.execute("fetch_url", { url: "https://example.com/page", max_chars: 5000 });
    expect(result.ok).toBe(true);
    expect(result.output.startsWith("# 200 text/html; charset=utf-8 (")).toBe(true);
    expect(result.output.includes("[html content]")).toBe(true);
    expect(result.output.includes("hello world")).toBe(true);
  });

  it("uses bytes read when content-type is absent and content-length is not a number", async () => {
    stub_fetch(
      vi.fn(async () => response_without_type("abcd", { "content-length": "nope" })),
    );
    const result = await executor.execute("fetch_url", { url: "https://example.com/plain" });
    expect(result.ok).toBe(true);
    expect(result.output.startsWith("# 200 unknown (4 bytes)\n")).toBe(true);
    expect(result.output).toContain("abcd");
    expect(result.output.includes("[html content]")).toBe(false);
  });

  it("marks TEXT/HTML as html and rejects image/svg+xml before the body", async () => {
    stub_fetch(
      vi.fn(async () => fake_response("<p>Hi</p>", { headers: { "content-type": "TEXT/HTML" } })),
    );
    const html = await executor.execute("fetch_url", { url: "https://example.com/page" });
    expect(html.ok).toBe(true);
    expect(html.output.includes("# 200 TEXT/HTML (")).toBe(true);
    expect(html.output.includes("[html content]")).toBe(true);
    expect(html.output.includes("<p>Hi</p>")).toBe(true);

    stub_fetch(
      vi.fn(async () => fake_response("<svg></svg>", { headers: { "content-type": "image/svg+xml" } })),
    );
    const svg = await executor.execute("fetch_url", { url: "https://example.com/pic.svg" });
    expect(svg.ok).toBe(false);
    expect(svg.output).toBe("");
    expect(svg.error).toBe("unsupported_content_type: image/svg+xml");
  });

  it("maps non-2xx to http_<status> error", async () => {
    stub_fetch(vi.fn(async () => fake_response("nope", { status: 404, headers: { "content-type": "text/plain" } })));
    const result = await executor.execute("fetch_url", { url: "https://example.com/missing" });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("http_404");
  });

  it("rejects image and octet-stream content types", async () => {
    stub_fetch(
      vi.fn(async () => fake_response("bytes", { headers: { "content-type": "image/png" } })),
    );
    const image = await executor.execute("fetch_url", { url: "https://example.com/pic.png" });
    expect(image.error).toBe("unsupported_content_type: image/png");
    stub_fetch(
      vi.fn(async () => fake_response("bytes", { headers: { "content-type": "application/octet-stream" } })),
    );
    const binary = await executor.execute("fetch_url", { url: "https://example.com/blob" });
    expect(binary.error).toBe("unsupported_content_type: application/octet-stream");
  });

  it("rejects invalid urls and non-http protocols", async () => {
    const malformed = await executor.execute("fetch_url", { url: "not a url" });
    expect(malformed.ok).toBe(false);
    expect(malformed.error?.startsWith("invalid_url")).toBe(true);
    const ftp = await executor.execute("fetch_url", { url: "ftp://example.com/file" });
    expect(ftp.ok).toBe(false);
    expect(ftp.error?.startsWith("invalid_url")).toBe(true);
    const file_scheme = await executor.execute("fetch_url", { url: "file:///etc/passwd" });
    expect(file_scheme.ok).toBe(false);
    expect(file_scheme.error?.startsWith("invalid_url")).toBe(true);
  });

  it("converts fetch failures into ok:false with a message", async () => {
    stub_fetch(vi.fn(async () => {
      throw new Error("connect ECONNREFUSED 93.184.216.34:1");
    }));
    const result = await executor.execute("fetch_url", { url: "https://example.com:1/x" });
    expect(result.ok).toBe(false);
    expect(result.error?.includes("ECONNREFUSED")).toBe(true);
  });

  it("blocks loopback, link-local, and private URLs before fetch", async () => {
    const fetch_mock = vi.fn(async () => fake_response("nope"));
    stub_fetch(fetch_mock);
    for (const url of ["http://127.0.0.1/", "http://169.254.169.254/latest", "http://10.0.0.1/", "http://[::1]/"]) {
      const result = await executor.execute("fetch_url", { url });
      expect(result.ok).toBe(false);
      expect(result.error?.startsWith("blocked_url")).toBe(true);
    }
    expect(fetch_mock).not.toHaveBeenCalled();
    expect(is_blocked_ip("192.168.1.1")).toBe(true);
    expect(is_blocked_ip("8.8.8.8")).toBe(false);
  });

  it("revalidates redirect hops and refuses a private Location", async () => {
    const fetch_mock = vi.fn(async () =>
      fake_response("", { status: 302, headers: { location: "http://127.0.0.1/secret", "content-type": "text/plain" } }),
    );
    stub_fetch(fetch_mock);
    const result = await executor.execute("fetch_url", { url: "https://example.com/start" });
    expect(result.ok).toBe(false);
    expect(result.error?.startsWith("blocked_url")).toBe(true);
    expect(fetch_mock).toHaveBeenCalledTimes(1);
  });

  it("stops after five redirects and does not replay a POST body", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    set_url_guard_fetch(async (input, init) => {
      calls.push({
        url: String(input),
        method: String(init?.method ?? "GET"),
        body: init?.body,
      });
      const hop = calls.length;
      if (hop < 3) {
        return fake_response("", {
          status: 307,
          headers: { location: hop === 1 ? "/next" : "http://8.8.8.8/last" },
        });
      }
      return fake_response("landed", { headers: { "content-type": "text/plain" } });
    });
    const followed = await safe_fetch("http://1.1.1.1/start", { method: "POST", body: "secret-body" });
    expect(await followed.text()).toBe("landed");
    expect(calls.map((call) => call.url)).toEqual([
      "http://1.1.1.1/start",
      "http://1.1.1.1/next",
      "http://8.8.8.8/last",
    ]);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toBe("secret-body");
    expect(calls[1]?.method).toBe("GET");
    expect(calls[1]?.body).toBeUndefined();
    expect(calls[2]?.body).toBeUndefined();

    calls.length = 0;
    set_url_guard_fetch(async (input) => {
      calls.push({ url: String(input), method: "GET", body: undefined });
      return fake_response("", {
        status: 302,
        headers: { location: `http://1.1.1.1/hop-${calls.length}` },
      });
    });
    await expect(safe_fetch("http://1.1.1.1/loop")).rejects.toThrow(/too_many_redirects/);
    expect(calls).toHaveLength(5);
  });

  it("returns a non-redirect status without following Location", async () => {
    const fetch_mock = vi.fn(async () =>
      fake_response("stay", { status: 200, headers: { location: "http://8.8.8.8/elsewhere" } }),
    );
    set_url_guard_fetch(fetch_mock);
    const response = await safe_fetch("http://1.1.1.1/cached");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("stay");
    expect(fetch_mock).toHaveBeenCalledTimes(1);
  });

  it("keeps the https hostname in the URL handed to fetch (TLS/SNI)", async () => {
    const fetch_mock = vi.fn(async (_input: string | URL | Request) =>
      fake_response("zen", { headers: { "content-type": "text/plain" } }),
    );
    stub_fetch(fetch_mock);
    const result = await executor.execute("fetch_url", { url: "https://example.com/zen" });
    expect(result.ok).toBe(true);
    const called = fetch_mock.mock.calls[0] as unknown as [string] | undefined;
    expect(called?.[0]).toBe("https://example.com/zen");
    expect(String(called?.[0])).not.toMatch(/93\.184\.216\.34/);
  });
});

describe("web_search", () => {
  it("parses results, unwraps ddg redirects, and decodes entities", async () => {
    stub_fetch(vi.fn(async () => fake_response(DDG_HTML, { headers: { "content-type": "text/html" } })));
    const result = await executor.execute("web_search", { query: "nodejs official site" });
    expect(result.ok).toBe(true);
    expect(result.output.includes("1. Node.js & More")).toBe(true);
    expect(result.output.includes("   https://nodejs.org/en")).toBe(true);
    expect(result.output.includes("2. nodejs/node 'repo'")).toBe(true);
    expect(result.output.includes("duckduckgo.com/l/")).toBe(false);
  });

  it("reports no results for empty html", async () => {
    stub_fetch(vi.fn(async () => fake_response("<html><body>nothing here</body></html>")));
    const result = await executor.execute("web_search", { query: "zero match query" });
    expect(result.ok).toBe(true);
    expect(result.output).toBe("no results");
  });

  it("wraps http failures as search_failed", async () => {
    stub_fetch(vi.fn(async () => fake_response("robot", { status: 403, headers: { "content-type": "text/plain" } })));
    const denied = await executor.execute("web_search", { query: "anything" });
    expect(denied.ok).toBe(false);
    expect(denied.error).toBe("search_failed: http_403");
    stub_fetch(vi.fn(async () => {
      throw new Error("network down");
    }));
    const thrown = await executor.execute("web_search", { query: "anything" });
    expect(thrown.ok).toBe(false);
    expect(thrown.error?.startsWith("search_failed:")).toBe(true);
  });
});

describe("http_request", () => {
  it("passes method, headers, and body through; renders status/content-type/body", async () => {
    const fetch_mock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      fake_response('{"ok":true}', { headers: { "content-type": "application/json", "ratelimit-remaining": "59" } }),
    );
    stub_fetch(fetch_mock);
    const result = await executor.execute("http_request", {
      url: "https://api.example.com/v1/items",
      method: "post",
      headers: { "content-type": "application/json", "x-token": "abc" },
      body: '{"name":"test"}',
    });
    expect(result.ok).toBe(true);
    const call = fetch_mock.mock.calls[0] as unknown as [string, RequestInit] | undefined;
    expect(call !== undefined).toBe(true);
    const init = call?.[1];
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(init?.body).toBe('{"name":"test"}');
    expect(result.output.includes("# status 200")).toBe(true);
    expect(result.output.includes("# content-type application/json")).toBe(true);
    expect(result.output.includes("# header ratelimit-remaining: 59")).toBe(true);
    expect(result.output.includes('{"ok":true}')).toBe(true);
  });

  it("reports a non-2xx status as a failure but keeps status and body", async () => {
    stub_fetch(vi.fn(async () => fake_response('{"error":"nope"}', { status: 404, headers: { "content-type": "application/json" } })));
    const result = await executor.execute("http_request", { url: "https://api.example.com/missing" });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("http_404");
    expect(result.output).toContain("# status 404");
    expect(result.output).toContain('{"error":"nope"}');
  });

  it("sends no body for HEAD and drops null or non-object headers", async () => {
    const fetch_mock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => fake_response(""));
    stub_fetch(fetch_mock);
    const result = await executor.execute("http_request", {
      url: "https://api.example.com/ping",
      method: "head",
      headers: { "x-keep": "yes", "x-skip": null },
      body: "should-not-send",
    });
    expect(result.ok).toBe(true);
    const call = fetch_mock.mock.calls[0] as unknown as [string, RequestInit] | undefined;
    const init = call?.[1];
    expect(init?.method).toBe("HEAD");
    expect(init?.body).toBeUndefined();
    const headers = new Headers(init?.headers);
    expect(headers.get("x-keep")).toBe("yes");
    expect(headers.has("x-skip")).toBe(false);

    fetch_mock.mockClear();
    await executor.execute("http_request", {
      url: "https://api.example.com/ping",
      headers: ["x-token", "abc"],
    });
    expect(fetch_mock).toHaveBeenCalledTimes(1);
    const second = fetch_mock.mock.calls[0] as unknown as [string, RequestInit] | undefined;
    expect([...new Headers(second?.[1]?.headers).keys()]).toEqual([]);
  });

  it("forwards an already-aborted caller signal into the request", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetch_mock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.signal?.aborted).toBe(true);
      throw new DOMException("The operation was aborted", "AbortError");
    });
    stub_fetch(fetch_mock);
    const result = await http_request_tool.execute(
      { url: "https://api.example.com/ping" },
      { work_dir: tmp_root, env: {}, signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("aborted");
    expect(fetch_mock).toHaveBeenCalledTimes(1);
  });

  it("sends no body for GET and rejects invalid methods", async () => {
    const fetch_mock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => fake_response("fine"));
    stub_fetch(fetch_mock);
    const result = await executor.execute("http_request", { url: "https://api.example.com/ping", method: "GET", body: "ignored" });
    expect(result.ok).toBe(true);
    const call = fetch_mock.mock.calls[0] as unknown as [string, RequestInit] | undefined;
    expect(call !== undefined).toBe(true);
    const init = call?.[1];
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
    const bad = await executor.execute("http_request", { url: "https://api.example.com/ping", method: "TRACE" });
    expect(bad.ok).toBe(false);
    expect(bad.error?.startsWith("invalid_method")).toBe(true);
  });
});

describe("process_list", () => {
  it("lists real processes and honors the filter", async () => {
    const listing = await executor.execute("process_list", {});
    expect(listing.ok).toBe(true);
    const lines = listing.output.split("\n");
    expect(lines.length > 1).toBe(true);
    expect(lines[0]?.includes("\t")).toBe(true);
    // Anchor the filter assertion to the runner executable itself: guaranteed
    // present on any CI runner, unlike a spawned marker whose /proc cmdline is
    // transiently empty mid-exec, which raced on ubuntu runners (#118).
    const runner = path.basename(process.execPath);
    const self_filter = await executor.execute("process_list", { filter: runner, max_results: 500 });
    expect(self_filter.ok).toBe(true);
    expect(self_filter.output.includes(runner)).toBe(true);
    // Require our own row via its pid prefix: the bare substring match above
    // would also pass on any foreign cmdline mentioning the runner token (#119).
    expect(self_filter.output.split("\n").some((line) => line.startsWith(`${process.pid}\t`))).toBe(true);
    const filtered = await executor.execute("process_list", { filter: "no_such_filter_xyz" });
    expect(filtered.ok).toBe(true);
    expect(filtered.output).toBe("no matching processes");
  });

  it("keeps a long command line to 200 chars so a tail secret is not listed", async () => {
    const marker = `zqvis${Date.now().toString(36)}`;
    const secret = `ARGV_TAIL_${marker}`;
    const script = "setInterval(()=>{},1e9)";
    const arg = `${marker}${"x".repeat(200)}${secret}`;
    const joined = [process.execPath, "-e", script, arg].join(" ");
    expect(joined.indexOf(marker)).toBeGreaterThanOrEqual(0);
    expect(joined.indexOf(marker)).toBeLessThan(200);
    expect(joined.indexOf(secret)).toBeGreaterThanOrEqual(200);

    const child = spawn(process.execPath, ["-e", script, arg], { stdio: "ignore" });
    try {
      const pid = child.pid;
      expect(typeof pid).toBe("number");
      const raw = await cmdline_containing(pid ?? -1, secret);
      expect(raw.includes(secret)).toBe(true);

      const visible = await executor.execute("process_list", { filter: marker, max_results: 50 });
      expect(visible.ok).toBe(true);
      expect(visible.output.includes(`${pid}\t`)).toBe(true);
      expect(visible.output.includes(marker)).toBe(true);
      expect(visible.output.includes(secret)).toBe(false);

      const hidden = await executor.execute("process_list", { filter: secret });
      expect(hidden.ok).toBe(true);
      expect(hidden.output).toBe("no matching processes");
    } finally {
      child.kill("SIGKILL");
    }
  });
});

describe("disk_usage", () => {
  it("sorts du sizes descending with a total and blocks path escapes", async () => {
    await write_temp("du/small.txt", "x");
    await write_temp("du/big.txt", "y".repeat(1024));
    const result = await executor.execute("disk_usage", { path: "du" });
    expect(result.ok).toBe(true);
    const lines = result.output.split("\n");
    const total_line = lines[lines.length - 1] ?? "";
    expect(total_line.startsWith("TOTAL\t")).toBe(true);
    const big_index = result.output.indexOf("big.txt");
    const small_index = result.output.indexOf("small.txt");
    expect(big_index >= 0 && small_index > big_index).toBe(true);
    const escape = await executor.execute("disk_usage", { path: "../../etc" });
    expect(escape.ok).toBe(false);
    expect(escape.error?.startsWith("path_escape")).toBe(true);
  });
});

describe("env_get", () => {
  it("masks values unless revealed and always redacts secret-ish names", async () => {
    const hidden = await executor.execute("env_get", { keys: ["LICH_TEST_SECRET_1"] });
    expect(hidden.ok).toBe(true);
    expect(hidden.output).toBe("LICH_TEST_SECRET_1=set (9 chars)");
    const revealed = await executor.execute("env_get", { keys: ["LICH_TEST_SECRET_1"], reveal: true });
    expect(revealed.output).toBe("LICH_TEST_SECRET_1=<redacted: 9 chars>");
    const plain = await executor.execute("env_get", { keys: ["LICH_TEST_PLAIN"], reveal: true });
    expect(plain.output).toBe("LICH_TEST_PLAIN=plain-value");
  });

  it("lists names only by default and supports prefix and unset keys", async () => {
    const names = await executor.execute("env_get", {});
    expect(names.ok).toBe(true);
    expect(names.output.includes("LICH_TEST_PLAIN")).toBe(true);
    expect(names.output.includes("plain-value")).toBe(false);
    const prefix = await executor.execute("env_get", { prefix: "LICH_TEST_" });
    expect(prefix.ok).toBe(true);
    expect(prefix.output.includes("LICH_TEST_PLAIN=set")).toBe(true);
    const unset = await executor.execute("env_get", { keys: ["LICH_TEST_ABSENT_XYZ"] });
    expect(unset.output).toBe("LICH_TEST_ABSENT_XYZ=<unset>");
  });

  it("never leaks secret values even when revealed", async () => {
    const direct = await executor.execute("env_get", { keys: ["LICH_TEST_SECRET_1"], reveal: true });
    expect(direct.ok).toBe(true);
    expect(direct.output.includes("hush-hush")).toBe(false);
  });

  it("prefers explicit keys over a prefix and ignores a non-boolean reveal", async () => {
    const named = ["LICH_TEST_PASSWORD", "LICH_TEST_CREDENTIAL", "LICH_TEST_AUTH"] as const;
    process.env.LICH_TEST_PASSWORD = "pw-value";
    process.env.LICH_TEST_CREDENTIAL = "cred-value";
    process.env.LICH_TEST_AUTH = "auth-value";
    process.env.LICH_TEST_EMPTY = "";
    const long_tail = "TAIL-SHOULD-NOT-LEAK";
    process.env.LICH_TEST_PLAIN = `${"p".repeat(2000)}${long_tail}`;
    try {
      const keys_win = await executor.execute("env_get", {
        keys: ["LICH_TEST_PLAIN"],
        prefix: "LICH_TEST_SECRET",
        reveal: true,
      });
      expect(keys_win.output.startsWith("LICH_TEST_PLAIN=")).toBe(true);
      expect(keys_win.output).not.toContain("LICH_TEST_SECRET_1");
      expect(keys_win.output).not.toContain("hush-hush");
      expect(keys_win.output).not.toContain(long_tail);
      expect(keys_win.output).toBe(`LICH_TEST_PLAIN=${"p".repeat(2000)}`);
      const string_reveal = await executor.execute("env_get", {
        keys: ["LICH_TEST_PLAIN"],
        reveal: "true",
      });
      expect(string_reveal.output).toBe(`LICH_TEST_PLAIN=set (${process.env.LICH_TEST_PLAIN?.length} chars)`);
      expect(string_reveal.output).not.toContain(long_tail);
      const redacted = await executor.execute("env_get", { keys: [...named], reveal: true });
      expect(redacted.output).toBe(
        [
          "LICH_TEST_PASSWORD=<redacted: 8 chars>",
          "LICH_TEST_CREDENTIAL=<redacted: 10 chars>",
          "LICH_TEST_AUTH=<redacted: 10 chars>",
        ].join("\n"),
      );
      expect(redacted.output).not.toContain("pw-value");
      expect(redacted.output).not.toContain("cred-value");
      expect(redacted.output).not.toContain("auth-value");
      const empty = await executor.execute("env_get", { keys: ["LICH_TEST_EMPTY"] });
      expect(empty.output).toBe("LICH_TEST_EMPTY=set (0 chars)");
    } finally {
      delete process.env.LICH_TEST_PASSWORD;
      delete process.env.LICH_TEST_CREDENTIAL;
      delete process.env.LICH_TEST_AUTH;
      delete process.env.LICH_TEST_EMPTY;
      process.env.LICH_TEST_PLAIN = "plain-value";
    }
  });

  it("drops empty, non-string, and past-the-cap keys", async () => {
    const names = Array.from({ length: 50 }, (_unused, index) => `LICH_TEST_ABSENT_${index}`);
    const result = await executor.execute("env_get", {
      keys: ["", 4, ...names, "LICH_TEST_PLAIN"],
    });
    expect(result.ok).toBe(true);
    expect(result.output.split("\n")).toHaveLength(50);
    expect(result.output).not.toContain("LICH_TEST_PLAIN");
    expect(result.output.endsWith("LICH_TEST_ABSENT_49=<unset>")).toBe(true);
  });
});