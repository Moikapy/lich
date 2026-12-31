/**
 * register_listed: MCP names that sanitize to the same registered name keep
 * the first tool and warn instead of dropping the second silently (#133).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { register_listed } from "../src/mcp/mcp_register.js";
import type { McpSession } from "../src/mcp/mcp_session.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { logger } from "../src/util/log.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const session = { call_tool: async (name: string) => `called ${name}` } as unknown as McpSession;
const parameters = { type: "object", properties: {} } as const;

describe("register_listed", () => {
  it("keeps the first tool when two names sanitize to the same registered name, and warns", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const registry = new ToolRegistry();
    register_listed(
      registry,
      "editor",
      [
        { name: "open-file", description: "first", parameters },
        { name: "open_file", description: "second", parameters },
      ],
      "all",
      session,
    );
    expect(registry.list().map((tool) => tool.name)).toEqual(["mcp_editor_open_file"]);
    const tool = registry.get("mcp_editor_open_file");
    expect(tool?.description).toBe("first");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("editor/open_file");
  });

  it("keeps the first server when two servers sanitize to one tool name", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const first = vi.fn(async (name: string) => `first ${name}`);
    const second = vi.fn(async () => "second");
    const registry = new ToolRegistry();
    register_listed(
      registry,
      "a_b",
      [{ name: "c", description: "first", parameters }],
      "all",
      { call_tool: first } as unknown as McpSession,
    );
    register_listed(
      registry,
      "a",
      [{ name: "b_c", description: "second", parameters }],
      "all",
      { call_tool: second } as unknown as McpSession,
    );
    expect(registry.list().map((tool) => tool.name)).toEqual(["mcp_a_b_c"]);
    const result = await registry.get("mcp_a_b_c")?.execute({ path: "notes.md" }, { work_dir: "/tmp", env: {} });
    expect(result).toEqual({ ok: true, output: "first c" });
    expect(first).toHaveBeenCalledWith("c", { path: "notes.md" }, undefined);
    expect(second).not.toHaveBeenCalled();
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain("a/b_c");
  });

  it("allowlists the sanitized name and does not delete punctuation", () => {
    const registry = new ToolRegistry();
    register_listed(
      registry,
      "lab",
      [{ name: "open-file", description: "open", parameters }],
      ["mcp_lab_open-file"],
      session,
    );
    expect(registry.list()).toEqual([]);
    register_listed(
      registry,
      "Editor",
      [
        { name: "Open-File", description: "cased", parameters },
        { name: "a.b", description: "dotted", parameters },
        { name: "caf\u00e9", description: "accent", parameters },
      ],
      ["mcp_Editor_Open_File", "mcp_Editor_a_b", "mcp_Editor_caf_"],
      session,
    );
    expect(registry.list().map((tool) => tool.name)).toEqual([
      "mcp_Editor_Open_File",
      "mcp_Editor_a_b",
      "mcp_Editor_caf_",
    ]);
    expect(registry.has("mcp_editor_open_file")).toBe(false);
    expect(registry.has("mcp_Editor_ab")).toBe(false);
    expect(registry.has("mcp_Editor_caf")).toBe(false);
  });

  it("drops only the catalog's exact excluded tool and calls the unsanitized name", async () => {
    const call_tool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      return `called ${name}:${JSON.stringify(args)}`;
    });
    const registry = new ToolRegistry();
    register_listed(
      registry,
      "lab",
      [
        { name: "execute", description: "run", parameters },
        { name: "execute_now", description: "keep", parameters },
        { name: "scene-tree", description: "tree", parameters },
      ],
      "all",
      { call_tool } as unknown as McpSession,
      "/opt/redot",
    );
    expect(registry.list().map((tool) => tool.name)).toEqual(["mcp_lab_execute_now", "mcp_lab_scene_tree"]);
    const result = await registry.get("mcp_lab_scene_tree")?.execute({ path: "root" }, { work_dir: "/tmp", env: {} });
    expect(result).toEqual({ ok: true, output: 'called scene-tree:{"path":"root"}' });
    expect(call_tool).toHaveBeenCalledWith("scene-tree", { path: "root" }, undefined);
  });

  it("skips names outside tools_enabled and does not call a cancelled tool", async () => {
    const calls: string[] = [];
    const recording = {
      call_tool: async (name: string) => {
        calls.push(name);
        return "ran";
      },
    } as unknown as McpSession;
    const registry = new ToolRegistry();
    register_listed(
      registry,
      "notes",
      [
        { name: "read", description: "read", parameters },
        { name: "write", description: "write", parameters },
      ],
      ["mcp_notes_read"],
      recording,
    );
    expect(registry.list().map((tool) => tool.name)).toEqual(["mcp_notes_read"]);
    const controller = new AbortController();
    controller.abort();
    const result = await registry.get("mcp_notes_read")?.execute(
      {},
      { work_dir: "/tmp", env: {}, signal: controller.signal },
    );
    expect(result).toEqual({ ok: false, output: "", error: "cancelled" });
    expect(calls).toEqual([]);
  });
});
