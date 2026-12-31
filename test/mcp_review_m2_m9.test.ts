/**
 * Review M-2 / M-3 / M-8 / M-9 coverage for the MCP client.
 */
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { failed_child, spawn_failure, type LineChild } from "../src/mcp/mcp_child.js";
import { create_line_queue } from "../src/mcp/mcp_lines.js";
import { bun_pipes_child } from "../src/mcp/mcp_stdio_bun.js";
import { node_line_child } from "../src/mcp/mcp_stdio_node.js";
import { stdio_pipe } from "../src/mcp/mcp_pipe.js";
import { MCP_DESC_MAX, MCP_NAME_MAX, MCP_SCHEMA_JSON_MAX, parse_tools } from "../src/mcp/mcp_result.js";
import { content_text } from "../src/mcp/mcp_content.js";

function scripted_child(replies: Map<number, unknown>): LineChild {
  const queue = create_line_queue();
  const inbox: Array<{ id: number }> = [];
  return {
    write_line(line: string): void {
      const msg = JSON.parse(line) as { id?: number; method?: string };
      if (typeof msg.id !== "number") {
        return;
      }
      inbox.push({ id: msg.id });
      const result = replies.get(msg.id) ?? { ok: true };
      // Delay id 1 so a concurrent id 2 can be written first; pump must not FIFO-desync.
      const delay = msg.id === 1 ? 20 : 0;
      setTimeout(() => {
        queue.push(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      }, delay);
    },
    read_line: () => queue.read(),
    stop(): void {
      queue.close();
    },
    failed: () => undefined,
  };
}

describe("mcp_pipe id map (M-2)", () => {
  it("resolves out-of-order responses by id", async () => {
    const pipe = stdio_pipe(scripted_child(new Map([[1, { a: 1 }], [2, { b: 2 }]])));
    const first = pipe.request("slow", {});
    const second = pipe.request("fast", {});
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual({ a: 1 });
    expect(b).toEqual({ b: 2 });
    pipe.close();
  });

  it("honors AbortSignal on an in-flight request (M-3)", async () => {
    const queue = create_line_queue();
    const child: LineChild = {
      write_line(): void {
        return undefined;
      },
      read_line: () => queue.read(),
      stop(): void {
        queue.close();
      },
      failed: () => undefined,
    };
    const pipe = stdio_pipe(child);
    const controller = new AbortController();
    const pending = pipe.request("hang", {}, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
    pipe.close();
  });

  it("rejects later requests after the child closes the pipe", async () => {
    let reads = 0;
    const child: LineChild = {
      write_line(): void {
        return undefined;
      },
      read_line: async () => {
        reads += 1;
        return undefined;
      },
      stop(): void {
        return undefined;
      },
      failed: () => undefined,
    };
    const pipe = stdio_pipe(child);
    await expect(pipe.request("first", {})).rejects.toThrow(/mcp closed the pipe/);
    await expect(pipe.request("second", {})).rejects.toThrow(/mcp closed the pipe/);
    expect(reads).toBe(1);
    pipe.close();
  });

  it("rejects JSON-RPC errors and skips notifications, garbage, and string ids", async () => {
    const queue = create_line_queue();
    const child: LineChild = {
      write_line(line: string): void {
        const msg = JSON.parse(line) as { id: number; method: string };
        queue.push("not-json");
        queue.push(JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress" }));
        queue.push(JSON.stringify({ jsonrpc: "2.0", id: "1", result: { stolen: true } }));
        queue.push(JSON.stringify({ jsonrpc: "2.0", id: 99, result: { stray: true } }));
        if (msg.method === "blank") {
          queue.push(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { message: "" } }));
          return;
        }
        if (msg.method === "weird") {
          queue.push(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { message: 12 } }));
          return;
        }
        queue.push(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
      },
      read_line: () => queue.read(),
      stop(): void {
        queue.close();
      },
      failed: () => undefined,
    };
    const pipe = stdio_pipe(child);
    await expect(pipe.request("ping", {})).resolves.toEqual({ ok: true });
    await expect(pipe.request("blank", {})).rejects.toThrow(/^mcp error$/);
    await expect(pipe.request("weird", {})).rejects.toThrow(/^mcp error$/);
    pipe.close();
  });

  it("does not write a request that is already aborted", async () => {
    const queue = create_line_queue();
    let writes = 0;
    const child: LineChild = {
      write_line(): void {
        writes += 1;
      },
      read_line: () => queue.read(),
      stop(): void {
        queue.close();
      },
      failed: () => undefined,
    };
    const pipe = stdio_pipe(child);
    const controller = new AbortController();
    controller.abort();
    await expect(pipe.request("ping", {}, controller.signal)).rejects.toThrow("cancelled");
    expect(writes).toBe(0);
    pipe.close();
  });

  it("rejects in-flight requests when close() runs, and later requests stay dead", async () => {
    const queue = create_line_queue();
    let stopped = 0;
    const child: LineChild = {
      write_line(): void {
        return undefined;
      },
      read_line: () => queue.read(),
      stop(): void {
        stopped += 1;
        queue.close();
      },
      failed: () => undefined,
    };
    const pipe = stdio_pipe(child);
    const pending = pipe.request("hang", { a: 1 });
    pipe.close();
    await expect(pending).rejects.toThrow("mcp closed the pipe");
    expect(stopped).toBe(1);
    await expect(pipe.request("later", {})).rejects.toThrow("mcp closed the pipe");
  });

  it("rejects a pending request with the child spawn failure", async () => {
    const pipe = stdio_pipe(failed_child("mcp command not found"));
    await expect(pipe.request("initialize", {})).rejects.toThrow("mcp command not found");
    await expect(pipe.request("tools/list", {})).rejects.toThrow("mcp command not found");
    pipe.close();
  });
});

