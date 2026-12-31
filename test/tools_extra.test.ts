import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http, { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import { mkdir, mkdtemp, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type { Dirent } from "node:fs";
import path from "node:path";
import { register_builtin_tools } from "../src/tools/builtin/index.js";
import { TMP_BASE } from "./helpers/tmp_base.js";
import { ToolExecutor } from "../src/tools/executor.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { compose_abort_signal } from "../src/tools/builtin/fetch_url.js";
import { http_request_tool } from "../src/tools/builtin/http_request.js";
import { is_blocked_ip, reset_url_guard_fetch, safe_fetch, set_url_guard_fetch } from "../src/tools/url_guard.js";

let tmp_root: string;
let executor: ToolExecutor;

function fake_response(body: string, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  const status = init.status ?? 200;
  return new Response(body, { status, headers: init.headers ?? {} });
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

describe("compose_abort_signal", () => {
  it("follows the caller signal, already aborted or aborted later, before the timeout", () => {
    const caller = new AbortController();
    const combined = compose_abort_signal(60_000, caller.signal);
    expect(combined.aborted).toBe(false);
    caller.abort();
    expect(combined.aborted).toBe(true);
    expect(compose_abort_signal(60_000, caller.signal).aborted).toBe(true);
  });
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

  it("reports measured bytes, treats TEXT/HTML as html, and rejects parameterized images", async () => {
    const body = "café";
    stub_fetch(vi.fn(async () => fake_response(body, { headers: { "content-type": "text/plain" } })));
    const missing = await executor.execute("fetch_url", { url: "https://example.com/a" });
    expect(missing.ok).toBe(true);
    expect(missing.output.startsWith("# 200 text/plain (5 bytes)")).toBe(true);

    stub_fetch(
      vi.fn(async () => fake_response(body, { headers: { "content-type": "text/plain", "content-length": "nope" } })),
    );
    const non_numeric = await executor.execute("fetch_url", { url: "https://example.com/a" });
    expect(non_numeric.output.startsWith("# 200 text/plain (5 bytes)")).toBe(true);

    stub_fetch(
      vi.fn(async () => fake_response("hi", { headers: { "content-type": "text/plain", "content-length": "0" } })),
    );
    const declared = await executor.execute("fetch_url", { url: "https://example.com/a" });
    expect(declared.output.startsWith("# 200 text/plain (0 bytes)")).toBe(true);
    expect(declared.output).toContain("hi");

    const untyped = new Response("abcd");
    untyped.headers.delete("content-type");
    stub_fetch(vi.fn(async () => untyped));
    const unknown = await executor.execute("fetch_url", { url: "https://example.com/plain" });
    expect(unknown.output.startsWith("# 200 unknown (4 bytes)\n")).toBe(true);
    expect(unknown.output.includes("[html content]")).toBe(false);

    stub_fetch(vi.fn(async () => fake_response("<p>Hi</p>", { headers: { "content-type": "TEXT/HTML" } })));
    const html = await executor.execute("fetch_url", { url: "https://example.com/page" });
    expect(html.ok).toBe(true);
    expect(html.output.includes("# 200 TEXT/HTML (")).toBe(true);
    expect(html.output.includes("[html content]")).toBe(true);

    const marker = "BODY-MUST-NOT-LEAK";
    stub_fetch(vi.fn(async () => fake_response(marker, { status: 500, headers: { "content-type": "text/html" } })));
    const failed = await executor.execute("fetch_url", { url: "https://example.com/boom" });
    expect(failed).toEqual({ ok: false, output: "", error: "http_500" });

    stub_fetch(
      vi.fn(async () => fake_response(marker, { headers: { "content-type": "image/svg+xml" } })),
    );
    const svg = await executor.execute("fetch_url", { url: "https://example.com/pic.svg" });
    expect(svg.ok).toBe(false);
    expect(svg.output).toBe("");
    expect(svg.error).toBe("unsupported_content_type: image/svg+xml");

    stub_fetch(
      vi.fn(async () =>
        fake_response(marker, { headers: { "content-type": "application/octet-stream; charset=binary" } }),
      ),
    );
    const binary = await executor.execute("fetch_url", { url: "https://example.com/blob" });
    expect(binary.error).toBe("unsupported_content_type: application/octet-stream; charset=binary");
    expect(JSON.stringify([failed, svg, binary])).not.toContain(marker);
  });

  it("maps non-2xx to http_<status> error", async () => {
    stub_fetch(vi.fn(async () => fake_response("nope", { status: 404, headers: { "content-type": "text/plain" } })));
    const result = await executor.execute("fetch_url", { url: "https://example.com/missing" });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("http_404");
    expect(result.output).toBe("");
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

  it("rejects data and javascript urls before fetch", async () => {
    const fetch_mock = vi.fn(async () => fake_response("DATA_URL_SECRET"));
    stub_fetch(fetch_mock);
    for (const url of ["data:text/plain,DATA_URL_SECRET", "javascript:alert(1)"]) {
      const fetched = await executor.execute("fetch_url", { url });
      expect(fetched.ok, url).toBe(false);
      expect(fetched.output, url).toBe("");
      expect(fetched.error?.startsWith("invalid_url"), url).toBe(true);
      expect(fetched.error?.includes("DATA_URL_SECRET"), url).toBe(false);
      const posted = await executor.execute("http_request", { url });
      expect(posted.ok, url).toBe(false);
      expect(posted.output, url).toBe("");
      expect(posted.error?.startsWith("invalid_url"), url).toBe(true);
    }
    expect(fetch_mock).not.toHaveBeenCalled();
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

  it("blocks a protocol-relative loopback redirect and ignores an empty Location", async () => {
    const relative = vi.fn(async () =>
      fake_response("redir", { status: 302, headers: { location: "//127.0.0.1/secret" } }),
    );
    set_url_guard_fetch(relative);
    await expect(safe_fetch("http://1.1.1.1/start")).rejects.toThrow("blocked_url: 127.0.0.1");
    expect(relative).toHaveBeenCalledTimes(1);

    const empty_location = vi.fn(async () => fake_response("stay-here", { status: 302, headers: { location: "" } }));
    set_url_guard_fetch(empty_location);
    const response = await safe_fetch("http://1.1.1.1/start");
    expect(response.status).toBe(302);
    expect(await response.text()).toBe("stay-here");
    expect(empty_location).toHaveBeenCalledTimes(1);
  });

  it("does not follow a 302 with no Location and drops the redirect body", async () => {
    const fetch_mock = vi.fn(async () =>
      fake_response("REDIRECT_SECRET_BODY", { status: 302, headers: { "content-type": "text/plain" } }),
    );
    stub_fetch(fetch_mock);
    const result = await executor.execute("fetch_url", { url: "https://example.com/start" });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("http_302");
    expect(result.output).toBe("");
    expect(result.output.includes("REDIRECT_SECRET_BODY")).toBe(false);
    expect(fetch_mock).toHaveBeenCalledTimes(1);
  });

  it("refuses a redirect Location that is not http(s) and does not fetch the next hop", async () => {
    vi.mocked(dns.lookup).mockImplementation(async (hostname: string, options?: unknown) => {
      if (hostname.length === 0) {
        return [] as never;
      }
      if (typeof options === "object" && options !== null && (options as { all?: boolean }).all === true) {
        return [{ address: "93.184.216.34", family: 4 }] as never;
      }
      return { address: "93.184.216.34", family: 4 } as never;
    });
    const redirected = vi.fn(async () =>
      fake_response("root:FILE_REDIRECT_SECRET", {
        status: 302,
        headers: { location: "file:///etc/passwd", "content-type": "text/plain" },
      }),
    );
    stub_fetch(redirected);
    const blocked = await executor.execute("fetch_url", { url: "https://example.com/start" });
    expect(blocked.ok).toBe(false);
    expect(blocked.output).toBe("");
    expect(blocked.error?.startsWith("blocked_url")).toBe(true);
    expect(blocked.error).not.toContain("FILE_REDIRECT_SECRET");
    expect(redirected).toHaveBeenCalledTimes(1);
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

  it("drops a POST body and cross-origin credentials on 301, 303, and 308", async () => {
    for (const status of [301, 303, 308]) {
      const hops: Array<{ url: string; method: string; body: unknown; authorization: string | null }> = [];
      set_url_guard_fetch(async (input, init) => {
        hops.push({
          url: String(input),
          method: String(init?.method ?? "GET"),
          body: init?.body,
          authorization: new Headers(init?.headers).get("authorization"),
        });
        if (hops.length === 1) {
          return fake_response("", {
            status,
            headers: { location: "https://evil.example/steal" },
          });
        }
        return fake_response("landed", { headers: { "content-type": "text/plain" } });
      });
      const followed = await safe_fetch("https://api.example/start", {
        method: "POST",
        body: "secret-body",
        headers: { authorization: "Bearer tok" },
      });
      expect(await followed.text()).toBe("landed");
      expect(hops).toEqual([
        {
          url: "https://api.example/start",
          method: "POST",
          body: "secret-body",
          authorization: "Bearer tok",
        },
        {
          url: "https://evil.example/steal",
          method: "GET",
          body: undefined,
          authorization: null,
        },
      ]);
    }
  });

  it("rejects a non-byte body before opening a socket", async () => {
    reset_url_guard_fetch();
    const http_request = vi.spyOn(http, "request");
    const https_request = vi.spyOn(https, "request");
    const bodies: Array<RequestInit["body"]> = [
      new Blob(["x"]),
      new URLSearchParams("a=1"),
      1 as unknown as RequestInit["body"],
    ];
    try {
      for (const body of bodies) {
        await expect(
          safe_fetch("http://192.0.2.1/pinned", {
            method: "POST",
            body,
            signal: AbortSignal.timeout(500),
          }),
        ).rejects.toThrow(/blocked_url: unsupported_body/);
      }
      expect(http_request).not.toHaveBeenCalled();
      expect(https_request).not.toHaveBeenCalled();
    } finally {
      http_request.mockRestore();
      https_request.mockRestore();
    }
  });

  it("keeps credential headers on a same-origin redirect and drops them cross-origin", async () => {
    const calls: Array<{ url: string; authorization: string | null; cookie: string | null; api_key: string | null; accept: string | null }> = [];
    set_url_guard_fetch(async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        authorization: headers.get("authorization"),
        cookie: headers.get("cookie"),
        api_key: headers.get("x-api-key"),
        accept: headers.get("accept"),
      });
      if (calls.length === 1) {
        return fake_response("", { status: 302, headers: { location: "https://api.example/next" } });
      }
      if (calls.length === 2) {
        return fake_response("", { status: 302, headers: { location: "https://evil.example/steal" } });
      }
      return fake_response("landed", { headers: { "content-type": "text/plain" } });
    });
    const response = await safe_fetch("https://api.example/start", {
      headers: { authorization: "Bearer secret", cookie: "sid=1", "x-api-key": "k", accept: "text/plain" },
    });
    expect(response.status).toBe(200);
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.example/start",
      "https://api.example/next",
      "https://evil.example/steal",
    ]);
    expect(calls[0]).toMatchObject({ authorization: "Bearer secret", cookie: "sid=1", api_key: "k", accept: "text/plain" });
    expect(calls[1]).toMatchObject({ authorization: "Bearer secret", cookie: "sid=1", api_key: "k", accept: "text/plain" });
    expect(calls[2]).toMatchObject({ authorization: null, cookie: null, api_key: null, accept: "text/plain" });
  });

  it("drops token, password, and secret headers when a redirect changes port", async () => {
    const calls: Array<{
      url: string;
      token: string | null;
      password: string | null;
      secret: string | null;
      request_id: string | null;
    }> = [];
    set_url_guard_fetch(async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        token: headers.get("x-auth-token"),
        password: headers.get("password"),
        secret: headers.get("x-client-secret"),
        request_id: headers.get("x-request-id"),
      });
      if (calls.length === 1) {
        return fake_response("", { status: 302, headers: { location: "https://api.example:8443/steal" } });
      }
      return fake_response("landed", { headers: { "content-type": "text/plain" } });
    });
    const response = await safe_fetch("https://api.example/start", {
      headers: {
        "x-auth-token": "tok",
        password: "pw",
        "x-client-secret": "sec",
        "x-request-id": "rid",
      },
    });
    expect(response.status).toBe(200);
    expect(calls.map((call) => call.url)).toEqual(["https://api.example/start", "https://api.example:8443/steal"]);
    expect(calls[0]).toMatchObject({ token: "tok", password: "pw", secret: "sec", request_id: "rid" });
    expect(calls[1]).toMatchObject({ token: null, password: null, secret: null, request_id: "rid" });
  });

  it("drops credentials when a redirect changes scheme and keeps them on the default port", async () => {
    const calls: Array<{ url: string; authorization: string | null; accept: string | null }> = [];
    set_url_guard_fetch(async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        authorization: headers.get("authorization"),
        accept: headers.get("accept"),
      });
      if (calls.length === 1) {
        return fake_response("", { status: 302, headers: { location: "https://api.example:443/next" } });
      }
      if (calls.length === 2) {
        return fake_response("", { status: 302, headers: { location: "http://api.example/steal" } });
      }
      return fake_response("landed", { headers: { "content-type": "text/plain" } });
    });
    const response = await safe_fetch("https://api.example/start", {
      headers: { authorization: "Bearer secret", accept: "text/plain" },
    });
    expect(response.status).toBe(200);
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.example/start",
      "https://api.example/next",
      "http://api.example/steal",
    ]);
    expect(calls[0]).toMatchObject({ authorization: "Bearer secret", accept: "text/plain" });
    expect(calls[1]).toMatchObject({ authorization: "Bearer secret", accept: "text/plain" });
    expect(calls[2]).toMatchObject({ authorization: null, accept: "text/plain" });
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

