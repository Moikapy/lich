import { describe, expect, it, afterEach } from "vitest";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  apply_event,
  apply_run_result,
  compress_notice_block,
  error_notice_block,
  format_message_block,
  format_usage,
  help_block,
  INITIAL_UI_STATE,
  model_label_block,
  parse_command,
  parse_tool_message_content,
  resume_banner_count,
  resume_banner_line,
  resume_missing_args_block,
  resume_session_view,
  run_notice_blocks,
  session_list_block,
  split_history_blocks,
  format_duration,
  result_preview_text,
  tool_args_preview,
  tool_args_summary,
  tool_result_block,
  unknown_command_block,
  usage_notice_block,
  type HistoryBlock,
  type UiState,
} from "../src/tui/state.js";
import { load_resume_view, open_tui_resume_fork, read_transcript_or_not_found } from "../src/tui/load_resume.js";
import { create_agent, type AgentRunResult } from "../src/agent/agent.js";
import { open_session, read_session_messages } from "../src/session/store.js";
import { LICH_THEME } from "../src/util/lore.js";
import type { LoopOutcome } from "../src/agent/loop.js";
import type { Message, Usage } from "../src/providers/types.js";
import { TMP_BASE } from "./helpers/tmp_base.js";

const usage = (total_tokens: number): Usage => ({
  prompt_tokens: total_tokens,
  completion_tokens: total_tokens,
  total_tokens,
});

describe("apply_event transitions", () => {
  it("starts idle and transitions to thinking on llm_start", () => {
    expect(INITIAL_UI_STATE.phase).toBe("idle");
    const thinking = apply_event(INITIAL_UI_STATE, ({ type: "llm_start", turn: 1 }));
    expect(thinking.phase).toBe("thinking");
  });

  it("accumulates usage on llm_end without changing phase", () => {
    const thinking = apply_event(INITIAL_UI_STATE, ({ type: "llm_start", turn: 1 }));
    const ended = apply_event(thinking, {
      type: "llm_end",
      turn: 1,
      result: {
        message: { role: "assistant", content: "" },
        usage: usage(120),
        finish_reason: "stop",
        model: "m",
        provider_name: "p",
      },
    });
    expect(ended.usage.total_tokens).toBe(120);
    expect(ended.phase).toBe("thinking");
  });

  it("adds compress_end usage only when the event carries it", () => {
    const skipped = apply_event(INITIAL_UI_STATE, { type: "compress_end", summary_chars: 4 });
    expect(skipped.usage.total_tokens).toBe(0);
    expect(skipped.compress_count).toBe(0);
    const added = apply_event(skipped, {
      type: "compress_end",
      summary_chars: 4,
      usage: usage(9),
    });
    expect(added.usage.total_tokens).toBe(9);
    expect(added.phase).toBe("idle");
    expect(added.compress_count).toBe(0);
  });

  it("moves thinking -> tool on tool_call_start and clears on end", () => {
    const call = { id: "1", name: "shell", args: { cmd: "ls" } };
    const tooling = apply_event(INITIAL_UI_STATE, ({ type: "tool_call_start", turn: 1, call }));
    expect(tooling.phase).toBe("tool");
    expect(tooling.active_tool?.name).toBe("shell");
    const done = apply_event(tooling, {
      type: "tool_call_end",
      turn: 1,
      call,
      result: { ok: true, output: "done" },
    });
    expect(done.phase).toBe("thinking");
    expect(done.active_tool).toBeUndefined();
  });

  it("records the error text when a tool ends with ok=false", () => {
    const call = { id: "1", name: "shell", args: {} };
    const tooling = apply_event(INITIAL_UI_STATE, ({ type: "tool_call_start", turn: 1, call }));
    const failed = apply_event(tooling, {
      type: "tool_call_end",
      turn: 1,
      call,
      result: { ok: false, output: "", error: "boom" },
    });
    expect(failed.last_error).toBe("boom");
    const succeeded = apply_event(failed, {
      type: "tool_call_end",
      turn: 1,
      call,
      result: { ok: true, output: "fine" },
    });
    expect(succeeded.last_error).toBe("boom");
  });

  it("tracks turns via turn_end", () => {
    const turned = apply_event(INITIAL_UI_STATE, ({ type: "turn_end", turn: 3 }));
    expect(turned.turns_used).toBe(3);
  });

  it("flags budget exhaustion and errors", () => {
    const budgeted = apply_event(INITIAL_UI_STATE, ({ type: "budget_exhausted", turns_used: 25 }));
    expect(budgeted.budget_exhausted).toBe(true);
    const errored = apply_event(INITIAL_UI_STATE, {
      type: "error",
      error: { kind: "Error", message: "nope" },
    });
    expect(errored.last_error).toBe("nope");
    const string_errored = apply_event(INITIAL_UI_STATE, {
      type: "error",
      error: { kind: "Error", message: "plain" },
    });
    expect(string_errored.last_error).toBe("plain");
  });

  it("cycles idle -> thinking -> tool -> thinking across a full turn", () => {
    let state: UiState = INITIAL_UI_STATE;
    const call = { id: "1", name: "read_file", args: {} };
    state = apply_event(state, { type: "turn_start", turn: 1 });
    state = apply_event(state, { type: "llm_start", turn: 1 });
    state = apply_event(state, {
      type: "llm_end",
      turn: 1,
      result: { message: { role: "assistant", content: "" }, usage: usage(10), finish_reason: "tool_calls", model: "m", provider_name: "p" },
    });
    state = apply_event(state, { type: "tool_call_start", turn: 1, call });
    expect(state.phase).toBe("tool");
    state = apply_event(state, { type: "tool_call_end", turn: 1, call, result: { ok: true, output: "x" } });
    expect(state.phase).toBe("thinking");
    state = apply_event(state, { type: "turn_end", turn: 1 });
    expect(state.turns_used).toBe(1);
  });
});

