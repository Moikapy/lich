import { describe, expect, it } from "vitest";
import { AgentEmitter, type AgentEventBody } from "../src/agent/events.js";
import type { ChatFn } from "../src/context/compressor.js";
import {
  history_after_abort,
  history_after_run_error,
  note_partial_messages,
  partial_messages_of,
  reply_after_abort,
  run_conversation,
  tool_message_from_result,
  type LoopDeps,
  type LoopOutcome,
  type ToolRunner,
} from "../src/agent/loop.js";
import { ProviderError, type ChatResult, type Message, type ToolCall } from "../src/providers/types.js";
import { format_tool_result_content } from "../src/tools/guard.js";

function result(content: string, calls?: ToolCall[]): ChatResult {
  return {
    message: { role: "assistant", content, ...(calls === undefined ? {} : { tool_calls: calls }) },
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    finish_reason: calls === undefined ? "stop" : "tool_calls",
    model: "mock-model",
    provider_name: "mock",
  };
}

function make_chat_queue(results: ChatResult[]): ChatFn {
  return async () => {
    const next = results.shift();
    if (next === undefined) {
      throw new Error("chat queue exhausted");
    }
    return next;
  };
}

interface ToolCallRecord {
  name: string;
  args: Record<string, unknown>;
}

function make_tool_runner(output: string): { runner: ToolRunner; calls: ToolCallRecord[] } {
  const calls: ToolCallRecord[] = [];
  const runner: ToolRunner = {
    execute: async (name, args) => {
      calls.push({ name, args });
      return { ok: true, output };
    },
  };
  return { runner, calls };
}

function event_types(events: AgentEventBody[]): string[] {
  return events.map((event) => event.type);
}

const tool_call_t1: ToolCall = { id: "t1", name: "read_file", args: { path: "a.txt" } };

