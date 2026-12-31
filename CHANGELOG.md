# Changelog

## Unreleased

- File tools name the path the model asked for when a file cannot be used, e.g.
  `permission_denied: sealed/secret.txt`. Node's own message showed the absolute
  path, or the temp file of an atomic write. Text that matched on `EACCES`,
  `ENOTDIR` or `EISDIR` must match `permission_denied`, `not_a_directory` or
  `is_a_directory` instead; `grep_files` and `disk_usage` now say `not_found`
  for a missing path (#302).
- A tool call that arrives without a name is dropped and leaves a note, as one
  with unparseable arguments does. It stayed in the history, which providers can
  refuse on every later turn. Anthropic calls without an id get a generated one
  (#302).
- A tool result with `ok: true` and an `error` text is no longer sent to the
  model as failed, and an empty `error` is ignored. Built-in tools never return
  this; plugin tools can (#302).
- `lich --resume ""` (an unset shell variable) is refused instead of opening the
  only saved session (#302).
- Ossuary: a pane that throws while the active session changes no longer keeps
  the other panes from following it (#302).
- TUI: a second Enter before the input row marks itself busy no longer starts
  another turn on the same transcript. Overlapping turns interleaved user and
  assistant lines in the session file.
- File tools refuse hard links to `.lich/config.json` and files under
  `.lich/profiles/`, not only their real paths.
- `fetch_url` and `http_request` stream the response body. A huge or unfinished
  body no longer fills memory, and a peer that drops mid-body fails the call at
  once instead of hanging until the tool timeout.
- A 204, 205 or 304 reply, or a status outside 200-599, no longer crashes the
  process.
- Gatekeeper `git_commit` refuses `.lich/config.json`, `.lich/profiles/`,
  symlinks to them or to secret files, and any file with more than one hard
  link (another name of it may be a secret).
- MCP stdio entries are refused when they pass inline code through `php -r`,
  `perl -E`, or `node` / `bun` `-p` / `--print` (#203).
- `lich serve` stays up when a client sends a WebSocket frame over the 1 MiB
  cap. That socket is closed and the error logged; other sessions keep running.
- Context compression that returns an empty or blank summary no longer drops
  older turns. The run keeps its history and backs off, the same as when the
  summarizer call fails.
- Gateway Twitch: a reply send on a closed socket is logged and the process
  stays up. The line handler's promise is otherwise unhandled, and Node exits
  on that rejection.
- `lich serve`: `session.resume` waits for an in-flight `prompt.submit` that is
  still writing the transcript it resolves to. An exact id on the same socket
  already waited; `latest`, a unique prefix, and a resume from another
  connection forked the file mid-run and dropped that turn's user line.
  `create_serve_server` shares that run queue. `create_serve_prompt_service`
  and `create_serve_session_store` take it as an optional argument.
- TUI `/resume`, after the launch transcript has already been written, opens a
  new transcript for the loaded history. The next turn is stored there instead
  of being appended onto the launch file without that history.
- A tool whose `execute` throws before returning a promise no longer crashes
  the process when its timeout later fires. The call fails and lich stays up.
- MCP stdio on Bun: a child that exits while a write is still buffered no longer
  crashes the process. Pending `stdin.write` / `flush` rejections (EPIPE) are
  caught, the same way Node listens for `stdin` errors, and the session reports
  `mcp closed the pipe`.
- Twitch: the bot ignores its own chat echo when `LICH_TWITCH_NICK` differs
  only by case from the login Twitch puts on the PRIVMSG. A case-sensitive
  compare treated that echo as a viewer, so a channel allowlist answered it
  again and the bot replied to itself without stopping.
- HTTP tools reject NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), 6to4 (`2002::/16`),
  and IPv4-translated (`::ffff:0:0:0/96`) addresses when the embedded IPv4 is
  private, loopback, or link-local. `http://[64:ff9b::a9fe:a9fe]/` no longer
  passes the SSRF guard on a NAT64 network.
- HTTP tools drop credential headers (`Authorization`, `Cookie`, API keys) when
  a redirect leaves the request origin, so a 302 cannot forward a bearer token
  to another host. Same-origin redirects still send them.
- Providers: a tool call whose arguments are a JSON array, or any other
  non-object, is omitted instead of being run. OpenAI-compatible, Anthropic,
  and Ollama clients share this check.
- `edit_file` and `write_file` replace a file by renaming a finished temp file
  over it. A write that fails after opening the destination no longer truncates
  the previous contents.
- Serve: the package ships `schemas/serve-protocol.schema.json`, a JSON Schema
  of the wire protocol generated from `src/serve/protocol.ts`, for non-TS
  clients (#144).

## 0.10.0

- Twitch: a chat message containing `001` or `GLOBALUSERSTATE` is no longer
  mistaken for the server welcome (which dropped it and reset the reconnect
  backoff); only the command position counts (#203).
- Gatekeeper `git_commit` refuses more secret files, case-insensitively: every
  `.env.*` except the `.env.example` / `.env.sample` / `.env.template`
  templates, and `id_dsa`, `id_ecdsa`, `id_ed25519` keys besides `id_rsa`
  (#203).
- `lich serve` keeps a session in memory while its `prompt.submit` is in
  flight. A `session.create` that overflows the bag cap evicts an idle
  session instead, and the live turn still writes its history back. The cap
  may be exceeded until those turns finish. `ServeSessionStore` gained
  `pin` / `unpin` for that hold.
- TUI: a status line too long for the terminal now wraps as one line of text
  instead of splitting into side-by-side columns.
- TUI layout cleanup: your turns sit under a rule as `● mortal  text`, replies
  under a `⚱ lich` header, and each tool call is one `┊ ✓ name  arg  0.2s ·
  output` row. The input row now sits above the status line, which shows the
  phase first and the session id instead of its full path.
- Discord: a message that is only the bot mention no longer starts an agent
  turn with an empty prompt. Resume (CLI `--resume`, TUI `/sessions`,
  `session.resume`) drops tool results that answer no tool call, which
  providers reject (#193).
- `lich profile use` copies `~/.config/lich/config.json` into `~/.lich/config.json`
  when the global file does not exist yet, so legacy settings (including
  `tools_enabled`) stay in effect. `lich init --global` refuses to create
  `~/.lich/config.json` while that legacy file is still the live config.
- `prompt.abort` no longer returns the previous turn's reply, and the cancelled
  prompt is left out of the next `prompt.submit`. Resuming a session also drops
  a user line that a later turn followed after the run was aborted or failed
  before any assistant reply. Adjacent user lines with nothing between them
  (a compression summary and the next question) stay.
- Gateway: a failed turn no longer drops a conversation's history when a new
  chat evicted it while that turn was still in flight. The history loaded for
  the run is written back.
- `lich serve` `health` also returns `protocol_version` (`1`, bumped only on
  breaking changes) and `capabilities: { methods, notifications }` (#144).
  `methods` lists `prompt.*` only when the server has an Agent.
- `lich serve` queues frames per session on each connection instead of
  per connection (#144). A long `prompt.submit` no longer holds up other
  sessions or session-less frames such as `health` on the same socket. Frames
  for one session keep their order; replies across sessions may interleave,
  so clients match them by JSON-RPC `id` (Ossuary already does).
  `session.resume` shares the lane of `params.id`, so resuming the transcript
  a submit is still writing waits until that run finishes instead of forking
  a mid-run history that drops the in-flight user turn.
- Gateway (#144): sender allowlists and the gateway toolset are one
  `GatewayPolicy`, built from config at startup (`src/gateway/access.ts`).
  Platform adapters declare `capabilities` (`{ kind: "text", max_reply_chars }`);
  the runner logs them. **Breaking for custom adapters:** `PlatformAdapter`
  requires `capabilities`, and `create_idle_adapter` takes it as a third
  argument.
- Gateway (#144): conversations queue on the shared `SessionManager` instead of
  their own promise chains. Beyond `max_conversations`, the least recently used
  conversation is evicted (it was the oldest inserted). Only Telegram's `/start`
  command (`/start`, `/start@bot`, `/start <payload>`) is rewritten to "hello";
  `/started ...` and other platforms pass through. Shutdown waits for adapters
  to stop (up to 5 s) before exiting.
- **Breaking (webhook):** `POST /message` returns the run's token `usage`
  instead of `null`, and an agent failure is `502 {"error":"agent error: ..."}`
  instead of `200` with the error in `reply`.
- Profiles (#117): `~/.lich/profiles/<name>.json` (plus an optional `<name>.md`
  used as the system prompt) is merged between the global and project config.
  Select one with `--profile`, `LICH_PROFILE`, a project `profile` key, or the
  default set by `lich profile use`. New `lich profile list|show|create|use`.
  File tools now refuse `.lich/profiles/`. See `docs/user-guide/profiles.md`.
- `lich tui`, `chat`, `serve` and `gateway` now show the real config error
  (for example `profile not found`) instead of always saying "no model
  configured".
- `lich init --global` writes the starter config to `~/.lich/config.json`
  (never overwrites). The setup wizard ends with "Save as the global default?"
  (default no); yes writes the answers to `~/.lich/config.json` and keeps
  discovered project plugins in the project file (#117).
- Global defaults live in `~/.lich/config.json`. A project `.lich/config.json`
  is merged over it key by key instead of hiding it (#117). A project
  `providers` array replaces the global one and drops the global `models`
  unless the project sets its own. `work_dir` and `session_dir` in the global
  file are ignored, and its relative plugin paths resolve against `~/.lich/`.
  The old `~/.config/lich/config.json` is read only when `~/.lich/config.json`
  is absent, with a hint to move it. **Behavior change:** before, a project
  file hid the user file entirely; now its unset keys come from the global file.
- Ctrl+C in a one-shot run or in `lich chat` cancels the run or turn
  through its abort signal; chat keeps the session and returns to the prompt.
  A second Ctrl+C quits at once (exit `130`). In the TUI, Esc cancels a running
  turn (#133).
- Updating `.lich/config.json` (`lich mcp ...`) writes a temp file and renames
  it into place, keeping the file's mode, so a crash or concurrent reader
  never sees a half-written config (#133).
- `http_request` reports a non-2xx status as `ok: false` (`error: http_<status>`)
  and still returns the status and body in `output`.
- `terminal` uses config `terminal_timeout_ms` as its default command timeout
  (it was ignored); a `timeout_ms` argument still overrides it.
- File tools accept names that only start with `..` (such as `..notes.txt`);
  `..` and `../x` are still rejected.
- OpenAI-compatible tool calls without an id get a unique generated id
  instead of `""`.
- MCP tools whose names collide after sanitizing log a warning; the first one
  registered wins (#133).
- **Breaking:** a `tools_enabled` list (top-level or `gateway.tools_enabled`)
  now filters plugin tools too, including the gatekeeper's `git_commit`. List
  each plugin tool you want exposed; `"all"` is unchanged. Previously plugin
  tools always registered, so gateway chat users could reach every plugin tool.
- A `before_tool_call` hook that throws now blocks that call
  (`blocked_by_plugin: hook_error`) instead of silently allowing it.
- Tools the model requests on the `max_turns` turn no longer run, since the
  model never sees their results; they are closed with a
  `turn_budget_exhausted` tool result so the history stays valid (#133).
- `prompt.abort` cancels a `prompt.submit` already accepted on the same
  socket but still waiting behind another frame, so a cancel issued during
  resume, list, or another in-flight call cannot miss that run.
- `lich serve` `prompt.submit` keeps completed tool turns in the session when a
  later model call throws, unless `session.clear` reset it mid-run.
- Resuming a session killed mid tool call no longer fails at the provider:
  each tool call with no recorded result gets a `cancelled` tool message.
- Gateway, CLI chat, the TUI, and the persona orchestrator keep completed tool
  turns when a later model call throws, so the next message still sees that work.
- New `examples/decision_lane/`: a prototype plugin that asks a local Ollama
  decision model (`/v1/systemone`) to pick each game_bridge enemy's action
  before the LLM turn. Shadow mode (default) only logs; act mode queues orders
  through game_bridge's own checks when every answer clears the threshold.
  Includes a replay benchmark (#148).
- Plugin entries may be `{ path, settings?, models? }`. Hooks and plugin tools
  get the frozen `settings` and `models.chat(role, …)`, which refuses roles not
  granted. New `before_llm_call` hook can add a capped note to one model call;
  it fails open (#149).
- Optional `models` config block assigns provider chains per role: `chat` for
  the main loop and `compress` for context compression (falls back to `chat`
  on failure). Without it, behavior is unchanged (#149).
- Docs, examples and the setup wizard now default local Ollama to `qwen3:8b`
  (`llama3.2` stays as the low-memory option), and document Ollama cloud:
  `LICH_BASE_URL=https://ollama.com` with `LICH_API_KEY_ENV=OLLAMA_API_KEY`.
  The Ollama api key is optional, not unused (#148).
- Gateway history cap no longer drops tool-heavy history when the capped window
  has no user turn. It keeps the window from the owning assistant turn and
  prepends a stub user turn so providers that require user-first history (Anthropic)
  still accept it. The persona orchestrator example mirrors the fix.

- **Breaking:** `AgentEvent` is always enveloped with `{ run_id, session_id, seq, ts }`
  plus the payload. `error` is JSON-safe `{ kind, message }` (was `unknown` /
  `{ name, message }` on the wire). New `run_start` / `run_end` events; aborts
  no longer emit `type: "error"`. Thrown runs still emit `run_end` with
  `stopped_reason: "error"` so the bookend holds.
- Envelope `session_id` defaults to the opened transcript handle id when callers
  omit `session_id` / `session` (CLI, gateway).
- `AgentRunOptions` gains `session_id` and per-run `on_event`. Serve uses
  `on_event` only (no process-wide `agent.events` subscription for routing).
- `SessionManager` (`create_session_manager`) queues runs per session id so
  concurrent sessions no longer share serve's global `run_tail`. Idle session
  tails are dropped after release.
- Ossuary wire parse accepts envelope fields and `run_start` / `run_end`.
- Export `EnvelopedAgentEmitter`, `AgentEventBody`, `AgentErrorPayload`,
  `EventEnvelope`, `to_agent_error_payload`, `create_session_manager`, and
  related types.

## 0.9.0

- `lich serve`: headless loopback WebSocket JSON-RPC agent — token-gated
  upgrade, session.create/list/clear/resume, prompt.submit/abort with event
  streaming, LRU-capped in-memory session bags, and stable client-facing
  errors (no absolute paths).
- `lich ossuary`: Electron desktop shell entry point that spawns `lich serve`
  and connects the Ossuary renderer over the gateway IPC bridge.
- export `create_serve_prompt_service`, `ServePromptService`, and
  `ServeEventNotify` from the public API.
- serve `error` notifications serialize `Error` as `{ name, message }` so JSON
  clients no longer receive `{}` from `JSON.stringify`.
- close agent should-fixes (A-7/A-8/A-10–A-13): a truncated summarizer no longer
  drops recent older turns, ineffective compress attempts back off for three
  turns and their usage lands on `compress_end` so transcripts stay clean,
  `turn_end` usage balances, duplicate provider names are rejected at config
  load with plugins and `tools_enabled` frozen, session ids use crypto-grade
  entropy, and `run_conversation`, `open_session`, `read_session_messages` are
  exported. session files are now created lazily, so an empty TUI launch
  leaves no file.
- close provider should-fixes (P-2..P-8): truncated or unparseable tool calls
  are omitted with a note instead of running half-parsed arguments, the
  Anthropic `max_tokens` default rises to 16384, failover preserves the root
  cause and honors server `Retry-After` capped at 30s (longer values fail over
  instead of sleeping), context-overflow detection matches the real
  Anthropic/Ollama error text, and temperature is omitted for reasoning models.
- harden the gateway reconnect path (G-4/G-6/G-8/G-9): Discord and Twitch
  reconnects sleep on an escalating backoff that resets once a session proves
  itself, fatal closes (bad auth, missing intents) stop retrying, bus eviction
  no longer drops live conversation chains, webhook bodies are capped at 1 MB,
  and Discord heartbeats/intents/`allowed_mentions` and the twitch outbound
  IRC write path are tightened.
- close MCP should-fixes (M-2..M-9): stdio RPC ids are mapped so responses
  cannot cross wires and a dead pipe rejects pending calls fail-closed, MCP
  attach times out (15s) and honors the run AbortSignal, the refuse list grows
  eval flags, `bun x` / package dlx, and env-var chains, redot pins by command
  basename, gatekeeper dirty-tracking is per-run (AsyncLocalStorage) and fails
  closed, and MCP tool metadata is bounded.
- close tools should-fixes (S-6..S-9): `terminal` and `run_tests` kill the
  whole process group on timeout or abort so spawned children do not survive
  the run, `grep_files` matches long lines ReDoS-safely (literal `includes`
  for literal patterns, short-prefix probing for complex regexes) without
  losing hit coverage, and `fetch_url`/`http_request` stream response bodies
  under a hard byte ceiling instead of buffering an oversized payload.
- close CLI should-fixes (C-4/C-5/C-6): switching `--provider-kind` without
  explicit overrides clears stale `base_url`/`api_key_env` while same-kind
  URLs are kept, chat keeps multi-turn memory, skips blank lines, and reads
  piped stdin, and `lich update` only runs `npm install -g` for real npm
  global installs so project-local and bun installs are treated as local.
- harden the persona_orchestrator example (E-1): the server refuses to start
  with auth off, requires a loopback Host and JSON content-type, caps the
  request body, evicts idle chat chains, and trims capped history to a user
  turn so tool results are not orphaned.
- sync user docs with the 0.8.0 tree — trust-model table, `LICH_DOCS_DIR`,
  real model ids (#68) — and close test gaps T-3/T-4 with coverage for
  abort/chained runs, compression pairing, provider finish reasons, and
  gateway conversation bounds (#71).

## 0.8.0

- TUI session resume (Phase 1): `lich --resume <id|latest>` loads an existing
  JSONL transcript into the TUI history and shows a `resumed <id> (n messages)`
  banner. One-shot, chat, and gateway reject `--resume`.
- Incremental session persistence (Phase 2): Agent appends transcript records
  as the loop emits (`llm_end`, `tool_call_end`, `budget_exhausted`,
  `compress_end`) instead of a post-run bulk write. TUI opens one
  `SessionHandle` per launch and passes it into every `agent.run`; one-shot,
  chat, and gateway keep per-run files. Append failures warn and never fail
  the run.
- TUI `/resume <id|latest>` (Phase 3): same resolve + load path as `--resume`,
  resets the on-screen transcript with a meta notice, seeds agent history for
  the next turn, and updates the resume banner. Does not change persistence.

## 0.7.1

- close agent-core review must-fixes A-1–A-4: multi-turn runs stop
  duplicating history, tool pairs survive compression and gateway history
  caps, and a mid-call abort becomes `stopped_reason: aborted` with the
  abort signal reaching in-flight tools.
- harden the webhook gateway (G-1/G-2/G-3/G-5): binds to loopback by
  default and requires a token when exposed, defaults public platforms
  (telegram/discord/twitch) to deny with a configurable allowlist plus a
  reduced safe toolset, catches telegram/discord reply send failures
  instead of crashing the run, and forces `platform=webhook` on the HTTP
  adapter.
- close MCP exit (M-1), empty Anthropic text, and env provider fallback:
  one-shot/chat/TUI/gateway runs call `Agent.close()` so stdio MCP
  sessions release; node children are still `unref`'d so the event loop
  can drain (bun keeps the child attached — see below). an empty
  Anthropic text block no longer 400s the session permanently, and
  mcp-only project configs no longer shadow `LICH_MODEL` / env providers.
- close tools must-fixes S-1–S-5: file writes/edits resolve realpath so
  symlink escapes are confined, `fetch_url`/`http_request` block private
  and loopback URLs, `.lich/config.json` and `.env` are forbidden write
  targets, terminal child env is scrubbed of provider secrets, and
  dash-leading `run_tests` filters are rejected so they cannot open the
  commit gate. `http_request` also strips IPv6 brackets before SSRF IP
  classification so `[::1]` literals are not skipped, and asserts headers
  through `Headers` after the `safe_fetch` merge.
- isolate usage per run (A-5) and memoize MCP attach (A-6): concurrent
  `Agent.run` calls no longer mix `usage_total`, and attach races can
  neither skip nor permanently fail.
- TUI: ignore message submit while a run is in flight (U-1), and walk the
  newest-first recall ring so Up moves to older entries instead of
  clamping on the newest (U-2).
- pin outbound HTTP: `fetch_url` and `http_request` keep the https
  hostname for TLS/SNI and the `Host` header while `safe_fetch` pins the
  connect to a vetted public IP through a custom DNS `lookup`, and
  re-validates every redirect hop. the operator opt-out is exact:
  `LICH_ALLOW_PRIVATE_URLS=1`; unset or any other value is fail-closed
  (private/loopback URLs blocked).
- harden `grep_files`: the directory walk skips symbolic links (same
  skip path as `SKIP_DIRS`), and every candidate read runs
  `assert_file_tool_access`, so `.lich/config.json` is denied with
  `forbidden_path: .lich/config.json`.
- twitch gateway: `PRIVMSG` matching is anchored (`^:... PRIVMSG #...
  :...$` after the optional tags strip), so `USERNOTICE` and
  `WHISPER` lines are not chat and cannot spoof the allowlist.
- bun stdio MCP children are no longer `unref`'d: one-shot and
  short-lived runs wait for the MCP answer instead of letting the child
  detach and exit early.
- add CI (tsc + vitest on Node 20/22), sync the 0.7.0 user docs with this
  tree, and make `edit_file` treat `$` sequences literally while allowing
  an empty `new_string` (#57).
- sync docs/architecture with the outbound-HTTP pin, grep hardening,
  twitch anchor, and bun MCP exit changes (#61).
- add a manual Release workflow: Actions → Release → Run workflow (from
  `main`) with a `patch|minor|major` bump runs `bun release`, then
  publishes the packed tarball to npm with `NPM_TOKEN`. maintainer
  plumbing, not a runtime change (#62).

## 0.7.0

- add a general MCP client. `mcp_servers` is a closed record of named
  stdio or loopback-http entries, default off. tool names are
  `mcp_<server>_<tool>`. `tools_enabled: []` drops them. the commander
  persona does not copy `mcp_servers`. redot is a catalog entry (local
  `redot` binary, `--headless --mcp-server --path <project>`, five
  upstream controllers, no execute). godot has no official server; lich
  does not download a community addon. play stays the webhook and
  game_bridge, the opposite direction. see docs/user-guide/redot.md.
- add `lich mcp` to list, add, enable, disable, and remove servers.
  add uses the catalog or `--command`/`--url`, stays disabled, and
  updates `.lich/config.json` through the existing writer without
  dropping other keys.
- sync user docs with this tree. MCP is included in the 0.7.0 package.

## 0.6.0

- document a per-persona orchestrator example: one agent per NPC, the
  webhook `POST /message` shape, and history serialization the game repo
  copies. lich does not ship the service. see
  examples/persona_orchestrator.
- document session JSONL as a combat log, with jq recipes for rationale,
  ability use, vetoes, rejects, and `run_end` token totals. see
  docs/user-guide/games.md.
- append a `run_end` meta record (`stopped_reason`, `usage`) on every
  completed run so token spend is in the transcript. `budget_exhausted`
  is still written when the stop reason is budget.
- add a display-only undead theme: frozen `lich` strings, `theme` / `--theme`, and `~/.lich/themes/<name>.json` that falls back to the built-in theme when missing or invalid.

## 0.5.1

- fix the CLI so bun's global bin enters main (symlink argv no longer skips the entry).
- read LICH_VERSION from package.json so lich --version is not stuck at 0.3.0.

## 0.5.0

- add a `game_bridge` example plugin that queues batched enemy actions
  and durable dungeon memory under `.lich/game/` for a Godot combat tick.
  a `before_tool_call` hook holds meteor until round 3. node loads the
  `.mjs` entry from `config.plugins`.
- load `config.plugins` on every CLI entry point and on `run_agent`
  (`create_agent_with_plugins`). one-shot, chat, tui, and the gateway
  bus no longer ignore plugin entries. broken plugins still warn and
  continue. `create_agent` stays plugin-free.
- bare `lich` opens the TUI. On a TTY, when no config is in the search
  chain and `LICH_MODEL` is unset, a readline wizard collects agent name,
  provider, gateway env-var names (never secrets), and plugins, then
  writes `.lich/config.json` once. Non-TTY stdin skips the wizard and
  prints guidance. `lich init` writes the starter file through the same
  writer and never overwrites an existing `.lich/config.json`.
- add `lich update`: compare the installed version with `npm view
  @moikapy/lich version` and, when newer, run
  `npm install -g @moikapy/lich@latest`. git clones are told to
  `git pull`; npx cannot persist an update.
- document embedding that plugin beside a Godot game: one webhook call
  per combat round, and the `.lich/game/` drain tick. see
  docs/user-guide/godot.md.

## 0.4.0

- add a self-improvement loop: `run_tests`, a gatekeeper plugin, and
  `git_commit` (one commit per run, never pushes). `git_commit` is
  registered by the gatekeeper, not the builtin tool list.
- fail-closed unless `LICH_ALLOW_SELF_COMMIT=1` at startup; unset or any
  other value vetoes `git_commit`. a commit also needs a green `run_tests`
  on a tree with no later `write_file`/`edit_file`.
- `run_tests` runs `LICH_TEST_COMMAND` in `work_dir` (default vitest) and
  appends an optional filter as a quoted shell token.
- `docs_search` finds markdown skills under `.lich/skills` (fresh walk, no
  `index.md` gate). `MEMORY.md` is never auto-loaded.
- close gatekeeper fail-open holes: git spawned with `hooksPath=/dev/null`,
  pathspec magic rejected, denylist matches `commit-tree`/`update-ref` on
  any occurrence, abort SIGKILLs the git child.
- honor per-tool `timeout_ms` (terminal is 5 min) instead of a flat 30s
  executor budget.

## 0.3.1

- Fix: published CLI bin now works — `dist/cli.js` shipped without its
  `#!/usr/bin/env node` shebang, so the `lich` command failed after npm
  install; shebang restored (5d7d9c9).
- Fix: TUI header showed a stale hardcoded version; now reads LICH_VERSION
  to match the package.
- Docs: npm install is the primary usage path (package now published);
  new Updating section in getting-started; docs-site fixes (dead links,
  vitepress base for the pages subpath).
- Tests: suite passes under both vitest and `bun test`
  (runner-independent stubs); portable fixtures — no more NAS-hardcoded
  paths.
- Dev: `bun release patch|minor|major` release pipeline
  (scripts/release.ts) — version bump, pack, and audit.

## 0.3.0

- Plugin system (v0.3.0): load user-authored tools and lifecycle hooks from
  explicit module paths (`plugins` config array). Hooks cover
  `before_tool_call` (veto with `blocked_by_plugin`), `after_tool_call`,
  `on_run_start`, and `on_run_end`; broken plugins warn and are skipped.
  New API: `create_agent_with_plugins`, `load_plugins`, `HookedToolRunner`,
  `Plugin`/`PluginHooks`/`LoadedPlugin` types. Docs:
  docs/user-guide/plugins.md, docs/architecture/plugins.md.

## 0.2.0

- Gateway: route Telegram, Discord, Twitch, and a zero-config webhook HTTP
  endpoint into one shared agent with per-conversation memory (webhook serves
  `POST /message` + `GET /health`, optional `x-lich-token` auth).
- Ink terminal UI: `lich tui` with live transcript (tool-call rows), status
  bar (model/turns/tokens), slash commands, and input history recall.
- Six new builtin tools: `fetch_url`, `web_search`, `http_request`,
  `process_list`, `disk_usage`, `env_get` (12 builtins total).
- Multi-turn history API: `AgentRunOptions.history` + `AgentRunResult.messages`.
- Ollama provider (local + cloud, optional bearer auth, `think`/`keep_alive`).
- README: gateway + TUI documentation and the four CLI modes.