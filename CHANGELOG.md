# Changelog

All notable changes to `opencode-lean-tools` are documented in this file.

## [0.2.0] - 2026-12-08

### Added

- Recursive `jsonPath` engine in `inspect_output` supporting aliased multi-path projections (`{a: x.y, b: z[].{id,name}}`), object wildcards (`*.value.answer`), and array filter predicates (`items[?status=='degraded']`, `~=`, `!=`, `>=`, negation)
- Identifier-aware compact item index previews when spilling large JSON object arrays (`buildJsonArrayIndexPreview`)
- Universal spill guard for oversized direct MCP and custom tool outputs (`otherToolsMaxBytes`, default 16 KB; built-ins like `read`/`edit`/`grep`/`glob`/`skill`/`subagent` remain protected)
- 15-minute in-memory LRU page cache for `webfetch` (`webfetchCacheTtlMs`, default `900000`) plus `extractorModel` and `cacheHit` telemetry fields
- NDJSON/JSONL structured log detection with schema + exhaustive error/warn record scanning
- Consecutive duplicate-line collapsing (`collapseRepeatedLogLines`) for repetitive non-JSON shell noise (6+ identical lines)
- Exhaustiveness indicators on omitted diff file lists and error extracts so agents avoid redundant verification turns
- Multi-hit pattern search on minified single-line files (`> 2 KB/line`), richer slice byte-cap hints, expanded Go/Jest/Kubernetes/SQL error patterns, and rank-weighted `websearch` compaction (default 8 KB)

### Changed

- Local JSONL logging (`logPath`) is now **off by default** (`false`); opt in with `"logPath": true` (writes to `~/.local/share/opencode/log/lean-tools.jsonl`, rotating at 5 MiB) or a custom path.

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
