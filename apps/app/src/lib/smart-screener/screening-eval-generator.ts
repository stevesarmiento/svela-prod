import type {
  ExpectedFilter,
  SmartScreenerEvalCase,
  SmartScreenerEvalTag,
} from "./screening-evals";

/**
 * Combinatorial prompt generator for the smart-screener interpreter.
 *
 * The golden set in `screening-evals.ts` is hand-written; this composes
 * prompts from phrase tables (metric name × comparator wording × number
 * format, 1–3 clauses, optional sort and limit) so the expected DSL is known
 * BY CONSTRUCTION. Seeded, so a failing prompt can be replayed by seed.
 */

export type Rng = () => number;

/** mulberry32 — small deterministic PRNG so a run can be replayed by seed. */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick<T>(rng: Rng, items: ReadonlyArray<T>): T {
  return items[Math.floor(rng() * items.length)] as T;
}

interface Clause {
  text: string;
  filter: ExpectedFilter;
  kind: "market" | "technical" | "taker";
}

const ABOVE = ["over", "above", "more than", "greater than"] as const;
const BELOW = ["under", "below", "less than"] as const;

/** "over X" is satisfied by gt or gte (and "under" by lt or lte). */
function above(metricId: string, value: number): ExpectedFilter {
  return { metricId, op: "gt", opAnyOf: ["gt", "gte"], value };
}
function below(metricId: string, value: number): ExpectedFilter {
  return { metricId, op: "lt", opAnyOf: ["lt", "lte"], value };
}

const USD_AMOUNTS = [
  { text: "$5m", value: 5_000_000 },
  { text: "50 million", value: 50_000_000 },
  { text: "$200m", value: 200_000_000 },
  { text: "1 billion", value: 1_000_000_000 },
  { text: "$2.5b", value: 2_500_000_000 },
  { text: "$10bn", value: 10_000_000_000 },
] as const;

const USD_METRICS = [
  { id: "market_cap_usd", names: ["market cap", "mcap"] },
  { id: "volume_24h_usd", names: ["24h volume", "daily volume"] },
  { id: "fdv_usd", names: ["fdv", "fully diluted valuation"] },
] as const;

function compared(
  rng: Rng,
  metricId: string,
  subject: string,
  valueText: string,
  value: number,
): { text: string; filter: ExpectedFilter } {
  const isAbove = rng() < 0.5;
  const word = isAbove ? pick(rng, ABOVE) : pick(rng, BELOW);
  return {
    text: `${subject} ${word} ${valueText}`,
    filter: isAbove ? above(metricId, value) : below(metricId, value),
  };
}

/** One builder per metric, so a prompt never constrains the same metric twice. */
const CLAUSE_BUILDERS: ReadonlyArray<(rng: Rng) => Clause> = [
  ...USD_METRICS.map((metric) => (rng: Rng): Clause => {
    const amount = pick(rng, USD_AMOUNTS);
    return {
      ...compared(
        rng,
        metric.id,
        pick(rng, metric.names),
        amount.text,
        amount.value,
      ),
      kind: "market",
    };
  }),
  (rng) => {
    const price = pick(rng, [0.01, 0.5, 1, 10, 100]);
    return {
      ...compared(rng, "price_usd", "price", `$${price}`, price),
      kind: "market",
    };
  },
  (rng) => {
    const pct = pick(rng, [2, 5, 10, 20]);
    return rng() < 0.5
      ? {
          text: `up more than ${pct}% in the last 24h`,
          filter: above("price_change_24h_pct", pct),
          kind: "market",
        }
      : {
          text: `down more than ${pct}% in the last 24h`,
          filter: below("price_change_24h_pct", -pct),
          kind: "market",
        };
  },
  (rng) => {
    const rank = pick(rng, [50, 100, 200, 500]);
    return {
      text: `market cap rank ${pick(rng, BELOW)} ${rank}`,
      filter: below("market_cap_rank", rank),
      kind: "market",
    };
  },
  (rng) => {
    const pct = pick(rng, [5, 10, 15]);
    return {
      ...compared(rng, "range_24h_pct", "24h range", `${pct}%`, pct),
      kind: "market",
    };
  },
  (rng) => {
    if (rng() < 0.5) {
      const pct = pick(rng, [50, 70, 80, 90]);
      return {
        text: `more than ${pct}% below its all-time high`,
        filter: above("ath_drawdown_pct", pct),
        kind: "market",
      };
    }
    const pct = pick(rng, [10, 20]);
    return {
      text: `within ${pct}% of its all-time high`,
      filter: below("ath_drawdown_pct", pct),
      kind: "market",
    };
  },
  (rng) => {
    const pct = pick(rng, [100, 500, 1000]);
    return {
      text: `more than ${pct}% above its all-time low`,
      filter: above("atl_upside_pct", pct),
      kind: "market",
    };
  },
  (rng) => {
    const pct = pick(rng, [5, 10, 20, 30]);
    return rng() < 0.5
      ? {
          text: `7d return ${pick(rng, ABOVE)} ${pct}%`,
          filter: above("return_7d_pct", pct),
          kind: "technical",
        }
      : {
          text: `7d return ${pick(rng, BELOW)} -${pct}%`,
          filter: below("return_7d_pct", -pct),
          kind: "technical",
        };
  },
  (rng) => {
    const pct = pick(rng, [10, 25, 50]);
    return rng() < 0.5
      ? {
          text: `30d return ${pick(rng, ABOVE)} ${pct}%`,
          filter: above("return_30d_pct", pct),
          kind: "technical",
        }
      : {
          text: `monthly return ${pick(rng, BELOW)} -${pct}%`,
          filter: below("return_30d_pct", -pct),
          kind: "technical",
        };
  },
  (rng) => {
    const pct = pick(rng, [1, 2, 3, 5]);
    return {
      ...compared(rng, "volatility_7d_pct", "7d volatility", `${pct}%`, pct),
      kind: "technical",
    };
  },
  (rng) => {
    const pct = pick(rng, [52, 55, 60]);
    return {
      text: `taker buy ratio ${pick(rng, ABOVE)} ${pct}%`,
      filter: above("taker_buy_ratio", pct / 100),
      kind: "taker",
    };
  },
  (rng) => {
    const amount = pick(rng, USD_AMOUNTS.slice(0, 3));
    return {
      text: `taker net buy ${pick(rng, ABOVE)} ${amount.text}`,
      filter: above("taker_net_buy_usd", amount.value),
      kind: "taker",
    };
  },
];

