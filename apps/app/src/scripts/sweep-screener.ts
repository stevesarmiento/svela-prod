/**
 * Live sweep of the screener against a RUNNING dev server and its real data.
 *
 * Two phases, both through the internal debug route:
 *
 * 1. `filters` — hundreds of generated DSLs (filter × sort × limit
 *    combinations), execute-only: no LLM, no cost. There is no oracle for live
 *    data, so each response is checked against what must ALWAYS hold (every
 *    row satisfies every filter, order matches the sort with nulls last, the
 *    limit is respected) plus metamorphic pairs (gt/lte partition the
 *    universe, limit N is a prefix of limit M, adding a filter only narrows).
 * 2. `smart` — generated natural-language prompts whose expected DSL is known
 *    by construction, interpreted by the model AND executed. Scores the parse,
 *    re-checks the rows against the DSL the model produced, and reports LLM
 *    tokens and coins scanned per request.
 *
 * The exact-answer counterpart (synthetic universe + oracle) is
 * `src/lib/smart-screener/server/execute.test.ts`, which runs in `bun test`.
 *
 * Usage:
 *   bun run sweep:screener                          # both phases
 *   bun run sweep:screener -- --only filters        # no LLM calls
 *   bun run sweep:screener -- --only smart --prompts 80 --seed 3
 *   bun run sweep:screener -- --dsls 400 --taker    # include derivatives metrics
 *   EVAL_BASE_URL=http://localhost:3001 bun run sweep:screener
 *
 * Requires SMART_SCREENER_DEV_TOKEN (same value the dev server runs with).
 * The `smart` phase spends Gemini quota; not wired into CI.
 */

import {
  type ParsedDsl,
  type ScreenResponse,
  scoreCase,
} from "../lib/smart-screener/eval-scoring";
import {
  SMART_SCREENER_METRICS,
  getSmartScreenerMetric,
} from "../lib/smart-screener/metric-registry";
import {
  type Rng,
  generateSmartScreenerEvalCases,
  pick,
  seededRng,
} from "../lib/smart-screener/screening-eval-generator";

const BASE_URL = process.env.EVAL_BASE_URL ?? "http://localhost:3000";
const DEV_TOKEN = process.env.SMART_SCREENER_DEV_TOKEN;
const CONCURRENCY = 3;
/**
 * The internal route sits behind a 240/min limiter and an early-exit screen
 * answers in ~20ms, so requests are paced: one every 300ms = 200/min.
 */
const REQUEST_SPACING_MS = 300;
const SCAN_CAP = 5000;

// ------------------------------------------------------------------- types

interface ExecRow {
  coingeckoId: string;
  symbol: string;
  metrics?: Record<string, number | null>;
}

interface ExecResponse extends ScreenResponse {
  rows: Array<ExecRow>;
  resultIds: Array<string>;
  coverage: {
    scanned: number;
    matched: number;
    missingByMetricId: Record<string, number>;
    takerCoinsRequested: number;
    takerCoinsMissing: number;
  };
  userMessage: string | null;
}

interface DebugResponse {
  result: ExecResponse;
  attempts: Array<{ usage?: { inputTokens: number; outputTokens: number } }>;
}

type DslInput = Omit<ParsedDsl, "universe" | "takerContext"> & {
  takerContext?: ParsedDsl["takerContext"];
};

interface Failure {
  where: string;
  detail: string;
  input: unknown;
}

// -------------------------------------------------------------------- http

let nextRequestSlotMs = 0;

async function post<T>(body: Record<string, unknown>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    const slot = Math.max(Date.now(), nextRequestSlotMs);
    nextRequestSlotMs = slot + REQUEST_SPACING_MS;
    await new Promise((resolve) => setTimeout(resolve, slot - Date.now()));

    const res = await fetch(`${BASE_URL}/api/internal/smart-screener/screen`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-smart-screener-dev-token": DEV_TOKEN ?? "",
      },
      body: JSON.stringify(body),
    });
    if (res.status === 429 && attempt < 6) {
      // The limiter window is 60s: back off long enough to clear it.
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      continue;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  }
}

async function execute(dsl: DslInput): Promise<{
  response: ExecResponse;
  latencyMs: number;
}> {
  const startedAt = Date.now();
  const response = await post<ExecResponse>({ dsl });
  return { response, latencyMs: Date.now() - startedAt };
}

/** Run `task` over `items` with bounded concurrency, preserving order. */
async function pool<T, R>(
  items: ReadonlyArray<T>,
  task: (item: T, index: number) => Promise<R>,
): Promise<Array<R>> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await task(items[index] as T, index);
      }
    }),
  );
  return results;
}

