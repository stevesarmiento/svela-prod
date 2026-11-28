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
 * Carry a snapshot's percent change forward to a live price: the snapshot
 * price and its change imply a reference price, and the live change is
 * measured against that same reference so price and change never disagree.
 */
export function liveAdjustedChange(args: {
  snapshotPriceUsd: number | null | undefined;
  snapshotChangePct: number | null | undefined;
  livePriceUsd: number | null | undefined;
}): { changePct: number; moveUsd: number } | null {
  const { snapshotPriceUsd, snapshotChangePct, livePriceUsd } = args;
  if (
    typeof snapshotPriceUsd !== "number" ||
    typeof snapshotChangePct !== "number" ||
    typeof livePriceUsd !== "number"
  ) {
    return null;
  }
  if (!(snapshotPriceUsd > 0) || !(livePriceUsd > 0)) return null;
  if (!Number.isFinite(snapshotChangePct)) return null;
  const growth = 1 + snapshotChangePct / 100;
  if (!(growth > 0)) return null;
  const referenceUsd = snapshotPriceUsd / growth;
  const changePct = (livePriceUsd / referenceUsd - 1) * 100;
  if (!Number.isFinite(changePct)) return null;
  return { changePct, moveUsd: livePriceUsd - referenceUsd };
}
