---
title: Lich tools, executor and guardrails
created: 2026-09-23
updated: 2026-12-30
type: entity
tags: [tools, security, runtime]
sources: [raw/audits/2026-09-23-core-engine-audit.md, raw/audits/2026-09-23-game-surface-audit.md, "#161", "#163", "#231", "#234", "#236", "#241", "#275", "#295", "#302"]
confidence: high
---

# Lich tools and guardrails

## Execution path

The executor is `HookedToolRunner`, which runs before/after hooks (see [[lich-plugins-and-hooks]]) around a `ToolExecutor`. The `ToolExecutor`:
- never throws; a tool that throws synchronously, or returns a non-promise, is an ordinary failed result (`src/tools/guard.ts:223@13d1d98`, #241)
- returns `unknown_tool` for unregistered names
- applies a 30 s default timeout, overridable per tool
- links that timeout with the caller's abort signal
- clamps output at 20k characters

It also:
- runs tools sequentially
- has no concurrency-safe flag on tools
- does no validation of arguments against the schema; each tool hand-coerces with `require_string_arg` and similar helpers

`ToolContext` is `{work_dir, env, signal}`. It carries **no session or NPC identity**, which blocks per-NPC memory and actions; see [[npc-memory-namespaces]].

## Builtins

`read_file`, `write_file`, `edit_file`, `list_dir`, `terminal`, `grep_files`, `fetch_url`, `web_search`, `http_request`, `process_list`, `disk_usage`, `env_get`, `docs_read`, `docs_search`, `run_tests`. The gatekeeper plugin adds `git_commit`.

## Guardrails (the "wards")

- **File tools:** realpath confinement to `work_dir`. `.lich/config.json` and `.lich/profiles/` are denied for reads and writes, and `list_dir`/`disk_usage` skip them (`src/tools/guard.ts:76@13d1d98`, #172; see [[lich-config]]).
  - A hard link to one of those identity files is refused by inode, following a symlinked config to its real file (`src/tools/guard.ts:132@13d1d98`, #295). `.env*` has no such check on purpose: reads are allowed, and writes replace the name, so an alias cannot change the original.
  - `write_file` and `edit_file` write a sibling temp file and rename it over the target, so a failed write cannot truncate the old contents (`src/tools/atomic_write.ts:29@13d1d98`, #275). Read-only files stay refused. The new inode keeps the permission bits but not a special group or ACLs.
- **Network tools:** an SSRF guard blocks private and loopback URLs unless `LICH_ALLOW_PRIVATE_URLS=1`, and redirects are re-checked.
  - Private IPv4 inside mapped, translated, NAT64 (`64:ff9b::/96`) and 6to4 addresses is blocked, and so is all of local-use NAT64 `64:ff9b:1::/48` (`src/tools/url_guard.ts:130,155@13d1d98`, #234).
  - A redirect that changes origin drops credential headers, matched by name (`src/tools/url_guard.ts:16,403@13d1d98`, #236).
  - Bodies are streamed and cut at the read budget, so a huge or unfinished body cannot fill memory (`src/tools/url_guard.ts:292@13d1d98`, `src/tools/read_clamped.ts:57@13d1d98`, #231). A 204, 205 or 304 reply used to exit the process; it now has an empty body.
- **`terminal` is not sandboxed.** It runs `bash -lc` in `work_dir` with secret env vars scrubbed. The docs say this plainly.

**Fixed in #161:** a `tools_enabled` list (including `gateway.tools_enabled`) now filters plugin tools and `git_commit` (`src/agent/agent.ts:111@029b7e8`), and a throwing `before_tool_call` blocks the call.

**Fixed in #163 (S-11):** `http_request` reports non-2xx as `ok:false`; the path guard rejects only `..` and `../` prefixes (`src/tools/guard.ts:12-13@7001e31`); `terminal` uses `terminal_timeout_ms` as its default timeout.

## Known holes (open on v0.9.0)

- **Hooks have no timeout.**
- **`docs_read` resolves its root from `process.cwd()`** and memoizes it globally.
- **`path_escape` errors name the absolute work dir.** Other file errors name only the path the model asked for since #302 (`with_file_errors` in `src/tools/guard.ts`).

These holes are why the embedded profile starts with no builtins at all; see [[embedded-safety-profile]].

Related: [[lich-agent-loop]], [[lich-mcp]].
