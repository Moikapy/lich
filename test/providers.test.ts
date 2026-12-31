import { describe, expect, it } from "vitest";
import { AnthropicProvider } from "../src/providers/anthropic.js";
import { OpenAICompatProvider } from "../src/providers/openai.js";
import { ProviderError } from "../src/providers/types.js";
import type { ChatOptions, Message, ProviderConfig, ToolDefinition } from "../src/providers/types.js";

interface CapturedRequest {
  url: string;
  init: RequestInit;
}

interface MockReply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  text_body?: string;
}

const OPENAI_OK_BODY = {
  model: "gpt-test",
  choices: [
    {
      message: { role: "assistant", content: "hello there" },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
};

const SAMPLE_TOOL: ToolDefinition = {
  name: "list_dir",
  description: "List files in a directory",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "directory to list" } },
    required: ["path"],
  },
};

const SAMPLE_MESSAGES: Message[] = [
  { role: "system", content: "be terse" },
  { role: "user", content: "list files" },
  { role: "assistant", content: "", tool_calls: [{ id: "call_1", name: "list_dir", args: { path: "/data" } }] },
  { role: "tool", tool_call_id: "call_1", name: "list_dir", content: "a.txt" },
  { role: "tool", tool_call_id: "call_1", name: "list_dir", content: "b.txt", is_error: true },
];

function mock_fetch(responder: (request: CapturedRequest) => MockReply): {
  fetch_fn: typeof fetch;
  requests: CapturedRequest[];
} {
  const requests: CapturedRequest[] = [];
  const fetch_fn: typeof fetch = (input, init) => {
    const request: CapturedRequest = { url: String(input), init: init ?? {} };
    requests.push(request);
    const reply = responder(request);
    const body_text = reply.text_body ?? JSON.stringify(reply.body ?? {});
    return Promise.resolve(new Response(body_text, { status: reply.status, headers: reply.headers }));
  };
  return { fetch_fn, requests };
}

function openai_config(overrides?: Partial<ProviderConfig>): ProviderConfig {
  return { kind: "openai_compat", name: "openai-main", model: "gpt-test", api_key: "sk-test", ...overrides };
}

function anthropic_config(overrides?: Partial<ProviderConfig>): ProviderConfig {
  return { kind: "anthropic", name: "claude-main", model: "claude-test", api_key: "ak-test", ...overrides };
}

function request_json(request: CapturedRequest): Record<string, unknown> {
  const body_text = typeof request.init.body === "string" ? request.init.body : "";
  return JSON.parse(body_text) as Record<string, unknown>;
}

function request_headers(request: CapturedRequest): Record<string, string> {
  return request.init.headers as Record<string, string>;
}

function restore_env(name: string, saved: string | undefined): void {
  if (saved === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = saved;
  }
}

function as_record(value: unknown): Record<string, unknown> {
  expect(value).toBeTypeOf("object");
  return value as Record<string, unknown>;
}

function as_array(value: unknown): unknown[] {
  expect(Array.isArray(value)).toBe(true);
  return value as unknown[];
}

