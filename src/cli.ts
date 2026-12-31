#!/usr/bin/env node
/**
 * Thin zero-dependency CLI for lich: one-shot tasks, interactive chat,
 * config files, and environment-based provider resolution.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { create_agent_with_plugins, type Agent, type AgentRunResult } from "./agent/agent.js";
import { history_after_abort, history_after_run_error, reply_after_abort } from "./agent/loop.js";
import { parse_agent_config, type AgentConfig } from "./agent/config.js";
import type { EnvelopedAgentEmitter } from "./agent/events.js";
import { LICH_VERSION } from "./index.js";
import {
  load_layered_config,
  config_template,
  existing_config_path,
  global_config_path,
  legacy_user_config_active,
  project_config_path,
  provider_kind_defaults,
  starter_config_object,
  write_lich_config,
  type ProviderKind,
} from "./cli_config.js";
import { run_mcp } from "./cli_mcp.js";
import { run_profile } from "./cli_profile.js";
import { empty_mcp_flags, take_mcp_flag, type McpCliFlags } from "./cli_mcp_flags.js";
import { package_root_from_module_url, run_ossuary } from "./cli_ossuary.js";
import { run_update } from "./cli_update.js";
import type { Message } from "./providers/types.js";
import { ask_line as ask_wizard_line, ask_save_global, build_setup_config, collect_setup_answers } from "./setup_wizard.js";
import { is_enoent } from "./util/fs.js";
import { load_theme, notice_flavor } from "./util/theme.js";

interface ServeCliFlags {
  host?: string;
  port?: number;
}

interface CliOptions {
  config_path?: string;
  resume?: string;
  help?: boolean;
  version?: boolean;
  overrides: Record<string, string>;
  positionals: string[];
  mcp_flags: McpCliFlags;
  serve_flags: ServeCliFlags;
  /** `lich init --global`: write ~/.lich/config.json instead of the project file. */
  global?: boolean;
}

const FLAG_KEYS: Record<string, string> = {
  "--work-dir": "work_dir",
  "--max-turns": "max_turns",
  "--model": "provider_model",
  "--provider-kind": "provider_kind",
  "--base-url": "provider_base_url",
  "--api-key-env": "provider_api_key_env",
  "--system-prompt": "system_prompt",
  "--session-dir": "session_dir",
  "--log-level": "log_level",
  "--theme": "theme",
  "--profile": "profile",
};

function usage_text(): string {
  return [
    "lich — the undead agent harness",
    "",
    "Usage:",
    "  lich                   open the TUI (first run: setup wizard, then TUI)",
    "  lich init              write .lich/config.json without the wizard (flags apply; never overwrites)",
    "  lich init --global     write ~/.lich/config.json, the defaults every project inherits",
    '  lich "one shot task"   run a single task and print the reply',
    "  lich chat              interactive chat (commands: /exit, /quit)",
    "  lich tui               interactive terminal UI (ink)",
    "  lich serve             headless WebSocket JSON-RPC agent (loopback)",
    "  lich ossuary           Electron desktop shell (requires apps/ossuary)",
    "  lich gateway <plat..>  messaging gateway (webhook|telegram|discord|twitch)",
    "  lich config            print a starter config template (save as .lich/config.json)",
    "  lich update            install a newer @moikapy/lich from npm, if one exists",
    "  lich mcp list          list mcp servers in .lich/config.json",
    "  lich mcp add <name>    add a catalog or --command/--url server (disabled)",
    "  lich mcp enable <name> / disable <name> / remove <name>",
    "  lich profile list      list profiles in ~/.lich/profiles (* = default)",
    "  lich profile create <name> / show <name> / use <name>",
    "  lich --help            show this help",
    "  lich --version         print version",
    "",
    "Flags (before or after the subcommand):",
    "  --config <path>        JSON config file parsed by parse_agent_config",
    "  --profile <name>       merge ~/.lich/profiles/<name>.json between global and project config (or LICH_PROFILE)",
    "  --work-dir <path>      working directory for tools",
    "  --max-turns <n>        loop turn budget (default 25)",
    "  --model <m>            model name (default from LICH_MODEL)",
    "  --provider-kind <k>    openai_compat | anthropic | ollama (default LICH_PROVIDER_KIND)",
    "  --base-url <u>         provider base url (default LICH_BASE_URL)",
    "  --api-key-env <NAME>   env var holding the api key (default LICH_API_KEY_ENV; optional for ollama)",
    "  --system-prompt <s>    system prompt override",
    "  --session-dir <path>   session transcript directory",
    "  --resume <id|latest>   TUI only: load an existing session transcript",
    "  --log-level <level>    debug | info | warn | error",
    "  --theme <name>         display theme (default lich; files in ~/.lich/themes)",
    "  --host <addr>          serve only: bind address (loopback; default 127.0.0.1)",
    "  --port <n>             serve only: TCP port (0 = ephemeral; default 0)",
    "  --command <bin>        mcp add: local stdio binary",
    "  --arg <value>          mcp add: repeatable stdio arg (may start with --)",
    "  --url <url>            mcp add: loopback http url",
    "  --project-path <path>  mcp add: catalog ${project_path} substitute",
  ].join("\n");
}