describe("bun stdio EPIPE", () => {
  function quiet_stream(): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start(controller) {
        controller.close();
      },
    });
  }

  it("a rejected stdin write does not become an unhandled rejection", async () => {
    const rejections: unknown[] = [];
    const on_rejection = (error: unknown): void => {
      rejections.push(error);
    };
    process.on("unhandledRejection", on_rejection);
    try {
      const child = bun_pipes_child({
        stdin: {
          write() {
            return Promise.reject(new Error("EPIPE: broken pipe, write"));
          },
          flush() {
            return Promise.reject(new Error("EPIPE: broken pipe, flush"));
          },
        },
        stdout: quiet_stream(),
        stderr: quiet_stream(),
        kill() {
          return undefined;
        },
      });
      const pending = child.read_line();
      child.write_line("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}");
      await expect(pending).resolves.toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rejections).toEqual([]);
      expect(child.failed()).toBe("mcp closed the pipe");
    } finally {
      process.off("unhandledRejection", on_rejection);
    }
  });

  it("a rejected stdin flush does not become an unhandled rejection", async () => {
    const rejections: unknown[] = [];
    const on_rejection = (error: unknown): void => {
      rejections.push(error);
    };
    process.on("unhandledRejection", on_rejection);
    try {
      const child = bun_pipes_child({
        stdin: {
          write() {
            return 1;
          },
          flush() {
            return Promise.reject(new Error("EPIPE: broken pipe, flush"));
          },
        },
        stdout: quiet_stream(),
        stderr: quiet_stream(),
        kill() {
          return undefined;
        },
      });
      const pending = child.read_line();
      child.write_line("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}");
      await expect(pending).resolves.toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rejections).toEqual([]);
      expect(child.failed()).toBe("mcp closed the pipe");
    } finally {
      process.off("unhandledRejection", on_rejection);
    }
  });

  it("a sync stdin write throw closes the pipe", async () => {
    const child = bun_pipes_child({
      stdin: {
        write() {
          throw new Error("sync write");
        },
        flush() {
          return 1;
        },
      },
      stdout: quiet_stream(),
      stderr: quiet_stream(),
      kill() {
        return undefined;
      },
    });
    const pending = child.read_line();
    child.write_line("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}");
    await expect(pending).resolves.toBeUndefined();
    expect(child.failed()).toBe("mcp closed the pipe");
  });

  it("a stdout stream error does not become an unhandled rejection", async () => {
    const rejections: unknown[] = [];
    const on_rejection = (error: unknown): void => {
      rejections.push(error);
    };
    process.on("unhandledRejection", on_rejection);
    try {
      const stdout = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("stdout broke"));
        },
      });
      const child = bun_pipes_child({
        stdin: {
          write() {
            return 1;
          },
          flush() {
            return 1;
          },
        },
        stdout,
        stderr: quiet_stream(),
        kill() {
          return undefined;
        },
      });
      await expect(child.read_line()).resolves.toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rejections).toEqual([]);
      expect(child.failed()).toBe("mcp closed the pipe");
    } finally {
      process.off("unhandledRejection", on_rejection);
    }
  });

  it("a stderr stream error does not close the pipe", async () => {
    const rejections: unknown[] = [];
    const on_rejection = (error: unknown): void => {
      rejections.push(error);
    };
    process.on("unhandledRejection", on_rejection);
    let stdout_controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        stdout_controller = controller;
      },
    });
    const stderr = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("stderr broke"));
      },
    });
    try {
      const child = bun_pipes_child({
        stdin: {
          write() {
            return 1;
          },
          flush() {
            return 1;
          },
        },
        stdout,
        stderr,
        kill() {
          return undefined;
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rejections).toEqual([]);
      expect(child.failed()).toBeUndefined();
      stdout_controller?.enqueue(new TextEncoder().encode("kept-line\n"));
      await expect(child.read_line()).resolves.toBe("kept-line");
    } finally {
      process.off("unhandledRejection", on_rejection);
    }
  });
});