// ---------------------------------------------------------------- checking

function holds(op: string, left: number, right: number): boolean {
  if (op === "gt") return left > right;
  if (op === "gte") return left >= right;
  if (op === "lt") return left < right;
  if (op === "lte") return left <= right;
  return left === right;
}

/**
 * What must hold for ANY executed screen, checked from the response alone:
 * the rows carry the computed value of every filter/sort metric.
 */
function checkExecution(res: ExecResponse): Array<string> {
  const failures: Array<string> = [];
  const { dsl, rows } = res;

  if (rows.length > dsl.limit)
    failures.push(`${rows.length} rows exceed limit ${dsl.limit}`);
  if (new Set(rows.map((r) => r.coingeckoId)).size !== rows.length)
    failures.push("duplicate coins in rows");
  if (rows.map((r) => r.coingeckoId).join() !== res.resultIds.join())
    failures.push("resultIds disagree with rows");
  if (res.coverage.scanned > SCAN_CAP)
    failures.push(`scanned ${res.coverage.scanned} > ${SCAN_CAP}`);
  if (res.coverage.matched < rows.length)
    failures.push(`matched ${res.coverage.matched} < rows ${rows.length}`);
  if (res.coverage.matched > res.coverage.scanned)
    failures.push("matched exceeds scanned");

  for (const row of rows) {
    for (const f of dsl.filters) {
      const value = row.metrics?.[f.metricId];
      if (value == null || !holds(f.op, value, f.value)) {
        failures.push(
          `${row.symbol}: ${f.metricId}=${value} violates ${f.op} ${f.value}`,
        );
      }
    }
  }

  if (dsl.sort) {
    const { metricId, order } = dsl.sort;
    const values = rows.map((r) => r.metrics?.[metricId] ?? null);
    for (let i = 1; i < values.length; i += 1) {
      const [prev, cur] = [values[i - 1] ?? null, values[i] ?? null];
      if (prev == null && cur != null) {
        failures.push(`sort ${metricId}: null ahead of a value at row ${i}`);
        break;
      }
      if (prev == null || cur == null) continue;
      if (order === "desc" ? cur > prev : cur < prev) {
        failures.push(
          `sort ${metricId} ${order}: row ${i} out of order (${prev} then ${cur})`,
        );
        break;
      }
    }
  }

  return failures.slice(0, 5);
}

// -------------------------------------------------------------- generation

/** Human-scale thresholds per metric: selectivity from "almost all" to "almost none". */
const THRESHOLDS: Record<string, ReadonlyArray<number>> = {
  price_usd: [0.0001, 0.01, 0.1, 1, 10, 100, 1000],
  market_cap_usd: [1e6, 1e7, 5e7, 2.5e8, 1e9, 1e10, 1e11],
  volume_24h_usd: [1e4, 1e5, 1e6, 1e7, 1e8, 1e9],
  fdv_usd: [1e6, 1e7, 5e7, 2.5e8, 1e9, 1e10, 1e11],
  market_cap_rank: [10, 50, 100, 250, 500, 1000, 2500],
  price_change_24h_pct: [-20, -10, -5, -1, 0, 1, 5, 10, 20],
  market_cap_change_24h_pct: [-20, -10, -5, -1, 0, 1, 5, 10, 20],
  price_change_24h_usd: [-10, -1, -0.01, 0, 0.01, 1, 10],
  market_cap_change_24h_usd: [-1e8, -1e6, 0, 1e6, 1e8],
  range_24h_pct: [1, 3, 5, 10, 20, 50],
  ath_drawdown_pct: [10, 30, 50, 70, 90, 99],
  atl_upside_pct: [10, 100, 500, 1000, 10000],
  return_7d_pct: [-30, -10, -5, 0, 5, 10, 30],
  return_30d_pct: [-50, -20, 0, 20, 50, 100],
  volatility_7d_pct: [0.1, 0.5, 1, 2, 3, 5, 10],
  taker_buy_ratio: [0.45, 0.5, 0.55],
  taker_buy_volume_usd: [1e5, 1e6, 1e7, 1e8],
  taker_sell_volume_usd: [1e5, 1e6, 1e7, 1e8],
  taker_total_volume_usd: [1e5, 1e6, 1e7, 1e8],
  taker_net_buy_usd: [-1e6, 0, 1e6],
};

