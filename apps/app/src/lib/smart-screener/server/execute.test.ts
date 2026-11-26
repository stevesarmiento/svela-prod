/// <reference types="bun" />

/**
 * Differential + combinatorial tests for the screening engine.
 *
 * `executeScreeningDsl` runs against a FAKE Convex backed by a seeded synthetic
 * universe (5,400 coins: missing fields, duplicate ranks, partial derivatives
 * coverage), and every result is compared with an ORACLE written independently
 * from the spec — its own metric formulas, a plain filter → sort → slice over
 * the whole universe, no paging and no early exit.
 *
 * Coverage: every metric × every operator, every metric as a sort key in both
 * directions, and a few thousand random multi-filter combinations (limits,
 * taker scoping, restricted universes). No network, no LLM — runs in `bun test`.
 */

import { describe, expect, mock, test } from "bun:test";
import { getFunctionName } from "convex/server";

import type { CoingeckoMarketRowLike } from "../metric-catalog";
import { SMART_SCREENER_METRIC_IDS } from "../metric-registry";
import {
  type ScreenFilterOp,
  type ScreeningDsl,
  ScreeningDslSchema,
} from "../screening-dsl";
import { TAKER_RANGES } from "../taker-metrics";

// ---------------------------------------------------------------- seeded rng

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: ReadonlyArray<T>): T {
  return items[Math.floor(rng() * items.length)] as T;
}

// ------------------------------------------------------- synthetic universe

interface TakerSide {
  buyRatio: number;
  sellRatio: number;
  buyVolumeUsd: number;
  sellVolumeUsd: number;
  totalVolumeUsd: number;
}

interface TakerSnapshot {
  overall: TakerSide;
  exchanges: Array<TakerSide & { exchange: string }>;
  stale: boolean;
}

const UNIVERSE_SIZE = 5400; // > the engine's 5,000-row scan cap
const SCAN_CAP = 5000;
const TAKER_CAP = 500;
const PAGE = 500;

function buildTakerSide(rng: () => number, zeroToOneScale: boolean): TakerSide {
  const buyPct = 30 + rng() * 40;
  const total = 10 ** (3 + rng() * 6);
  const buy = (total * buyPct) / 100;
  return {
    // CoinGlass emits 0–100; a few rows use 0..1 to cover the tolerant read.
    buyRatio: zeroToOneScale ? buyPct / 100 : buyPct,
    sellRatio: zeroToOneScale ? 1 - buyPct / 100 : 100 - buyPct,
    buyVolumeUsd: buy,
    sellVolumeUsd: total - buy,
    totalVolumeUsd: total,
  };
}

function buildUniverse(seed: number): {
  rows: Array<CoingeckoMarketRowLike>;
  taker: Map<string, TakerSnapshot>;
} {
  const rng = mulberry32(seed);
  const rows: Array<CoingeckoMarketRowLike> = [];
  const taker = new Map<string, TakerSnapshot>();
  const missing = (p: number) => rng() < p;

  let rank = 0;
  for (let i = 0; i < UNIVERSE_SIZE; i += 1) {
    // ~12% of rows repeat the previous rank (stale rows keep the rank they
    // last held), and ties are FORCED across the first page boundaries.
    const forcedTie = i > 0 && (i % PAGE === 0 || i % PAGE === 1);
    if (i === 0 || !(forcedTie || rng() < 0.12)) rank += 1;

    const price = 10 ** (-6 + rng() * 11);
    const pct24h = rng() < 0.02 ? 0 : (rng() - 0.5) * 40;
    const marketCap = 10 ** (5 + rng() * 7);
    const swing = rng() * 0.1;
    const invertedRange = rng() < 0.03;
    const low = price * (1 - swing);
    const high = price * (1 + swing);

    const row: CoingeckoMarketRowLike = {
      coingeckoId: `coin-${i}`,
      symbol: `c${i}`,
      name: `Coin ${i}`,
      image: "",
      marketCapRank: rank,
      currentPrice: missing(0.03) ? undefined : price,
      marketCap: missing(0.05) ? undefined : marketCap,
      fullyDilutedValuation: missing(0.1)
        ? undefined
        : marketCap * (1 + rng() * 4),
      totalVolume: missing(0.05) ? undefined : 10 ** (2 + rng() * 8),
      high24h: missing(0.06) ? undefined : invertedRange ? low : high,
      low24h: missing(0.06) ? undefined : invertedRange ? high : low,
      priceChange24h: missing(0.06) ? undefined : (price * pct24h) / 100,
      priceChangePercentage24h: missing(0.06) ? undefined : pct24h,
      marketCapChange24h: missing(0.08)
        ? undefined
        : (marketCap * pct24h) / 100,
      marketCapChangePercentage24h: missing(0.08) ? undefined : pct24h * 0.9,
      ath: missing(0.05)
        ? undefined
        : rng() < 0.02
          ? 0
          : price * (1 + rng() * 9),
      atl: missing(0.05) ? undefined : rng() < 0.02 ? 0 : price * rng(),
      return7dPct: missing(0.25) ? undefined : (rng() - 0.5) * 80,
      return30dPct: missing(0.25) ? undefined : (rng() - 0.5) * 200,
      volatility7dPct: missing(0.25) ? undefined : rng() * 12,
      updatedAt: 1_700_000_000_000 + i,
    };
    rows.push(row);

    if (rng() < 0.6) {
      const scale = rng() < 0.05;
      const exchanges: TakerSnapshot["exchanges"] = [];
      if (rng() < 0.7)
        exchanges.push({ exchange: "Binance", ...buildTakerSide(rng, scale) });
      if (rng() < 0.5)
        exchanges.push({ exchange: "OKX", ...buildTakerSide(rng, scale) });
      taker.set(row.coingeckoId, {
        overall: buildTakerSide(rng, scale),
        exchanges,
        stale: rng() < 0.2,
      });
    }
  }
  return { rows, taker };
}

