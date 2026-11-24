/// <reference types="bun" />

/**
 * The smart-screener pipeline end to end — prompt → interpret → gate →
 * execute → response — with the MODEL scripted and Convex faked, so it runs
 * offline in `bun test` and costs nothing.
 *
 * What this pins down is everything around the model: tolerant parsing of its
 * output (fences, prose, "200m" / "55%" strings), the retry on invalid output,
 * the confidence and constraints gates, the cache and the LLM budget, failure
 * mapping, and that the rows returned really satisfy the DSL. Whether the
 * model UNDERSTANDS a prompt is the live evals' job (`eval:smart-screener`,
 * `sweep:screener`).
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { getFunctionName } from "convex/server";

import { scoreCase } from "../eval-scoring";
import type { CoingeckoMarketRowLike } from "../metric-catalog";
import { getSmartScreenerMetric } from "../metric-registry";
import {
  type SmartScreenerScreenResponse,
  SmartScreenerScreenRequestSchema,
} from "../screen-api";
import {
  generateSmartScreenerEvalCases,
  pick,
  seededRng,
} from "../screening-eval-generator";
import type { SmartScreenerEvalCase } from "../screening-evals";

// ------------------------------------------------------------------- fakes

const TOKENS_PER_CALL = { inputTokens: 2000, outputTokens: 100 };

const state = {
  /** Scripted model replies, consumed in order; an Error is thrown. */
  replies: [] as Array<string | Error>,
  modelCalls: [] as Array<{ system: string; user: string }>,
  budgetOk: true,
  budgetChecks: 0,
  cache: new Map<string, unknown>(),
  events: [] as Array<{ kind: string; errorType?: string }>,
  convexQueries: 0,
};

mock.module("ai", () => ({
  generateText: async (args: {
    messages: Array<{ role: string; content: string }>;
  }) => {
    state.modelCalls.push({
      system: args.messages[0]?.content ?? "",
      user: args.messages[1]?.content ?? "",
    });
    const reply = state.replies.shift();
    if (reply === undefined) throw new Error("test scripted no model reply");
    if (reply instanceof Error) throw reply;
    return { text: reply, usage: TOKENS_PER_CALL };
  },
}));

function mockGemini(available: boolean): void {
  mock.module("@/lib/gemini", () => ({
    gemini: available ? () => "fake-model" : null,
    isGeminiAvailable: available,
  }));
}
mockGemini(true);

mock.module("@v1/kv/ratelimit", () => ({
  createRatelimit: () => ({
    limit: async () => {
      state.budgetChecks += 1;
      return { success: state.budgetOk };
    },
  }),
}));

mock.module("./interpret-cache", () => ({
  getCachedInterpretation: async (text: string) =>
    state.cache.get(text.trim().toLowerCase()) ?? null,
  setCachedInterpretation: (text: string, value: unknown) => {
    state.cache.set(text.trim().toLowerCase(), value);
  },
}));

mock.module("./telemetry", () => ({
  recordScreenerEvent: (event: { kind: string; errorType?: string }) => {
    state.events.push({ kind: event.kind, errorType: event.errorType });
  },
}));

/** 300 fully-populated coins, rank 1..300 — enough for most screens to match. */
const UNIVERSE: Array<CoingeckoMarketRowLike> = (() => {
  const rng = seededRng(42);
  return Array.from({ length: 300 }, (_, i) => {
    const price = 10 ** (-3 + rng() * 7);
    const marketCap = 10 ** (6 + rng() * 5.5);
    const pct24h = (rng() - 0.5) * 50;
    const swing = rng() * 0.2;
    return {
      coingeckoId: `coin-${i}`,
      symbol: `c${i}`,
      name: `Coin ${i}`,
      image: "",
      marketCapRank: i + 1,
      currentPrice: price,
      marketCap,
      fullyDilutedValuation: marketCap * (1 + rng() * 3),
      totalVolume: 10 ** (4 + rng() * 6.5),
      high24h: price * (1 + swing),
      low24h: price * (1 - swing),
      priceChange24h: (price * pct24h) / 100,
      priceChangePercentage24h: pct24h,
      ath: price * (1 + rng() * 12),
      atl: price / (1 + rng() * 20),
      return7dPct: (rng() - 0.5) * 80,
      return30dPct: (rng() - 0.5) * 160,
      volatility7dPct: rng() * 8,
    };
  });
})();

