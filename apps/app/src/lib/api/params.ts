/**
 * Shared validation for user-controlled route params that reach paid upstreams
 * or become Convex row keys. Anything that fails here is rejected before it can
 * schedule a fetch or insert a row.
 */

/** CoinGecko coin ids: slugs of letters, digits, dots, underscores and hyphens. */
const COINGECKO_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;

export function isCoinGeckoId(value: string): boolean {
  return COINGECKO_ID_RE.test(value);
}

/** The chart windows the app requests; mirrors OHLC_SUPPORTED_DAYS in Convex. */
const CHART_DAYS = new Set(["1", "7", "14", "30", "90", "180", "365", "max"]);

export function isChartDays(value: string): boolean {
  return CHART_DAYS.has(value);
}

/** Free-form filter values (intervals, exchange lists, units) used in cache keys. */
const SIMPLE_PARAM_RE = /^[A-Za-z0-9_,.-]{1,200}$/;

export function isSimpleParam(value: string): boolean {
  return SIMPLE_PARAM_RE.test(value);
}
