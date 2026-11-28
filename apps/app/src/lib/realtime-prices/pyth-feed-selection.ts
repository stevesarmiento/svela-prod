/**
 * Pure feed selection for Pyth Pro symbols.
 *
 * Pyth names feeds `<Namespace>.<BASE>/<QUOTE>` (e.g. `Crypto.SOL/USD`,
 * `Equity.US.META/USD`). Everything Svela tracks is a CoinGecko coin, so a
 * ticker only ever maps to its exact `Crypto.<TICKER>/USD` feed: no guessing
 * for look-alikes (META the equity, 1000x-unit feeds like KPEPE).
 *
 * A ticker is still not an identity — unrelated coins share tickers — so every
 * consumer also checks the streamed price against the coin's own quote (see
 * `isPlausibleLivePrice`).
 */

export interface PythSymbolEntry {
  pyth_lazer_id: number;
  symbol: string;
  state?: string | null;
}

/** Ticker (upper case) → Pyth feed id. */
export type PythFeedDirectory = Record<string, number>;

const CRYPTO_USD_SYMBOL = /^Crypto\.([A-Z0-9.-]{1,20})\/USD$/;

export function normalizePythTicker(value: string | null | undefined): string {
  return (value ?? "").trim().toUpperCase();
}

/** Every stable crypto/USD feed in a Pyth symbol listing, by ticker. */
export function buildPythFeedDirectory(
  entries: readonly PythSymbolEntry[],
): PythFeedDirectory {
  const directory: PythFeedDirectory = {};
  for (const entry of entries) {
    if (!entry || !Number.isInteger(entry.pyth_lazer_id)) continue;
    if ((entry.state ?? "").toLowerCase() !== "stable") continue;
    const ticker = CRYPTO_USD_SYMBOL.exec((entry.symbol ?? "").trim())?.[1];
    if (!ticker || ticker in directory) continue;
    directory[ticker] = entry.pyth_lazer_id;
  }
  return directory;
}

/**
 * Whether a streamed price can belong to the coin whose quote is
 * `referenceUsd`. Unrelated coins share tickers (and so a feed); their prices
 * almost never sit within 2x of each other, while a coin's own quote — at most
 * a few minutes old — almost always does. Without a reference there is nothing
 * to check against, so the price is not trusted.
 */
export function isPlausibleLivePrice(
  liveUsd: number,
  referenceUsd: number | null | undefined,
): boolean {
  if (!Number.isFinite(liveUsd) || liveUsd <= 0) return false;
  if (
    typeof referenceUsd !== "number" ||
    !Number.isFinite(referenceUsd) ||
    referenceUsd <= 0
  ) {
    return false;
  }
  const ratio = liveUsd / referenceUsd;
  return ratio > 0.5 && ratio < 2;
}

/**
 * The price a percent change was measured from, implied by the price it ended
 * at. Only valid when the two describe the same moment (a quote and its own
 * 24h change), never a chart return beside a separately fetched quote.
 */
export function impliedStartPriceUsd(args: {
  endPriceUsd: number | null | undefined;
  changePct: number | null | undefined;
}): number | null {
  const { endPriceUsd, changePct } = args;
  if (typeof endPriceUsd !== "number" || typeof changePct !== "number") {
    return null;
  }
  if (!(endPriceUsd > 0) || !Number.isFinite(changePct)) return null;
  const growth = 1 + changePct / 100;
  if (!(growth > 0)) return null;
  const startPriceUsd = endPriceUsd / growth;
  return Number.isFinite(startPriceUsd) && startPriceUsd > 0
    ? startPriceUsd
    : null;
}

/**
 * A return re-measured to a live price: same starting price, the live price
 * as its new end.
 */
export function liveChangeFromStart(args: {
  startPriceUsd: number | null | undefined;
  livePriceUsd: number | null | undefined;
}): { changePct: number; moveUsd: number } | null {
  const { startPriceUsd, livePriceUsd } = args;
  if (typeof startPriceUsd !== "number" || typeof livePriceUsd !== "number") {
    return null;
  }
  if (!(startPriceUsd > 0) || !(livePriceUsd > 0)) return null;
  const changePct = (livePriceUsd / startPriceUsd - 1) * 100;
  if (!Number.isFinite(changePct)) return null;
  return { changePct, moveUsd: livePriceUsd - startPriceUsd };
}

/**
 * Carry a snapshot's percent change forward to a live price: the snapshot
 * price and its change imply a starting price, and the live change is
 * measured from that same start so price and change never disagree.
 */
export function liveAdjustedChange(args: {
  snapshotPriceUsd: number | null | undefined;
  snapshotChangePct: number | null | undefined;
  livePriceUsd: number | null | undefined;
}): { changePct: number; moveUsd: number } | null {
  return liveChangeFromStart({
    startPriceUsd: impliedStartPriceUsd({
      endPriceUsd: args.snapshotPriceUsd,
      changePct: args.snapshotChangePct,
    }),
    livePriceUsd: args.livePriceUsd,
  });
}

/** One coin's return inside an equal-weight mean. */
export interface MeanReturnMember {
  /** The return the mean was built from; null when the coin is not in it. */
  changePct: number | null | undefined;
  /** The price that return was measured from. */
  startPriceUsd: number | null | undefined;
  livePriceUsd: number | null | undefined;
}

/**
 * How far live prices have carried an equal-weight mean of returns since it
 * was computed, in percentage points. Each member keeps its own starting price
 * and only its end becomes the live price; a member that is not ticking
 * leaves the mean where it was.
 */
export function liveMeanReturnDrift(
  members: readonly MeanReturnMember[],
): number {
  let contributors = 0;
  let drift = 0;
  for (const member of members) {
    const { changePct } = member;
    if (typeof changePct !== "number" || !Number.isFinite(changePct)) continue;
    contributors += 1;
    const live = liveChangeFromStart(member);
    if (live) drift += live.changePct - changePct;
  }
  return contributors === 0 ? 0 : drift / contributors;
}
