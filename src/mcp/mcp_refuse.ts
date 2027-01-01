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
const EVAL_FLAGS = new Set(["-c", "-e", "--eval", "-Command", "-EncodedCommand"]);
/** Inline-code flags that mean something else to other interpreters (`node -r` preloads). */
const EVAL_FLAGS_BY_KIND: Record<string, readonly string[]> = {
  node: ["-p", "-pe", "--print"],
  bun: ["-p", "--print"],
  perl: ["-E"],
  php: ["-r"],
};
/** Options that take the next argument, so that argument is not the script name. */
const VALUE_OPTIONS_BY_KIND: Record<string, readonly string[]> = {
  node: ["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--env-file-if-exists"],
  bun: ["-r", "--preload", "--require", "--import", "--conditions"],
  perl: ["-I", "-M", "-m"],
  php: ["-d"],
};
/** Short eval letters scanned in every arg, matching `-c` / `-e` which are refused past the script too. */
const SHORT_EVAL_ANYWHERE: Record<string, string> = {
  python: "c",
  ruby: "e",
  perl: "e",
};
/** Short eval letters that belong to the interpreter only before the script name. */
const SHORT_EVAL_BEFORE_SCRIPT: Record<string, string> = {
  perl: "E",
  php: "r",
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

/** Family name for eval checks, including versioned binaries such as `python3.12`. */
function interpreter_kind(base: string): string | undefined {
  if (base === "bun") {
    return "bun";
  }
  if (base === "node" || base === "nodejs" || /^node\d+$/.test(base) === true) {
    return "node";
  }
  if (base === "pypy" || /^pypy\d+$/.test(base) === true || /^python(\d+(\.\d+)*)?$/.test(base) === true) {
    return "python";
  }
  if (base === "ruby" || /^ruby[\d.]+$/.test(base) === true) {
    return "ruby";
  }
  if (base === "perl" || /^perl[\d.]+$/.test(base) === true) {
    return "perl";
  }
  if (base === "php" || /^php[\d.]+$/.test(base) === true) {
    return "php";
  }
  return undefined;
}

/** True for a clustered or attached short option (`-Ic`, `-cprint(1)`), not `--long`. */
function short_cluster_has(arg: string, letters: string | undefined): boolean {
  if (letters === undefined || arg.startsWith("-") === false || arg.startsWith("--") === true || arg.length < 2) {
    return false;
  }
  for (const ch of arg.slice(1)) {
    if (letters.includes(ch) === true) {
      return true;
    }
  }
  return false;
}

function refuse_eval_args(base: string, args: readonly string[]): string | undefined {
  const kind = interpreter_kind(base);
  if (kind === undefined) {
    return undefined;
  }
  for (const arg of args) {
    const name = flag_name(arg);
    if (EVAL_FLAGS.has(name) === true || short_cluster_has(arg, SHORT_EVAL_ANYWHERE[kind]) === true) {
      return `refused ${base} eval flag '${arg}'`;
    }
  }
  // Past the script name these belong to the script (`node server.js -p 3000`).
  const own_flags = EVAL_FLAGS_BY_KIND[kind] ?? [];
  const value_options = VALUE_OPTIONS_BY_KIND[kind] ?? [];
  let is_value = false;
  for (const arg of args) {
    if (is_value === true) {
      is_value = false;
      continue;
    }
    if (arg.startsWith("-") === false) {
      return undefined;
    }
    if (own_flags.includes(flag_name(arg)) === true || short_cluster_has(arg, SHORT_EVAL_BEFORE_SCRIPT[kind]) === true) {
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

function refuse_env_chain(args: readonly string[]): string | undefined {
  for (const arg of args) {
    if (arg.startsWith("-") === true) {
      if (arg === "-S" || arg.startsWith("-S") === true || arg === "--split-string" || arg.startsWith("--split-string=") === true) {
        return "refused env -S / --split-string";
      }
      continue;
    }
    if (arg.includes("=") === true) {
      continue;
    }
    const base = base_of(arg);
    if (DOWNLOADERS.has(base) === true || SHELLS.has(base) === true) {
      return `refused env → '${base}'`;
    }
    return undefined;
  }
  return undefined;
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
  const base = base_of(command);
  if (DOWNLOADERS.has(base) === true) {
    return `refused download command '${base}'`;
  }
  if (SHELLS.has(base) === true) {
    return `refused shell '${base}'`;
  }
  if (base === "env") {
    return refuse_env_chain(args) ?? refuse_arg_downloaders(args);
  }
  return (
    refuse_bun_x(base, args) ??
    refuse_pkg_dlx(base, args) ??
    refuse_eval_args(base, args) ??
    refuse_arg_downloaders(args)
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