describe("mcp metadata bounds (M-9)", () => {
  it("drops oversized tool names and clamps descriptions", () => {
    const long_name = "x".repeat(MCP_NAME_MAX + 1);
    const long_desc = "d".repeat(5000);
    const tools = parse_tools({
      tools: [
        { name: long_name, description: "nope", inputSchema: { type: "object" } },
        { name: "ok", description: long_desc, inputSchema: { type: "object" } },
      ],
    });
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe("ok");
    expect(tools[0]?.description.length).toBe(2000);
  });

  it("drops an oversized inputSchema and non-string required entries", () => {
    const huge = {
      type: "object",
      properties: { blob: { type: "string", description: "x".repeat(MCP_SCHEMA_JSON_MAX) } },
    };
    const tools = parse_tools({
      tools: [
        { name: "big", description: "oversized", inputSchema: huge },
        {
          name: "shaped",
          inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path", 1, null],
            additionalProperties: false,
          },
        },
        null,
        { name: "", description: "blank" },
      ],
    });
    expect(tools.map((tool) => tool.name)).toEqual(["big", "shaped"]);
    expect(tools[0]?.parameters).toEqual({ type: "object" });
    expect(tools[1]?.parameters).toEqual({
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    });
  });

  it("rejects a tools/list body that is not an object with a tools array", () => {
    expect(() => parse_tools(null)).toThrow(/mcp tools\/list rejected/);
    expect(() => parse_tools({ tools: {} })).toThrow(/mcp tools\/list rejected/);
  });

  it("omits images and names an empty tool error", () => {
    expect(
      content_text({
        content: [{ type: "image", data: "abc" }, { type: "text", text: "ok" }, "skip", { type: "resource" }],
      }),
    ).toBe("[image omitted]\nok");
    expect(() => content_text({ isError: true, content: [] })).toThrow("mcp tool failed");
    expect(content_text("nope")).toBe("");
  });

  it("delivers a queued line to a waiting reader and ends readers on close", async () => {
    const queue = create_line_queue();
    const pending = queue.read();
    queue.push("line-1");
    await expect(pending).resolves.toBe("line-1");
    const waiting = queue.read();
    queue.close();
    await expect(waiting).resolves.toBeUndefined();
    await expect(queue.read()).resolves.toBeUndefined();
  });

  it("keeps lines buffered before close, including an empty line", async () => {
    const queue = create_line_queue();
    queue.push("a");
    queue.push("");
    queue.push("b");
    queue.close();
    await expect(queue.read()).resolves.toBe("a");
    await expect(queue.read()).resolves.toBe("");
    await expect(queue.read()).resolves.toBe("b");
    await expect(queue.read()).resolves.toBeUndefined();
  });

  it("delivers one pushed line to only the oldest waiter", async () => {
    const queue = create_line_queue();
    const first = queue.read();
    const second = queue.read();
    queue.push("only");
    await expect(first).resolves.toBe("only");
    let second_settled = false;
    void second.then(() => {
      second_settled = true;
    });
    await Promise.resolve();
    expect(second_settled).toBe(false);
    queue.close();
    await expect(second).resolves.toBeUndefined();
  });

  it("keeps a name and description at the cap and replaces a bad schema", () => {
    const exact_name = "n".repeat(MCP_NAME_MAX);
    const exact_desc = "d".repeat(MCP_DESC_MAX);
    const circular: Record<string, unknown> = { type: "object" };
    circular["self"] = circular;
    const tools = parse_tools({
      tools: [
        { name: exact_name, description: `${exact_desc}Z`, inputSchema: circular },
        { name: "listed", description: exact_desc, inputSchema: ["path"] },
        {
          name: "loose",
          inputSchema: { type: "object", additionalProperties: "false", properties: null, required: "path" },
        },
      ],
    });
    expect(tools.map((tool) => tool.name)).toEqual([exact_name, "listed", "loose"]);
    expect(tools[0]?.description).toBe(exact_desc);
    expect(tools[0]?.description.endsWith("Z")).toBe(false);
    expect(tools[1]?.description).toBe(exact_desc);
    expect(tools[0]?.parameters).toEqual({ type: "object" });
    expect(tools[1]?.parameters).toEqual({ type: "object" });
    expect(tools[2]?.parameters).toEqual({ type: "object" });
    expect(tools[2]?.description).toBe("loose");
  });

  it("does not treat a non-boolean isError as a tool failure and hides the tail past 4000", () => {
    expect(content_text({ isError: "true", content: [{ type: "text", text: "kept" }] })).toBe("kept");
    expect(content_text({ content: [{ type: "text", text: "one" }, { type: "text", text: 12 }, { type: "text", text: "two" }] })).toBe(
      "one\ntwo",
    );
    expect(() => content_text({ isError: true, content: [{ type: "image", data: "abc" }] })).toThrow("[image omitted]");
    const cap = "e".repeat(4000);
    const tail = "SECRET_TAIL";
    expect(() => content_text({ isError: true, content: [{ type: "text", text: cap }] })).toThrow(cap);
    try {
      content_text({ isError: true, content: [{ type: "text", text: `${cap}${tail}` }] });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(cap);
      expect((error as Error).message).not.toContain(tail);
    }
  });

  it("clamps tool error text from content_text", () => {
    const huge = "e".repeat(8000);
    expect(() => content_text({ isError: true, content: [{ type: "text", text: huge }] })).toThrow();
    try {
      content_text({ isError: true, content: [{ type: "text", text: huge }] });
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message.length).toBeLessThanOrEqual(4000);
    }
  });
});

