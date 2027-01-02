/**
 * TUI Esc cancel: a running turn must abort, then a later submit can start.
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
  const type = async (text: string): Promise<void> => {
    await vi.waitFor(() => expect(stdin.listenerCount("readable")).toBeGreaterThan(0), WAIT);
    stdin.pending.push(text);
    stdin.emit("readable");
    await vi.waitFor(() => expect(stdout.frame).toContain(text), WAIT);
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const press = async (bytes: string): Promise<void> => {
    stdin.pending.push(bytes);
    stdin.emit("readable");
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  return { stdin, stdout, type, press };
}

describe("TUI cancel", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("aborts the in-flight turn on Esc and accepts a later submit", async () => {
    await mkdir(TMP_BASE, { recursive: true });
    const dir = await mkdtemp(path.join(TMP_BASE, "tui-cancel-"));
    dirs.push(dir);
    const session = await open_session(dir, "tui");
    let calls = 0;
    let first_aborted = false;
    let release_first: (() => void) | undefined;
    const first_started = new Promise<void>((resolve) => {
      release_first = resolve;
    });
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
          fetch_fn: (async (_url, init) => {
            calls += 1;
            if (calls === 1) {
              release_first?.();
              await new Promise<never>((_resolve, reject) => {
                const fail = (): void => {
                  first_aborted = true;
                  const error = new Error("aborted");
                  error.name = "AbortError";
                  reject(error);
                };
                if (init?.signal?.aborted === true) {
                  fail();
                  return;
                }
                init?.signal?.addEventListener("abort", fail, { once: true });
              });
            }
            return new Response(
              JSON.stringify({
                id: "x",
                choices: [{ message: { role: "assistant", content: "after-cancel" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
              }),
              { headers: { "content-type": "application/json" } },
            );
          }) as typeof fetch,
        },
      ],
    });
    const tty = fake_tty();
    const instance = render(createElement(TuiApp, { agent, theme: LICH_THEME, session }), {
      stdin: tty.stdin as unknown as NodeJS.ReadStream,
      stdout: tty.stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
      debug: true,
    });
    try {
      await tty.type("hang-please");
      await tty.press("\r");
      await first_started;
      await vi.waitFor(() => expect(tty.stdout.frame).toContain("esc to cancel"), WAIT);
      await tty.press("\u001b");
      await vi.waitFor(() => expect(tty.stdout.frame).toContain("run cancelled"), WAIT);
      expect(first_aborted).toBe(true);
      expect(calls).toBe(1);
      await vi.waitFor(() => expect(tty.stdout.frame).toContain("›"), WAIT);
      await tty.type("second-turn");
      await tty.press("\r");
      await vi.waitFor(async () => expect(await readFile(session.path, "utf8")).toContain("after-cancel"), WAIT);
      expect(calls).toBe(2);
      const messages = await read_session_messages(session.path);
      expect(messages.some((message) => message.role === "user" && message.content === "second-turn")).toBe(true);
      expect(messages.some((message) => message.role === "assistant" && message.content === "after-cancel")).toBe(
        true,
      );
      const raw = await readFile(session.path, "utf8");
      expect(raw).not.toContain("hang-please-reply");
    } finally {
      instance.unmount();
      agent.close();
    }
  });
});