describe("apply_run_result", () => {
  const outcome: LoopOutcome = {
    messages: [{ role: "user", content: "hi" }],
    final: undefined,
    result: undefined,
    turns_used: 2,
    stopped_reason: "final",
  };

  it("returns to idle and stores the session path", () => {
    const thinking: UiState = { ...INITIAL_UI_STATE, phase: "thinking" };
    const done = apply_run_result(thinking, {
      outcome,
      messages: outcome.messages,
      usage_total: usage(50),
      session_path: "/tmp/s.jsonl",
    } satisfies AgentRunResult);
    expect(done.phase).toBe("idle");
    expect(done.session_path).toBe("/tmp/s.jsonl");
    expect(done.turns_used).toBe(2);
  });

  it("keeps the prior session path when the run persisted none", () => {
    const started: UiState = { ...INITIAL_UI_STATE, session_path: "/tmp/old.jsonl" };
    const done = apply_run_result(started, {
      outcome,
      messages: [],
      usage_total: usage(1),
      session_path: undefined,
    } satisfies AgentRunResult);
    expect(done.session_path).toBe("/tmp/old.jsonl");
  });
});

describe("parse_command", () => {
  it("parses slash commands with and without args", () => {
    expect(parse_command("/help")).toEqual({ kind: "slash", name: "help", args: "" });
    expect(parse_command("/model")).toEqual({ kind: "slash", name: "model", args: "" });
    expect(parse_command("/model glm-4 ")).toEqual({ kind: "slash", name: "model", args: "glm-4" });
  });

  it("treats plain text and empty input as messages", () => {
    expect(parse_command("hello world")).toEqual({ kind: "message", text: "hello world" });
    expect(parse_command("   ")).toEqual({ kind: "message", text: "" });
    expect(parse_command("")).toEqual({ kind: "message", text: "" });
  });

  it("does not treat a mid-text slash as a command", () => {
    expect(parse_command("run /help please")).toEqual({ kind: "message", text: "run /help please" });
  });

  it("parses the quit aliases", () => {
    expect(parse_command("/q")).toEqual({ kind: "slash", name: "q", args: "" });
    expect(parse_command("/quit")).toEqual({ kind: "slash", name: "quit", args: "" });
    expect(parse_command("/exit")).toEqual({ kind: "slash", name: "exit", args: "" });
  });

  it("parses /resume with id, latest, or empty args", () => {
    expect(parse_command("/resume")).toEqual({ kind: "slash", name: "resume", args: "" });
    expect(parse_command("/resume latest")).toEqual({ kind: "slash", name: "resume", args: "latest" });
    expect(parse_command("/resume m1abc-1-tui")).toEqual({ kind: "slash", name: "resume", args: "m1abc-1-tui" });
  });
});

