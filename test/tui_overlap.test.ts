/**
 * TUI submit locking: two Enters in one stdin batch must not start overlapping
 * turns on the shared session transcript.
 */
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { createElement } from "react";
import { render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { create_agent } from "../src/agent/agent.js";
import { open_session, read_session_messages } from "../src/session/store.js";
import { TuiApp } from "../src/tui/app.js";
import { LICH_THEME } from "../src/util/lore.js";
import { TMP_BASE } from "./helpers/tmp_base.js";

const WAIT = { timeout: 5000, interval: 10 };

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
  /** Type text once ink listens, and wait until the input row shows it. */
  const type = async (text: string): Promise<void> => {
    await vi.waitFor(() => expect(stdin.listenerCount("readable")).toBeGreaterThan(0), WAIT);
    stdin.pending.push(text);
    stdin.emit("readable");
    await vi.waitFor(() => expect(stdout.frame).toContain(text), WAIT);
    // The row's key handler is replaced in an effect queued behind that frame.
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  /** Two Enters in one readable turn, before React can mark the row busy. */
  const enter_twice = (): void => {
    stdin.pending.push("\r", "\r");
    stdin.emit("readable");
  };
  const enter = async (): Promise<void> => {
    stdin.pending.push("\r");
    stdin.emit("readable");
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  return { stdin, stdout, type, enter, enter_twice };
}

describe("TUI overlapping submit", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("starts one turn when two Enters arrive before the input row marks busy", async () => {
    await mkdir(TMP_BASE, { recursive: true });
    const dir = await mkdtemp(path.join(TMP_BASE, "tui-overlap-"));
    dirs.push(dir);
    const session = await open_session(dir, "tui");
    let calls = 0;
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
          fetch_fn: async () => {
            calls += 1;
            await new Promise((resolve) => setTimeout(resolve, 80));
            return new Response(
              JSON.stringify({
                id: "x",
                choices: [{ message: { role: "assistant", content: "reply-once" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
              }),
              { headers: { "content-type": "application/json" } },
            );
          },
        },
      ],
    });
    const tty = fake_tty();
    const instance = render(
      createElement(TuiApp, { agent, theme: LICH_THEME, session }),
      {
        stdin: tty.stdin as unknown as NodeJS.ReadStream,
        stdout: tty.stdout as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false,
        patchConsole: false,
        // Write every frame, also under CI where ink only writes the last one.
        debug: true,
      },
    );
    try {
      await tty.type("hello");
      tty.enter_twice();
      await vi.waitFor(async () => expect(await readFile(session.path, "utf8")).toContain("reply-once"), WAIT);
      // Long enough for an overlapping second turn to be answered as well.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(calls).toBe(1);
      const messages = await read_session_messages(session.path);
      const roles = messages.map((message) => message.role);
      expect(roles.filter((role) => role === "user")).toEqual(["user"]);
      expect(roles.filter((role) => role === "assistant")).toEqual(["assistant"]);
      const raw = await readFile(session.path, "utf8");
      expect(raw).toContain("hello");
      expect(raw).toContain("reply-once");
    } finally {
      instance.unmount();
      agent.close();
    }
  });

  it("starts a later turn after the first one finishes", async () => {
    await mkdir(TMP_BASE, { recursive: true });
    const dir = await mkdtemp(path.join(TMP_BASE, "tui-overlap-next-"));
    dirs.push(dir);
    const session = await open_session(dir, "tui");
    let calls = 0;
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
          fetch_fn: async () => {
            calls += 1;
            const reply = calls === 1 ? "reply-once" : "reply-twice";
            return new Response(
              JSON.stringify({
                id: "x",
                choices: [{ message: { role: "assistant", content: reply }, finish_reason: "stop" }],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
              }),
              { headers: { "content-type": "application/json" } },
            );
          },
        },
      ],
    });
    const tty = fake_tty();
    const instance = render(
      createElement(TuiApp, { agent, theme: LICH_THEME, session }),
      {
        stdin: tty.stdin as unknown as NodeJS.ReadStream,
        stdout: tty.stdout as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false,
        patchConsole: false,
        debug: true,
      },
    );
    try {
      await tty.type("hello");
      await tty.enter();
      await vi.waitFor(async () => expect(await readFile(session.path, "utf8")).toContain("reply-once"), WAIT);
      await vi.waitFor(() => expect(tty.stdout.frame).toContain("›"), WAIT);
      await tty.type("again");
      await tty.enter();
      await vi.waitFor(async () => expect(await readFile(session.path, "utf8")).toContain("reply-twice"), WAIT);
      expect(calls).toBe(2);
      const messages = await read_session_messages(session.path);
      expect(messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual([
        "hello",
        "again",
      ]);
    } finally {
      instance.unmount();
      agent.close();
    }
  });
});
