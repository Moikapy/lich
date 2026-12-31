/**
 * Refuse downloaders, shells, and catalog pins before anything is spawned.
 * Footgun guard only — not a security boundary.
 */
import path from "node:path";

const SHELL_META = /[;&|`$<>]/;
const DOWNLOADERS = new Set([
  "npx",
  "npm",
  "bunx",
  "uvx",
  "curl",
  "wget",
  "pnpm",
  "yarn",
  "deno",
]);
const SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "csh",
  "tcsh",
  "ksh",
  "cmd",
  "cmd.exe",
  "powershell",
  "pwsh",
]);
const INTERPRETERS = new Set(["node", "nodejs", "python", "python3", "python2", "ruby", "perl", "php"]);
const EVAL_FLAGS = new Set(["-c", "-e", "--eval", "-Command", "-EncodedCommand"]);
/** Inline-code flags that mean something else to other interpreters (`node -r` preloads). */
const EVAL_FLAGS_BY_BASE: Record<string, readonly string[]> = {
  node: ["-p", "-pe", "--print"],
  nodejs: ["-p", "-pe", "--print"],
  bun: ["-p", "--print"],
  perl: ["-E"],
  php: ["-r"],
};
/** Options that take the next argument, so that argument is not the script name. */
const VALUE_OPTIONS_BY_BASE: Record<string, readonly string[]> = {
  node: ["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--env-file-if-exists"],
  nodejs: ["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--env-file-if-exists"],
  bun: ["-r", "--preload", "--require", "--import", "--conditions"],
  perl: ["-I", "-M", "-m"],
  php: ["-d"],
};

export interface McpEntryShape {
  command?: string;
  args?: readonly string[];
  url?: string;
}

function base_of(command: string): string {
  return path.basename(command).toLowerCase();
}

function flag_name(arg: string): string {
  return arg.split("=")[0] ?? arg;
}

function refuse_eval_args(base: string, args: readonly string[]): string | undefined {
  if (INTERPRETERS.has(base) === false && base !== "bun") {
    return undefined;
  }
  for (const arg of args) {
    const name = flag_name(arg);
    if (EVAL_FLAGS.has(name) === true) {
      return `refused ${base} eval flag '${arg}'`;
    }
  }
  // Past the script name these belong to the script (`node server.js -p 3000`).
  const own_flags = EVAL_FLAGS_BY_BASE[base] ?? [];
  const value_options = VALUE_OPTIONS_BY_BASE[base] ?? [];
  let is_value = false;
  for (const arg of args) {
    if (is_value === true) {
      is_value = false;
      continue;
    }
    if (arg.startsWith("-") === false) {
      return undefined;
    }
    if (own_flags.includes(flag_name(arg)) === true) {
      return `refused ${base} eval flag '${arg}'`;
    }
    is_value = value_options.includes(arg);
  }
  return undefined;
}

function refuse_bun_x(base: string, args: readonly string[]): string | undefined {
  if (base !== "bun") {
    return undefined;
  }
  const first = args[0];
  if (first === "x" || first === "exec") {
    return "refused bun x / bun exec";
  }
  return undefined;
}

function refuse_pkg_dlx(base: string, args: readonly string[]): string | undefined {
  if (base !== "pnpm" && base !== "yarn" && base !== "npm") {
    return undefined;
  }
  const first = args[0];
  if (first === "dlx" || first === "exec" || first === "create") {
    return `refused ${base} ${first}`;
  }
  return undefined;
}

/** GNU `env` options whose value is the next argv entry when not `--opt=value`. */
const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir"]);

function is_env_split_flag(arg: string): boolean {
  return arg === "-S" || arg.startsWith("-S") === true || arg === "--split-string" || arg.startsWith("--split-string=") === true;
}

/** Skip `env` flags and NAME=VALUE pairs; the next token is COMMAND. */
function split_env_command(args: readonly string[]): { refused?: string; command?: string; rest: readonly string[] } {
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === undefined) {
      break;
    }
    if (arg === "--") {
      index += 1;
      break;
    }
    if (is_env_split_flag(arg) === true) {
      return { refused: "refused env -S / --split-string", rest: [] };
    }
    if (arg.startsWith("-") === true && arg !== "-") {
      index += ENV_VALUE_FLAGS.has(arg) === true ? 2 : 1;
      continue;
    }
    if (arg === "-" || arg.includes("=") === true) {
      index += 1;
      continue;
    }
    return { command: arg, rest: args.slice(index + 1) };
  }
  const command = args[index];
  if (command === undefined) {
    return { rest: [] };
  }
  return { command, rest: args.slice(index + 1) };
}

/** Peel `env` wrappers so the real COMMAND is checked for shells and eval flags. */
function unwrap_env_command(
  command: string,
  args: readonly string[],
): { refused: string } | { command: string; args: readonly string[] } {
  let current = command;
  let current_args = args;
  while (base_of(current) === "env") {
    const split = split_env_command(current_args);
    if (split.refused !== undefined) {
      return { refused: split.refused };
    }
    if (split.command === undefined) {
      return { command: current, args: current_args };
    }
    current = split.command;
    current_args = split.rest;
  }
  return { command: current, args: current_args };
}

function refuse_arg_downloaders(args: readonly string[]): string | undefined {
  const limit = Math.min(args.length, 3);
  for (let index = 0; index < limit; index += 1) {
    const arg = args[index];
    if (arg === undefined || arg.startsWith("-") === true || arg.includes("=") === true) {
      continue;
    }
    const base = base_of(arg);
    if (DOWNLOADERS.has(base) === true) {
      return `refused download command '${base}' in args`;
    }
    if (SHELLS.has(base) === true) {
      return `refused shell '${base}' in args`;
    }
  }
  return undefined;
}

export function refuse_stdio_command(command: string, args: readonly string[] = []): string | undefined {
  if (command.includes("://") === true) {
    return "refused url; only a local binary is allowed";
  }
  if (SHELL_META.test(command) === true) {
    return "refused shell metacharacters in mcp command";
  }
  if (command.length === 0 || command.trim() !== command || /\s/.test(command) === true) {
    return "refused mcp command";
  }
  const via_env = base_of(command) === "env";
  let current = command;
  let current_args = args;
  if (via_env === true) {
    const unwrapped = unwrap_env_command(command, args);
    if ("refused" in unwrapped) {
      return unwrapped.refused;
    }
    current = unwrapped.command;
    current_args = unwrapped.args;
    if (base_of(current) === "env") {
      return refuse_arg_downloaders(args);
    }
    if (current.includes("://") === true) {
      return "refused url; only a local binary is allowed";
    }
    if (SHELL_META.test(current) === true) {
      return "refused shell metacharacters in mcp command";
    }
  }
  const base = base_of(current);
  if (DOWNLOADERS.has(base) === true) {
    return via_env === true ? `refused env → '${base}'` : `refused download command '${base}'`;
  }
  if (SHELLS.has(base) === true) {
    return via_env === true ? `refused env → '${base}'` : `refused shell '${base}'`;
  }
  return (
    refuse_bun_x(base, current_args) ??
    refuse_pkg_dlx(base, current_args) ??
    refuse_eval_args(base, current_args) ??
    refuse_arg_downloaders(current_args)
  );
}

export function refuse_stdio_arg(arg: string): string | undefined {
  if (arg.includes("://") === true) {
    return "refused url in mcp args";
  }
  if (SHELL_META.test(arg) === true) {
    return "refused shell metacharacters in mcp args";
  }
  return undefined;
}
