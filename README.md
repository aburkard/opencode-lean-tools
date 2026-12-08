# opencode-lean-tools

[![npm](https://img.shields.io/npm/v/opencode-lean-tools?style=flat-square&color=2da44e)](https://www.npmjs.com/package/opencode-lean-tools)
[![CI](https://img.shields.io/github/actions/workflow/status/aburkard/opencode-lean-tools/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/aburkard/opencode-lean-tools/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

Keep huge shell logs, web pages, grep dumps, and JSON blobs out of your [OpenCode](https://opencode.ai/docs/) context window without breaking prompt caching.

```bash
opencode plugin add opencode-lean-tools
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/before-after-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/before-after-light.svg" />
  <img alt="Before and after comparison showing opencode-lean-tools reducing a 42 KB pytest log to 3.9 KB while keeping error tracebacks and saving the full log to disk" src="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/before-after-light.svg" width="100%" />
</picture>

## Why

When an agent runs a noisy test suite, fetches a 60 KB docs page, or runs a broad `grep`, OpenCode drops the full output into your conversation. You don't pay for those tokens once. They sit in the transcript and get re-read on every turn after it.

This plugin is inspired by how Claude Code designs its built-in tools to prevent that bloat: summarizing fetched web pages with a smaller model, defaulting grep to file lists, and spilling huge command output to disk. Other OpenCode plugins try to trim old messages after the fact, which busts prompt caches and forces `claude-agent` to fork its session. `opencode-lean-tools` fixes outputs before they enter history, so your prompt cache stays intact across every model you use: small results pass through untouched, large ones save to disk with a short preview, and an `inspect_output` tool lets the agent look up anything that was cut.

## What changes per tool

- **`webfetch`:** Pages up to 8 KB return as-is. Larger pages save to disk, and a fast model from your connected providers (Flash-Lite, GPT Luna, Haiku, etc.) answers the agent's `question` directly.
- **`shell` and `execute`:** Outputs up to 12 KB pass through untouched. Larger outputs spill to disk with a preview built for the format: head, tail, and middle error lines for logs; an omitted-file list for `git diff`; or keys and array lengths for JSON.
- **`grep`:** Narrow searches (up to 20 matches / 4 KB) return matching lines directly. Broad searches collapse to matching files with hit counts and save the full output to disk. Long or minified lines trim around the match.
- **`websearch`:** Keeps every title, URL, and key excerpt under 6 KB, saving full snippets to disk.
- **`inspect_output`:** Read-only lookup tool restricted to OpenCode's saved output directory. Supports regex search with context, line ranges, JSON path queries, and quick Q&A over a file.
- **`read`:** Left alone by default so normal code reading doesn't take extra turns.

### Example: drilling into a large JSON response

When a Code Mode `execute` call or shell command returns a big JSON payload, the agent sees the structure first and pulls only the record it needs:

```diff
@@ execute: 35.2 KB JSON (120 items) -> 0.8 KB in context (-98%) @@
- {"total":120,"items":[{"idx":0,"name":"service-0","region":"us",
-   "notes":"...220 chars..."}, ... 119 more objects (35.2 KB) ...]}
+ [JSON condensed: 35.2 KB -> .../tool-output/lean_execute_d4e5.json]
+ {
+   "total": 120,
+   "items": Array(120) [
+     { "idx": 0, "name": "service-0", "region": "us",
+       "secretCode": "STD-1000", "notes": string(220c) },
+     ... (119 more)
+   ]
+ }
```

```js
// When the agent actually needs item #73:
inspect_output({
  path: ".../tool-output/lean_execute_d4e5.json",
  jsonPath: "items[73].{secretCode,region}"
})
// => { "secretCode": "ORBIT-9482", "region": "eu" }  (50 bytes)
```

## Benchmarks

Trimming outputs has one real tradeoff: if a needed detail was cut, the model spends an extra step calling `inspect_output`. To measure whether that trade pays off, we ran 8 tasks with the plugin off vs. on across three models: a tiny bug fix (regression check), a failing 42 KB `pytest` run, an 8-file `git diff`, a trace ID buried in a 45 KB log, broad and literal `grep`, a 38 KB JSON dump, a 70 KB docs page, and live web search.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/benchmarks-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/benchmarks-light.svg" />
  <img alt="8-task live A/B benchmark across Gemini 4 Neon, GPT-6.2 Sol, and Claude Sonnet 5.5 showing 88 to 92 percent less tool output entering context and 7 to 18 percent cost or token savings" src="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/benchmarks-light.svg" width="100%" />
</picture>

<sub>*`claude-agent` runs on subscription billing, so savings are measured in cached tokens read rather than API dollars.</sub>

Even in short test sessions, keeping large outputs out of context cut total cost by 15–18% while adding only 1–3 steps across all 8 tasks combined. In longer 20–50 turn coding sessions, the savings compound because a 50 KB dump isn't re-read dozens of times.

## Configuration

No config is needed. The plugin automatically picks a fast, cheap model from your connected providers for `webfetch` summaries.

To pin a specific summary model, adjust size limits, or disable logging, add options in `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-lean-tools",
      "options": {
        "extractorModel": "google/gemini-3.5-flash-lite",
        "shellMaxBytes": 16384,
        "logPath": false
      }
    }
  ]
}
```

By default, compactions and follow-up reads log to `~/.local/share/opencode/log/lean-tools.jsonl` so you can check your own savings over time.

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