describe("run_conversation", () => {
  it("scenario A: tool turn then final answer, events in order", async () => {
    const emitter = new AgentEmitter();
    const events: AgentEventBody[] = [];
    emitter.on((event) => events.push(event));
    const chat = make_chat_queue([result("", [tool_call_t1]), result("all done")]);
    const { runner, calls } = make_tool_runner("file contents here");
    const deps: LoopDeps = { chat, tools: runner, definitions: () => [], emitter };
    const seed: Message[] = [{ role: "user", content: "read a.txt" }];

    const outcome = await run_conversation(deps, seed, { max_turns: 5 });

    expect(outcome.stopped_reason).toBe("final");
    expect(outcome.turns_used).toBe(2);
    expect(outcome.final?.content).toBe("all done");
    expect(calls).toEqual([{ name: "read_file", args: { path: "a.txt" } }]);

    const tool_message = outcome.messages.find((message) => message.role === "tool");
    expect(tool_message).toBeDefined();
    if (tool_message?.role === "tool") {
      expect(tool_message.tool_call_id).toBe("t1");
      expect(tool_message.name).toBe("read_file");
      expect(tool_message.content).toBe("file contents here");
      expect(tool_message.is_error).toBeUndefined();
    }
    expect(outcome.messages[0]?.role).toBe("user");
    expect(outcome.messages.at(-1)?.role).toBe("assistant");

    // Event order through final. Tool turns and the final path both emit turn_end (A-10).
    expect(event_types(events)).toEqual([
      "turn_start",
      "llm_start",
      "llm_end",
      "tool_call_start",
      "tool_call_end",
      "turn_end",
      "turn_start",
      "llm_start",
      "llm_end",
      "final",
      "turn_end",
    ]);
    expect(event_types(events).filter((type) => type === "turn_start")).toHaveLength(2);
    expect(event_types(events).filter((type) => type === "turn_end")).toHaveLength(2);
    const final_event = events.find((event) => event.type === "final");
    expect(final_event).toBeDefined();
    if (final_event?.type === "final") {
      expect(final_event.message.content).toBe("all done");
    }
    expect(outcome.messages).not.toBe(seed);
    expect(seed).toHaveLength(1);
  });

  it("scenario B: endless tool calls stop at max_turns with budget_exhausted", async () => {
    const emitter = new AgentEmitter();
    const events: AgentEventBody[] = [];
    emitter.on((event) => events.push(event));
    const chat: ChatFn = async () => result("", [{ id: "loop", name: "noop", args: {} }]);
    const { runner } = make_tool_runner("noop output");
    const deps: LoopDeps = { chat, tools: runner, definitions: () => [], emitter };

    const outcome = await run_conversation(deps, [{ role: "user", content: "go" }], { max_turns: 3 });

    expect(outcome.stopped_reason).toBe("budget");
    expect(outcome.turns_used).toBe(3);
    expect(outcome.final?.tool_calls).toHaveLength(1);
    expect(event_types(events).filter((type) => type === "turn_start")).toHaveLength(3);
    expect(event_types(events).filter((type) => type === "turn_end")).toHaveLength(3);
    expect(events.at(-2)?.type).toBe("budget_exhausted");
    expect(events.at(-1)?.type).toBe("turn_end");
  });

  it("does not run tools requested on the max_turns turn and closes them as not run", async () => {
    const emitter = new AgentEmitter();
    const events: AgentEventBody[] = [];
    emitter.on((event) => events.push(event));
    const chat: ChatFn = async () => result("", [{ id: "late", name: "noop", args: {} }]);
    const { runner, calls } = make_tool_runner("noop output");
    const deps: LoopDeps = { chat, tools: runner, definitions: () => [], emitter };

    const outcome = await run_conversation(deps, [{ role: "user", content: "go" }], { max_turns: 2 });

    expect(outcome.stopped_reason).toBe("budget");
    expect(calls).toHaveLength(1);
    expect(event_types(events).filter((type) => type === "tool_call_start")).toHaveLength(1);
    const skipped = events.filter((event) => event.type === "tool_call_end").at(-1);
    expect(skipped).toMatchObject({ type: "tool_call_end", turn: 2, cancelled: true, result: { error: "turn_budget_exhausted" } });
    const last = outcome.messages.at(-1);
    expect(last).toMatchObject({ role: "tool", tool_call_id: "late", is_error: true });
    expect(last?.content).toContain("turn_budget_exhausted");
  });

  it("does not run any tool when the only turn is the last one", async () => {
    const emitter = new AgentEmitter();
    const events: AgentEventBody[] = [];
    emitter.on((event) => events.push(event));
    const chat: ChatFn = async () =>
      result("", [
        { id: "c1", name: "write_file", args: { path: "a.txt" } },
        { id: "c2", name: "terminal", args: { command: "rm -rf ." } },
      ]);
    const { runner, calls } = make_tool_runner("should-not-run");
    const deps: LoopDeps = { chat, tools: runner, definitions: () => [], emitter };

    const outcome = await run_conversation(deps, [{ role: "user", content: "go" }], { max_turns: 1 });

    expect(outcome.stopped_reason).toBe("budget");
    expect(outcome.turns_used).toBe(1);
    expect(calls).toEqual([]);
    expect(event_types(events).filter((type) => type === "tool_call_start")).toEqual([]);
    const skipped = events.filter((event) => event.type === "tool_call_end");
    expect(skipped).toHaveLength(2);
    expect(skipped.every((event) => event.type === "tool_call_end" && event.cancelled === true)).toBe(true);
    expect(outcome.messages.filter((message) => message.role === "tool")).toHaveLength(2);
  });

  it("scenario C: abort signal stops the loop before the next LLM call", async () => {
    const controller = new AbortController();
    const emitter = new AgentEmitter();
    const events: AgentEventBody[] = [];
    emitter.on((event) => events.push(event));
    let chat_calls = 0;
    const chat: ChatFn = async () => {
      chat_calls += 1;
      controller.abort();
      return result("", [{ id: "t1", name: "read_file", args: { path: "a.txt" } }]);
    };
    const { runner, calls } = make_tool_runner("ok");
    const deps: LoopDeps = { chat, tools: runner, definitions: () => [], emitter };

    const outcome = await run_conversation(deps, [{ role: "user", content: "go" }], {
      max_turns: 5,
      signal: controller.signal,
    });

    expect(outcome.stopped_reason).toBe("aborted");
    expect(chat_calls).toBe(1);
    expect(calls).toHaveLength(0);
    expect(outcome.turns_used).toBe(1);
    const cancelled = outcome.messages.find((message) => message.role === "tool");
    expect(cancelled?.role).toBe("tool");
    if (cancelled?.role === "tool") {
      expect(cancelled.content).toContain("cancelled");
      expect(cancelled.is_error).toBe(true);
    }
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(event_types(events).filter((type) => type === "tool_call_end")).toHaveLength(1);
    expect(events.some((event) => event.type === "tool_call_end" && event.cancelled === true)).toBe(true);
  });

  it("returns aborted when chat throws after the signal aborts mid-call", async () => {
    const controller = new AbortController();
    const emitter = new AgentEmitter();
    const events: AgentEventBody[] = [];
    emitter.on((event) => events.push(event));
    const chat: ChatFn = async () => {
      controller.abort();
      const error = new Error("fetch aborted");
      error.name = "AbortError";
      throw error;
    };
    const { runner } = make_tool_runner("ok");
    const deps: LoopDeps = { chat, tools: runner, definitions: () => [], emitter };

    const outcome = await run_conversation(deps, [{ role: "user", content: "go" }], {
      max_turns: 3,
      signal: controller.signal,
    });

    expect(outcome.stopped_reason).toBe("aborted");
    expect(outcome.turns_used).toBe(0);
    expect(outcome.messages).toHaveLength(1);
    expect(events.some((event) => event.type === "error")).toBe(false);
  });

  it("skips remaining tool calls when the signal aborts between them", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const runner: ToolRunner = {
      execute: async (name) => {
        calls.push(name);
        controller.abort();
        return { ok: true, output: "done" };
      },
    };
    const chat = make_chat_queue([
      result("", [
        { id: "t1", name: "first", args: {} },
        { id: "t2", name: "second", args: {} },
      ]),
    ]);
    const deps: LoopDeps = {
      chat,
      tools: runner,
      definitions: () => [],
      tool_context: { work_dir: ".", env: {}, signal: controller.signal },
    };

    const outcome = await run_conversation(deps, [{ role: "user", content: "go" }], {
      max_turns: 3,
      signal: controller.signal,
    });

    expect(outcome.stopped_reason).toBe("aborted");
    expect(calls).toEqual(["first"]);
    const tool_messages = outcome.messages.filter((message) => message.role === "tool");
    expect(tool_messages).toHaveLength(2);
    expect(tool_messages[1]?.role).toBe("tool");
    if (tool_messages[1]?.role === "tool") {
      expect(tool_messages[1].content).toContain("cancelled");
      expect(tool_messages[1].tool_call_id).toBe("t2");
    }
  });

  it("emits cancelled tool_call_end for skipped tool calls so persistence stays paired", async () => {
    const controller = new AbortController();
    const emitter = new AgentEmitter();
    const events: AgentEventBody[] = [];
    emitter.on((event) => events.push(event));
    const runner: ToolRunner = {
      execute: async () => {
        controller.abort();
        return { ok: true, output: "done" };
      },
    };
    const chat = make_chat_queue([
      result("", [
        { id: "t1", name: "first", args: {} },
        { id: "t2", name: "second", args: {} },
      ]),
    ]);
    const deps: LoopDeps = {
      chat,
      tools: runner,
      definitions: () => [],
      emitter,
      tool_context: { work_dir: ".", env: {}, signal: controller.signal },
    };

    await run_conversation(deps, [{ role: "user", content: "go" }], {
      max_turns: 3,
      signal: controller.signal,
    });

    const ends = events.filter((event) => event.type === "tool_call_end");
    expect(ends).toHaveLength(2);
    expect(ends[0]).toMatchObject({ call: { id: "t1" }, result: { ok: true } });
    expect(ends[0] && "cancelled" in ends[0] ? ends[0].cancelled : undefined).toBeUndefined();
    expect(ends[1]).toMatchObject({ call: { id: "t2" }, cancelled: true, result: { error: "cancelled" } });
  });

  it("scenario D: compresses history when the context budget is exceeded", async () => {
    const emitter = new AgentEmitter();
    const events: AgentEventBody[] = [];
    emitter.on((event) => events.push(event));
    const pad = "x".repeat(400);
    const seed: Message[] = [
      { role: "user", content: pad },
      ...Array.from({ length: 10 }, (_unused, index) => ({ role: "user" as const, content: `note ${index} ${pad}` })),
    ];
    const chat: ChatFn = async (messages) => {
      const system_message = messages[0];
      if (system_message?.role === "system" && system_message.content.includes("compress")) {
        return {
          ...result("TERSE SUMMARY CONTENT"),
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
          finish_reason: "stop",
        };
      }
      return result("thinking again", [{ id: "t2", name: "noop", args: {} }]);
    };
    const { runner } = make_tool_runner("ok");
    const deps: LoopDeps = { chat, tools: runner, definitions: () => [], emitter };

    const outcome = await run_conversation(deps, seed, {
      max_turns: 5,
      context_budget_tokens: 100,
      compress_threshold: 0.8,
    });

    expect(outcome.stopped_reason).toBe("budget");
    expect(events.some((event) => event.type === "compress_start")).toBe(true);
    expect(events.some((event) => event.type === "compress_end")).toBe(true);
    const compress_usage = events.find((event) => event.type === "compress_end");
    expect(compress_usage?.type).toBe("compress_end");
    if (compress_usage?.type === "compress_end") {
      expect(compress_usage.usage?.total_tokens).toBe(50);
    }
    const summarizer_as_llm = events.find(
      (event) =>
        event.type === "llm_end" && event.result.message.content === "TERSE SUMMARY CONTENT",
    );
    expect(summarizer_as_llm).toBeUndefined();
    const summary_message = outcome.messages.find(
      (message) => message.role === "user" && message.content.includes("[context summary"),
    );
    expect(summary_message).toBeDefined();
    if (summary_message?.role === "user") {
      expect(summary_message.content).toContain("TERSE SUMMARY CONTENT");
    }
  });

  it("backs off when compression cannot get under the threshold", async () => {
    const pad = "y".repeat(2000);
    const seed: Message[] = Array.from({ length: 12 }, (_unused, index) => ({
      role: "user" as const,
      content: `keep-${index} ${pad}`,
    }));
    let compress_calls = 0;
    const chat: ChatFn = async (messages) => {
      const system_message = messages[0];
      if (system_message?.role === "system" && system_message.content.includes("compress")) {
        compress_calls += 1;
        return result("tiny");
      }
      return result("again", [{ id: `c${compress_calls}`, name: "noop", args: {} }]);
    };
    const deps: LoopDeps = {
      chat,
      tools: make_tool_runner("ok").runner,
      definitions: () => [],
    };

    await run_conversation(deps, seed, {
      max_turns: 4,
      context_budget_tokens: 50,
      compress_threshold: 0.5,
    });

    expect(compress_calls).toBe(1);
  });

  it("retries compression after backoff when the kept tail can still shrink", async () => {
    const huge = "y".repeat(2000);
    const small = "x".repeat(36);
    const seed: Message[] = [
      ...Array.from({ length: 4 }, (_unused, index) => ({
        role: "user" as const,
        content: `early-${index} ${huge}`,
      })),
      ...Array.from({ length: 8 }, (_unused, index) => ({
        role: "user" as const,
        content: `r${index} ${small}`,
      })),
    ];
    let compress_calls = 0;
    const chat: ChatFn = async (messages) => {
      const system_message = messages[0];
      if (system_message?.role === "system" && system_message.content.includes("compress")) {
        compress_calls += 1;
        // Long enough that summary + recent stays over budget while recent alone stays under.
        return result("t".repeat(80));
      }
      return result("again", [{ id: `c${compress_calls}`, name: "noop", args: {} }]);
    };
    const deps: LoopDeps = {
      chat,
      tools: make_tool_runner("ok").runner,
      definitions: () => [],
    };

    await run_conversation(deps, seed, {
      max_turns: 5,
      context_budget_tokens: 200,
      compress_threshold: 0.5,
    });

    // Fail on turn 1 (summary+recent still over, kept tail alone under), skip 2–4, retry on 5.
    expect(compress_calls).toBe(2);
  });

  it("keeps older turns when compression returns a blank summary", async () => {
    const pad = "y".repeat(2000);
    const seed: Message[] = Array.from({ length: 12 }, (_unused, index) => ({
      role: "user" as const,
      content: `keep-${index} ${pad}`,
    }));
    const chat: ChatFn = async (messages) => {
      const system_message = messages[0];
      if (system_message?.role === "system" && system_message.content.includes("compress")) {
        return result(" \n");
      }
      return result("done");
    };
    const deps: LoopDeps = {
      chat,
      tools: make_tool_runner("ok").runner,
      definitions: () => [],
    };

    const outcome = await run_conversation(deps, seed, {
      max_turns: 1,
      context_budget_tokens: 50,
      compress_threshold: 0.5,
    });

    expect(outcome.stopped_reason).toBe("final");
    expect(outcome.messages.some((message) => message.role === "user" && message.content.startsWith("keep-0"))).toBe(
      true,
    );
    expect(
      outcome.messages.some((message) => message.role === "user" && message.content.includes("[context summary")),
    ).toBe(false);
  });

  it("backs off after a blank summary instead of retrying every turn", async () => {
    const pad = "y".repeat(2000);
    const seed: Message[] = Array.from({ length: 12 }, (_unused, index) => ({
      role: "user" as const,
      content: `keep-${index} ${pad}`,
    }));
    let compress_calls = 0;
    const chat: ChatFn = async (messages) => {
      const system_message = messages[0];
      if (system_message?.role === "system" && system_message.content.includes("compress")) {
        compress_calls += 1;
        return result(" \n");
      }
      return result("again", [{ id: `c${compress_calls}`, name: "noop", args: {} }]);
    };
    const deps: LoopDeps = {
      chat,
      tools: make_tool_runner("ok").runner,
      definitions: () => [],
    };

    const outcome = await run_conversation(deps, seed, {
      max_turns: 4,
      context_budget_tokens: 50,
      compress_threshold: 0.5,
    });

    expect(compress_calls).toBe(1);
    expect(outcome.stopped_reason).toBe("budget");
    expect(outcome.messages.some((message) => message.role === "user" && message.content.startsWith("keep-0"))).toBe(
      true,
    );
  });

  it("backs off after a failed compression instead of retrying every turn", async () => {
    const pad = "y".repeat(2000);
    const seed: Message[] = Array.from({ length: 12 }, (_unused, index) => ({
      role: "user" as const,
      content: `keep-${index} ${pad}`,
    }));
    const emitter = new AgentEmitter();
    const events: AgentEventBody[] = [];
    emitter.on((event) => events.push(event));
    let compress_calls = 0;
    const chat: ChatFn = async (messages) => {
      const system_message = messages[0];
      if (system_message?.role === "system" && system_message.content.includes("compress")) {
        compress_calls += 1;
        throw new Error("summarizer down");
      }
      return result("again", [{ id: `c${compress_calls}`, name: "noop", args: {} }]);
    };
    const deps: LoopDeps = {
      chat,
      tools: make_tool_runner("ok").runner,
      definitions: () => [],
      emitter,
    };

    const outcome = await run_conversation(deps, seed, {
      max_turns: 4,
      context_budget_tokens: 50,
      compress_threshold: 0.5,
    });

    expect(compress_calls).toBe(1);
    expect(outcome.stopped_reason).toBe("budget");
    expect(outcome.messages.some((message) => message.role === "user" && message.content.includes("[context summary"))).toBe(
      false,
    );
    const compress_ends = events.filter((event) => event.type === "compress_end");
    expect(compress_ends).toHaveLength(1);
    expect(compress_ends[0]).toMatchObject({ type: "compress_end", summary_chars: 0 });
  });

  it("does not compress an over-budget history that still fits the recent window", async () => {
    const pad = "z".repeat(2000);
    const seed: Message[] = Array.from({ length: 8 }, (_unused, index) => ({
      role: "user" as const,
      content: `recent-${index} ${pad}`,
    }));
    const emitter = new AgentEmitter();
    const events: AgentEventBody[] = [];
    emitter.on((event) => events.push(event));
    let compress_calls = 0;
    const chat: ChatFn = async (messages) => {
      const system_message = messages[0];
      if (system_message?.role === "system" && system_message.content.includes("compress")) {
        compress_calls += 1;
        return result("should-not-run");
      }
      return result("ok");
    };
    const deps: LoopDeps = {
      chat,
      tools: make_tool_runner("ok").runner,
      definitions: () => [],
      emitter,
    };

    const outcome = await run_conversation(deps, seed, {
      max_turns: 1,
      context_budget_tokens: 50,
      compress_threshold: 0.5,
    });

    expect(outcome.stopped_reason).toBe("final");
    expect(compress_calls).toBe(0);
    expect(events.some((event) => event.type === "compress_start" || event.type === "compress_end")).toBe(false);
  });

  it("backs off after a short over-budget history so later turns still skip compression", async () => {
    const pad = "z".repeat(2000);
    const seed: Message[] = Array.from({ length: 8 }, (_unused, index) => ({
      role: "user" as const,
      content: `recent-${index} ${pad}`,
    }));
    const emitter = new AgentEmitter();
    const events: AgentEventBody[] = [];
    emitter.on((event) => events.push(event));
    let compress_calls = 0;
    let chat_calls = 0;
    const chat: ChatFn = async (messages) => {
      const system_message = messages[0];
      if (system_message?.role === "system" && system_message.content.includes("compress")) {
        compress_calls += 1;
        return result("should-not-run");
      }
      chat_calls += 1;
      return result("again", [{ id: `c${chat_calls}`, name: "noop", args: {} }]);
    };
    const deps: LoopDeps = {
      chat,
      tools: make_tool_runner("ok").runner,
      definitions: () => [],
      emitter,
    };

    await run_conversation(deps, seed, {
      max_turns: 4,
      context_budget_tokens: 50,
      compress_threshold: 0.5,
    });

    expect(chat_calls).toBe(4);
    expect(compress_calls).toBe(0);
    expect(events.some((event) => event.type === "compress_start" || event.type === "compress_end")).toBe(false);
  });

  it("seeds system prompt only when missing, replaces when different", async () => {
    const seen: Message[][] = [];
    const chat: ChatFn = async (messages) => {
      seen.push([...messages]);
      return result("done");
    };
    const deps: LoopDeps = { chat, tools: make_tool_runner("ok").runner, definitions: () => [] };

    await run_conversation(deps, [{ role: "user", content: "hi" }], { max_turns: 2, system_prompt: "be terse" });
    await run_conversation(
      deps,
      [{ role: "system", content: "old rules" }, { role: "user", content: "hi" }],
      { max_turns: 2, system_prompt: "new rules" },
    );
    await run_conversation(
      deps,
      [{ role: "system", content: "keep me" }, { role: "user", content: "hi" }],
      { max_turns: 2, system_prompt: "keep me" },
    );

    expect(seen[0]?.[0]?.content).toBe("be terse");
    expect(seen[1]?.[0]?.content).toBe("new rules");
    expect(seen[2]?.[0]?.content).toBe("keep me");
    expect(seen[0]).toHaveLength(2);
    expect(seen[1]).toHaveLength(2);
  });

  it("replaces a mid-history system prompt in place and omits one when unset", async () => {
    const seen: Array<Array<{ role: string; content: string }>> = [];
    const chat: ChatFn = async (messages) => {
      seen.push(messages.map((message) => ({ role: message.role, content: message.content })));
      return result("done");
    };
    const deps: LoopDeps = { chat, tools: make_tool_runner("ok").runner, definitions: () => [] };
    const history: Message[] = [
      { role: "user", content: "earlier" },
      { role: "system", content: "old rules" },
      { role: "user", content: "hi" },
    ];

    await run_conversation(deps, history, { max_turns: 1, system_prompt: "new rules" });
    await run_conversation(deps, history, { max_turns: 1, system_prompt: "old rules" });
    await run_conversation(deps, [{ role: "user", content: "hi" }], { max_turns: 1 });

    expect(seen[0]).toEqual([
      { role: "user", content: "earlier" },
      { role: "system", content: "new rules" },
      { role: "user", content: "hi" },
    ]);
    expect(seen[1]).toEqual([
      { role: "user", content: "earlier" },
      { role: "system", content: "old rules" },
      { role: "user", content: "hi" },
    ]);
    expect(seen[2]).toEqual([{ role: "user", content: "hi" }]);
    expect(history[1]).toEqual({ role: "system", content: "old rules" });
  });

  it("wraps failing tool results in is_error tool messages", async () => {
    const runner: ToolRunner = {
      execute: async () => ({ ok: false, output: "partial", error: "boom" }),
    };
    const chat = make_chat_queue([
      result("", [{ id: "t9", name: "shell", args: {} }]),
      result("recovered"),
    ]);
    const deps: LoopDeps = { chat, tools: runner, definitions: () => [] };

    const outcome = await run_conversation(deps, [{ role: "user", content: "try" }], { max_turns: 3 });

    const tool_message = outcome.messages.find((message) => message.role === "tool");
    expect(tool_message).toBeDefined();
    if (tool_message?.role === "tool") {
      expect(tool_message.is_error).toBe(true);
      const parsed = JSON.parse(tool_message.content) as { ok: boolean; output: string; error: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.output).toBe("partial");
      expect(parsed.error).toBe("boom");
    }
    expect(outcome.stopped_reason).toBe("final");
  });

  it("keeps a failed tool's raw output when the result has no error string", async () => {
    const runner: ToolRunner = {
      execute: async () => ({ ok: false, output: "partial text" }),
    };
    const chat = make_chat_queue([
      result("", [{ id: "t8", name: "shell", args: {} }]),
      result("recovered"),
    ]);
    const deps: LoopDeps = { chat, tools: runner, definitions: () => [] };

    const outcome = await run_conversation(deps, [{ role: "user", content: "try" }], { max_turns: 3 });

    const tool_message = outcome.messages.find((message) => message.role === "tool");
    expect(tool_message).toBeDefined();
    if (tool_message?.role === "tool") {
      expect(tool_message.content).toBe("partial text");
      expect(tool_message.is_error).toBe(true);
    }
    expect(format_tool_result_content({ ok: true, output: "plain" })).toBe("plain");
    expect(format_tool_result_content({ ok: false, output: "raw failure" })).toBe("raw failure");
    expect(tool_message_from_result(
      { id: "t1", name: "shell", args: {} },
      { ok: false, output: "raw failure" },
    ).is_error).toBe(true);
  });

  it("does not report a successful result as failed when it carries an error text", async () => {
    const call = { id: "t1", name: "plugin_tool", args: {} };
    const empty = tool_message_from_result(call, { ok: true, output: "kept", error: "" });
    expect(empty.content).toBe("kept");
    expect(empty.is_error).toBeUndefined();
    const noted = tool_message_from_result(call, { ok: true, output: "kept", error: "note" });
    expect(JSON.parse(noted.content)).toEqual({ ok: true, output: "kept", error: "note" });
    expect(noted.is_error).toBeUndefined();
    const failed = tool_message_from_result(call, { ok: false, output: "partial", error: "bad" });
    expect(JSON.parse(failed.content)).toEqual({ ok: false, output: "partial", error: "bad" });
    expect(failed.is_error).toBe(true);
  });

  it("does not consume extra turns for tool execution", async () => {
    const emitter = new AgentEmitter();
    const events: AgentEventBody[] = [];
    emitter.on((event) => events.push(event));
    const chat = make_chat_queue([
      result("", [{ id: "t1", name: "read_file", args: { path: "a.txt" } }]),
      result("ok"),
    ]);
    const { runner, calls } = make_tool_runner("data");
    const deps: LoopDeps = { chat, tools: runner, definitions: () => [], emitter };

    const outcome = await run_conversation(deps, [{ role: "user", content: "go" }], { max_turns: 2 });

    expect(outcome.stopped_reason).toBe("final");
    expect(outcome.turns_used).toBe(2);
    expect(calls).toHaveLength(1);
    expect(event_types(events).filter((type) => type === "tool_call_end")).toHaveLength(1);
  });

  it("rethrows provider errors from chat", async () => {
    const emitter = new AgentEmitter();
    const events: AgentEventBody[] = [];
    emitter.on((event) => events.push(event));
    const chat: ChatFn = async () => {
      throw new Error("provider exploded");
    };
    const deps: LoopDeps = { chat, tools: make_tool_runner("ok").runner, definitions: () => [], emitter };

    await expect(
      run_conversation(deps, [{ role: "user", content: "go" }], { max_turns: 2 }),
    ).rejects.toThrow("provider exploded");
    expect(events.some((event) => event.type === "error")).toBe(true);
  });

  it("keeps a private copy of finished turns and does not stringify it onto the error", () => {
    const source: Message[] = [
      { role: "user", content: "secret-prompt" },
      { role: "assistant", content: "kept" },
      { role: "user", content: "unanswered" },
    ];
    const error = new Error("provider exploded");
    expect(note_partial_messages(error, source)).toBe(error);
    source[0] = { role: "user", content: "mutated" };
    source.push({ role: "user", content: "extra" });
    expect(partial_messages_of(error)).toEqual([
      { role: "user", content: "secret-prompt" },
      { role: "assistant", content: "kept" },
      { role: "user", content: "unanswered" },
    ]);
    expect(JSON.stringify(error).includes("secret-prompt")).toBe(false);
    expect(Object.keys(error).includes("lich_partial_messages")).toBe(false);
    expect(history_after_run_error(error)).toEqual([
      { role: "user", content: "secret-prompt" },
      { role: "assistant", content: "kept" },
    ]);

    const copied = new Error("copied");
    Object.defineProperty(copied, "lich_partial_messages", {
      value: [{ role: "assistant", content: "from-key" }],
    });
    expect(history_after_run_error(copied)).toEqual([{ role: "assistant", content: "from-key" }]);

    const early = new Error("early");
    note_partial_messages(early, [{ role: "user", content: "go" }]);
    expect(partial_messages_of(early)).toHaveLength(1);
    expect(history_after_run_error(early)).toBeUndefined();
    expect(note_partial_messages("boom", source)).toBe("boom");
    expect(partial_messages_of("boom")).toBeUndefined();
    expect(history_after_run_error(null)).toBeUndefined();
  });

  it("attaches completed tool turns when a later chat throws", async () => {
    const state = { calls: 0 };
    const chat: ChatFn = async () => {
      state.calls += 1;
      if (state.calls === 1) {
        return result("", [{ id: "t1", name: "read_file", args: { path: "a.txt" } }]);
      }
      throw new Error("provider exploded");
    };
    const { runner } = make_tool_runner("file-body");
    const deps: LoopDeps = { chat, tools: runner, definitions: () => [] };

    let caught: unknown;
    try {
      await run_conversation(deps, [{ role: "user", content: "go" }], { max_turns: 3 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("provider exploded");
    const partial = partial_messages_of(caught);
    expect(partial?.some((message) => message.role === "assistant")).toBe(true);
    expect(partial?.some((message) => message.role === "tool" && message.content.includes("file-body"))).toBe(true);
    const kept = history_after_run_error(caught);
    expect(kept?.some((message) => message.role === "tool" && message.content.includes("file-body"))).toBe(true);
    expect(kept?.at(-1)?.role).not.toBe("user");
  });

  it("drops every trailing user on abort and returns only the reply this run wrote", () => {
    const earlier: Message = { role: "assistant", content: "old" };
    const fresh: Message = { role: "assistant", content: "new" };
    const pending: Message[] = [
      { role: "user", content: "first" },
      earlier,
      { role: "user", content: "second" },
      fresh,
      { role: "user", content: "unanswered" },
      { role: "user", content: "also unanswered" },
    ];
    expect(history_after_abort(pending)).toEqual([
      { role: "user", content: "first" },
      earlier,
      { role: "user", content: "second" },
      fresh,
    ]);
    const aborted = (messages: Message[], final: Message | undefined): LoopOutcome => ({
      messages,
      final: final?.role === "assistant" ? final : undefined,
      result: undefined,
      turns_used: 1,
      stopped_reason: "aborted",
    });
    expect(reply_after_abort(aborted(pending, earlier))).toBeUndefined();
    expect(reply_after_abort(aborted(pending, fresh))).toBeUndefined();
    const settled: Message[] = [{ role: "user", content: "go" }, fresh];
    expect(reply_after_abort(aborted(settled, fresh))).toBe(fresh);
    const clone: Message = { role: "assistant", content: "new" };
    expect(reply_after_abort(aborted(settled, clone))).toBeUndefined();
    expect(reply_after_abort(aborted(settled, undefined))).toBeUndefined();
  });

  it("drops a failed first turn that never reached an assistant", async () => {
    const chat: ChatFn = async () => {
      throw new Error("provider exploded");
    };
    const deps: LoopDeps = { chat, tools: make_tool_runner("ok").runner, definitions: () => [] };
    let caught: unknown;
    try {
      await run_conversation(deps, [{ role: "user", content: "go" }], { max_turns: 2 });
    } catch (error) {
      caught = error;
    }
    expect(history_after_run_error(caught)).toBeUndefined();
  });

  it("emits only kind and message when chat throws ProviderError", async () => {
    const emitter = new AgentEmitter();
    const events: AgentEventBody[] = [];
    emitter.on((event) => events.push(event));
    const cause: { self?: unknown } = {};
    cause.self = cause;
    const chat: ChatFn = async () => {
      throw new ProviderError({
        kind: "auth",
        provider_name: "mock",
        message: "bad key",
        status: 401,
        cause,
      });
    };
    const deps: LoopDeps = { chat, tools: make_tool_runner("ok").runner, definitions: () => [], emitter };

    await expect(
      run_conversation(deps, [{ role: "user", content: "go" }], { max_turns: 2 }),
    ).rejects.toThrow("bad key");

    const error_event = events.find((event) => event.type === "error");
    expect(error_event).toEqual({ type: "error", error: { kind: "auth", message: "bad key" } });
    expect(JSON.stringify(error_event)).toBe(
      '{"type":"error","error":{"kind":"auth","message":"bad key"}}',
    );
  });
});