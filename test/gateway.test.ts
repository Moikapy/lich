/**
 * Gateway tests: conversation bus continuity/capping, webhook HTTP surface,
 * reply formatting, telegram splitting, and twitch IRC line parsing.
 * No real network to telegram/discord/twitch — webhook binds an ephemeral
 * port (0) on loopback only.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, request as http_request } from "node:http";
import { join } from "node:path";
import { parse_agent_config } from "../src/agent/config.js";
import {
  create_gateway_policy,
  DEFAULT_GATEWAY_TOOLS_ENABLED,
  gateway_tools_enabled,
  is_gateway_sender_allowed,
  type GatewayPolicy,
} from "../src/gateway/access.js";
import { create_discord_adapter } from "../src/gateway/discord.js";
import { create_twitch_adapter } from "../src/gateway/twitch.js";
import { logger } from "../src/util/log.js";
import {
  assert_bind_allowed,
  create_webhook_adapter,
  gateway_host_from_env,
  gateway_port_from_env,
  MAX_WEBHOOK_BODY_BYTES,
} from "../src/gateway/webhook.js";
import { format_agent_reply } from "../src/gateway/format.js";
import { create_gateway_bus, run_gateway } from "../src/gateway/runner.js";
import { create_telegram_adapter, split_text, TELEGRAM_CAPABILITIES, TELEGRAM_MAX_MESSAGE_CHARS } from "../src/gateway/telegram.js";
import { resolve_docs_root } from "../src/tools/builtin/docs_read.js";
import { parse_irc_line, sanitize_twitch_outbound, TWITCH_MESSAGE_CAP } from "../src/gateway/twitch.js";
import { note_partial_messages } from "../src/agent/loop.js";
import { GatewayBus } from "../src/gateway/bus.js";
import type { Agent, AgentRunResult } from "../src/agent/agent.js";
import type { Message, Usage } from "../src/providers/types.js";
import { open_socket, reply_text, sanitize_agent_error, type GatewayReply } from "../src/gateway/types.js";
import { TMP_BASE } from "./helpers/tmp_base.js";

const usage_zero: Usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
const usage_small: Usage = { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 };

function config_for(work_dir: string, gateway?: Record<string, unknown>) {
  return parse_agent_config({
    providers: [{ kind: "openai_compat", name: "main", model: "mock-model" }],
    work_dir,
    ...(gateway === undefined ? {} : { gateway }),
  });
}

interface RunRecord {
  input: string;
  history: readonly Message[];
}

/** Agent that records each run and replies reply-<n> with a full transcript. */
function recording_agent(records: RunRecord[]): Agent {
  return {
    run: async (options: { input: string; history?: readonly Message[] }): Promise<AgentRunResult> => {
      const runs = records.push({ input: options.input, history: options.history ?? [] });
      return reply_result(`reply-${runs}`, options.history ?? [], options.input);
    },
  } as unknown as Agent;
}

/** Run result whose messages are `count` filler user messages. */
function flooding_result(count: number): AgentRunResult {
  const messages: Message[] = Array.from({ length: count }, (_unused, index) => ({
    role: "user",
    content: `m${index}`,
  }));
  return {
    outcome: { messages, final: undefined, result: undefined, turns_used: 1, stopped_reason: "final" },
    messages,
    usage_total: usage_zero,
    session_path: undefined,
  };
}

/** Run result with full transcript = history + user input + one reply. */
function reply_result(reply: string, history: readonly Message[], input: string): AgentRunResult {
  const messages: Message[] = [...history, { role: "user", content: input }, { role: "assistant", content: reply }];
  return {
    outcome: {
      messages: [{ role: "assistant", content: reply }],
      final: { role: "assistant", content: reply },
      result: undefined,
      turns_used: 1,
      stopped_reason: "final",
    },
    messages,
    usage_total: usage_zero,
    session_path: undefined,
  };
}

function temp_work_dir(): string {
  mkdirSync(TMP_BASE, { recursive: true });
  return mkdtempSync(join(TMP_BASE, "lich-gw-"));
}

