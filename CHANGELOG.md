# Changelog

All notable changes to `opencode-lean-tools` are documented in this file.

## [0.1.0] - 2026-12-08

### Added

- Cache-safe execution-time spill guard (`execute.after`) for `shell`, `execute`, and `websearch`:
  - ANSI escape and `\r` progress-bar noise stripping
  - Head + multi-line traceback/error highlights + tail previews for logs/test runs, preserving non-zero exit codes
  - Omitted-file diff table of contents for large unified `git diff` outputs
  - Structural JSON shape summaries for oversized JSON payloads
  - Water-filling compaction for `websearch` preserving every title, URL, and lead summary/excerpt
  - Automatic reuse of OpenCode's native `tool-output/` and `shell/*.out` spill files
  - Strictly-smaller invariant (compaction never enlarges an output)
- Question-answering `webfetch` wrapper (`question` and `raw` parameters) with automatic cross-provider fast/cheap model discovery via `ctx.model.list()`, lossless JSON spill when `question` is omitted on JSON endpoints, and graceful fallback to smart previews
- Adaptive `grep` wrapper (`output_mode: "auto" | "files_with_matches" | "content" | "count"`, `offset`, match-centered line truncation, and explicit capped-result notices)
- Spill-confined read-only `inspect_output` progressive-disclosure tool (`pattern`, `jsonPath`, `offset`/`limit`, and `question` modes) with `realpathSync` symlink-escape protection and streaming chunk reads for files over 16 MiB
- Rotating JSONL telemetry (`~/.local/share/opencode/log/lean-tools.jsonl`) tracking every shaped output and progressive-disclosure follow-up
- Unit/integration test suite (`node --test`), historical `opencode.db` stress-replay script (`eval/replay.ts`), and cross-model live A/B evaluation harness (`eval/live.ts`)
