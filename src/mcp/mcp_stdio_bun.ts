import { create_line_queue, type LineQueue } from "./mcp_lines.js";
import { failed_child, spawn_failure, type LineChild } from "./mcp_child.js";

const PIPE_CLOSED = "mcp closed the pipe";

interface BunStdioPipes {
  stdin: BunFileSink;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  kill(): void;
}

interface PipeState {
  failure?: string;
}

/** Attach a rejection handler before anything else can throw and orphan it. */
function watch_settled(result: unknown, on_error: () => void): void {
  if (result instanceof Promise) {
    result.catch(() => {
      on_error();
    });
  }
}

function note_closed(state: PipeState, queue: LineQueue): void {
  state.failure ??= PIPE_CLOSED;
  queue.close();
}

/**
 * Line child over already-open Bun pipes. A dead child's pending `write` /
 * `flush` rejects; that must not be an unhandled rejection (Node attaches
 * `stdin` "error" for the same EPIPE).
 */
export function bun_pipes_child(pipes: BunStdioPipes): LineChild {
  const queue = create_line_queue();
  const state: PipeState = {};
  const closed = (): void => {
    note_closed(state, queue);
  };
  void pump_stdout(pipes.stdout, queue).catch(closed);
  void drain_stderr(pipes.stderr).catch(() => undefined);
  return {
    write_line(line: string): void {
      try {
        watch_settled(pipes.stdin.write(`${line}\n`), closed);
        watch_settled(pipes.stdin.flush(), closed);
      } catch {
        closed();
      }
    },
    read_line(): Promise<string | undefined> {
      return queue.read();
    },
    stop(): void {
      pipes.kill();
    },
    failed(): string | undefined {
      return state.failure;
    },
  };
}

async function pump_stdout(stream: ReadableStream<Uint8Array>, queue: LineQueue): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const next = await reader.read();
    if (next.done === true) {
      if (buffer.length > 0) {
        queue.push(buffer);
      }
      queue.close();
      return;
    }
    buffer += decoder.decode(next.value, { stream: true });
    const parts = buffer.split("\n");
    buffer = parts.pop() ?? "";
    for (const part of parts) {
      queue.push(part);
    }
  }
}

async function drain_stderr(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  while ((await reader.read()).done === false) {
    continue;
  }
}

function bun_child_env(extra: Record<string, string> | undefined): Record<string, string> | undefined {
  if (extra === undefined) {
    return undefined;
  }
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") {
      merged[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    merged[key] = value;
  }
  return merged;
}

export function bun_line_child(command: string, args: readonly string[], env?: Record<string, string>): LineChild {
  try {
    const options = { stdin: "pipe" as const, stdout: "pipe" as const, stderr: "pipe" as const };
    const merged = bun_child_env(env);
    const child =
      merged === undefined
        ? Bun.spawn([command, ...args], options)
        : Bun.spawn([command, ...args], { ...options, env: merged });
    return bun_pipes_child(child);
  } catch (error) {
    const coded = error as { code?: string };
    return failed_child(spawn_failure(coded.code));
  }
}