const OPS = ["gt", "gte", "lt", "lte"] as const;
const LIMITS = [1, 5, 10, 25, 100, 250, 500] as const;

function metricPool(includeTaker: boolean): Array<string> {
  const ids = SMART_SCREENER_METRICS.filter(
    (m) => includeTaker || m.source === "markets",
  ).map((m) => m.id);
  const uncovered = ids.filter((id) => !THRESHOLDS[id]);
  if (uncovered.length > 0)
    throw new Error(`sweep has no thresholds for: ${uncovered.join(", ")}`);
  return ids;
}

function randomFilter(rng: Rng, metricIds: ReadonlyArray<string>) {
  const metricId = pick(rng, metricIds);
  return {
    metricId,
    op: pick(rng, OPS) as string,
    value: pick(rng, THRESHOLDS[metricId] ?? [0]),
  };
}

function randomDsl(rng: Rng, metricIds: ReadonlyArray<string>): DslInput {
  const filterCount = pick(rng, [0, 1, 1, 2, 2, 3, 4]);
  return {
    filters: Array.from({ length: filterCount }, () =>
      randomFilter(rng, metricIds),
    ),
    sort:
      rng() < 0.65
        ? { metricId: pick(rng, metricIds), order: pick(rng, ["asc", "desc"]) }
        : null,
    limit: pick(rng, LIMITS),
  };
}

// ----------------------------------------------------------------- reports

function percentile(values: ReadonlyArray<number>, p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return (
    sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0
  );
}

function average(values: ReadonlyArray<number>): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function printFailures(failures: ReadonlyArray<Failure>): void {
  if (failures.length === 0) return;
  console.log(`\n— ${failures.length} failure(s):`);
  for (const f of failures.slice(0, 25)) {
    console.log(`  ❌ [${f.where}] ${f.detail}`);
    console.log(`       ${JSON.stringify(f.input)}`);
  }
  if (failures.length > 25) console.log(`  … ${failures.length - 25} more`);
}

// ------------------------------------------------------------ phase: filters

/**
 * Compare two responses with one retry: the market table refreshes underneath
 * us, so a coin can cross a threshold between the two requests of a pair.
 */
async function metamorphic(
  where: string,
  input: unknown,
  run: () => Promise<string | null>,
  failures: Array<Failure>,
): Promise<void> {
  try {
    const first = await run();
    if (first === null) return;
    const second = await run();
    if (second !== null) failures.push({ where, detail: second, input });
  } catch (error) {
    failures.push({ where, detail: String(error), input });
  }
}

