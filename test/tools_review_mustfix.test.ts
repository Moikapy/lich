/**
 * Must-fix tools: symlink escape, forbidden paths, SSRF, run_tests filter, env scrub.
 */
import dns from "node:dns/promises";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, symlink, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { assert_file_tool_access, resolve_safe_path } from "../src/tools/guard.js";
import {
  is_blocked_ip,
  private_urls_allowed,
  reset_url_guard_fetch,
  resolve_public_ip,
  safe_fetch,
  set_url_guard_fetch,
} from "../src/tools/url_guard.js";
import { fetch_url_tool } from "../src/tools/builtin/fetch_url.js";
import { http_request_tool } from "../src/tools/builtin/http_request.js";
import { scrub_spawn_env } from "../src/tools/builtin/terminal.js";
import { read_clamped_text } from "../src/tools/read_clamped.js";
import { grep_files_tool } from "../src/tools/builtin/grep_files.js";
import { run_tests_tool, set_test_command_runner, reset_test_command_runner } from "../src/tools/builtin/run_tests.js";
import { TMP_BASE } from "./helpers/tmp_base.js";

const temp_dirs: string[] = [];

afterAll(async () => {
  for (const dir of temp_dirs) {
    await rm(dir, { recursive: true, force: true });
  }
  reset_test_command_runner();
});

afterEach(() => {
  reset_url_guard_fetch();
});

function restore_private_url_env(saved: string | undefined): void {
  if (saved === undefined) {
    delete process.env["LICH_ALLOW_PRIVATE_URLS"];
    return;
  }
  process.env["LICH_ALLOW_PRIVATE_URLS"] = saved;
}

async function make_temp_dir(): Promise<string> {
  await mkdir(TMP_BASE, { recursive: true });
  const dir = await mkdtemp(path.join(TMP_BASE, "tools-review-"));
  temp_dirs.push(dir);
  return dir;
}

describe("S-1 resolve_safe_path symlink escape", () => {
  it("rejects a symlink that points outside work_dir", async () => {
    const work = await make_temp_dir();
    const outside = await make_temp_dir();
    await writeFile(path.join(outside, "secret.txt"), "nope");
    await symlink(path.join(outside, "secret.txt"), path.join(work, "link.txt"));
    expect(() => resolve_safe_path(work, "link.txt")).toThrow(/path_escape/);
  });

  it("rejects writing through a symlink leaf", async () => {
    const work = await make_temp_dir();
    const outside = await make_temp_dir();
    await writeFile(path.join(outside, "target.txt"), "x");
    await symlink(path.join(outside, "target.txt"), path.join(work, "out.txt"));
    expect(() => resolve_safe_path(work, "out.txt", true)).toThrow(/path_escape/);
  });
});

describe("S-3 forbidden paths", () => {
  it("denies .lich/config.json and .env writes", async () => {
    const work = await make_temp_dir();
    await mkdir(path.join(work, ".lich"), { recursive: true });
    await writeFile(path.join(work, ".lich", "config.json"), "{}");
    const config_path = resolve_safe_path(work, ".lich/config.json");
    expect(() => assert_file_tool_access(work, config_path, "read")).toThrow(/forbidden_path/);
    const env_path = path.join(work, ".env");
    await writeFile(env_path, "x=1");
    const resolved_env = resolve_safe_path(work, ".env", true);
    expect(() => assert_file_tool_access(work, resolved_env, "write")).toThrow(/forbidden_path/);
  });
});