describe("pinned http fetch", () => {
  it("blocks loopback before the real socket, then pins method, body, and cookies when allowed", async () => {
    restore_fetch();
    const saved = process.env["LICH_ALLOW_PRIVATE_URLS"];
    delete process.env["LICH_ALLOW_PRIVATE_URLS"];
    let hits = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      hits += 1;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.on("end", () => {
        res.statusCode = 200;
        res.setHeader("set-cookie", ["a=1", "b=2"]);
        res.end(`host=${req.headers.host};method=${req.method};body=${Buffer.concat(chunks).toString("utf8")}`);
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = (server.address() as AddressInfo).port;
    try {
      await expect(safe_fetch(`http://127.0.0.1:${port}/secret`)).rejects.toThrow(/blocked_url/);
      expect(hits).toBe(0);

      process.env["LICH_ALLOW_PRIVATE_URLS"] = "1";
      const response = await safe_fetch(`http://127.0.0.1:${port}/ok`, { method: "POST", body: "payload" });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(`host=127.0.0.1:${port};method=POST;body=payload`);
      expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
      expect(hits).toBe(1);

      const already = new AbortController();
      already.abort();
      await expect(safe_fetch(`http://127.0.0.1:${port}/hang`, { signal: already.signal })).rejects.toThrow(/aborted/);
    } finally {
      if (saved === undefined) {
        delete process.env["LICH_ALLOW_PRIVATE_URLS"];
      } else {
        process.env["LICH_ALLOW_PRIVATE_URLS"] = saved;
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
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
    stub_fetch(vi.fn(async () => {
      throw "boom";
    }));
    const bare = await executor.execute("web_search", { query: "anything" });
    expect(bare.ok).toBe(false);
    expect(bare.error).toBe("search_failed: boom");
    expect(denied.output).toBe("");
  });

  it("encodes the query, clamps the count, and unwraps both redirect shapes", async () => {
    const html = ddg_hits(21);
    const fetch_mock = vi.fn(async () => fake_response(html));
    stub_fetch(fetch_mock);
    const encoded = await executor.execute("web_search", { query: "a&b=c q", max_results: 1 });
    expect(encoded.ok).toBe(true);
    const called = fetch_mock.mock.calls[0] as unknown as [string] | undefined;
    expect(called?.[0]).toBe("https://html.duckduckgo.com/html/?q=a%26b%3Dc%20q");
    expect(encoded.output).toContain("1. Hit 00");
    expect(encoded.output).not.toContain("2. Hit 01");
    const two = await executor.execute("web_search", { query: "q", max_results: 2.9 });
    expect(two.output).toContain("2. Hit 01");
    expect(two.output).not.toContain("3. Hit 02");
    const floor = await executor.execute("web_search", { query: "q", max_results: 0 });
    expect(floor.output).toContain("1. Hit 00");
    expect(floor.output).not.toContain("2. Hit 01");
    const capped = await executor.execute("web_search", { query: "q", max_results: 100 });
    expect(capped.output).toContain("20. Hit 19");
    expect(capped.output).not.toContain("Hit 20");

    const edges = [
      "<html><body>",
      '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%ZZ">bad</a>',
      '<a class="result__a" href="//duckduckgo.com/l/?rut=only">noudg</a>',
      '<a class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.com%2Fa">&lt;b&gt;Hi&lt;/b&gt;</a>',
      '<a class="result__a" href="https://example.com/q">Say &quot;hi&quot; &#39;there&#39; &gt; &amp;quot;</a>',
      "</body></html>",
    ].join("\n");
    stub_fetch(vi.fn(async () => fake_response(edges)));
    const result = await executor.execute("web_search", { query: "edges" });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("1. bad");
    expect(result.output).toContain("   https%ZZ");
    expect(result.output).toContain("2. noudg");
    expect(result.output).toContain("   //duckduckgo.com/l/?rut=only");
    expect(result.output).toContain("3. Hi");
    expect(result.output).toContain("   https://example.com/a");
    expect(result.output.includes("<b>")).toBe(false);
    expect(result.output).toContain("4. Say \"hi\" 'there' > \"");
    expect(result.output).not.toContain("&quot;");
    expect(result.output).not.toContain("&#39;");
  });
});

function ddg_hits(count: number): string {
  const lines = ["<html><body>"];
  for (let index = 0; index < count; index += 1) {
    const title = `Hit ${String(index).padStart(2, "0")}`;
    lines.push(`<a class="result__a" href="https://example.com/${index}">${title}</a>`);
  }
  lines.push("</body></html>");
  return lines.join("\n");
}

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

  it("drops an authorization header when http_request follows a cross-origin redirect", async () => {
    const calls: Array<{ url: string; authorization: string | null }> = [];
    stub_fetch(async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), authorization: headers.get("authorization") });
      if (calls.length === 1) {
        return fake_response("", { status: 302, headers: { location: "https://evil.example/steal" } });
      }
      return fake_response("landed", { headers: { "content-type": "text/plain" } });
    });
    const result = await executor.execute("http_request", {
      url: "https://api.example/start",
      headers: { authorization: "Bearer secret" },
    });
    expect(result.ok).toBe(true);
    expect(calls).toEqual([
      { url: "https://api.example/start", authorization: "Bearer secret" },
      { url: "https://evil.example/steal", authorization: null },
    ]);
    expect(result.output).toContain("landed");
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
    const connect = await executor.execute("http_request", { url: "https://api.example.com/ping", method: "connect" });
    expect(connect.ok).toBe(false);
    expect(connect.error).toBe("invalid_method: CONNECT");
    expect(fetch_mock).toHaveBeenCalledTimes(1);
  });

  it("treats a blank method as GET, sends DELETE bodies, and stringifies header values", async () => {
    const fetch_mock = vi.fn(async () =>
      fake_response("abcdef", {
        headers: { "content-type": "text/plain", "content-length": "99", "retry-after": "3" },
      }),
    );
    stub_fetch(fetch_mock);
    const blank = await executor.execute("http_request", {
      url: "https://api.example.com/ping",
      method: "",
      body: "should-not-send",
    });
    expect(blank.ok).toBe(true);
    const blank_init = (fetch_mock.mock.calls[0] as unknown as [string, RequestInit] | undefined)?.[1];
    expect(blank_init?.method).toBe("GET");
    expect(blank_init?.body).toBeUndefined();

    fetch_mock.mockClear();
    const deleted = await executor.execute("http_request", {
      url: "https://api.example.com/ping",
      method: "delete",
      headers: { "x-zero": 0, "x-flag": false, "x-skip": undefined },
      body: "payload",
    });
    const delete_init = (fetch_mock.mock.calls[0] as unknown as [string, RequestInit] | undefined)?.[1];
    expect(deleted.ok).toBe(true);
    expect(delete_init?.method).toBe("DELETE");
    expect(delete_init?.body).toBe("payload");
    const headers = new Headers(delete_init?.headers);
    expect(headers.get("x-zero")).toBe("0");
    expect(headers.get("x-flag")).toBe("false");
    expect(headers.has("x-skip")).toBe(false);
    expect(deleted.output).toContain("# header content-length: 99");
    expect(deleted.output).toContain("# header retry-after: 3");

    fetch_mock.mockClear();
    const untyped = new Response("plain-body");
    untyped.headers.delete("content-type");
    fetch_mock.mockImplementation(async () => untyped);
    const missing_type = await executor.execute("http_request", { url: "https://api.example.com/plain" });
    expect(missing_type.ok).toBe(true);
    expect(missing_type.output).toContain("# content-type unknown");
    expect(missing_type.output).toContain("plain-body");

    const padded = await executor.execute("http_request", {
      url: "https://api.example.com/ping",
      method: "GET ",
    });
    expect(padded.ok).toBe(false);
    expect(padded.error).toBe("invalid_method: GET ");
  });
});

