import { describe, expect, it } from "vitest";
import { format_chat_status } from "./format_status";
import { INITIAL_UI_STATE } from "./types";

describe("format_chat_status", () => {
  it("shows the connection state before any session detail", () => {
    const ui = { ...INITIAL_UI_STATE, phase: "tool" as const, turns_used: 4, last_error: "old" };
    expect(format_chat_status({ status: "connecting" }, "session-1", "transcript missing", ui)).toBe("connecting");
    expect(format_chat_status({ status: "stopped" }, "session-1", undefined, ui)).toBe("stopped");
    expect(format_chat_status({ status: "error" }, "session-1", "transcript missing", ui)).toBe("error: gateway");
    expect(format_chat_status({ status: "error", error: "socket closed" }, "session-1", "transcript missing", ui)).toBe(
      "error: socket closed",
    );
  });

  it("prefers a session error, then a missing id, over the live session line", () => {
    expect(format_chat_status({ status: "connected" }, "abcdefghij", "transcript unreadable", INITIAL_UI_STATE)).toBe(
      "session error: transcript unreadable",
    );
    expect(format_chat_status({ status: "connected" }, undefined, undefined, { ...INITIAL_UI_STATE, turns_used: 2 })).toBe(
      "connected · creating session…",
    );
  });

  it("includes phase, a short session id, and only the counters that are set", () => {
    const quiet = format_chat_status({ status: "connected" }, "abcd", undefined, INITIAL_UI_STATE);
    expect(quiet).toBe("connected · idle · session abcd");

    const busy = format_chat_status(
      { status: "connected" },
      "abcdefghij-extra",
      undefined,
      {
        ...INITIAL_UI_STATE,
        phase: "thinking",
        turns_used: 3,
        usage: { prompt_tokens: 10, completion_tokens: 990, total_tokens: 1000 },
        last_error: "rate limit",
      },
    );
    expect(busy).toBe("connected · thinking · session abcdefgh · turns 3 · tokens 1,000 · err rate limit");
  });
});
