/**
 * Golden-prompt eval harness for the smart-screener interpreter.
 *
 * Replays SMART_SCREENER_EVAL_CASES through the internal debug route
 * (interpretOnly + cache bypass, so we measure the MODEL, not Redis) against
 * a RUNNING dev server, and scores the parsed DSLs against expectations.
 *
 * Usage:
 *   bun run eval:smart-screener                       # all cases
 *   bun run eval:smart-screener -- --tag units        # one tag
 *   bun run eval:smart-screener -- --id units-small-percent
 *   EVAL_BASE_URL=http://localhost:3001 bun run eval:smart-screener
 *
 * Requires SMART_SCREENER_DEV_TOKEN in the environment (same value the dev
 * server was started with). NOT wired into PR CI — spends Gemini quota.
 */

import {
  type ScreenResponse,
  scoreCase,
} from "../lib/smart-screener/eval-scoring";
import {
  SMART_SCREENER_EVAL_CASES,
  type SmartScreenerEvalCase,
} from "../lib/smart-screener/screening-evals";

const BASE_URL = process.env.EVAL_BASE_URL ?? "http://localhost:3000";
const DEV_TOKEN = process.env.SMART_SCREENER_DEV_TOKEN;

interface DebugScreenResponse {
  result: ScreenResponse;
  attempts: Array<{ usage?: { inputTokens: number; outputTokens: number } }>;
}

interface CaseRun {
  failures: Array<string>;
  latencyMs: number;
  /** LLM tokens billed for this prompt, summed over attempts (retry = 2). */
  inputTokens: number;
  outputTokens: number;
}

async function runCase(c: SmartScreenerEvalCase): Promise<CaseRun> {
  const startedAt = Date.now();
  const res = await fetch(`${BASE_URL}/api/internal/smart-screener/screen`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-smart-screener-dev-token": DEV_TOKEN ?? "",
    },
    body: JSON.stringify({
      text: c.prompt,
      interpretOnly: true,
      noCache: true,
      debug: true,
    }),
  });
  const latencyMs = Date.now() - startedAt;

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return {
      failures: [`HTTP ${res.status}: ${body.slice(0, 200)}`],
      latencyMs,
      inputTokens: 0,
      outputTokens: 0,
    };
  }

  const json = (await res.json()) as DebugScreenResponse;
  return {
    failures: scoreCase(c, json.result),
    latencyMs,
    inputTokens: json.attempts.reduce(
      (sum, a) => sum + (a.usage?.inputTokens ?? 0),
      0,
    ),
    outputTokens: json.attempts.reduce(
      (sum, a) => sum + (a.usage?.outputTokens ?? 0),
      0,
    ),
  };
}

function parseArgs(): { tag: string | null; id: string | null } {
  const args = process.argv.slice(2);
  const get = (flag: string): string | null => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] ?? null : null;
  };
  return { tag: get("--tag"), id: get("--id") };
}

async function main(): Promise<void> {
  if (!DEV_TOKEN) {
    console.error(
      "SMART_SCREENER_DEV_TOKEN is not set — required to call the internal route.",
    );
    process.exit(1);
  }

  const { tag, id } = parseArgs();
  const cases = SMART_SCREENER_EVAL_CASES.filter((c) => {
    if (id) return c.id === id;
    if (tag) return c.tags.includes(tag as (typeof c.tags)[number]);
    return true;
  });

  if (cases.length === 0) {
    console.error("No eval cases matched the filter.");
    process.exit(1);
  }

  console.log(`Running ${cases.length} eval case(s) against ${BASE_URL}\n`);

  const byTag: Record<string, { pass: number; total: number }> = {};
  let passed = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const failedCases: Array<{
    id: string;
    prompt: string;
    failures: Array<string>;
  }> = [];

  for (const c of cases) {
    const run = await runCase(c);
    const { failures, latencyMs } = run;
    inputTokens += run.inputTokens;
    outputTokens += run.outputTokens;
    const ok = failures.length === 0;
    if (ok) passed += 1;
    else failedCases.push({ id: c.id, prompt: c.prompt, failures });

    for (const t of c.tags) {
      byTag[t] = byTag[t] ?? { pass: 0, total: 0 };
      byTag[t].total += 1;
      if (ok) byTag[t].pass += 1;
    }

    console.log(
      `${ok ? "✅" : "❌"} ${c.id.padEnd(28)} ${String(latencyMs).padStart(5)}ms  ${c.prompt}`,
    );
    for (const f of failures) console.log(`     ↳ ${f}`);
  }

  console.log(
    `\n— Pass rate: ${passed}/${cases.length} (${Math.round((passed / cases.length) * 100)}%)`,
  );
  console.log(
    `— LLM tokens: ${inputTokens} in + ${outputTokens} out over ${cases.length} prompt(s) (avg ${Math.round(inputTokens / cases.length)} in / ${Math.round(outputTokens / cases.length)} out)`,
  );
  console.log("— By tag:");
  for (const [t, s] of Object.entries(byTag).sort()) {
    console.log(`   ${t.padEnd(10)} ${s.pass}/${s.total}`);
  }

  if (failedCases.length > 0) {
    console.log("\n— Failing case details (JSON):");
    console.log(JSON.stringify(failedCases, null, 2));
    process.exit(1);
  }
}

void main();
