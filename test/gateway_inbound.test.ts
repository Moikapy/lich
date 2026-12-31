/**
 * Inbound filters for the chat adapters: Discord mention/bot handling,
 * Twitch self-echo and command markers, Telegram update selection and
 * poll backoff. Sleep and sockets are scripted; no live network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse_agent_config } from "../src/agent/config.js";
import { create_discord_adapter, DISCORD_MAX_MESSAGE_CHARS } from "../src/gateway/discord.js";
import { create_telegram_adapter, TELEGRAM_BACKOFF_MS } from "../src/gateway/telegram.js";
import { create_twitch_adapter, TWITCH_MESSAGE_CAP } from "../src/gateway/twitch.js";
import type { AdapterParams } from "../src/gateway/types.js";

const sleep_state = vi.hoisted(() => ({
  delays: [] as number[],
  pending: [] as Array<{ resolve: () => void }>,
}));

vi.mock("../src/util/sleep.js", () => ({
  sleep: (ms: number, signal?: AbortSignal): Promise<void> => {
    sleep_state.delays.push(ms);
    return new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(new Error("sleep_aborted"));
        return;
      }
      const on_abort = (): void => {
        reject(new Error("sleep_aborted"));
      };
      signal?.addEventListener("abort", on_abort, { once: true });
      sleep_state.pending.push({
        resolve: () => {
          signal?.removeEventListener("abort", on_abort);
          resolve();
        },
      });
    });
  },
}));

class FakeSocket {
  static sockets: FakeSocket[] = [];
  sent: string[] = [];
  close_count = 0;
  /** When set, PRIVMSG sends throw, as a WebSocket does after close. */
  fail_privmsg = false;
  /** When set, PONG sends throw, as a WebSocket does after close. */
  fail_pong = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event?: { code?: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(_url: string) {
    FakeSocket.sockets.push(this);
    queueMicrotask(() => {
      this.onopen?.();
    });
  }

  send(data: string): void {
    if (this.fail_privmsg === true && data.startsWith("PRIVMSG ") === true) {
      throw new Error("socket closed");
    }
    if (this.fail_pong === true && data.startsWith("PONG ") === true) {
      throw new Error("socket closed");
    }
    this.sent.push(data);
  }

  close(): void {
    this.close_count += 1;
    this.onclose?.({ code: 1000 });
  }

  emit(data: string): void {
    this.onmessage?.({ data });
  }
}

const ENV_KEYS = [
  "LICH_DISCORD_BOT_TOKEN",
  "LICH_DISCORD_BOT_ID",
  "LICH_TELEGRAM_BOT_TOKEN",
  "LICH_TWITCH_OAUTH_TOKEN",
  "LICH_TWITCH_NICK",
  "LICH_TWITCH_CHANNELS",
] as const;
const saved_env = new Map<string, string | undefined>();

function remember_env(): void {
  for (const key of ENV_KEYS) {
    saved_env.set(key, process.env[key]);
    delete process.env[key];
  }
}

function restore_env(): void {
  for (const key of ENV_KEYS) {
    const prior = saved_env.get(key);
    if (prior === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = prior;
    }
  }
}

function adapter_params(handle_message: AdapterParams["handle_message"]): AdapterParams {
  return {
    config: parse_agent_config({
      providers: [{ kind: "openai_compat", name: "main", model: "mock-model" }],
      log_level: "error",
    }),
    handle_message,
    get_agent: () => {
      throw new Error("not used");
    },
    reply_router: () => undefined,
  };
}

async function settle(): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await Promise.resolve();
  }
}

async function wait_for(ready: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (ready() === true) {
      return;
    }
    await settle();
  }
  throw new Error("condition not met");
}

async function wait_for_socket(index: number): Promise<FakeSocket> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const socket = FakeSocket.sockets[index];
    if (socket?.onmessage !== null && socket?.onmessage !== undefined) {
      return socket;
    }
    await settle();
  }
  throw new Error(`socket ${index} did not open`);
}

interface ScriptedPoll {
  status: number;
  body: unknown;
}