async function sweepFilters(args: {
  count: number;
  seed: number;
  includeTaker: boolean;
}): Promise<Array<Failure>> {
  const rng = seededRng(args.seed);
  const metricIds = metricPool(args.includeTaker);
  const marketIds = metricPool(false);
  const failures: Array<Failure> = [];

  // ---- 1. random combinations, invariant-checked
  const dsls = Array.from({ length: args.count }, () =>
    randomDsl(rng, metricIds),
  );
  const runs = await pool(dsls, async (dsl) => {
    try {
      const { response, latencyMs } = await execute(dsl);
      if (!response.ok) {
        failures.push({
          where: "combination",
          detail: `not ok: ${response.error?.code} ${response.error?.message}`,
          input: dsl,
        });
        return null;
      }
      for (const detail of checkExecution(response))
        failures.push({ where: "combination", detail, input: dsl });
      return { response, latencyMs };
    } catch (error) {
      failures.push({
        where: "combination",
        detail: String(error),
        input: dsl,
      });
      return null;
    }
  });
  const done = runs.flatMap((r) => (r ? [r] : []));

  // ---- 2. gt / lte / missing partition the scanned universe (per metric)
  const sorted = { metricId: "market_cap_usd", order: "desc" };
  await pool(marketIds, async (metricId) => {
    const value = pick(seededRng(args.seed + metricId.length), [
      ...(THRESHOLDS[metricId] ?? [0]),
    ]);
    const input = { metricId, value };
    await metamorphic(
      "partition",
      input,
      async () => {
        const [above, below] = await Promise.all([
          execute({
            filters: [{ metricId, op: "gt", value }],
            sort: sorted,
            limit: 1,
          }),
          execute({
            filters: [{ metricId, op: "lte", value }],
            sort: sorted,
            limit: 1,
          }),
        ]);
        const a = above.response.coverage;
        const b = below.response.coverage;
        const missing = a.missingByMetricId[metricId] ?? 0;
        return a.matched + b.matched + missing === a.scanned
          ? null
          : `gt ${a.matched} + lte ${b.matched} + missing ${missing} != scanned ${a.scanned}`;
      },
      failures,
    );
  });

  // ---- 3. limit N is a prefix of limit 100; 4. an extra filter only narrows
  const pairSeeds = Array.from({ length: 20 }, (_, i) => i);
  await pool(pairSeeds, async (i) => {
    const pairRng = seededRng(args.seed * 1000 + i);
    const base: DslInput = {
      filters: [randomFilter(pairRng, marketIds)],
      sort: {
        metricId: pick(pairRng, marketIds),
        order: pick(pairRng, ["asc", "desc"]),
      },
      limit: 100,
    };
    const small = pick(pairRng, [1, 5, 10, 25]);
    await metamorphic(
      "limit-prefix",
      { ...base, small },
      async () => {
        const [wide, narrow] = await Promise.all([
          execute(base),
          execute({ ...base, limit: small }),
        ]);
        const want = wide.response.resultIds.slice(0, small).join();
        const got = narrow.response.resultIds.join();
        return want === got
          ? null
          : `limit ${small} is not a prefix of limit 100`;
      },
      failures,
    );

    const extra = randomFilter(pairRng, marketIds);
    const widened: DslInput = { ...base, limit: 500 };
    await metamorphic(
      "narrowing",
      { base: widened, extra },
      async () => {
        const [before, after] = await Promise.all([
          execute(widened),
          execute({ ...widened, filters: [...widened.filters, extra] }),
        ]);
        const a = before.response;
        const b = after.response;
        if (b.coverage.matched > a.coverage.matched)
          return `extra filter grew matches ${a.coverage.matched} -> ${b.coverage.matched}`;
        // Only comparable row-by-row when the wider set was not truncated
        // (a full page of 500 may be hiding further matches).
        if (a.resultIds.length < 500) {
          const wider = new Set(a.resultIds);
          const stray = b.resultIds.filter((id) => !wider.has(id));
          if (stray.length > 0)
            return `rows appeared after adding a filter: ${stray.slice(0, 3).join(", ")}`;
        }
        return null;
      },
      failures,
    );
  });

  // ---- report
  const scanned = done.map((r) => r.response.coverage.scanned);
  const latencies = done.map((r) => r.latencyMs);
  const fullScans = scanned.filter((n) => n >= SCAN_CAP).length;
  const empty = done.filter((r) => r.response.rows.length === 0).length;
  const takerRequested = done.reduce(
    (sum, r) => sum + r.response.coverage.takerCoinsRequested,
    0,
  );
  const takerMissing = done.reduce(
    (sum, r) => sum + r.response.coverage.takerCoinsMissing,
    0,
  );

  console.log(
    `\n== filters: ${args.count} combinations (seed ${args.seed}) ==`,
  );
  console.log(
    `  executed ok        ${done.length}/${args.count} (${empty} returned no rows)`,
  );
  console.log(
    `  coins scanned      avg ${Math.round(average(scanned))}, min ${Math.min(...scanned)}, max ${Math.max(...scanned)} — ${fullScans} full scans of ${SCAN_CAP}`,
  );
  console.log(
    `  latency            p50 ${percentile(latencies, 0.5)}ms, p95 ${percentile(latencies, 0.95)}ms`,
  );
  console.log(
    `  metamorphic pairs  ${marketIds.length} partition, ${pairSeeds.length} limit-prefix, ${pairSeeds.length} narrowing`,
  );
  if (takerRequested > 0) {
    console.log(
      `  derivatives data   ${takerRequested - takerMissing}/${takerRequested} requested coins had a snapshot`,
    );
  }
  return failures;
}

// -------------------------------------------------------------- phase: smart

