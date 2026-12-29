/**
 * Root ink component for the lich TUI: wires agent events into the UI state
 * machine, drives agent.run with history continuity, and lays out header,
 * transcript, status bar, and the command input row.
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Box, Text } from "ink";
import type { Agent, AgentRunResult } from "../agent/agent.js";
import { history_after_abort, history_after_run_error } from "../agent/loop.js";
import type { AgentEvent } from "../agent/events.js";
import type { AgentConfig } from "../agent/config.js";
import type { Message } from "../providers/types.js";
import type { SessionHandle } from "../session/store.js";
import { LICH_VERSION } from "../index.js";
import type { ThemeSpec } from "../util/lore.js";
import { readdir, stat } from "node:fs/promises";
import { load_resume_view, open_tui_resume_fork } from "./load_resume.js";
import {
  apply_event,
  apply_run_result,
  compress_notice_block,
  error_notice_block,
  help_block,
  HISTORY_CAP,
  INITIAL_UI_STATE,
  chat_provider,
  model_label_block,
  parse_command,
  tui_banner_text,
  resume_banner_count,
  resume_banner_line,
  resume_missing_args_block,
  result_preview_text,
  run_notice_blocks,
  session_list_block,
  split_history_blocks,
  tool_result_block,
  unknown_command_block,
  usage_notice_block,
  type HistoryBlock,
  type ParsedInput,
  type SessionEntryInfo,
  type UiState,
} from "./state.js";
import { MessageView } from "./message_view.js";
import { StatusBar } from "./status_bar.js";
import { CommandBar } from "./command_bar.js";

const SESSION_LIST_CAP = 10;

type SlashInput = Extract<ParsedInput, { kind: "slash" }>;
type AddBlocks = (added: readonly HistoryBlock[]) => void;
type SetUiState = Dispatch<SetStateAction<UiState>>;
type SetBlocks = Dispatch<SetStateAction<readonly HistoryBlock[]>>;
type SetHistory = (messages: readonly Message[]) => void;

interface AgentRunControls {
  readonly start_message_run: (text: string) => void;
  readonly cancel_run: () => void;
  readonly set_history: SetHistory;
  readonly adopt_session: (handle: SessionHandle) => void;
}

/**
 * Map one agent event to optional transcript blocks (tool rows, notices).
 * `tool_starts` holds each running call's start `ts`, for the row's duration.
 */
function event_blocks(event: AgentEvent, theme: ThemeSpec, tool_starts: Map<string, number>): readonly HistoryBlock[] {
  if (event.type === "tool_call_start") {
    tool_starts.set(event.call.id, event.ts);
    return [];
  }
  if (event.type === "tool_call_end") {
    const started = tool_starts.get(event.call.id);
    tool_starts.delete(event.call.id);
    if (event.cancelled === true) {
      return [];
    }
    const duration_ms = started === undefined ? undefined : Math.max(0, event.ts - started);
    return [tool_result_block(event.call, event.result.ok === true, result_preview_text(event.result), duration_ms)];
  }
  if (event.type === "compress_end") {
    return [compress_notice_block(event.summary_chars, theme)];
  }
  if (event.type === "error") {
    return [error_notice_block(event.error.message)];
  }
  return [];
}

/** One agent turn: subscribe to events, run, unsubscribe in finally. */
async function run_agent_turn(
  agent: Agent,
  history: readonly Message[],
  input: string,
  on_event: (event: AgentEvent) => void,
  on_done: (result: AgentRunResult) => void,
  signal: AbortSignal,
  session: SessionHandle | undefined,
): Promise<void> {
  const stop_listening = agent.events.on(on_event);
  try {
    const result = await agent.run({ input, history, signal, label: "tui", session });
    on_done(result);
  } finally {
    stop_listening();
  }
}

/** Async /sessions listing as a meta block (never throws). */
async function sessions_block(config: AgentConfig, theme: ThemeSpec): Promise<HistoryBlock> {
  try {
    const dir_entries = await readdir(config.session_dir, { withFileTypes: true });
    const entries: SessionEntryInfo[] = [];
    for (const entry of dir_entries) {
      if (entry.isFile() === false || entry.name.endsWith(".jsonl") === false) {
        continue;
      }
      const info = await stat(`${config.session_dir}/${entry.name}`);
      entries.push({ name: entry.name, size_bytes: info.size, mtime_ms: info.mtimeMs });
    }
    return session_list_block(entries, theme, SESSION_LIST_CAP);
  } catch {
    return { role: "meta", lines: ["· no session files yet"] };
  }
}

