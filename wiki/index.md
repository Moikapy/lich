---
title: Wiki index
type: index
updated: 2026-12-30
---

# Lich Wiki: Index

Start here. Read [SCHEMA.md](SCHEMA.md) for the conventions and [log.md](log.md) for recent activity. There are 42 pages.

**New to the codebase?** Read [[tao-loop]], then [[lich-agent-loop]], [[lich-vs-hermes]], [[0008-idea-agnostic-extensible-harness]] and [[roadmap-issues]].
**Working on the game features?** Read [[game-transports]], then [[action-terminal-mode]], [[client-executed-tools]] and [[embedded-safety-profile]].
**Working on content (video / Shorts / art)?** Same harness — a dogfood vertical under [[0008-idea-agnostic-extensible-harness]] (see also [[0007-content-as-fourth-goal]]).

## Entities: Lich subsystems

- [[lich-agent-loop]]: `run_conversation` + `Agent`. A dependency-injected TAO loop. Its P0 gaps are that events aren't scoped to a run, there is no streaming, it has global state, and each agent is heavyweight.
- [[lich-providers]]: openai_compat, anthropic and ollama clients without SDKs, plus failover and per-role chains (`models.chat` / `models.compress`, #154). They have no streaming, `tool_choice` or cache_control; their shared HTTP/error helpers live in `providers/http.ts` (#165).
- [[lich-tools-and-guardrails]]: builtins, an executor that never throws, and the wards (atomic writes, hard-link checks and a stricter SSRF guard since #231–#295). Known holes: `terminal` isn't sandboxed and hooks have no timeout; `tools_enabled` covers plugin tools since #161.
- [[lich-plugins-and-hooks]]: tool-call hooks with veto, the gatekeeper's single gated `git_commit`, and (#157) per-plugin settings, granted model roles and a `before_llm_call` note hook. There is no `build_system_prompt` hook yet; a throwing `before_tool_call` blocks the call (#161), other hooks fail open.
- [[lich-config]]: global `~/.lich/config.json` < named profile < project file, shallow merge; `lich init --global`, `lich profile`, and file tools barred from `.lich/profiles` (#170–#172); creating the global file no longer hides legacy settings (#176).
- [[lich-sessions]]: JSONL phylacteries used as combat logs; resume drops interrupted user seeds and orphan tool rows (#168, #194). There is no search, and gateway files are supersets of each other.
- [[lich-mcp]]: an MCP client and catalog. Redot is a real entry and Godot has none. Inline-code flags are refused per interpreter (#300). The code is spread over 21 micro-files.
- [[lich-gateway]]: familiars routed into one shared Agent, queued per chat on the shared SessionManager with LRU history (#174), a `GatewayPolicy` and declared adapter capabilities (#178). Still text-only, one persona per process.
- [[lich-serve]]: WebSocket JSON-RPC for Ossuary. Enveloped events (#134), per-session run queues and per-connection frame lanes (#183, #186), pinned in-flight bags (#199), `protocol_version` in `health` (#184). Still one Agent per process.
- [[ossuary]]: the Electron + Dockview desktop app (#79 closed after #123). It renders from serve's enveloped events (#134).

## Entities: the ecosystem and games

- [[hermes-agent]]: the Python agent that inspired Lich, with local paths and the mechanisms worth studying, including per-task model roles, memory-plugin embedders and its Jev plugin ecosystem. Its RL environments were removed in `5af672c753`.
- [[godot-and-redot]]: the game→Lich direction (webhook plus file bus) and the Lich→editor direction (Redot MCP). `WebSocketPeer` is the path to a GDScript SDK.
- [[game-bridge-example]]: the file-bus enemy commander. It's racy, needs 2 LLM calls per decision, and will retire once client tools exist.
- [[persona-orchestrator-example]]: one Agent per NPC persona, which collapses to ~20 lines once Profiles and Sessions exist.
- [[decision-lane-example]]: a local decision model picks game_bridge enemy orders before the LLM turn; shadow by default, guarded by game_bridge's checks, not yet measured (#148).
- [[roadmap-issues]]: what #113, #114, #79 (closed) and #46/#47 (closed) are each for; north star + verticals + six phases. Status lives on the kanban, not here.

## Concepts

- [[tao-loop]]: the think-act-observe loop and the invariants every harness has to keep.
- [[action-terminal-mode]]: one LLM call per decision, using `stop_on_tools`, `tool_choice` and deadlines with a fallback action.
- [[client-executed-tools]]: the game owns its tools through `tool.invoke`/`tool.result`, which replaces the file bus.
- [[event-envelope]]: events scoped by run and session, JSON-safe, with a per-run `on_event`. Landed in #134 (0.10.0); the gateway is text-only and consumes no events yet.
- [[runtime-profile-session]]: one Runtime per process, cheap Profiles, and a Session per NPC.
- [[prompt-cache-tiers]]: a byte-stable system prompt built in tiers, plus `cache_control` breakpoints (the Hermes approach).
- [[memory-vs-skills]]: declarative memory vs procedural skills, loaded by progressive disclosure. Lich has neither yet.
- [[npc-memory-namespaces]]: private `npc:<id>` memory and shared `world` memory, with identity carried in `ToolContext`.
- [[streaming-deltas]]: `text_delta` events for dialogue, TTS and the chat pane. Lich has no streaming today.
- [[embedded-safety-profile]]: the game-safe preset: no builtins, hooks that fail closed, untrusted player text, and budgets.
- [[decision-models]]: typed, calibrated decisions (Jev / Clef / Ollama `/v1/systemone`) as an optional fast lane beside the TAO loop; prototype in #148.
- [[llm-wiki-pattern]]: Karpathy's compiled-knowledge wiki, which this wiki uses. It also doubles as a design for Lich's memory.

## Comparisons

- [[lich-vs-hermes]]: a feature table with a port/adapt/skip call for each feature, plus what Lich does better.
- [[game-transports]]: library vs webhook vs file bus vs serve vs stdio, with a verdict for each use case.
- [[subpaths-vs-packages]]: one package with subpath exports vs separate npm packages, and when to revisit.

## Decisions

- [[0001-gateway-as-hub]] (proposed): build around the gateway; serve becomes its interactive adapter.
- [[0002-serve-pr-merge-path]] (superseded by events): the merge order fired — #101/#102 merged without the SessionManager/envelope steps; remaining work is #114 item 2.
- [[0003-subpath-exports-over-packages]] (proposed): one package, `exports` subpaths, `ink`/`react` as optional peers, layers enforced by lint.
- [[0004-dry-policy]] (proposed): remove real duplication, merge over-split modules, and don't DRY the wire mapping.
- [[0005-kanban-and-single-issue-workflow]] (accepted): the Lich Roadmap project, one issue per batch of changes, and agents advancing cards only on facts.
- [[0006-in-repo-llm-wiki]] (accepted): this wiki, kept in the repo, with guardrails.
- [[0007-content-as-fourth-goal]] (superseded): content as an explicit vertical — framing folded into [[0008-idea-agnostic-extensible-harness]].
- [[0008-idea-agnostic-extensible-harness]] (accepted): idea-agnostic harness; win on plugins, tools, and user control; verticals are dogfood.

## Queries

- [[build-everything-around-the-gateway]]: could everything be built around the gateway? Yes, as Hermes does, with trade-offs.
- [[llm-wiki-vs-docs]]: what an LLM wiki adds beyond the docs.
- [[project-vs-user-skill]]: should the kanban skill be project-level or user-level? Project-level.
