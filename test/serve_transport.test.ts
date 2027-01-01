/**
 * Serve transport tests: loopback WS JSON-RPC, health, and token rejection.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect as net_connect } from "node:net";
import path from "node:path";
import { Writable } from "node:stream";
import WebSocket from "ws";
import { LICH_VERSION } from "../src/index.js";
import type { ServePromptService } from "../src/serve/prompts.js";
import { SERVE_METHODS, SERVE_PROTOCOL_VERSION, type HealthResult } from "../src/serve/protocol.js";
import { handle_serve_rpc_message } from "../src/serve/rpc.js";
import { create_serve_server, type ServeServer } from "../src/serve/server.js";
import { create_serve_session_store } from "../src/serve/sessions.js";
import { TMP_BASE } from "./helpers/tmp_base.js";

/**
 * File-wide spy on the session store: records create/dispose ordering and can
 * gate `create` so a test can hold an RPC handler mid-I/O while stop() runs.
 */
const serve_store_spy = vi.hoisted(() => {
  type ReleaseFn = () => void;
  const state = {
    events: [] as string[],
    gate: null as Promise<void> | null,
    release_gate: null as ReleaseFn | null,
    reset(): void {
      state.events.length = 0;
      state.gate = null;
      state.release_gate = null;
    },
    /** Clear recorded events and hold the next create until released. */
    arm(): void {
      state.reset();
      state.hold();
    },
    /** Hold the next (and later) creates until `release_gate` is called. */
    hold(): void {
      state.gate = new Promise<void>((resolve) => {
        state.release_gate = resolve;
      });
    },
  };
  return state;
});

vi.mock("../src/serve/sessions.js", async (import_original) => {
  const actual = await import_original<typeof import("../src/serve/sessions.js")>();
  const wrap_store = (store: ReturnType<typeof actual.create_serve_session_store>) => ({
    ...store,
    create: async (params: Parameters<typeof store.create>[0]) => {
      serve_store_spy.events.push("create_start");
      if (serve_store_spy.gate !== null) {
        await serve_store_spy.gate;
      }
      const result = await store.create(params);
      serve_store_spy.events.push("create_done");
      return result;
    },
    dispose: () => {
      serve_store_spy.events.push("dispose");
      store.dispose();
    },
  });
  return {
    ...actual,
    create_serve_session_store: (
      dir: string,
      max_bags?: number,
      runs?: Parameters<typeof actual.create_serve_session_store>[2],
    ) => wrap_store(actual.create_serve_session_store(dir, max_bags, runs)),
  };
});

const servers: ServeServer[] = [];
const created: string[] = [];

async function make_temp_dir(prefix: string): Promise<string> {
  await mkdir(TMP_BASE, { recursive: true });
  const dir = await mkdtemp(path.join(TMP_BASE, `${prefix}-`));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  serve_store_spy.reset();
  while (servers.length > 0) {
    const server = servers.pop();
    await server?.stop();
  }
  for (const dir of created.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("serve rpc health", () => {
  it("returns status, versions and capabilities for health", async () => {
    const sessions = create_serve_session_store(path.join(await make_temp_dir("serve-health"), "s"));
    const raw = await handle_serve_rpc_message(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "health", params: {} }),
      { version: "9.9.9", sessions },
    );
    expect(JSON.parse(raw ?? "")).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        status: "ok",
        version: "9.9.9",
        protocol_version: SERVE_PROTOCOL_VERSION,
        capabilities: {
          methods: ["health", "session.create", "session.list", "session.clear", "session.resume"],
          notifications: ["event"],
        },
      },
    });
  });

  it("lists prompt methods in health only when an agent is configured", async () => {
    const sessions = create_serve_session_store(path.join(await make_temp_dir("serve-health-agent"), "s"));
    const raw = await handle_serve_rpc_message(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "health", params: {} }),
      { version: "9.9.9", sessions, prompts: {} as ServePromptService },
    );
    const body = JSON.parse(raw ?? "") as { result: HealthResult };
    expect(body.result.capabilities.methods).toEqual([...SERVE_METHODS]);
  });

  it("returns agent-not-configured for prompt.submit without an agent", async () => {
    const sessions = create_serve_session_store(path.join(await make_temp_dir("serve-stub"), "s"));
    const raw = await handle_serve_rpc_message(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "prompt.submit",
        params: { session_id: "s1", text: "hi" },
      }),
      { version: "9.9.9", sessions },
    );
    const body = JSON.parse(raw ?? "") as { error?: { code?: number; message?: string } };
    expect(body.error?.code).toBe(-32000);
    expect(body.error?.message).toMatch(/agent not configured/);
  });
});