function script_telegram_fetch(script: readonly ScriptedPoll[], sent: string[]): {
  allow_exit: () => void;
} {
  const state = { cursor: 0, allow_exit: false, release: (): void => undefined };
  const parked = new Promise<void>((resolve) => {
    state.release = resolve;
  });
  vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
    const href = String(url);
    if (href.includes("getUpdates") === true) {
      const next = script[state.cursor];
      if (next !== undefined) {
        state.cursor += 1;
        return new Response(JSON.stringify(next.body), { status: next.status });
      }
      if (state.allow_exit === true) {
        return new Response(JSON.stringify({ result: [] }), { status: 200 });
      }
      await parked;
      return new Response(JSON.stringify({ result: [] }), { status: 200 });
    }
    if (typeof init?.body === "string") {
      sent.push(init.body);
    }
    return new Response("{}", { status: 200 });
  });
  return {
    allow_exit: () => {
      state.allow_exit = true;
      state.release();
    },
  };
}

function release_sleep(): void {
  const next = sleep_state.pending.shift();
  next?.resolve();
}

afterEach(() => {
  for (const entry of sleep_state.pending.splice(0)) {
    entry.resolve();
  }
  sleep_state.delays.length = 0;
  FakeSocket.sockets = [];
  vi.unstubAllGlobals();
  restore_env();
});