mock.module("@/lib/convex-server", () => ({
  convex: {
    query: async (ref: unknown, args: Record<string, unknown>) => {
      state.convexQueries += 1;
      const name = getFunctionName(ref as never);
      if (name === "coingeckoMarkets:getMarketDataPageByRank") {
        const minRank = args.minRank as number;
        return UNIVERSE.filter((r) => (r.marketCapRank ?? 0) >= minRank).slice(
          0,
          args.limit as number,
        );
      }
      if (name === "coinglassReads:getTakerBuySellSnapshotsByCoinsBatch") {
        const coins = args.coins as Array<{
          coingeckoId: string;
          symbol: string;
        }>;
        return coins.map((c) => ({
          ...c,
          data: null,
          lastUpdated: 0,
          stale: false,
        }));
      }
      throw new Error(`unexpected convex query: ${name}`);
    },
    mutation: async () => ({ scheduled: true, reason: "scheduled" }),
  },
  getServerToken: () => "test-token",
}));

const { runSmartScreenerScreen } = await import("./screen");

// ----------------------------------------------------------------- helpers

function modelJson(dsl: unknown, confidence = 0.95): string {
  return JSON.stringify({ dsl, confidence });
}

async function screen(
  request: Record<string, unknown>,
  options: { bypassCache?: boolean } = {},
) {
  return await runSmartScreenerScreen({
    request: SmartScreenerScreenRequestSchema.parse(request),
    identifier: "user-1",
    abortSignal: new AbortController().signal,
    bypassCache: options.bypassCache ?? true,
    collectDebug: true,
  });
}

function holds(op: string, left: number, right: number): boolean {
  if (op === "gt") return left > right;
  if (op === "gte") return left >= right;
  if (op === "lt") return left < right;
  if (op === "lte") return left <= right;
  return left === right;
}

/** Every returned row satisfies every filter, in the requested order. */
function expectRowsHonorDsl(res: SmartScreenerScreenResponse, label: string) {
  expect(res.rows.length, label).toBeLessThanOrEqual(res.dsl.limit);
  for (const row of res.rows) {
    for (const f of res.dsl.filters) {
      const value = row.metrics?.[f.metricId];
      expect(value, `${label} ${row.symbol} ${f.metricId}`).not.toBeNull();
      expect(
        holds(f.op, value as number, f.value),
        `${label} ${row.symbol}: ${f.metricId}=${value} ${f.op} ${f.value}`,
      ).toBe(true);
    }
  }
  const sort = res.dsl.sort;
  if (!sort) return;
  const values = res.rows.map((r) => r.metrics?.[sort.metricId] as number);
  for (let i = 1; i < values.length; i += 1) {
    const [prev, cur] = [values[i - 1] as number, values[i] as number];
    expect(sort.order === "desc" ? cur <= prev : cur >= prev, label).toBe(true);
  }
}

/** Render an expected filter value the way a sloppy model might: as a string. */
function asModelString(metricId: string, value: number): string | number {
  const unit = getSmartScreenerMetric(metricId)?.unit;
  if (unit === "percent") return `${value}%`;
  if (unit === "usd" && value >= 1e9) return `$${value / 1e9}b`;
  if (unit === "usd" && value >= 1e6) return `${value / 1e6}m`;
  if (unit === "usd" && value >= 0) return `$${value}`;
  return value;
}

/** The DSL a correct model would emit for a generated case, in one of 4 dressings. */
function scriptedReply(c: SmartScreenerEvalCase, style: number): string {
  const dsl = {
    filters: (c.expect.filters ?? []).map((f) => ({
      metricId: f.metricId,
      op: f.op,
      value: style === 3 ? asModelString(f.metricId, f.value) : f.value,
    })),
    sort: c.expect.sort ?? null,
    ...(c.expect.limit ? { limit: c.expect.limit } : {}),
    universe: "all",
    takerContext: null,
  };
  const body = { dsl, confidence: 0.9 };
  if (style === 1)
    return `\`\`\`json\n${JSON.stringify(body, null, 2)}\n\`\`\``;
  if (style === 2)
    return `Here is the parsed screen:\n${JSON.stringify(body)}\nDone.`;
  return JSON.stringify(body);
}

beforeEach(() => {
  state.replies = [];
  state.modelCalls = [];
  state.budgetOk = true;
  state.budgetChecks = 0;
  state.cache.clear();
  state.events = [];
  state.convexQueries = 0;
});

// -------------------------------------------------------------------- tests

