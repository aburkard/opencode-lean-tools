# opencode-lean-tools

An [OpenCode V2](https://opencode.ai/docs/) plugin that stops huge shell logs, web pages, grep dumps, and JSON blobs from filling up your context window — without breaking prompt caching.

```bash
opencode plugin add opencode-lean-tools
```

## Why this exists

When a coding agent runs a noisy test suite, fetches a 60 KB docs page, or runs a broad `grep`, OpenCode pastes tens of kilobytes straight into the conversation. That dump doesn't just cost tokens once: it stays in the chat and gets re-read on every turn after it, eating through API spend, subscription limits, and context quality.

This plugin is inspired by how **Claude Code** designs its built-in tools to prevent that bloat — summarizing fetched web pages with a fast, cheap model instead of dumping raw Markdown, returning file lists instead of massive grep outputs, and saving oversized command output to disk with a short preview. `opencode-lean-tools` brings those same ideas to OpenCode so they work across every model and provider you use.

Other context-pruning plugins try to shrink context after the fact by rewriting or trimming earlier messages, which breaks prompt caches (and forces `claude-agent` to fork its underlying Claude session). `opencode-lean-tools` shapes outputs once before they ever enter conversation history: normal small outputs pass straight through, oversized ones get saved to disk with a compact preview or answer, and `inspect_output` lets the agent pull exact lines, regex matches, or JSON fields on demand.

## What it changes

- **Web pages (`webfetch`):** Small pages (up to 8 KB) come back untouched. Larger pages are saved to disk, and a fast, cheap model you already have configured (like Flash-Lite, GPT Luna, or Haiku) answers the agent's `question` directly instead of dumping 50 KB of Markdown into the main chat.
- **Shell commands and Code Mode (`shell`, `execute`):** Anything up to 12 KB passes through untouched. Larger outputs are saved to disk and replaced with a tailored preview:
  - **Logs and test runs:** the opening lines, the final summary, any failure/traceback lines from the skipped middle, and the exit code.
  - **Large `git diff`s:** the start, the end, and a list of every file touched in the middle.
  - **Large JSON:** the keys, array lengths, and sample fields instead of a cut-off wall of text.
- **Code search (`grep`):** Narrow searches return full matching lines immediately so there's no extra round-trip. Broad searches automatically collapse to matching files with hit counts (plus a saved file with every match), and long or minified lines are trimmed around the match.
- **Web search (`websearch`):** Keeps every result's title, URL, and main excerpt compact instead of pasting multi-page snippets.
- **Drilling into saved outputs (`inspect_output`):** When an output is saved to disk, the agent can inspect just the slice it needs — regex search with context lines, a line range, a JSON path query (`items[0..10].{id,title}`), or a quick question over the file. It only reads OpenCode's saved tool-output files.

File reads (`read`) are left alone by default so normal code reading isn't slowed down by extra paging calls.

## Does it actually help?

Shrinking tool outputs comes with an obvious tradeoff: if the detail the model needs was trimmed out, it has to make one extra tool call to inspect the saved file.

To measure whether that tradeoff actually pays off, we ran 8 realistic tasks end-to-end with the plugin off vs. on across three providers: a small routine bug fix (to check for regressions when nothing spills), a failing 42 KB `pytest` run with a traceback, an 8-file `git diff`, a diagnostic ID buried in the middle of a 45 KB log, broad + literal `grep`, a 38 KB JSON payload, fetching a 70 KB docs page, and live web search.

| Model | Tasks passed | Tool output in context | Cost / token impact | Extra steps (across all 8 tasks) | Prompt cache |
| --- | --- | --- | --- | --- | --- |
| Gemini 4 Neon (`medium`) | 8/8 *(baseline 7/8)* | **-89%** | **-18%** API cost | +1 step | Preserved |
| GPT-6.2 Sol (`medium`) | 8/8 *(baseline 8/8)* | **-88%** | **-15%** API cost | +3 steps | 99% hit rate |
| Claude Sonnet 5.5 (`claude-agent`) | 8/8 *(baseline 8/8)* | **-92%** | **-7%** cached reads | +1 step | 100% hit rate |

What the numbers mean in practice:

- **No regression on small tasks.** On the routine bug-fix task (no large outputs), the plugin added zero extra steps and less than a third of a cent for the extra tool definitions.
- **Small latency tradeoff, real token savings.** On tasks where a detail is buried in a big output, the agent sometimes takes 1 extra turn (a few seconds) to call `inspect_output`, while still costing less overall. Those tests were only 1–2 turns long; in real 20–50 turn coding sessions, keeping 30–70 KB dumps out of context saves far more because those tokens aren't re-read dozens of times.
- **No crashes or slowdowns.** Replaying 4,300+ real tool calls from past OpenCode sessions produced zero errors, under 1 ms per call, and cut `shell`, `execute`, `grep`, and `websearch` output size by 45–78%.

## Configuration

The plugin works out of the box with no configuration and automatically picks a fast, cheap model from your connected providers for `webfetch` summaries.

If you want to customize thresholds or pin a specific summary model, add options in `opencode.jsonc`:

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

Every time the plugin compacts an output or the agent follows up on a saved file, it appends a line to `~/.local/share/opencode/log/lean-tools.jsonl` (set `"logPath": false` to turn this off) so you can check your own savings and follow-up rate over time.

<details>
<summary>All configuration options</summary>

| Option | Default | What it controls |
| --- | --- | --- |
| `enabled` | `true` | Turn the plugin on or off |
| `extractorModel` | auto-selected | Model (`"provider/id"` or `"provider/id#variant"`) used to summarize large web pages and answer `inspect_output(question)` |
| `fallbackExtractorModel` | auto-selected | Backup summary model if the first one fails or times out |
| `extractorTimeoutMs` | `15000` | Timeout (ms) before falling back to a plain head/tail preview |
| `shellMaxBytes` | `12288` | Size limit (bytes) before spilling `shell` outputs |
| `executeMaxBytes` | `12288` | Size limit (bytes) before spilling Code Mode `execute` outputs |
| `websearchMaxBytes` | `6144` | Size limit (bytes) before compacting `websearch` outputs |
| `webfetchRawMaxBytes` | `8192` | Pages at or below this size return verbatim without a summary call |
| `grepAutoMaxMatches` | `20` | Max matches returned inline by `grep` before collapsing to a file list |
| `grepAutoMaxBytes` | `4096` | Max bytes returned inline by `grep` before collapsing |
| `grepMaxLineChars` | `240` | Max length of each matched line preview (centered on the match) |
| `readDefaultLimit` | `0` | Optional default line cap when `read` omits `limit` (`0` = off) |
| `spillDir` | `~/.local/share/opencode/tool-output` | Where saved outputs are written |
| `spillRetentionDays` | `7` | Delete saved outputs older than this many days on startup |
| `maxInspectFileBytes` | `16777216` | Files above 16 MiB are streamed in chunks instead of loaded into memory |
| `tuneDescriptions` | `true` | Add a short note to `shell` nudging concise filtered commands |
| `logPath` | `~/.local/share/opencode/log/lean-tools.jsonl` | Telemetry log path (`false` to disable; rotates at 5 MiB) |

</details>

## Install from GitHub or locally

```bash
# Install directly from GitHub
opencode plugin add github:aburkard/opencode-lean-tools

# Or run from a local checkout
git clone https://github.com/aburkard/opencode-lean-tools ~/src/opencode-lean-tools
ln -s ~/src/opencode-lean-tools/src/index.ts ~/.config/opencode/plugins/lean-tools.ts
```

## Development

Requires Node 22.6+ (zero runtime dependencies):

```bash
npm test
npm run eval:replay
npm run eval:live -- --model google/gemini-4-neon#medium
```

## License

MIT