function error_message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** --resume only applies to the TUI (including bare `lich`); reject other modes. */
function reject_resume_outside_tui(resume: string | undefined, mode: string): void {
  if (resume === undefined) {
    return;
  }
  throw new Error(`--resume is only supported in TUI mode (not ${mode})`);
}

/** Mode label for the resume guard; undefined means TUI is allowed. */
function non_tui_resume_mode(first: string | undefined): string | undefined {
  if (first === undefined || first === "tui") {
    return undefined;
  }
  if (
    first === "init" ||
    first === "config" ||
    first === "mcp" ||
    first === "profile" ||
    first === "update" ||
    first === "chat" ||
    first === "gateway" ||
    first === "serve" ||
    first === "ossuary"
  ) {
    return first;
  }
  return "one-shot";
}

/** Mode-aware config failure message; one-shot keeps the generic variant. */
function error_for_mode(mode: string, base_message: string): string {
  const modes = ["tui", "gateway", "serve", "chat"];
  // Only the missing-model case gets the hint; other errors (bad file, unknown profile) pass through.
  if (modes.includes(mode) === true && base_message.startsWith("no model configured") === false) {
    return `lich ${mode}: ${base_message}`;
  }
  if (mode === "tui") {
    return "lich tui: no model configured — set LICH_MODEL (e.g. glm-5.3-flash:cloud), pass --model, or create .lich/config.json (`lich config` prints a template)";
  }
  if (mode === "gateway") {
    return "lich gateway: no model configured — set LICH_MODEL (e.g. glm-5.3-flash:cloud), pass --model, or create .lich/config.json (`lich config` prints a template)";
  }
  if (mode === "serve") {
    return "lich serve: no model configured — set LICH_MODEL (e.g. glm-5.3-flash:cloud), pass --model, or create .lich/config.json (`lich config` prints a template)";
  }
  if (mode === "chat") {
    return "lich chat: no model configured — set LICH_MODEL (e.g. glm-5.3-flash:cloud), pass --model, or create .lich/config.json (`lich config` prints a template)";
  }
  return base_message;
}

function empty_serve_flags(): ServeCliFlags {
  return {};
}

/** Flags whose next argv item is a value (skipped when pre-scanning for the subcommand). */
const VALUE_TAKING_FLAGS: ReadonlySet<string> = new Set([
  ...Object.keys(FLAG_KEYS),
  "--config",
  "--resume",
  "--command",
  "--url",
  "--project-path",
  "--arg",
]);

/**
 * First positional argument, skipping flag/value pairs. Serve-only flags are
 * gated on this: `serve` must be the subcommand, not a flag value
 * (e.g. `--resume serve` must not enable --host/--port).
 */
function first_positional_of(argv: readonly string[]): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      break;
    }
    if (arg === "--help" || arg === "--version") {
      continue;
    }
    if (VALUE_TAKING_FLAGS.has(arg) === true) {
      index += 1;
      continue;
    }
    if (arg.startsWith("--") === true) {
      continue;
    }
    return arg;
  }
  return undefined;
}

/** Consume one serve-only flag. Returns the new index, or undefined if not ours. */
function take_serve_flag(argv: readonly string[], index: number, flags: ServeCliFlags): number | undefined {
  const arg = argv[index];
  if (arg !== "--host" && arg !== "--port") {
    return undefined;
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--") === true) {
    throw new Error(`${arg} requires a value`);
  }
  if (arg === "--host") {
    flags.host = value;
    return index + 1;
  }
  // /^\d+$/ rejects "" (Number("") is 0 → silent port 0) and non-integers.
  if (/^\d+$/.test(value) === false || Number(value) > 65535) {
    throw new Error("--port must be an integer between 0 and 65535");
  }
  flags.port = Number(value);
  return index + 1;
}