function run_error_text(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Runs one message exchange; owns history continuity and abort wiring. */
function use_agent_run(
  agent: Agent,
  theme: ThemeSpec,
  add_blocks: AddBlocks,
  set_state: SetUiState,
  set_blocks: SetBlocks,
  initial_history: readonly Message[] | undefined,
  session: SessionHandle | undefined,
): AgentRunControls {
  const history_ref = useRef<readonly Message[]>(initial_history ?? []);
  const session_ref = useRef<SessionHandle | undefined>(session);
  const controller_ref = useRef<AbortController | undefined>(undefined);
  const running_ref = useRef(false);

  const adopt_session = useCallback((handle: SessionHandle): void => {
    session_ref.current = handle;
  }, []);

  const set_history = useCallback<SetHistory>((messages: readonly Message[]): void => {
    history_ref.current = messages;
  }, []);

  const finish_run = useCallback((result: AgentRunResult): void => {
    history_ref.current =
      result.outcome.stopped_reason === "aborted" ? history_after_abort(result.messages) : result.messages;
    set_state((current) => apply_run_result(current, result));
    add_blocks(run_notice_blocks(result, theme));
  }, [add_blocks, set_state, theme]);

  const start_message_run = useCallback(
    (text: string): void => {
      // Phase becomes busy only after render. Ignore a second submit until this
      // turn finishes so two runs cannot share history_ref and the transcript.
      if (running_ref.current === true) {
        return;
      }
      running_ref.current = true;
      add_blocks([{ role: "user", label: theme.user_label, lines: [text] }]);
      set_state((current) => ({ ...current, phase: "thinking", active_tool: undefined }));
      const controller = new AbortController();
      controller_ref.current = controller;
      const tool_starts = new Map<string, number>();
      const on_event = (event: AgentEvent): void => {
        set_state((current) => apply_event(current, event));
        const added = event_blocks(event, theme, tool_starts);
        if (added.length > 0) {
          set_blocks((current) => [...current, ...added].slice(-HISTORY_CAP));
        }
      };
      void run_agent_turn(agent, history_ref.current, text, on_event, finish_run, controller.signal, session_ref.current)
        .catch((error: unknown) => {
          const kept = history_after_run_error(error);
          if (kept !== undefined) {
            history_ref.current = kept;
          }
          add_blocks([error_notice_block(run_error_text(error))]);
          set_state((current) => ({ ...current, phase: "idle" }));
        })
        .finally(() => {
          running_ref.current = false;
          if (controller_ref.current === controller) {
            controller_ref.current = undefined;
          }
        });
    },
    [agent, add_blocks, finish_run, set_blocks, set_state, theme],
  );

  const cancel_run = useCallback((): void => {
    controller_ref.current?.abort();
  }, []);

  useEffect(() => () => controller_ref.current?.abort(), []);

  return { start_message_run, cancel_run, set_history, adopt_session };
}

/** Slash-command dispatch: pure client-side actions, never hits the agent. */
function use_slash_commands(
  agent: Agent,
  theme: ThemeSpec,
  add_blocks: AddBlocks,
  set_blocks: SetBlocks,
  set_history: SetHistory,
  adopt_session: (handle: SessionHandle) => void,
  set_resume_line: Dispatch<SetStateAction<string | undefined>>,
  begin_resume_load: () => void,
  end_resume_load: () => void,
  total_tokens: number,
): (parsed: SlashInput) => void {
  const handle = useCallback(
    (parsed: SlashInput): void => {
      if (parsed.name === "exit" || parsed.name === "quit" || parsed.name === "q") {
        process.exit(0);
        return;
      }
      if (parsed.name === "help") {
        add_blocks([help_block()]);
      } else if (parsed.name === "model") {
        add_blocks([model_label_block(agent.config)]);
      } else if (parsed.name === "usage") {
        add_blocks([usage_notice_block(total_tokens)]);
      } else if (parsed.name === "clear") {
        set_blocks([]);
      } else if (parsed.name === "sessions") {
        void sessions_block(agent.config, theme).then((block) => add_blocks([block]));
      } else if (parsed.name === "resume") {
        if (parsed.args.length === 0) {
          add_blocks([resume_missing_args_block()]);
          return;
        }
        begin_resume_load();
        void load_resume_view(agent.config.session_dir, parsed.args, theme)
          .then(async (result) => {
            if (result.ok === false) {
              add_blocks([result.block]);
              return;
            }
            try {
              adopt_session(await open_tui_resume_fork(agent.config.session_dir));
            } catch (error) {
              add_blocks([error_notice_block(run_error_text(error))]);
              return;
            }
            set_history(result.messages);
            set_blocks(result.blocks);
            set_resume_line(result.banner_line);
          })
          .finally(() => {
            end_resume_load();
          });
      } else {
        add_blocks([unknown_command_block(parsed.name)]);
      }
    },
    [
      agent,
      add_blocks,
      begin_resume_load,
      end_resume_load,
      set_blocks,
      adopt_session,
      set_history,
      set_resume_line,
      theme,
      total_tokens,
    ],
  );
  return handle;
}

interface TuiAppProps {
  readonly agent: Agent;
  readonly theme: ThemeSpec;
  readonly session?: SessionHandle;
  readonly initial_history?: readonly Message[];
  readonly resumed_id?: string;
}

function initial_blocks(history: readonly Message[] | undefined, theme: ThemeSpec): readonly HistoryBlock[] {
  if (history === undefined || history.length === 0) {
    return [];
  }
  return split_history_blocks(history, HISTORY_CAP, theme);
}

function initial_resume_line(
  resumed_id: string | undefined,
  history: readonly Message[] | undefined,
): string | undefined {
  if (resumed_id === undefined) {
    return undefined;
  }
  return resume_banner_line(resumed_id, resume_banner_count(history));
}

export function TuiApp({ agent, theme, session, initial_history, resumed_id }: TuiAppProps): React.JSX.Element {
  const [blocks, set_blocks] = useState<readonly HistoryBlock[]>(() => initial_blocks(initial_history, theme));
  const [state, set_state] = useState(INITIAL_UI_STATE);
  const [resume_line, set_resume_line] = useState<string | undefined>(() =>
    initial_resume_line(resumed_id, initial_history),
  );
  const resume_loading_ref = useRef(false);
  const [resume_loading, set_resume_loading] = useState(false);

  const begin_resume_load = useCallback((): void => {
    resume_loading_ref.current = true;
    set_resume_loading(true);
  }, []);

  const end_resume_load = useCallback((): void => {
    resume_loading_ref.current = false;
    set_resume_loading(false);
  }, []);

  const add_blocks = useCallback<AddBlocks>((added: readonly HistoryBlock[]): void => {
    if (added.length === 0) {
      return;
    }
    set_blocks((current) => [...current, ...added].slice(-HISTORY_CAP));
  }, []);

  const { start_message_run, cancel_run, set_history, adopt_session } = use_agent_run(
    agent,
    theme,
    add_blocks,
    set_state,
    set_blocks,
    initial_history,
    session,
  );
  const handle_slash = use_slash_commands(
    agent,
    theme,
    add_blocks,
    set_blocks,
    set_history,
    adopt_session,
    set_resume_line,
    begin_resume_load,
    end_resume_load,
    state.usage.total_tokens,
  );

  const submit = useCallback(
    (text: string): void => {
      if (resume_loading_ref.current === true) {
        return;
      }
      const parsed = parse_command(text);
      if (parsed.kind === "message") {
        if (parsed.text.length > 0) {
          start_message_run(parsed.text);
        }
        return;
      }
      handle_slash(parsed);
    },
    [handle_slash, start_message_run],
  );

  const provider = chat_provider(agent.config);
  const banner = tui_banner_text(theme, LICH_VERSION, provider?.model ?? "unknown", provider?.kind ?? "unknown");
  return (
    <Box flexDirection="column" minHeight={8}>
      <Text dimColor>{resume_line === undefined ? banner : `${banner}\n${resume_line}`}</Text>
      <MessageView blocks={blocks} state={state} theme={theme} />
      <Box
        flexDirection="column"
        borderStyle="single"
        borderTop
        borderBottom={false}
        borderLeft={false}
        borderRight={false}
        borderDimColor
      >
        <CommandBar busy={state.phase !== "idle" || resume_loading} on_submit={submit} on_cancel={cancel_run} />
        <StatusBar state={state} model={provider?.model ?? "unknown"} theme={theme} />
      </Box>
    </Box>
  );
}