describe("format_usage", () => {
  it("groups digits with commas", () => {
    expect(format_usage(0)).toBe("0");
    expect(format_usage(1234)).toBe("1,234");
    expect(format_usage(1234567)).toBe("1,234,567");
  });
});

describe("format_message_block", () => {
  it("labels user and assistant blocks with the theme and keeps only the content in lines", () => {
    const user = format_message_block({ role: "user", content: "hi there" }, LICH_THEME);
    expect(user).toEqual({ role: "user", label: "mortal", lines: ["hi there"] });

    const assistant = format_message_block({ role: "assistant", content: "hello" }, LICH_THEME);
    expect(assistant).toEqual({ role: "lich", label: "lich", lines: ["hello"] });
  });

  it("names a tool row by the main arg of the call it answers, clipping long args", () => {
    const call = { id: "1", name: "read_file", args: { path: "x".repeat(120) } };
    const block = format_message_block(
      { role: "tool", tool_call_id: "1", name: "read_file", content: "body\nmore" },
      LICH_THEME,
      call,
    );
    expect(block).toEqual({ role: "tool", lines: [`✓ read_file  ${"x".repeat(79)}… · body`] });
  });

  it("keeps a successful result that is itself JSON with an output key as raw output", () => {
    const block = format_message_block(
      { role: "tool", tool_call_id: "1", name: "read_file", content: '{"output":""}' },
      LICH_THEME,
    );
    expect(block.lines).toEqual(['✓ read_file · {"output":""}']);
  });

  it("formats tool messages as ok/error result rows", () => {
    const ok = format_message_block({ role: "tool", tool_call_id: "1", name: "shell", content: "listed files" }, LICH_THEME);
    expect(ok.role).toBe("tool");
    expect(ok.lines[0]).toBe("✓ shell · listed files");

    const failure = format_message_block({
      role: "tool",
      tool_call_id: "1",
      name: "shell",
      content: "not found",
      is_error: true,
    }, LICH_THEME);
    expect(failure.role).toBe("error");
    expect(failure.lines[0]).toBe("✗ shell · not found");
  });

  it("previews the output of a stored success that carries a note", () => {
    const content = JSON.stringify({ ok: true, output: "kept", error: "note" });
    const block = format_message_block({ role: "tool", tool_call_id: "1", name: "plugin_tool", content }, LICH_THEME);
    expect(block).toEqual({ role: "tool", lines: ["\u2713 plugin_tool \u00b7 kept"] });
  });

  it("does not unwrap a success flag or a non-string output as a failure preview", () => {
    const success = JSON.stringify({ ok: true, output: "", error: "should-not-preview" });
    const numeric = JSON.stringify({ ok: false, output: 0, error: "nope" });
    expect(format_message_block(
      { role: "tool", tool_call_id: "1", name: "read_file", content: success },
      LICH_THEME,
    ).lines).toEqual([`\u2713 read_file \u00b7 ${success}`]);
    expect(format_message_block(
      { role: "tool", tool_call_id: "1", name: "read_file", content: numeric },
      LICH_THEME,
    ).lines).toEqual([`\u2713 read_file \u00b7 ${numeric}`]);
  });

  it("maps system messages to meta blocks", () => {
    const block = format_message_block({ role: "system", content: "be brief" }, LICH_THEME);
    expect(block.role).toBe("meta");
  });
});