export function parse_args(argv: string[]): CliOptions {
  const options: CliOptions = {
    overrides: {},
    positionals: [],
    mcp_flags: empty_mcp_flags(),
    serve_flags: empty_serve_flags(),
  };
  const mcp = argv.includes("mcp");
  const serve = first_positional_of(argv) === "serve";
  const init = first_positional_of(argv) === "init";
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      break;
    }
    if (arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg === "--version") {
      options.version = true;
      continue;
    }
    if (arg === "--config") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error("--config requires a path");
      }
      options.config_path = value;
      index += 1;
      continue;
    }
    if (arg === "--resume") {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0) {
        throw new Error("--resume requires a value");
      }
      options.resume = value;
      index += 1;
      continue;
    }
    if (mcp === true) {
      const consumed = take_mcp_flag(argv, index, options.mcp_flags);
      if (consumed !== undefined) {
        index = consumed;
        continue;
      }
    }
    if (init === true && arg === "--global") {
      options.global = true;
      continue;
    }
    if (serve === true) {
      const consumed = take_serve_flag(argv, index, options.serve_flags);
      if (consumed !== undefined) {
        index = consumed;
        continue;
      }
    }
    const override_key = FLAG_KEYS[arg];
    if (override_key === undefined) {
      if (arg.startsWith("--") === true) {
        throw new Error(`unknown flag: ${arg}`);
      }
      options.positionals.push(arg);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--") === true) {
      throw new Error(`${arg} requires a value`);
    }
    options.overrides[override_key] = value;
    index += 1;
  }
  return options;
}

function parse_provider_kind(kind_value: string): ProviderKind {
  if (kind_value !== "openai_compat" && kind_value !== "anthropic" && kind_value !== "ollama") {
    throw new Error(`unknown provider kind "${kind_value}" (expected openai_compat, anthropic, or ollama)`);
  }
  return kind_value;
}

function env_provider(overrides: Record<string, string>): Record<string, unknown> {
  const kind = parse_provider_kind(overrides["provider_kind"] ?? process.env.LICH_PROVIDER_KIND ?? "openai_compat");
  const model = overrides["provider_model"] ?? process.env.LICH_MODEL;
  if (model === undefined || model.length === 0) {
    throw new Error("no model configured: set LICH_MODEL, pass --model, or create .lich/config.json (`lich config` prints a template)");
  }
  const defaults = provider_kind_defaults(kind);
  return {
    kind,
    name: "default",
    model,
    base_url: overrides["provider_base_url"] ?? process.env.LICH_BASE_URL ?? defaults.base_url,
    api_key_env: overrides["provider_api_key_env"] ?? process.env.LICH_API_KEY_ENV ?? defaults.api_key_env,
  };
}