describe("S-2 SSRF helpers", () => {
  it("blocks loopback and private IPs unless opted out", () => {
    expect(is_blocked_ip("127.0.0.1")).toBe(true);
    expect(is_blocked_ip("10.0.0.1")).toBe(true);
    expect(is_blocked_ip("169.254.169.254")).toBe(true);
    expect(is_blocked_ip("8.8.8.8")).toBe(false);
    for (const address of ["1.2.3.256", "1.2.3", "8.8.8.8.8", ""]) {
      expect(is_blocked_ip(address), address).toBe(true);
    }
  });

  it("blocks CGNAT, shared-space, multicast, and IPv4-mapped loopback", () => {
    const blocked = [
      "0.0.0.0",
      "0.0.0.1",
      "0.255.255.255",
      "10.255.255.255",
      "127.0.0.2",
      "127.255.255.255",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.0.1",
      "192.168.255.255",
      "169.254.0.1",
      "169.254.255.255",
      "100.64.0.1",
      "100.127.255.255",
      "224.0.0.0",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:127.0.0.2",
      "::ffff:0.255.255.255",
      "::ffff:10.1.2.3",
      "::ffff:169.254.169.254",
      "::ffff:192.168.0.1",
      "::ffff:100.64.0.1",
      "::ffff:100.127.255.255",
      "::ffff:172.16.0.1",
      "::ffff:172.31.255.255",
      "::ffff:224.0.0.1",
      "::ffff:7f00:1",
      "::ffff:a00:1",
      "::ffff:ac10:1",
      "::ffff:a9fe:a9fe",
      "::ffff:c0a8:1",
      "::FFFF:127.0.0.1",
      "::FFFF:10.1.2.3",
      "fe80::1",
      "FE80::1",
      "fe80::1%eth0",
      "febf::1",
      "fc00::1",
      "fd12:3456::1",
      "fdff::1",
      "not-an-ip",
    ];
    for (const address of blocked) {
      expect(is_blocked_ip(address), address).toBe(true);
    }
    const public_addrs = [
      "11.0.0.1",
      "126.255.255.255",
      "128.0.0.0",
      "1.0.0.1",
      "9.255.255.255",
      "172.15.255.255",
      "172.32.0.1",
      "192.167.255.255",
      "192.169.0.1",
      "169.253.255.255",
      "169.255.0.1",
      "100.63.0.1",
      "100.128.0.1",
      "223.0.0.1",
      "223.255.255.255",
      "::ffff:8.8.8.8",
      "::FFFF:8.8.8.8",
      "::ffff:1.1.1.1",
      "::ffff:808:808",
      "::ffff:192.169.0.1",
      "::ffff:100.63.255.255",
      "::ffff:100.128.0.1",
      "::ffff:172.15.255.255",
      "::ffff:172.32.0.1",
      "::ffff:192.167.255.255",
      "::ffff:223.255.255.255",
      "64:ff9b::808:808",
      "64:ff9b::8.8.8.8",
      "::ffff:0:808:808",
      "2002:808:808::",
      "2001:4860:4860::8888",
      "fe00::1",
      "fe7f::1",
      "fbff::1",
    ];
    for (const address of public_addrs) {
      expect(is_blocked_ip(address), address).toBe(false);
    }
  });

  it("blocks transition addresses that embed a private IPv4", () => {
    const blocked = [
      "::ffff:7f00:1",
      "0:0:0:0:0:ffff:127.0.0.1",
      "::ffff:0:7f00:1",
      "::ffff:0:169.254.169.254",
      "64:ff9b::7f00:1",
      "64:ff9b::a9fe:a9fe",
      "64:ff9b::a00:1",
      "64:ff9b:1::7f00:1",
      "64:ff9b:1:0:0:0:a9fe:a9fe",
      // RFC 6052 /48 layout of a link-local target, with a public-looking suffix.
      "64:ff9b:1:a9fe:a9:fe00:808:808",
      "2002:7f00:1::",
      "2002:a9fe:a9fe::1",
      "2002:0a00:1::",
      "2002:c0a8:101::",
      "64:ff9b::c0a8:101",
      "64:ff9b::169.254.169.254",
      "::ffff:0:c0a8:101",
    ];
    for (const address of blocked) {
      expect(is_blocked_ip(address), address).toBe(true);
    }
  });

  it("blocks IPv4-compatible IPv6 literals, including a public IPv4 in ::/96", () => {
    const blocked = ["::127.0.0.1", "::7f00:1", "::10.0.0.1", "0:0:0:0:0:0:10.0.0.1", "::8.8.8.8"];
    for (const address of blocked) {
      expect(is_blocked_ip(address), address).toBe(true);
    }
  });

  it("rejects NAT64 metadata literals before connect", async () => {
    if (private_urls_allowed() === true) {
      return;
    }
    await expect(resolve_public_ip("[64:ff9b::a9fe:a9fe]")).rejects.toThrow(/blocked_url/);
    await expect(resolve_public_ip("64:ff9b::7f00:1")).rejects.toThrow(/blocked_url/);
    await expect(resolve_public_ip("2002:a9fe:a9fe::")).rejects.toThrow(/blocked_url/);
    await expect(resolve_public_ip("64:ff9b::808:808")).resolves.toBe("64:ff9b::808:808");
  });

  it("rejects mapped loopback and CGNAT literals before DNS", async () => {
    if (private_urls_allowed() === true) {
      return;
    }
    await expect(resolve_public_ip("::ffff:127.0.0.1")).rejects.toThrow(/blocked_url/);
    await expect(resolve_public_ip("::ffff:7f00:1")).rejects.toThrow("blocked_url: ::ffff:7f00:1");
    await expect(resolve_public_ip("[::ffff:7f00:1]")).rejects.toThrow("blocked_url: ::ffff:7f00:1");
    await expect(resolve_public_ip("[::7f00:1]")).rejects.toThrow(/blocked_url/);
    await expect(resolve_public_ip("100.64.0.1")).rejects.toThrow(/blocked_url/);
    await expect(resolve_public_ip("172.16.0.1")).rejects.toThrow(/blocked_url/);
    await expect(resolve_public_ip("192.168.1.20")).rejects.toThrow(/blocked_url: 192\.168\.1\.20/);
    await expect(resolve_public_ip("::ffff:192.168.0.1")).rejects.toThrow(/blocked_url/);
    await expect(resolve_public_ip("[::ffff:100.64.0.1]")).rejects.toThrow(/blocked_url/);
    await expect(resolve_public_ip("::FFFF:10.1.2.3")).rejects.toThrow(/blocked_url/);
    await expect(resolve_public_ip("FE80::1")).rejects.toThrow(/blocked_url/);
    await expect(resolve_public_ip("224.0.0.0")).rejects.toThrow(/blocked_url: 224\.0\.0\.0/);
    await expect(resolve_public_ip("8.8.8.8")).resolves.toBe("8.8.8.8");
    await expect(resolve_public_ip("::ffff:172.32.0.1")).resolves.toBe("::ffff:172.32.0.1");
    await expect(resolve_public_ip("fbff::1")).resolves.toBe("fbff::1");
    await expect(resolve_public_ip("::FFFF:8.8.8.8")).resolves.toBe("::FFFF:8.8.8.8");
    await expect(resolve_public_ip("223.255.255.255")).resolves.toBe("223.255.255.255");
  });

  it("rejects localhost resolution when private URLs are disallowed", async () => {
    if (private_urls_allowed() === true) {
      return;
    }
    await expect(resolve_public_ip("localhost")).rejects.toThrow(/blocked_url/);
  });

  it("rejects bracketed IPv6 loopback hostnames from URL.hostname", async () => {
    if (private_urls_allowed() === true) {
      return;
    }
    await expect(resolve_public_ip("[::1]")).rejects.toThrow(/blocked_url/);
  });

  it("rejects a host when any DNS answer is private, and local suffixes before lookup", async () => {
    const saved = process.env["LICH_ALLOW_PRIVATE_URLS"];
    delete process.env["LICH_ALLOW_PRIVATE_URLS"];
    const lookup = vi.spyOn(dns, "lookup");
    try {
      lookup.mockImplementation(async () => [{ address: "1.1.1.1", family: 4 }] as never);
      await expect(resolve_public_ip("cdn.example")).resolves.toBe("1.1.1.1");
      lookup.mockImplementation(async () => [
        { address: "1.1.1.1", family: 4 },
        { address: "10.0.0.1", family: 4 },
      ] as never);
      await expect(resolve_public_ip("cdn.example")).rejects.toThrow(/blocked_url: cdn\.example/);
      lookup.mockImplementation(async () => [] as never);
      await expect(resolve_public_ip("cdn.example")).rejects.toThrow(/blocked_url: cdn\.example/);
      lookup.mockClear();
      await expect(resolve_public_ip("app.localhost")).rejects.toThrow(/blocked_url: app\.localhost/);
      await expect(resolve_public_ip("printer.local")).rejects.toThrow(/blocked_url: printer\.local/);
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
      restore_private_url_env(saved);
    }
  });

  it("allows a private literal only when LICH_ALLOW_PRIVATE_URLS is exactly 1", async () => {
    const saved = process.env["LICH_ALLOW_PRIVATE_URLS"];
    try {
      process.env["LICH_ALLOW_PRIVATE_URLS"] = "true";
      await expect(resolve_public_ip("127.0.0.1")).rejects.toThrow(/blocked_url/);
      process.env["LICH_ALLOW_PRIVATE_URLS"] = "1";
      await expect(resolve_public_ip("127.0.0.1")).resolves.toBe("127.0.0.1");
      const local = await resolve_public_ip("localhost");
      expect(local === "127.0.0.1" || local === "::1").toBe(true);
    } finally {
      restore_private_url_env(saved);
    }
  });

  it("safe_fetch keeps https hostname for the fetch seam (no IP rewrite)", async () => {
    const seen: string[] = [];
    set_url_guard_fetch(async (input) => {
      seen.push(String(input));
      return new Response("ok", { status: 200 });
    });
    const response = await safe_fetch("https://example.com/path");
    expect(response.status).toBe(200);
    expect(seen).toEqual(["https://example.com/path"]);
  });

  it("stops a pinned download when the body is clamped or abandoned", async () => {
    const saved = process.env["LICH_ALLOW_PRIVATE_URLS"];
    process.env["LICH_ALLOW_PRIVATE_URLS"] = "1";
    const closed = { big: false, hop: false, fail: false };
    const server = createServer((request, response) => {
      if (request.url === "/big") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.write("abcdefghij");
        request.on("close", () => {
          closed.big = true;
        });
        return;
      }
      if (request.url === "/hop") {
        response.writeHead(302, { location: "/land" });
        response.write("redirect-body-that-must-not-block");
        request.on("close", () => {
          closed.hop = true;
        });
        return;
      }
      if (request.url === "/fail") {
        response.writeHead(500, { "content-type": "text/plain" });
        response.write("nope");
        request.on("close", () => {
          closed.fail = true;
        });
        return;
      }
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("landed");
    });
    const port = await listen_local(server);
    const base = `http://127.0.0.1:${port}`;
    try {
      const response = await safe_fetch(`${base}/big`);
      const clamped = await read_clamped_text(response, 4);
      expect(clamped.text).toBe("abcd");
      expect(clamped.truncated).toBe(true);
      await wait_until(() => closed.big);
      const followed = await safe_fetch(`${base}/hop`);
      expect(await followed.text()).toBe("landed");
      await wait_until(() => closed.hop);
      const failed = await fetch_url_tool.execute(
        { url: `${base}/fail` },
        { work_dir: process.cwd(), env: {} },
      );
      expect(failed.ok).toBe(false);
      expect(failed.error).toBe("http_500");
      await wait_until(() => closed.fail);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      restore_private_url_env(saved);
    }
  });

  it("cancels an unfinished image body that fetch_url refuses", async () => {
    const saved = process.env["LICH_ALLOW_PRIVATE_URLS"];
    process.env["LICH_ALLOW_PRIVATE_URLS"] = "1";
    let closed = false;
    const server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "image/png" });
      response.write("PNG_SECRET_BYTES");
      request.on("close", () => {
        closed = true;
      });
    });
    const base = `http://127.0.0.1:${await listen_local(server)}`;
    try {
      const image = await fetch_url_tool.execute(
        { url: `${base}/pic.png` },
        { work_dir: process.cwd(), env: {} },
      );
      expect(image.ok).toBe(false);
      expect(image.output).toBe("");
      expect(image.error).toBe("unsupported_content_type: image/png");
      expect(image.error).not.toContain("PNG_SECRET_BYTES");
      await wait_until(() => closed);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      restore_private_url_env(saved);
    }
  });

  it("survives bodiless and invalid statuses on the pinned path", async () => {
    const saved = process.env["LICH_ALLOW_PRIVATE_URLS"];
    process.env["LICH_ALLOW_PRIVATE_URLS"] = "1";
    const server = createServer((request, response) => {
      response.writeHead(Number((request.url ?? "").slice(1)));
      response.end();
    });
    const base = `http://127.0.0.1:${await listen_local(server)}`;
    try {
      for (const status of [204, 205, 304]) {
        const response = await safe_fetch(`${base}/${status}`);
        expect(response.status).toBe(status);
        expect(await response.text()).toBe("");
      }
      await expect(safe_fetch(`${base}/999`)).rejects.toThrow();
      const empty = await http_request_tool.execute({ url: `${base}/204` }, { work_dir: process.cwd(), env: {} });
      expect(empty.ok).toBe(true);
      expect(empty.output).toContain("# status 204");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      restore_private_url_env(saved);
    }
  });

  it("cancels a body that fills the budget exactly but never ends", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("12345"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await read_clamped_text(new Response(body), 5);
    expect(result).toEqual({ text: "12345", bytes_read: 5, truncated: false });
    expect(cancelled).toBe(true);
  });

  it("fails the body read when the peer closes mid-body", async () => {
    const saved = process.env["LICH_ALLOW_PRIVATE_URLS"];
    process.env["LICH_ALLOW_PRIVATE_URLS"] = "1";
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain", "content-length": "1000" });
      response.write("hello");
      setTimeout(() => response.destroy(), 20);
    });
    const base = `http://127.0.0.1:${await listen_local(server)}`;
    try {
      const response = await safe_fetch(`${base}/`);
      await expect(response.text()).rejects.toThrow();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      restore_private_url_env(saved);
    }
  });
});

