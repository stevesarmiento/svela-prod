/// <reference types="bun" />

import { describe, expect, test } from "bun:test";

import { getSmartScreenerMetric } from "./metric-registry";
import { generateSmartScreenerEvalCases } from "./screening-eval-generator";
import { ScreeningDslSchema } from "./screening-dsl";

describe("generateSmartScreenerEvalCases", () => {
  const cases = generateSmartScreenerEvalCases({
    count: 500,
    seed: 1,
    includeTaker: true,
  });

  test("is deterministic for a seed and varies across seeds", () => {
    const again = generateSmartScreenerEvalCases({
      count: 500,
      seed: 1,
      includeTaker: true,
    });
    const other = generateSmartScreenerEvalCases({ count: 500, seed: 2 });
    expect(again).toEqual(cases);
    expect(other.map((c) => c.prompt)).not.toEqual(cases.map((c) => c.prompt));
  });

  test("every expectation is a DSL the engine accepts unchanged", () => {
    for (const c of cases) {
      const parsed = ScreeningDslSchema.safeParse({
        filters: (c.expect.filters ?? []).map((f) => ({
          metricId: f.metricId,
          op: f.op,
          value: f.value,
        })),
        sort: c.expect.sort ?? null,
        limit: c.expect.limit,
      });
      expect(parsed.success, c.prompt).toBe(true);
      if (!parsed.success) continue;
      // Canonical already: no unit normalization may move an expected value.
      expect(parsed.data.filters.map((f) => f.value)).toEqual(
        (c.expect.filters ?? []).map((f) => f.value),
      );
    }
  });

  test("a prompt never constrains one metric twice and covers the catalog", () => {
    const seen = new Set<string>();
    for (const c of cases) {
      const ids = (c.expect.filters ?? []).map((f) => f.metricId);
      expect(new Set(ids).size, c.prompt).toBe(ids.length);
      for (const id of ids) seen.add(id);
    }
    // 12 market/technical metrics + 2 taker metrics have phrase tables.
    expect(seen.size).toBe(14);
    for (const id of seen) expect(getSmartScreenerMetric(id)).not.toBeNull();
  });

  test("taker clauses are opt-in", () => {
    const withoutTaker = generateSmartScreenerEvalCases({
      count: 300,
      seed: 5,
    });
    const usesTaker = withoutTaker.some((c) =>
      (c.expect.filters ?? []).some((f) => f.metricId.startsWith("taker_")),
    );
    expect(usesTaker).toBe(false);
  });
});