/** POST /message with the same header name twice. Fetch collapses duplicates. */
function post_duplicate_token(port: number, token: string): Promise<{ status: number; body: string }> {
  const payload = JSON.stringify({ text: "hi" });
  return new Promise((resolve, reject) => {
    const req = http_request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/message",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          "x-lich-token": [token, token],
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        response.on("end", () => {
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

/** Second handle() sees whatever cap_history stored from the first run's messages. */
async function capped_followup_history(
  work_dir: string,
  first_messages: Message[],
  history_cap: number,
): Promise<readonly Message[]> {
  const records: RunRecord[] = [];
  let runs = 0;
  const probe_factory = (): Agent =>
    ({
      run: async (options: { input: string; history?: readonly Message[] }): Promise<AgentRunResult> => {
        runs += 1;
        if (runs === 1) {
          return {
            outcome: {
              messages: first_messages,
              final: undefined,
              result: undefined,
              turns_used: 1,
              stopped_reason: "final",
            },
            messages: first_messages,
            usage_total: usage_zero,
            session_path: undefined,
          };
        }
        records.push({ input: options.input, history: options.history ?? [] });
        return reply_result("ok", options.history ?? [], options.input);
      },
    }) as unknown as Agent;
  const bus = new GatewayBus({ config: config_for(work_dir), agent_factory: probe_factory }, { history_cap });
  await bus.handle("webhook", "cap-edge", "u1", "go");
  await bus.handle("webhook", "cap-edge", "u1", "again");
  return records[0]?.history ?? [];
}

describe("gateway bus", () => {
  it("keeps conversation continuity across handle() calls", async () => {
    const work_dir = temp_work_dir();
    try {
      const records: RunRecord[] = [];
      const bus = new GatewayBus({
        config: config_for(work_dir),
        agent_factory: () => recording_agent(records),
      });
      expect(await bus.handle("webhook", "c1", "u1", "hello")).toBe("reply-1");
      expect(await bus.handle("webhook", "c1", "u1", "again")).toBe("reply-2");
      const second = records[1];
      expect(second).toBeDefined();
      expect(second?.input).toBe("again");
      const contents = second?.history.map((message) => message.content) ?? [];
      expect(contents).toContain("hello");
      expect(contents).toContain("reply-1");
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("caps stored history at history_cap, dropping the oldest", async () => {
    const work_dir = temp_work_dir();
    try {
      const records: RunRecord[] = [];
      let runs = 0;
      const probe_factory = (): Agent =>
        ({
          run: async (options: { input: string; history?: readonly Message[] }): Promise<AgentRunResult> => {
            runs += 1;
            if (runs === 1) {
              return flooding_result(60);
            }
            records.push({ input: options.input, history: options.history ?? [] });
            return reply_result("reply-2", options.history ?? [], options.input);
          },
        }) as unknown as Agent;
      const bus = new GatewayBus({ config: config_for(work_dir), agent_factory: probe_factory }, { history_cap: 5 });
      await bus.handle("webhook", "cap", "u1", "go");
      expect(await bus.handle("webhook", "cap", "u1", "again")).toBe("reply-2");
      const seen = records[0];
      expect(seen?.history.length).toBe(5);
      expect(seen?.history[0]?.content).toBe("m55");
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("stores no prior turns when history_cap is 0 or negative", async () => {
    const work_dir = temp_work_dir();
    try {
      const transcript: Message[] = [
        { role: "user", content: "hello" },
        { role: "assistant", content: "reply-1" },
      ];
      expect(await capped_followup_history(work_dir, transcript, 0)).toEqual([]);
      expect(await capped_followup_history(work_dir, transcript, -1)).toEqual([]);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("drops leading non-user messages after a history cap slice (G-7)", async () => {
    const work_dir = temp_work_dir();
    try {
      const records: RunRecord[] = [];
      let runs = 0;
      const orphaned: Message[] = [
        { role: "user", content: "old" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "read_file", args: {} }] },
        { role: "tool", tool_call_id: "c1", name: "read_file", content: "data" },
        { role: "user", content: "keep-me" },
        { role: "assistant", content: "reply" },
      ];
      const probe_factory = (): Agent =>
        ({
          run: async (options: { input: string; history?: readonly Message[] }): Promise<AgentRunResult> => {
            runs += 1;
            if (runs === 1) {
              return {
                outcome: { messages: orphaned, final: undefined, result: undefined, turns_used: 1, stopped_reason: "final" },
                messages: orphaned,
                usage_total: usage_zero,
                session_path: undefined,
              };
            }
            records.push({ input: options.input, history: options.history ?? [] });
            return reply_result("ok", options.history ?? [], options.input);
          },
        }) as unknown as Agent;
      const bus = new GatewayBus({ config: config_for(work_dir), agent_factory: probe_factory }, { history_cap: 3 });
      await bus.handle("webhook", "orphan", "u1", "go");
      await bus.handle("webhook", "orphan", "u1", "again");
      const seen = records[0]?.history ?? [];
      expect(seen[0]?.role).toBe("user");
      expect(seen[0]?.content).toBe("keep-me");
      expect(seen.some((message) => message.role === "tool")).toBe(false);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("starts the capped history at a user when the window opens on an assistant reply", async () => {
    const work_dir = temp_work_dir();
    try {
      const records: RunRecord[] = [];
      let runs = 0;
      const plain: Message[] = [
        { role: "user", content: "u1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "u2" },
        { role: "assistant", content: "a2" },
      ];
      const probe_factory = (): Agent =>
        ({
          run: async (options: { input: string; history?: readonly Message[] }): Promise<AgentRunResult> => {
            runs += 1;
            if (runs === 1) {
              return {
                outcome: { messages: plain, final: undefined, result: undefined, turns_used: 1, stopped_reason: "final" },
                messages: plain,
                usage_total: usage_zero,
                session_path: undefined,
              };
            }
            records.push({ input: options.input, history: options.history ?? [] });
            return reply_result("ok", options.history ?? [], options.input);
          },
        }) as unknown as Agent;
      const bus = new GatewayBus({ config: config_for(work_dir), agent_factory: probe_factory }, { history_cap: 3 });
      await bus.handle("webhook", "plain", "u1", "go");
      await bus.handle("webhook", "plain", "u1", "again");
      const seen = records[0]?.history ?? [];
      expect(seen.map((message) => message.content)).toEqual(["u2", "a2"]);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("keeps a tool-heavy turn when the cap window contains no user message", async () => {
    const work_dir = temp_work_dir();
    try {
      const records: RunRecord[] = [];
      const heavy: Message[] = [{ role: "user", content: "search the repo" }];
      for (let index = 0; index < 6; index += 1) {
        heavy.push({
          role: "assistant",
          content: "",
          tool_calls: [{ id: `c${index}`, name: "grep_files", args: {} }],
        });
        heavy.push({
          role: "tool",
          tool_call_id: `c${index}`,
          name: "grep_files",
          content: `hit-${index}`,
        });
      }
      let runs = 0;
      const probe_factory = (): Agent =>
        ({
          run: async (options: { input: string; history?: readonly Message[] }): Promise<AgentRunResult> => {
            runs += 1;
            if (runs === 1) {
              return {
                outcome: { messages: heavy, final: undefined, result: undefined, turns_used: 6, stopped_reason: "final" },
                messages: heavy,
                usage_total: usage_zero,
                session_path: undefined,
              };
            }
            records.push({ input: options.input, history: options.history ?? [] });
            return reply_result("ok", options.history ?? [], options.input);
          },
        }) as unknown as Agent;
      const bus = new GatewayBus({ config: config_for(work_dir), agent_factory: probe_factory }, { history_cap: 4 });
      await bus.handle("webhook", "heavy", "u1", "go");
      await bus.handle("webhook", "heavy", "u1", "what did you find?");
      const seen = records[0]?.history ?? [];
      expect(seen.length).toBeGreaterThan(0);
      expect(seen[0]).toEqual({ role: "user", content: "(earlier conversation trimmed)" });
      expect(seen[1]?.role).toBe("assistant");
      expect(seen.some((message) => message.role === "tool" && message.content === "hit-5")).toBe(true);
      expect(seen.filter((message) => message.role === "user")).toHaveLength(1);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("keeps the assistant when the cap window is only its tool results", async () => {
    const work_dir = temp_work_dir();
    try {
      const records: RunRecord[] = [];
      const batch: Message[] = [
        { role: "user", content: "read both" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "c1", name: "read_file", args: {} },
            { id: "c2", name: "read_file", args: {} },
          ],
        },
        { role: "tool", tool_call_id: "c1", name: "read_file", content: "one" },
        { role: "tool", tool_call_id: "c2", name: "read_file", content: "two" },
      ];
      let runs = 0;
      const probe_factory = (): Agent =>
        ({
          run: async (options: { input: string; history?: readonly Message[] }): Promise<AgentRunResult> => {
            runs += 1;
            if (runs === 1) {
              return {
                outcome: { messages: batch, final: undefined, result: undefined, turns_used: 1, stopped_reason: "final" },
                messages: batch,
                usage_total: usage_zero,
                session_path: undefined,
              };
            }
            records.push({ input: options.input, history: options.history ?? [] });
            return reply_result("ok", options.history ?? [], options.input);
          },
        }) as unknown as Agent;
      const bus = new GatewayBus({ config: config_for(work_dir), agent_factory: probe_factory }, { history_cap: 2 });
      await bus.handle("webhook", "batch", "u1", "go");
      await bus.handle("webhook", "batch", "u1", "again");
      const seen = records[0]?.history ?? [];
      expect(seen.map((message) => message.role)).toEqual(["user", "assistant", "tool", "tool"]);
      expect(seen[2]?.content).toBe("one");
      expect(seen[3]?.content).toBe("two");
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("drops a leading tool fragment and keeps the next assistant when the cap has no user", async () => {
    const work_dir = temp_work_dir();
    try {
      const transcript: Message[] = [
        { role: "user", content: "u1" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "read_file", args: {} }] },
        { role: "tool", tool_call_id: "c1", name: "read_file", content: "stale" },
        { role: "assistant", content: "", tool_calls: [{ id: "c2", name: "read_file", args: {} }] },
        { role: "tool", tool_call_id: "c2", name: "read_file", content: "fresh" },
      ];
      const seen = await capped_followup_history(work_dir, transcript, 3);
      expect(seen.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
      expect(seen[0]).toEqual({ role: "user", content: "(earlier conversation trimmed)" });
      expect(seen[2]?.content).toBe("fresh");
      expect(seen.some((message) => message.content === "stale")).toBe(false);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("stores no history when a capped tool window has no owning assistant", async () => {
    const work_dir = temp_work_dir();
    try {
      const from_user: Message[] = [
        { role: "user", content: "u1" },
        { role: "tool", tool_call_id: "c1", name: "read_file", content: "orphan" },
        { role: "tool", tool_call_id: "c2", name: "read_file", content: "orphan-2" },
      ];
      expect(await capped_followup_history(work_dir, from_user, 2)).toEqual([]);
      const empty_calls: Message[] = [
        { role: "user", content: "u1" },
        { role: "assistant", content: "no calls", tool_calls: [] },
        { role: "tool", tool_call_id: "c1", name: "read_file", content: "orphan" },
        { role: "tool", tool_call_id: "c2", name: "read_file", content: "orphan-2" },
      ];
      expect(await capped_followup_history(work_dir, empty_calls, 2)).toEqual([]);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("releases settled session queues so they stay bounded (G-6)", async () => {
    const work_dir = temp_work_dir();
    try {
      const bus = new GatewayBus({
        config: config_for(work_dir),
        agent_factory: () => recording_agent([]),
      });
      await bus.handle("webhook", "c1", "u1", "one");
      await bus.handle("webhook", "c2", "u1", "two");
      const sessions = (bus as unknown as { sessions: { pending_count(): number } }).sessions;
      expect(sessions.pending_count()).toBe(0);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("returns a sanitized error reply and survives an agent throw", async () => {
    const work_dir = temp_work_dir();
    try {
      const bus = new GatewayBus({
        config: config_for(work_dir),
        agent_factory: () =>
          ({
            run: async (): Promise<AgentRunResult> => {
              throw new Error("boom\nwith\nnewlines");
            },
          }) as unknown as Agent,
      });
      const reply = await bus.handle("webhook", "err", "u1", "hi");
      expect(reply?.startsWith("agent error:")).toBe(true);
      expect(reply?.includes("boom")).toBe(true);
      expect(reply?.includes("\n")).toBe(false);
      expect(reply?.length).toBeLessThanOrEqual("agent error: ".length + 300);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("evicts the least recently used conversation, not the oldest inserted (G-10)", async () => {
    const work_dir = temp_work_dir();
    try {
      const records: RunRecord[] = [];
      const bus = new GatewayBus(
        { config: config_for(work_dir), agent_factory: () => recording_agent(records) },
        { max_conversations: 2 },
      );
      await bus.handle("webhook", "a", "u1", "a1");
      await bus.handle("webhook", "b", "u1", "b1");
      await bus.handle("webhook", "a", "u1", "a2");
      await bus.handle("webhook", "c", "u1", "c1");
      await bus.handle("webhook", "a", "u1", "a3");
      await bus.handle("webhook", "b", "u1", "b2");
      const history_of = (input: string): readonly Message[] => records.find((run) => run.input === input)?.history ?? [];
      // a was used after b, so c evicted b: a keeps its history and b starts over.
      expect(history_of("a3").length).toBeGreaterThan(0);
      expect(history_of("b2")).toEqual([]);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("rewrites only telegram's /start command to hello (G-10)", async () => {
    const work_dir = temp_work_dir();
    try {
      const records: RunRecord[] = [];
      const bus = new GatewayBus({
        config: config_for(work_dir, { allowed_users: { telegram: ["u1"], discord: ["u1"] } }),
        agent_factory: () => recording_agent(records),
      });
      await bus.handle("telegram", "t1", "u1", "/start");
      await bus.handle("telegram", "t2", "u1", "/start@lich_bot deep-link");
      await bus.handle("telegram", "t3", "u1", "/started a thing");
      await bus.handle("webhook", "w1", "u1", "/start");
      await bus.handle("telegram", "t4", "u1", "/start@lich_bot");
      await bus.handle("telegram", "t5", "u1", "/start/foo");
      await bus.handle("telegram", "t6", "u1", "/start@");
      await bus.handle("discord", "d1", "u1", "/start");
      expect(records.map((run) => run.input)).toEqual([
        "hello",
        "hello",
        "/started a thing",
        "/start",
        "hello",
        "/start/foo",
        "/start@",
        "/start",
      ]);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("reply() carries the run's usage, and marks agent failures", async () => {
    const work_dir = temp_work_dir();
    try {
      let fail = false;
      const bus = new GatewayBus({
        config: config_for(work_dir),
        agent_factory: () =>
          ({
            run: async (options: { input: string; history?: readonly Message[] }): Promise<AgentRunResult> => {
              if (fail === true) {
                throw new Error("provider down");
              }
              return { ...reply_result("ok", options.history ?? [], options.input), usage_total: usage_small };
            },
          }) as unknown as Agent,
      });
      expect(await bus.reply("webhook", "c1", "u1", "hi")).toEqual({ text: "ok", usage: usage_small });
      fail = true;
      const failed = await bus.reply("webhook", "c1", "u1", "again");
      expect(failed?.failed).toBe(true);
      expect(failed?.text.startsWith("agent error: provider down")).toBe(true);
      expect(failed?.usage).toBeUndefined();
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("handle() omits an empty final reply; reply() still returns the empty text", async () => {
    const work_dir = temp_work_dir();
    try {
      const bus = new GatewayBus({
        config: config_for(work_dir),
        agent_factory: () =>
          ({
            run: async (): Promise<AgentRunResult> => ({
              outcome: {
                messages: [],
                final: { role: "assistant", content: "" },
                result: undefined,
                turns_used: 1,
                stopped_reason: "final",
              },
              messages: [],
              usage_total: usage_small,
              session_path: undefined,
            }),
          }) as unknown as Agent,
      });
      expect(await bus.handle("webhook", "c1", "u1", "hi")).toBeUndefined();
      expect(await bus.reply("webhook", "c1", "u1", "hi")).toEqual({ text: "", usage: usage_small });
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("keeps completed tool turns when a later model call throws", async () => {
    const work_dir = temp_work_dir();
    try {
      const records: RunRecord[] = [];
      const partial: Message[] = [
        { role: "user", content: "go" },
        { role: "assistant", content: "", tool_calls: [{ id: "t1", name: "read_file", args: { path: "a.txt" } }] },
        { role: "tool", tool_call_id: "t1", name: "read_file", content: "file-body" },
      ];
      let thrown = false;
      const bus = new GatewayBus({
        config: config_for(work_dir),
        agent_factory: () =>
          ({
            run: async (options: { input: string; history?: readonly Message[] }): Promise<AgentRunResult> => {
              records.push({ input: options.input, history: options.history ?? [] });
              if (thrown === false) {
                thrown = true;
                throw note_partial_messages(new Error("provider down"), partial);
              }
              return reply_result("ok", options.history ?? [], options.input);
            },
          }) as unknown as Agent,
      });
      const reply = await bus.handle("webhook", "err", "u1", "go");
      expect(reply?.includes("provider down")).toBe(true);
      expect(await bus.handle("webhook", "err", "u1", "again")).toBe("ok");
      expect(records[1]?.history.some((message) => message.role === "tool" && message.content === "file-body")).toBe(
        true,
      );
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("default-denies public platforms until allowlists are set", async () => {
    const work_dir = temp_work_dir();
    try {
      const records: RunRecord[] = [];
      const denied = new GatewayBus({
        config: config_for(work_dir, {}),
        agent_factory: () => recording_agent(records),
      });
      expect(await denied.handle("telegram", "chat-1", "user-1", "hi")).toBeUndefined();
      expect(records).toHaveLength(0);

      const allowed = new GatewayBus({
        config: config_for(work_dir, { allowed_users: { telegram: ["user-1"] } }),
        agent_factory: () => recording_agent(records),
      });
      expect(await allowed.handle("telegram", "chat-1", "user-1", "hi")).toBe("reply-1");
      expect(await allowed.handle("telegram", "chat-9", "user-1", "again")).toBe("reply-2");
      expect(await allowed.handle("telegram", "chat-1", "other", "nope")).toBeUndefined();
      expect(records).toHaveLength(2);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("requires both user and chat when both public allowlists are set", async () => {
    const work_dir = temp_work_dir();
    try {
      const records: RunRecord[] = [];
      const bus = new GatewayBus({
        config: config_for(work_dir, {
          allowed_users: {
            discord: ["user-1"],
            twitch: ["user-1"],
            telegram: ["user-1"],
          },
          allowed_chats: {
            discord: ["chat-1"],
            twitch: ["chat-1"],
            telegram: ["chat-1"],
          },
        }),
        agent_factory: () => recording_agent(records),
      });
      expect(await bus.handle("discord", "chat-1", "user-1", "hi")).toBe("reply-1");
      expect(await bus.handle("discord", "chat-1", "user-2", "nope")).toBeUndefined();
      expect(await bus.handle("discord", "chat-2", "user-1", "nope")).toBeUndefined();
      expect(await bus.handle("twitch", "chat-9", "user-1", "nope")).toBeUndefined();
      expect(await bus.handle("telegram", "chat-1", "stranger", "nope")).toBeUndefined();
      expect(await bus.handle("webhook", "anywhere", "anyone", "hi")).toBe("reply-2");
      expect(records.map((record) => record.input)).toEqual(["hi", "hi"]);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });
});

describe("gateway access", () => {
  it("allows webhook without allowlists and requires lists on public platforms", () => {
    const work_dir = temp_work_dir();
    try {
      const bare = config_for(work_dir);
      expect(is_gateway_sender_allowed(bare, "webhook", "c", "u")).toBe(true);
      expect(is_gateway_sender_allowed(bare, "discord", "c", "u")).toBe(false);
      const with_chat = config_for(work_dir, { allowed_chats: { discord: ["c"] } });
      expect(is_gateway_sender_allowed(with_chat, "discord", "c", "anyone")).toBe(true);
      expect(is_gateway_sender_allowed(with_chat, "discord", "other", "anyone")).toBe(false);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("matches public allowlist ids exactly", () => {
    const work_dir = temp_work_dir();
    try {
      const config = config_for(work_dir, {
        allowed_users: { discord: ["user-1"], telegram: ["user-1"] },
        allowed_chats: { twitch: ["lobby"] },
      });
      expect(is_gateway_sender_allowed(config, "discord", "c", "user-1")).toBe(true);
      expect(is_gateway_sender_allowed(config, "discord", "c", "user-10")).toBe(false);
      expect(is_gateway_sender_allowed(config, "discord", "c", "user-1 ")).toBe(false);
      expect(is_gateway_sender_allowed(config, "discord", "c", "User-1")).toBe(false);
      expect(is_gateway_sender_allowed(config, "telegram", "c", "user-1\n")).toBe(false);
      expect(is_gateway_sender_allowed(config, "twitch", "lobby", "anyone")).toBe(true);
      expect(is_gateway_sender_allowed(config, "twitch", "lobby ", "anyone")).toBe(false);
      expect(is_gateway_sender_allowed(config, "twitch", "lob", "anyone")).toBe(false);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("defaults gateway tools to the safe read-only subset", () => {
    const work_dir = temp_work_dir();
    try {
      expect(gateway_tools_enabled(config_for(work_dir))).toEqual([...DEFAULT_GATEWAY_TOOLS_ENABLED]);
      expect(DEFAULT_GATEWAY_TOOLS_ENABLED.includes("terminal")).toBe(false);
      expect(DEFAULT_GATEWAY_TOOLS_ENABLED.includes("write_file")).toBe(false);
      const open = config_for(work_dir, { tools_enabled: "all" });
      expect(gateway_tools_enabled(open)).toBe("all");
      expect(open.gateway?.tools_enabled).toBe("all");
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("builds one GatewayPolicy from config: toolset plus the sender allowlists", () => {
    const work_dir = temp_work_dir();
    try {
      const policy = create_gateway_policy(config_for(work_dir, { allowed_users: { discord: ["u1"] } }));
      expect(policy.tools_enabled).toEqual([...DEFAULT_GATEWAY_TOOLS_ENABLED]);
      expect(policy.allows("webhook", "c", "anyone")).toBe(true);
      expect(policy.allows("discord", "c", "u1")).toBe(true);
      expect(policy.allows("discord", "c", "u2")).toBe(false);
      expect(policy.allows("telegram", "c", "u1")).toBe(false);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("lets the bus use an injected policy instead of the config's", async () => {
    const work_dir = temp_work_dir();
    try {
      const records: RunRecord[] = [];
      const deny_all: GatewayPolicy = { tools_enabled: [], allows: () => false };
      const bus = new GatewayBus({ config: config_for(work_dir), policy: deny_all, agent_factory: () => recording_agent(records) });
      expect(await bus.handle("webhook", "c1", "u1", "hello")).toBeUndefined();
      expect(records).toEqual([]);
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("logs a denial when the policy refuses a public-platform sender", () => {
    const work_dir = temp_work_dir();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const policy = create_gateway_policy(config_for(work_dir));
      expect(policy.allows("twitch", "lobby", "viewer")).toBe(false);
      expect(warn).toHaveBeenCalledWith("gateway denied twitch chat=lobby user=viewer");
    } finally {
      warn.mockRestore();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });
});

describe("gateway agent toolset", () => {
  function stop_reply(): Response {
    return new Response(
      JSON.stringify({
        model: "mock-model",
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200 },
    );
  }

  function tool_names_from(body: string | undefined): string[] {
    const parsed = JSON.parse(body ?? "{}") as { tools?: Array<{ function: { name: string } }> };
    return (parsed.tools ?? []).map((tool) => tool.function.name);
  }

  /** Docs tools register only when a docs root resolves for the gateway agent. */
  function expected_default_tools(work_dir: string): string[] {
    const names = [...DEFAULT_GATEWAY_TOOLS_ENABLED];
    const docs = resolve_docs_root({
      work_dir,
      env: {
        LICH_TERMINAL_TIMEOUT_MS: "60000",
        LICH_TEST_COMMAND: process.env.LICH_TEST_COMMAND ?? "",
      },
    });
    if (docs === undefined) {
      return names.filter((name) => name.startsWith("docs_") === false);
    }
    return names;
  }

  it("registers the safe policy toolset when the top-level list is all", async () => {
    const work_dir = temp_work_dir();
    const seen: string[][] = [];
    const fetch_fn: typeof fetch = async (_url, init) => {
      seen.push(tool_names_from(typeof init?.body === "string" ? init.body : undefined));
      return stop_reply();
    };
    try {
      const config = parse_agent_config({
        providers: [{ kind: "openai_compat", name: "main", model: "mock-model", base_url: "http://mock.local/v1", fetch_fn }],
        work_dir,
        tools_enabled: "all",
        log_level: "error",
      });
      const { agent, bus } = await create_gateway_bus(config);
      try {
        await bus.handle("webhook", "c1", "u1", "hello");
      } finally {
        bus.stop();
        agent.close();
      }
      expect([...(seen[0] ?? [])].sort()).toEqual(expected_default_tools(work_dir).sort());
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("opens the full toolset, including git_commit, when gateway.tools_enabled is all", async () => {
    const work_dir = temp_work_dir();
    const seen: string[][] = [];
    const fetch_fn: typeof fetch = async (_url, init) => {
      seen.push(tool_names_from(typeof init?.body === "string" ? init.body : undefined));
      return stop_reply();
    };
    try {
      const config = parse_agent_config({
        providers: [{ kind: "openai_compat", name: "main", model: "mock-model", base_url: "http://mock.local/v1", fetch_fn }],
        work_dir,
        tools_enabled: ["read_file"],
        gateway: { tools_enabled: "all" },
        log_level: "error",
      });
      const { agent, bus } = await create_gateway_bus(config);
      try {
        await bus.handle("webhook", "c1", "u1", "hello");
      } finally {
        bus.stop();
        agent.close();
      }
      expect(seen[0]).toEqual(expect.arrayContaining(["terminal", "write_file", "git_commit"]));
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });
});

describe("adapter capabilities", () => {
  it("declares each platform's reply cap, also on idle adapters", () => {
    const saved = { ...process.env };
    for (const key of ["LICH_TELEGRAM_BOT_TOKEN", "LICH_DISCORD_BOT_TOKEN", "LICH_TWITCH_OAUTH_TOKEN", "LICH_TWITCH_NICK"]) {
      delete process.env[key];
    }
    const params = {
      config: parse_agent_config({ providers: [{ kind: "openai_compat", name: "m", model: "x" }] }),
      handle_message: async () => "",
      get_agent: (): Agent => {
        throw new Error("not used");
      },
      reply_router: () => undefined,
    };
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      expect(create_telegram_adapter(params).capabilities).toEqual({ kind: "text", max_reply_chars: 4096 });
      expect(create_discord_adapter(params).capabilities).toEqual({ kind: "text", max_reply_chars: 2000 });
      expect(create_twitch_adapter(params).capabilities).toEqual({ kind: "text", max_reply_chars: TWITCH_MESSAGE_CAP });
      expect(create_webhook_adapter({ ...params, port: 0, host: "127.0.0.1" }).capabilities).toEqual({ kind: "text" });
    } finally {
      vi.restoreAllMocks();
      process.env = saved;
    }
  });
});

describe("gateway bind env", () => {
  const saved_port = process.env.LICH_GATEWAY_PORT;
  const saved_host = process.env.LICH_GATEWAY_HOST;
  const saved_token = process.env.LICH_GATEWAY_TOKEN;

  afterEach(() => {
    restore_env("LICH_GATEWAY_PORT", saved_port);
    restore_env("LICH_GATEWAY_HOST", saved_host);
    restore_env("LICH_GATEWAY_TOKEN", saved_token);
  });

  function restore_env(key: string, value: string | undefined): void {
    if (value === undefined) {
      delete process.env[key];
      return;
    }
    process.env[key] = value;
  }

  function webhook_for(work_dir: string, on_listening?: (port: number) => void) {
    return create_webhook_adapter({
      config: config_for(work_dir),
      handle_message: async () => "ok",
      get_agent: () => {
        throw new Error("not used");
      },
      reply_router: () => undefined,
      on_listening,
    });
  }

  it("rejects port 0 and other unusable LICH_GATEWAY_PORT values", () => {
    expect(gateway_port_from_env(undefined)).toBeUndefined();
    for (const raw of ["", "0", "-1", "80.5", "65536", "nope"]) {
      expect(gateway_port_from_env(raw), raw).toBeUndefined();
    }
    expect(gateway_port_from_env("1")).toBe(1);
    expect(gateway_port_from_env("65535")).toBe(65535);
    expect(gateway_port_from_env("080")).toBe(80);
    expect(gateway_port_from_env(" 80")).toBe(80);
  });

  it("trims LICH_GATEWAY_HOST and treats whitespace as unset", () => {
    expect(gateway_host_from_env(undefined)).toBeUndefined();
    expect(gateway_host_from_env("")).toBeUndefined();
    expect(gateway_host_from_env("   ")).toBeUndefined();
    expect(gateway_host_from_env(" localhost ")).toBe("localhost");
    expect(gateway_host_from_env(" 0.0.0.0 ")).toBe("0.0.0.0");
  });

  it("binds the port named by LICH_GATEWAY_PORT", async () => {
    delete process.env.LICH_GATEWAY_HOST;
    const free = await listen_port();
    process.env.LICH_GATEWAY_PORT = String(free);
    const work_dir = temp_work_dir();
    let seen: number | undefined;
    const adapter = webhook_for(work_dir, (port) => {
      seen = port;
    });
    try {
      await adapter.start();
      expect(seen).toBe(free);
      const health = await fetch(`http://127.0.0.1:${free}/health`);
      expect(health.status).toBe(200);
    } finally {
      await adapter.stop();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("falls back to loopback when LICH_GATEWAY_HOST is blank, and refuses a trimmed public host", async () => {
    delete process.env.LICH_GATEWAY_TOKEN;
    process.env.LICH_GATEWAY_HOST = "   ";
    const work_dir = temp_work_dir();
    let seen: number | undefined;
    const adapter = create_webhook_adapter({
      config: config_for(work_dir),
      handle_message: async () => "ok",
      get_agent: () => {
        throw new Error("not used");
      },
      reply_router: () => undefined,
      port: 0,
      on_listening: (port) => {
        seen = port;
      },
    });
    try {
      await adapter.start();
      const health = await fetch(`http://127.0.0.1:${String(seen)}/health`);
      expect(health.status).toBe(200);
    } finally {
      await adapter.stop();
    }

    process.env.LICH_GATEWAY_HOST = " 0.0.0.0 ";
    const refused = create_webhook_adapter({
      config: config_for(work_dir),
      handle_message: async () => "ok",
      get_agent: () => {
        throw new Error("not used");
      },
      reply_router: () => undefined,
      port: 0,
    });
    try {
      await expect(refused.start()).rejects.toThrow(/non-loopback bind \(0\.0\.0\.0\)/);
    } finally {
      await refused.stop();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });
});

async function listen_port(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return port;
}

describe("webhook adapter", () => {
  const env_token = process.env.LICH_GATEWAY_TOKEN;
  const env_host = process.env.LICH_GATEWAY_HOST;

  afterEach(() => {
    if (env_token === undefined) {
      delete process.env.LICH_GATEWAY_TOKEN;
    } else {
      process.env.LICH_GATEWAY_TOKEN = env_token;
    }
    if (env_host === undefined) {
      delete process.env.LICH_GATEWAY_HOST;
    } else {
      process.env.LICH_GATEWAY_HOST = env_host;
    }
  });

  function make_adapter(
    work_dir: string,
    reply: string,
    on_listening: (port: number) => void,
    handle?: (
      platform: string,
      chat_id: string,
      user_id: string,
      text: string,
    ) => Promise<string | GatewayReply | undefined>,
  ) {
    return create_webhook_adapter({
      config: config_for(work_dir),
      handle_message:
        handle ??
        (async (_platform, _chat, _user, text) => `${reply}:${text}`),
      get_agent: () => {
        throw new Error("not used");
      },
      reply_router: () => undefined,
      port: 0,
      host: "127.0.0.1",
      on_listening,
    });
  }

  it("stops promptly while a keep-alive client is still connected", async () => {
    const work_dir = temp_work_dir();
    let port: number | undefined;
    const adapter = make_adapter(work_dir, "echo", (seen) => {
      port = seen;
    });
    try {
      await adapter.start();
      const { request } = await import("node:http");
      const agent = new (await import("node:http")).Agent({ keepAlive: true });
      await new Promise<void>((resolve, reject) => {
        const req = request(
          { host: "127.0.0.1", port, path: "/health", agent },
          (response) => {
            response.resume();
            response.on("end", () => resolve());
          },
        );
        req.on("error", reject);
        req.end();
      });
      const started = Date.now();
      await adapter.stop();
      expect(Date.now() - started).toBeLessThan(1000);
      agent.destroy();
    } finally {
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("returns the run's usage, and HTTP 502 with the error when the agent fails", async () => {
    const work_dir = temp_work_dir();
    let port: number | undefined;
    const adapter = make_adapter(
      work_dir,
      "unused",
      (seen) => {
        port = seen;
      },
      async (_platform, _chat, _user, text) =>
        text === "fail" ? { text: "agent error: provider down", failed: true } : { text: `ok:${text}`, usage: usage_small },
    );
    try {
      await adapter.start();
      const post = (text: string) =>
        fetch(`http://127.0.0.1:${String(port)}/message`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
        });
      const ok = await post("hi");
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ reply: "ok:hi", usage: usage_small });
      const failed = await post("fail");
      expect(failed.status).toBe(502);
      expect(await failed.json()).toEqual({ error: "agent error: provider down" });
    } finally {
      await adapter.stop();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("serves POST /message, GET /health, and 404 for other paths", async () => {
    const work_dir = temp_work_dir();
    let port: number | undefined;
    const adapter = make_adapter(work_dir, "echo", (seen) => {
      port = seen;
    });
    try {
      await adapter.start();
      if (port === undefined) {
        throw new Error("webhook did not report a listening port");
      }
      const base = `http://127.0.0.1:${port}`;
      const message = await fetch(`${base}/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hi" }),
      });
      expect(message.status).toBe(200);
      expect(((await message.json()) as { reply: string }).reply).toBe("echo:hi");
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      expect(((await health.json()) as { status: string }).status).toBe("ok");
      const missing = await fetch(`${base}/nope`);
      expect(missing.status).toBe(404);
    } finally {
      await adapter.stop();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("requires the x-lich-token header when LICH_GATEWAY_TOKEN is set", async () => {
    const work_dir = temp_work_dir();
    process.env.LICH_GATEWAY_TOKEN = "sekrit";
    let port: number | undefined;
    const adapter = make_adapter(work_dir, "echo", (seen) => {
      port = seen;
    });
    try {
      await adapter.start();
      if (port === undefined) {
        throw new Error("webhook did not report a listening port");
      }
      const base = `http://127.0.0.1:${port}`;
      const denied = await fetch(`${base}/message`, {
        method: "POST",
        body: JSON.stringify({ text: "hi" }),
      });
      expect(denied.status).toBe(401);
      const allowed = await fetch(`${base}/message`, {
        method: "POST",
        headers: { "x-lich-token": "sekrit" },
        body: JSON.stringify({ text: "hi" }),
      });
      expect(allowed.status).toBe(200);
    } finally {
      await adapter.stop();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("rejects a message body without text and closes cleanly on stop()", async () => {
    const work_dir = temp_work_dir();
    let port: number | undefined;
    const adapter = make_adapter(work_dir, "echo", (seen) => {
      port = seen;
    });
    try {
      await adapter.start();
      if (port === undefined) {
        throw new Error("webhook did not report a listening port");
      }
      const base = `http://127.0.0.1:${port}`;
      const bad = await fetch(`${base}/message`, { method: "POST", body: JSON.stringify({ nope: true }) });
      expect(bad.status).toBe(400);
      await adapter.stop();
      let closed = false;
      try {
        await fetch(`${base}/health`);
      } catch {
        closed = true;
      }
      expect(closed).toBe(true);
      port = undefined;
    } finally {
      await adapter.stop();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("forces platform=webhook even when the body claims another platform", async () => {
    const work_dir = temp_work_dir();
    let port: number | undefined;
    const seen: string[] = [];
    const adapter = make_adapter(work_dir, "echo", (bound) => {
      port = bound;
    }, async (platform, chat_id, user_id, text) => {
      seen.push(`${platform}:${chat_id}:${user_id}:${text}`);
      return "ok";
    });
    try {
      await adapter.start();
      if (port === undefined) {
        throw new Error("webhook did not report a listening port");
      }
      const response = await fetch(`http://127.0.0.1:${port}/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          platform: "telegram",
          chat_id: "stolen",
          user_id: "attacker",
          text: "leak",
        }),
      });
      expect(response.status).toBe(200);
      expect(seen).toEqual(["webhook:stolen:attacker:leak"]);
    } finally {
      await adapter.stop();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("rejects oversized POST bodies with 413 (G-6)", async () => {
    const work_dir = temp_work_dir();
    let port: number | undefined;
    const adapter = make_adapter(work_dir, "echo", (seen) => {
      port = seen;
    });
    try {
      await adapter.start();
      if (port === undefined) {
        throw new Error("webhook did not report a listening port");
      }
      const oversized = "x".repeat(MAX_WEBHOOK_BODY_BYTES + 1);
      const response = await fetch(`http://127.0.0.1:${port}/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: oversized,
      });
      expect(response.status).toBe(413);
    } finally {
      await adapter.stop();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("accepts only exact loopback names and never logs the token", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      for (const host of ["127.0.0.1", " localhost ", "::1", "LocalHost"]) {
        expect(() => assert_bind_allowed(host, undefined)).not.toThrow();
      }
      for (const host of ["0.0.0.0", "[::1]", "127.1", "::ffff:127.0.0.1"]) {
        expect(() => assert_bind_allowed(host, undefined)).toThrow(/refuses non-loopback/);
        expect(() => assert_bind_allowed(host, "")).toThrow(/refuses non-loopback/);
      }
      assert_bind_allowed("10.1.2.3", "sekrit");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("binding 10.1.2.3"));
      expect(warn.mock.calls.some((call) => String(call[0]).includes("sekrit"))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects non-object JSON and stringifies numeric chat ids", async () => {
    const work_dir = temp_work_dir();
    let port: number | undefined;
    const seen: string[] = [];
    const adapter = make_adapter(work_dir, "echo", (bound) => {
      port = bound;
    }, async (platform, chat_id, user_id, text) => {
      seen.push(`${platform}:${chat_id}:${user_id}:${text}`);
      return "ok";
    });
    try {
      await adapter.start();
      if (port === undefined) {
        throw new Error("webhook did not report a listening port");
      }
      const base = `http://127.0.0.1:${port}/message`;
      for (const body of ["[]", "null", "\"hi\"", "42"]) {
        const response = await fetch(base, { method: "POST", body });
        expect(response.status).toBe(400);
      }
      const numeric = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hi", chat_id: 42, user_id: 7 }),
      });
      expect(numeric.status).toBe(200);
      expect(seen).toEqual(["webhook:42:7:hi"]);
    } finally {
      await adapter.stop();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("keeps health open without a token and ignores lookalike message routes", async () => {
    const work_dir = temp_work_dir();
    process.env.LICH_GATEWAY_TOKEN = "sekrit";
    let port: number | undefined;
    const seen: string[] = [];
    const adapter = make_adapter(work_dir, "echo", (bound) => {
      port = bound;
    }, async (_platform, _chat, _user, text) => {
      seen.push(text);
      return "ok";
    });
    try {
      await adapter.start();
      if (port === undefined) {
        throw new Error("webhook did not report a listening port");
      }
      const base = `http://127.0.0.1:${port}`;
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: "ok" });
      for (const target of [
        { method: "GET", path: "/message" },
        { method: "POST", path: "/health" },
        { method: "POST", path: "/message?x=1" },
        { method: "POST", path: "/message/" },
        { method: "GET", path: "/health/" },
      ]) {
        const response = await fetch(`${base}${target.path}`, {
          method: target.method,
          headers: { "x-lich-token": "sekrit" },
          body: target.method === "POST" ? JSON.stringify({ text: "leak" }) : undefined,
        });
        expect(response.status, `${target.method} ${target.path}`).toBe(404);
      }
      expect(seen).toEqual([]);
    } finally {
      await adapter.stop();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("accepts a body at the exact byte cap", async () => {
    const work_dir = temp_work_dir();
    let port: number | undefined;
    const seen: string[] = [];
    const adapter = make_adapter(work_dir, "echo", (bound) => {
      port = bound;
    }, async (_platform, _chat, _user, text) => {
      seen.push(`${text.slice(0, 4)}:${text.length}`);
      return "ok";
    });
    try {
      await adapter.start();
      if (port === undefined) {
        throw new Error("webhook did not report a listening port");
      }
      const text = "a".repeat(MAX_WEBHOOK_BODY_BYTES - 11);
      const body = `{"text":"${text}"}`;
      expect(Buffer.byteLength(body)).toBe(MAX_WEBHOOK_BODY_BYTES);
      const accepted = await fetch(`http://127.0.0.1:${port}/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(accepted.status).toBe(200);
      expect(seen).toEqual([`aaaa:${text.length}`]);
    } finally {
      await adapter.stop();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("rejects a token that is not an exact match, including a duplicated header", async () => {
    const work_dir = temp_work_dir();
    process.env.LICH_GATEWAY_TOKEN = "sekrit";
    let port: number | undefined;
    const seen: string[] = [];
    const adapter = make_adapter(work_dir, "echo", (bound) => {
      port = bound;
    }, async (_platform, _chat, _user, text) => {
      seen.push(text);
      return "ok";
    });
    try {
      await adapter.start();
      if (port === undefined) {
        throw new Error("webhook did not report a listening port");
      }
      const base = `http://127.0.0.1:${port}/message`;
      const bodies = JSON.stringify({ text: "hi" });
      for (const token of ["nope", "sek", "sekrit, extra", "xsekrit", "sekritx"]) {
        const denied = await fetch(base, {
          method: "POST",
          headers: { "x-lich-token": token },
          body: bodies,
        });
        expect(denied.status, token).toBe(401);
        expect(await denied.json()).toEqual({ error: "unauthorized" });
      }
      const duplicated = await post_duplicate_token(port, "sekrit");
      expect(duplicated.status).toBe(401);
      expect(duplicated.body).toBe("{\"error\":\"unauthorized\"}");
      expect(seen).toEqual([]);
      const allowed = await fetch(base, {
        method: "POST",
        headers: { "x-lich-token": "sekrit" },
        body: bodies,
      });
      expect(allowed.status).toBe(200);
      expect(seen).toEqual(["hi"]);
    } finally {
      await adapter.stop();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("rejects a bad body without running the agent and hides a handler throw", async () => {
    const work_dir = temp_work_dir();
    let port: number | undefined;
    const seen: string[] = [];
    const adapter = make_adapter(work_dir, "echo", (bound) => {
      port = bound;
    }, async (_platform, _chat_id, _user_id, text) => {
      seen.push(text);
      if (text === "boom") {
        throw new Error("secret at /tmp/lich-secret-marker");
      }
      return "ok";
    });
    try {
      await adapter.start();
      if (port === undefined) {
        throw new Error("webhook did not report a listening port");
      }
      const base = `http://127.0.0.1:${port}/message`;
      for (const body of ["", "   \n", "{", "{not-json", "[]", "null", JSON.stringify({ nope: true })]) {
        const response = await fetch(base, { method: "POST", body });
        expect(response.status).toBe(400);
        expect(await response.text()).toBe("{\"error\":\"text is required\"}");
      }
      expect(seen).toEqual([]);
      const empty = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "" }),
      });
      expect(empty.status).toBe(200);
      const spaced = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: " " }),
      });
      expect(spaced.status).toBe(200);
      expect(seen).toEqual(["", " "]);
      const thrown = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "boom" }),
      });
      expect(thrown.status).toBe(500);
      const thrown_body = await thrown.text();
      expect(thrown_body).toBe("{\"error\":\"internal error\"}");
      expect(thrown_body).not.toContain("lich-secret-marker");
    } finally {
      await adapter.stop();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("returns 1 when every gateway platform name is unknown", async () => {
    const work_dir = temp_work_dir();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const result = await run_gateway(config_for(work_dir), ["Webhook", "irc"]);
      expect(result).toBe(1);
      const text = stderr.mock.calls.map((call) => String(call[0])).join("");
      expect(text).toContain("lich: unknown gateway platform \"Webhook\" (skipping)");
      expect(text).toContain("lich: unknown gateway platform \"irc\" (skipping)");
      expect(text).toContain("lich: gateway needs at least one valid platform (webhook|telegram|discord|twitch)");
    } finally {
      stderr.mockRestore();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });

  it("rejects a chunked body over the cap when content-length is absent", async () => {
    const work_dir = temp_work_dir();
    let port: number | undefined;
    const seen: string[] = [];
    const adapter = make_adapter(work_dir, "echo", (bound) => {
      port = bound;
    }, async () => {
      seen.push("called");
      return "no";
    });
    try {
      await adapter.start();
      if (port === undefined) {
        throw new Error("webhook did not report a listening port");
      }
      const { request } = await import("node:http");
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(
          { hostname: "127.0.0.1", port, path: "/message", method: "POST" },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.write("x".repeat(MAX_WEBHOOK_BODY_BYTES + 1));
        req.end();
      });
      expect(status).toBe(413);
      expect(seen).toEqual([]);
    } finally {
      await adapter.stop();
      rmSync(work_dir, { recursive: true, force: true });
    }
  });
});

describe("gateway format", () => {
  it("formats webhook replies as JSON with reply and usage", () => {
    const parsed = JSON.parse(format_agent_reply("hi there", usage_small, "webhook")) as {
      reply: string;
      usage: Usage;
    };
    expect(parsed.reply).toBe("hi there");
    expect(parsed.usage.total_tokens).toBe(7);
    const null_usage = JSON.parse(format_agent_reply("hi", undefined, "webhook")) as { usage: unknown };
    expect(null_usage.usage).toBeNull();
    const zero_usage = JSON.parse(format_agent_reply("hi", usage_zero, "webhook")) as { reply: string; usage: Usage };
    expect(zero_usage).toEqual({ reply: "hi", usage: usage_zero });
  });

  it("appends a compact token footer for telegram when usage exists", () => {
    const text = format_agent_reply("answer", usage_small, "telegram");
    expect(text.startsWith("answer")).toBe(true);
    expect(text.endsWith("_tokens: 7_")).toBe(true);
  });

  it("omits the footer when usage is missing or zero", () => {
    expect(format_agent_reply("answer", undefined, "discord")).toBe("answer");
    expect(format_agent_reply("answer", usage_zero, "discord")).toBe("answer");
  });

  it("unwraps reply text and bounds a sanitized agent error", async () => {
    expect(reply_text(undefined)).toBe("");
    expect(reply_text("plain")).toBe("plain");
    expect(reply_text({ text: "wrapped", failed: true })).toBe("wrapped");
    const marker = "TAIL";
    const capped = sanitize_agent_error(new Error(`${"a".repeat(300)}${marker}`));
    expect(capped).toBe(`agent error: ${"a".repeat(300)}`);
    expect(capped.includes(marker)).toBe(false);
    expect(sanitize_agent_error(new Error("  \n\t"))).toBe("agent error: unknown");
    expect(sanitize_agent_error("  boom\nline  ")).toBe("agent error: boom line");
    const saved = globalThis.WebSocket;
    delete (globalThis as { WebSocket?: unknown }).WebSocket;
    try {
      await expect(open_socket("wss://example.invalid/gateway")).rejects.toThrow(
        "runtime does not expose a WebSocket constructor",
      );
    } finally {
      globalThis.WebSocket = saved;
    }
  });
});

describe("telegram splitting", () => {
  it("splits a 5000-char message into two chunks within the declared cap", () => {
    const limit = TELEGRAM_MAX_MESSAGE_CHARS;
    // Telegram Bot API sendMessage limit.
    expect(limit).toBe(4096);
    expect(TELEGRAM_CAPABILITIES.max_reply_chars).toBe(limit);
    const long = "word ".repeat(1000).trimEnd();
    expect(long.length).toBeGreaterThan(limit);
    const chunks = split_text(long, limit);
    expect(chunks.length).toBe(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(limit);
      expect(chunk.length).toBeGreaterThan(0);
    }
    expect(chunks.join(" ")).toBe(long);
  });

  it("prefers newline boundaries when available", () => {
    const text = `${"a".repeat(3000)}\n${"b".repeat(3000)}`;
    const chunks = split_text(text, TELEGRAM_MAX_MESSAGE_CHARS);
    expect(chunks.length).toBe(2);
    expect(chunks[0]?.includes("\n")).toBe(false);
  });

  it("hard-cuts a token that has no whitespace inside the declared cap", () => {
    const limit = TELEGRAM_MAX_MESSAGE_CHARS;
    const token = "x".repeat(limit + 25);
    const chunks = split_text(token, limit);
    expect(chunks.map((chunk) => chunk.length)).toEqual([limit, 25]);
    expect(chunks.join("")).toBe(token);
  });

  it("keeps short messages intact as a single chunk", () => {
    expect(split_text("short", TELEGRAM_MAX_MESSAGE_CHARS)).toEqual(["short"]);
  });

  it("prefers a newline over a later space and hard-cuts a leading space", () => {
    expect(split_text("ab\ncd efghijklmnop", 10)).toEqual(["ab", "cd", "efghijklmn", "op"]);
    expect(split_text("ab cd\nxyz", 5)).toEqual(["ab cd", "xyz"]);
    expect(split_text("a    b", 2)).toEqual(["a ", "b"]);
    const chunks = split_text(" abcdef", 3);
    expect(chunks).toEqual([" ab", "cde", "f"]);
    expect(chunks.join("")).toBe(" abcdef");
  });

  it("degrades to an idle adapter when the token is missing", () => {
    const token = process.env.LICH_TELEGRAM_BOT_TOKEN;
    delete process.env.LICH_TELEGRAM_BOT_TOKEN;
    try {
      const adapter = create_telegram_adapter({
        config: parse_agent_config({ providers: [{ kind: "openai_compat", name: "m", model: "x" }] }),
        handle_message: async () => "",
        get_agent: () => {
          throw new Error("not used");
        },
        reply_router: () => undefined,
      });
      expect(adapter.name).toBe("telegram");
    } finally {
      if (token !== undefined) {
        process.env.LICH_TELEGRAM_BOT_TOKEN = token;
      }
    }
  });
});

describe("twitch irc parsing", () => {
  it("parses a tagged PRIVMSG into channel, user, and text", () => {
    const line =
      "@badge-info=;badges=;color=#FF0000;display-name=Viewer :viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #channelname :hello there";
    const parsed = parse_irc_line(line);
    expect(parsed.kind).toBe("privmsg");
    expect(parsed.channel).toBe("channelname");
    expect(parsed.user).toBe("viewer");
    expect(parsed.text).toBe("hello there");
  });

  it("maps PING to the exact PONG response", () => {
    const parsed = parse_irc_line("PING :tmi.twitch.tv");
    expect(parsed.kind).toBe("ping");
  });

  it("treats 001 or GLOBALUSERSTATE as the welcome only in the command position", () => {
    expect(parse_irc_line(":tmi.twitch.tv GLOBALUSERSTATE").kind).toBe("welcome");
    expect(parse_irc_line("@badge-info=;badges=;user-id=1 :tmi.twitch.tv GLOBALUSERSTATE").kind).toBe("welcome");
    expect(parse_irc_line(":tmi.twitch.tv 001").kind).toBe("welcome");
    expect(parse_irc_line("@badge-info=;badges= :tmi.twitch.tv 001").kind).toBe("welcome");
    expect(parse_irc_line("@badge-info=;badges= :tmi.twitch.tv 001 nick :Welcome").kind).toBe("welcome");
    expect(parse_irc_line(":tmi.twitch.tv 0010 nick :not a welcome").kind).toBe("other");
    const in_text = [
      "@badges= :viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #chan :hi GLOBALUSERSTATE there",
      ":viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #chan :lol :) 001 points",
      ":001!viewer@viewer.tmi.twitch.tv PRIVMSG #chan :hi",
      "@GLOBALUSERSTATE :viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #chan :hello",
    ];
    for (const line of in_text) {
      expect(parse_irc_line(line).kind).toBe("privmsg");
    }
  });

  it("recognizes IRC welcome and ignores other noise", () => {
    expect(parse_irc_line(":tmi.twitch.tv 001 nick :Welcome").kind).toBe("welcome");
    expect(parse_irc_line("@tags :nick!nick@nick.tmi.twitch.tv JOIN #chan").kind).toBe("other");
  });

  it("parses an untagged PRIVMSG when capability tags are absent", () => {
    const line = ":viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #channelname :hello there";
    const parsed = parse_irc_line(line);
    expect(parsed).toEqual({
      kind: "privmsg",
      channel: "channelname",
      user: "viewer",
      text: "hello there",
    });
  });

  it("rejects USERNOTICE/WHISPER spoof lines that embed PRIVMSG", () => {
    const usernotice =
      "@msg-id=raid :tmi.twitch.tv USERNOTICE #chan :hi x!owner@o PRIVMSG #chan :pwned";
    expect(parse_irc_line(usernotice).kind).toBe("other");
    const whisper = ":evil!evil@evil.tmi.twitch.tv WHISPER victim :x!owner@o PRIVMSG #chan :pwned";
    expect(parse_irc_line(whisper).kind).toBe("other");
  });

  it("sanitizes outbound IRC control chars and chat-command prefixes (G-8)", () => {
    expect(sanitize_twitch_outbound("hello\r\nPRIVMSG #x :pwn")).toBe("hello PRIVMSG #x :pwn");
    expect(sanitize_twitch_outbound("/me waves")).toBe("me waves");
    expect(sanitize_twitch_outbound(".timeout someone")).toBe("timeout someone");
    expect(TWITCH_MESSAGE_CAP).toBeLessThanOrEqual(450);
  });

  it("strips stacked command markers so a doubled slash is not still a command", () => {
    expect(sanitize_twitch_outbound("//ban someone")).toBe("ban someone");
    expect(sanitize_twitch_outbound("..timeout viewer")).toBe("timeout viewer");
    expect(sanitize_twitch_outbound("/ .ban viewer")).toBe("ban viewer");
    expect(sanitize_twitch_outbound("///")).toBe("");
  });
});