const UNIVERSE = buildUniverse(20261124);
/** The table as the rank index serves it (stable: ties keep insertion order). */
const BY_RANK = UNIVERSE.rows
  .slice()
  .sort((a, b) => (a.marketCapRank ?? 0) - (b.marketCapRank ?? 0));

// ------------------------------------------------------------- fake convex

const mutationCalls: Array<{ name: string; args: Record<string, unknown> }> =
  [];
let queryCalls = 0;

const fakeConvex = {
  query: async (ref: unknown, args: Record<string, unknown>) => {
    queryCalls += 1;
    const name = getFunctionName(ref as never);

    if (name === "coingeckoMarkets:getMarketDataPageByRank") {
      const minRank = args.minRank as number;
      let lo = 0;
      let hi = BY_RANK.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((BY_RANK[mid]?.marketCapRank ?? 0) < minRank) lo = mid + 1;
        else hi = mid;
      }
      return BY_RANK.slice(lo, lo + (args.limit as number));
    }

    if (name === "coinglassReads:getTakerBuySellSnapshotsByCoinsBatch") {
      const coins = args.coins as Array<{
        coingeckoId: string;
        symbol: string;
      }>;
      if (coins.length > TAKER_CAP) throw new Error("taker batch over cap");
      return coins.map((coin) => {
        const snap = UNIVERSE.taker.get(coin.coingeckoId);
        return {
          coingeckoId: coin.coingeckoId,
          symbol: coin.symbol,
          data: snap
            ? { overall: snap.overall, exchanges: snap.exchanges }
            : null,
          lastUpdated: 1_700_000_000_000,
          stale: snap?.stale ?? false,
        };
      });
    }

    throw new Error(`unexpected convex query: ${name}`);
  },
  mutation: async (ref: unknown, args: Record<string, unknown>) => {
    mutationCalls.push({ name: getFunctionName(ref as never), args });
    return { scheduled: true, reason: "scheduled" };
  },
};

mock.module("@/lib/convex-server", () => ({
  convex: fakeConvex,
  getServerToken: () => "test-token",
}));

const { executeScreeningDsl } = await import("./execute");

// ------------------------------------------------------------------ oracle

