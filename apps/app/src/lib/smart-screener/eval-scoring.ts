import type { ExpectedFilter, SmartScreenerEvalCase } from "./screening-evals";

/**
 * Scoring for smart-screener interpretation evals: does a parsed DSL satisfy a
 * case's expectation? Shared by the golden-prompt harness
 * (`scripts/eval-smart-screener.ts`) and the live sweep
 * (`scripts/sweep-screener.ts`).
 */

export interface ParsedDsl {
  filters: Array<{ metricId: string; op: string; value: number }>;
  sort: { metricId: string; order: string } | null;
  limit: number;
  universe: string;
  takerContext: { range: string; exchange: string | null } | null;
}

export interface ScreenResponse {
  ok: boolean;
  confidence: number;
  dsl: ParsedDsl;
  error?: { code: string; message: string };
}

function filterMatches(
  expected: ExpectedFilter,
  actual: ParsedDsl["filters"][number],
): boolean {
  if (expected.metricId !== actual.metricId) return false;
  const acceptedOps = expected.opAnyOf ?? [expected.op];
  if (!acceptedOps.includes(actual.op as (typeof acceptedOps)[number]))
    return false;
  const tolerance = expected.tolerancePct ?? 1; // default 1% wiggle
  if (expected.value === 0) return actual.value === 0;
  const deviationPct =
    Math.abs((actual.value - expected.value) / expected.value) * 100;
  return deviationPct <= tolerance;
}

export function scoreCase(
  c: SmartScreenerEvalCase,
  res: ScreenResponse,
): Array<string> {
  // Alternative encodings: pass when ANY variant scores clean.
  if (c.expectAnyOf && c.expectAnyOf.length > 0) {
    const variantFailures = c.expectAnyOf.map((exp) =>
      scoreExpectation(exp, res),
    );
    if (variantFailures.some((f) => f.length === 0)) return [];
    return variantFailures.map((f, i) => `variant ${i + 1}: ${f.join("; ")}`);
  }
  return scoreExpectation(c.expect, res);
}

function scoreExpectation(
  exp: SmartScreenerEvalCase["expect"],
  res: ScreenResponse,
): Array<string> {
  const failures: Array<string> = [];

  if (exp.maxConfidence !== undefined) {
    // Ambiguous prompts must NOT confidently apply: either a low-confidence
    // bail (ok:false + low_confidence) or a low confidence score.
    const bailed = !res.ok && res.error?.code === "low_confidence";
    if (!bailed && res.confidence > exp.maxConfidence) {
      failures.push(
        `expected confidence <= ${exp.maxConfidence} or a low-confidence bail, got ok=${res.ok} confidence=${res.confidence}`,
      );
    }
    return failures; // ambiguous cases assert nothing else
  }

  if (!res.ok) {
    failures.push(
      `expected ok, got error=${res.error?.code}: ${res.error?.message}`,
    );
    return failures;
  }

  if (exp.minConfidence !== undefined && res.confidence < exp.minConfidence) {
    failures.push(`confidence ${res.confidence} < min ${exp.minConfidence}`);
  }

  for (const expected of exp.filters ?? []) {
    const found = res.dsl.filters.some((actual) =>
      filterMatches(expected, actual),
    );
    if (!found) {
      failures.push(
        `missing filter ${expected.metricId} ${expected.op} ${expected.value} (got: ${JSON.stringify(res.dsl.filters)})`,
      );
    }
  }

  if (
    exp.filtersExact &&
    (exp.filters?.length ?? 0) !== res.dsl.filters.length
  ) {
    failures.push(
      `expected exactly ${exp.filters?.length ?? 0} filters, got ${res.dsl.filters.length}`,
    );
  }

  if (exp.sort !== undefined) {
    const actual = res.dsl.sort;
    if (exp.sort === null) {
      if (actual !== null)
        failures.push(`expected sort null, got ${JSON.stringify(actual)}`);
    } else if (
      !actual ||
      actual.metricId !== exp.sort.metricId ||
      actual.order !== exp.sort.order
    ) {
      failures.push(
        `expected sort ${JSON.stringify(exp.sort)}, got ${JSON.stringify(actual)}`,
      );
    }
  }

  if (exp.limit !== undefined && res.dsl.limit !== exp.limit) {
    failures.push(`expected limit ${exp.limit}, got ${res.dsl.limit}`);
  }

  if (exp.universe !== undefined && res.dsl.universe !== exp.universe) {
    failures.push(`expected universe ${exp.universe}, got ${res.dsl.universe}`);
  }

  if (exp.takerContext !== undefined) {
    const actual = res.dsl.takerContext;
    if (!actual) {
      failures.push(
        `expected takerContext ${JSON.stringify(exp.takerContext)}, got null`,
      );
    } else {
      if (
        exp.takerContext.range !== undefined &&
        actual.range !== exp.takerContext.range
      ) {
        failures.push(
          `expected taker range ${exp.takerContext.range}, got ${actual.range}`,
        );
      }
      if (
        exp.takerContext.exchange !== undefined &&
        (actual.exchange ?? "").toLowerCase() !==
          (exp.takerContext.exchange ?? "").toLowerCase()
      ) {
        failures.push(
          `expected taker exchange ${exp.takerContext.exchange}, got ${actual.exchange}`,
        );
      }
    }
  }

  return failures;
}