describe("smart screener: prompt → rows", () => {
  test("300 generated prompts, model output in 4 dressings, all execute correctly", async () => {
    const cases = generateSmartScreenerEvalCases({ count: 300, seed: 11 });
    const rng = seededRng(11);
    let withRows = 0;

    for (const c of cases) {
      state.replies = [scriptedReply(c, pick(rng, [0, 1, 2, 3]))];
      const { response } = await screen({ text: c.prompt });

      expect(response.ok, c.prompt).toBe(true);
      expect(scoreCase(c, response), c.prompt).toEqual([]);
      expect(response.interpretation?.source).toBe("llm");
      expectRowsHonorDsl(response, c.prompt);
      if (response.rows.length > 0) withRows += 1;
    }

    // The fixture is rich enough that this is not a test of empty results.
    expect(withRows).toBeGreaterThan(100);
    expect(state.modelCalls.length).toBe(300); // one call each, no retries
  });

  test("the model sees the system prompt + the user's text, nothing else", async () => {
    state.replies = [
      modelJson({ filters: [{ metricId: "fdv_usd", op: "lt", value: 2e8 }] }),
    ];
    await screen({ text: "fdv under $200m" });

    expect(state.modelCalls.length).toBe(1);
    expect(state.modelCalls[0]?.user).toBe("fdv under $200m");
    expect(state.modelCalls[0]?.system).toContain("- fdv_usd: FDV");
    // The prompt is static: no market rows are ever sent to the model.
    expect(state.modelCalls[0]?.system).not.toContain("coin-");
  });

  test("normalizes model units: 55 on a ratio metric means 55%", async () => {
    state.replies = [
      modelJson({
        filters: [{ metricId: "taker_buy_ratio", op: "gt", value: 55 }],
      }),
    ];
    const { response } = await screen({ text: "buy ratio above 55%" });
    expect(response.dsl.filters[0]?.value).toBe(0.55);
    expect(response.dsl.limit).toBe(250); // omitted limit => default
  });
});

describe("smart screener: retries and gates", () => {
  test("invalid output is retried once, and both attempts are billed", async () => {
    state.replies = [
      "I think you want small caps.",
      modelJson({
        filters: [{ metricId: "market_cap_usd", op: "lt", value: 5e7 }],
      }),
    ];
    const { response, debugAttempts } = await screen({
      text: "small caps under 50m",
    });

    expect(response.ok).toBe(true);
    expect(state.modelCalls.length).toBe(2);
    expect(debugAttempts?.map((a) => a.schemaOk)).toEqual([false, true]);
    expect(
      debugAttempts?.reduce((sum, a) => sum + a.usage.inputTokens, 0),
    ).toBe(2 * TOKENS_PER_CALL.inputTokens);
  });

  test("an unknown metric id is invalid output, not a silent pass", async () => {
    const bad = modelJson({
      filters: [{ metricId: "social_buzz", op: "gt", value: 1 }],
    });
    state.replies = [bad, bad];
    const { response } = await screen({ text: "social buzz over 1" });

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("interpretation_failed");
    expect(response.rows).toEqual([]);
    expect(state.convexQueries).toBe(0);
    expect(state.events.map((e) => e.kind)).toEqual([
      "interpret_invalid_output",
    ]);
  });

  test("low confidence never applies a screen", async () => {
    state.replies = [
      modelJson(
        { filters: [{ metricId: "market_cap_usd", op: "gt", value: 1e9 }] },
        0.3,
      ),
    ];
    const { response } = await screen({ text: "good coins" });

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("low_confidence");
    expect(response.rows).toEqual([]);
    expect(state.convexQueries).toBe(0);
  });

  test("a constraints-looking prompt that maps to no filter is refused", async () => {
    state.replies = [
      modelJson({
        filters: [],
        sort: { metricId: "market_cap_usd", order: "desc" },
      }),
    ];
    const { response } = await screen({ text: "holders above 10k" });

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("low_confidence");
    expect(response.userMessage).toContain("constraints query");
  });

  test("a sort-only prompt applies; an empty parse does not", async () => {
    state.replies = [
      modelJson({
        filters: [],
        sort: { metricId: "price_change_24h_pct", order: "desc" },
        limit: 10,
      }),
    ];
    const gainers = await screen({ text: "top 10 gainers" });
    expect(gainers.response.ok).toBe(true);
    expect(gainers.response.rows.length).toBe(10);
    expectRowsHonorDsl(gainers.response, "top 10 gainers");
    // The true top 10 of the whole universe, not the 10 largest re-sorted.
    const best = UNIVERSE.map((r) => r.priceChangePercentage24h ?? 0)
      .sort((a, b) => b - a)
      .slice(0, 10);
    expect(
      gainers.response.rows.map((r) => r.priceChangePercentage24h),
    ).toEqual(best);

    state.replies = [modelJson({ filters: [], sort: null })];
    const nothing = await screen({ text: "hello" });
    expect(nothing.response.ok).toBe(false);
    expect(nothing.response.error?.code).toBe("low_confidence");
  });
});

