/**
 * Historical stress-replay & latency benchmark for `lean-tools`.
 *
 * Replays every real completed `shell`, `execute`, `websearch`, and `grep`
 * output in ~/.local/share/opencode/opencode.db (read-only) through the actual
 * `lean-tools` formatting functions to verify:
 *   - 0 exceptions across thousands of real-world tool outputs
 *   - Sub-millisecond hook overhead (p50 / p95 / p99 / max ms)
 *   - Exact trigger rates and byte / persistence-weighted savings
 *   - Invariant: compacted output is never larger than original output
 *
 * Usage:
 *   node lean-tools/eval-replay.ts
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import {
  buildSmartSpillPreview,
  collapseRepeatedLogLines,
  compactWebSearchOutput,
  formatGrepOutput,
  parseGrepMatches,
  resolveOptions,
  stripTerminalNoise,
  utf8Bytes,
} from "../src/index.ts";

function pct(vals: number[], p: number): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const idx = Math.min(
    s.length - 1,
    Math.max(0, Math.round((p / 100) * (s.length - 1))),
  );
  return s[idx];
}

function main() {
  const dbPath = join(homedir(), ".local", "share", "opencode", "opencode.db");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const opts = resolveOptions();

  // Compute remaining turns until next compaction or end of session
  const msgRows = db
    .prepare(
      "SELECT session_id, id, type FROM session_message WHERE type IN ('assistant', 'compaction') ORDER BY session_id, seq",
    )
    .all() as Array<{ session_id: string; id: string; type: string }>;

  const bySession = new Map<string, Array<{ id: string; type: string }>>();
  for (const r of msgRows) {
    let arr = bySession.get(r.session_id);
    if (!arr) {
      arr = [];
      bySession.set(r.session_id, arr);
    }
    arr.push({ id: r.id, type: r.type });
  }
  const remTurns = new Map<string, number>();
  for (const [sid, list] of bySession) {
    const segs: string[][] = [];
    let cur: string[] = [];
    for (const item of list) {
      if (item.type === "compaction") {
        if (cur.length > 0) segs.push(cur);
        cur = [];
      } else {
        cur.push(item.id);
      }
    }
    if (cur.length > 0) segs.push(cur);
    for (const seg of segs) {
      for (let i = 0; i < seg.length; i += 1) {
        remTurns.set(`${sid}:${seg[i]}`, seg.length - i);
      }
    }
  }

  const partRows = db
    .prepare(
      "SELECT session_id, message_id, data FROM session_part WHERE type='tool'",
    )
    .all() as Array<{ session_id: string; message_id: string; data: string }>;

  db.close();

  const stats: Record<
    string,
    {
      calls: number;
      triggered: number;
      origBytes: number;
      newBytes: number;
      origWt: number;
      newWt: number;
      grewCount: number;
      errors: number;
      latenciesMs: number[];
    }
  > = {};

  const getStat = (k: string) => {
    if (!stats[k]) {
      stats[k] = {
        calls: 0,
        triggered: 0,
        origBytes: 0,
        newBytes: 0,
        origWt: 0,
        newWt: 0,
        grewCount: 0,
        errors: 0,
        latenciesMs: [],
      };
    }
    return stats[k];
  };

  let allTextOrig = 0;
  let allTextNew = 0;
  let allWtOrig = 0;
  let allWtNew = 0;

  for (const row of partRows) {
    let d: any;
    try {
      d = JSON.parse(row.data);
    } catch {
      continue;
    }
    const st = d?.state;
    if (!st || st.status !== "completed") continue;
    const name = String(d.name || "unknown");
    const content = st.content;
    let rawText = "";
    let hasMedia = false;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const c of content) {
        if (c && c.type === "text" && typeof c.text === "string")
          parts.push(c.text);
        else hasMedia = true;
      }
      rawText = parts.join("\n");
    } else if (typeof content === "string") {
      rawText = content;
    }

    const origB = utf8Bytes(rawText);
    const rt = remTurns.get(`${row.session_id}:${row.message_id}`) ?? 1;
    allTextOrig += origB;
    allWtOrig += origB * rt;

    if (
      hasMedia ||
      (name !== "shell" &&
        name !== "execute" &&
        name !== "websearch" &&
        name !== "grep")
    ) {
      allTextNew += origB;
      allWtNew += origB * rt;
      continue;
    }

    const bucket = getStat(name);
    bucket.calls += 1;
    bucket.origBytes += origB;
    bucket.origWt += origB * rt;

    const t0 = performance.now();
    let outText = rawText;
    let triggered = false;
    try {
      let clean = stripTerminalNoise(rawText);
      if (name === "shell") {
        const trimmed = clean.trim();
        const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[");
        if (!looksJson) {
          clean = collapseRepeatedLogLines(clean);
        }
      }
      const cleanB = utf8Bytes(clean);
      if (name === "websearch") {
        if (cleanB > opts.websearchMaxBytes) {
          triggered = true;
          outText = compactWebSearchOutput(
            clean,
            "/tmp/spill/lean_ws.txt",
            opts.websearchMaxBytes,
          );
        } else {
          outText = clean;
        }
      } else if (name === "shell" || name === "execute") {
        const thresh =
          name === "shell" ? opts.shellMaxBytes : opts.executeMaxBytes;
        if (cleanB > thresh) {
          triggered = true;
          outText = buildSmartSpillPreview(clean, {
            tool: name,
            spillPath: `/tmp/spill/lean_${name}.txt`,
            headBytes: opts.previewHeadBytes,
            tailBytes: opts.previewTailBytes,
            errorBytes: opts.previewErrorBytes,
            exitCode:
              typeof st.metadata?.exit === "number"
                ? st.metadata.exit
                : undefined,
          });
        } else {
          outText = clean;
        }
      } else if (name === "grep") {
        const matches = parseGrepMatches({
          content: [{ type: "text", text: rawText }],
        });
        if (matches.length > 0) {
          const inp = st.input || {};
          const res = formatGrepOutput({
            matches,
            pattern: String(inp.pattern || ""),
            literal: Boolean(inp.literal),
            caseSensitive: inp.caseSensitive !== false,
            outputMode: "auto",
            offset: 0,
            limit: 100,
            maxLineChars: opts.grepMaxLineChars,
            autoMaxMatches: opts.grepAutoMaxMatches,
            autoMaxBytes: opts.grepAutoMaxBytes,
            spillFn: () => "/tmp/spill/lean_grep.txt",
          });
          outText = res.text;
          triggered = res.spilled;
        }
      }
    } catch (err) {
      bucket.errors += 1;
      console.error(`ERROR on ${name} (${origB}B):`, err);
    }
    const elapsed = performance.now() - t0;
    bucket.latenciesMs.push(elapsed);

    const newB = utf8Bytes(outText);
    if (triggered) bucket.triggered += 1;
    if (newB > origB) bucket.grewCount += 1;
    bucket.newBytes += newB;
    bucket.newWt += newB * rt;
    allTextNew += newB;
    allWtNew += newB * rt;
  }

  console.log(
    "=== HISTORICAL STRESS REPLAY (actual lean-tools code on opencode.db) ===",
  );
  console.log(
    `${"Tool".padEnd(12)} ${"Calls".padStart(6)} ${"Trig".padStart(6)} ${"Trig%".padStart(6)} ${"OrigMB".padStart(7)} ${"NewMB".padStart(7)} ${"Saved%".padStart(7)} ${"WtSave%".padStart(8)} ${"p50ms".padStart(7)} ${"p99ms".padStart(7)} ${"MaxMs".padStart(7)} ${"Grew".padStart(5)} ${"Err".padStart(4)}`,
  );
  for (const name of ["shell", "execute", "websearch", "grep"]) {
    const s = stats[name];
    if (!s) continue;
    const rawSavedPct =
      s.origBytes > 0 ? (100 * (s.origBytes - s.newBytes)) / s.origBytes : 0;
    const wtSavedPct =
      s.origWt > 0 ? (100 * (s.origWt - s.newWt)) / s.origWt : 0;
    console.log(
      `${name.padEnd(12)} ${String(s.calls).padStart(6)} ${String(s.triggered).padStart(6)} ${`${((100 * s.triggered) / Math.max(1, s.calls)).toFixed(1)}%`.padStart(6)} ${(s.origBytes / 1e6).toFixed(2).padStart(7)} ${(s.newBytes / 1e6).toFixed(2).padStart(7)} ${`-${rawSavedPct.toFixed(1)}%`.padStart(7)} ${`-${wtSavedPct.toFixed(1)}%`.padStart(8)} ${pct(s.latenciesMs, 50).toFixed(2).padStart(7)} ${pct(s.latenciesMs, 99).toFixed(2).padStart(7)} ${Math.max(
        ...s.latenciesMs,
        0,
      )
        .toFixed(2)
        .padStart(
          7,
        )} ${String(s.grewCount).padStart(5)} ${String(s.errors).padStart(4)}`,
    );
  }
  const totRawSaved =
    ((allTextOrig - allTextNew) / Math.max(1, allTextOrig)) * 100;
  const totWtSaved = ((allWtOrig - allWtNew) / Math.max(1, allWtOrig)) * 100;
  console.log(
    `\nAll text tools combined (excluding webfetch LLM extraction): raw ${(allTextOrig / 1e6).toFixed(2)}MB -> ${(allTextNew / 1e6).toFixed(2)}MB (-${totRawSaved.toFixed(1)}%) | weighted -${totWtSaved.toFixed(1)}%`,
  );
}

main();