describe("discord inbound", () => {
  it("ignores bots, strips only a leading mention, and posts with mentions disabled", async () => {
    remember_env();
    process.env.LICH_DISCORD_BOT_TOKEN = "fixture-discord-token";
    process.env.LICH_DISCORD_BOT_ID = "999";
    const seen: string[] = [];
    const posts: Array<{ content?: string; allowed_mentions?: unknown; authorization?: string }> = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as { authorization?: string } | undefined;
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        content?: string;
        allowed_mentions?: unknown;
      };
      posts.push({ ...body, authorization: headers?.authorization });
      return new Response("{}", { status: 200 });
    });
    const adapter = create_discord_adapter(adapter_params(async (_platform, _chat, user, text) => {
      seen.push(`${user}:${text}`);
      return text.length === 0 ? "" : `echo ${text}`;
    }));
    await adapter.start();
    const socket = await wait_for_socket(0);
    const emit = (data: Record<string, unknown>): void => {
      socket.emit(JSON.stringify({ t: "MESSAGE_CREATE", d: data }));
    };
    // A bare mention strips to "" and must not start an agent turn.
    emit({ channel_id: "c1", content: "<@999>", author: { id: "u0", bot: false } });
    emit({ channel_id: "c1", content: "<@!999>", author: { id: "u0", bot: false } });
    emit({ channel_id: "c1", content: "<@999>   ", author: { id: "u0", bot: false } });
    emit({ channel_id: "c1", content: "<@!999>\n\t", author: { id: "u0", bot: false } });
    emit({ channel_id: "c1", content: "<@999> hello", author: { id: "u1", bot: false } });
    emit({ channel_id: "c1", content: "<@!999> hey", author: { id: "u4", bot: false } });
    emit({ channel_id: "c1", content: "hi <@999>", author: { id: "u2", bot: false } });
    emit({ channel_id: "c1", content: "from bot", author: { id: "b1", bot: true } });
    emit({ channel_id: "c1", content: "no author" });
    await wait_for(() => seen.length === 3 && posts.length === 3);
    expect(seen).toEqual(["u1:hello", "u4:hey", "u2:hi <@999>"]);
    expect(posts.map((post) => post.content)).toEqual(["echo hello", "echo hey", "echo hi <@999>"]);
    expect(posts[0]?.allowed_mentions).toEqual({ parse: [] });
    expect(posts[0]?.authorization).toBe("Bot fixture-discord-token");
    expect(socket.close_count).toBe(0);
    await adapter.stop();
  });

  it("posts a one-line agent error when the handler throws", async () => {
    remember_env();
    process.env.LICH_DISCORD_BOT_TOKEN = "fixture-discord-token";
    const posts: string[] = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { content?: string };
      if (typeof body.content === "string") {
        posts.push(body.content);
      }
      return new Response("{}", { status: 500 });
    });
    const adapter = create_discord_adapter(adapter_params(async () => {
      throw new Error("boom\nline");
    }));
    await adapter.start();
    const socket = await wait_for_socket(0);
    socket.emit(JSON.stringify({
      t: "MESSAGE_CREATE",
      d: { channel_id: "c1", content: "hi", author: { id: "u1", bot: false } },
    }));
    await wait_for(() => posts.length === 1);
    expect(posts[0]).toBe("agent error: boom line");
    expect(socket.close_count).toBe(0);
    await adapter.stop();
  });

  it("hard-cuts replies at 2000 characters and does not post without a channel", async () => {
    remember_env();
    process.env.LICH_DISCORD_BOT_TOKEN = "fixture-discord-token";
    expect(DISCORD_MAX_MESSAGE_CHARS).toBe(2000);
    const posts: Array<{ content?: string; allowed_mentions?: unknown; url?: string }> = [];
    const seen: string[] = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        content?: string;
        allowed_mentions?: unknown;
      };
      posts.push({ ...body, url: String(url) });
      return new Response("{}", { status: 200 });
    });
    const over = `${"a".repeat(DISCORD_MAX_MESSAGE_CHARS - 1)} ${"b".repeat(10)}`;
    const exact = "c".repeat(DISCORD_MAX_MESSAGE_CHARS);
    const adapter = create_discord_adapter(adapter_params(async (_platform, _chat, _user, text) => {
      seen.push(text);
      if (text === "over") {
        return over;
      }
      if (text === "exact") {
        return exact;
      }
      return text;
    }));
    await adapter.start();
    const socket = await wait_for_socket(0);
    const emit = (data: Record<string, unknown>): void => {
      socket.emit(JSON.stringify({ t: "MESSAGE_CREATE", d: data }));
    };
    emit({ channel_id: "c1", content: "over", author: { id: "u1", bot: false } });
    emit({ channel_id: "c1", content: "exact", author: { id: "u1", bot: false } });
    emit({ content: "nowhere", author: { id: "u1", bot: false } });
    await wait_for(() => posts.length === 3 && seen.includes("nowhere"));
    await settle();
    const kept_space = `${"a".repeat(DISCORD_MAX_MESSAGE_CHARS - 1)} `;
    expect(posts.map((post) => post.content).sort()).toEqual([kept_space, "b".repeat(10), exact].sort());
    for (const post of posts) {
      expect(post.content?.length ?? 0).toBeLessThanOrEqual(DISCORD_MAX_MESSAGE_CHARS);
      expect(post.allowed_mentions).toEqual({ parse: [] });
      expect(post.url).toBe("https://discord.com/api/v10/channels/c1/messages");
    }
    expect(posts.some((post) => post.content === "nowhere")).toBe(false);
    await adapter.stop();
  });

  it("keeps a leading mention when the bot id is unset or empty, and ignores blank content", async () => {
    remember_env();
    process.env.LICH_DISCORD_BOT_TOKEN = "fixture-discord-token";
    const seen: string[] = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
    const adapter = create_discord_adapter(adapter_params(async (_platform, _chat, user, text) => {
      seen.push(`${user}:${text}`);
      return `echo ${text}`;
    }));
    await adapter.start();
    const socket = await wait_for_socket(0);
    const emit = (content: string, author_id: string): void => {
      socket.emit(JSON.stringify({
        t: "MESSAGE_CREATE",
        d: { channel_id: "c1", content, author: { id: author_id, bot: false } },
      }));
    };
    emit("<@999> hello", "u1");
    emit("   \n\t", "u2");
    emit("plain", "u3");
    await wait_for(() => seen.length === 2);
    expect(seen).toEqual(["u1:<@999> hello", "u3:plain"]);
    process.env.LICH_DISCORD_BOT_ID = "";
    emit("<@> kept-tail", "u4");
    emit("<@999> still-here", "u5");
    await wait_for(() => seen.length === 4);
    expect(seen.slice(2)).toEqual(["u4:kept-tail", "u5:<@999> still-here"]);
    await adapter.stop();
  });

  it("drops non-string content and does not post without a string channel", async () => {
    remember_env();
    process.env.LICH_DISCORD_BOT_TOKEN = "fixture-discord-token";
    process.env.LICH_DISCORD_BOT_ID = "999";
    const seen: string[] = [];
    const urls: string[] = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", async (url: unknown) => {
      urls.push(String(url));
      return new Response("{}", { status: 200 });
    });
    const adapter = create_discord_adapter(adapter_params(async (_platform, chat, user, text) => {
      seen.push(`${chat}|${user}|${text}`);
      return `echo ${text}`;
    }));
    await adapter.start();
    const socket = await wait_for_socket(0);
    const emit = (data: Record<string, unknown>): void => {
      socket.emit(JSON.stringify({ t: "MESSAGE_CREATE", d: data }));
    };
    emit({ channel_id: 42, content: "numeric-channel", author: { id: "u9", bot: false } });
    emit({ content: "no-channel", author: { id: "u7", bot: false } });
    emit({ channel_id: "c1", content: 12, author: { id: "u1", bot: false } });
    emit({ channel_id: "c1", content: "kept", author: { id: "u1", bot: "true" } });
    emit({ channel_id: "c9", content: "numeric-author", author: { id: 7, bot: false } });
    await wait_for(() => seen.includes("c9||numeric-author") && urls.length === 2);
    await settle();
    expect(seen).toContain("|u9|numeric-channel");
    expect(seen).toContain("|u7|no-channel");
    expect(seen).toContain("c1|u1|kept");
    expect(seen.some((line) => line.includes("u1|") && line.endsWith("|12"))).toBe(false);
    expect(urls).toEqual([
      "https://discord.com/api/v10/channels/c1/messages",
      "https://discord.com/api/v10/channels/c9/messages",
    ]);
    expect(urls.some((url) => url.includes("/channels/42/") || url.includes("/channels//"))).toBe(false);
    await adapter.stop();
  });
});

