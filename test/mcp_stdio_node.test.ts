/**
 * Node stdio MCP child: line framing, default spawner, and stop.
 * Spawns the current Node binary; no network and no catalog pin.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { default_line_spawner } from "../src/mcp/mcp_stdio.js";
import { node_line_child } from "../src/mcp/mcp_stdio_node.js";
import { TMP_BASE } from "./helpers/tmp_base.js";

const created: string[] = [];

afterEach(async () => {
  for (const dir of created.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function echo_script(): Promise<string> {
  await mkdir(TMP_BASE, { recursive: true });
  const dir = await mkdtemp(path.join(TMP_BASE, "mcp-stdio-node-"));
  created.push(dir);
  const script = path.join(dir, "echo_line.mjs");
  await writeFile(
    script,
    [
      'import { createInterface } from "node:readline";',
      "const rl = createInterface({ input: process.stdin });",
      'rl.on("line", (line) => {',
      "  process.stdout.write(`${line}\\n`);",
      "});",
      "",
    ].join("\n"),
  );
  return script;
}

describe("node mcp stdio child", () => {
  it("echoes a written line and ends the queue after stop", async () => {
    expect(process.versions.bun).toBeUndefined();
    const script = await echo_script();
    const child = node_line_child(process.execPath, [script]);
    try {
      child.write_line("ping-line");
      await expect(child.read_line()).resolves.toBe("ping-line");
      expect(child.failed()).toBeUndefined();
    } finally {
      child.stop();
    }
    await expect(child.read_line()).resolves.toBeUndefined();
  });

  it("uses the Node spawner when the process is not Bun", async () => {
    const script = await echo_script();
    const child = default_line_spawner(process.execPath, [script]);
    try {
      child.write_line("via-default");
      await expect(child.read_line()).resolves.toBe("via-default");
    } finally {
      child.stop();
    }
  });
});