function load_config_file(config_path: string): Record<string, unknown> {
  try {
    const raw = readFileSync(config_path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("config root must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(`cannot use config file ${config_path}: ${error_message(error)}`);
  }
}

function apply_kind_defaults(provider: Record<string, unknown>, kind: ProviderKind, overrides: Record<string, string>): void {
  const defaults = provider_kind_defaults(kind);
  if (overrides["provider_base_url"] === undefined) {
    provider["base_url"] = defaults.base_url;
  }
  if (overrides["provider_api_key_env"] === undefined) {
    if (defaults.api_key_env === undefined) {
      delete provider["api_key_env"];
    } else {
      provider["api_key_env"] = defaults.api_key_env;
    }
  }
}

function apply_provider_override(config: Record<string, unknown>, overrides: Record<string, string>): void {
  const keys = ["provider_kind", "provider_model", "provider_base_url", "provider_api_key_env"] as const;
  const any_present = keys.some((key) => overrides[key] !== undefined);
  if (any_present === false) {
    return;
  }
  const providers = config["providers"];
  if (Array.isArray(providers) === false || providers.length === 0) {
    config["providers"] = [env_provider(overrides)];
    return;
  }
  const first = providers[0];
  if (typeof first !== "object" || first === null) {
    throw new Error("config providers[0] must be an object");
  }
  const provider = first as Record<string, unknown>;
  const previous_kind = provider["kind"];
  for (const key of keys) {
    const value = overrides[key];
    if (value !== undefined) {
      provider[key.replace("provider_", "")] = value;
    }
  }
  // Kind change without an explicit URL/key must drop the previous kind's defaults.
  if (overrides["provider_kind"] !== undefined) {
    const new_kind = parse_provider_kind(overrides["provider_kind"]);
    if (previous_kind !== new_kind) {
      apply_kind_defaults(provider, new_kind, overrides);
    }
  }
}

function apply_overrides(config: Record<string, unknown>, overrides: Record<string, string>): void {
  for (const key of ["work_dir", "system_prompt", "session_dir", "log_level", "theme"]) {
    if (overrides[key] !== undefined) {
      config[key] = overrides[key];
    }
  }
  if (overrides["max_turns"] !== undefined) {
    const turns = Number(overrides["max_turns"]);
    if (Number.isInteger(turns) === false || turns < 1) {
      throw new Error("--max-turns must be a positive integer");
    }
    config["max_turns"] = turns;
  }
  apply_provider_override(config, overrides);
}

/**
 * Project `.lich/config.json` (under `--work-dir`, else cwd) merged over the
 * global `~/.lich/config.json`, with the selected profile in between.
 */
function load_discovered_config(work_dir: string, profile?: string): Record<string, unknown> | undefined {
  const layered = load_layered_config(work_dir, profile);
  for (const note of layered?.notes ?? []) {
    process.stderr.write(`${note}\n`);
  }
  return layered?.config;
}

function build_config(options: CliOptions): AgentConfig {
  if (options.config_path !== undefined && options.overrides["profile"] !== undefined) {
    throw new Error("--profile cannot be combined with --config (--config replaces every layer)");
  }
  const base =
    options.config_path === undefined
      ? load_discovered_config(work_dir_of(options), options.overrides["profile"]) ?? {
          providers: [env_provider(options.overrides)],
        }
      : load_config_file(options.config_path);
  apply_overrides(base, options.overrides);
  const providers = base["providers"];
  if (Array.isArray(providers) === false || providers.length === 0) {
    base["providers"] = [env_provider(options.overrides)];
  }
  return parse_agent_config(base);
}

/** build_config with the failure message prefixed for the invoking subcommand. */
function build_config_for(options: CliOptions, mode: string): AgentConfig {
  try {
    return build_config(options);
  } catch (error) {
    throw new Error(error_for_mode(mode, error_message(error)));
  }
}

function attach_progress(emitter: EnvelopedAgentEmitter): () => void {
  return emitter.on((event) => {
    if (event.type === "turn_start") {
      process.stderr.write(`\n[lich] turn ${event.turn}`);
      return;
    }
    if (event.type === "tool_call_end") {
      const status = event.result.ok === true ? "ok" : `error: ${event.result.error ?? ""}`;
      process.stderr.write(`\n[lich]   ${event.call.name}: ${status}`);
      return;
    }
    if (event.type === "final") {
      process.stderr.write("\n");
    }
  });
}

export async function run_one_shot(config: unknown, input: string): Promise<number> {
  const agent = await create_agent_with_plugins(config);
  const theme = load_theme(agent.config.theme);
  const stop_progress = attach_progress(agent.events);
  const controller = new AbortController();
  const stop_sigint = abort_on_sigint(controller);
  let result: AgentRunResult;
  try {
    result = await agent.run({ input, signal: controller.signal });
  } finally {
    stop_sigint();
    stop_progress();
    agent.close();
  }
  const final = result.outcome.final;
  if (final !== undefined && final.content.length > 0) {
    process.stdout.write(`${final.content}\n`);
  }
  if (result.outcome.stopped_reason === "budget") {
    process.stderr.write(budget_stderr_line(result.outcome.turns_used, theme.notices.budget_exhausted));
    return 1;
  }
  if (result.outcome.stopped_reason === "aborted") {
    process.stderr.write("[lich] run aborted\n");
    return 1;
  }
  return 0;
}

/** Ctrl+C aborts the run; a second Ctrl+C exits at once. Returns the remover. */
function abort_on_sigint(controller: AbortController): () => void {
  const on_sigint = (): void => {
    if (controller.signal.aborted === true) {
      process.exit(130);
    }
    process.stderr.write("[lich] cancelling (Ctrl+C again to quit)\n");
    controller.abort();
  };
  process.on("SIGINT", on_sigint);
  return () => {
    process.off("SIGINT", on_sigint);
  };
}

async function run_chat_turn(
  agent: Agent,
  input: string,
  history: readonly Message[],
  signal: AbortSignal,
): Promise<Message[]> {
  const stop_progress = attach_progress(agent.events);
  try {
    const result = await agent.run({ input, history, signal });
    if (result.outcome.stopped_reason === "aborted") {
      // `final` on abort is the last assistant so far; print it only if this turn wrote it.
      const reply = reply_after_abort(result.outcome);
      if (reply !== undefined && reply.content.length > 0) {
        process.stdout.write(`${reply.content}\n`);
      }
      process.stderr.write("[lich] turn cancelled\n");
      return history_after_abort(result.messages);
    }
    const final = result.outcome.final;
    if (final !== undefined && final.content.length > 0) {
      process.stdout.write(`${final.content}\n`);
    }
    process.stdout.write(`[turns ${result.outcome.turns_used} | tokens ${result.usage_total.total_tokens}]\n`);
    return result.messages;
  } catch (error) {
    process.stderr.write(`[lich] ${error_message(error)}\n`);
    return history_after_run_error(error) ?? [...history];
  } finally {
    stop_progress();
  }
}

function budget_stderr_line(turns: number, notice: string): string {
  const flavor = notice_flavor(notice);
  const suffix = flavor.length === 0 ? "" : ` — ${flavor}`;
  return `[lich] budget exhausted after ${turns} turns${suffix}\n`;
}

export async function run_chat(config: unknown): Promise<number> {
  const agent = await create_agent_with_plugins(config);
  const theme = load_theme(agent.config.theme);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let history: Message[] = [];
  // Ctrl+C cancels the running turn (twice quits); at the prompt it ends chat.
  // readline reports it on a TTY, the process signal covers piped stdin.
  let turn: AbortController | undefined;
  const on_sigint = (): void => {
    if (turn === undefined) {
      rl.close();
      return;
    }
    if (turn.signal.aborted === true) {
      process.exit(130);
    }
    process.stderr.write("[lich] cancelling turn (Ctrl+C again to quit)\n");
    turn.abort();
  };
  rl.on("SIGINT", on_sigint);
  process.on("SIGINT", on_sigint);
  try {
    process.stdout.write("> ");
    for await (const line of rl) {
      if (line.trim() === "") {
        process.stdout.write("> ");
        continue;
      }
      const command = line.trim();
      if (command === "/exit" || command === "/quit") {
        process.stdout.write(`${theme.glyph} ${theme.goodbye}\n`);
        return 0;
      }
      turn = new AbortController();
      try {
        history = await run_chat_turn(agent, command, history, turn.signal);
      } finally {
        turn = undefined;
      }
      process.stdout.write("> ");
    }
    return 0;
  } finally {
    process.off("SIGINT", on_sigint);
    rl.close();
    agent.close();
  }
}

function model_hint(options: CliOptions): string | undefined {
  const model = options.overrides["provider_model"] ?? process.env.LICH_MODEL;
  if (model === undefined || model.length === 0) {
    return undefined;
  }
  return model;
}

function skip_setup_message(existing: string): string {
  if (existing.endsWith(`${path.sep}.lich${path.sep}config.json`) === true) {
    return `lich: .lich/config.json already exists at ${existing}; skipping setup`;
  }
  return `lich: config already exists at ${existing}; skipping setup`;
}

function work_dir_of(options: CliOptions): string {
  return options.overrides["work_dir"] ?? process.cwd();
}

async function offer_wizard(work_dir: string, hint?: string): Promise<"written" | "cancelled"> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const ask = (prompt: string): Promise<string | undefined> => ask_wizard_line(rl, prompt);
    const answers = await collect_setup_answers(work_dir, ask, hint);
    if (answers === undefined) {
      return "cancelled";
    }
    const save_global = await ask_save_global(ask, global_config_path());
    if (save_global === undefined) {
      return "cancelled";
    }
    const config = build_setup_config(answers);
    if (project_config_path(work_dir) === global_config_path()) {
      // With work_dir = home the project file is the global file: write it once. Other
      // projects resolve its relative plugin paths against ~/.lich, so store them absolute.
      const plugins = Array.isArray(config["plugins"]) === true ? (config["plugins"] as string[]) : [];
      config["plugins"] = plugins.map((entry) => path.resolve(work_dir, entry));
      process.stdout.write(`${write_lich_config(work_dir, config).message}\n`);
      return "written";
    }
    if (save_global === false) {
      process.stdout.write(`${write_lich_config(work_dir, config).message}\n`);
      return "written";
    }
    // Discovered plugins are project paths (.lich/plugins/...), so they stay in the project file.
    const { plugins, ...global_config } = config;
    process.stdout.write(`${write_lich_config(homedir(), global_config).message}\n`);
    if (Array.isArray(plugins) === true && plugins.length > 0) {
      process.stdout.write(`${write_lich_config(work_dir, { plugins }).message}\n`);
    }
    return "written";
  } finally {
    rl.close();
  }
}