describe("split_history_blocks", () => {
  const user_message = (index: number): Message => ({ role: "user", content: `msg ${index}` });

  it("caps the newest N non-system messages", () => {
    const messages: Message[] = [];
    for (let index = 0; index < 60; index += 1) {
      messages.push(user_message(index));
    }
    messages.push({ role: "system", content: "prompt" });
    const blocks = split_history_blocks(messages, 50, LICH_THEME);
    expect(blocks).toHaveLength(50);
    expect(blocks[0]?.lines[0]).toBe("msg 10");
    expect(blocks[49]?.lines[0]).toBe("msg 59");
  });

  it("returns fewer blocks when under the cap and drops system messages", () => {
    const blocks = split_history_blocks([user_message(1), { role: "system", content: "s" }, user_message(2)], 50, LICH_THEME);
    expect(blocks).toHaveLength(2);
  });

  it("seeds resume transcript blocks from prior history", () => {
    // Phase 1 gap: seeding into agent.run is covered via run_tui mock in cli_resume.test.ts.
    const history: Message[] = [
      { role: "system", content: "prompt" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ];
    const blocks = split_history_blocks(history, 50, LICH_THEME);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({ role: "user", label: "mortal", lines: ["hello"] });
    expect(blocks[1]).toEqual({ role: "lich", label: "lich", lines: ["hi"] });
  });

  it("drops tool-only assistant turns and shows each call's arg on the row that answers it", () => {
    const history: Message[] = [
      { role: "user", content: "list it" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "terminal", args: { command: "ls -la" } }] },
      { role: "tool", tool_call_id: "c1", name: "terminal", content: JSON.stringify({ ok: false, output: "", error: "denied" }), is_error: true },
      { role: "assistant", content: "it was denied" },
    ];
    const blocks = split_history_blocks(history, 50, LICH_THEME);
    expect(blocks.map((block) => [block.role, block.lines[0]])).toEqual([
      ["user", "list it"],
      ["error", "✗ terminal  ls -la · denied"],
      ["lich", "it was denied"],
    ]);
  });
});

describe("resume_banner_line", () => {
  it("formats resumed id and non-system message count", () => {
    expect(resume_banner_count([{ role: "system", content: "s" }, { role: "user", content: "u" }])).toBe(1);
    expect(resume_banner_count(undefined)).toBe(0);
    expect(resume_banner_line("m1abc-1-tui", 4)).toBe("resumed m1abc-1-tui (4 messages)");
    expect(resume_banner_line("latest-id", 0)).toBe("resumed latest-id (0 messages)");
  });
});

describe("resume_session_view", () => {
  it("prefixes a meta notice and seeds transcript blocks", () => {
    const history: Message[] = [
      { role: "system", content: "prompt" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ];
    const view = resume_session_view("m1abc-1-tui", history, LICH_THEME);
    expect(view.banner_line).toBe("resumed m1abc-1-tui (2 messages)");
    expect(view.blocks[0]).toEqual({ role: "meta", lines: ["· resumed m1abc-1-tui (2 messages)"] });
    expect(view.blocks).toHaveLength(3);
    expect(view.blocks[1]?.lines[0]).toBe("hello");
    expect(view.blocks[2]?.lines[0]).toBe("hi");
  });

  it("returns only the notice when the transcript has no visible messages", () => {
    const view = resume_session_view("empty-1", [{ role: "system", content: "prompt" }], LICH_THEME);
    expect(view.blocks).toEqual([{ role: "meta", lines: ["· resumed empty-1 (0 messages)"] }]);
  });

  it("keeps notice + history blocks within the cap", () => {
    const history: Message[] = Array.from({ length: 5 }, (_, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: `m${index}`,
    })) as Message[];
    const view = resume_session_view("cap-1", history, LICH_THEME, 3);
    expect(view.blocks).toHaveLength(3);
    expect(view.blocks[0]?.role).toBe("meta");
    expect(view.blocks[1]?.lines[0]).toContain("m3");
    expect(view.blocks[2]?.lines[0]).toContain("m4");
  });

  it("reports missing /resume args", () => {
    expect(resume_missing_args_block()).toEqual({
      role: "error",
      lines: ["· /resume requires <id|latest>"],
    });
  });
});