describe("serve websocket transport", () => {
  it("boots on port 0, emits boot JSON, and answers health", async () => {
    const boots: string[] = [];
    const boot_stdout = new Writable({
      write(chunk, _enc, cb) {
        boots.push(String(chunk));
        cb();
      },
    });
    const server = create_serve_server({ port: 0, boot_stdout, version: LICH_VERSION });
    servers.push(server);
    const boot = await server.start();
    expect(boot.port).toBeGreaterThan(0);
    expect(boot.token.length).toBeGreaterThan(8);
    expect(JSON.parse(boots.join("").trim())).toEqual({ port: boot.port, token: boot.token });

    const result = await rpc_over_ws(boot.port, boot.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "health",
      params: {},
    });
    expect(result).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: expect.objectContaining({ status: "ok", version: LICH_VERSION }),
    });
  });

  it("accepts ::1 clients when bound to IPv6 loopback", async () => {
    const server = create_serve_server({ host: "::1", port: 0, boot_stdout: null });
    servers.push(server);
    const boot = await server.start();
    const result = await rpc_over_ws(
      boot.port,
      boot.token,
      { jsonrpc: "2.0", id: 3, method: "health", params: {} },
      undefined,
      "::1",
    );
    expect(result).toMatchObject({
      id: 3,
      result: { status: "ok", version: expect.any(String) },
    });
  });

  it("rejects connections without a token", async () => {
    const server = create_serve_server({ port: 0, boot_stdout: null, token: "secret-token-value" });
    servers.push(server);
    const boot = await server.start();
    await expect(open_ws(`ws://127.0.0.1:${boot.port}/`)).rejects.toThrow();
  });

  it("rejects connections with a bad token", async () => {
    const server = create_serve_server({ port: 0, boot_stdout: null, token: "secret-token-value" });
    servers.push(server);
    const boot = await server.start();
    await expect(open_ws(`ws://127.0.0.1:${boot.port}/?token=wrong-token-value`)).rejects.toThrow();
  });

  it("accepts token via x-lich-token header", async () => {
    const server = create_serve_server({ port: 0, boot_stdout: null, token: "header-token-value" });
    servers.push(server);
    const boot = await server.start();
    const result = await rpc_over_ws(
      boot.port,
      null,
      { jsonrpc: "2.0", id: 7, method: "health", params: {} },
      { "x-lich-token": boot.token },
    );
    expect(result).toMatchObject({
      id: 7,
      result: { status: "ok", version: expect.any(String) },
    });
  });

  it("refuses non-loopback hosts", () => {
    expect(() => create_serve_server({ host: "0.0.0.0", boot_stdout: null })).toThrow(/loopback/);
  });

  it("refuses a second start while the server is listening", async () => {
    const server = create_serve_server({ port: 0, boot_stdout: null });
    servers.push(server);
    await server.start();
    await expect(server.start()).rejects.toThrow(/already started/);
  });

  it("answers a plain HTTP GET with 404 and does not echo the boot token", async () => {
    const server = create_serve_server({ port: 0, boot_stdout: null, token: "serve-http-token" });
    servers.push(server);
    const boot = await server.start();
    const response = await fetch(`http://127.0.0.1:${boot.port}/health`);
    expect(response.status).toBe(404);
    const body = await response.text();
    expect(body).toBe("");
    expect(body).not.toContain(boot.token);
  });

  it("rejects upgrades with a non-loopback Host header", async () => {
    const server = create_serve_server({ port: 0, boot_stdout: null, token: "host-check-token" });
    servers.push(server);
    const boot = await server.start();
    await expect(
      open_ws(`ws://127.0.0.1:${boot.port}/?token=${encodeURIComponent(boot.token)}`, {
        Host: "evil.example",
      }),
    ).rejects.toThrow(/HTTP 403/);
  });

  it("rejects a token prefix and an empty query token with 401", async () => {
    const token = "secret-token-value";
    const server = create_serve_server({ port: 0, boot_stdout: null, token });
    servers.push(server);
    const boot = await server.start();
    const host = `127.0.0.1:${boot.port}`;
    const prefix = await read_upgrade_status(
      boot.port,
      upgrade_request(token.slice(0, -1), host),
    );
    expect(prefix).toBe(401);
    const empty = await read_upgrade_status(boot.port, upgrade_request("", host));
    expect(empty).toBe(401);
  });

  it("rejects an equal-length token, a duplicate header, and a dotted loopback host", async () => {
    const token = "secret-token-value";
    const server = create_serve_server({ port: 0, boot_stdout: null, token });
    servers.push(server);
    const boot = await server.start();
    const host = `127.0.0.1:${boot.port}`;
    const same_length = `${token.slice(0, -1)}X`;
    expect(same_length).toHaveLength(token.length);
    expect(same_length === token).toBe(false);
    const mismatch = await read_upgrade_status(
      boot.port,
      upgrade_head({ path: `/?token=${encodeURIComponent(same_length)}`, host }),
    );
    expect(mismatch).toBe(401);
    const joined = await read_upgrade_status(
      boot.port,
      upgrade_head({
        path: "/",
        host,
        headers: ["x-lich-token: nope-token-valueX", `x-lich-token: ${token}`],
      }),
    );
    expect(joined).toBe(401);
    const second_is_real = await read_upgrade_status(boot.port, upgrade_head({
      path: "/",
      host,
      headers: ["x-lich-token: extra", `x-lich-token: ${token}`],
    }));
    expect(second_is_real).toBe(401);
    const first_is_real = await read_upgrade_status(boot.port, upgrade_head({
      path: "/",
      host,
      headers: [`x-lich-token: ${token}`, "x-lich-token: extra"],
    }));
    expect(first_is_real).toBe(401);
    const dotted = await read_upgrade_status(
      boot.port,
      upgrade_head({ path: `/?token=${encodeURIComponent(token)}`, host: `localhost.:${boot.port}` }),
    );
    expect(dotted).toBe(403);
  });

  it("rejects a missing Host and hosts that are not exact loopback names", async () => {
    const token = "host-allow-token";
    const server = create_serve_server({ port: 0, boot_stdout: null, token });
    servers.push(server);
    const boot = await server.start();
    const missing = await read_upgrade_status(boot.port, upgrade_request(token, undefined));
    expect(missing).toBe(403);
    const lookalike = await read_upgrade_status(
      boot.port,
      upgrade_request(token, `127.0.0.1.example:${boot.port}`),
    );
    expect(lookalike).toBe(403);
    const wildcard = await read_upgrade_status(
      boot.port,
      upgrade_request(token, `0.0.0.0:${boot.port}`),
    );
    expect(wildcard).toBe(403);
    const mapped = await read_upgrade_status(
      boot.port,
      upgrade_request(token, `[::ffff:127.0.0.1]:${boot.port}`),
    );
    expect(mapped).toBe(403);
    const malformed = await read_upgrade_status(boot.port, upgrade_request(token, "["));
    expect(malformed).toBe(403);
  });

  it("accepts a loopback Host alias and prefers the header token over the query", async () => {
    const token = "header-wins-token";
    const server = create_serve_server({ port: 0, boot_stdout: null, token });
    servers.push(server);
    const boot = await server.start();
    const health = { jsonrpc: "2.0", id: 4, method: "health", params: {} };
    const via_localhost = await rpc_over_ws(boot.port, token, health, {
      Host: `LOCALHOST:${boot.port}`,
    });
    expect(via_localhost).toMatchObject({ id: 4, result: { status: "ok" } });
    const via_ipv6 = await rpc_over_ws(boot.port, token, health, {
      Host: `[::1]:${boot.port}`,
    });
    expect(via_ipv6).toMatchObject({ id: 4, result: { status: "ok" } });

    await expect(
      open_ws(`ws://127.0.0.1:${boot.port}/?token=${encodeURIComponent(token)}`, {
        "x-lich-token": "wrong-header-token",
      }),
    ).rejects.toThrow(/HTTP 401/);

    const header_wins = await rpc_over_ws(boot.port, "wrong-query-token", health, {
      "x-lich-token": token,
    });
    expect(header_wins).toMatchObject({ id: 4, result: { status: "ok" } });
  });

  it("retries start with EADDRINUSE after a listen failure, not already started", async () => {
    const holder = createServer();
    await new Promise<void>((resolve, reject) => {
      holder.once("error", reject);
      holder.listen(0, "127.0.0.1", () => resolve());
    });
    const occupied = (holder.address() as { port: number }).port;
    try {
      const server = create_serve_server({ port: occupied, boot_stdout: null });
      servers.push(server);
      await expect(server.start()).rejects.toMatchObject({ code: "EADDRINUSE" });
      await expect(server.start()).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  });

  it("releases the port when on_listening throws during start", async () => {
    let leaked_port = 0;
    const first = create_serve_server({
      port: 0,
      boot_stdout: null,
      on_listening: (info) => {
        leaked_port = info.port;
        throw new Error("on_listening boom");
      },
    });
    servers.push(first);
    await expect(first.start()).rejects.toThrow(/on_listening boom/);
    expect(leaked_port).toBeGreaterThan(0);
    await first.stop();

    const second = create_serve_server({ port: leaked_port, boot_stdout: null });
    servers.push(second);
    const boot = await second.start();
    expect(boot.port).toBe(leaked_port);
  });

  // Smoke test: RST on the pre-upgrade 401 path must not crash the server and
  // must not break later RPC. It does not assert which error listener handles
  // the write error — the sync write+destroy in the 401 branch usually masks
  // it, so on_socket_error in src/serve/server.ts stays defense-in-depth.
  it("survives TCP reset during pre-upgrade 401 response", async () => {
    const server = create_serve_server({
      port: 0,
      boot_stdout: null,
      token: "pre-upgrade-token",
    });
    servers.push(server);
    const boot = await server.start();

    const uncaught: Error[] = [];
    const on_uncaught = (error: Error) => {
      uncaught.push(error);
    };
    process.on("uncaughtException", on_uncaught);
    try {
      for (let i = 0; i < 5; i++) {
        await reset_during_pre_upgrade_401(boot.port);
      }
      // Give any deferred socket error a chance to surface as uncaught.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(uncaught).toEqual([]);

      const result = await rpc_over_ws(boot.port, boot.token, {
        jsonrpc: "2.0",
        id: 9,
        method: "health",
        params: {},
      });
      expect(result).toMatchObject({
        id: 9,
        result: { status: "ok", version: expect.any(String) },
      });

      await expect(server.stop()).resolves.toBeUndefined();
    } finally {
      process.off("uncaughtException", on_uncaught);
    }
  });

  it("round-trips session.create and session.resume over WS", async () => {
    const session_dir = path.join(await make_temp_dir("serve-ws-sessions"), "sessions");
    await mkdir(session_dir, { recursive: true });
    await writeFile(
      path.join(session_dir, "ws-demo-1.jsonl"),
      [
        JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", kind: "message", message: { role: "user", content: "hi" } }),
        JSON.stringify({ ts: "2026-01-01T00:00:01.000Z", kind: "message", message: { role: "assistant", content: "hello" } }),
      ].join("\n") + "\n",
      "utf8",
    );
    const server = create_serve_server({ port: 0, boot_stdout: null, session_dir });
    servers.push(server);
    const boot = await server.start();

    const created = await rpc_over_ws(boot.port, boot.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "session.create",
      params: { source: "ossuary", label: "ws-demo" },
    });
    const session_id = (created as { result: { session_id: string } }).result.session_id;
    expect(session_id.length).toBeGreaterThan(0);

    const resumed = await rpc_over_ws(boot.port, boot.token, {
      jsonrpc: "2.0",
      id: 2,
      method: "session.resume",
      params: { id: "ws-demo-1" },
    });
    expect(resumed).toMatchObject({
      id: 2,
      result: { session_id: expect.any(String), resumed_id: "ws-demo-1", message_count: 2 },
    });
    // The server's store carries the resumed history for prompt.submit (#83).
    const bag = server.sessions.get(
      (resumed as { result: { session_id: string } }).result.session_id,
    );
    expect(bag?.history).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);
  });

  it("drains a create held mid-I/O before stop() disposes the store", async () => {
    const session_dir = path.join(await make_temp_dir("serve-ws-drain"), "sessions");
    const server = create_serve_server({ port: 0, boot_stdout: null, session_dir });
    servers.push(server);
    const boot = await server.start();

    serve_store_spy.arm();
    const url = `ws://127.0.0.1:${boot.port}/?token=${encodeURIComponent(boot.token)}`;
    const ws = await open_ws(url);
    try {
      ws.send(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.create", params: { source: "ossuary" } }),
      );
      // Wait until the handler is parked inside create() before stopping.
      await vi.waitFor(() => {
        expect(serve_store_spy.events).toContain("create_start");
      });

      const stopped = server.stop();
      serve_store_spy.release_gate?.();
      await stopped;
      // The bag was put strictly before dispose dropped the store; the reply
      // itself may be lost to the concurrent close handshake (not asserted).
      expect(serve_store_spy.events).toEqual(["create_start", "create_done", "dispose"]);
    } finally {
      ws.close();
    }
  });

  it("rejects a new upgrade with 503 while stop() is closing clients", async () => {
    const token = "shutdown-token-value";
    const server = create_serve_server({ port: 0, boot_stdout: null, token });
    servers.push(server);
    const boot = await server.start();
    const held = await open_raw_upgrade(boot.port, boot.token);
    const stopped = server.stop();
    try {
      await vi.waitFor(
        async () => {
          const status = await read_upgrade_status(
            boot.port,
            upgrade_request(boot.token, `127.0.0.1:${boot.port}`),
          );
          expect(status).toBe(503);
        },
        { timeout: 2000 },
      );
    } finally {
      held.destroy();
      await stopped;
    }
  });

  it("replies to pipelined frames in order, per connection", async () => {
    const session_dir = path.join(await make_temp_dir("serve-ws-order"), "sessions");
    const server = create_serve_server({ port: 0, boot_stdout: null, session_dir });
    servers.push(server);
    const boot = await server.start();

    const url = `ws://127.0.0.1:${boot.port}/?token=${encodeURIComponent(boot.token)}`;
    const ws = await open_ws(url);
    try {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.list", params: {} }));
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "health", params: {} }));
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session.list", params: {} }));
      const ids: number[] = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("pipeline timeout")), 5000);
        ws.on("message", (data) => {
          ids.push((JSON.parse(String(data)) as { id: number }).id);
          if (ids.length === 3) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      expect(ids).toEqual([1, 2, 3]);
    } finally {
      ws.close();
    }
  });

  it("keeps empty, numeric, and null session ids on the session-less lane", async () => {
    const session_dir = path.join(await make_temp_dir("serve-ws-lane-key"), "sessions");
    const server = create_serve_server({ port: 0, boot_stdout: null, session_dir });
    servers.push(server);
    const boot = await server.start();
    const ws = await open_ws(`ws://127.0.0.1:${boot.port}/?token=${encodeURIComponent(boot.token)}`);
    const arrived: number[] = [];
    ws.on("message", (data) => {
      const id = (JSON.parse(String(data)) as { id?: unknown }).id;
      if (typeof id === "number") {
        arrived.push(id);
      }
    });
    const send_health = (id: number, params: unknown): void => {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method: "health", params }));
    };
    try {
      serve_store_spy.arm();
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.create", params: { source: "test" } }));
      await vi.waitFor(() => {
        expect(serve_store_spy.events).toContain("create_start");
      });
      send_health(2, { session_id: "other" });
      send_health(3, { session_id: "" });
      send_health(4, { session_id: 0 });
      send_health(5, { session_id: null });
      send_health(6, []);
      await vi.waitFor(() => {
        expect(arrived).toContain(2);
      });
      expect(arrived).toEqual([2]);
      serve_store_spy.release_gate?.();
      await vi.waitFor(
        () => {
          expect(arrived).toEqual([2, 1, 3, 4, 5, 6]);
        },
        { timeout: 5000 },
      );
    } finally {
      serve_store_spy.release_gate?.();
      ws.close();
    }
  });

  it("stays up when a client sends a frame over the payload cap", async () => {
    const crashes: string[] = [];
    const on_uncaught = (error: Error): void => {
      crashes.push(error.message);
    };
    process.on("uncaughtException", on_uncaught);
    const server = create_serve_server({ port: 0, boot_stdout: null });
    servers.push(server);
    try {
      const boot = await server.start();
      const url = `ws://127.0.0.1:${boot.port}/?token=${encodeURIComponent(boot.token)}`;
      const ws = await open_ws(url);
      ws.on("error", () => undefined);
      const closed = new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
      });
      // One byte over the server maxPayload (1 MiB). ws emits 'error' and closes.
      ws.send("x".repeat((1 << 20) + 1));
      await closed;
      expect(crashes).toEqual([]);
      const result = await rpc_over_ws(boot.port, boot.token, {
        jsonrpc: "2.0",
        id: 1,
        method: "health",
        params: {},
      });
      expect(result).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: expect.objectContaining({ status: "ok" }),
      });
    } finally {
      process.off("uncaughtException", on_uncaught);
    }
  });
});

