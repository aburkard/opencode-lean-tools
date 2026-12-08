# opencode-lean-tools

Cache-safe, execution-time tool output compaction and progressive disclosure for [OpenCode V2](https://opencode.ai/docs/).

Works across every model provider (Google Gemini, OpenAI, Azure, Anthropic, Amazon Bedrock, Google Vertex, OpenRouter, Ollama, and `claude-agent`) with **zero runtime dependencies**, **zero conversation-history mutation**, and **zero prompt-cache invalidation**.

## Why execution-time compaction?

Post-hoc context pruning plugins rewrite earlier messages in the transcript, which invalidates prompt caches on every turn (and forces `claude-agent` to fork its underlying Claude transcript). `opencode-lean-tools` instead bounds and shapes noisy tool outputs **once at tool-execution time** before they enter conversation history, while saving the complete raw output to disk and giving the agent a dedicated progressive-disclosure tool (`inspect_output`) so nothing is ever lost.

## Install

### Via OpenCode CLI (GitHub)

```bash
opencode plugin add github:aburkard/opencode-lean-tools
```

### Via OpenCode CLI (npm, once published)

```bash
opencode plugin add opencode-lean-tools
```

### In `opencode.jsonc` (with optional settings)

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:aburkard/opencode-lean-tools",
      "options": {
        "shellMaxBytes": 12288,
        "executeMaxBytes": 12288,
        "websearchMaxBytes": 6144,
        "webfetchRawMaxBytes": 8192,
        "readDefaultLimit": 0,
        "logPath": "~/.local/share/opencode/log/lean-tools.jsonl"
      }
    }
  ]
}
```

### Local symlink (development)

```bash
git clone https://github.com/aburkard/opencode-lean-tools ~/src/opencode-lean-tools
ln -s ~/src/opencode-lean-tools/src/index.ts ~/.config/opencode/plugins/lean-tools.ts
```

## What it does

- **Smart spill guard (`shell`, `execute`, `websearch`):** Strips ANSI escapes and `\r` progress-bar overwrites, then spills oversized outputs to `~/.local/share/opencode/tool-output/` (reusing OpenCode's native `tool-output/` or `shell/*.out` spill file when OpenCode already truncated).
  - **Logs & test suites (`shell` > 12 KB):** Keeps head (~1.2 KB) + multi-line traceback/error highlights with line numbers from the omitted middle (~0.9 KB) + tail (~2.0 KB) + non-zero `Exit code: N`.
  - **Unified `git diff` (> 12 KB):** Replaces omitted middle hunks with a compact per-file diff table of contents (`path (N hunks)`).
  - **JSON (`execute` / `shell` > 12 KB):** Emits a structural shape summary (keys, array lengths, element fields) with `jsonPath` drill-down hints instead of slicing mid-string.
  - **Search (`websearch` > 6 KB):** Water-filling compaction keeps every result's title, URL, date, and richest summaries/excerpts under 6 KB, spilling full text to disk.
- **Question-answering `webfetch`:** Adds optional `question` and `raw` parameters. Small pages (`<= 8 KB`) return verbatim with zero latency. Larger pages spill the complete Markdown to disk and run a fast, cheap extractor model auto-discovered from your active OpenCode catalog (`google/gemini-3.5-flash-lite`, `openai/gpt-6-luna`, `anthropic/claude-haiku-5-5`, etc.) to return a concise, quote-backed answer plus the spill path. Large raw JSON endpoints without `question` use lossless JSON shape previews instead of LLM summarization.
- **Adaptive `grep`:** Adds `output_mode` (`"auto"` | `"files_with_matches"` | `"content"` | `"count"`), `offset`, and match-centered 240-char line truncation. `"auto"` returns full matching lines inline for narrow searches (`<= 20` matches and `<= 4 KB`, avoiding extra turns) and collapses broad or capped searches into a per-file summary + spill file.
- **Progressive-disclosure tool (`inspect_output`):** Read-only tool strictly confined via `realpathSync` to OpenCode's spill directories (`~/.local/share/opencode/tool-output/` and `~/.local/share/opencode/shell/`). Supports four modes:
  - `pattern` — regex/literal search with context lines and line numbers (streams in 64 KB chunks for files > 16 MiB)
  - `jsonPath` — zero-dep JSON queries (`"keys"`, `"items[0..10]"`, `"items[].{id,title}"`)
  - `offset` + `limit` — bounded line slices (streams for files > 16 MiB)
  - `question` — fast sub-model QA over the spilled file
- **Strictly-smaller invariant:** Compaction never returns a result larger than the clean original. `read` is untouched by default (`readDefaultLimit: 0`) so routine file reads never incur extra paging turns.

## Options

All options are optional:

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Toggle the plugin on or off |
| `extractorModel` | auto-discovered | Model (`"provider/id"` or `"provider/id#variant"`) for `webfetch` and `inspect_output(question)` |
| `fallbackExtractorModel` | auto-discovered | Fallback extractor model if primary fails or times out |
| `extractorTimeoutMs` | `15000` | Timeout in ms for sub-model extraction before falling back to head+tail preview |
| `shellMaxBytes` | `12288` | Inline UTF-8 byte ceiling before spilling `shell` outputs |
| `executeMaxBytes` | `12288` | Inline UTF-8 byte ceiling before spilling Code Mode `execute` outputs |
| `websearchMaxBytes` | `6144` | Inline UTF-8 byte ceiling before compacting `websearch` outputs |
| `webfetchRawMaxBytes` | `8192` | Pages at or below this size return verbatim without LLM extraction |
| `grepAutoMaxMatches` | `20` | Max matches kept inline in `grep` `"auto"` mode before collapsing to file summary |
| `grepAutoMaxBytes` | `4096` | Max bytes kept inline in `grep` `"auto"` mode |
| `grepMaxLineChars` | `240` | Max characters per matched line preview (centered around the match) |
| `readDefaultLimit` | `0` | Opt-in default line limit when `read` omits `limit` (`0` = disabled) |
| `spillDir` | `~/.local/share/opencode/tool-output` | Directory where `lean_*` spill files are written |
| `spillRetentionDays` | `7` | Auto-clean `lean_*` spill files older than N days on plugin load |
| `maxInspectFileBytes` | `16777216` | Files larger than 16 MiB use chunked streaming in `inspect_output` |
| `tuneDescriptions` | `true` | Append concise output-filtering guidance to the `shell` tool description |
| `logPath` | `~/.local/share/opencode/log/lean-tools.jsonl` | JSONL telemetry log (`false` to disable; auto-rotates at `maxLogBytes`, default 5 MiB) |

## Benchmarks & evaluation

### 1. Live cross-model A/B evaluation (8 scenarios × 3 providers)

Evaluated via `eval/live.ts` in isolated `opencode run --standalone` sessions (baseline with `"-lean-tools"` vs. `opencode-lean-tools` enabled) across 8 scenarios: a `routine-small-edit` regression guard, a real `exit 1` 42 KB pytest traceback, an 8-file 32 KB `git diff`, a 45 KB log with a buried non-error trace ID, a 120-hit + literal `grep`, a 38 KB Code Mode JSON payload, a ~70 KB live docs `webfetch`, and a live `websearch`:

| Model | Pass (Base → Lean) | Tool output bytes | Main-model cost / tokens | Steps (Base → Lean) | Cache hit |
| --- | --- | --- | --- | --- | --- |
| `google/gemini-4-neon#medium` | 7/8 → **8/8** | 303.6 KB → 32.8 KB (**-89.2%**) | $1.4297 → $1.1723 (**-18.0%**) | 35 → 36 (+1) | Preserved |
| `azure/gpt-6.2-sol#medium` | 8/8 → **8/8** | 317.6 KB → 37.8 KB (**-88.1%**) | $1.0282 → $0.8770 (**-14.7%**) | 39 → 42 (+3) | **99%** on all 8 |
| `claude-agent/sonnet#medium` | 8/8 → **8/8** | 263.0 KB → 22.2 KB (**-91.6%**) | 1.30M → 1.22M cache reads (**-6.6%**) | 28 → 29 (+1) | **100%** on all 8 |

On the `routine-small-edit` regression guard (no large outputs), step counts were identical or lower (`+0` on Neon and GPT-6.2 Sol, `-1` on Claude Sonnet), with `+655` tokens of fixed schema overhead on Neon (`+$0.0029`) and `+0.7%` (`+$0.0006`) on Azure GPT-6.2 Sol.

### 2. Historical replay across 4,306 real OpenCode V2 tool calls

Replayed via `eval/replay.ts` against real engineering sessions in `opencode.db`:
- **0 errors** across 4,306 completed `shell`, `execute`, `websearch`, and `grep` calls
- **Sub-millisecond hook overhead:** `shell` p99 `0.13 ms`, `execute` p99 `0.22 ms`, `grep` p99 `0.18 ms`, `websearch` p99 `0.52 ms`
- **Byte reduction:** `shell` -44.7% (8.0% trigger rate), `execute` -77.8%, `websearch` -54.5%, `grep` -53.6%

## Development

Requires Node 22.6+ (uses built-in TypeScript stripping and `node:test`, zero runtime dependencies):

```bash
npm test
npm run eval:replay
npm run eval:live -- --model google/gemini-4-neon#medium
```

## License

MIT
