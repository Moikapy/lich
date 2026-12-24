/**
 * First-run setup: one writer for `lich init` and the bare-`lich` wizard.
 * No network. Config discovery ignores the real user-home file.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TMP_BASE } from "./helpers/tmp_base.js";

const writes = vi.hoisted(() => ({ calls: [] as Array<{ work_dir: string; config: Record<string, unknown> }> }));
const wizard = vi.hoisted(() => ({ cancel: false, lines: [] as string[] }));
const tui_run = vi.hoisted(() => ({ configs: [] as Array<{ agent_name?: string; max_turns?: number; plugins?: unknown[]; providers?: Array<{ model?: string }> }> }));
const gateway_run = vi.hoisted(() => ({
  fn: vi.fn(async (_config: unknown, _platforms: readonly string[]) => 0),
}));
vi.mock("../src/cli_config.js", async (import_original) => {
  const actual = await import_original<typeof import("../src/cli_config.js")>();
  return {
    ...actual,
    write_lich_config: (...args: Parameters<typeof actual.write_lich_config>) => {
      const [work_dir, config] = args;
      writes.calls.push({ work_dir, config });
      return actual.write_lich_config(...args);
    },
  };
});

vi.mock("node:readline", () => ({
  createInterface: () => ({
    question: (_prompt: string, callback: (line: string) => void) => {
      if (wizard.cancel === true) {
        return;
      }
      callback(wizard.lines.shift() ?? "");
    },
    once: (event: string, callback: () => void) => {
      if (wizard.cancel === true && (event === "SIGINT" || event === "close")) {
        callback();
      }
    },
    removeListener: () => undefined,
    close: () => undefined,
  }),
}));

vi.mock("ink", () => ({
  render: () => ({ waitUntilExit: () => Promise.resolve() }),
}));

vi.mock("../src/tui.js", () => ({
  run_tui: async (config: { providers?: Array<{ model?: string }> }) => {
    tui_run.configs.push(config);
    return 0;
  },
}));

vi.mock("../src/gateway.js", () => ({
  run_gateway: gateway_run.fn,
}));

import { parse_agent_config } from "../src/agent/config.js";
import { config_search_paths, existing_config_path, global_config_path, load_layered_config, project_config_path, write_lich_config } from "../src/cli_config.js";
import { platform_token_env, read_platform_token } from "../src/gateway/token_env.js";
import { ask_save_global, build_setup_config, collect_setup_answers } from "../src/setup_wizard.js";
import { run_cli } from "../src/cli.js";
import { tui_banner_text } from "../src/tui/state.js";
import { LICH_THEME } from "../src/util/lore.js";

const created: string[] = [];
const saved_env: Record<string, string | undefined> = {};

function make_temp_dir(prefix: string): string {
  mkdirSync(TMP_BASE, { recursive: true });
  const dir = mkdtempSync(path.join(TMP_BASE, `${prefix}-`));
  created.push(dir);
  return dir;
}

function set_tty(value: boolean): () => void {
  const previous = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value });
  return () => {
    if (previous === undefined) {
      Reflect.deleteProperty(process.stdin, "isTTY");
      return;
    }
    Object.defineProperty(process.stdin, "isTTY", previous);
  };
}

function without_model_env(body: () => Promise<void>): Promise<void> {
  const keys = ["LICH_MODEL", "LICH_PROVIDER_KIND", "LICH_BASE_URL", "LICH_API_KEY_ENV"] as const;
  const saved: Record<string, string | undefined> = {};
  for (const key of keys) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  return body().finally(() => {
    for (const key of keys) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  });
}

beforeEach(() => {
  writes.calls = [];
  wizard.cancel = false;
  wizard.lines = [];
  tui_run.configs = [];
  gateway_run.fn.mockClear();
  for (const key of ["LICH_MODEL", "LICH_PROVIDER_KIND", "LICH_PROFILE"] as const) {
    saved_env[key] = process.env[key];
    delete process.env[key];
  }
  // An empty HOME per test, so a real ~/.lich or ~/.config/lich never leaks in.
  saved_env["HOME"] = process.env.HOME;
  process.env.HOME = make_temp_dir("home");
});

afterEach(() => {
  for (const key of Object.keys(saved_env)) {
    if (saved_env[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = saved_env[key];
    }
  }
  while (created.length > 0) {
    const dir = created.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("write_lich_config", () => {
  it("writes once and does not overwrite an existing config", () => {
    const dir = make_temp_dir("write");
    const first = write_lich_config(dir, { providers: [{ kind: "ollama", name: "main", model: "first" }] });
    const file = project_config_path(dir);
    expect(first.written).toBe(true);
    expect(existsSync(file)).toBe(true);
    const original = readFileSync(file, "utf8");
    const second = write_lich_config(dir, { providers: [{ kind: "ollama", name: "main", model: "second" }] });
    expect(second.written).toBe(false);
    expect(second.message).toContain("already exists");
    expect(second.message).toContain("not overwriting");
    expect(readFileSync(file, "utf8")).toBe(original);
  });

  it("finds a user-home config without touching the project file", () => {
    const dir = make_temp_dir("home");
    const home = path.join(dir, "home-config.json");
    writeFileSync(home, "{}\n");
    const [project] = config_search_paths(dir);
    const spliced = [project, path.resolve(home)];
    expect(spliced).toEqual([project_config_path(dir), path.resolve(home)]);
    expect(spliced.find((candidate) => candidate !== undefined && existsSync(candidate))).toBe(path.resolve(home));
    expect(existsSync(project_config_path(dir))).toBe(false);
  });
});

describe("lich init and bare lich", () => {
  it("share write_lich_config, and init does not overwrite", async () => {
    await without_model_env(async () => {
      const init_dir = make_temp_dir("init");
      const wizard_dir = make_temp_dir("wizard");
      const restore_tty = set_tty(true);
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      try {
        expect(await run_cli(["init", "--work-dir", init_dir])).toBe(0);
        expect(await run_cli(["--work-dir", wizard_dir])).toBe(0);
        expect(writes.calls.map((call) => call.work_dir)).toEqual([init_dir, wizard_dir]);
        const init_file = project_config_path(init_dir);
        const before = readFileSync(init_file, "utf8");
        expect(JSON.parse(before)).toMatchObject({ providers: [{ kind: "ollama" }] });
        expect(stdout.mock.calls.map((call) => String(call[0])).join("")).toContain("edit the model");
        stdout.mockClear();
        expect(await run_cli(["init", "--work-dir", init_dir])).toBe(0);
        expect(readFileSync(init_file, "utf8")).toBe(before);
        expect(stdout.mock.calls.map((call) => String(call[0])).join("")).toContain("not overwriting");
        expect(writes.calls).toHaveLength(3);
      } finally {
        stdout.mockRestore();
        restore_tty();
      }
    });
  });

  it("writes --model once, does not overwrite, and does not read a prompt", async () => {
    await without_model_env(async () => {
      const dir = make_temp_dir("init-model");
      wizard.lines = ["should-not-be-read"];
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      try {
        expect(await run_cli(["init", "--model", "script-model", "--work-dir", dir])).toBe(0);
        const file = project_config_path(dir);
        const body = readFileSync(file, "utf8");
        expect(JSON.parse(body)).toMatchObject({ providers: [{ model: "script-model" }] });
        expect(body).not.toContain("<model-name>");
        expect(stdout.mock.calls.map((call) => String(call[0])).join("")).not.toContain("edit the model");
        expect(wizard.lines).toEqual(["should-not-be-read"]);
        stdout.mockClear();
        expect(await run_cli(["init", "--model", "other-model", "--work-dir", dir])).toBe(0);
        expect(readFileSync(file, "utf8")).toBe(body);
        expect(stdout.mock.calls.map((call) => String(call[0])).join("")).toContain("not overwriting");
        expect(wizard.lines).toEqual(["should-not-be-read"]);
      } finally {
        stdout.mockRestore();
      }
    });
  });

  it("lets init flags win over LICH_MODEL", async () => {
    const dir = make_temp_dir("init-flag-wins");
    process.env.LICH_MODEL = "from-env";
    process.env.LICH_PROVIDER_KIND = "ollama";
    try {
      expect(await run_cli(["init", "--work-dir", dir, "--model", "from-flag", "--provider-kind", "anthropic"])).toBe(0);
      expect(JSON.parse(readFileSync(project_config_path(dir), "utf8"))).toMatchObject({
        providers: [
          {
            kind: "anthropic",
            model: "from-flag",
            base_url: "https://api.anthropic.com",
            api_key_env: "ANTHROPIC_API_KEY",
          },
        ],
      });
    } finally {
      delete process.env.LICH_MODEL;
      delete process.env.LICH_PROVIDER_KIND;
    }
  });

  it("clears a stale ollama base_url when --provider-kind changes", async () => {
    const dir = make_temp_dir("init-kind-clears-url");
    expect(await run_cli(["init", "--work-dir", dir, "--model", "claude", "--provider-kind", "anthropic"])).toBe(0);
    const provider = JSON.parse(readFileSync(project_config_path(dir), "utf8")).providers[0] as Record<string, unknown>;
    expect(provider["base_url"]).toBe("https://api.anthropic.com");
    expect(provider["base_url"]).not.toBe("http://localhost:11434");
  });

  it("keeps a custom base_url when --provider-kind repeats the same kind", async () => {
    const dir = make_temp_dir("init-kind-same");
    write_lich_config(dir, {
      providers: [{ kind: "ollama", name: "main", model: "llama", base_url: "http://gpu-box:11434" }],
    });
    tui_run.configs = [];
    expect(await run_cli(["tui", "--work-dir", dir, "--provider-kind", "ollama"])).toBe(0);
    const provider = tui_run.configs[0]?.providers?.[0] as Record<string, unknown> | undefined;
    expect(provider?.["base_url"]).toBe("http://gpu-box:11434");
  });

  it("applies a positive --max-turns and rejects a bad value before the tui", async () => {
    const dir = make_temp_dir("cli-max-turns");
    write_lich_config(dir, {
      providers: [{ kind: "ollama", name: "main", model: "llama" }],
    });
    tui_run.configs = [];
    await expect(run_cli(["tui", "--work-dir", dir, "--max-turns", "0"])).rejects.toThrow(/positive integer/);
    await expect(run_cli(["tui", "--work-dir", dir, "--max-turns", "2.5"])).rejects.toThrow(/positive integer/);
    await expect(run_cli(["tui", "--work-dir", dir, "--max-turns", "--model"])).rejects.toThrow(/requires a value/);
    expect(tui_run.configs).toEqual([]);
    expect(await run_cli(["tui", "--work-dir", dir, "--max-turns", "4"])).toBe(0);
    expect(tui_run.configs[0]?.max_turns).toBe(4);
  });

  it("keeps an explicit base url and key env across a kind switch", async () => {
    const dir = make_temp_dir("kind-explicit-url");
    write_lich_config(dir, {
      providers: [
        {
          kind: "openai_compat",
          name: "main",
          model: "gpt",
          base_url: "https://api.openai.com/v1",
          api_key_env: "OPENAI_API_KEY",
        },
      ],
    });
    tui_run.configs = [];
    expect(await run_cli([
      "tui",
      "--work-dir",
      dir,
      "--provider-kind",
      "anthropic",
      "--base-url",
      "https://proxy.example/v1",
      "--api-key-env",
      "MY_ANTHROPIC_KEY",
    ])).toBe(0);
    const provider = tui_run.configs[0]?.providers?.[0] as Record<string, unknown> | undefined;
    expect(provider?.["kind"]).toBe("anthropic");
    expect(provider?.["base_url"]).toBe("https://proxy.example/v1");
    expect(provider?.["api_key_env"]).toBe("MY_ANTHROPIC_KEY");
  });

  it("rejects extra positionals and an unknown provider kind before starting", async () => {
    const dir = make_temp_dir("cli-guards");
    await expect(run_cli(["chat", "do the thing", "--work-dir", dir])).rejects.toThrow(
      "chat mode takes no task argument",
    );
    await expect(run_cli(["init", "extra", "--work-dir", dir])).rejects.toThrow("init takes no extra arguments");
    await expect(run_cli(["serve", "extra", "--work-dir", dir])).rejects.toThrow("serve takes no arguments");
    await expect(run_cli(["update", "now"])).rejects.toThrow("update takes no arguments");
    await expect(run_cli(["tui", "--work-dir", dir, "--provider-kind", "bedrock", "--model", "x"])).rejects.toThrow(
      'lich tui: unknown provider kind "bedrock" (expected openai_compat, anthropic, or ollama)',
    );
    expect(tui_run.configs).toEqual([]);
    expect(writes.calls).toEqual([]);
    expect(gateway_run.fn).not.toHaveBeenCalled();
    expect(existsSync(project_config_path(dir))).toBe(false);
  });

  it("drops api_key_env when switching anthropic to ollama", async () => {
    const dir = make_temp_dir("init-kind-to-ollama");
    write_lich_config(dir, {
      providers: [
        {
          kind: "anthropic",
          name: "main",
          model: "claude",
          base_url: "https://api.anthropic.com",
          api_key_env: "ANTHROPIC_API_KEY",
        },
      ],
    });
    tui_run.configs = [];
    expect(await run_cli(["tui", "--work-dir", dir, "--provider-kind", "ollama"])).toBe(0);
    const provider = tui_run.configs[0]?.providers?.[0] as Record<string, unknown> | undefined;
    expect(provider?.["base_url"]).toBe("http://localhost:11434");
    expect(provider?.["api_key_env"]).toBeUndefined();
  });

  it("skips the wizard when .lich/config.json already exists", async () => {
    const dir = make_temp_dir("skip");
    const file = project_config_path(dir);
    write_lich_config(dir, { providers: [{ kind: "ollama", name: "main", model: "kept" }], agent_name: "kept" });
    const original = readFileSync(file, "utf8");
    writes.calls = [];
    const restore_tty = set_tty(true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await run_cli(["--work-dir", dir])).toBe(0);
      expect(writes.calls).toHaveLength(0);
      expect(readFileSync(file, "utf8")).toBe(original);
      expect(stdout.mock.calls.map((call) => String(call[0])).join("")).toContain("skipping setup");
    } finally {
      stdout.mockRestore();
      restore_tty();
    }
  });

  it("does not write from non-TTY, cancelled setup, or scripted modes", async () => {
    const dir = make_temp_dir("no-write");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const restore_tty = set_tty(false);
    try {
      expect(await run_cli(["--work-dir", dir])).toBe(1);
      expect(stderr.mock.calls.map((call) => String(call[0])).join("")).toContain("not a TTY");
      expect(writes.calls).toHaveLength(0);
      expect(existsSync(project_config_path(dir))).toBe(false);
    } finally {
      restore_tty();
      stderr.mockRestore();
    }

    const restore_on = set_tty(true);
    wizard.cancel = true;
    const stderr_cancel = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await run_cli(["--work-dir", dir])).toBe(1);
      expect(writes.calls).toHaveLength(0);
      expect(existsSync(project_config_path(dir))).toBe(false);
      expect(stderr_cancel.mock.calls.map((call) => String(call[0])).join("")).toContain("nothing written");
    } finally {
      stderr_cancel.mockRestore();
      restore_on();
      wizard.cancel = false;
    }

    await expect(run_cli(["tui", "--work-dir", dir])).rejects.toThrow(/no model configured/);
    await expect(run_cli(["chat", "--work-dir", dir])).rejects.toThrow(/no model configured/);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await run_cli(["config"])).toBe(0);
    } finally {
      stdout.mockRestore();
    }
    expect(writes.calls).toHaveLength(0);
  });

  it("prefills the provider step from LICH_MODEL and still writes a config", async () => {
    const dir = make_temp_dir("env-model");
    process.env.LICH_MODEL = "env-model";
    const restore_tty = set_tty(true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await run_cli(["--work-dir", dir])).toBe(0);
      expect(writes.calls).toHaveLength(1);
      expect(writes.calls[0]?.config).toMatchObject({ providers: [{ model: "env-model" }] });
      expect(existsSync(project_config_path(dir))).toBe(true);
      expect(tui_run.configs[0]?.providers?.[0]?.model).toBe("env-model");
    } finally {
      delete process.env.LICH_MODEL;
      stdout.mockRestore();
      restore_tty();
    }
  });

  it("prefills the provider step from --model and still writes a config", async () => {
    const dir = make_temp_dir("flag-model");
    const restore_tty = set_tty(true);
    try {
      expect(await run_cli(["--work-dir", dir, "--model", "flag-model"])).toBe(0);
      expect(writes.calls).toHaveLength(1);
      expect(writes.calls[0]?.config).toMatchObject({ providers: [{ model: "flag-model" }] });
      expect(existsSync(project_config_path(dir))).toBe(true);
      expect(tui_run.configs[0]?.providers?.[0]?.model).toBe("flag-model");
    } finally {
      restore_tty();
    }
  });

  it("skips setup on a global ~/.lich/config.json and loads it for --work-dir, not the cwd project", async () => {
    const dir = make_temp_dir("pin-home");
    const global_dir = path.join(String(process.env.HOME), ".lich");
    mkdirSync(global_dir, { recursive: true });
    writeFileSync(path.join(global_dir, "config.json"), JSON.stringify({
      providers: [{ kind: "ollama", name: "main", model: "from-home" }],
    }));
    const cwd_dir = make_temp_dir("pin-cwd");
    mkdirSync(path.join(cwd_dir, ".lich"), { recursive: true });
    writeFileSync(path.join(cwd_dir, ".lich", "config.json"), JSON.stringify({
      providers: [{ kind: "ollama", name: "main", model: "from-cwd" }],
    }));
    const previous = process.cwd();
    process.chdir(cwd_dir);
    const restore_tty = set_tty(true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await run_cli(["--work-dir", dir])).toBe(0);
      expect(writes.calls).toHaveLength(0);
      expect(stdout.mock.calls.map((call) => String(call[0])).join("")).toContain("skipping setup");
      expect(tui_run.configs[0]?.providers?.[0]?.model).toBe("from-home");
      expect(existsSync(project_config_path(dir))).toBe(false);
    } finally {
      process.chdir(previous);
      stdout.mockRestore();
      restore_tty();
    }
  });

  it("bare lich merges the project config over the global one", async () => {
    const dir = make_temp_dir("merge");
    const global_dir = path.join(String(process.env.HOME), ".lich");
    mkdirSync(global_dir, { recursive: true });
    writeFileSync(path.join(global_dir, "config.json"), JSON.stringify({
      agent_name: "wight",
      max_turns: 7,
      providers: [{ kind: "ollama", name: "main", model: "from-home" }],
    }));
    mkdirSync(path.join(dir, ".lich"), { recursive: true });
    writeFileSync(project_config_path(dir), JSON.stringify({ max_turns: 3 }));
    const restore_tty = set_tty(true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await run_cli(["--work-dir", dir])).toBe(0);
      expect(writes.calls).toHaveLength(0);
      const config = tui_run.configs[0];
      expect(config?.agent_name).toBe("wight");
      expect(config?.max_turns).toBe(3);
      expect(config?.providers?.[0]?.model).toBe("from-home");
    } finally {
      stdout.mockRestore();
      restore_tty();
    }
  });

  it("wizard can save the answers as the global default and keep project plugins in the project file", async () => {
    const dir = make_temp_dir("wizard-global");
    mkdirSync(path.join(dir, ".lich", "plugins"), { recursive: true });
    writeFileSync(path.join(dir, ".lich", "plugins", "demo.ts"), "export const plugin = { name: 'demo', tools: [] };\n");
    // name, kind, model, base url, key env, gateway, plugin demo.ts, save global
    wizard.lines = ["ada", "", "global-model", "", "", "", "y", "y"];
    const restore_tty = set_tty(true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await run_cli(["--work-dir", dir])).toBe(0);
      const global = JSON.parse(readFileSync(global_config_path(), "utf8")) as Record<string, unknown>;
      expect(global["agent_name"]).toBe("ada");
      expect(global["plugins"]).toBeUndefined();
      expect(JSON.parse(readFileSync(project_config_path(dir), "utf8"))).toEqual({ plugins: [".lich/plugins/demo.ts"] });
      const config = tui_run.configs[0];
      expect(config?.agent_name).toBe("ada");
      expect(config?.providers?.[0]?.model).toBe("global-model");
      expect(config?.plugins).toEqual([".lich/plugins/demo.ts"]);
    } finally {
      stdout.mockRestore();
      restore_tty();
    }
  });

  it("wizard writes the global file once, with absolute plugin paths, when the work_dir is home", async () => {
    const home = String(process.env.HOME);
    mkdirSync(path.join(home, ".lich", "plugins"), { recursive: true });
    writeFileSync(path.join(home, ".lich", "plugins", "demo.ts"), "export const plugin = { name: 'demo', tools: [] };\n");
    wizard.lines = ["", "", "home-model", "", "", "", "y", "y"];
    const restore_tty = set_tty(true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await run_cli(["--work-dir", home])).toBe(0);
      const written = JSON.parse(readFileSync(global_config_path(), "utf8")) as Record<string, unknown>;
      // Absolute, so other projects that load this file as their global layer find the plugin too.
      const absolute = path.join(home, ".lich", "plugins", "demo.ts");
      expect(written["plugins"]).toEqual([absolute]);
      expect((written["providers"] as Array<{ model: string }>)[0]?.model).toBe("home-model");
      expect(tui_run.configs[0]?.plugins).toEqual([absolute]);
      tui_run.configs = [];
      const other = make_temp_dir("other-project");
      expect(await run_cli(["--work-dir", other])).toBe(0);
      expect(tui_run.configs[0]?.plugins).toEqual([absolute]);
    } finally {
      stdout.mockRestore();
      restore_tty();
    }
  });

  it("wizard writes only the global file when saving globally with no plugins, and only the project file by default", async () => {
    const restore_tty = set_tty(true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const global_dir = make_temp_dir("wizard-global-only");
      wizard.lines = ["", "", "m1", "", "", "", "yes"];
      expect(await run_cli(["--work-dir", global_dir])).toBe(0);
      expect(existsSync(global_config_path())).toBe(true);
      expect(existsSync(project_config_path(global_dir))).toBe(false);

      rmSync(global_config_path());
      const project_dir = make_temp_dir("wizard-project-only");
      wizard.lines = ["", "", "m2", "", "", ""];
      expect(await run_cli(["--work-dir", project_dir])).toBe(0);
      expect(existsSync(project_config_path(project_dir))).toBe(true);
      expect(existsSync(global_config_path())).toBe(false);
    } finally {
      stdout.mockRestore();
      restore_tty();
    }
  });

  it("lich init --global writes ~/.lich/config.json without work_dir, and never overwrites it", async () => {
    await without_model_env(async () => {
      const dir = make_temp_dir("init-global");
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      try {
        expect(await run_cli(["init", "--global", "--model", "g-model", "--work-dir", dir])).toBe(0);
        const global = JSON.parse(readFileSync(global_config_path(), "utf8")) as Record<string, unknown>;
        expect((global["providers"] as Array<{ model: string }>)[0]?.model).toBe("g-model");
        expect(global["work_dir"]).toBeUndefined();
        expect(existsSync(project_config_path(dir))).toBe(false);
        const before = readFileSync(global_config_path(), "utf8");
        expect(await run_cli(["init", "--global", "--model", "other"])).toBe(0);
        expect(readFileSync(global_config_path(), "utf8")).toBe(before);
      } finally {
        stdout.mockRestore();
      }
      await expect(run_cli(["tui", "--global"])).rejects.toThrow("unknown flag: --global");
    });
  });

  it("lich init --global refuses to hide a legacy config", async () => {
    const home = String(process.env.HOME);
    const legacy = path.join(home, ".config", "lich", "config.json");
    mkdirSync(path.dirname(legacy), { recursive: true });
    const body = JSON.stringify({ agent_name: "legacy", tools_enabled: ["read_file"] });
    writeFileSync(legacy, body);
    await expect(run_cli(["init", "--global", "--model", "starter"])).rejects.toThrow(
      "legacy config at ~/.config/lich/config.json is still in use",
    );
    expect(existsSync(global_config_path())).toBe(false);
    await expect(run_cli(["init", "--work-dir", home, "--model", "starter"])).rejects.toThrow(
      "legacy config at ~/.config/lich/config.json is still in use",
    );
    expect(existsSync(global_config_path())).toBe(false);
    expect(readFileSync(legacy, "utf8")).toBe(body);
  });

  it("lich init --global leaves an existing global file when a legacy file is also present", async () => {
    const home = String(process.env.HOME);
    const global_body = `${JSON.stringify({ agent_name: "kept", max_turns: 9 })}\n`;
    mkdirSync(path.dirname(global_config_path()), { recursive: true });
    writeFileSync(global_config_path(), global_body);
    const legacy = path.join(home, ".config", "lich", "config.json");
    mkdirSync(path.dirname(legacy), { recursive: true });
    const legacy_body = JSON.stringify({ agent_name: "legacy", tools_enabled: ["read_file"] });
    writeFileSync(legacy, legacy_body);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await run_cli(["init", "--global", "--model", "starter"])).toBe(0);
      expect(readFileSync(global_config_path(), "utf8")).toBe(global_body);
      expect(readFileSync(legacy, "utf8")).toBe(legacy_body);
    } finally {
      stdout.mockRestore();
    }
  });

  it("lich profile create runs the wizard into ~/.lich/profiles/<name>.json and never overwrites", async () => {
    const restore_tty = set_tty(true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      wizard.lines = ["coder", "", "code-model", "", "", ""];
      expect(await run_cli(["profile", "create", "coder"])).toBe(0);
      const file = path.join(String(process.env.HOME), ".lich", "profiles", "coder.json");
      const written = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      expect(written["agent_name"]).toBe("coder");
      expect(written["plugins"]).toEqual([]);
      await expect(run_cli(["profile", "create", "coder"])).rejects.toThrow("already exists");
    } finally {
      stdout.mockRestore();
      restore_tty();
    }
  });

  it("lich profile use records the default in ~/.lich/config.json, keeping its other keys, and list marks it", async () => {
    const home = String(process.env.HOME);
    mkdirSync(path.join(home, ".lich", "profiles"), { recursive: true });
    writeFileSync(path.join(home, ".lich", "profiles", "coder.json"), JSON.stringify({ agent_name: "coder" }));
    writeFileSync(path.join(home, ".lich", "profiles", "bard.md"), "You are a bard.");
    writeFileSync(global_config_path(), JSON.stringify({ max_turns: 4 }));
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await run_cli(["profile", "use", "coder"])).toBe(0);
      expect(JSON.parse(readFileSync(global_config_path(), "utf8"))).toEqual({ max_turns: 4, profile: "coder" });
      stdout.mockClear();
      expect(await run_cli(["profile", "list"])).toBe(0);
      expect(stdout.mock.calls.map((call) => String(call[0])).join("")).toBe("  bard (soul)\n* coder\n");
      await expect(run_cli(["profile", "use", "ghost"])).rejects.toThrow("profile not found: ghost");
    } finally {
      stdout.mockRestore();
    }
  });

  it("lich profile use copies a legacy config into ~/.lich/config.json instead of hiding it", async () => {
    const home = String(process.env.HOME);
    mkdirSync(path.join(home, ".lich", "profiles"), { recursive: true });
    writeFileSync(path.join(home, ".lich", "profiles", "coder.json"), JSON.stringify({ agent_name: "coder" }));
    const legacy = path.join(home, ".config", "lich", "config.json");
    mkdirSync(path.dirname(legacy), { recursive: true });
    const legacy_body = {
      max_turns: 4,
      tools_enabled: ["read_file"],
      work_dir: "/should-not-stick",
      session_dir: "/also-not",
      plugins: ["plugin.mjs", { path: "obj.mjs", settings: { a: 1 } }],
    };
    writeFileSync(legacy, JSON.stringify(legacy_body));
    chmodSync(legacy, 0o600);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await run_cli(["profile", "use", "coder"])).toBe(0);
      expect(readFileSync(legacy, "utf8")).toBe(JSON.stringify(legacy_body));
      const global = JSON.parse(readFileSync(global_config_path(), "utf8")) as Record<string, unknown>;
      expect(global["max_turns"]).toBe(4);
      expect(global["tools_enabled"]).toEqual(["read_file"]);
      expect(global["profile"]).toBe("coder");
      expect(global["work_dir"]).toBeUndefined();
      expect(global["session_dir"]).toBeUndefined();
      expect(global["plugins"]).toEqual([
        path.join(home, ".config", "lich", "plugin.mjs"),
        { path: path.join(home, ".config", "lich", "obj.mjs"), settings: { a: 1 } },
      ]);
      expect(statSync(global_config_path()).mode & 0o777).toBe(0o600);
      const work = make_temp_dir("after-profile-use");
      const layered = load_layered_config(work);
      expect(layered?.config["agent_name"]).toBe("coder");
      expect(layered?.config["tools_enabled"]).toEqual(["read_file"]);
      expect(layered?.sources[0]).toBe(global_config_path());
      expect(String(stderr.mock.calls[0]?.[0])).toContain("copied the legacy config");
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
    }
  });

  it("lich profile use keeps an existing global config when a legacy file is also present", async () => {
    const home = String(process.env.HOME);
    mkdirSync(path.join(home, ".lich", "profiles"), { recursive: true });
    writeFileSync(path.join(home, ".lich", "profiles", "coder.json"), JSON.stringify({ agent_name: "coder" }));
    const global_body = { max_turns: 9, tools_enabled: ["grep_files"] };
    writeFileSync(global_config_path(), JSON.stringify(global_body));
    chmodSync(global_config_path(), 0o640);
    const legacy = path.join(home, ".config", "lich", "config.json");
    mkdirSync(path.dirname(legacy), { recursive: true });
    const legacy_body = {
      max_turns: 1,
      tools_enabled: ["read_file"],
      plugins: ["plugin.mjs"],
    };
    writeFileSync(legacy, JSON.stringify(legacy_body));
    chmodSync(legacy, 0o600);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await run_cli(["profile", "use", "coder"])).toBe(0);
      expect(JSON.parse(readFileSync(global_config_path(), "utf8"))).toEqual({ ...global_body, profile: "coder" });
      expect(statSync(global_config_path()).mode & 0o777).toBe(0o640);
      expect(readFileSync(legacy, "utf8")).toBe(JSON.stringify(legacy_body));
      expect(stderr.mock.calls.map((call) => String(call[0])).join("")).not.toContain("copied the legacy config");
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
    }
  });

  it("lich profile use does not create a global file when the legacy config is invalid", async () => {
    const home = String(process.env.HOME);
    mkdirSync(path.join(home, ".lich", "profiles"), { recursive: true });
    writeFileSync(path.join(home, ".lich", "profiles", "coder.json"), JSON.stringify({ agent_name: "coder" }));
    const legacy = path.join(home, ".config", "lich", "config.json");
    mkdirSync(path.dirname(legacy), { recursive: true });
    writeFileSync(legacy, "[");
    await expect(run_cli(["profile", "use", "coder"])).rejects.toThrow("invalid config json");
    expect(existsSync(global_config_path())).toBe(false);
    expect(readFileSync(legacy, "utf8")).toBe("[");
  });

  it("rejects a bad profile command before it writes, and a non-TTY or cancelled create writes nothing", async () => {
    const profile_file = path.join(String(process.env.HOME), ".lich", "profiles", "coder.json");
    await expect(run_cli(["profile"])).rejects.toThrow("profile requires list, show, create, or use");
    await expect(run_cli(["profile", "list", "extra"])).rejects.toThrow("profile list takes no name");
    await expect(run_cli(["profile", "show", "coder", "extra"])).rejects.toThrow("profile takes one name");
    await expect(run_cli(["profile", "show"])).rejects.toThrow("profile show requires a name");
    await expect(run_cli(["profile", "use", "../x"])).rejects.toThrow("invalid profile name");
    expect(existsSync(profile_file)).toBe(false);

    const restore_tty = set_tty(false);
    try {
      await expect(run_cli(["profile", "create", "coder"])).rejects.toThrow("profile create needs a TTY");
      expect(existsSync(profile_file)).toBe(false);
    } finally {
      restore_tty();
    }

    const restore_on = set_tty(true);
    wizard.cancel = true;
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await run_cli(["profile", "create", "coder"])).toBe(1);
      expect(stderr.mock.calls.map((call) => String(call[0])).join("")).toContain("profile create cancelled");
      expect(existsSync(profile_file)).toBe(false);
    } finally {
      stderr.mockRestore();
      restore_on();
      wizard.cancel = false;
    }
  });

  it("shows json and soul, lists only slug names, and can select a soul-only profile", async () => {
    const home = String(process.env.HOME);
    const dir = path.join(home, ".lich", "profiles");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "NotASlug.json"), "{}\n");
    writeFileSync(path.join(dir, "notes.txt"), "nope\n");
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await run_cli(["profile", "list"])).toBe(0);
      expect(stdout.mock.calls.map((call) => String(call[0])).join("")).toContain("no profiles in ");
      writeFileSync(path.join(dir, "coder.json"), "{\n  \"agent_name\": \"coder\"\n}\n");
      writeFileSync(path.join(dir, "coder.md"), "  soul text  \n");
      writeFileSync(path.join(dir, "bard.md"), "You are a bard.\n");
      stdout.mockClear();
      expect(await run_cli(["profile", "show", "coder"])).toBe(0);
      const shown = stdout.mock.calls.map((call) => String(call[0])).join("");
      expect(shown).toContain('"agent_name": "coder"');
      expect(shown).toContain("(system prompt, 9 chars)");
      stdout.mockClear();
      expect(await run_cli(["profile", "list"])).toBe(0);
      expect(stdout.mock.calls.map((call) => String(call[0])).join("")).toBe("  bard (soul)\n  coder (soul)\n");
      await expect(run_cli(["profile", "show", "missing"])).rejects.toThrow(/^profile not found: missing$/);
      expect(await run_cli(["profile", "use", "bard"])).toBe(0);
      expect(JSON.parse(readFileSync(global_config_path(), "utf8"))).toEqual({ profile: "bard" });
    } finally {
      stdout.mockRestore();
    }
  });

  it("bare lich --profile skips the wizard and runs with the profile; --profile with --config is rejected", async () => {
    const home = String(process.env.HOME);
    mkdirSync(path.join(home, ".lich", "profiles"), { recursive: true });
    writeFileSync(path.join(home, ".lich", "profiles", "coder.json"), JSON.stringify({
      agent_name: "coder",
      providers: [{ kind: "ollama", name: "main", model: "code-model" }],
    }));
    const dir = make_temp_dir("profile-run");
    const restore_tty = set_tty(true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      wizard.lines = ["should-not-be-read"];
      expect(await run_cli(["--work-dir", dir, "--profile", "coder"])).toBe(0);
      expect(writes.calls).toHaveLength(0);
      expect(tui_run.configs[0]?.agent_name).toBe("coder");
      expect(tui_run.configs[0]?.providers?.[0]?.model).toBe("code-model");
      await expect(run_cli(["tui", "--profile", "coder", "--config", global_config_path()])).rejects.toThrow(
        "--profile cannot be combined with --config",
      );
      await expect(run_cli(["tui", "--profile", "ghost"])).rejects.toThrow("lich tui: profile not found: ghost");
    } finally {
      stdout.mockRestore();
      restore_tty();
    }
  });

  it("lets lich tui pick up the file lich init wrote", async () => {
    await without_model_env(async () => {
      const dir = make_temp_dir("tui-pickup");
      const previous = process.cwd();
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      process.chdir(dir);
      try {
        expect(await run_cli(["init"])).toBe(0);
        expect(await run_cli(["tui"])).toBe(0);
        const parsed = parse_agent_config(JSON.parse(readFileSync(project_config_path(dir), "utf8")));
        expect(parsed.providers[0]?.model).toBe("<model-name>");
        expect(parsed.agent_name).toBe("lich");
      } finally {
        process.chdir(previous);
        stdout.mockRestore();
      }
    });
  });

  it("applies prompt, log, theme, and session flags without rewriting the file", async () => {
    const dir = make_temp_dir("cli-overrides");
    const session_dir = path.join(dir, "sessions");
    write_lich_config(dir, {
      providers: [{ kind: "ollama", name: "main", model: "kept" }],
      system_prompt: "from file",
      log_level: "error",
      theme: "lich",
      session_dir: path.join(dir, "from-file"),
    });
    writes.calls = [];
    expect(await run_cli([
      "tui",
      "--work-dir",
      dir,
      "--system-prompt",
      "from flag",
      "--log-level",
      "warn",
      "--theme",
      "vampire",
      "--session-dir",
      session_dir,
    ])).toBe(0);
    const config = tui_run.configs[0] as {
      system_prompt?: string;
      log_level?: string;
      theme?: string;
      session_dir?: string;
    } | undefined;
    expect(config?.system_prompt).toBe("from flag");
    expect(config?.log_level).toBe("warn");
    expect(config?.theme).toBe("vampire");
    expect(config?.session_dir).toBe(session_dir);
    expect(writes.calls).toEqual([]);
    const saved = JSON.parse(readFileSync(project_config_path(dir), "utf8")) as {
      system_prompt?: string;
      log_level?: string;
    };
    expect(saved.system_prompt).toBe("from file");
    expect(saved.log_level).toBe("error");

    tui_run.configs = [];
    await expect(run_cli(["tui", "--work-dir", dir, "--log-level", "INFO"])).rejects.toThrow(/lich tui:[\s\S]*"log_level"/);
    await expect(run_cli(["tui", "--work-dir", dir, "--log-level", "trace"])).rejects.toThrow(/lich tui:[\s\S]*"log_level"/);
    await expect(run_cli(["tui", "--work-dir", dir, "--theme", ""])).rejects.toThrow(/lich tui:[\s\S]*"theme"/);
    await expect(run_cli(["tui", "--work-dir", dir, "--log-level", "--theme"])).rejects.toThrow(
      "--log-level requires a value",
    );
    await expect(run_cli(["tui", "--work-dir", dir, "--system-prompt", "--model"])).rejects.toThrow(
      "--system-prompt requires a value",
    );
    await expect(run_cli(["tui", "--work-dir", dir, "--session-dir", "--system-prompt"])).rejects.toThrow(
      "--session-dir requires a value",
    );
    expect(tui_run.configs).toEqual([]);
  });
});

describe("setup wizard fields", () => {
  it("defaults a blank ollama setup to qwen3:8b on localhost", async () => {
    const dir = make_temp_dir("ollama-default");
    const answers = await collect_setup_answers(dir, async () => "");
    expect(answers).toMatchObject({
      agent_name: "lich",
      provider_kind: "ollama",
      model: "qwen3:8b",
      base_url: "http://localhost:11434",
      platforms: [],
      plugins: [],
    });
    expect(answers?.api_key_env).toBeUndefined();
  });

  it("lands name, provider, gateway env names, and plugins in the agent config", async () => {
    const dir = make_temp_dir("fields");
    mkdirSync(path.join(dir, ".lich", "plugins"), { recursive: true });
    writeFileSync(path.join(dir, ".lich", "plugins", "demo.ts"), "export const plugin = { name: 'demo', tools: [] };\n");
    const script = [
      "ada",
      "anthropic",
      "claude-test",
      "https://example.test/v1",
      "MY_ANTHROPIC_KEY",
      "telegram, webhook",
      "MY_TG_TOKEN",
      "LICH_GATEWAY_TOKEN",
      "y",
    ];
    let index = 0;
    const answers = await collect_setup_answers(dir, async () => script[index++]);
    expect(answers).toBeDefined();
    if (answers === undefined) {
      return;
    }
    const raw = build_setup_config(answers);
    const written = write_lich_config(dir, raw);
    expect(written.written).toBe(true);
    const body = readFileSync(written.path, "utf8");
    expect(body).not.toContain("super-secret");
    const config = parse_agent_config(JSON.parse(body));
    expect(config.agent_name).toBe("ada");
    expect(config.providers[0]).toMatchObject({
      kind: "anthropic",
      model: "claude-test",
      base_url: "https://example.test/v1",
      api_key_env: "MY_ANTHROPIC_KEY",
    });
    expect(config.gateway?.platforms).toEqual(["telegram", "webhook"]);
    expect(config.gateway?.token_envs).toEqual({ telegram: "MY_TG_TOKEN", webhook: "LICH_GATEWAY_TOKEN" });
    expect(config.plugins).toEqual([".lich/plugins/demo.ts"]);
    expect(tui_banner_text(LICH_THEME, "0.3.0", config.providers[0]?.model ?? "", config.providers[0]?.kind ?? "")).toBe(
      "⚱ lich v0.3.0 — the agent that will not stay dead · claude-test (anthropic)",
    );
    process.env.MY_TG_TOKEN = "super-secret";
    try {
      expect(read_platform_token(config, "telegram")).toBe("super-secret");
      expect(readFileSync(written.path, "utf8")).not.toContain("super-secret");
    } finally {
      delete process.env.MY_TG_TOKEN;
    }
    const again = write_lich_config(dir, { providers: [{ kind: "ollama", name: "main", model: "other" }] });
    expect(again.written).toBe(false);
    expect(readFileSync(written.path, "utf8")).toBe(body);
  });

  it("rejects an invalid token env name without writing or echoing it", async () => {
    const dir = make_temp_dir("bad-env");
    const pasted = "sk-live-secret";
    const prompts: string[] = [];
    const answers = await collect_setup_answers(dir, async (prompt) => {
      prompts.push(prompt);
      if (prompt.startsWith("Gateway platforms")) {
        return "telegram";
      }
      if (prompt.includes("token env") || prompt.includes("Env var name must match")) {
        return pasted;
      }
      return "";
    });
    expect(answers).toBeUndefined();
    expect(existsSync(project_config_path(dir))).toBe(false);
    expect(prompts.join("\n")).not.toContain(pasted);
    let thrown = "";
    try {
      parse_agent_config({
        providers: [{ kind: "ollama", name: "main", model: "m" }],
        gateway: { platforms: ["telegram"], token_envs: { telegram: pasted } },
      });
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    }
    expect(thrown).toMatch(/invalid env var name/);
    expect(thrown).not.toContain(pasted);
  });

  it("refuses a bad name or a non-string env value already in a file", () => {
    process.env["sk-live"] = "should-not-read";
    try {
      const forged = {
        gateway: { token_envs: { telegram: "sk-live", twitch: "constructor" } },
      } as unknown as Parameters<typeof read_platform_token>[0];
      expect(read_platform_token(forged, "telegram")).toBeUndefined();
      expect(read_platform_token(forged, "twitch")).toBeUndefined();
    } finally {
      delete process.env["sk-live"];
    }
  });

  it("re-prompts an unknown provider kind and keeps the corrected kind", async () => {
    const dir = make_temp_dir("kind-retry");
    const prompts: string[] = [];
    const answers = await collect_setup_answers(dir, async (prompt) => {
      prompts.push(prompt);
      if (prompt.startsWith("Unknown kind")) {
        return "anthropic";
      }
      if (prompt.startsWith("Provider kind")) {
        return "Anthropic";
      }
      if (prompt.startsWith("Model")) {
        return "claude-test";
      }
      return "";
    });
    expect(prompts.some((prompt) => prompt.startsWith("Unknown kind"))).toBe(true);
    expect(answers).toMatchObject({
      provider_kind: "anthropic",
      model: "claude-test",
      base_url: "https://api.anthropic.com",
      api_key_env: "ANTHROPIC_API_KEY",
      platforms: [],
      plugins: [],
    });
  });

  it("accepts a blank kind retry as ollama", async () => {
    const dir = make_temp_dir("kind-blank");
    const answers = await collect_setup_answers(dir, async (prompt) => {
      if (prompt.startsWith("Provider kind")) {
        return "nope";
      }
      if (prompt.startsWith("Unknown kind")) {
        return "  ";
      }
      return "";
    });
    expect(answers).toMatchObject({
      provider_kind: "ollama",
      model: "qwen3:8b",
      base_url: "http://localhost:11434",
    });
    expect(answers?.api_key_env).toBeUndefined();
  });

  it("keeps each gateway platform once and drops unknown names", async () => {
    const dir = make_temp_dir("platforms");
    const prompts: string[] = [];
    const answers = await collect_setup_answers(dir, async (prompt) => {
      prompts.push(prompt);
      if (prompt.startsWith("Gateway platforms")) {
        return "Telegram, telegram, bogon, discord";
      }
      if (prompt.startsWith("telegram token env")) {
        return "MY_TG_TOKEN";
      }
      if (prompt.startsWith("discord token env")) {
        return "";
      }
      return "";
    });
    expect(answers?.platforms).toEqual(["telegram", "discord"]);
    expect(answers?.token_envs).toEqual({
      telegram: "MY_TG_TOKEN",
      discord: "LICH_DISCORD_BOT_TOKEN",
    });
    expect(prompts.filter((prompt) => prompt.includes("token env"))).toEqual([
      expect.stringContaining("telegram token env"),
      expect.stringContaining("discord token env"),
    ]);
    expect(prompts.some((prompt) => prompt.includes("bogon"))).toBe(false);
  });

  it("enables only y or yes plugins and ignores non-module names", async () => {
    const dir = make_temp_dir("plugins");
    const plugin_dir = path.join(dir, ".lich", "plugins");
    mkdirSync(plugin_dir, { recursive: true });
    writeFileSync(path.join(plugin_dir, "keep.ts"), "export {}\n");
    writeFileSync(path.join(plugin_dir, "skip.ts"), "export {}\n");
    writeFileSync(path.join(plugin_dir, "notes.txt"), "nope\n");
    writeFileSync(path.join(plugin_dir, "demo.ts.bak"), "export {}\n");
    writeFileSync(path.join(plugin_dir, "Keep.TS"), "export {}\n");
    const prompts: string[] = [];
    const answers = await collect_setup_answers(dir, async (prompt) => {
      prompts.push(prompt);
      if (prompt.includes("keep.ts")) {
        return " YES ";
      }
      if (prompt.includes("skip.ts")) {
        return "yeah";
      }
      return "";
    });
    expect(answers?.plugins).toEqual([".lich/plugins/keep.ts"]);
    const offered = prompts.filter((prompt) => prompt.startsWith("Enable plugin"));
    expect(offered).toHaveLength(2);
    expect(offered.join("\n")).not.toContain("notes.txt");
    expect(offered.join("\n")).not.toContain("demo.ts.bak");
    expect(offered.join("\n")).not.toContain("Keep.TS");
  });

  it("treats only y or yes as saving the global default", async () => {
    const ask = async (answer: string | undefined) => ask_save_global(async () => answer, "/tmp/lich-global-config.json");
    expect(await ask(" YES ")).toBe(true);
    expect(await ask("yeah")).toBe(false);
    expect(await ask("n")).toBe(false);
    expect(await ask(undefined)).toBeUndefined();
  });

  it("uses the historical token env for a blank override and refuses a whitespace name", () => {
    const previous = {
      telegram: process.env.LICH_TELEGRAM_BOT_TOKEN,
      discord: process.env.LICH_DISCORD_BOT_TOKEN,
      named: process.env.MY_TG_TOKEN,
    };
    process.env.LICH_TELEGRAM_BOT_TOKEN = "default-secret";
    process.env.LICH_DISCORD_BOT_TOKEN = "discord-default";
    process.env.MY_TG_TOKEN = "";
    try {
      const blank = {
        gateway: { token_envs: { telegram: "" } },
      } as unknown as Parameters<typeof read_platform_token>[0];
      expect(platform_token_env(blank, "telegram")).toBe("LICH_TELEGRAM_BOT_TOKEN");
      expect(read_platform_token(blank, "telegram")).toBe("default-secret");
      expect(platform_token_env(blank, "slack")).toBe("");
      expect(read_platform_token(blank, "slack")).toBeUndefined();

      const space = {
        gateway: { token_envs: { telegram: " " } },
      } as unknown as Parameters<typeof read_platform_token>[0];
      expect(platform_token_env(space, "telegram")).toBe("");
      expect(read_platform_token(space, "telegram")).toBeUndefined();

      const named_empty = {
        gateway: { token_envs: { telegram: "MY_TG_TOKEN" } },
      } as unknown as Parameters<typeof read_platform_token>[0];
      expect(platform_token_env(named_empty, "telegram")).toBe("MY_TG_TOKEN");
      expect(read_platform_token(named_empty, "telegram")).toBeUndefined();

      const named_missing = {
        gateway: { token_envs: { discord: "MY_MISSING_TOKEN" } },
      } as unknown as Parameters<typeof read_platform_token>[0];
      expect(read_platform_token(named_missing, "discord")).toBeUndefined();
    } finally {
      if (previous.telegram === undefined) {
        delete process.env.LICH_TELEGRAM_BOT_TOKEN;
      } else {
        process.env.LICH_TELEGRAM_BOT_TOKEN = previous.telegram;
      }
      if (previous.discord === undefined) {
        delete process.env.LICH_DISCORD_BOT_TOKEN;
      } else {
        process.env.LICH_DISCORD_BOT_TOKEN = previous.discord;
      }
      if (previous.named === undefined) {
        delete process.env.MY_TG_TOKEN;
      } else {
        process.env.MY_TG_TOKEN = previous.named;
      }
    }
  });

  it("writes nothing when the first prompt is cancelled", async () => {
    const dir = make_temp_dir("cancel");
    const answers = await collect_setup_answers(dir, async () => undefined);
    expect(answers).toBeUndefined();
    expect(existsSync(project_config_path(dir))).toBe(false);
    expect(existing_config_path(dir)).toBeUndefined();
  });
});

describe("gateway platforms", () => {
  it("starts config.gateway.platforms when args are empty and lets a cli list win", async () => {
    const dir = make_temp_dir("gw");
    write_lich_config(dir, {
      providers: [{ kind: "ollama", name: "main", model: "kept" }],
      gateway: { platforms: ["telegram", "discord"], token_envs: { telegram: "MY_TG_TOKEN", discord: "MY_DC_TOKEN" } },
    });
    const previous = process.cwd();
    process.chdir(dir);
    try {
      expect(await run_cli(["gateway"])).toBe(0);
      expect(gateway_run.fn).toHaveBeenCalledWith(expect.anything(), ["telegram", "discord"]);
      gateway_run.fn.mockClear();
      expect(await run_cli(["gateway", "webhook"])).toBe(0);
      expect(gateway_run.fn).toHaveBeenCalledWith(expect.anything(), ["webhook"]);
    } finally {
      process.chdir(previous);
    }
  });

  it("defaults to webhook when args are empty and the field is absent", async () => {
    const dir = make_temp_dir("gw-default");
    write_lich_config(dir, { providers: [{ kind: "ollama", name: "main", model: "kept" }] });
    const previous = process.cwd();
    process.chdir(dir);
    try {
      expect(await run_cli(["gateway"])).toBe(0);
      expect(gateway_run.fn).toHaveBeenCalledWith(expect.anything(), ["webhook"]);
    } finally {
      process.chdir(previous);
    }
  });
});