function num(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

/** Metric definitions restated from the catalog docs — NOT imported from it. */
const ORACLE_METRICS: Record<
  string,
  (row: CoingeckoMarketRowLike, taker: TakerSide | null) => number | null
> = {
  price_usd: (r) => num(r.currentPrice),
  market_cap_usd: (r) => num(r.marketCap),
  volume_24h_usd: (r) => num(r.totalVolume),
  fdv_usd: (r) => num(r.fullyDilutedValuation),
  market_cap_rank: (r) => num(r.marketCapRank),
  price_change_24h_pct: (r) => num(r.priceChangePercentage24h),
  market_cap_change_24h_pct: (r) => num(r.marketCapChangePercentage24h),
  price_change_24h_usd: (r) => num(r.priceChange24h),
  market_cap_change_24h_usd: (r) => num(r.marketCapChange24h),
  range_24h_pct: (r) => {
    const [high, low, price] = [
      num(r.high24h),
      num(r.low24h),
      num(r.currentPrice),
    ];
    if (high == null || low == null || price == null) return null;
    if (price <= 0 || high < low) return null;
    return ((high - low) / price) * 100;
  },
  ath_drawdown_pct: (r) => {
    const [ath, price] = [num(r.ath), num(r.currentPrice)];
    if (ath == null || price == null || ath <= 0) return null;
    return ((ath - price) / ath) * 100;
  },
  atl_upside_pct: (r) => {
    const [atl, price] = [num(r.atl), num(r.currentPrice)];
    if (atl == null || price == null || atl <= 0) return null;
    return ((price - atl) / atl) * 100;
  },
  return_7d_pct: (r) => num(r.return7dPct),
  return_30d_pct: (r) => num(r.return30dPct),
  volatility_7d_pct: (r) => num(r.volatility7dPct),
  taker_buy_ratio: (_r, t) =>
    t ? (t.buyRatio > 1.5 ? t.buyRatio / 100 : t.buyRatio) : null,
  taker_buy_volume_usd: (_r, t) => (t ? t.buyVolumeUsd : null),
  taker_sell_volume_usd: (_r, t) => (t ? t.sellVolumeUsd : null),
  taker_total_volume_usd: (_r, t) => (t ? t.totalVolumeUsd : null),
  taker_net_buy_usd: (_r, t) => (t ? t.buyVolumeUsd - t.sellVolumeUsd : null),
};

const isTakerMetric = (id: string) => id.startsWith("taker_");
const MARKET_METRIC_IDS = SMART_SCREENER_METRIC_IDS.filter(
  (id) => !isTakerMetric(id),
);

function scopedTaker(row: CoingeckoMarketRowLike, dsl: ScreeningDsl) {
  const snap = UNIVERSE.taker.get(row.coingeckoId);
  if (!snap) return null;
  const exchange = dsl.takerContext?.exchange?.trim().toLowerCase();
  if (!exchange) return snap.overall;
  return (
    snap.exchanges.find((ex) => ex.exchange.toLowerCase() === exchange) ??
    snap.overall
  );
}

function holds(op: ScreenFilterOp, left: number, right: number): boolean {
  if (op === "gt") return left > right;
  if (op === "gte") return left >= right;
  if (op === "lt") return left < right;
  if (op === "lte") return left <= right;
  return left === right;
}

function dslMetrics(dsl: ScreeningDsl): Array<string> {
  const ids = dsl.filters.map((f) => f.metricId);
  if (dsl.sort) ids.push(dsl.sort.metricId);
  return ids;
}

interface Expected {
  ids: Array<string>;
  scanned: number;
  matched: number;
  takerRequested: number;
  takerMissing: number;
  takerWarmups: number;
}

function oracle(
  dsl: ScreeningDsl,
  restrictIds: ReadonlySet<string> | null,
): Expected {
  const universe = BY_RANK.slice(0, SCAN_CAP);
  const metric = (id: string) => {
    const fn = ORACLE_METRICS[id];
    if (!fn) throw new Error(`oracle has no definition for ${id}`);
    return fn;
  };
  const passes = (
    row: CoingeckoMarketRowLike,
    taker: TakerSide | null,
    filters: ScreeningDsl["filters"],
  ) =>
    filters.every((f) => {
      const value = metric(f.metricId)(row, taker);
      return value != null && holds(f.op, value, f.value);
    });

  const marketFilters = dsl.filters.filter((f) => !isTakerMetric(f.metricId));
  const takerFilters = dsl.filters.filter((f) => isTakerMetric(f.metricId));
  const needsTaker = dslMetrics(dsl).some(isTakerMetric);

  // Every row that survives the universe restriction + market filters, with
  // its position in rank order (for the scan-accounting expectations).
  const marketMatches: Array<{ row: CoingeckoMarketRowLike; index: number }> =
    [];
  universe.forEach((row, index) => {
    if (restrictIds && !restrictIds.has(row.coingeckoId)) return;
    if (passes(row, null, marketFilters)) marketMatches.push({ row, index });
  });

  const sorted = (rows: Array<CoingeckoMarketRowLike>) => {
    const sort = dsl.sort;
    if (!sort) return rows;
    const value = (row: CoingeckoMarketRowLike) =>
      metric(sort.metricId)(row, needsTaker ? scopedTaker(row, dsl) : null);
    return rows.slice().sort((a, b) => {
      const [av, bv] = [value(a), value(b)];
      if (av == null || bv == null)
        return av == null ? (bv == null ? 0 : 1) : -1;
      return sort.order === "desc" ? bv - av : av - bv;
    });
  };

  const scanStoppedAt = (cap: number) =>
    marketMatches.length >= cap
      ? (marketMatches[cap - 1]?.index ?? 0) + 1
      : universe.length;

  if (needsTaker) {
    const candidates = marketMatches.slice(0, TAKER_CAP).map((m) => m.row);
    const snaps = candidates.map((row) => UNIVERSE.taker.get(row.coingeckoId));
    const missing = snaps.filter((s) => !s).length;
    const stale = snaps.filter((s) => s?.stale).length;
    const matched = candidates.filter((row) =>
      passes(row, scopedTaker(row, dsl), takerFilters),
    );
    return {
      ids: sorted(matched)
        .slice(0, dsl.limit)
        .map((r) => r.coingeckoId),
      scanned: scanStoppedAt(TAKER_CAP),
      matched: matched.length,
      takerRequested: candidates.length,
      takerMissing: missing,
      takerWarmups: Math.min(25, missing + stale),
    };
  }

  const rankOrdered =
    !dsl.sort ||
    (dsl.sort.metricId === "market_cap_rank" && dsl.sort.order === "asc");
  const all = marketMatches.map((m) => m.row);
  return {
    ids: sorted(all)
      .slice(0, dsl.limit)
      .map((r) => r.coingeckoId),
    scanned: rankOrdered ? scanStoppedAt(dsl.limit) : universe.length,
    matched: rankOrdered ? Math.min(dsl.limit, all.length) : all.length,
    takerRequested: 0,
    takerMissing: 0,
    takerWarmups: 0,
  };
}

// --------------------------------------------------------------- generators

const OPS: ReadonlyArray<ScreenFilterOp> = ["gt", "gte", "lt", "lte"];
const LIMITS = [1, 5, 10, 25, 100, 250, 500] as const;
const QUANTILES = [0.02, 0.25, 0.5, 0.75, 0.98] as const;

/** Sorted non-null values of each metric over the universe (overall taker scope). */
const VALUES_BY_METRIC = new Map<string, Array<number>>(
  SMART_SCREENER_METRIC_IDS.map((id) => {
    const fn = ORACLE_METRICS[id];
    const values = fn
      ? UNIVERSE.rows.flatMap((row) => {
          const v = fn(
            row,
            UNIVERSE.taker.get(row.coingeckoId)?.overall ?? null,
          );
          return v == null ? [] : [v];
        })
      : [];
    return [id, values.sort((a, b) => a - b)];
  }),
);

function quantile(metricId: string, q: number): number {
  const values = VALUES_BY_METRIC.get(metricId) ?? [];
  return values[Math.floor(q * (values.length - 1))] ?? 0;
}

function dsl(input: unknown): ScreeningDsl {
  return ScreeningDslSchema.parse(input);
}

function randomFilter(rng: () => number) {
  const metricId = pick(rng, SMART_SCREENER_METRIC_IDS);
  // `eq` only ever matches on a value that exists, so it gets one.
  const op: ScreenFilterOp = rng() < 0.08 ? "eq" : pick(rng, OPS);
  // Thresholds are real values from the universe, so gte/lte/eq boundaries
  // are hit exactly and selectivity ranges from "nearly all" to "nearly none".
  return { metricId, op, value: quantile(metricId, rng()) };
}

function randomCase(rng: () => number): {
  dsl: ScreeningDsl;
  restrictIds: Set<string> | null;
} {
  const filterCount = pick(rng, [0, 1, 1, 2, 2, 3, 4]);
  const filters = Array.from({ length: filterCount }, () => randomFilter(rng));
  const sort =
    rng() < 0.65
      ? {
          metricId: pick(rng, SMART_SCREENER_METRIC_IDS),
          order: pick(rng, ["asc", "desc"] as const),
        }
      : null;
  const takerContext =
    rng() < 0.4
      ? {
          range: pick(rng, TAKER_RANGES),
          // "Kraken" is on no snapshot: scoping falls back to overall.
          exchange: pick(rng, [null, "Binance", "binance", " OKX ", "Kraken"]),
        }
      : null;
  const restrictIds =
    rng() < 0.15
      ? new Set(
          Array.from(
            { length: 300 },
            () => pick(rng, UNIVERSE.rows).coingeckoId,
          ),
        )
      : null;
  return {
    dsl: dsl({ filters, sort, limit: pick(rng, LIMITS), takerContext }),
    restrictIds,
  };
}

async function expectMatchesOracle(
  parsed: ScreeningDsl,
  restrictIds: ReadonlySet<string> | null = null,
): Promise<void> {
  mutationCalls.length = 0;
  const expected = oracle(parsed, restrictIds);
  const actual = await executeScreeningDsl({ dsl: parsed, restrictIds });
  const label = JSON.stringify({ dsl: parsed, restricted: restrictIds?.size });

  expect(actual.resultIds, label).toEqual(expected.ids);
  expect(
    actual.rows.map((r) => r.coingeckoId),
    label,
  ).toEqual(expected.ids);
  expect(actual.coverage.scanned, label).toBe(expected.scanned);
  expect(actual.coverage.matched, label).toBe(expected.matched);
  expect(actual.coverage.takerCoinsRequested, label).toBe(
    expected.takerRequested,
  );
  expect(actual.coverage.takerCoinsMissing, label).toBe(expected.takerMissing);
  expect(actual.coverage.takerWarmupRequestedCount, label).toBe(
    expected.takerWarmups,
  );

  // The per-row metric values the client renders agree with the oracle's.
  const first = actual.rows[0];
  const source = first
    ? UNIVERSE.rows.find((r) => r.coingeckoId === first.coingeckoId)
    : undefined;
  if (first && source) {
    const needsTaker = dslMetrics(parsed).some(isTakerMetric);
    for (const id of new Set(dslMetrics(parsed))) {
      const want = ORACLE_METRICS[id]?.(
        source,
        needsTaker ? scopedTaker(source, parsed) : null,
      );
      expect(first.metrics?.[id] ?? null, `${label} metric ${id}`).toBe(
        want ?? null,
      );
    }
  }
}

// -------------------------------------------------------------------- tests

describe("executeScreeningDsl vs oracle", () => {
  test("the oracle defines every metric in the registry", () => {
    expect(Object.keys(ORACLE_METRICS).sort()).toEqual(
      [...SMART_SCREENER_METRIC_IDS].sort(),
    );
  });

  test("every metric × operator × threshold (single filter)", async () => {
    let cases = 0;
    for (const metricId of SMART_SCREENER_METRIC_IDS) {
      for (const op of [...OPS, "eq"] as const) {
        for (const q of QUANTILES) {
          await expectMatchesOracle(
            dsl({
              filters: [{ metricId, op, value: quantile(metricId, q) }],
              // Sorted => full scan, so `matched` is the true match count.
              sort: { metricId: "volume_24h_usd", order: "desc" },
              limit: 500,
            }),
          );
          cases += 1;
        }
      }
    }
    expect(cases).toBe(SMART_SCREENER_METRIC_IDS.length * 5 * 5);
  }, 60_000);

  test("every metric as sort key, both directions, with and without a filter", async () => {
    for (const metricId of SMART_SCREENER_METRIC_IDS) {
      for (const order of ["asc", "desc"] as const) {
        for (const limit of [1, 10, 500]) {
          await expectMatchesOracle(
            dsl({ filters: [], sort: { metricId, order }, limit }),
          );
          await expectMatchesOracle(
            dsl({
              filters: [
                {
                  metricId: "volume_24h_usd",
                  op: "gt",
                  value: quantile("volume_24h_usd", 0.5),
                },
              ],
              sort: { metricId, order },
              limit,
            }),
          );
        }
      }
    }
  }, 60_000);

  test("3,000 random filter / sort / limit / scope combinations", async () => {
    const rng = mulberry32(7);
    for (let i = 0; i < 3000; i += 1) {
      const c = randomCase(rng);
      await expectMatchesOracle(c.dsl, c.restrictIds);
    }
  }, 120_000);
});

describe("executeScreeningDsl invariants", () => {
  test("a sorted screen returns the GLOBAL top N, not the largest N re-sorted", async () => {
    const parsed = dsl({
      filters: [],
      sort: { metricId: "price_change_24h_pct", order: "desc" },
      limit: 5,
    });
    const result = await executeScreeningDsl({
      dsl: parsed,
      restrictIds: null,
    });

    const globalTop = BY_RANK.slice(0, SCAN_CAP)
      .filter((r) => typeof r.priceChangePercentage24h === "number")
      .sort(
        (a, b) =>
          (b.priceChangePercentage24h ?? 0) - (a.priceChangePercentage24h ?? 0),
      )
      .slice(0, 5)
      .map((r) => r.coingeckoId);
    const largestFive = BY_RANK.slice(0, 5).map((r) => r.coingeckoId);

    expect(result.resultIds).toEqual(globalTop);
    expect([...result.resultIds].sort()).not.toEqual([...largestFive].sort());
    expect(result.coverage.scanned).toBe(SCAN_CAP);
  });

  test("an unsorted screen stops at `limit` matches (rank order is the output order)", async () => {
    queryCalls = 0;
    const result = await executeScreeningDsl({
      dsl: dsl({ filters: [], limit: 10 }),
      restrictIds: null,
    });
    expect(result.resultIds).toEqual(
      BY_RANK.slice(0, 10).map((r) => r.coingeckoId),
    );
    expect(result.coverage.scanned).toBe(10);
    expect(queryCalls).toBe(1);
  });

  test("rows tied on rank across a page boundary are all scanned", async () => {
    const boundaryRank = BY_RANK[PAGE - 1]?.marketCapRank ?? 0;
    const tied = BY_RANK.filter((r) => r.marketCapRank === boundaryRank);
    // The fixture forces this tie to straddle rows 499 | 500.
    expect(BY_RANK[PAGE]?.marketCapRank).toBe(boundaryRank);

    const result = await executeScreeningDsl({
      dsl: dsl({
        filters: [
          { metricId: "market_cap_rank", op: "eq", value: boundaryRank },
        ],
        sort: { metricId: "market_cap_rank", order: "desc" },
      }),
      restrictIds: null,
    });
    expect([...result.resultIds].sort()).toEqual(
      tied.map((r) => r.coingeckoId).sort(),
    );
  });

  test("never scans past 5,000 rows and never returns a row twice", async () => {
    const result = await executeScreeningDsl({
      dsl: dsl({
        filters: [],
        sort: { metricId: "market_cap_rank", order: "desc" },
        limit: 500,
      }),
      restrictIds: null,
    });
    const allowed = new Set(
      BY_RANK.slice(0, SCAN_CAP).map((r) => r.coingeckoId),
    );
    expect(result.coverage.scanned).toBe(SCAN_CAP);
    expect(new Set(result.resultIds).size).toBe(result.resultIds.length);
    expect(result.resultIds.every((id) => allowed.has(id))).toBe(true);
  });

  test("missing values fail filters, are counted, and sort last in both directions", async () => {
    const withNulls = new Set(BY_RANK.slice(0, 400).map((r) => r.coingeckoId));
    const nullCount = BY_RANK.slice(0, 400).filter(
      (r) => typeof r.fullyDilutedValuation !== "number",
    ).length;
    expect(nullCount).toBeGreaterThan(0);

    for (const order of ["asc", "desc"] as const) {
      const sorted = await executeScreeningDsl({
        dsl: dsl({
          filters: [],
          sort: { metricId: "fdv_usd", order },
          limit: 500,
        }),
        restrictIds: withNulls,
      });
      const values = sorted.rows.map((r) => r.metrics?.fdv_usd ?? null);
      expect(values.length).toBe(400);
      expect(values.slice(0, 400 - nullCount).every((v) => v != null)).toBe(
        true,
      );
      expect(values.slice(400 - nullCount).every((v) => v == null)).toBe(true);
    }

    const filtered = await executeScreeningDsl({
      dsl: dsl({
        filters: [{ metricId: "fdv_usd", op: "gte", value: 0 }],
        sort: { metricId: "fdv_usd", order: "asc" },
        limit: 500,
      }),
      restrictIds: withNulls,
    });
    expect(filtered.rows.length).toBe(400 - nullCount);
    // Restricted-out rows are skipped before scoring, so only the 400 count.
    expect(filtered.coverage.missingByMetricId.fdv_usd).toBe(nullCount);
  });

  test("gt v, lte v and missing partition the universe for every market metric", async () => {
    for (const metricId of MARKET_METRIC_IDS) {
      const value = quantile(metricId, 0.5);
      const sort = { metricId: "price_usd", order: "asc" } as const;
      const above = await executeScreeningDsl({
        dsl: dsl({
          filters: [{ metricId, op: "gt", value }],
          sort,
          limit: 500,
        }),
        restrictIds: null,
      });
      const below = await executeScreeningDsl({
        dsl: dsl({
          filters: [{ metricId, op: "lte", value }],
          sort,
          limit: 500,
        }),
        restrictIds: null,
      });
      const missing = above.coverage.missingByMetricId[metricId] ?? 0;
      expect(below.coverage.missingByMetricId[metricId] ?? 0).toBe(missing);
      expect(
        above.coverage.matched + below.coverage.matched + missing,
        metricId,
      ).toBe(SCAN_CAP);
    }
  });

  test("filter order never changes the result", async () => {
    const rng = mulberry32(99);
    for (let i = 0; i < 200; i += 1) {
      const filters = Array.from({ length: 3 }, () => randomFilter(rng));
      const sort = { metricId: "market_cap_usd", order: "desc" } as const;
      const forward = await executeScreeningDsl({
        dsl: dsl({ filters, sort, limit: 100 }),
        restrictIds: null,
      });
      const reversed = await executeScreeningDsl({
        dsl: dsl({ filters: filters.slice().reverse(), sort, limit: 100 }),
        restrictIds: null,
      });
      expect(reversed.resultIds).toEqual(forward.resultIds);
    }
  });

  test("tightening a threshold only ever removes rows", async () => {
    const sort = { metricId: "volume_24h_usd", order: "desc" } as const;
    for (const metricId of MARKET_METRIC_IDS) {
      let previous: Set<string> | null = null;
      for (const q of QUANTILES) {
        const result = await executeScreeningDsl({
          dsl: dsl({
            filters: [{ metricId, op: "gte", value: quantile(metricId, q) }],
            sort,
            limit: 500,
          }),
          restrictIds: new Set(BY_RANK.slice(0, 450).map((r) => r.coingeckoId)),
        });
        const ids = new Set(result.resultIds);
        if (previous) {
          const wider = previous;
          expect(
            [...ids].every((id) => wider.has(id)),
            metricId,
          ).toBe(true);
        }
        previous = ids;
      }
    }
  });

  test("taker screens: uncovered coins are excluded and at most 25 warmups fire", async () => {
    mutationCalls.length = 0;
    const result = await executeScreeningDsl({
      dsl: dsl({
        filters: [{ metricId: "taker_buy_ratio", op: "gt", value: 0.5 }],
        sort: { metricId: "taker_net_buy_usd", order: "desc" },
        limit: 50,
        takerContext: { range: "4h", exchange: "Binance" },
      }),
      restrictIds: null,
    });

    expect(result.coverage.takerCoinsRequested).toBe(TAKER_CAP);
    expect(result.coverage.takerCoinsMissing).toBeGreaterThan(0);
    expect(result.rows.length).toBe(50);
    for (const row of result.rows) {
      expect(UNIVERSE.taker.has(row.coingeckoId)).toBe(true);
      expect(row.metrics?.taker_buy_ratio ?? 0).toBeGreaterThan(0.5);
    }
    expect(mutationCalls.length).toBe(25);
    expect(
      mutationCalls.every(
        (c) =>
          c.name ===
            "coinglassWarmup:requestTakerBuySellExchangeListSnapshotRefresh" &&
          c.args.range === "4h",
      ),
    ).toBe(true);
  });

  test("an under-filled full-universe scan requests a deeper market warmup", async () => {
    mutationCalls.length = 0;
    const result = await executeScreeningDsl({
      dsl: dsl({ filters: [{ metricId: "price_usd", op: "lt", value: 0 }] }),
      restrictIds: null,
    });
    expect(result.resultIds).toEqual([]);
    expect(result.coverage.warmupScheduled).toBe(true);
    expect(mutationCalls.map((c) => c.name)).toEqual([
      "coingeckoWarmup:requestTopMarketsRefresh",
    ]);
  });
});