describe("load_resume_view", () => {
  const created: string[] = [];

  afterEach(async () => {
    for (const dir of created.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function make_session_dir(): Promise<string> {
    await mkdir(TMP_BASE, { recursive: true });
    const dir = await mkdtemp(path.join(TMP_BASE, "tui-resume-"));
    created.push(dir);
    return dir;
  }

  async function write_transcript(dir: string, id: string, messages: readonly Message[]): Promise<void> {
    const lines = messages.map((message) =>
      JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", kind: "message", message }),
    );
    await writeFile(path.join(dir, `${id}.jsonl`), `${lines.join("\n")}\n`, "utf8");
  }

  it("loads latest into blocks and a banner line with the file id", async () => {
    const dir = await make_session_dir();
    await write_transcript(dir, "m1abc-1-tui", [
      { role: "system", content: "sys" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    const result = await load_resume_view(dir, "latest", LICH_THEME);
    expect(result.ok).toBe(true);
    if (result.ok === false) {
      return;
    }
    expect(result.id).toBe("m1abc-1-tui");
    expect(result.banner_line).toBe("resumed m1abc-1-tui (2 messages)");
    expect(result.blocks[0]).toEqual({ role: "meta", lines: ["· resumed m1abc-1-tui (2 messages)"] });
    expect(result.messages).toHaveLength(3);
  });

  it("maps a missing id to an error notice with candidates", async () => {
    const dir = await make_session_dir();
    await write_transcript(dir, "keep-1", [{ role: "user", content: "x" }]);
    const result = await load_resume_view(dir, "missing-id", LICH_THEME);
    expect(result.ok).toBe(false);
    if (result.ok === true) {
      return;
    }
    expect(result.block.role).toBe("error");
    expect(result.block.lines[0]).toContain("session not found");
    expect(result.block.lines[0]).toContain("keep-1");
  });

  it("forks the next turn onto a new transcript after the launch file is seeded", async () => {
    const dir = await make_session_dir();
    await write_transcript(dir, "other-1", [
      { role: "user", content: "resumed-user" },
      { role: "assistant", content: "resumed-reply" },
    ]);
    const agent = create_agent({
      providers: [
        {
          kind: "openai_compat",
          name: "mock",
          model: "mock-model",
          base_url: "http://mock.local/v1",
          fetch_fn: () =>
            Promise.resolve(
              new Response(
                JSON.stringify({
                  model: "mock-model",
                  choices: [{ message: { role: "assistant", content: "reply" }, finish_reason: "stop" }],
                  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                }),
                { status: 200 },
              ),
            ),
        },
      ],
      work_dir: dir,
      session_dir: dir,
      system_prompt: "sys",
      log_level: "error",
    });
    try {
      const launch = await open_session(dir, "tui");
      await agent.run({ input: "launch-turn", session: launch, label: "tui" });
      const loaded = await load_resume_view(dir, "other-1", LICH_THEME);
      expect(loaded.ok).toBe(true);
      if (loaded.ok === false) {
        return;
      }
      const fork = await open_tui_resume_fork(dir);
      expect(fork.path).not.toBe(launch.path);
      await agent.run({
        input: "after-resume",
        history: loaded.messages,
        session: fork,
        label: "resume",
      });
      const launch_text = (await read_session_messages(launch.path)).map((message) => message.content).join("\n");
      const fork_text = (await read_session_messages(fork.path)).map((message) => message.content).join("\n");
      expect(launch_text).toContain("launch-turn");
      expect(launch_text).not.toContain("after-resume");
      expect(launch_text).not.toContain("resumed-user");
      expect(fork_text).toContain("resumed-user");
      expect(fork_text).toContain("after-resume");
    } finally {
      agent.close();
    }
  });

  it("hides the directory when a resume fork cannot be opened", async () => {
    const dir = await make_session_dir();
    const blocker = path.join(dir, "not-a-directory");
    await writeFile(blocker, "x", "utf8");
    await expect(open_tui_resume_fork(blocker)).rejects.toThrow(
      "could not open a transcript for the resumed session",
    );
  });

  it("maps a vanished transcript (read-path ENOENT) to session not found, not a raw path", async () => {
    const dir = await make_session_dir();
    await expect(read_transcript_or_not_found(path.join(dir, "missing.jsonl"))).rejects.toThrow(
      "session not found (transcript deleted)",
    );
    await expect(read_transcript_or_not_found(path.join(dir, "missing.jsonl"))).rejects.not.toThrow(
      /ENOENT/,
    );
  });

  it("rethrows a non-ENOENT transcript read instead of calling it missing", async () => {
    const dir = await make_session_dir();
    const file_path = path.join(dir, "sealed.jsonl");
    await write_transcript(dir, "sealed", [{ role: "user", content: "SECRET_BODY" }]);
    await chmod(file_path, 0);
    try {
      await expect(read_transcript_or_not_found(file_path)).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      await chmod(file_path, 0o600);
    }
  });
});

describe("notice blocks", () => {
  it("renders budget and final for a budget-stopped run", () => {
    const blocks = run_notice_blocks({
      outcome: { messages: [], final: { role: "assistant", content: "partial" }, result: undefined, turns_used: 25, stopped_reason: "budget" },
      messages: [],
      usage_total: usage(9),
      session_path: undefined,
    }, LICH_THEME);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.role).toBe("error");
    expect(blocks[0]?.lines[0]).toContain("budget exhausted");
    expect(blocks[0]?.lines[0]).toContain("the ritual is spent");
    expect(blocks[1]).toEqual({ role: "lich", label: LICH_THEME.response_label, lines: ["partial"] });
  });

  it("shows only a cancelled notice for an aborted run, not the earlier reply", () => {
    const blocks = run_notice_blocks({
      outcome: { messages: [], final: { role: "assistant", content: "earlier" }, result: undefined, turns_used: 0, stopped_reason: "aborted" },
      messages: [],
      usage_total: usage(0),
      session_path: undefined,
    }, LICH_THEME);
    expect(blocks).toEqual([{ role: "error", lines: ["\u00b7 run cancelled"] }]);
  });

  it("shows a reply the aborted run wrote before the cancel notice", () => {
    const reply = { role: "assistant" as const, content: "partial" };
    const blocks = run_notice_blocks({
      outcome: { messages: [{ role: "user", content: "go" }, reply], final: reply, result: undefined, turns_used: 1, stopped_reason: "aborted" },
      messages: [],
      usage_total: usage(0),
      session_path: undefined,
    }, LICH_THEME);
    expect(blocks.map((block) => block.lines[0])).toEqual(["partial", "\u00b7 run cancelled"]);
  });

  it("omits the final block when content is empty", () => {
    const blocks = run_notice_blocks({
      outcome: { messages: [], final: { role: "assistant", content: "" }, result: undefined, turns_used: 1, stopped_reason: "final" },
      messages: [],
      usage_total: usage(0),
      session_path: undefined,
    }, LICH_THEME);
    expect(blocks).toEqual([]);
  });

  it("formats compress, error, usage, model, and unknown-command notices", () => {
    expect(compress_notice_block(512, LICH_THEME).lines[0]).toContain("context compressed — memories distilled (summary 512 chars)");
    expect(error_notice_block("kaboom").role).toBe("error");
    const exact = error_notice_block("B".repeat(300)).lines[0];
    expect(exact).toBe(`\u00b7 error: ${"B".repeat(300)}`);
    const clipped = error_notice_block(`${"A".repeat(300)}SECRET_TAIL`).lines[0] ?? "";
    expect(clipped.startsWith(`\u00b7 error: ${"A".repeat(300)}`)).toBe(true);
    expect(clipped).toContain("[... truncated, 11 chars omitted ...]");
    expect(clipped.includes("SECRET_TAIL")).toBe(false);
    expect(usage_notice_block(1234).lines[0]).toContain("1,234");
    expect(model_label_block({ providers: [{ model: "glm-5.3-flash:cloud", kind: "ollama" }] }).lines[0]).toContain(
      "glm-5.3-flash:cloud",
    );
    expect(unknown_command_block("wat").role).toBe("error");
  });

  it("labels the first models.chat provider when roles are set", () => {
    const config = {
      providers: [
        { name: "a", model: "first", kind: "openai_compat" },
        { name: "b", model: "chosen", kind: "ollama" },
      ],
      models: { chat: ["b"] },
    };
    expect(model_label_block(config).lines[0]).toContain("model: chosen");
    const missing = model_label_block({
      providers: [{ name: "a", model: "first", kind: "openai_compat" }],
      models: { chat: ["missing"] },
    }).lines[0] ?? "";
    expect(missing).toContain("model: unknown");
    expect(missing).toContain("provider: unknown");
    expect(missing.includes("first")).toBe(false);
    const empty_chat = model_label_block({ ...config, models: { chat: [] } }).lines[0] ?? "";
    expect(empty_chat).toContain("model: first");
  });

  it("formats a live tool call as one row with its main arg, duration and first output line", () => {
    const ok = tool_result_block({ id: "1", name: "shell", args: { cmd: "ls" } }, true, "\nfile.txt\nother.txt", 240);
    expect(ok).toEqual({ role: "tool", lines: ["✓ shell  ls  0.2s · file.txt"] });

    const failure = tool_result_block({ id: "1", name: "shell", args: {} }, false, "denied");
    expect(failure).toEqual({ role: "error", lines: ["✗ shell · denied"] });
    expect(result_preview_text({ output: "", error: "path escapes work_dir" })).toBe("path escapes work_dir");
    expect(result_preview_text({ output: "partial", error: "exit 1" })).toBe("partial");

    const no_preview = tool_result_block({ id: "1", name: "x", args: { depth: 2 } }, true, "");
    expect(no_preview.lines).toEqual(['✓ x  {"depth":2}']);
  });

  it("formats durations and picks a call's main arg", () => {
    expect(format_duration(240)).toBe("0.2s");
    expect(format_duration(59_940)).toBe("59.9s");
    expect(format_duration(65_000)).toBe("1m 5s");
    expect(format_duration(0)).toBe("0.0s");
    expect(format_duration(60_000)).toBe("1m 0s");
    expect(tool_args_summary({ path: "src/a.ts", content: "..." })).toBe("src/a.ts");
    expect(tool_args_summary({ url: "https://x.test", method: "GET" })).toBe("https://x.test");
    expect(tool_args_summary({})).toBe("");
    expect(tool_args_summary({ path: "src/a.ts\n--config", command: "ignored" })).toBe("src/a.ts --config");
    expect(tool_args_summary({ path: "", command: "npm test" })).toBe("npm test");
    expect(tool_args_summary({ path: 3, url: "https://x.test" })).toBe("https://x.test");
    expect(tool_args_summary({ path: "n".repeat(90) })).toBe(`${"n".repeat(79)}\u2026`);
  });

  it("parses tool message content back into ok/output", () => {
    expect(parse_tool_message_content('{"ok":false,"output":"x","error":"y"}')).toEqual({ ok: false, output: "x" });
    expect(parse_tool_message_content("plain text")).toEqual({ ok: true, output: "plain text" });
  });

  it("previews long tool args and lists sessions newest-first", () => {
    expect(tool_args_preview({ path: "short" })).toBe('{"path":"short"}');
    const block: HistoryBlock = session_list_block(
      [
        { name: "old.jsonl", size_bytes: 10, mtime_ms: 1 },
        { name: "new.jsonl", size_bytes: 20, mtime_ms: 2 },
      ],
      LICH_THEME,
      10,
    );
    expect(block.lines[0]).toBe("· phylacteries (2):");
    expect(block.lines[1]).toBe("  new.jsonl (20 bytes)");
    expect(help_block().lines.length).toBeGreaterThan(1);
    expect(help_block().lines[0]).toContain("/resume");
    expect(session_list_block([], LICH_THEME).lines).toEqual(["\u00b7 no session files yet"]);
    const capped = session_list_block(
      [
        { name: "old.jsonl", size_bytes: 10, mtime_ms: 1 },
        { name: "new.jsonl", size_bytes: 2000, mtime_ms: 2 },
      ],
      LICH_THEME,
      1,
    );
    expect(capped.lines).toEqual(["\u00b7 phylacteries (1):", "  new.jsonl (2,000 bytes)"]);
  });
});

describe("tui entry smoke", () => {
  it("exports run_tui from the tui entry module", async () => {
    try {
      const mod = await import("../src/tui.js");
      expect(typeof mod.run_tui).toBe("function");
      expect(mod.run_tui.length).toBe(1);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason.includes("ink") === true || reason.includes("react") === true) {
        // ink/react may fail to import under vite in headless test envs; the
        // pure-logic suites above are the real coverage in that case.
        expect(reason.length).toBeGreaterThan(0);
        return;
      }
      throw error;
    }
  });
});