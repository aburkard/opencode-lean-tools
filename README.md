# opencode-lean-tools

An [OpenCode V2](https://opencode.ai/docs/) plugin that keeps large tool outputs out of your context window without breaking prompt caching.

```bash
opencode plugin add opencode-lean-tools
```

## Why

A noisy test run, a 60 KB docs page, or a broad `grep` doesn't just cost tokens once — it stays in the conversation and gets re-read on every turn after it.

This plugin brings Claude Code's tool-output habits to OpenCode for every model you use. Instead of trimming old messages after the fact (which busts prompt caches and forks `claude-agent` sessions), it shapes oversized outputs before they enter history: small results pass through untouched, large ones are saved to disk with a tight preview, and an `inspect_output` tool lets the agent pull exact lines, regex matches, or JSON fields on demand.

## Example

```diff
@@ shell: pytest (42 KB, 420 tests) -> 3.9 KB in context (-91%) @@
- ============================= test session starts ==============================
- tests/test_suite_01.py::test_case_001 PASSED [  0%]
- tests/test_suite_02.py::test_case_002 PASSED [  0%]
- ... 416 more PASSED lines pasted straight into context (~10,500 tokens re-read every turn) ...
- FAILED tests/test_sync.py::test_cursor_resume - KeyError: 'cursor_epoch_914'
- ========================= 2 failed, 418 passed in 14.82s =======================
+ ============================= test session starts ==============================
+ collected 420 items
+ ... [396 lines omitted (L12–L407) of 428 total lines, 42.0 KB] ...
+ Error/failure lines in omitted section:
+   L188: FAILED tests/test_sync.py::test_cursor_resume
+   L189: Traceback (most recent call last):
+   L190: File "apps/core/sync/cursor.py", line 314, in advance_cursor
+   L191: KeyError: 'cursor_epoch_914'
+   L299: FAILED tests/test_webhooks.py::test_dedup_window - ValueError: duplicate event_id ev_7781
+ ========================= 2 failed, 418 passed in 14.82s =======================
+ Exit code: 1
+ [Full shell output saved to ~/.local/share/opencode/tool-output/lean_shell_a1b2c3.txt]

@@ execute: API response (35 KB JSON, 120 items) -> 0.8 KB in context (-98%) @@
- {"total":120,"items":[{"idx":0,"name":"service-0","region":"us","notes":"..."}, ... 35 KB raw JSON ...]}
+ [execute JSON output condensed: 35.2 KB -> saved to .../lean_execute_d4e5f6.json]
+ Shape:
+ {
+   "total": 120,
+   "items": Array(120) [
+     { "idx": 0, "name": "service-0", "region": "us", "secretCode": "STD-1000", "notes": string(220c) },
+     ... (119 more)
+   ]
+ }
+ -> When the agent needs item #73: inspect_output(path, jsonPath="items[73].{secretCode,region}")
+    { "secretCode": "ORBIT-9482", "region": "eu" }   # 50 bytes
```

## What it does

- **`webfetch`:** Pages up to 8 KB return as-is. Larger pages are saved to disk and answered directly by a fast, cheap model from your connected providers (Flash-Lite, GPT Luna, Haiku, etc.).
- **`shell` and `execute`:** Outputs up to 12 KB pass through untouched. Larger outputs spill to disk and return a tailored preview:
  - **Logs & tests:** head, tail, middle error/traceback lines with line numbers, and the exit code.
  - **Unified `git diff`:** head, tail, and a file list of omitted hunks.
  - **JSON:** top-level shape, array lengths, and sample fields.
- **`grep`:** Narrow searches return full matching lines immediately. Broad searches collapse to matching files with hit counts (full results saved to disk), and long lines are trimmed around the match.
- **`websearch`:** Keeps every title, URL, and lead excerpt under 6 KB, saving full snippets to disk.
- **`inspect_output`:** Lets the agent search saved spill files by regex, slice line ranges, query JSON (`items[0..10].{id,title}`), or ask a quick question over the file. Confined to OpenCode's spill directories.

File reads (`read`) are left alone by default.

## Benchmarks

Shrinking outputs trades an occasional extra `inspect_output` call for a much smaller context window. To test that tradeoff, we ran 8 tasks with the plugin off vs. on across three models: a small bug fix (regression check), a failing 42 KB `pytest` traceback, an 8-file `git diff`, a trace ID buried in a 45 KB log, broad + literal `grep`, a 38 KB JSON payload, a 70 KB docs fetch, and live web search.

| Model | Passed | Tool output | Cost / reads | Extra steps (8 tasks) | Prompt cache |
| --- | --- | --- | --- | --- | --- |
| Gemini 4 Neon (`medium`) | 8/8 *(base 7/8)* | **-89%** | **-18%** cost | +1 | Preserved |
| GPT-6.2 Sol (`medium`) | 8/8 *(base 8/8)* | **-88%** | **-15%** cost | +3 | 99% hit |
| Claude Sonnet 5.5 (`claude-agent`) | 8/8 *(base 8/8)* | **-92%** | **-7%** cache reads | +1 | 100% hit |

On the small bug-fix task, the plugin added zero extra steps and under 0.3¢. Because these benchmarks are only 1–2 turns long, savings grow substantially in real 20–50 turn sessions where a 50 KB dump would otherwise be re-read dozens of times. Replaying 4,300+ real tool calls from past OpenCode sessions produced zero errors at under 1 ms per call.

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
