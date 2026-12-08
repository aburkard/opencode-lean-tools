# opencode-lean-tools

[![npm version](https://img.shields.io/npm/v/opencode-lean-tools?style=flat-square&color=2da44e)](https://www.npmjs.com/package/opencode-lean-tools)
[![CI](https://img.shields.io/github/actions/workflow/status/aburkard/opencode-lean-tools/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/aburkard/opencode-lean-tools/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

Keep giant shell logs, web pages, grep dumps, and JSON blobs out of your [OpenCode V2](https://opencode.ai/docs/) context window — without breaking prompt caching.

```bash
opencode plugin add opencode-lean-tools
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/before-after-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/before-after-light.svg" />
  <img alt="Before and after comparison showing opencode-lean-tools reducing a 42 KB pytest log to 3.9 KB while preserving tracebacks and saving the full log to disk" src="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/before-after-light.svg" width="100%" />
</picture>

## Why

A noisy test run, a 60 KB docs page, or a broad `grep` doesn't just cost tokens once — it sits in your chat and gets re-read on every turn after it.

This plugin brings **Claude Code's** tool-output habits to OpenCode across every model you use. Rather than rewriting old messages after the fact (which invalidates prompt caches and forces `claude-agent` to fork its session), `opencode-lean-tools` catches oversized outputs on the way in: small results pass through untouched, large ones are saved to disk with a smart preview, and an `inspect_output` tool lets the agent fetch exact lines, matches, or JSON fields only when it needs them.

## What it changes

| Tool | Normal outputs | Large outputs |
| --- | --- | --- |
| `webfetch` | Returned as-is (`<= 8 KB`) | Saved to disk; a fast, cheap model from your connected providers (Flash-Lite, GPT Luna, Haiku, etc.) answers the agent's `question` directly |
| `shell` & `execute` | Returned as-is (`<= 12 KB`) | Saved to disk with a tailored preview: head + tail + middle error/traceback lines for logs, an omitted-file list for `git diff`, or keys/array lengths for JSON |
| `grep` | Full matching lines (`<= 20` hits, `<= 4 KB`) | Collapsed to matching files with hit counts (full results saved to disk); long lines trimmed around the match |
| `websearch` | Returned as-is (`<= 6 KB`) | Every title, URL, and key excerpt kept under 6 KB; full snippets saved to disk |
| `inspect_output` | — | Searches saved spill files by regex, slices line ranges, queries JSON (`items[0..10].{id,title}`), or answers a targeted question — confined to OpenCode's spill directories |

File reads (`read`) are left alone by default, and compaction never returns an output larger than the original.

### Progressive disclosure on large JSON

When a Code Mode `execute` call or API command returns a huge JSON payload, the agent gets the structure first and pulls only the record it needs:

```diff
@@ execute: API payload (35.2 KB, 120 items) -> 0.8 KB (-98%) @@
- {"total":120,"items":[{"idx":0,"name":"service-0","notes":"..."}, ... 35 KB raw JSON ...]}
+ [execute JSON output condensed: 35.2 KB -> saved to .../lean_execute_d4e5.json]
+ Shape: { "total": 120, "items": Array(120) [{ "idx": 0, "name": "service-0", "region": "us", "secretCode": "STD-1000", "notes": string(220c) }, ...] }
```

```text
# Follow-up when the agent actually needs item #73:
inspect_output(path=".../lean_execute_d4e5.json", jsonPath="items[73].{secretCode,region}")
→ { "secretCode": "ORBIT-9482", "region": "eu" }  (50 bytes)
```

## Benchmarks

Shrinking outputs occasionally costs an extra `inspect_output` turn when a needed detail was trimmed out. To test whether that tradeoff pays off, we ran 8 end-to-end tasks with the plugin off vs. on across three providers: a small bug fix (regression check), a failing 42 KB `pytest` traceback, an 8-file `git diff`, a trace ID buried in a 45 KB log, broad + literal `grep`, a 38 KB JSON payload, a 70 KB docs fetch, and live web search.

| Model | Passed | Tool output | Cost / reads | Extra steps (8 tasks) | Prompt cache |
| --- | --- | --- | --- | --- | --- |
| Gemini 4 Neon (`medium`) | 8/8 *(base 7/8)* | **-89%** | **-18%** cost | +1 | Preserved |
| GPT-6.2 Sol (`medium`) | 8/8 *(base 8/8)* | **-88%** | **-15%** cost | +3 | 99% hit |
| Claude Sonnet 5.5 (`claude-agent`) | 8/8 *(base 8/8)* | **-92%** | **-7%** cache reads | +1 | 100% hit |

On the small bug-fix task, the plugin added zero extra steps and under 0.3¢. Because these benchmarks are only 1–2 turns long, savings grow much further in real 20–50 turn sessions where a 50 KB dump would otherwise be re-read dozens of times. Replaying 4,300+ real tool calls from past OpenCode sessions produced zero errors at under 1 ms per call.

## Configuration

Works with no config. To override defaults, pass options in `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-lean-tools",
      "options": {
        "shellMaxBytes": 12288,
        "webfetchRawMaxBytes": 8192,
        "extractorModel": "google/gemini-3.5-flash-lite",
        "logPath": "~/.local/share/opencode/log/lean-tools.jsonl"
      }
    }
  ]
}
```

Compactions and follow-up reads are logged to `~/.local/share/opencode/log/lean-tools.jsonl` (`"logPath": false` disables it).

<details>
<summary>All options</summary>

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Enable or disable the plugin |
| `extractorModel` | auto | Model (`"provider/id"` or `"provider/id#variant"`) for `webfetch` and `inspect_output(question)` |
| `fallbackExtractorModel` | auto | Fallback extractor model |
| `extractorTimeoutMs` | `15000` | Extractor timeout (ms) before falling back to head/tail preview |
| `shellMaxBytes` | `12288` | Byte limit before spilling `shell` outputs |
| `executeMaxBytes` | `12288` | Byte limit before spilling `execute` outputs |
| `websearchMaxBytes` | `6144` | Byte limit before compacting `websearch` outputs |
| `webfetchRawMaxBytes` | `8192` | Max page size returned verbatim without summarizing |
| `grepAutoMaxMatches` | `20` | Max matches returned inline by `grep` before collapsing |
| `grepAutoMaxBytes` | `4096` | Max bytes returned inline by `grep` before collapsing |
| `grepMaxLineChars` | `240` | Max preview chars per matched line (centered on match) |
| `readDefaultLimit` | `0` | Optional default line cap when `read` omits `limit` (`0` = off) |
| `spillDir` | `~/.local/share/opencode/tool-output` | Directory for saved outputs |
| `spillRetentionDays` | `7` | Delete saved outputs older than N days on startup |
| `maxInspectFileBytes` | `16777216` | Stream files above 16 MiB in chunks instead of loading into memory |
| `tuneDescriptions` | `true` | Append concise filtering guidance to the `shell` tool description |
| `logPath` | `~/.local/share/opencode/log/lean-tools.jsonl` | Telemetry log path (`false` to disable; rotates at 5 MiB) |

</details>

## Development

Zero runtime dependencies; requires Node 22.6+.

```bash
git clone https://github.com/aburkard/opencode-lean-tools
cd opencode-lean-tools
npm test
npm run eval:live -- --model google/gemini-4-neon#medium
```

MIT License.
