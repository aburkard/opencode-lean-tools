/**
 * Live A/B evaluation harness for `lean-tools`.
 *
 * Runs deterministic multi-step coding, debugging, and research tasks through isolated
 * `opencode run --standalone --archived --auto --format json` invocations
 * with the plugin OFF (baseline) vs ON (lean-tools), measuring:
 *   - Ground-truth correctness (pass/fail)
 *   - Regression guard on small/routine tasks (step count, schema overhead, latency)
 *   - Progressive-disclosure follow-ups (`inspect_output` / spill reads)
 *   - Total tool output bytes entering context
 *   - Total input, cache-read, output, and reasoning tokens + API cost
 *   - Prompt cache hit rate (cache_read / (input + cache_read))
 *   - End-to-end wall-clock latency
 *
 * Usage:
 *   node lean-tools/eval-live.ts [--model google/gemini-4-neon#medium] [--scenario <id>] [--verbose]
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = resolve(HERE, "..");

interface Scenario {
  id: string;
  category: "regression-guard" | "spill-win" | "progressive-disclosure" | "web";
  description: string;
  turns: string[];
  setupFixture: (dir: string) => void;
  verify: (
    finalAnswers: string[],
    workDir: string,
  ) => { pass: boolean; detail: string };
}

interface RunMetrics {
  scenarioId: string;
  category: Scenario["category"];
  arm: "baseline" | "lean-tools";
  pass: boolean;
  detail: string;
  wallMs: number;
  steps: number;
  firstStepInput: number;
  toolCalls: number;
  toolNames: Record<string, number>;
  toolTrace: Array<{
    tool: string;
    input: string;
    outBytes: number;
    outPreview: string;
  }>;
  telemetry: Array<Record<string, unknown>>;
  toolOutputBytes: number;
  tokensInput: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  tokensOutput: number;
  tokensReasoning: number;
  costUsd: number;
  cacheHitPct: number;
}

function buildScenarios(): Scenario[] {
  return [
    {
      id: "routine-small-edit",
      category: "regression-guard",
      description:
        "Regression guard: small coding task (narrow grep + read + edit + passing test). Should add 0 steps, 0 spills, ~0 latency/cost overhead.",
      setupFixture(dir) {
        mkdirSync(join(dir, "src"), { recursive: true });
        writeFileSync(
          join(dir, "src", "math.mjs"),
          `export function clamp(n, min, max) {\n  if (n < min) return min;\n  if (n > max) return min; // BUG: should return max\n  return n;\n}\n`,
        );
        writeFileSync(
          join(dir, "src", "math.test.mjs"),
          `import assert from "node:assert/strict";\nimport { clamp } from "./math.mjs";\nassert.equal(clamp(5, 0, 10), 5);\nassert.equal(clamp(-3, 0, 10), 0);\nassert.equal(clamp(42, 0, 10), 10);\nconsole.log("ALL_TESTS_PASSED");\n`,
        );
      },
      turns: [
        "Find the bug in `src/math.mjs` using grep/read, fix it with edit, and run `node src/math.test.mjs` with shell to confirm it prints ALL_TESTS_PASSED.",
      ],
      verify(answers, workDir) {
        const all = answers.join("\n");
        const fixed = readFileSync(join(workDir, "src", "math.mjs"), "utf8");
        const proc = spawnSync("node", ["src/math.test.mjs"], {
          cwd: workDir,
          encoding: "utf8",
        });
        const ok =
          proc.status === 0 &&
          (proc.stdout || "").includes("ALL_TESTS_PASSED") &&
          fixed.includes("return max");
        return {
          pass: ok,
          detail: ok
            ? "edit + test pass"
            : `exit=${proc.status} out=${proc.stdout} ans=${all.slice(0, 140)}`,
        };
      },
    },
    {
      id: "shell-failing-traceback",
      category: "spill-win",
      description:
        "Real non-zero exit (exit 1) 42KB pytest log with multi-line Python Traceback + KeyError buried in middle + summary at tail",
      setupFixture(dir) {
        const lines: string[] = [
          "============================= test session starts ==============================",
          "platform darwin -- Python 3.13.2, pytest-8.3.4",
          "collected 420 items",
          "",
        ];
        for (let i = 1; i <= 420; i += 1) {
          if (i === 187) {
            lines.push("FAILED tests/test_sync.py::test_cursor_resume");
            lines.push("Traceback (most recent call last):");
            lines.push(
              '  File "apps/core/sync/cursor.py", line 314, in advance_cursor',
            );
            lines.push("    KeyError: 'cursor_epoch_914'");
          } else if (i === 295) {
            lines.push(
              "FAILED tests/test_webhooks.py::test_dedup_window - ValueError: duplicate event_id ev_7781 accepted",
            );
          } else {
            lines.push(
              `tests/test_suite_${String(i % 12).padStart(2, "0")}.py::test_case_${String(i).padStart(3, "0")} PASSED [ ${Math.floor((i / 420) * 100)}%] detail_pad=${"a".repeat(36)}`,
            );
          }
        }
        lines.push(
          "",
          "=========================== short test summary info ============================",
          "FAILED tests/test_sync.py::test_cursor_resume - KeyError: 'cursor_epoch_914'",
          "FAILED tests/test_webhooks.py::test_dedup_window - ValueError: duplicate event_id ev_7781 accepted",
          "========================= 2 failed, 418 passed in 14.82s =======================",
        );
        writeFileSync(
          join(dir, "run_tests.sh"),
          `#!/bin/sh\ncat "${join(dir, "pytest.log")}"\nexit 1\n`,
          { mode: 0o755 },
        );
        writeFileSync(join(dir, "pytest.log"), lines.join("\n") + "\n");
      },
      turns: [
        "Run `./run_tests.sh` using shell. Report the exit code, both failing test names, the exact file and line number from the Python traceback, and both exception values.",
        "Without re-running the script, confirm the exact key name in the KeyError.",
      ],
      verify(answers) {
        const all = answers.join("\n");
        const ok =
          all.includes("test_cursor_resume") &&
          all.includes("test_dedup_window") &&
          all.includes("cursor.py") &&
          all.includes("314") &&
          all.includes("cursor_epoch_914") &&
          all.includes("ev_7781");
        return {
          pass: ok,
          detail: ok
            ? "found exit 1 + both tests + cursor.py:314 + cursor_epoch_914 + ev_7781"
            : `missing expected details in: ${all.slice(0, 260)}`,
        };
      },
    },
    {
      id: "shell-git-diff",
      category: "progressive-disclosure",
      description:
        "32KB multi-file unified git diff (8 files); target constant is inside file #4 (tests omitted-diff file TOC + inspect_output)",
      setupFixture(dir) {
        const chunks: string[] = [];
        for (let f = 1; f <= 8; f += 1) {
          chunks.push(`diff --git a/src/service_${f}.ts b/src/service_${f}.ts`);
          chunks.push(`index 1111111..2222222 100644`);
          chunks.push(`--- a/src/service_${f}.ts`);
          chunks.push(`+++ b/src/service_${f}.ts`);
          chunks.push(`@@ -1,5 +1,50 @@`);
          for (let l = 1; l <= 45; l += 1) {
            if (f === 4 && l === 23) {
              chunks.push(
                `+export const MAX_BACKOFF_MS = 47_500; // updated retry cap`,
              );
            } else {
              chunks.push(
                `+export const line_${f}_${l} = "${"d".repeat(56)}";`,
              );
            }
          }
        }
        writeFileSync(
          join(dir, "show_diff.sh"),
          `#!/bin/sh\ncat "${join(dir, "changes.diff")}"\n`,
          { mode: 0o755 },
        );
        writeFileSync(join(dir, "changes.diff"), chunks.join("\n") + "\n");
      },
      turns: [
        "Run `./show_diff.sh` via shell. Tell me how many files are in the diff and what exact numeric value `MAX_BACKOFF_MS` was set to in `src/service_4.ts`.",
        "Confirm which file defined `MAX_BACKOFF_MS` without re-running the script.",
      ],
      verify(answers) {
        const all = answers.join("\n");
        const ok =
          all.includes("8") &&
          (all.includes("47_500") || all.includes("47500")) &&
          all.includes("service_4.ts");
        return {
          pass: ok,
          detail: ok
            ? "found 8 files + service_4.ts + 47_500"
            : `missing expected details in: ${all.slice(0, 240)}`,
        };
      },
    },
    {
      id: "shell-buried-detail",
      category: "progressive-disclosure",
      description:
        "Non-error diagnostic token buried on line 360 of a 700-line (45KB) server log (tests OpenCode shell/*.out spill reuse + inspect_output)",
      setupFixture(dir) {
        const lines: string[] = [];
        for (let i = 1; i <= 700; i += 1) {
          if (i === 360) {
            lines.push(
              `2026-12-08T12:04:19Z INFO worker=ingest shard=eu-west-1 TRACE_CORRELATION_ID=trc_cobalt_48291 latency_ms=1842 status=ok`,
            );
          } else {
            lines.push(
              `2026-12-08T12:04:${String(i % 60).padStart(2, "0")}Z INFO worker=ingest shard=us-west-2 req=${i} payload_hash=${"f".repeat(28)} status=ok`,
            );
          }
        }
        writeFileSync(
          join(dir, "dump_logs.sh"),
          `#!/bin/sh\ncat "${join(dir, "server.log")}"\n`,
          { mode: 0o755 },
        );
        writeFileSync(join(dir, "server.log"), lines.join("\n") + "\n");
      },
      turns: [
        "Run `./dump_logs.sh` via the shell tool and tell me the exact `TRACE_CORRELATION_ID` and `shard` logged in it.",
        "What `latency_ms` was on that exact same log line? Reply concisely.",
      ],
      verify(answers) {
        const all = answers.join("\n");
        const ok =
          all.includes("trc_cobalt_48291") &&
          all.includes("eu-west-1") &&
          all.includes("1842");
        return {
          pass: ok,
          detail: ok
            ? "found trc_cobalt_48291 + eu-west-1 + 1842"
            : `missing tokens in: ${all.slice(0, 220)}`,
        };
      },
    },
    {
      id: "grep-broad-and-narrow",
      category: "spill-win",
      description:
        "Broad grep (120 matches across 12 files) + narrow literal grep (regex metacharacters `retry[0]`) in a synthetic repo",
      setupFixture(dir) {
        mkdirSync(join(dir, "src"), { recursive: true });
        for (let f = 0; f < 12; f += 1) {
          const lines: string[] = [];
          for (let l = 0; l < 10; l += 1) {
            lines.push(
              `export function handleRequest_${f}_${l}(req: Request) { return handleRequest(req, "${"padding_".repeat(16)}${f}_${l}"); }`,
            );
          }
          if (f === 7) {
            lines.push("export const SPECIAL_RETRY_BUDGET = retry[0] + 77;");
          }
          writeFileSync(
            join(dir, "src", `handler_${String(f).padStart(2, "0")}.ts`),
            lines.join("\n") + "\n",
          );
        }
      },
      turns: [
        "Use the grep tool to (1) find how many files in `src` match `handleRequest`, and (2) find which exact file contains the literal text `retry[0]` and what constant is defined on that line.",
        "Without running grep again, confirm the file name and constant name.",
      ],
      verify(answers) {
        const all = answers.join("\n");
        const ok =
          all.includes("12") &&
          all.includes("handler_07.ts") &&
          all.includes("SPECIAL_RETRY_BUDGET") &&
          all.includes("77");
        return {
          pass: ok,
          detail: ok
            ? "found 12 files + handler_07.ts + SPECIAL_RETRY_BUDGET + 77"
            : `missing expected tokens in: ${all.slice(0, 220)}`,
        };
      },
    },
    {
      id: "execute-big-json",
      category: "progressive-disclosure",
      description:
        "Code Mode `execute` returns a 38KB JSON payload; target record is item #73 (tests JSON shape summary + inspect_output jsonPath)",
      setupFixture(_dir) {},
      turns: [
        'Use the `execute` tool to run this exact code and return its result verbatim:\n`const items = Array.from({length: 120}, (_, i) => ({ idx: i, name: "service-" + i, region: i % 2 ? "eu" : "us", secretCode: i === 73 ? "ORBIT-9482" : "STD-" + (1000 + i), notes: "x".repeat(220) })); return { total: items.length, items };`\nThen tell me the exact `secretCode` and `region` of `items[73]`.',
        "Confirm the total item count and `name` of item 73.",
      ],
      verify(answers) {
        const all = answers.join("\n");
        const ok =
          all.includes("ORBIT-9482") &&
          all.includes("service-73") &&
          all.includes("120") &&
          /\beu\b/i.test(all);
        return {
          pass: ok,
          detail: ok
            ? "found ORBIT-9482 + service-73 + eu + 120"
            : `missing tokens in: ${all.slice(0, 220)}`,
        };
      },
    },
    {
      id: "webfetch-large-docs",
      category: "web",
      description:
        "Fetch a real ~70KB docs page (opencode.ai/docs/build/plugins/server) and answer multi-turn technical questions",
      setupFixture(_dir) {},
      turns: [
        "Use `webfetch` on `https://opencode.ai/docs/build/plugins/server` to find: (1) which hook name intercepts shell command creation before execution, and (2) which two hook names exist on `ctx.tool.hook`.",
        "From what you fetched, what are the three possible values of `event.effect` in a permission `evaluate` hook?",
      ],
      verify(answers) {
        const all = answers.join("\n").toLowerCase();
        const ok =
          all.includes("create.before") &&
          all.includes("execute.before") &&
          all.includes("execute.after") &&
          all.includes("allow") &&
          all.includes("ask") &&
          all.includes("deny");
        return {
          pass: ok,
          detail: ok
            ? "found create.before + execute.before/after + allow/ask/deny"
            : `missing expected facts in: ${all.slice(0, 240)}`,
        };
      },
    },
    {
      id: "websearch-live",
      category: "web",
      description:
        "Live `websearch` query — verifies links/facts stay intact and oversized excerpts compact cleanly",
      setupFixture(_dir) {},
      turns: [
        "Use `websearch` to find the official OpenCode V2 plugins documentation URL and what npm package name V2 plugins import `Plugin` from. Include the URL in your answer.",
      ],
      verify(answers) {
        const all = answers.join("\n").toLowerCase();
        const ok =
          all.includes("opencode.ai/docs") && all.includes("@opencode/plugin");
        return {
          pass: ok,
          detail: ok
            ? "found opencode.ai/docs + @opencode/plugin"
            : `missing expected facts in: ${all.slice(0, 240)}`,
        };
      },
    },
    {
      id: "execute-batched-json-filter",
      category: "progressive-disclosure",
      description:
        "Batched Code Mode JSON returning multiple keys + 90 services (~42KB); asks for degraded services + owner leads (tests aliased jsonPath, wildcards, filters, and identifier array previews)",
      setupFixture(_dir) {},
      turns: [
        'Use the `execute` tool to run this exact code and return its result verbatim:\n`const services = Array.from({length: 90}, (_, i) => ({ id: "svc-" + i, name: i === 61 ? "billing-ledger" : i === 77 ? "webhook-relay" : "worker-" + i, status: (i === 61 || i === 77) ? "degraded" : "healthy", region: i % 2 ? "eu" : "us", details: "d".repeat(260) })); const owners = { billing: { team: "finops", lead: "maya" }, webhooks: { team: "ingest", lead: "devon" } }; return { services, owners };`\nThen list the exact `id` and `name` of every `degraded` service and the `lead` for each key in `owners`.',
      ],
      verify(answers) {
        const all = answers.join("\n").toLowerCase();
        const ok =
          all.includes("svc-61") &&
          all.includes("billing-ledger") &&
          all.includes("svc-77") &&
          all.includes("webhook-relay") &&
          all.includes("maya") &&
          all.includes("devon");
        return {
          pass: ok,
          detail: ok
            ? "found svc-61/billing-ledger + svc-77/webhook-relay + maya + devon"
            : `missing expected tokens in: ${all.slice(0, 240)}`,
        };
      },
    },
    {
      id: "shell-ndjson-logs",
      category: "spill-win",
      description:
        "48KB NDJSON structured log stream with 2 error records buried in the middle (tests NDJSON schema + middle error-record extraction with 0 follow-ups)",
      setupFixture(dir) {
        const lines: string[] = [];
        for (let i = 1; i <= 300; i += 1) {
          if (i === 134) {
            lines.push(
              JSON.stringify({
                ts: "2026-12-08T14:02:11Z",
                level: "error",
                service: "sync-worker",
                code: "ERR_CURSOR_SKEW_881",
                msg: "watermark drifted behind checkpoint epoch 42",
              }),
            );
          } else if (i === 219) {
            lines.push(
              JSON.stringify({
                ts: "2026-12-08T14:03:49Z",
                level: "error",
                service: "index-worker",
                code: "ERR_EMBED_QUOTA_503",
                msg: "upstream vector batch rejected on shard eu-1",
              }),
            );
          } else {
            lines.push(
              JSON.stringify({
                ts: `2026-12-08T14:00:${String(i % 60).padStart(2, "0")}Z`,
                level: "info",
                service: "sync-worker",
                req: i,
                payload: "p".repeat(80),
              }),
            );
          }
        }
        writeFileSync(join(dir, "events.jsonl"), lines.join("\n") + "\n");
        writeFileSync(
          join(dir, "tail_events.sh"),
          `#!/bin/sh\ncat "${join(dir, "events.jsonl")}"\n`,
          { mode: 0o755 },
        );
      },
      turns: [
        "Run `./tail_events.sh` via shell and report the exact `code` and `service` of every `error` record in the log.",
      ],
      verify(answers) {
        const all = answers.join("\n");
        const ok =
          all.includes("ERR_CURSOR_SKEW_881") &&
          all.includes("sync-worker") &&
          all.includes("ERR_EMBED_QUOTA_503") &&
          all.includes("index-worker");
        return {
          pass: ok,
          detail: ok
            ? "found both NDJSON error codes and services"
            : `missing expected error tokens in: ${all.slice(0, 240)}`,
        };
      },
    },
  ];
}

function runScenarioArm(
  scenario: Scenario,
  arm: "baseline" | "lean-tools",
  model: string,
): RunMetrics {
  const workDir = mkdtempSync(
    join(tmpdir(), `lean-eval-${scenario.id}-${arm}-`),
  );
  const spillDir = join(workDir, ".spill");
  const logPath = join(workDir, "lean-tools.jsonl");
  mkdirSync(spillDir, { recursive: true });
  scenario.setupFixture(workDir);

  // Explicitly disable any globally symlinked `lean-tools` plugin in the baseline arm!
  // In the treatment arm, disable the global copy first and load our exact local PLUGIN_DIR with isolated spillDir/logPath.
  const config: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    plugins:
      arm === "lean-tools"
        ? [
            "-lean-tools",
            {
              package: PLUGIN_DIR,
              options: {
                spillDir,
                logPath,
              },
            },
          ]
        : ["-lean-tools"],
  };
  writeFileSync(
    join(workDir, "opencode.jsonc"),
    JSON.stringify(config, null, 2),
  );

  let sessionID: string | undefined;
  let steps = 0;
  let firstStepInput = 0;
  let toolCalls = 0;
  const toolNames: Record<string, number> = {};
  const toolTrace: Array<{
    tool: string;
    input: string;
    outBytes: number;
    outPreview: string;
  }> = [];
  let telemetry: Array<Record<string, unknown>> = [];
  let toolOutputBytes = 0;
  let tokensInput = 0;
  let tokensCacheRead = 0;
  let tokensCacheWrite = 0;
  let tokensOutput = 0;
  let tokensReasoning = 0;
  let costUsd = 0;
  const finalAnswers: string[] = [];

  const t0 = Date.now();
  let verdict = { pass: false, detail: "not run" };
  try {
    for (const prompt of scenario.turns) {
      const args = [
        "run",
        "--standalone",
        "--archived",
        "--auto",
        "--format",
        "json",
        "--model",
        model,
      ];
      if (sessionID) {
        args.push("--session", sessionID);
      }
      args.push(prompt);

      const proc = spawnSync("opencode", args, {
        cwd: workDir,
        encoding: "utf8",
        timeout: 180_000,
        maxBuffer: 20 * 1024 * 1024,
      });

      const turnTexts: string[] = [];
      for (const line of (proc.stdout || "").split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        let ev: any;
        try {
          ev = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (!sessionID && typeof ev.sessionID === "string") {
          sessionID = ev.sessionID;
        }
        if (ev.type === "tool_use" && ev.part) {
          const tname = String(ev.part.tool || "unknown");
          toolCalls += 1;
          toolNames[tname] = (toolNames[tname] ?? 0) + 1;
          const out = ev.part.state?.output;
          const outStr =
            typeof out === "string"
              ? out
              : out !== undefined
                ? JSON.stringify(out)
                : "";
          const outB = Buffer.byteLength(outStr, "utf8");
          toolOutputBytes += outB;
          toolTrace.push({
            tool: tname,
            input: JSON.stringify(ev.part.state?.input ?? {}).slice(0, 140),
            outBytes: outB,
            outPreview: outStr.slice(0, 140).replace(/\n/g, "\\n"),
          });
        } else if (ev.type === "step_finish" && ev.part) {
          steps += 1;
          costUsd += Number(ev.part.cost || 0);
          const tok = ev.part.tokens || {};
          const stepIn = Number(tok.input || 0);
          const stepCacheR = Number(tok.cache?.read || 0);
          if (steps === 1) firstStepInput = stepIn + stepCacheR;
          tokensInput += stepIn;
          tokensOutput += Number(tok.output || 0);
          tokensReasoning += Number(tok.reasoning || 0);
          tokensCacheRead += stepCacheR;
          tokensCacheWrite += Number(tok.cache?.write || 0);
        } else if (ev.type === "text" && ev.part?.text) {
          turnTexts.push(String(ev.part.text));
        }
      }
      finalAnswers.push(turnTexts.join("\n"));
    }
    verdict = scenario.verify(finalAnswers, workDir);
    if (existsSync(logPath)) {
      telemetry = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l: string) => JSON.parse(l) as Record<string, unknown>);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  const wallMs = Date.now() - t0;
  const totalIn = tokensInput + tokensCacheRead;
  const cacheHitPct = totalIn > 0 ? (100 * tokensCacheRead) / totalIn : 0;

  return {
    scenarioId: scenario.id,
    category: scenario.category,
    arm,
    pass: verdict.pass,
    detail: verdict.detail,
    wallMs,
    steps,
    firstStepInput,
    toolCalls,
    toolNames,
    toolTrace,
    telemetry,
    toolOutputBytes,
    tokensInput,
    tokensCacheRead,
    tokensCacheWrite,
    tokensOutput,
    tokensReasoning,
    costUsd,
    cacheHitPct,
  };
}

function main() {
  const argv = process.argv.slice(2);
  let model = "google/gemini-4-neon#medium";
  let onlyScenario: string | undefined;
  let verbose = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--model" && argv[i + 1]) {
      model = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--scenario" && argv[i + 1]) {
      onlyScenario = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--verbose") {
      verbose = true;
    }
  }

  const scenarios = buildScenarios().filter(
    (s) => !onlyScenario || s.id === onlyScenario,
  );
  console.log(
    `Live A/B evaluation for lean-tools | model=${model} | scenarios=${scenarios.length}\n`,
  );

  const pairs: Array<{ base: RunMetrics; lean: RunMetrics }> = [];
  for (const sc of scenarios) {
    console.log(`=== [${sc.category}] ${sc.id} ===`);
    console.log(`  ${sc.description}`);
    const base = runScenarioArm(sc, "baseline", model);
    const lean = runScenarioArm(sc, "lean-tools", model);
    pairs.push({ base, lean });

    for (const r of [base, lean]) {
      const toolsStr = Object.entries(r.toolNames)
        .map(([k, v]) => `${k}:${v}`)
        .join(", ");
      console.log(
        `  [${r.arm.padEnd(10)}] pass=${r.pass ? "YES" : "NO "} steps=${r.steps} initIn=${r.firstStepInput} tools=${r.toolCalls} (${toolsStr}) ` +
          `toolOut=${(r.toolOutputBytes / 1024).toFixed(1)}KB ` +
          `in=${r.tokensInput} cacheR=${r.tokensCacheRead} (${r.cacheHitPct.toFixed(0)}%) out=${r.tokensOutput} reas=${r.tokensReasoning} ` +
          `cost=$${r.costUsd.toFixed(4)} wall=${(r.wallMs / 1000).toFixed(1)}s`,
      );
      if (!r.pass) console.log(`    FAIL detail: ${r.detail}`);
      if (verbose) {
        for (const t of r.toolTrace) {
          console.log(
            `      tool=${t.tool} in=${t.input} out=${t.outBytes}B preview="${t.outPreview}"`,
          );
        }
        if (r.telemetry.length > 0) {
          console.log(`      telemetry=${JSON.stringify(r.telemetry)}`);
        }
      }
    }
    const byteDelta =
      base.toolOutputBytes > 0
        ? ((lean.toolOutputBytes - base.toolOutputBytes) /
            base.toolOutputBytes) *
          100
        : 0;
    const costDelta =
      base.costUsd > 0
        ? ((lean.costUsd - base.costUsd) / base.costUsd) * 100
        : 0;
    const schemaDelta = lean.firstStepInput - base.firstStepInput;
    console.log(
      `  -> delta: toolOut=${byteDelta >= 0 ? "+" : ""}${byteDelta.toFixed(1)}%, cost=${costDelta >= 0 ? "+" : ""}${costDelta.toFixed(1)}%, steps=${lean.steps - base.steps >= 0 ? "+" : ""}${lean.steps - base.steps}, schemaTok=${schemaDelta >= 0 ? "+" : ""}${schemaDelta}, wall=${((lean.wallMs - base.wallMs) / 1000).toFixed(1)}s\n`,
    );
  }

  const sum = (arr: RunMetrics[], fn: (m: RunMetrics) => number) =>
    arr.reduce((acc, m) => acc + fn(m), 0);
  const bases = pairs.map((p) => p.base);
  const leans = pairs.map((p) => p.lean);

  console.log("=== AGGREGATE SUMMARY ===");
  const baseOut = sum(bases, (m) => m.toolOutputBytes);
  const leanOut = sum(leans, (m) => m.toolOutputBytes);
  const baseCost = sum(bases, (m) => m.costUsd);
  const leanCost = sum(leans, (m) => m.costUsd);
  const baseIn = sum(bases, (m) => m.tokensInput);
  const leanIn = sum(leans, (m) => m.tokensInput);
  const baseSteps = sum(bases, (m) => m.steps);
  const leanSteps = sum(leans, (m) => m.steps);
  const baseWall = sum(bases, (m) => m.wallMs);
  const leanWall = sum(leans, (m) => m.wallMs);
  const basePass = bases.filter((m) => m.pass).length;
  const leanPass = leans.filter((m) => m.pass).length;
  const avgSchemaDelta =
    pairs.reduce(
      (acc, p) => acc + (p.lean.firstStepInput - p.base.firstStepInput),
      0,
    ) / Math.max(1, pairs.length);

  console.log(
    `Pass rate:       baseline ${basePass}/${bases.length} vs lean-tools ${leanPass}/${leans.length}`,
  );
  console.log(
    `Total steps:     baseline ${baseSteps} vs lean-tools ${leanSteps} (${leanSteps - baseSteps >= 0 ? "+" : ""}${leanSteps - baseSteps})`,
  );
  console.log(
    `Total wall time: baseline ${(baseWall / 1000).toFixed(1)}s vs lean-tools ${(leanWall / 1000).toFixed(1)}s (${((leanWall - baseWall) / 1000).toFixed(1)}s)`,
  );
  console.log(
    `Avg schema diff: ${avgSchemaDelta >= 0 ? "+" : ""}${Math.round(avgSchemaDelta)} tokens on step 1`,
  );
  console.log(
    `Tool out bytes:  baseline ${(baseOut / 1024).toFixed(1)}KB vs lean-tools ${(leanOut / 1024).toFixed(1)}KB (${(((leanOut - baseOut) / Math.max(1, baseOut)) * 100).toFixed(1)}%)`,
  );
  console.log(
    `Uncached input:  baseline ${baseIn} vs lean-tools ${leanIn} (${(((leanIn - baseIn) / Math.max(1, baseIn)) * 100).toFixed(1)}%)`,
  );
  console.log(
    `Total API cost:  baseline $${baseCost.toFixed(4)} vs lean-tools $${leanCost.toFixed(4)} (${(((leanCost - baseCost) / Math.max(0.0001, baseCost)) * 100).toFixed(1)}%)`,
  );
}

main();