/**
 * The system prompt tells the model to pair a lowest-volatility sort with a
 * 0.1% floor (pegged stablecoins are never what "least volatile" means). It
 * applies that to a plain "lowest volatility first" only some of the time, so
 * both encodings are accepted.
 */
const VOLATILITY_FLOOR: ExpectedFilter = {
  metricId: "volatility_7d_pct",
  op: "gt",
  opAnyOf: ["gt", "gte"],
  value: 0.1,
};

const SORT_CLAUSES: ReadonlyArray<{
  text: string;
  sort: { metricId: string; order: "asc" | "desc" };
  /** A filter the model may legitimately add alongside this sort. */
  optionalFilter?: ExpectedFilter;
}> = [
  {
    text: "sorted by 24h volume, highest first",
    sort: { metricId: "volume_24h_usd", order: "desc" },
  },
  {
    text: "sorted by market cap, smallest first",
    sort: { metricId: "market_cap_usd", order: "asc" },
  },
  {
    text: "biggest 24h gainers first",
    sort: { metricId: "price_change_24h_pct", order: "desc" },
  },
  {
    text: "sorted by 7d return descending",
    sort: { metricId: "return_7d_pct", order: "desc" },
  },
  {
    text: "lowest 7d volatility first",
    sort: { metricId: "volatility_7d_pct", order: "asc" },
    optionalFilter: VOLATILITY_FLOOR,
  },
  {
    text: "sorted by fdv ascending",
    sort: { metricId: "fdv_usd", order: "asc" },
  },
];

const LIMIT_CLAUSES = [
  { text: "limit 10", limit: 10 },
  { text: "show 25 results", limit: 25 },
  { text: "only 50 results", limit: 50 },
] as const;

const PREFIXES = ["", "", "screen for ", "find coins: "] as const;
const JOINERS = [", ", " and ", "; "] as const;

/** Taker clauses are opt-in: they only resolve when derivatives data exists. */
export function generateSmartScreenerEvalCases(args: {
  count: number;
  seed: number;
  includeTaker?: boolean;
}): Array<SmartScreenerEvalCase> {
  const rng = seededRng(args.seed);
  const cases: Array<SmartScreenerEvalCase> = [];

  for (let i = 0; i < args.count; i += 1) {
    const clauseCount = pick(rng, [1, 2, 2, 3]);
    const clauses: Array<Clause> = [];
    const used = new Set<string>();
    while (clauses.length < clauseCount) {
      const clause = pick(rng, CLAUSE_BUILDERS)(rng);
      if (clause.kind === "taker" && !args.includeTaker) continue;
      if (used.has(clause.filter.metricId)) continue;
      used.add(clause.filter.metricId);
      clauses.push(clause);
    }

    const sortClause = rng() < 0.5 ? pick(rng, SORT_CLAUSES) : null;
    const limitClause = rng() < 0.3 ? pick(rng, LIMIT_CLAUSES) : null;

    const joiner = pick(rng, JOINERS);
    const prompt = `${pick(rng, PREFIXES)}${[
      clauses.map((c) => c.text).join(joiner),
      sortClause?.text,
      limitClause?.text,
    ]
      .filter(Boolean)
      .join(", ")}`;

    const kinds = new Set(clauses.map((c) => c.kind));
    const tags: Array<SmartScreenerEvalTag> =
      kinds.size > 1 ? ["mixed"] : [clauses[0]?.kind ?? "market"];
    if (sortClause) tags.push("sort");

    const expectation = (filters: ReadonlyArray<ExpectedFilter>) => ({
      filters,
      filtersExact: true,
      ...(sortClause ? { sort: { ...sortClause.sort } } : {}),
      ...(limitClause ? { limit: limitClause.limit } : {}),
      minConfidence: 0.6,
    });
    const filters = clauses.map((c) => c.filter);
    const optional = sortClause?.optionalFilter;

    cases.push({
      id: `gen-${args.seed}-${i}`,
      prompt,
      tags,
      expect: expectation(filters),
      ...(optional
        ? {
            expectAnyOf: [
              expectation(filters),
              expectation([...filters, optional]),
            ],
          }
        : {}),
    });
  }

  return cases;
}