describe("openai compat provider", () => {
  it("maps messages, tool calls, and tools into the request body", async () => {
    const { fetch_fn, requests } = mock_fetch(() => ({ status: 200, body: OPENAI_OK_BODY }));
    const provider = new OpenAICompatProvider(openai_config({ fetch_fn }));
    const options: ChatOptions = { temperature: 0.2, max_tokens: 128 };
    await provider.chat(SAMPLE_MESSAGES, [SAMPLE_TOOL], options);
    expect(requests.length).toBe(1);
    const [first_request] = requests;
    expect(first_request?.url).toBe("https://api.openai.com/v1/chat/completions");
    if (first_request === undefined) {
      return;
    }
    expect(request_headers(first_request)["authorization"]).toBe("Bearer sk-test");
    const body = request_json(first_request);
    expect(body["model"]).toBe("gpt-test");
    expect(body["temperature"]).toBe(0.2);
    expect(body["max_tokens"]).toBe(128);
    expect(as_array(body["messages"])).toEqual([
      { role: "system", content: "be terse" },
      { role: "user", content: "list files" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "list_dir", arguments: '{"path":"/data"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "a.txt" },
      { role: "tool", tool_call_id: "call_1", content: "b.txt" },
    ]);
    expect(as_array(body["tools"])).toEqual([
      {
        type: "function",
        function: {
          name: "list_dir",
          description: "List files in a directory",
          parameters: SAMPLE_TOOL.parameters,
        },
      },
    ]);
  });

  it("uses a custom base_url without requiring an api key", async () => {
    const { fetch_fn, requests } = mock_fetch(() => ({ status: 200, body: OPENAI_OK_BODY }));
    const provider = new OpenAICompatProvider(
      openai_config({ name: "local", base_url: "http://127.0.0.1:9000/v1", api_key: undefined, fetch_fn }),
    );
    const result = await provider.chat([{ role: "user", content: "hi" }], []);
    expect(result.provider_name).toBe("local");
    const [first_request] = requests;
    expect(first_request?.url).toBe("http://127.0.0.1:9000/v1/chat/completions");
    if (first_request === undefined) {
      return;
    }
    expect(request_headers(first_request)["authorization"]).toBeUndefined();
  });

  it("parses the success response including tool calls, usage, and finish reason", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: {
        model: "gpt-test",
        choices: [
          {
            message: {
              role: "assistant",
              content: "doing it",
              tool_calls: [
                { id: "call_9", type: "function", function: { name: "list_dir", arguments: '{"path":"/x"}' } },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      },
    }));
    const provider = new OpenAICompatProvider(openai_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    expect(result.message.content).toBe("doing it");
    expect(result.message.tool_calls?.[0]).toEqual({
      id: "call_9",
      name: "list_dir",
      args: { path: "/x" },
    });
    expect(result.finish_reason).toBe("tool_calls");
    expect(result.usage).toEqual({ prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 });
    expect(result.model).toBe("gpt-test");
    expect(result.provider_name).toBe("openai-main");
  });

  it("gives tool calls without an id a unique non-empty id", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: {
        model: "gpt-test",
        choices: [
          {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                { type: "function", function: { name: "list_dir", arguments: "{}" } },
                { id: "", type: "function", function: { name: "read_file", arguments: "{}" } },
                { id: null, type: "function", function: { name: "list_dir", arguments: "{}" } },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
    }));
    const provider = new OpenAICompatProvider(openai_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    const ids = (result.message.tool_calls ?? []).map((call) => call.id);
    expect(ids).toHaveLength(3);
    expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(3);
  });

  it("drops a tool call without a name and leaves a note", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: {
        choices: [
          {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                { id: "missing", type: "function", function: { arguments: "{}" } },
                { id: "empty", type: "function", function: { name: "", arguments: "{}" } },
                { id: "blank", type: "function", function: { name: "  ", arguments: "{not json" } },
                { id: "null", type: "function", function: { name: null, arguments: "{}" } },
                { id: "ok", type: "function", function: { name: "list_dir", arguments: "{}" } },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
    }));
    const provider = new OpenAICompatProvider(openai_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    expect(result.message.tool_calls).toEqual([{ id: "ok", name: "list_dir", args: {} }]);
    expect(result.message.content.split("\n")).toEqual(Array(4).fill("[tool call without a name omitted]"));
  });

  it("does not execute a tool call whose arguments are a JSON array or scalar", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: {
        choices: [
          {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                { id: "bad", type: "function", function: { name: "list_dir", arguments: "[1]" } },
                { id: "ok", type: "function", function: { name: "list_dir", arguments: '{"path":"."}' } },
                { id: "num", type: "function", function: { name: "list_dir", arguments: "1" } },
                { id: "empty", type: "function", function: { name: "list_dir", arguments: [] } },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
    }));
    const provider = new OpenAICompatProvider(openai_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    expect(result.message.tool_calls).toEqual([{ id: "ok", name: "list_dir", args: { path: "." } }]);
    expect(result.message.content.split("[unparseable tool arguments]")).toHaveLength(4);
  });

  it("omits executable tool calls and appends a note when arguments do not parse", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: {
        choices: [
          {
            message: {
              role: "assistant",
              content: "trying",
              tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{not json" } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
    }));
    const provider = new OpenAICompatProvider(openai_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    expect(result.message.tool_calls).toBeUndefined();
    expect(result.message.content).toContain("[unparseable tool arguments]");
  });

  it("omits tool calls when finish_reason is length", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: {
        choices: [
          {
            message: {
              role: "assistant",
              content: "partial",
              tool_calls: [
                { id: "c1", type: "function", function: { name: "write_file", arguments: '{"path":"/x","content":"ab' } },
              ],
            },
            finish_reason: "length",
          },
        ],
      },
    }));
    const provider = new OpenAICompatProvider(openai_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    expect(result.finish_reason).toBe("length");
    expect(result.message.tool_calls).toBeUndefined();
    expect(result.message.content).toContain("[truncated tool call omitted]");
  });

  it("sends max_completion_tokens for reasoning models", async () => {
    const { fetch_fn, requests } = mock_fetch(() => ({ status: 200, body: OPENAI_OK_BODY }));
    const provider = new OpenAICompatProvider(openai_config({ model: "o3-mini", fetch_fn }));
    await provider.chat([{ role: "user", content: "hi" }], [], { max_tokens: 128, temperature: 0.2 });
    const body = request_json(requests[0]!);
    expect(body["max_completion_tokens"]).toBe(128);
    expect(body["max_tokens"]).toBeUndefined();
    expect(body["temperature"]).toBeUndefined();
  });

  it("maps 413 and tight context overflow, not bare token mentions", async () => {
    const overflow_mock = mock_fetch(() => ({
      status: 400,
      text_body: "prompt is too long: 200000 tokens > 200000 maximum",
    }));
    const overflow_provider = new OpenAICompatProvider(openai_config({ fetch_fn: overflow_mock.fetch_fn }));
    const overflow_failure = await overflow_provider.chat([{ role: "user", content: "go" }], []).catch((e: unknown) => e);
    expect((overflow_failure as ProviderError).kind).toBe("overflow");

    const payload_mock = mock_fetch(() => ({
      status: 400,
      text_body: "unknown field max_tokens; use max_completion_tokens",
    }));
    const payload_provider = new OpenAICompatProvider(openai_config({ fetch_fn: payload_mock.fetch_fn }));
    const payload_failure = await payload_provider.chat([{ role: "user", content: "go" }], []).catch((e: unknown) => e);
    expect((payload_failure as ProviderError).kind).toBe("bad_request");

    const too_large_mock = mock_fetch(() => ({ status: 413, text_body: "payload too large" }));
    const too_large_provider = new OpenAICompatProvider(openai_config({ fetch_fn: too_large_mock.fetch_fn }));
    const too_large_failure = await too_large_provider.chat([{ role: "user", content: "go" }], []).catch((e: unknown) => e);
    expect((too_large_failure as ProviderError).kind).toBe("overflow");
  });

  it("defaults usage to zeros and unknown finish reasons", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: { choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "weird" }] },
    }));
    const provider = new OpenAICompatProvider(openai_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], []);
    expect(result.usage).toEqual({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
    expect(result.finish_reason).toBe("unknown");
  });

  it("maps 429 with a numeric Retry-After header to rate_limit", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 429,
      body: { error: { message: "slow down" } },
      headers: { "retry-after": "2" },
    }));
    const provider = new OpenAICompatProvider(openai_config({ fetch_fn }));
    const failure = await provider.chat([{ role: "user", content: "go" }], []).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderError);
    const provider_error = failure as ProviderError;
    expect(provider_error.kind).toBe("rate_limit");
    expect(provider_error.retry_after_ms).toBe(2000);
    expect(provider_error.status).toBe(429);
  });

  it("maps 401 to auth and a context-heavy 400 to overflow", async () => {
    const auth_mock = mock_fetch(() => ({ status: 401, body: { error: { message: "bad key" } } }));
    const auth_provider = new OpenAICompatProvider(openai_config({ fetch_fn: auth_mock.fetch_fn }));
    const auth_failure = await auth_provider.chat([{ role: "user", content: "go" }], []).catch((e: unknown) => e);
    expect((auth_failure as ProviderError).kind).toBe("auth");

    const overflow_mock = mock_fetch(() => ({
      status: 400,
      text_body: "prompt is too long: 200000 tokens > 200000 maximum",
    }));
    const overflow_provider = new OpenAICompatProvider(openai_config({ fetch_fn: overflow_mock.fetch_fn }));
    const overflow_failure = await overflow_provider.chat([{ role: "user", content: "go" }], []).catch((e: unknown) => e);
    expect((overflow_failure as ProviderError).kind).toBe("overflow");
  });

  it("treats 5xx as transient rate_limit while preserving status", async () => {
    const { fetch_fn } = mock_fetch(() => ({ status: 503, text_body: "upstream unavailable" }));
    const provider = new OpenAICompatProvider(openai_config({ fetch_fn }));
    const failure = await provider.chat([{ role: "user", content: "go" }], []).catch((e: unknown) => e);
    const provider_error = failure as ProviderError;
    expect(provider_error.kind).toBe("rate_limit");
    expect(provider_error.status).toBe(503);
  });

  it("passes an abort signal through to the underlying fetch", async () => {
    const { fetch_fn, requests } = mock_fetch(() => ({ status: 200, body: OPENAI_OK_BODY }));
    const provider = new OpenAICompatProvider(openai_config({ fetch_fn, timeout_ms: 5000 }));
    await provider.chat([{ role: "user", content: "go" }], []);
    const [first_request] = requests;
    expect(first_request?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("treats only anchored reasoning model names as completion-token models", async () => {
    const cases = [
      { model: "O1-preview", completion: true },
      { model: "gpt-5-mini", completion: true },
      { model: "notgpt-5", completion: false },
      { model: "gpt-4.1", completion: false },
    ];
    for (const entry of cases) {
      const { fetch_fn, requests } = mock_fetch(() => ({ status: 200, body: OPENAI_OK_BODY }));
      const provider = new OpenAICompatProvider(openai_config({ model: entry.model, fetch_fn }));
      await provider.chat([{ role: "user", content: "hi" }], [], { max_tokens: 128, temperature: 0.4 });
      const body = request_json(requests[0]!);
      if (entry.completion === true) {
        expect(body["max_completion_tokens"]).toBe(128);
        expect(body["max_tokens"]).toBeUndefined();
        expect(body["temperature"]).toBeUndefined();
      } else {
        expect(body["max_tokens"]).toBe(128);
        expect(body["temperature"]).toBe(0.4);
        expect(body["max_completion_tokens"]).toBeUndefined();
      }
    }
  });

  it("treats an empty arguments string as {} and drops JSON null", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: {
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "c-empty", type: "function", function: { name: "list_dir", arguments: "" } },
                { id: "c-null", type: "function", function: { name: "list_dir", arguments: "null" } },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 3 },
      },
    }));
    const provider = new OpenAICompatProvider(openai_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    expect(result.message.content).toBe("[unparseable tool arguments]");
    expect(result.message.tool_calls).toEqual([{ id: "c-empty", name: "list_dir", args: {} }]);
    expect(result.usage).toEqual({ prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });
  });

  it("keeps an explicit zero usage total and rejects a success body with no message", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: {
        choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 0 },
      },
    }));
    const provider = new OpenAICompatProvider(openai_config({ fetch_fn }));
    const kept = await provider.chat([{ role: "user", content: "go" }], []);
    expect(kept.usage).toEqual({ prompt_tokens: 4, completion_tokens: 1, total_tokens: 0 });

    const empty = mock_fetch(() => ({ status: 200, body: { choices: [] } }));
    const empty_failure = await new OpenAICompatProvider(openai_config({ fetch_fn: empty.fetch_fn }))
      .chat([{ role: "user", content: "go" }], [])
      .catch((error: unknown) => error);
    expect(empty_failure).toBeInstanceOf(ProviderError);
    expect((empty_failure as ProviderError).kind).toBe("bad_request");

    const missing_message = mock_fetch(() => ({ status: 200, body: { choices: [{ finish_reason: "stop" }] } }));
    const missing = await new OpenAICompatProvider(openai_config({ fetch_fn: missing_message.fetch_fn }))
      .chat([{ role: "user", content: "go" }], [])
      .catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(ProviderError);
    expect((missing as ProviderError).kind).toBe("bad_request");
  });

  it("sends OPENAI_API_KEY only on the well-known host", async () => {
    const saved = process.env["OPENAI_API_KEY"];
    const marker = "env-openai-marker";
    process.env["OPENAI_API_KEY"] = marker;
    try {
      const official = mock_fetch(() => ({ status: 200, body: OPENAI_OK_BODY }));
      await new OpenAICompatProvider(openai_config({ api_key: undefined, fetch_fn: official.fetch_fn })).chat(
        [{ role: "user", content: "hi" }],
        [],
      );
      expect(official.requests[0]?.url).toBe("https://api.openai.com/v1/chat/completions");
      expect(request_headers(official.requests[0]!).authorization).toBe(`Bearer ${marker}`);

      const folded = mock_fetch(() => ({ status: 200, body: OPENAI_OK_BODY }));
      await new OpenAICompatProvider(
        openai_config({ api_key: "", base_url: "https://API.OPENAI.COM/v1", fetch_fn: folded.fetch_fn }),
      ).chat([{ role: "user", content: "hi" }], []);
      expect(request_headers(folded.requests[0]!).authorization).toBe(`Bearer ${marker}`);

      const default_port = mock_fetch(() => ({ status: 200, body: OPENAI_OK_BODY }));
      await new OpenAICompatProvider(
        openai_config({ api_key: undefined, base_url: "https://api.openai.com:443/v1", fetch_fn: default_port.fetch_fn }),
      ).chat([{ role: "user", content: "hi" }], []);
      expect(request_headers(default_port.requests[0]!).authorization).toBe(`Bearer ${marker}`);

      const explicit = mock_fetch(() => ({ status: 200, body: OPENAI_OK_BODY }));
      await new OpenAICompatProvider(openai_config({ api_key: "sk-explicit", fetch_fn: explicit.fetch_fn })).chat(
        [{ role: "user", content: "hi" }],
        [],
      );
      expect(request_headers(explicit.requests[0]!).authorization).toBe("Bearer sk-explicit");
      expect(JSON.stringify(explicit.requests[0]).includes(marker)).toBe(false);

      for (const base_url of [
        "https://api.openai.com.evil.example/v1",
        "https://user:pass@evil.example/v1",
        "https://api.openai.com:8443/v1",
      ]) {
        const diverted = mock_fetch(() => ({ status: 200, body: OPENAI_OK_BODY }));
        await new OpenAICompatProvider(
          openai_config({ api_key: undefined, base_url, fetch_fn: diverted.fetch_fn }),
        ).chat([{ role: "user", content: "hi" }], []);
        const captured = diverted.requests[0];
        expect(captured?.url).toBe(`${base_url}/chat/completions`);
        expect(request_headers(captured!).authorization).toBeUndefined();
        expect(JSON.stringify(captured).includes(marker)).toBe(false);
      }
    } finally {
      restore_env("OPENAI_API_KEY", saved);
    }
  });

  it("does not call fetch when the well-known host has no key, and a blank named env stays off a custom host", async () => {
    const named = "LICH_OPENAI_NAMED_TEST";
    const saved = { named: process.env[named], well: process.env["OPENAI_API_KEY"] };
    delete process.env["OPENAI_API_KEY"];
    delete process.env[named];
    try {
      const missing = mock_fetch(() => ({ status: 200, body: OPENAI_OK_BODY }));
      const missing_error = await new OpenAICompatProvider(
        openai_config({ api_key: undefined, fetch_fn: missing.fetch_fn }),
      )
        .chat([{ role: "user", content: "hi" }], [])
        .catch((error: unknown) => error);
      expect(missing_error).toBeInstanceOf(ProviderError);
      expect(missing_error).toMatchObject({ kind: "auth", provider_name: "openai-main" });
      expect(missing.requests).toHaveLength(0);

      process.env["OPENAI_API_KEY"] = "";
      const blank = mock_fetch(() => ({ status: 200, body: OPENAI_OK_BODY }));
      const blank_error = await new OpenAICompatProvider(openai_config({ api_key: "", fetch_fn: blank.fetch_fn }))
        .chat([{ role: "user", content: "hi" }], [])
        .catch((error: unknown) => error);
      expect(blank_error).toMatchObject({ kind: "auth" });
      expect(blank.requests).toHaveLength(0);

      process.env[named] = "";
      process.env["OPENAI_API_KEY"] = "env-openai-marker";
      const well_known = mock_fetch(() => ({ status: 200, body: OPENAI_OK_BODY }));
      await new OpenAICompatProvider(openai_config({
        api_key: undefined,
        api_key_env: named,
        fetch_fn: well_known.fetch_fn,
      })).chat([{ role: "user", content: "hi" }], []);
      expect(request_headers(well_known.requests[0]!).authorization).toBe("Bearer env-openai-marker");

      const custom = mock_fetch(() => ({ status: 200, body: OPENAI_OK_BODY }));
      await new OpenAICompatProvider(openai_config({
        api_key: undefined,
        api_key_env: named,
        base_url: "http://127.0.0.1:9/v1",
        fetch_fn: custom.fetch_fn,
      })).chat([{ role: "user", content: "hi" }], []);
      expect(custom.requests[0]?.url).toBe("http://127.0.0.1:9/v1/chat/completions");
      expect(request_headers(custom.requests[0]!).authorization).toBeUndefined();
      expect(JSON.stringify(request_headers(custom.requests[0]!)).includes("env-openai-marker")).toBe(false);
    } finally {
      restore_env(named, saved.named);
      restore_env("OPENAI_API_KEY", saved.well);
    }
  });
});