async function maybe_first_run(options: CliOptions, work_dir: string): Promise<number | undefined> {
  // An explicit file or a requested profile is the setup; build_config reports a missing one.
  if (options.config_path !== undefined || options.overrides["profile"] !== undefined || (process.env.LICH_PROFILE ?? "").length > 0) {
    return undefined;
  }
  const existing = existing_config_path(work_dir);
  if (existing !== undefined) {
    // Leave config_path unset so build_config merges the project file over the global one.
    process.stdout.write(`${skip_setup_message(existing)}\n`);
    return undefined;
  }
  const wrote = await offer_wizard(work_dir, model_hint(options));
  if (wrote === "cancelled") {
    process.stderr.write("lich: setup cancelled; nothing written\n");
    return 1;
  }
  // Discovery picks up what the wizard wrote, project and global alike.
  return undefined;
}

async function run_bare(options: CliOptions): Promise<number> {
  if (process.stdin.isTTY !== true) {
    process.stderr.write("lich: stdin is not a TTY; skipping setup wizard. Run `lich init` to write .lich/config.json, or `lich --help` for usage.\n");
    return 1;
  }
  const work_dir = work_dir_of(options);
  const stopped = await maybe_first_run(options, work_dir);
  if (stopped !== undefined) {
    return stopped;
  }
  return run_tui_entry(build_config_for(options, "tui"), options.resume);
}