describe("twitch inbound", () => {
  it("ignores its own nick and strips a leading command marker before sending", async () => {
    remember_env();
    process.env.LICH_TWITCH_OAUTH_TOKEN = "fixture-twitch-token";
    process.env.LICH_TWITCH_NICK = "lichbot";
    process.env.LICH_TWITCH_CHANNELS = "Lobby";
    const seen: string[] = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    const adapter = create_twitch_adapter(adapter_params(async (_platform, channel, user, text) => {
      seen.push(`${channel}:${user}:${text}`);
      return text === "dot" ? "." : "/ban everyone";
    }));
    await adapter.start();
    const socket = await wait_for_socket(0);
    expect(socket.sent).toContain("PASS oauth:fixture-twitch-token");
    expect(socket.sent).toContain("JOIN #lobby");
    socket.emit(
      ":lichbot!lichbot@lichbot.tmi.twitch.tv PRIVMSG #lobby :self\r\n" +
        ":viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #lobby :hello\r\n" +
        ":viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #lobby :dot\r\n",
    );
    const bodies = (): string[] =>
      socket.sent.filter((line) => line.startsWith("PRIVMSG #")).map((line) => line.slice(line.indexOf(" :") + 2));
    await wait_for(() => bodies().length === 1 && seen.length === 2);
    expect(seen).toEqual(["lobby:viewer:hello", "lobby:viewer:dot"]);
    expect(bodies()).toEqual(["ban everyone"]);
    await adapter.stop();
  });

  it("ignores its own echo when the configured nick differs only by case", async () => {
    remember_env();
    process.env.LICH_TWITCH_OAUTH_TOKEN = "fixture-twitch-token";
    process.env.LICH_TWITCH_NICK = "LichBot";
    process.env.LICH_TWITCH_CHANNELS = "lobby";
    const seen: string[] = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    const adapter = create_twitch_adapter(adapter_params(async (_platform, channel, user, text) => {
      seen.push(`${channel}:${user}:${text}`);
      return `reply ${text}`;
    }));
    await adapter.start();
    const socket = await wait_for_socket(0);
    socket.emit(
      ":lichbot!lichbot@lichbot.tmi.twitch.tv PRIVMSG #lobby :echo of the bot\r\n" +
        ":viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #lobby :hello\r\n",
    );
    const bodies = (): string[] =>
      socket.sent.filter((line) => line.startsWith("PRIVMSG #")).map((line) => line.slice(line.indexOf(" :") + 2));
    await wait_for(() => bodies().length === 1 && seen.length === 1);
    expect(seen).toEqual(["lobby:viewer:hello"]);
    expect(bodies()).toEqual(["reply hello"]);
    socket.emit(":lichbot!lichbot@lichbot.tmi.twitch.tv PRIVMSG #lobby :reply hello\r\n");
    await settle();
    expect(seen).toEqual(["lobby:viewer:hello"]);
    expect(bodies()).toEqual(["reply hello"]);
    await adapter.stop();
  });

  it("stays up when a reply send throws on a closed socket", async () => {
    remember_env();
    process.env.LICH_TWITCH_OAUTH_TOKEN = "fixture-twitch-token";
    process.env.LICH_TWITCH_NICK = "lichbot";
    process.env.LICH_TWITCH_CHANNELS = "lobby";
    let handled = false;
    vi.stubGlobal("WebSocket", FakeSocket);
    const adapter = create_twitch_adapter(adapter_params(async () => {
      handled = true;
      return "hello back";
    }));
    await adapter.start();
    const socket = await wait_for_socket(0);
    socket.fail_privmsg = true;
    const rejections: unknown[] = [];
    const on_rejection = (error: unknown): void => {
      rejections.push(error);
    };
    process.on("unhandledRejection", on_rejection);
    try {
      socket.emit(":viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #lobby :hello\r\n");
      await wait_for(() => handled === true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rejections).toEqual([]);
      socket.emit("PING :tmi.twitch.tv\r\n");
      await settle();
      expect(socket.sent).toContain("PONG :tmi.twitch.tv");
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", on_rejection);
      await adapter.stop();
    }
  });

  it("stays up when a PONG send throws on a closed socket", async () => {
    remember_env();
    process.env.LICH_TWITCH_OAUTH_TOKEN = "fixture-twitch-token";
    process.env.LICH_TWITCH_NICK = "lichbot";
    process.env.LICH_TWITCH_CHANNELS = "lobby";
    vi.stubGlobal("WebSocket", FakeSocket);
    const adapter = create_twitch_adapter(adapter_params(async () => "unused"));
    await adapter.start();
    const socket = await wait_for_socket(0);
    socket.fail_pong = true;
    const rejections: unknown[] = [];
    const on_rejection = (error: unknown): void => {
      rejections.push(error);
    };
    process.on("unhandledRejection", on_rejection);
    try {
      socket.emit("PING :tmi.twitch.tv\r\n");
      await settle();
      expect(rejections).toEqual([]);
      expect(socket.sent).not.toContain("PONG :tmi.twitch.tv");
      socket.fail_pong = false;
      socket.emit("PING :tmi.twitch.tv\r\n");
      await settle();
      expect(socket.sent).toContain("PONG :tmi.twitch.tv");
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", on_rejection);
      await adapter.stop();
    }
  });

  it("does not double the oauth prefix when the token already has one", async () => {
    remember_env();
    process.env.LICH_TWITCH_OAUTH_TOKEN = "oauth:already";
    process.env.LICH_TWITCH_NICK = "lichbot";
    process.env.LICH_TWITCH_CHANNELS = "lobby";
    vi.stubGlobal("WebSocket", FakeSocket);
    const adapter = create_twitch_adapter(adapter_params(async () => ""));
    await adapter.start();
    const socket = await wait_for_socket(0);
    expect(socket.sent).toContain("PASS oauth:already");
    expect(socket.sent.some((line) => line.includes("oauth:oauth:"))).toBe(false);
    await adapter.stop();
  });

  it("joins every non-empty channel and answers on the later one", async () => {
    remember_env();
    process.env.LICH_TWITCH_OAUTH_TOKEN = "fixture-twitch-token";
    process.env.LICH_TWITCH_NICK = "lichbot";
    process.env.LICH_TWITCH_CHANNELS = "Lobby, , Other";
    const seen: string[] = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    const adapter = create_twitch_adapter(adapter_params(async (_platform, channel, user, text) => {
      seen.push(`${channel}:${user}:${text}`);
      return "ok";
    }));
    await adapter.start();
    const socket = await wait_for_socket(0);
    expect(socket.sent.filter((line) => line.startsWith("JOIN "))).toEqual(["JOIN #lobby", "JOIN #other"]);
    expect(socket.sent.some((line) => line.startsWith("JOIN ") && line.includes("fixture-twitch-token"))).toBe(false);
    socket.emit(":viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #other :ping\r\n");
    const replies = (): string[] => socket.sent.filter((line) => line.startsWith("PRIVMSG #"));
    await wait_for(() => seen.length === 1 && replies().length === 1);
    expect(seen).toEqual(["other:viewer:ping"]);
    expect(replies()).toEqual(["PRIVMSG #other :ok"]);
    await adapter.stop();
  });

  it("splits a long reply at the cap and does not send a command or an empty chunk", async () => {
    remember_env();
    process.env.LICH_TWITCH_OAUTH_TOKEN = "fixture-twitch-token";
    process.env.LICH_TWITCH_NICK = "lichbot";
    process.env.LICH_TWITCH_CHANNELS = "lobby";
    expect(TWITCH_MESSAGE_CAP).toBe(450);
    vi.stubGlobal("WebSocket", FakeSocket);
    const head = "a".repeat(TWITCH_MESSAGE_CAP);
    let which = "ban";
    const adapter = create_twitch_adapter(adapter_params(async () => which === "ban" ? `${head}/ban everyone` : `${head}///`));
    await adapter.start();
    const socket = await wait_for_socket(0);
    const bodies = (): string[] =>
      socket.sent.filter((line) => line.startsWith("PRIVMSG #")).map((line) => line.slice(line.indexOf(" :") + 2));
    socket.emit(":viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #lobby :long\r\n");
    await wait_for(() => bodies().length === 1 && sleep_state.delays.includes(1600));
    expect(bodies()).toEqual([head]);
    release_sleep();
    await wait_for(() => bodies().length === 2);
    expect(bodies()).toEqual([head, "ban everyone"]);
    for (const body of bodies()) {
      expect(body.length).toBeLessThanOrEqual(TWITCH_MESSAGE_CAP);
      expect(body.startsWith("/")).toBe(false);
      expect(body.startsWith(".")).toBe(false);
    }
    which = "empty";
    socket.emit(":viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #lobby :slashes\r\n");
    await wait_for(() => bodies().length === 3 && sleep_state.delays.includes(1600));
    release_sleep();
    await wait_for(() => sleep_state.pending.length === 0);
    await settle();
    expect(bodies()).toEqual([head, "ban everyone", head]);
    await adapter.stop();
  });
});