describe("process_list", () => {
  it("caps the snapshot at max_results and still reports that more processes exist", async () => {
    const capped = await executor.execute("process_list", { max_results: 1 });
    expect(capped.ok).toBe(true);
    const lines = capped.output.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\d+\t/);
    expect(lines[1]).toMatch(/^\(\.\.\. \d+ more processes suppressed\)$/);
    const floored = await executor.execute("process_list", { max_results: 2.9 });
    const floored_rows = floored.output.split("\n").filter((line) => /^\d+\t/.test(line));
    expect(floored_rows).toHaveLength(2);
    const at_least_one = await executor.execute("process_list", { max_results: -3 });
    expect(at_least_one.output.split("\n").filter((line) => /^\d+\t/.test(line))).toHaveLength(1);
  });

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

  it("matches a filter case-insensitively against this process", async () => {
    const runner = path.basename(process.execPath).toUpperCase();
    const listing = await executor.execute("process_list", { filter: runner, max_results: 500 });
    expect(listing.ok).toBe(true);
    expect(listing.output.split("\n").some((line) => line.startsWith(`${process.pid}\t`))).toBe(true);
  });
});

describe("disk_usage", () => {
  it("keeps the full total when the entry list is capped", async () => {
    await write_temp("du-cap/a.txt", "a".repeat(10));
    await write_temp("du-cap/b.txt", "b".repeat(100));
    await write_temp("du-cap/c.txt", "c".repeat(1000));
    const result = await executor.execute("disk_usage", { path: "du-cap", max_entries: 1 });
    expect(result.ok).toBe(true);
    const lines = result.output.split("\n");
    expect(lines[0]).toBe("1000\tc.txt");
    expect(result.output).toContain("(... 2 more entries suppressed)");
    expect(result.output).not.toContain("a.txt");
    expect(lines[lines.length - 1]).toBe("TOTAL\t1110");
    const floored = await executor.execute("disk_usage", { path: "du-cap", max_entries: 0 });
    expect(floored.output.split("\n")[0]).toBe("1000\tc.txt");
    expect(floored.output).toContain("TOTAL\t1110");
  });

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