async function rpc_over_ws(
  port: number,
  token: string | null,
  request: Record<string, unknown>,
  headers?: Record<string, string>,
  host: string = "127.0.0.1",
): Promise<unknown> {
  const authority = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
  const url =
    token === null ? `ws://${authority}/` : `ws://${authority}/?token=${encodeURIComponent(token)}`;
  const ws = await open_ws(url, headers);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("rpc timeout")), 5000);
      ws.once("message", (data) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(data)));
      });
      ws.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      ws.send(JSON.stringify(request));
    });
  } finally {
    ws.close();
  }
}

const WS_KEY = "dGhlIHNhbXBsZSBub25jZQ==";

function upgrade_request(token: string, host: string | undefined): string {
  const host_line = host === undefined ? "" : `Host: ${host}\r\n`;
  return (
    `GET /?token=${encodeURIComponent(token)} HTTP/1.1\r\n` +
    host_line +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    "Sec-WebSocket-Version: 13\r\n" +
    `Sec-WebSocket-Key: ${WS_KEY}\r\n` +
    "\r\n"
  );
}

function upgrade_head(parts: { path: string; host: string; headers?: readonly string[] }): string {
  const extra = (parts.headers ?? []).map((line) => `${line}\r\n`).join("");
  return (
    `GET ${parts.path} HTTP/1.1\r\n` +
    `Host: ${parts.host}\r\n` +
    extra +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    "Sec-WebSocket-Version: 13\r\n" +
    `Sec-WebSocket-Key: ${WS_KEY}\r\n` +
    "\r\n"
  );
}