describe("telegram inbound", () => {
  it("skips bots and chat-less updates, and treats a non-array result as empty", async () => {
    remember_env();
    process.env.LICH_TELEGRAM_BOT_TOKEN = "fixture-telegram-token";
    const seen: string[] = [];
    const sent: string[] = [];
    const polls = script_telegram_fetch(
      [
        { status: 200, body: { result: { bad: true } } },
        {
          status: 200,
          body: {
            result: [
              { update_id: 1, message: { text: "nope", chat: { id: 9 }, from: { id: 1, is_bot: true } } },
              { update_id: 2, message: { text: "orphan", from: { id: 2 } } },
              { update_id: 3, message: { chat: { id: 0 }, from: { id: 0 } } },
              { update_id: 4, message: { text: "hi", chat: { id: 7 }, from: { id: 4 } } },
            ],
          },
        },
      ],
      sent,
    );
    const adapter = create_telegram_adapter(adapter_params(async (_platform, chat, user, text) => {
      seen.push(`${chat}:${user}:${text}`);
      return `echo ${text}`;
    }));
    try {
      await adapter.start();
      await wait_for(() => sent.length === 2 && seen.length === 2);
      expect(sleep_state.delays).toEqual([]);
      expect(seen).toEqual(["0:0:media not supported yet", "7:4:hi"]);
      expect(sent.map((body) => JSON.parse(body) as { chat_id: string; text: string })).toEqual([
        { chat_id: "0", text: "echo media not supported yet" },
        { chat_id: "7", text: "echo hi" },
      ]);
    } finally {
      await adapter.stop();
      polls.allow_exit();
    }
  });

  it("backs off on a failed poll and resets after the next success", async () => {
    remember_env();
    process.env.LICH_TELEGRAM_BOT_TOKEN = "fixture-telegram-token";
    const sent: string[] = [];
    const polls = script_telegram_fetch(
      [
        { status: 500, body: {} },
        {
          status: 200,
          body: { result: [{ update_id: 1, message: { text: "hi", chat: { id: 3 }, from: { id: 8 } } }] },
        },
        { status: 502, body: {} },
      ],
      sent,
    );
    const adapter = create_telegram_adapter(adapter_params(async () => "ok"));
    try {
      await adapter.start();
      await wait_for(() => sleep_state.delays.length === 1);
      expect(sleep_state.delays).toEqual([TELEGRAM_BACKOFF_MS[0]]);
      release_sleep();
      await wait_for(() => sent.length === 1 && sleep_state.delays.length === 2);
      expect(sleep_state.delays).toEqual([TELEGRAM_BACKOFF_MS[0], TELEGRAM_BACKOFF_MS[0]]);
      expect(JSON.parse(sent[0] ?? "{}")).toEqual({ chat_id: "3", text: "ok" });
    } finally {
      await adapter.stop();
      release_sleep();
      polls.allow_exit();
    }
  });

  it("advances getUpdates past update_id 0 and keeps that offset when a later id is missing", async () => {
    remember_env();
    process.env.LICH_TELEGRAM_BOT_TOKEN = "fixture-telegram-token";
    const polls: string[] = [];
    const seen: string[] = [];
    let release_park = (): void => undefined;
    const parked = new Promise<void>((resolve) => {
      release_park = resolve;
    });
    vi.stubGlobal("fetch", async (url: unknown) => {
      const href = String(url);
      if (href.includes("getUpdates") !== true) {
        return new Response("{}", { status: 200 });
      }
      polls.push(href);
      const offset = new URL(href).searchParams.get("offset");
      if (polls.length >= 3) {
        await parked;
        return new Response(JSON.stringify({ result: [] }), { status: 200 });
      }
      if (offset === "0") {
        return new Response(
          JSON.stringify({
            result: [{ update_id: 0, message: { text: "once", chat: { id: 1 }, from: { id: 2 } } }],
          }),
          { status: 200 },
        );
      }
      if (offset === "1") {
        return new Response(
          JSON.stringify({
            result: [
              { update_id: 4, message: { text: "four", chat: { id: 1 }, from: { id: 2 } } },
              { message: { text: "no-id", chat: { id: 1 }, from: { id: 2 } } },
            ],
          }),
          { status: 200 },
        );
      }
      await parked;
      return new Response(JSON.stringify({ result: [] }), { status: 200 });
    });
    const adapter = create_telegram_adapter(adapter_params(async (_platform, chat, user, text) => {
      seen.push(`${chat}:${user}:${text}`);
      return "ok";
    }));
    const offsets = (): string[] => polls.map((href) => new URL(href).searchParams.get("offset") ?? "");
    try {
      await adapter.start();
      await wait_for(() => offsets().slice(0, 3).join(",") === "0,1,5" && seen.length === 3);
      expect(offsets().slice(0, 3)).toEqual(["0", "1", "5"]);
      expect(seen).toEqual(["1:2:once", "1:2:four", "1:2:no-id"]);
      expect(polls[0]).toContain("https://api.telegram.org/botfixture-telegram-token/getUpdates?");
      expect(polls[0]).toContain("timeout=50");
      expect(polls[0]?.split("fixture-telegram-token")).toHaveLength(2);
    } finally {
      await adapter.stop();
      release_park();
    }
  });

  it("keeps an empty text and uses the media placeholder only when text is nullish", async () => {
    remember_env();
    process.env.LICH_TELEGRAM_BOT_TOKEN = "fixture-telegram-token";
    const seen: string[] = [];
    const sent: string[] = [];
    const polls = script_telegram_fetch(
      [
        {
          status: 200,
          body: {
            result: [
              { update_id: 1, message: { text: "", chat: { id: "room" }, from: { id: "user" } } },
              { update_id: 2, message: { text: null, chat: { id: 4 }, from: { id: 5, is_bot: "true" } } },
              { update_id: 3, message: { text: "hi", chat: { id: 6 } } },
            ],
          },
        },
      ],
      sent,
    );
    const adapter = create_telegram_adapter(adapter_params(async (_platform, chat, user, text) => {
      seen.push(`${chat}:${user}:${JSON.stringify(text)}`);
      return text.length === 0 ? "" : `echo ${text}`;
    }));
    try {
      await adapter.start();
      await wait_for(() => seen.length === 3 && sent.length === 2);
      expect(seen).toEqual([
        "room:user:\"\"",
        "4:5:\"media not supported yet\"",
        "6:unknown:\"hi\"",
      ]);
      expect(sent.map((body) => JSON.parse(body) as { chat_id: string; text: string })).toEqual([
        { chat_id: "4", text: "echo media not supported yet" },
        { chat_id: "6", text: "echo hi" },
      ]);
    } finally {
      await adapter.stop();
      polls.allow_exit();
    }
  });
});