function model_still_placeholder(config: Record<string, unknown>): boolean {
  const providers = config["providers"];
  const first = Array.isArray(providers) === true ? providers[0] : undefined;
  if (typeof first !== "object" || first === null) {
    return false;
  }
  return (first as Record<string, unknown>)["model"] === "<model-name>";
}

function run_init(options: CliOptions): number {
  if (options.positionals.length > 1) {
    throw new Error("init takes no extra arguments");
  }
  const config = starter_config_object();
  apply_overrides(config, options.overrides);
  if (options.global === true) {
    // The global layer ignores these, so do not write them there.
    delete config["work_dir"];
    delete config["session_dir"];
  }
  // write_lich_config(home) targets ~/.lich/config.json, the global file.
  const target = options.global === true ? homedir() : work_dir_of(options);
  // A new ~/.lich/config.json (via --global or a work dir of $HOME) stops the
  // legacy file from being read at all.
  if (project_config_path(target) === global_config_path() && legacy_user_config_active() === true) {
    throw new Error(
      "legacy config at ~/.config/lich/config.json is still in use; copy its settings into ~/.lich/config.json first (relative plugin paths there resolve against ~/.lich/)",
    );
  }
  const result = write_lich_config(target, config);
  process.stdout.write(`${result.message}\n`);
  if (result.written === true && model_still_placeholder(config) === true) {
    process.stdout.write(`next: edit the model in ${result.path} if needed, then run \`lich\`\n`);
  }
  return 0;
}

async function run_tui_entry(config: ReturnType<typeof build_config>, resume?: string): Promise<number> {
  const { run_tui } = await import("./tui.js");
  if (resume === undefined) {
    return run_tui(config);
  }
  const { resolve_session_path } = await import("./session/resolve.js");
  const { read_session_messages } = await import("./session/store.js");
  const transcript = await resolve_session_path(config.session_dir, resume);
  const initial_history = await read_session_messages(transcript).catch((error: unknown) => {
    // Vanished transcript: same stable text serve uses (no absolute paths).
    if (is_enoent(error) === true) {
      throw new Error("session not found (transcript deleted)");
    }
    throw error;
  });
  const resumed_id = path.basename(transcript, ".jsonl");
  return run_tui(config, { initial_history, resumed_id });
}

