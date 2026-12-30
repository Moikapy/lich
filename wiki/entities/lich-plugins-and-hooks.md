---
title: Lich plugins, hooks and the gatekeeper
created: 2026-09-23
updated: 2026-12-30
type: entity
tags: [plugins, security, runtime]
sources: [raw/audits/2026-09-23-core-engine-audit.md, raw/audits/2026-09-23-game-surface-audit.md, raw/audits/2026-10-02-hermes-models-memory-decisions.md, "#149", "#157", "#161", "#204", "#293"]
confidence: high
---

# Lich plugins and hooks

A plugin is `{name, tools?, hooks?}`, loaded from paths listed in `config.plugins` by `create_agent_with_plugins`. The bare `create_agent` does not load plugins.

## Hooks

- **`before_tool_call`** can veto. A veto becomes a tool error whose text starts with `blocked_by_plugin:`.
- **`after_tool_call`**, **`on_run_start`** and **`on_run_end`**.

Since #157 (`1567638`) plugins get three host features that [[hermes-agent]]'s decision and memory plugins rely on:

- **Entry objects.** A `plugins` entry is a bare path or a strict `{ path, settings?, models? }` (`src/agent/config.ts:115@1567638`). Settings are deep-frozen; `models` lists granted roles and defaults to none.
- **Context.** `HookContext` and `ToolContext` carry that plugin's `settings` and `models.chat(role, …)` (`src/plugins/types.ts:32-37@1567638`). An ungranted role is refused; the call honours the run's abort signal (`src/agent/agent.ts:136,320@1567638`). Plugin tools get the same fields through a wrapper at registration.
- **`before_llm_call`.** Runs before each main-loop model call with a deep copy of the history (`src/agent/loop.ts:140@1567638`). A returned note is capped at 2000 chars, labelled with the plugin name, and sent as one trailing system message on that call only; it is never saved. Throwing hooks fail open (`src/plugins/hooks.ts:202@1567638`).

There is still no `build_system_prompt` hook (item 7 of #113 §2c); notes are per call, not a stable prompt tier. Hermes gets that effect with prompt tiers; see [[prompt-cache-tiers]].

Hook state was a module-global WeakMap in v0.8.0. It is **per run via AsyncLocalStorage on v0.9.0**, which fixes the case where concurrent runs clobbered each other's state.

## Gatekeeper (`plugins/builtin/gatekeeper.plugin.ts`)

The gatekeeper is Lich's "self-improvement loop". It allows one `git_commit` per run, and only when all of these hold:
- `LICH_ALLOW_SELF_COMMIT=1`
- a full (unfiltered) `run_tests` passed, and no writing tool ran after it (`src/plugins/builtin/gatekeeper.plugin.ts:255-287@13d1d98`)

`git_commit` also refuses secret-looking paths, by basename and case-insensitively (`is_secret_path`, `src/plugins/builtin/gatekeeper.plugin.ts:36@13d1d98`, #204): `.env` and every `.env.*` except `.env.example`, `.env.sample` and `.env.template`; anything starting `id_rsa`, `id_dsa`, `id_ecdsa` or `id_ed25519` (so `.pub` too); and `*.pem`, `*.p12`.

Since #293 it also refuses the identity files (`.lich/config.json`, `.lich/profiles/`), symlinks that resolve to them or to a secret name, and **any file with more than one hard link** (`src/plugins/builtin/gatekeeper.plugin.ts:127,135@13d1d98`). Another name of that file may be a secret outside `work_dir`, and those names cannot be listed cheaply. Fresh clones and worktrees check files out with one link, so ordinary commits are unaffected; a hard-linked file has to be committed by hand.

The gatekeeper also denies certain git operations through `terminal`. It is **not** Hermes-style learning (compare [[memory-vs-skills]]).

## Holes

- Hooks have no timeout. Since #161 a throwing `before_tool_call` blocks the call (`blocked_by_plugin: hook_error`, `src/plugins/hooks.ts:142@029b7e8`); other hooks still fail open.
- Since #161 a `tools_enabled` list filters plugin tools too, so `git_commit` registers only when listed (`src/agent/agent.ts:111@029b7e8`).
- Plugins run in-process with full privileges.

The timeout and in-process privileges still have to change before plugins can be trusted in a shipped game ([[embedded-safety-profile]]).

Related: [[lich-tools-and-guardrails]], [[game-bridge-example]].
