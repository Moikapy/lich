/**
 * TUI /resume lock: a submit while the transcript is still loading must not
 * start a turn against the pre-resume history.
 */
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createElement } from "react";
import { render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { create_agent } from "../src/agent/agent.js";
import { TuiApp } from "../src/tui/app.js";
import { LICH_THEME } from "../src/util/lore.js";
import { TMP_BASE } from "./helpers/tmp_base.js";

const WAIT = { timeout: 5000, interval: 10 };

const resume_hold = vi.hoisted(() => {
  const state = {
    waiting: null as Promise<void> | null,
    release: null as (() => void) | null,
    entered: null as (() => void) | null,
    entered_promise: null as Promise<void> | null,
    arm(): void {
      state.entered_promise = new Promise<void>((resolve) => {
        state.entered = resolve;
      });
      state.waiting = new Promise<void>((resolve) => {
        state.release = resolve;
      });
    },
    reset(): void {
      state.release?.();
      state.waiting = null;
      state.release = null;
      state.entered = null;
      state.entered_promise = null;
    },
  };
  return state;
});

vi.mock("../src/session/store.js", async (import_original) => {
  const actual = await import_original<typeof import("../src/session/store.js")>();
  return {
    ...actual,
    read_session_messages: async (file_path: string) => {
      if (resume_hold.waiting !== null) {
        resume_hold.entered?.();
        await resume_hold.waiting;
      }
      return actual.read_session_messages(file_path);
    },
  };
});

function fake_tty() {
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode: () => undefined,
    setEncoding: () => undefined,
    ref: () => undefined,
    unref: () => undefined,
    pending: [] as string[],
    read(): string | null {
      return stdin.pending.shift() ?? null;
    },
  });
  const stdout = Object.assign(new EventEmitter(), {
    columns: 80,
    rows: 24,
    isTTY: true,
    frame: "",
    write: (frame: string): boolean => {
      stdout.frame = frame;
      return true;
    },
  });
  const type = async (text: string): Promise<void> => {
    await vi.waitFor(() => expect(stdin.listenerCount("readable")).toBeGreaterThan(0), WAIT);
    stdin.pending.push(text);
    stdin.emit("readable");
    await vi.waitFor(() => expect(stdout.frame).toContain(text), WAIT);
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const enter = async (): Promise<void> => {
    stdin.pending.push("\r");
    stdin.emit("readable");
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const backspace = async (): Promise<void> => {
    stdin.pending.push("\u007f");
    stdin.emit("readable");
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  return { stdin, stdout, type, enter, backspace };
}

describe("TUI resume lock", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    resume_hold.reset();
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("ignores a submit while /resume is still reading the transcript", async () => {
    await mkdir(TMP_BASE, { recursive: true });
    const dir = await mkdtemp(path.join(TMP_BASE, "tui-resume-lock-"));
    dirs.push(dir);
    const transcript = [
      { ts: "2026-01-01T00:00:00.000Z", kind: "message", message: { role: "user", content: "old-turn" } },
      { ts: "2026-01-01T00:00:01.000Z", kind: "message", message: { role: "assistant", content: "old-reply" } },
    ];
    await writeFile(path.join(dir, "keep-1.jsonl"), `${transcript.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
    let calls = 0;
    let seen_history = "";
    const agent = create_agent({
      work_dir: dir,
      session_dir: dir,
      providers: [
        {
          kind: "openai_compat",
          name: "fake",
          model: "fake",
          api_key: "sk-test",
          base_url: "http://mock.local/v1",
          fetch_fn: async (_url: string | URL | Request, init?: RequestInit) => {
            calls += 1;
            seen_history = String(init?.body ?? "");
            return new Response(
              JSON.stringify({
                id: "x",
                choices: [{ message: { role: "assistant", content: "after-resume" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
              }),
              { headers: { "content-type": "application/json" } },
            );
          },
        },
      ],
    });
    const tty = fake_tty();
    const instance = render(createElement(TuiApp, { agent, theme: LICH_THEME }), {
      stdin: tty.stdin as unknown as NodeJS.ReadStream,
      stdout: tty.stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
      debug: true,
    });
    try {
      resume_hold.arm();
      await tty.type("/resume keep-1");
      await tty.enter();
      await resume_hold.entered_promise;
      await vi.waitFor(() => expect(tty.stdout.frame).toContain("esc to cancel"), WAIT);
      await tty.type("should-not-run");
      await tty.enter();
      expect(calls).toBe(0);
      resume_hold.release?.();
      await vi.waitFor(() => expect(tty.stdout.frame).toContain("resumed keep-1"), WAIT);
      await vi.waitFor(() => {
        expect(tty.stdout.frame).toContain("› ");
        expect(tty.stdout.frame).not.toContain("esc to cancel");
      }, WAIT);
      for (let index = 0; index < "should-not-run".length; index += 1) {
        await tty.backspace();
      }
      await tty.type("after-resume");
      await tty.enter();
      await vi.waitFor(() => expect(calls).toBe(1), WAIT);
      expect(seen_history).toContain("old-turn");
      expect(seen_history).toContain("after-resume");
      expect(seen_history).not.toContain("should-not-run");
    } finally {
      resume_hold.reset();
      instance.unmount();
      agent.close();
    }
  });
});