describe("mcp spawn failures", () => {
  it("maps ENOENT to a stable message and every other code to spawn failed", () => {
    expect(spawn_failure("ENOENT")).toBe("mcp command not found");
    expect(spawn_failure("EACCES")).toBe("mcp spawn failed");
    expect(spawn_failure(undefined)).toBe("mcp spawn failed");
  });

  it("reports a missing command without the path and does not hang the reader", async () => {
    const missing = path.join("/tmp", "lich-mcp-missing-bin");
    const child = node_line_child(missing, ["--stdio"]);
    await expect(child.read_line()).resolves.toBeUndefined();
    expect(child.failed()).toBe("mcp command not found");
    expect(child.failed()).not.toContain(missing);
    child.stop();
  });

  it.skipIf(process.versions.bun !== undefined)(
    "marks the Node pipe closed when the child has closed its stdin",
    async () => {
      const rejections: unknown[] = [];
      const on_rejection = (error: unknown): void => {
        rejections.push(error);
      };
      process.on("unhandledRejection", on_rejection);
      // The child stays alive: after an exit, Node may drop stdin before the write can fail.
      const script = "require('node:fs').closeSync(0); console.log('closed'); setInterval(() => undefined, 1000);";
      const child = node_line_child(process.execPath, ["-e", script]);
      try {
        await expect(child.read_line()).resolves.toBe("closed");
        child.write_line("unread");
        await vi.waitFor(() => {
          expect(child.failed()).toBe("mcp closed the pipe");
        });
        expect(rejections).toEqual([]);
      } finally {
        child.stop();
        process.off("unhandledRejection", on_rejection);
      }
    },
  );

  it("overlays an mcp entry env onto the child without dropping PATH", async () => {
    const saved = process.env["LICH_MCP_ENV_PROBE"];
    process.env["LICH_MCP_ENV_PROBE"] = "from-parent";
    const child = node_line_child(
      process.execPath,
      [
        "-e",
        "console.log(JSON.stringify({ probe: process.env.LICH_MCP_ENV_PROBE, extra: process.env.LICH_MCP_ENV_EXTRA, path: typeof process.env.PATH === 'string' && process.env.PATH.length > 0 }))",
      ],
      { LICH_MCP_ENV_PROBE: "from-entry", LICH_MCP_ENV_EXTRA: "only-entry" },
    );
    try {
      const line = await child.read_line();
      expect(JSON.parse(line ?? "")).toEqual({
        probe: "from-entry",
        extra: "only-entry",
        path: true,
      });
    } finally {
      child.stop();
      if (saved === undefined) {
        delete process.env["LICH_MCP_ENV_PROBE"];
      } else {
        process.env["LICH_MCP_ENV_PROBE"] = saved;
      }
    }
  });
});