function listen_local(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("test server did not bind");
      }
      resolve(address.port);
    });
  });
}

async function wait_until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (ready() === false) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for the download to stop");
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
}

describe("S-1/S-3 grep_files guards", () => {
  it("does not follow a symlink file out of work_dir", async () => {
    const work = await make_temp_dir();
    const outside = await make_temp_dir();
    await mkdir(path.join(work, "w"), { recursive: true });
    await writeFile(path.join(outside, "secret.txt"), "outside_secret_marker");
    await symlink(path.join(outside, "secret.txt"), path.join(work, "w", "link.txt"));
    await writeFile(path.join(work, "w", "ok.txt"), "inside_ok");
    const result = await grep_files_tool.execute(
      { pattern: "outside_secret_marker|inside_ok", path: "w" },
      { work_dir: work, env: {} },
    );
    expect(result.ok).toBe(true);
    expect(result.output).toContain("inside_ok");
    expect(result.output).not.toContain("outside_secret_marker");
  });

  it("denies grepping .lich/config.json and does not leak api_key from .lich", async () => {
    const work = await make_temp_dir();
    await mkdir(path.join(work, ".lich"), { recursive: true });
    await writeFile(path.join(work, ".lich", "config.json"), '{"api_key":"sk-test-secret"}');
    const direct = await grep_files_tool.execute(
      { pattern: "api_key", path: ".lich/config.json" },
      { work_dir: work, env: {} },
    );
    expect(direct.ok).toBe(false);
    expect(direct.error).toMatch(/forbidden_path/);
    const dir = await grep_files_tool.execute({ pattern: "api_key", path: ".lich" }, { work_dir: work, env: {} });
    expect(dir.ok).toBe(true);
    expect(dir.output).not.toContain("api_key");
    expect(dir.output).not.toContain("sk-test-secret");
  });

  it("denies grepping .lich/profiles and still searches the rest of .lich", async () => {
    const work = await make_temp_dir();
    await mkdir(path.join(work, ".lich", "profiles"), { recursive: true });
    await mkdir(path.join(work, ".lich", "skills"), { recursive: true });
    await writeFile(path.join(work, ".lich", "profiles", "coder.md"), "profile-soul-secret\n");
    await writeFile(path.join(work, ".lich", "skills", "note.md"), "skill-marker\n");
    const direct = await grep_files_tool.execute(
      { pattern: "profile-soul-secret", path: ".lich/profiles/coder.md" },
      { work_dir: work, env: {} },
    );
    expect(direct.ok).toBe(false);
    expect(direct.error).toMatch(/forbidden_path: \.lich\/profiles/);
    expect(direct.output).not.toContain("profile-soul-secret");
    const root = await grep_files_tool.execute(
      { pattern: "profile-soul-secret", path: ".lich/profiles" },
      { work_dir: work, env: {} },
    );
    expect(root.ok).toBe(false);
    expect(root.error).toMatch(/forbidden_path: \.lich\/profiles/);
    const walked = await grep_files_tool.execute(
      { pattern: "profile-soul-secret|skill-marker", path: ".lich" },
      { work_dir: work, env: {} },
    );
    expect(walked.ok).toBe(true);
    expect(walked.output).toContain("skill-marker");
    expect(walked.output).not.toContain("profile-soul-secret");
  });
});