describe("smart screener: cost and failure paths", () => {
  test("a cache hit spends no LLM call and no budget", async () => {
    const reply = modelJson({
      filters: [{ metricId: "volume_24h_usd", op: "gt", value: 1e7 }],
    });
    state.replies = [reply];
    const first = await screen(
      { text: "Volume over 10m" },
      { bypassCache: false },
    );
    const second = await screen(
      { text: "volume over 10m " },
      { bypassCache: false },
    );

    expect(first.response.interpretation?.source).toBe("llm");
    expect(second.response.interpretation?.source).toBe("cache");
    expect(second.response.resultIds).toEqual(first.response.resultIds);
    expect(state.modelCalls.length).toBe(1);
    expect(state.budgetChecks).toBe(1);
  });

  test("an edited filter (dsl request) never touches the model or its budget", async () => {
    const { response } = await screen({
      dsl: {
        filters: [{ metricId: "market_cap_rank", op: "lte", value: 20 }],
        sort: { metricId: "volume_24h_usd", order: "desc" },
      },
    });

    expect(response.ok).toBe(true);
    expect(response.rows.length).toBe(20);
    expect(response.interpretation?.source).toBe("provided");
    expect(state.modelCalls.length).toBe(0);
    expect(state.budgetChecks).toBe(0);
  });

  test("over budget: refused before the model is called", async () => {
    state.budgetOk = false;
    const { response } = await screen({ text: "fdv under 200m" });

    expect(response.error?.code).toBe("rate_limited");
    expect(state.modelCalls.length).toBe(0);
  });

  test("a provider error (e.g. credits depleted) is a clean failure", async () => {
    state.replies = [new Error("Your prepayment credits are depleted.")];
    const { response } = await screen({ text: "fdv under 200m" });

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("internal");
    expect(response.userMessage).toBe(
      "Something went wrong interpreting that. Try again.",
    );
    expect(state.events).toEqual([
      { kind: "interpret_error", errorType: "exception" },
    ]);
  });

  test("a model timeout maps to upstream_timeout", async () => {
    const timeout = new Error("The operation timed out.");
    timeout.name = "TimeoutError";
    state.replies = [timeout];
    const { response } = await screen({ text: "fdv under 200m" });
    expect(response.error?.code).toBe("upstream_timeout");
  });

  test("no API key: not_configured, nothing called", async () => {
    mockGemini(false);
    try {
      const { response } = await screen({ text: "fdv under 200m" });
      expect(response.error?.code).toBe("not_configured");
      expect(state.modelCalls.length).toBe(0);
    } finally {
      mockGemini(true);
    }
  });

  test("interpretOnly parses without scanning the market", async () => {
    state.replies = [
      modelJson({ filters: [{ metricId: "price_usd", op: "lt", value: 1 }] }),
    ];
    const { response } = await screen({
      text: "price under $1",
      interpretOnly: true,
    });

    expect(response.ok).toBe(true);
    expect(response.rows).toEqual([]);
    expect(state.convexQueries).toBe(0);
  });

  test("a watchlist universe restricts to the ids sent, and says so when none are", async () => {
    const reply = modelJson({
      filters: [{ metricId: "price_usd", op: "gt", value: 0 }],
      universe: "watchlist",
    });

    state.replies = [reply];
    const scoped = await screen({
      text: "my watchlist coins priced above 0",
      current: { coingeckoIds: ["coin-3", "coin-7", "coin-299", "not-a-coin"] },
    });
    expect(scoped.response.resultIds).toEqual(["coin-3", "coin-7", "coin-299"]);

    state.replies = [reply];
    const unscoped = await screen({
      text: "my watchlist coins priced above 0",
    });
    expect(unscoped.response.userMessage).toContain(
      "Screened the full market (no watchlist list was provided).",
    );
  });
});