function read_upgrade_status(port: number, head: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = net_connect({ host: "127.0.0.1", port }, () => {
      socket.write(head);
    });
    let buf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled === true) {
        return;
      }
      settled = true;
      socket.destroy();
      reject(new Error("upgrade status timeout"));
    }, 5000);
    const finish = (status: number): void => {
      if (settled === true) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(status);
    };
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const status = /^HTTP\/1\.1 (\d+)/.exec(buf)?.[1];
      if (status !== undefined) {
        finish(Number(status));
      }
    });
    socket.on("error", (error: Error) => {
      if (settled === true) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** Finish the upgrade and keep the socket open without answering a close frame. */
function open_raw_upgrade(port: number, token: string): Promise<ReturnType<typeof net_connect>> {
  return new Promise((resolve, reject) => {
    const socket = net_connect({ host: "127.0.0.1", port }, () => {
      socket.write(upgrade_request(token, `127.0.0.1:${port}`));
    });
    let buf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled === true) {
        return;
      }
      settled = true;
      socket.destroy();
      reject(new Error("raw upgrade timeout"));
    }, 5000);
    socket.on("data", (chunk: Buffer) => {
      if (settled === true) {
        return;
      }
      buf += chunk.toString("utf8");
      if (buf.includes("\r\n\r\n") === true && buf.startsWith("HTTP/1.1 101") === true) {
        settled = true;
        clearTimeout(timer);
        resolve(socket);
      }
    });
    socket.on("error", (error: Error) => {
      if (settled === true) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

function open_ws(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers === undefined ? undefined : { headers });
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("websocket open timeout"));
    }, 5000);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      res.resume();
      reject(new Error(`websocket open failed: HTTP ${res.statusCode}`));
    });
    ws.once("error", () => {
      clearTimeout(timer);
      reject(new Error("websocket open failed"));
    });
  });
}

/**
 * Raw TCP: complete the upgrade with a wrong token so the server writes 401
 * and never calls wss.handleUpgrade, then RST to race the 401 write. The
 * wrong token keeps the socket on the server's pre-upgrade path — a valid
 * token hands it to ws, which attaches its own socket error listener.
 *
 * Smoke-test scenario: the 401 branch's sync write+destroy usually masks
 * the write error, so this does not assert which error listener handles
 * it; on_socket_error in src/serve/server.ts is defense-in-depth and is
 * not directly exercised.
 */
function reset_during_pre_upgrade_401(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net_connect({ host: "127.0.0.1", port }, () => {
      socket.write(
        "GET /?token=wrong-token HTTP/1.1\r\n" +
          `Host: 127.0.0.1:${port}\r\n` +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "Sec-WebSocket-Version: 13\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
          "\r\n",
      );
      // RST to race the server's 401 write. on_socket_error in server.ts is
      // defense-in-depth for async write errors here; the sync write+destroy
      // usually masks the error, so no listener is asserted.
      socket.resetAndDestroy();
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("pre-upgrade 401 reset timeout"));
    }, 5000);
    socket.on("close", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.on("error", () => {
      // Expected after resetAndDestroy (ECONNRESET on the client side).
    });
  });
}