async function sweepSmart(args: {
  count: number;
  seed: number;
  includeTaker: boolean;
}): Promise<Array<Failure>> {
  const cases = generateSmartScreenerEvalCases(args);
  const failures: Array<Failure> = [];

  // Preflight: when the model itself is unavailable (no key, no credits,
  // rate limited) every prompt fails the same way — say so once and stop.
  const probe = await post<DebugResponse>({
    text: cases[0]?.prompt ?? "market cap over $1b",
    interpretOnly: true,
    noCache: true,
    debug: true,
  });
  const probeCode = probe.result.error?.code;
  if (
    probeCode === "not_configured" ||
    probeCode === "internal" ||
    probeCode === "rate_limited" ||
    probeCode === "upstream_timeout"
  ) {
    console.log("\n== smart: skipped — the model is unavailable ==");
    return [
      {
        where: "smart",
        detail: `${probeCode}: ${probe.result.error?.message}`,
        input: "preflight prompt",
      },
    ];
  }

  const runs = await pool(cases, async (c) => {
    try {
      const startedAt = Date.now();
      const { result, attempts } = await post<DebugResponse>({
        text: c.prompt,
        noCache: true,
        debug: true,
      });
      const latencyMs = Date.now() - startedAt;

      const parseFailures = scoreCase(c, result);
      for (const detail of parseFailures)
        failures.push({ where: "interpret", detail, input: c.prompt });
      if (result.ok) {
        for (const detail of checkExecution(result))
          failures.push({ where: "execute", detail, input: c.prompt });
      }

      console.log(
        `${parseFailures.length === 0 ? "✅" : "❌"} ${String(latencyMs).padStart(5)}ms  ${String(result.rows.length).padStart(3)} rows  ${c.prompt}`,
      );
      return {
        parsed: parseFailures.length === 0,
        latencyMs,
        attempts: attempts.length,
        inputTokens: attempts.reduce(
          (sum, a) => sum + (a.usage?.inputTokens ?? 0),
          0,
        ),
        outputTokens: attempts.reduce(
          (sum, a) => sum + (a.usage?.outputTokens ?? 0),
          0,
        ),
        scanned: result.coverage.scanned,
        rows: result.rows.length,
      };
    } catch (error) {
      failures.push({ where: "smart", detail: String(error), input: c.prompt });
      return null;
    }
  });
  const done = runs.flatMap((r) => (r ? [r] : []));

  const input = done.map((r) => r.inputTokens);
  const output = done.map((r) => r.outputTokens);
  const latencies = done.map((r) => r.latencyMs);
  const scanned = done.map((r) => r.scanned);
  const retried = done.filter((r) => r.attempts > 1).length;

  console.log(
    `\n== smart: ${args.count} generated prompts (seed ${args.seed}) ==`,
  );
  console.log(
    `  parsed as expected ${done.filter((r) => r.parsed).length}/${args.count}`,
  );
  console.log(
    `  LLM tokens/prompt  avg ${Math.round(average(input))} in + ${Math.round(average(output))} out (max ${Math.max(...input)} in / ${Math.max(...output)} out); ${retried} needed a retry`,
  );
  console.log(
    `  LLM tokens total   ${input.reduce((a, b) => a + b, 0)} in + ${output.reduce((a, b) => a + b, 0)} out`,
  );
  console.log(
    `  coins scanned      avg ${Math.round(average(scanned))}, max ${Math.max(...scanned)} (cap ${SCAN_CAP})`,
  );
  console.log(
    `  latency            p50 ${percentile(latencies, 0.5)}ms, p95 ${percentile(latencies, 0.95)}ms (interpret + execute)`,
  );
  return failures;
}

// --------------------------------------------------------------------- main

function parseArgs() {
  const args = process.argv.slice(2);
  const get = (flag: string): string | null => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] ?? null : null;
  };
  const only = get("--only");
  if (only !== null && only !== "filters" && only !== "smart") {
    console.error('--only must be "filters" or "smart"');
    process.exit(1);
  }
  return {
    only,
    dsls: Number(get("--dsls") ?? 200),
    prompts: Number(get("--prompts") ?? 40),
    seed: Number(get("--seed") ?? 1),
    includeTaker: args.includes("--taker"),
  };
}

async function main(): Promise<void> {
  if (!DEV_TOKEN) {
    console.error(
      "SMART_SCREENER_DEV_TOKEN is not set — required to call the internal route.",
    );
    process.exit(1);
  }
  // Fail fast on a typo'd metric before spending any requests.
  for (const id of Object.keys(THRESHOLDS)) {
    if (!getSmartScreenerMetric(id))
      throw new Error(`THRESHOLDS names an unknown metric: ${id}`);
  }

  const { only, dsls, prompts, seed, includeTaker } = parseArgs();
  console.log(`Sweeping the screener at ${BASE_URL}`);

  const failures: Array<Failure> = [];
  if (only !== "smart")
    failures.push(...(await sweepFilters({ count: dsls, seed, includeTaker })));
  if (only !== "filters")
    failures.push(
      ...(await sweepSmart({ count: prompts, seed, includeTaker })),
    );

  printFailures(failures);
  console.log(
    failures.length === 0 ? "\n✅ sweep clean" : "\n❌ sweep found problems",
  );
  if (failures.length > 0) process.exit(1);
}

void main();
