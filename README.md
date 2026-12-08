# opencode-lean-tools

[![npm](https://img.shields.io/npm/v/opencode-lean-tools?style=flat-square&color=2da44e)](https://www.npmjs.com/package/opencode-lean-tools)
[![CI](https://img.shields.io/github/actions/workflow/status/aburkard/opencode-lean-tools/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/aburkard/opencode-lean-tools/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

Keep huge shell logs, web pages, grep dumps, and JSON blobs out of your [OpenCode](https://opencode.ai/docs/) context window without breaking prompt caching.

```bash
opencode plugin add opencode-lean-tools
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/before-after-dark.svg?v=2" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/before-after-light.svg?v=2" />
  <img alt="Before and after comparison showing opencode-lean-tools reducing a 42 KB pytest log to 3.9 KB while keeping error tracebacks and saving the full log to disk" src="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/before-after-light.svg?v=2" width="100%" />
</picture>

## Why

When an agent runs a noisy test suite, fetches a 60 KB docs page, or runs a broad `grep`, OpenCode pastes the entire output into your chat. You don't pay for those tokens once. They stay in the conversation and get re-read on every turn after it.

Claude Code avoids this at the tool layer: web fetches summarize long pages with a smaller model, grep defaults to file lists, and big command outputs spill to disk. `opencode-lean-tools` brings those same habits to OpenCode for every model you use.

Unlike plugins that rewrite old messages after the fact (which breaks prompt caching and forces `claude-agent` to fork its session), this plugin shapes each output once before it enters history. Small outputs pass through untouched, oversized ones save to disk with a short preview, and an `inspect_output` tool lets the model look up anything that was cut.

## What changes per tool

- **`webfetch`:** Pages up to 8 KB return as-is. Larger pages save to disk, and a fast model from your connected providers (Flash-Lite, GPT Luna, Haiku, etc.) answers the agent's `question` directly. Fetched pages are cached in memory for 15 minutes so follow-up questions skip redundant downloads.
- **`shell`, `execute`, and MCP tools:** Outputs up to 12 KB (`shell`/`execute`) or 16 KB (direct MCP and custom tools) pass through untouched. Larger outputs spill to disk with a preview built for the format: head, tail, and middle error lines for logs; record count, schema, and error records for NDJSON; an omitted-file list for `git diff`; or keys, array lengths, and a compact item index for JSON.
- **`grep`:** Narrow searches (up to 20 matches / 4 KB) return matching lines directly. Broad searches collapse to matching files with hit counts and save the full output to disk. Long or minified lines trim around the match.
- **`websearch`:** Keeps every title, URL, and top-ranked excerpts under 8 KB, saving full snippets to disk.
- **`inspect_output`:** Read-only lookup tool restricted to OpenCode's saved output directory. Supports regex search with context (including multi-hit windows on minified single lines), line ranges, rich JSON path queries (slices, filters, aliases, wildcards), and quick Q&A over a file.
- **`read`:** Left alone by default so normal code reading doesn't take extra turns.

### Example: drilling into a large JSON response

When a Code Mode `execute` call or MCP tool returns a big JSON payload, the agent sees the structure first and pulls only the records it needs in one query:

```diff
@@ execute: 30.1 KB JSON (90 services + owners) -> 1.7 KB (-94%) @@
- {"services":[{"id":"svc-0","name":"worker-0","status":"healthy",
-   "details":"...260 chars..."}, ... 89 more objects (30.1 KB) ...]}
+ [JSON condensed: 30.1 KB -> .../tool-output/lean_execute_d4e5.json]
+ Shape: { "services": Array(90) [{...}], "owners": { ... } }
+ Items (services, 90 total):
+   [0] svc-0: worker-0 (healthy)
+   [1] svc-1: worker-1 (healthy)
+   ... (+65 more)
```

```js
// Pull filtered records and owner leads in one follow-up:
inspect_output({
  path: ".../tool-output/lean_execute_d4e5.json",
  jsonPath:
    "{degraded: services[?status=='degraded'].{id,name}," +
    " leads: owners.*.lead}"
})
// => { "degraded": [{ "id": "svc-61", "name": "billing-ledger" }, ...],
//      "leads": { "billing": "maya", "webhooks": "devon" } }  (205 B)
```

## Benchmarks

Trimming outputs has one tradeoff: if a detail was cut, the model may spend an extra step calling `inspect_output`. To test whether that pays off, we ran 10 end-to-end tasks off vs. on across three models: a small bug fix (regression check), a 42 KB failing test run, a multi-file `git diff`, a buried log ID, 50 KB NDJSON logs, broad `grep`, single and batched JSON payloads, a 70 KB docs page, and web search.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/benchmarks-dark.svg?v=3" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/benchmarks-light.svg?v=3" />
  <img alt="10-task live A/B benchmark across Gemini 4 Neon, GPT-6.2 Sol, and Claude Sonnet 5.5 showing 89 to 94 percent less tool output entering context and 7.6 to 19 percent cost or token savings" src="https://raw.githubusercontent.com/aburkard/opencode-lean-tools/main/assets/benchmarks-light.svg?v=3" width="100%" />
</picture>

<sub>*`claude-agent` runs on subscription billing, so savings are measured in cached tokens read rather than API dollars.</sub>

Even in short test sessions, keeping large outputs out of context cut total API cost by 15–19% while staying faster or within a couple of steps across all 10 tasks combined. In longer 20–50 turn coding sessions, the savings compound because a 50 KB dump isn't re-read dozens of times.

## Configuration

No config is needed. The plugin automatically picks a fast, cheap model from your connected providers for `webfetch` summaries.

To pin a specific summary model, adjust size limits, or enable local savings logging, add options in `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-lean-tools",
      "options": {
        "extractorModel": "google/gemini-3.5-flash-lite",
        "shellMaxBytes": 16384,
        "logPath": true
      }
    }
  ]
}
```

Logging is off by default (`"logPath": false`). Setting `"logPath": true` writes compact JSONL stats to `~/.local/share/opencode/log/lean-tools.jsonl` (rotated at 5 MiB).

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
| `otherToolsMaxBytes` | `16384` | Byte limit before spilling direct MCP/custom tool outputs (`0` = off) |
| `websearchMaxBytes` | `8192` | Byte limit before compacting `websearch` outputs |
| `webfetchRawMaxBytes` | `8192` | Max page size returned verbatim without summarizing |
| `webfetchCacheTtlMs` | `900000` | In-memory `webfetch` page cache TTL in ms (15 min; `0` = off) |
| `grepAutoMaxMatches` | `20` | Max matches returned inline by `grep` before collapsing |
| `grepAutoMaxBytes` | `4096` | Max bytes returned inline by `grep` before collapsing |
| `grepMaxLineChars` | `240` | Max preview chars per matched line (centered on match) |
| `readDefaultLimit` | `0` | Optional default line cap when `read` omits `limit` (`0` = off) |
| `spillDir` | `~/.local/share/opencode/tool-output` | Directory for saved outputs |
| `spillRetentionDays` | `7` | Delete saved outputs older than N days on startup |
| `maxInspectFileBytes` | `16777216` | Stream files above 16 MiB in chunks instead of loading into memory |
| `tuneDescriptions` | `true` | Append concise filtering guidance to the `shell` tool description |
| `logPath` | `false` | Opt-in local JSONL log (`true` for `~/.local/share/opencode/log/lean-tools.jsonl`, or a custom path; rotates at 5 MiB) |

</details>

## Development

Zero runtime dependencies. Requires Node 22.6+.

```bash
git clone https://github.com/aburkard/opencode-lean-tools
cd opencode-lean-tools
npm test
npm run eval:live -- --model google/gemini-4-neon#medium
```

MIT License.
