import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import leanToolsPlugin, {
  buildJsonArrayIndexPreview,
  buildJsonShapeSummary,
  buildSmartSpillPreview,
  collapseRepeatedLogLines,
  compactWebSearchOutput,
  extractExistingSpillPath,
  formatGrepOutput,
  isAllowedSpillPath,
  queryJsonPath,
  readBoundedFileHeadTail,
  resolveOptions,
  searchSpillContent,
  selectExtractorModels,
  sliceSpillContent,
  streamSearchSpillFile,
  streamSliceSpillFile,
  stripTerminalNoise,
  truncateLineCentered,
} from "./index.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "lean-tools-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("lean-tools pure formatters", () => {
  it("strips ANSI escapes and collapses carriage-return progress bars while keeping CRLF lines", () => {
    const raw =
      "\x1b[32mPASS\x1b[0m suite\r\nDownloading 10%\rDownloading 50%\rDownloaded 100%\n\n\n\n\nDone\x1b]0;title\x07";
    const clean = stripTerminalNoise(raw);
    assert.equal(clean, "PASS suite\nDownloaded 100%\n\n\nDone");
  });

  it("centers truncated long lines around the matched token", () => {
    const longLine = `${"a".repeat(300)}NEEDLE_TOKEN${"b".repeat(300)}`;
    const truncated = truncateLineCentered(longLine, 80, /NEEDLE_TOKEN/);
    assert.ok(truncated.length <= 80, `length=${truncated.length}`);
    assert.ok(truncated.includes("NEEDLE_TOKEN"));
    assert.ok(truncated.startsWith("..."));
    assert.ok(truncated.endsWith("..."));
  });

  it("queries JSON paths with slices, negative indices, wildcards, and nested projections", () => {
    const data = {
      total: 4,
      items: [
        { id: 1, title: "Alpha", author: { name: "Ada" } },
        { id: 2, title: "Beta", author: { name: "Grace" } },
        { id: 3, title: "Gamma", author: { name: "Linus" } },
        { id: 4, title: "Delta", author: { name: "Ken" } },
      ],
    };
    const shape = buildJsonShapeSummary(data);
    assert.ok(shape.includes("Array(4)"));
    assert.ok(shape.includes('"author"'));

    assert.deepEqual(queryJsonPath(data, "items[0..2].{id,author.name}"), [
      { id: 1, "author.name": "Ada" },
      { id: 2, "author.name": "Grace" },
    ]);
    assert.deepEqual(queryJsonPath(data, "items[-1].title"), "Delta");
    assert.deepEqual(queryJsonPath(data, "items[].id"), [1, 2, 3, 4]);
    assert.equal(typeof queryJsonPath(data, "keys"), "string");
  });

  it("supports aliased multi-path projections, nested braces, object wildcards, and array filters in jsonPath", () => {
    const batched = {
      total: 4,
      projM: { value: { projects: [{ id: "P-1", name: "Teams Bot" }] } },
      projT: { value: { projects: [{ id: "P-2", name: "Teams Sync" }] } },
      items: [
        { id: 1, name: "svc-alpha", region: "us", active: true, score: 10 },
        { id: 2, name: "svc-teams", region: "eu", active: false, score: 85 },
        { id: 3, name: "svc-gamma", region: "eu", active: true, score: 42 },
        { id: 4, name: "svc-delta", region: "us", active: true, score: 90 },
      ],
      answers: {
        q1: { value: { answer: "Yes" } },
        q2: { value: { answer: "No" } },
      },
    };

    // Aliased multi-path object construction (real Code Mode Promise.all shape)
    assert.deepEqual(
      queryJsonPath(
        batched,
        "{projM: projM.value.projects[].{id, name}, projT: projT.value.projects[].{id, name}, total}",
      ),
      {
        projM: [{ id: "P-1", name: "Teams Bot" }],
        projT: [{ id: "P-2", name: "Teams Sync" }],
        total: 4,
      },
    );

    // Object wildcard mapping across keys
    assert.deepEqual(queryJsonPath(batched, "answers.*.value.answer"), {
      q1: "Yes",
      q2: "No",
    });

    // Array filter predicates: ==, !=, ~=, >, truthy/negated, JSONPath @. syntax
    assert.deepEqual(
      queryJsonPath(batched, 'items[?region=="eu"].{id,name}'),
      [
        { id: 2, name: "svc-teams" },
        { id: 3, name: "svc-gamma" },
      ],
    );
    assert.deepEqual(
      queryJsonPath(batched, 'items[?(@.name~="TEAMS")].id'),
      [2],
    );
    assert.deepEqual(
      queryJsonPath(batched, "items[?score>=80].id"),
      [2, 4],
    );
    assert.deepEqual(
      queryJsonPath(batched, "items[?!active].name"),
      ["svc-teams"],
    );

    // Malformed projections throw instead of silently returning {}
    assert.throws(() => queryJsonPath(batched, "{}"), /Empty projection/);
    assert.throws(() => queryJsonPath(batched, "{a: }"), /Invalid aliased/);
  });

  it("includes identifier-aware array index previews when spilling large JSON object arrays", () => {
    const searchPayload = {
      items: Array.from({ length: 30 }, (_, i) => ({
        path: `tools.browser.action_${i}`,
        description: "Detailed tool description ".repeat(10),
        signature: "tools.browser.action(args: any): Promise<void> ".repeat(12),
      })),
      remaining: 14,
    };
    const idx = buildJsonArrayIndexPreview(searchPayload);
    assert.ok(idx);
    assert.equal(idx.label, "items");
    assert.equal(idx.total, 30);
    assert.ok(idx.text.includes("[0] tools.browser.action_0"));
    assert.ok(idx.text.includes("[24] tools.browser.action_24"));
    assert.ok(idx.text.includes("+5 more"));

    const preview = buildSmartSpillPreview(JSON.stringify(searchPayload), {
      tool: "execute",
      spillPath: "/tmp/tool-output/lean_execute_abc.json",
      headBytes: 1_200,
      tailBytes: 2_000,
      errorBytes: 0,
    });
    assert.ok(preview.includes("Items (items, 30 total):"));
    assert.ok(preview.includes("[10] tools.browser.action_10"));
    assert.ok(preview.length < JSON.stringify(searchPayload).length / 4);
  });

  it("summarizes NDJSON/JSONL logs with schema and middle error records", () => {
    const lines = Array.from({ length: 80 }, (_, i) =>
      JSON.stringify({
        ts: `2026-12-08T00:00:${String(i).padStart(2, "0")}Z`,
        level: i === 42 ? "error" : "info",
        service: "ingest",
        msg: i === 42 ? "cursor reset failed on shard 7" : `processed batch ${i} ${"x".repeat(80)}`,
      }),
    );
    const preview = buildSmartSpillPreview(lines.join("\n"), {
      tool: "shell",
      spillPath: "/tmp/tool-output/lean_shell_nd.jsonl",
      headBytes: 1_000,
      tailBytes: 1_000,
      errorBytes: 600,
    });
    assert.ok(preview.includes("NDJSON output condensed"));
    assert.ok(preview.includes("80 JSON records"));
    assert.ok(preview.includes("L43:"));
    assert.ok(preview.includes("cursor reset failed on shard 7"));
  });

  it("collapses long consecutive runs of identical noisy shell lines while preserving counts", () => {
    const raw = [
      "start",
      ...Array(10).fill("npm warn deprecated pkg@1.0.0: use v2 instead"),
      "done",
    ].join("\n");
    const collapsed = collapseRepeatedLogLines(raw);
    assert.ok(collapsed.includes("npm warn deprecated pkg@1.0.0: use v2 instead"));
    assert.ok(collapsed.includes("exact line repeated 9 more times"));
    // Short runs (<6) or short structural tokens stay untouched
    const shortRun = ["a".repeat(20), "a".repeat(20), "a".repeat(20)].join("\n");
    assert.equal(collapseRepeatedLogLines(shortRun), shortRun);
  });

  it("finds multiple non-overlapping hits on a minified single-line file and reports slice byte-cap hints", () => {
    const minified = `${"a".repeat(1200)}NEEDLE_ONE${"b".repeat(1500)}NEEDLE_TWO${"c".repeat(1200)}`;
    const res = searchSpillContent(minified, { pattern: "NEEDLE_(?:ONE|TWO)" });
    assert.ok(res.includes("NEEDLE_ONE"));
    assert.ok(res.includes("NEEDLE_TWO"));
    assert.ok(res.includes("@char "));

    const bigLines = Array.from({ length: 120 }, (_, i) => `row ${i + 1}: ${"z".repeat(180)}`).join("\n");
    const sliced = sliceSpillContent(bigLines, { offset: 1, limit: 100, maxBytes: 2_000 });
    assert.ok(sliced.includes("stopped at"));
    assert.ok(sliced.includes("use pattern/question"));

    // Local telemetry log is opt-in (false by default; true uses default path)
    assert.equal(resolveOptions().logPath, false);
    assert.equal(resolveOptions({ logPath: false }).logPath, false);
    assert.ok(String(resolveOptions({ logPath: true }).logPath).endsWith("lean-tools.jsonl"));
    assert.equal(resolveOptions({ logPath: "/tmp/custom.jsonl" }).logPath, "/tmp/custom.jsonl");
  });

  it("builds head + middle error highlights + tail spill previews for text logs", () => {
    const lines: string[] = [];
    for (let i = 1; i <= 400; i += 1) {
      if (i === 180) {
        lines.push("FAILED tests/test_auth.py::test_token_refresh - AssertionError: expected 200");
      } else if (i === 240) {
        lines.push("ERROR: connection pool exhausted on shard 3");
      } else {
        lines.push(`line ${i}: ${"x".repeat(60)}`);
      }
    }
    const text = lines.join("\n");
    const preview = buildSmartSpillPreview(text, {
      tool: "shell",
      spillPath: "/tmp/tool-output/lean_shell_abc.txt",
      headBytes: 600,
      tailBytes: 800,
      errorBytes: 500,
    });
    assert.ok(preview.includes("line 1:"));
    assert.ok(preview.includes("L180: FAILED tests/test_auth.py"));
    assert.ok(preview.includes("L240: ERROR: connection pool exhausted"));
    assert.ok(preview.includes("line 400:"));
    assert.ok(preview.includes("lean_shell_abc.txt"));
    assert.ok(preview.length < text.length / 5);
  });

  it("builds structural JSON previews when spilling large JSON blobs", () => {
    const bigJson = JSON.stringify({
      count: 100,
      records: Array.from({ length: 100 }, (_, i) => ({
        id: `rec_${i}`,
        status: "ok",
        payload: "z".repeat(200),
      })),
    });
    const preview = buildSmartSpillPreview(bigJson, {
      tool: "execute",
      spillPath: "/tmp/tool-output/lean_execute_abc.json",
      headBytes: 1200,
      tailBytes: 2000,
      errorBytes: 800,
    });
    assert.ok(preview.includes("JSON output condensed"));
    assert.ok(preview.includes("Array(100)"));
    assert.ok(preview.includes('jsonPath="..."'));
    assert.ok(preview.length < 2500);
  });

  it("compacts large websearch outputs while preserving every result heading and URL", () => {
    const sections = Array.from({ length: 8 }, (_, i) => {
      return `## [Result ${i + 1}](https://example.com/r${i + 1})\nPublished: 2026-12-0${i + 1}\n\n${`Detailed paragraph for result ${i + 1}. `.repeat(90)}`;
    });
    const raw = sections.join("\n\n");
    assert.ok(raw.length > 20_000);
    const compact = compactWebSearchOutput(raw, "/tmp/lean_websearch_1.txt", 4_500);
    assert.ok(compact.length <= 5_200, `compact=${compact.length}`);
    for (let i = 1; i <= 8; i += 1) {
      assert.ok(
        compact.includes(`## [Result ${i}](https://example.com/r${i})`),
        `missing heading ${i}`,
      );
    }
    assert.ok(compact.includes("lean_websearch_1.txt"));
  });

  it("uses adaptive grep: inline for small searches, file summary + spill for broad ones", () => {
    const smallMatches = [
      { path: "/repo/src/a.ts", line: 10, text: "export const target = 1;" },
      { path: "/repo/src/b.ts", line: 22, text: "return target + 1;" },
    ];
    const small = formatGrepOutput({
      matches: smallMatches,
      pattern: "target",
      outputMode: "auto",
      offset: 0,
      limit: 100,
      maxLineChars: 240,
      autoMaxMatches: 20,
      autoMaxBytes: 4096,
      baseDir: "/repo",
    });
    assert.equal(small.effectiveMode, "auto->content");
    assert.equal(small.spilled, false);
    assert.ok(small.text.includes("src/a.ts:"));
    assert.ok(small.text.includes("L10: export const target = 1;"));

    const broadMatches = Array.from({ length: 45 }, (_, i) => ({
      path: `/repo/src/file_${i % 5}.ts`,
      line: i + 1,
      text: `const value_${i} = target + ${"x".repeat(120)};`,
    }));
    let spilledText = "";
    const broad = formatGrepOutput({
      matches: broadMatches,
      pattern: "target",
      outputMode: "auto",
      offset: 0,
      limit: 100,
      maxLineChars: 240,
      autoMaxMatches: 20,
      autoMaxBytes: 4096,
      baseDir: "/repo",
      spillFn: (t) => {
        spilledText = t;
        return "/tmp/lean_grep_1.txt";
      },
    });
    assert.equal(broad.effectiveMode, "auto->files_summary");
    assert.equal(broad.spilled, true);
    assert.ok(broad.text.includes("src/file_0.ts (9)"));
    assert.ok(broad.text.includes("lean_grep_1.txt"));
    assert.ok(broad.text.length < spilledText.length / 4);
  });

  it("enforces spill-dir containment and blocks symlink escapes", () => {
    const spillDir = makeTempDir("lean-spill-");
    const outsideDir = makeTempDir("lean-outside-");
    const insideFile = join(spillDir, "lean_shell_ok.txt");
    const outsideFile = join(outsideDir, "secret.txt");
    const escapedLink = join(spillDir, "lean_escape.txt");
    writeFileSync(insideFile, "ok\n");
    writeFileSync(outsideFile, "secret\n");
    symlinkSync(outsideFile, escapedLink);

    assert.ok(isAllowedSpillPath(insideFile, [spillDir]));
    assert.ok(isAllowedSpillPath("lean_shell_ok.txt", [spillDir]));
    assert.equal(isAllowedSpillPath(outsideFile, [spillDir]), undefined);
    assert.equal(isAllowedSpillPath(escapedLink, [spillDir]), undefined);
    assert.equal(isAllowedSpillPath("../secret.txt", [spillDir]), undefined);
  });

  it("searches and slices spill content accurately", () => {
    const content = Array.from({ length: 50 }, (_, i) =>
      i === 24 ? "CRITICAL_MARKER: found here" : `row ${i + 1}`,
    ).join("\n");
    const found = searchSpillContent(content, {
      pattern: "CRITICAL_MARKER",
      contextLines: 1,
    });
    assert.ok(found.includes("  L24: row 24"));
    assert.ok(found.includes("> L25: CRITICAL_MARKER: found here"));
    assert.ok(found.includes("  L26: row 26"));

    const sliced = sliceSpillContent(content, { offset: 48, limit: 10 });
    assert.ok(sliced.includes("[Lines L48–L50 of 50"));
    assert.ok(sliced.includes("L50: row 50"));
  });

  it("detects and reuses OpenCode's existing spill path from footers and shell logPath", () => {
    const parent = makeTempDir("oc-parent-");
    const toolOutputDir = join(parent, "tool-output");
    const shellDir = join(parent, "opencode", "shell", "abc123");
    mkdirSync(toolOutputDir, { recursive: true });
    mkdirSync(shellDir, { recursive: true });
    const realSpill = join(toolOutputDir, "tool_xyz999");
    const shellSpill = join(shellDir, "sh_001.out");
    writeFileSync(realSpill, "full untruncated content\n");
    writeFileSync(shellSpill, "full shell log\n");
    const footer = `[showing lines 501-1000 of 1000; full output saved to ${realSpill}]`;
    assert.equal(extractExistingSpillPath(footer), realSpill);
    assert.equal(
      extractExistingSpillPath(
        `${"head line\n".repeat(200)}[lines 201-500 of 700 cut (29 KB); full output saved to ${shellSpill}]\n${"tail line\n".repeat(200)}`,
      ),
      shellSpill,
    );
    assert.equal(
      extractExistingSpillPath("truncated", { output: { logPath: shellSpill } }),
      shellSpill,
    );
    assert.equal(extractExistingSpillPath("nothing here"), undefined);
  });

  it("auto-discovers fast cheap extractor models across providers and skips claude-agent / non-chat", () => {
    // OpenAI-only catalog
    const openaiOnly = selectExtractorModels([
      { providerID: "claude-agent", id: "haiku", type: "chat", status: "active" },
      { providerID: "openai", id: "gpt-6.2-astra", type: "chat", status: "active", cost: [{ input: 8 }] },
      { providerID: "openai", id: "gpt-6-luna", type: "chat", status: "active", variants: ["none", "low"], cost: [{ input: 0.1 }] },
      { providerID: "openai", id: "gpt-5.4-nano", type: "chat", status: "active", cost: [{ input: 0.2 }] },
      { providerID: "openai", id: "gpt-image-2", type: "image", status: "active" },
    ]);
    assert.deepEqual(openaiOnly[0], { providerID: "openai", id: "gpt-6-luna", variant: "none" });
    assert.deepEqual(openaiOnly[1], { providerID: "openai", id: "gpt-5.4-nano" });

    // Anthropic-only catalog
    const anthropicOnly = selectExtractorModels([
      { providerID: "anthropic", id: "claude-opus-5-5", type: "chat", status: "active", cost: [{ input: 4 }] },
      { providerID: "anthropic", id: "claude-haiku-5-5", type: "chat", status: "active", cost: [{ input: 0.8 }] },
    ]);
    assert.deepEqual(anthropicOnly[0], { providerID: "anthropic", id: "claude-haiku-5-5" });

    // Bedrock fuzzy Haiku match
    const bedrockOnly = selectExtractorModels([
      { providerID: "amazon-bedrock", id: "us.anthropic.claude-opus-5-5", type: "chat", status: "active", cost: [{ input: 4 }] },
      { providerID: "amazon-bedrock", id: "us.anthropic.claude-haiku-5-5", type: "chat", status: "active", cost: [{ input: 0.8 }] },
    ]);
    assert.deepEqual(bedrockOnly[0], { providerID: "amazon-bedrock", id: "us.anthropic.claude-haiku-5-5" });

    // Explicit override always wins first slot
    const explicit = selectExtractorModels(
      [{ providerID: "google", id: "gemini-3.5-flash-lite", type: "chat", status: "active" }],
      { providerID: "azure", id: "gpt-6-luna", variant: "none" },
    );
    assert.deepEqual(explicit[0], { providerID: "azure", id: "gpt-6-luna", variant: "none" });
    assert.deepEqual(explicit[1], { providerID: "google", id: "gemini-3.5-flash-lite" });
  });

  it("captures multi-line Python tracebacks, preserves non-zero exit codes, and indexes omitted git diffs", () => {
    const tbLines = Array.from({ length: 300 }, (_, i) => `ok line ${i + 1} ${"p".repeat(50)}`);
    tbLines[140] = "Traceback (most recent call last):";
    tbLines[141] = '  File "apps/core/auth.py", line 88, in verify_token';
    tbLines[142] = "KeyError: 'tenant_id'";
    const tbPreview = buildSmartSpillPreview(tbLines.join("\n"), {
      tool: "shell",
      spillPath: "/tmp/tool-output/lean_shell_tb.txt",
      headBytes: 500,
      tailBytes: 600,
      errorBytes: 600,
      exitCode: 1,
    });
    assert.ok(tbPreview.includes("L141: Traceback (most recent call last):"));
    assert.ok(tbPreview.includes('L142: File "apps/core/auth.py", line 88'));
    assert.ok(tbPreview.includes("L143: KeyError: 'tenant_id'"));
    assert.ok(tbPreview.includes("Exit code: 1"));

    // Unified git diff with multiple files in omitted middle
    const diffChunks: string[] = [];
    for (let f = 1; f <= 8; f += 1) {
      diffChunks.push(`diff --git a/src/mod_${f}.ts b/src/mod_${f}.ts`);
      diffChunks.push(`--- a/src/mod_${f}.ts`);
      diffChunks.push(`+++ b/src/mod_${f}.ts`);
      diffChunks.push(`@@ -1,4 +1,4 @@`);
      for (let l = 0; l < 40; l += 1) {
        diffChunks.push(`+const changed_${f}_${l} = "${"v".repeat(50)}";`);
      }
    }
    const diffPreview = buildSmartSpillPreview(diffChunks.join("\n"), {
      tool: "shell",
      spillPath: "/tmp/tool-output/lean_shell_diff.txt",
      headBytes: 500,
      tailBytes: 500,
      errorBytes: 500,
    });
    assert.ok(diffPreview.includes("files in omitted diff:"));
    assert.ok(diffPreview.includes("src/mod_4.ts (1 hunk)"));
  });

  it("water-fills websearch budget so rich summaries stay intact alongside bare link stubs", () => {
    const richSummary =
      "## [Summary of all results below, written by Claude](https://example.com/a)\n\n" +
      "Key insight: OpenCode V2 plugins use ctx.tool.transform and execute.after hooks. ".repeat(30);
    const bareStubs = Array.from(
      { length: 8 },
      (_, i) => `## [Link ${i + 1}](https://example.com/link-${i + 1})`,
    );
    const raw = [richSummary, ...bareStubs, "## [Big page](https://example.com/big)\n\n" + "filler ".repeat(1500)].join("\n\n");
    const compact = compactWebSearchOutput(raw, "/tmp/lean_ws.txt", 4_500);
    // Rich summary (~2.4KB) should retain far more than naive budget/10 (~400B)
    const firstBlock = compact.split("\n\n## [Link 1]")[0];
    assert.ok(firstBlock.length > 1_200, `summary got over-chopped: ${firstBlock.length}`);
    for (let i = 1; i <= 8; i += 1) {
      assert.ok(compact.includes(`https://example.com/link-${i}`));
    }
  });

  it("marks grep output explicitly when underlying ripgrep hit its fetch cap", () => {
    const matches = Array.from({ length: 5 }, (_, i) => ({
      path: `/repo/src/f${i}.ts`,
      line: 10,
      text: "const x = 1;",
    }));
    const res = formatGrepOutput({
      matches,
      pattern: "x",
      outputMode: "auto",
      offset: 0,
      limit: 100,
      maxLineChars: 240,
      autoMaxMatches: 20,
      autoMaxBytes: 4096,
      sourceTruncated: true,
      baseDir: "/repo",
    });
    assert.ok(res.text.includes("capped — more matches exist"));
    assert.equal(res.effectiveMode, "auto->files_summary");
  });

  it("streams slice, search, and head/tail safely for oversized spill files", () => {
    const dir = makeTempDir("lean-giant-");
    const f = join(dir, "lean_shell_big.txt");
    const lines = Array.from({ length: 5000 }, (_, i) =>
      i === 3456 ? "NEEDLE_AT_3457: target=found" : `row_${i + 1} ${"x".repeat(80)}`,
    );
    writeFileSync(f, lines.join("\n") + "\n");
    const sz = readFileSync(f).length;

    const sliced = streamSliceSpillFile(f, sz, { offset: 3456, limit: 3 });
    assert.ok(sliced.includes("L3457: NEEDLE_AT_3457: target=found"));

    const found = streamSearchSpillFile(f, sz, { pattern: "NEEDLE_AT_3457" });
    assert.ok(found.includes("> L3457: NEEDLE_AT_3457: target=found"));

    const ht = readBoundedFileHeadTail(f, sz, 1000);
    assert.ok(ht.includes("row_1 "));
    assert.ok(ht.includes("omitted from giant file"));
    assert.ok(ht.includes("row_5000 "));
  });
});