describe("anthropic provider", () => {
  it("extracts system text and merges consecutive tool messages into one user turn", async () => {
    const { fetch_fn, requests } = mock_fetch(() => ({
      status: 200,
      body: {
        model: "claude-test",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn, send_temperature: true }));
    await provider.chat(SAMPLE_MESSAGES, [SAMPLE_TOOL], { temperature: 0.1, max_tokens: 256 });
    expect(requests.length).toBe(1);
    const [first_request] = requests;
    expect(first_request?.url).toBe("https://api.anthropic.com/v1/messages");
    if (first_request === undefined) {
      return;
    }
    const headers = request_headers(first_request);
    expect(headers["x-api-key"]).toBe("ak-test");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers["content-type"]).toBe("application/json");
    const body = request_json(first_request);
    expect(body["system"]).toBe("be terse");
    expect(body["max_tokens"]).toBe(256);
    expect(body["temperature"]).toBe(0.1);
    expect(as_array(body["messages"])).toEqual([
      { role: "user", content: [{ type: "text", text: "list files" }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_1", name: "list_dir", input: { path: "/data" } }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: [{ type: "text", text: "a.txt" }],
          },
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: [{ type: "text", text: "b.txt" }],
            is_error: true,
          },
        ],
      },
    ]);
    expect(as_array(body["tools"])).toEqual([
      {
        name: "list_dir",
        description: "List files in a directory",
        input_schema: SAMPLE_TOOL.parameters,
      },
    ]);
  });

  it("folds consecutive user messages into one turn", async () => {
    const { fetch_fn, requests } = mock_fetch(() => ({
      status: 200,
      body: {
        model: "claude-test",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
    const summary = "[context summary of earlier turns]\nsummary\n[end summary]";
    await provider.chat(
      [
        { role: "user", content: summary },
        { role: "user", content: "latest question" },
        { role: "assistant", content: "", tool_calls: [{ id: "call_9", name: "list_dir", args: { path: "." } }] },
        { role: "tool", tool_call_id: "call_9", name: "list_dir", content: "notes.txt" },
        { role: "user", content: "follow up" },
      ],
      [],
    );
    const [first_request] = requests;
    expect(first_request).toBeDefined();
    if (first_request === undefined) {
      return;
    }
    const body = request_json(first_request);
    expect(as_array(body["messages"])).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: summary },
          { type: "text", text: "latest question" },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_9", name: "list_dir", input: { path: "." } }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_9",
            content: [{ type: "text", text: "notes.txt" }],
          },
          { type: "text", text: "follow up" },
        ],
      },
    ]);
  });

  it("folds users separated only by system text and stops the fold at an assistant turn", async () => {
    const { fetch_fn, requests } = mock_fetch(() => ({
      status: 200,
      body: {
        model: "claude-test",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
    await provider.chat(
      [
        { role: "system", content: "be terse" },
        { role: "user", content: "summary" },
        { role: "system", content: "stay terse" },
        { role: "user", content: "question" },
        { role: "assistant", content: "answer" },
        { role: "user", content: "again" },
      ],
      [],
    );
    const [first_request] = requests;
    expect(first_request).toBeDefined();
    if (first_request === undefined) {
      return;
    }
    const body = request_json(first_request);
    expect(body["system"]).toBe("be terse\nstay terse");
    expect(as_array(body["messages"])).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "summary" },
          { type: "text", text: "question" },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: [{ type: "text", text: "again" }] },
    ]);
  });

  it("parses text plus tool_use blocks and maps usage and stop reasons", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: {
        model: "claude-test",
        content: [
          { type: "text", text: "thinking" },
          { type: "text", text: "more" },
          { type: "tool_use", id: "tu_1", name: "list_dir", input: { path: "/data" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 9, output_tokens: 11 },
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    expect(result.message.content).toBe("thinking\nmore");
    expect(result.message.tool_calls?.[0]).toEqual({
      id: "tu_1",
      name: "list_dir",
      args: { path: "/data" },
    });
    expect(result.finish_reason).toBe("tool_calls");
    expect(result.usage).toEqual({ prompt_tokens: 9, completion_tokens: 11, total_tokens: 20 });
    expect(result.model).toBe("claude-test");
  });

  it("maps max_tokens and end_turn stop reasons", async () => {
    const run_case = async (stop_reason: string): Promise<string> => {
      const { fetch_fn } = mock_fetch(() => ({
        status: 200,
        body: {
          content: [{ type: "text", text: "partial" }],
          stop_reason,
          usage: { input_tokens: 1, output_tokens: 2 },
        },
      }));
      const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
      const result = await provider.chat([{ role: "user", content: "go" }], []);
      return result.finish_reason;
    };
    expect(await run_case("max_tokens")).toBe("length");
    expect(await run_case("end_turn")).toBe("stop");
    expect(await run_case("something_else")).toBe("unknown");
  });

  it("does not execute a tool_use block whose input is an array or null", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: {
        content: [
          { type: "tool_use", id: "bad", name: "list_dir", input: ["."] },
          { type: "tool_use", id: "ok", name: "list_dir", input: { path: "." } },
          { type: "tool_use", id: "nil", name: "list_dir", input: null },
        ],
        stop_reason: "tool_use",
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    expect(result.message.tool_calls).toEqual([{ id: "ok", name: "list_dir", args: { path: "." } }]);
    expect(result.message.content.split("[unparseable tool arguments]")).toHaveLength(3);
  });

  it("drops a tool_use block without a name and tells the model in the replayed turn", async () => {
    const { fetch_fn, requests } = mock_fetch(() => ({
      status: 200,
      body: {
        content: [
          { type: "thinking", thinking: "hm", signature: "sig" },
          { type: "tool_use", id: "missing", input: {} },
          { type: "tool_use", id: "blank", name: " ", input: {} },
        ],
        stop_reason: "tool_use",
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
    const first = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    expect(first.message.tool_calls).toBeUndefined();
    const note = "[tool call without a name omitted]";
    expect(first.message.content).toBe(`${note}\n${note}`);

    await provider.chat([{ role: "user", content: "go" }, first.message, { role: "user", content: "again" }], [SAMPLE_TOOL]);
    const replayed = request_json(requests[1]!) as { messages: Array<{ content: unknown }> };
    expect(replayed.messages[1]!.content).toEqual([
      { type: "thinking", thinking: "hm", signature: "sig" },
      { type: "text", text: note },
      { type: "text", text: note },
    ]);
  });

  it("gives tool_use blocks without an id a unique non-empty id", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: {
        content: [
          { type: "tool_use", name: "list_dir", input: {} },
          { type: "tool_use", id: "", name: "list_dir", input: {} },
        ],
        stop_reason: "tool_use",
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    const ids = (result.message.tool_calls ?? []).map((call) => call.id);
    expect(ids).toHaveLength(2);
    expect(ids.every((id) => /^[a-zA-Z0-9_-]+$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(2);
  });

  it("omits executable tool calls when tool_use input is not an object", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: {
        content: [{ type: "tool_use", id: "tu_2", name: "f", input: "not-an-object" }],
        stop_reason: "tool_use",
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    expect(result.message.tool_calls).toBeUndefined();
    expect(result.message.content).toContain("[unparseable tool arguments]");
  });

  it("defaults max_tokens to 16384 and omits temperature unless send_temperature", async () => {
    const { fetch_fn, requests } = mock_fetch(() => ({
      status: 200,
      body: {
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
    await provider.chat([{ role: "user", content: "hi" }], [], { temperature: 0.7 });
    const body = request_json(requests[0]!);
    expect(body["max_tokens"]).toBe(16384);
    expect(body["temperature"]).toBeUndefined();
  });

  it("omits tool calls when stop_reason is max_tokens", async () => {
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: {
        content: [{ type: "tool_use", id: "tu_3", name: "write_file", input: { path: "/x", content: "ab" } }],
        stop_reason: "max_tokens",
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    expect(result.finish_reason).toBe("length");
    expect(result.message.tool_calls).toBeUndefined();
    expect(result.message.content).toContain("[truncated tool call omitted]");
  });

  it("maps real Anthropic overflow bodies on 400", async () => {
    const prompt_mock = mock_fetch(() => ({
      status: 400,
      text_body: "prompt is too long: 200000 tokens > 200000 maximum",
    }));
    const prompt_provider = new AnthropicProvider(anthropic_config({ fetch_fn: prompt_mock.fetch_fn }));
    const prompt_failure = await prompt_provider.chat([{ role: "user", content: "go" }], []).catch((e: unknown) => e);
    expect((prompt_failure as ProviderError).kind).toBe("overflow");

    const limit_mock = mock_fetch(() => ({
      status: 400,
      text_body: "input length and max_tokens exceed context limit: 190000 + 16384 > 200000",
    }));
    const limit_provider = new AnthropicProvider(anthropic_config({ fetch_fn: limit_mock.fetch_fn }));
    const limit_failure = await limit_provider.chat([{ role: "user", content: "go" }], []).catch((e: unknown) => e);
    expect((limit_failure as ProviderError).kind).toBe("overflow");
  });

  it("preserves thinking blocks on round-trip via provider_content", async () => {
    const thinking_block = {
      type: "thinking",
      thinking: "plan steps",
      signature: "sig_abc",
    };
    const { fetch_fn, requests } = mock_fetch(() => ({
      status: 200,
      body: {
        content: [
          thinking_block,
          { type: "text", text: "done" },
          { type: "tool_use", id: "tu_t", name: "list_dir", input: { path: "/" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 1, output_tokens: 2 },
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    expect(result.message.provider_content?.[0]).toEqual(thinking_block);
    expect(result.message.tool_calls?.[0]?.name).toBe("list_dir");
    await provider.chat(
      [
        { role: "user", content: "go" },
        result.message,
        { role: "tool", tool_call_id: "tu_t", name: "list_dir", content: "ok" },
      ],
      [SAMPLE_TOOL],
    );
    const replay = as_array(request_json(requests[1]!)["messages"]);
    const assistant_turn = as_record(replay[1]);
    expect(as_array(assistant_turn["content"])[0]).toEqual(thinking_block);
  });

  it("drops whitespace-only text from provider_content while keeping thinking", async () => {
    const thinking_block = {
      type: "thinking",
      thinking: "plan",
      signature: "sig_ws",
    };
    const { fetch_fn, requests } = mock_fetch(() => ({
      status: 200,
      body: {
        content: [thinking_block, { type: "text", text: "  \n" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], []);
    expect(result.message.provider_content).toEqual([thinking_block]);
    await provider.chat([{ role: "user", content: "go" }, result.message, { role: "user", content: "again" }], []);
    const replay = as_array(request_json(requests[1]!)["messages"]);
    const assistant_turn = as_record(replay[1]);
    expect(as_array(assistant_turn["content"])).toEqual([thinking_block]);
  });

  it("keeps thinking in provider_content when max_tokens drops tool_use", async () => {
    const thinking_block = {
      type: "thinking",
      thinking: "plan",
      signature: "sig_len",
    };
    const { fetch_fn } = mock_fetch(() => ({
      status: 200,
      body: {
        content: [
          thinking_block,
          { type: "tool_use", id: "tu_len", name: "list_dir", input: { path: "/" } },
        ],
        stop_reason: "max_tokens",
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], [SAMPLE_TOOL]);
    expect(result.finish_reason).toBe("length");
    expect(result.message.tool_calls).toBeUndefined();
    expect(result.message.provider_content).toEqual([thinking_block]);
    expect(result.message.content).toContain("[truncated tool call omitted]");
  });

  it("throws auth without calling fetch when no api key is configured", async () => {
    const saved_key = process.env["ANTHROPIC_API_KEY"];
    delete process.env["ANTHROPIC_API_KEY"];
    try {
      const { fetch_fn, requests } = mock_fetch(() => ({ status: 200, body: {} }));
      const provider = new AnthropicProvider({ kind: "anthropic", name: "claude-nokey", model: "claude-test", fetch_fn });
      const failure = await provider.chat([{ role: "user", content: "hi" }], []).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ProviderError);
      expect((failure as ProviderError).kind).toBe("auth");
      expect(requests.length).toBe(0);
    } finally {
      if (saved_key !== undefined) {
        process.env["ANTHROPIC_API_KEY"] = saved_key;
      }
    }
  });

  it("never emits empty text blocks for blank user, tool, or assistant content", async () => {
    const { fetch_fn, requests } = mock_fetch(() => ({
      status: 200,
      body: {
        model: "claude-test",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
    await provider.chat(
      [
        { role: "user", content: "" },
        { role: "assistant", content: "" },
        { role: "user", content: "retry" },
        { role: "assistant", content: "", tool_calls: [{ id: "call_1", name: "list_dir", args: { path: "/" } }] },
        { role: "tool", tool_call_id: "call_1", name: "list_dir", content: "" },
      ],
      [SAMPLE_TOOL],
    );
    const body = request_json(requests[0]!);
    expect(as_array(body["messages"])).toEqual([
      { role: "user", content: [{ type: "text", text: "(empty)" }] },
      { role: "assistant", content: [{ type: "text", text: "(empty)" }] },
      { role: "user", content: [{ type: "text", text: "retry" }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_1", name: "list_dir", input: { path: "/" } }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: [{ type: "text", text: "(empty)" }],
          },
        ],
      },
    ]);
  });

  it("clamps temperature to 1 when send_temperature is on", async () => {
    const { fetch_fn, requests } = mock_fetch(() => ({
      status: 200,
      body: {
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn, send_temperature: true }));
    await provider.chat([{ role: "user", content: "hi" }], [], { temperature: 1.7, max_tokens: 32 });
    expect(request_json(requests[0]!)["temperature"]).toBe(1);
    await provider.chat([{ role: "user", content: "hi" }], [], { temperature: 0, max_tokens: 32 });
    expect(request_json(requests[1]!)["temperature"]).toBe(0);
  });

  it("replays a redacted_thinking block verbatim and does not treat it as text", async () => {
    const redacted_block = { type: "redacted_thinking", data: "opaque-blob" };
    const { fetch_fn, requests } = mock_fetch(() => ({
      status: 200,
      body: {
        content: [redacted_block, { type: "text", text: "done" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    const provider = new AnthropicProvider(anthropic_config({ fetch_fn }));
    const result = await provider.chat([{ role: "user", content: "go" }], []);
    expect(result.message.content).toBe("done");
    expect(result.message.content.includes("opaque-blob")).toBe(false);
    expect(result.message.provider_content?.[0]).toEqual(redacted_block);
    await provider.chat([{ role: "user", content: "go" }, result.message, { role: "user", content: "again" }], []);
    const replay = as_array(request_json(requests[1]!)["messages"]);
    const assistant_turn = as_record(replay[1]);
    expect(as_array(assistant_turn["content"])[0]).toEqual(redacted_block);
  });

  it("reads ANTHROPIC_API_KEY when unset, rejects a blank key, and does not fall through a blank override", async () => {
    const saved_key = process.env["ANTHROPIC_API_KEY"];
    const named = "LICH_ANTHROPIC_NAMED_TEST";
    const saved_named = process.env[named];
    process.env["ANTHROPIC_API_KEY"] = "env-claude-marker";
    delete process.env[named];
    try {
      const from_env = mock_fetch(() => ({
        status: 200,
        body: { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" },
      }));
      const provider = new AnthropicProvider({
        kind: "anthropic",
        name: "claude-env",
        model: "claude-test",
        fetch_fn: from_env.fetch_fn,
      });
      const result = await provider.chat([{ role: "user", content: "hi" }], []);
      expect(result.message.content).toBe("ok");
      expect(request_headers(from_env.requests[0]!)["x-api-key"]).toBe("env-claude-marker");

      process.env["ANTHROPIC_API_KEY"] = "";
      const blank = mock_fetch(() => ({ status: 200, body: {} }));
      const blank_failure = await new AnthropicProvider(anthropic_config({ api_key: undefined, fetch_fn: blank.fetch_fn }))
        .chat([{ role: "user", content: "hi" }], [])
        .catch((error: unknown) => error);
      expect(blank_failure).toBeInstanceOf(ProviderError);
      expect((blank_failure as ProviderError).kind).toBe("auth");
      expect(blank.requests).toHaveLength(0);

      process.env[named] = "";
      process.env["ANTHROPIC_API_KEY"] = "env-claude-marker";
      const blank_named = mock_fetch(() => ({ status: 200, body: {} }));
      const blank_named_failure = await new AnthropicProvider(anthropic_config({
        api_key: undefined,
        api_key_env: named,
        fetch_fn: blank_named.fetch_fn,
      })).chat([{ role: "user", content: "hi" }], []).catch((error: unknown) => error);
      expect(blank_named_failure).toBeInstanceOf(ProviderError);
      expect((blank_named_failure as ProviderError).kind).toBe("auth");
      expect(blank_named.requests).toHaveLength(0);

      process.env[named] = "named-claude-marker";
      const explicit = mock_fetch(() => ({
        status: 200,
        body: { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" },
      }));
      await new AnthropicProvider(anthropic_config({
        api_key: "explicit-claude",
        api_key_env: named,
        fetch_fn: explicit.fetch_fn,
      })).chat([{ role: "user", content: "hi" }], []);
      const explicit_headers = request_headers(explicit.requests[0]!);
      expect(explicit_headers["x-api-key"]).toBe("explicit-claude");
      expect(JSON.stringify(explicit_headers).includes("named-claude-marker")).toBe(false);
      expect(JSON.stringify(explicit_headers).includes("env-claude-marker")).toBe(false);
    } finally {
      restore_env("ANTHROPIC_API_KEY", saved_key);
      restore_env(named, saved_named);
    }
  });
});