function gateway_platforms(config: AgentConfig, cli_platforms: readonly string[]): readonly string[] {
  if (cli_platforms.length > 0) {
    return cli_platforms;
  }
  const configured = config.gateway?.platforms ?? [];
  return configured.length === 0 ? ["webhook"] : configured;
}

async function run_gateway_entry(config: AgentConfig, platforms: string[]): Promise<number> {
  const { run_gateway } = await import("./gateway.js");
  return run_gateway(config, gateway_platforms(config, platforms));
}

async function run_serve_entry(config: AgentConfig, flags: ServeCliFlags): Promise<number> {
  const { run_serve } = await import("./serve/server.js");
  return run_serve(config, { host: flags.host, port: flags.port });
}

export interface CliEntryInput {
  bun: boolean;
  import_meta_main: boolean | undefined;
  module_url: string;
  argv1: string | undefined;
}

/** Bun uses `import.meta.main`. Node compares argv to this file, including a bin symlink. */
export function is_cli_entry(input: CliEntryInput): boolean {
  if (input.bun === true) {
    return input.import_meta_main === true;
  }
  return node_entry_matches(input.module_url, input.argv1);
}

function is_main_module(): boolean {
  return is_cli_entry({
    bun: process.versions.bun !== undefined,
    import_meta_main: import.meta.main,
    module_url: import.meta.url,
    argv1: process.argv[1],
  });
}

function node_entry_matches(module_url: string, entry: string | undefined): boolean {
  if (entry === undefined || entry === "") {
    return false;
  }
  const resolved = path.resolve(entry);
  if (module_url === pathToFileURL(resolved).href) {
    return true;
  }
  return same_real_file(fileURLToPath(module_url), resolved);
}

function same_real_file(left: string, right: string): boolean {
  if (existsSync(left) === false || existsSync(right) === false) {
    return false;
  }
  return realpathSync(left) === realpathSync(right);
}

export async function run_cli(argv: string[]): Promise<number> {
  const options = parse_args(argv);
  if (options.help === true) {
    process.stdout.write(`${usage_text()}\n`);
    return 0;
  }
  if (options.version === true) {
    process.stdout.write(`${LICH_VERSION}\n`);
    return 0;
  }
  const [first] = options.positionals;
  const blocked_resume_mode = non_tui_resume_mode(first);
  if (blocked_resume_mode !== undefined) {
    reject_resume_outside_tui(options.resume, blocked_resume_mode);
  }
  if (first === undefined) {
    return run_bare(options);
  }
  if (first === "init") {
    return run_init(options);
  }
  if (first === "config") {
    process.stdout.write(`${config_template()}\n`);
    return 0;
  }
  if (first === "mcp") {
    return run_mcp(work_dir_of(options), options.positionals, options.mcp_flags);
  }
  if (first === "profile") {
    return run_profile(options.positionals);
  }
  if (first === "update") {
    if (options.positionals.length > 1) {
      throw new Error("update takes no arguments");
    }
    return run_update(fileURLToPath(import.meta.url));
  }
  if (first === "chat") {
    if (options.positionals.length > 1) {
      throw new Error("chat mode takes no task argument");
    }
    return run_chat(build_config_for(options, first));
  }
  if (first === "tui") {
    return run_tui_entry(build_config_for(options, first), options.resume);
  }
  if (first === "gateway") {
    return run_gateway_entry(build_config_for(options, first), options.positionals.slice(1));
  }
  if (first === "serve") {
    if (options.positionals.length > 1) {
      throw new Error("serve takes no arguments");
    }
    return run_serve_entry(build_config_for(options, first), options.serve_flags);
  }
  if (first === "ossuary") {
    if (options.positionals.length > 1) {
      throw new Error("ossuary takes no arguments");
    }
    return run_ossuary(package_root_from_module_url(import.meta.url), work_dir_of(options));
  }
  return run_one_shot(build_config_for(options, "one-shot"), options.positionals.join(" "));
}

if (is_main_module() === true) {
  run_cli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`lich: ${error_message(error)}\n`);
      process.stderr.write("run `lich --help` for usage\n");
      process.exitCode = 1;
    });
}