describe("lean-tools plugin integration", () => {
  it("wires grep, webfetch, inspect_output, shell spill, and followup telemetry end-to-end", async () => {
    const spillDir = makeTempDir("lean-int-spill-");
    const logPath = join(makeTempDir("lean-int-log-"), "lean-tools.jsonl");

    const tools = new Map<string, any>();
    const hooks: Record<string, Array<(e: any) => any>> = {
      "execute.before": [],
      "execute.after": [],
    };

    // Seed built-in mock tools
    tools.set("shell", {
      id: "shell",
      name: "shell",
      description: "Run shell commands.",
      input: {},
      execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    });
    tools.set("grep", {
      id: "grep",
      name: "grep",
      description: "Grep files.",
      options: { codemode: false },
      input: {},
      execute: async () => ({
        output: Array.from({ length: 30 }, (_, i) => ({
          entry: { path: `src/mod_${i % 3}.ts` },
          line: i + 1,
          text: `export const fn_${i} = () => "needle";`,
        })),
        content: [{ type: "text", text: "Found 30 matches\n..." }],
        metadata: { matches: 30, truncated: false },
      }),
    });
    tools.set("webfetch", {
      id: "webfetch",
      name: "webfetch",
      description: "Fetch URL.",
      options: { codemode: false },
      input: {},
      execute: async (inp: any) => {
        const bigMd = `# Docs for ${inp.url}\n\n` + "Detailed API line with rate_limit=42.\n".repeat(400);
        return {
          // Simulate OpenCode webfetch where output.output is markdown and content is raw HTML!
          output: { contentType: "text/html", output: bigMd },
          content: `<html><body>${bigMd}</body></html>`,
          metadata: {},
        };
      },
    });

    const extractorCalls: Array<{ model: any; prompt: string }> = [];
    const mockCtx: any = {
      location: { directory: "/workspace" },
      options: {
        spillDir,
        logPath,
        shellMaxBytes: 1_000,
        webfetchRawMaxBytes: 1_000,
        previewHeadBytes: 250,
        previewTailBytes: 300,
        previewErrorBytes: 200,
      },
      tool: {
        transform: async (cb: any) => {
          const editor = {
            list: () => [...tools.values()],
            get: (id: string) => tools.get(id),
            add: (t: any) => tools.set(t.name, { ...t, id: t.name }),
            update: (id: string, fn: any) => {
              const cur = tools.get(id);
              if (cur) fn(cur);
            },
          };
          cb(editor);
          return { dispose: async () => {} };
        },
        hook: async (name: string, cb: any) => {
          hooks[name].push(cb);
          return { dispose: async () => {} };
        },
      },
      experimental: {
        generate: {
          text: async (req: any) => {
            extractorCalls.push(req);
            return { data: { text: "The rate_limit is 42." } };
          },
        },
      },
    };

    const cleanup = await leanToolsPlugin.setup(mockCtx);
    assert.ok(tools.has("inspect_output"));
    assert.ok(tools.get("shell").description.includes("inspect_output"));

    // 1. Broad grep collapses & writes spill file (no `output` key on result!)
    const grepRes = await tools.get("grep").execute({ pattern: "needle" }, { sessionID: "s1" });
    assert.equal("output" in grepRes, false);
    const grepText = grepRes.content[0].text;
    assert.ok(grepText.includes("collapsed to file summary"));
    assert.ok(grepRes.metadata.spillPath);

    // 2. Large webfetch uses output.output markdown (not raw <html>) and runs extractor model
    const wfRes = await tools
      .get("webfetch")
      .execute({ url: "https://docs.example.test", question: "What is rate_limit?" }, { sessionID: "s1" });
    assert.equal("output" in wfRes, false);
    assert.ok(wfRes.content[0].text.includes("The rate_limit is 42."));
    assert.equal(extractorCalls.length, 1);
    assert.ok(!extractorCalls[0].prompt.includes("<html><body>"));
    assert.ok(wfRes.metadata.spillPath);

    // 3. Large shell output spills via execute.after & updates BOTH content and output.output
    const hugeLog = Array.from({ length: 120 }, (_, i) =>
      i === 60 ? "FAILED tests/foo.py::test_bar" : `step ${i} ok ${"z".repeat(40)}`,
    ).join("\n");
    const afterEvent: any = {
      tool: "shell",
      codemode: false,
      sessionID: "s1",
      status: "completed",
      input: { command: "pytest" },
      result: {
        output: { exitCode: 1, output: hugeLog },
        content: [{ type: "text", text: hugeLog }],
        metadata: { exit: 1 },
      },
    };
    for (const h of hooks["execute.after"]) await h(afterEvent);
    const shellText = afterEvent.result.content[0].text;
    assert.ok(shellText.includes("L61: FAILED tests/foo.py::test_bar"));
    assert.equal(afterEvent.result.output.output, shellText);
    const shellSpillPath = afterEvent.result.metadata.spillPath;
    assert.ok(shellSpillPath);

    // 4. Progressive disclosure via inspect_output (pattern mode)
    const inspected = await tools
      .get("inspect_output")
      .execute({ path: shellSpillPath, pattern: "test_bar", contextLines: 1 }, { sessionID: "s1" });
    assert.ok(inspected.content[0].text.includes("> L61: FAILED tests/foo.py::test_bar"));

    // 4b. Verify webfetch on large raw JSON without `question` uses lossless JSON shape spill (no extra extractor call!)
    tools.set("webfetch", {
      id: "webfetch",
      name: "webfetch",
      description: "Fetch URL.",
      options: { codemode: false },
      input: {},
      execute: async () => ({
        output: {
          contentType: "application/json",
          output: JSON.stringify({
            version: "2.0",
            endpoints: Array.from({ length: 80 }, (_, i) => ({ path: `/v1/item/${i}`, desc: "d".repeat(60) })),
          }),
        },
        content: "",
        metadata: {},
      }),
    });
    // Re-run transform on updated mock webfetch
    const prevExtractorCount = extractorCalls.length;
    await leanToolsPlugin.setup({
      ...mockCtx,
      options: { ...mockCtx.options, webfetchRawMaxBytes: 500 },
    });
    const wfJsonRes = await tools
      .get("webfetch")
      .execute({ url: "https://api.example.test/schema.json" }, { sessionID: "s1" });
    assert.equal(extractorCalls.length, prevExtractorCount); // zero LLM calls for raw JSON without question!
    assert.ok(wfJsonRes.content[0].text.includes("JSON output condensed"));
    assert.ok(wfJsonRes.content[0].text.includes("Array(80)"));

    // 5. Verify telemetry recorded both shapes, extractorModel, and follow-up
    const logLines: Array<Record<string, unknown>> = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((l: string) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(logLines.some((e) => e.event === "shape" && e.tool === "grep"));
    assert.ok(
      logLines.some(
        (e) =>
          e.event === "shape" &&
          e.tool === "webfetch" &&
          e.extractorModel === "google/gemini-3.5-flash-lite",
      ),
    );
    assert.ok(logLines.some((e) => e.event === "shape" && e.tool === "shell"));
    assert.ok(
      logLines.some((e) => e.event === "followup" && e.source === "inspect_output"),
    );

    if (cleanup) await cleanup();
  });

  it("caches webfetch pages across repeat questions and guards oversized MCP/custom tools while skipping read", async () => {
    const dir = makeTempDir();
    const spillDir = join(dir, "spill");
    const logPath = join(dir, "lean.jsonl");

    const tools = new Map<string, any>();
    const hooks: Record<string, Array<(e: any) => any>> = {
      "execute.before": [],
      "execute.after": [],
    };
    let fetchCount = 0;
    tools.set("webfetch", {
      id: "webfetch",
      name: "webfetch",
      description: "Fetch URL.",
      options: { codemode: false },
      input: {},
      execute: async () => {
        fetchCount += 1;
        return {
          output: {
            output: Array.from(
              { length: 200 },
              (_, i) => `Section ${i}: rate_limit=42, timeout_ms=15000, details=${"x".repeat(40)}`,
            ).join("\n"),
          },
          content: "",
          metadata: { status: 200 },
        };
      },
    });

    const mockCtx: any = {
      location: { directory: dir },
      options: {
        spillDir,
        logPath,
        webfetchCacheTtlMs: 60_000,
        otherToolsMaxBytes: 1_500,
        extractorModel: "google/gemini-3.5-flash-lite",
      },
      tool: {
        transform: async (cb: any) => {
          cb({
            list: () => [...tools.values()],
            get: (id: string) => tools.get(id),
            add: (t: any) => tools.set(t.name, { ...t, id: t.name }),
            update: (id: string, fn: any) => {
              const t = tools.get(id);
              if (t) fn(t);
            },
          });
          return { dispose: async () => {} };
        },
        hook: async (name: string, cb: any) => {
          hooks[name].push(cb);
          return { dispose: async () => {} };
        },
      },
      experimental: {
        generate: {
          text: async ({ prompt }: any) => ({
            data: {
              text: prompt.includes("Question to answer: What is timeout_ms?")
                ? "timeout_ms is 15000."
                : "rate_limit is 42.",
            },
          }),
        },
      },
    };

    const cleanup = await leanToolsPlugin.setup(mockCtx);

    // 1. Two different questions on the same URL hit the 15-min webfetch cache (only 1 network fetch!)
    const first = await tools
      .get("webfetch")
      .execute({ url: "https://docs.example.test/api", question: "What is rate_limit?" }, { sessionID: "s1" });
    const second = await tools
      .get("webfetch")
      .execute({ url: "https://docs.example.test/api", question: "What is timeout_ms?" }, { sessionID: "s1" });
    assert.equal(fetchCount, 1);
    assert.ok(first.content[0].text.includes("rate_limit is 42."));
    assert.ok(second.content[0].text.includes("timeout_ms is 15000."));
    assert.equal(second.metadata.leanCacheHit, true);
    assert.equal(first.metadata.spillPath, second.metadata.spillPath);

    // 2. Oversized direct MCP tool result gets spilled with JSON shape + identifier index
    const bigMcpJson = JSON.stringify({
      issues: Array.from({ length: 40 }, (_, i) => ({
        id: `ENG-${1000 + i}`,
        title: `Issue number ${i} with extra details`,
        status: i % 2 === 0 ? "open" : "done",
        body: "b".repeat(120),
      })),
    });
    const mcpEvent: any = {
      tool: "mcp__linear__list_issues",
      codemode: false,
      sessionID: "s1",
      status: "completed",
      input: {},
      result: { content: [{ type: "text", text: bigMcpJson }], metadata: {} },
    };
    for (const h of hooks["execute.after"]) await h(mcpEvent);
    const mcpOut = mcpEvent.result.content[0].text;
    assert.ok(mcpOut.includes("JSON output condensed"));
    assert.ok(mcpOut.includes("[0] ENG-1000: Issue number 0"));
    assert.ok(mcpEvent.result.metadata.spillPath);

    // 3. Protected built-in `read` is NEVER spilled by otherToolsMaxBytes
    const bigReadText = "const x = 1;\n".repeat(400);
    const readEvent: any = {
      tool: "read",
      codemode: false,
      sessionID: "s1",
      status: "completed",
      input: { path: "src/app.ts" },
      result: { content: [{ type: "text", text: bigReadText }], metadata: {} },
    };
    for (const h of hooks["execute.after"]) await h(readEvent);
    assert.equal(readEvent.result.content[0].text, bigReadText);

    if (cleanup) await cleanup();
  });
});