describe("S-4 terminal env scrub", () => {
  it("drops secret-named and gateway token envs", () => {
    const scrubbed = scrub_spawn_env(
      {
        PATH: "/usr/bin",
        OPENAI_API_KEY: "sk-test",
        LICH_GATEWAY_TOKEN: "tok",
        SAFE_VALUE: "ok",
      },
      { MY_SECRET: "nope", HOME: "/tmp" },
    );
    expect(scrubbed.PATH).toBe("/usr/bin");
    expect(scrubbed.SAFE_VALUE).toBe("ok");
    expect(scrubbed.HOME).toBe("/tmp");
    expect(scrubbed.OPENAI_API_KEY).toBeUndefined();
    expect(scrubbed.LICH_GATEWAY_TOKEN).toBeUndefined();
    expect(scrubbed.MY_SECRET).toBeUndefined();
  });

  it("does not let the tool context put secret names back into the spawn env", () => {
    const scrubbed = scrub_spawn_env(
      { PATH: "/usr/bin" },
      {
        PATH: "/opt/bin",
        ANTHROPIC_API_KEY: "sk-ant",
        LICH_API_KEY: "lich-key",
        LICH_DISCORD_BOT_TOKEN: "discord",
        LICH_TELEGRAM_BOT_TOKEN: "telegram",
        LICH_TWITCH_OAUTH_TOKEN: "twitch",
        VISIBLE: "kept",
      },
    );
    expect(scrubbed.PATH).toBe("/opt/bin");
    expect(scrubbed.VISIBLE).toBe("kept");
    expect(scrubbed.ANTHROPIC_API_KEY).toBeUndefined();
    expect(scrubbed.LICH_API_KEY).toBeUndefined();
    expect(scrubbed.LICH_DISCORD_BOT_TOKEN).toBeUndefined();
    expect(scrubbed.LICH_TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(scrubbed.LICH_TWITCH_OAUTH_TOKEN).toBeUndefined();
  });

  it("drops password, credential, and auth names even when the case is mixed", () => {
    const scrubbed = scrub_spawn_env(
      {
        PATH: "/usr/bin",
        EMPTY: "",
        OPTIONAL: undefined,
        DB_PASSWORD: "from-process",
        Api_Key: "mixed",
        db_password: "pw-secret",
      },
      {
        PATH: "/opt/bin",
        DB_PASSWORD: "from-context",
        AWS_CREDENTIAL: "cred-value",
        PROXY_AUTH: "auth-value",
        Github_Token: "gh-secret",
        GITHUB_TOKEN: "ghp-test",
        AWS_SECRET_ACCESS_KEY: "aws-test",
        VISIBLE: "kept",
      },
    );
    expect(scrubbed.PATH).toBe("/opt/bin");
    expect(scrubbed.EMPTY).toBe("");
    expect(scrubbed.VISIBLE).toBe("kept");
    expect("OPTIONAL" in scrubbed).toBe(false);
    expect(scrubbed.DB_PASSWORD).toBeUndefined();
    expect(scrubbed.Api_Key).toBeUndefined();
    expect(scrubbed.db_password).toBeUndefined();
    expect(scrubbed.AWS_CREDENTIAL).toBeUndefined();
    expect(scrubbed.PROXY_AUTH).toBeUndefined();
    expect(scrubbed.Github_Token).toBeUndefined();
    expect(scrubbed.GITHUB_TOKEN).toBeUndefined();
    expect(scrubbed.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    const flat = Object.values(scrubbed).join(" ");
    expect(flat).not.toContain("from-process");
    expect(flat).not.toContain("from-context");
    expect(flat).not.toContain("cred-value");
    expect(flat).not.toContain("auth-value");
    expect(flat).not.toContain("pw-secret");
    expect(flat).not.toContain("gh-secret");
    expect(flat).not.toContain("ghp-test");
    expect(flat).not.toContain("aws-test");
    expect(flat).not.toContain("mixed");
  });
});

describe("S-5 run_tests filter gate", () => {
  it("rejects filters that start with -", async () => {
    const work = await make_temp_dir();
    set_test_command_runner(async () => ({ exit_code: 0 }));
    const result = await run_tests_tool.execute({ filter: "--help" }, { work_dir: work, env: {} });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/invalid_filter/);
  });
});
