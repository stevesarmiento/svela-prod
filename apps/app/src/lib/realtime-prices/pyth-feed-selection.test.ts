/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import {
  type PythSymbolEntry,
  buildPythFeedDirectory,
  isPlausibleLivePrice,
  liveAdjustedChange,
} from "./pyth-feed-selection";

const entry = (
  pyth_lazer_id: number,
  symbol: string,
  state = "stable",
): PythSymbolEntry => ({ pyth_lazer_id, symbol, state });

describe("buildPythFeedDirectory", () => {
  test("keeps only exact crypto/USD feeds, by ticker", () => {
    expect(
      buildPythFeedDirectory([
        entry(1, "Crypto.BTC/USD"),
        entry(6, "Crypto.SOL/USD"),
        // The equity, a tokenized variant, another quote and a redemption rate.
        entry(1157, "Equity.US.META/USD"),
        entry(1850, "Crypto.METAX/USD"),
        entry(2000, "Crypto.SOL/USDT"),
        entry(1846, "Crypto.TSLAX/TSLA.RR"),
        entry(3000, "Crypto.Index.GMCI30/USD.EXT"),
      ]),
    ).toEqual({ BTC: 1, SOL: 6, METAX: 1850 });
  });

  test("skips feeds that are not stable or have no usable id, first stable wins", () => {
    expect(
      buildPythFeedDirectory([
        entry(98, "Crypto.SOL/USD", "inactive"),
        entry(Number.NaN, "Crypto.SOL/USD"),
        entry(6, "Crypto.SOL/USD"),
        entry(99, "Crypto.SOL/USD"),
      ]),
    ).toEqual({ SOL: 6 });
  });

  test("a unit-scaled look-alike is its own ticker, never the base coin's", () => {
    const directory = buildPythFeedDirectory([entry(500, "Crypto.KPEPE/USD")]);
    expect(directory.PEPE).toBeUndefined();
    expect(directory.KPEPE).toBe(500);
  });
});

describe("isPlausibleLivePrice", () => {
  test("accepts prices near the coin's own quote", () => {
    expect(isPlausibleLivePrice(71.02, 70.4)).toBe(true);
    expect(isPlausibleLivePrice(0.0000021783, 0.0000022)).toBe(true);
    expect(isPlausibleLivePrice(130, 70)).toBe(true);
  });

  test("rejects another coin's price on a shared ticker", () => {
    // Toncoin's feed against a different token that also trades as TON.
    expect(isPlausibleLivePrice(5.2, 27.4)).toBe(false);
    expect(isPlausibleLivePrice(60850, 0.00004)).toBe(false);
    expect(isPlausibleLivePrice(141, 70)).toBe(false);
  });

  test("rejects when there is nothing to check against", () => {
    expect(isPlausibleLivePrice(71, null)).toBe(false);
    expect(isPlausibleLivePrice(71, 0)).toBe(false);
    expect(isPlausibleLivePrice(Number.NaN, 71)).toBe(false);
  });
});

describe("liveAdjustedChange", () => {
  test("measures the live price against the snapshot's own reference", () => {
    // Snapshot: $110 after +10% → reference $100. Live $121 → +21%, +$21.
    const live = liveAdjustedChange({
      snapshotPriceUsd: 110,
      snapshotChangePct: 10,
      livePriceUsd: 121,
    });
    expect(live?.changePct).toBeCloseTo(21, 9);
    expect(live?.moveUsd).toBeCloseTo(21, 9);
  });

  test("an unchanged live price reproduces the snapshot change", () => {
    const live = liveAdjustedChange({
      snapshotPriceUsd: 70.5,
      snapshotChangePct: -3.2,
      livePriceUsd: 70.5,
    });
    expect(live?.changePct).toBeCloseTo(-3.2, 9);
  });

  test("returns null when any input is unusable", () => {
    const base = { snapshotPriceUsd: 100, snapshotChangePct: 5, livePriceUsd: 101 };
    expect(liveAdjustedChange({ ...base, livePriceUsd: null })).toBeNull();
    expect(liveAdjustedChange({ ...base, snapshotPriceUsd: 0 })).toBeNull();
    expect(liveAdjustedChange({ ...base, snapshotChangePct: null })).toBeNull();
    expect(liveAdjustedChange({ ...base, snapshotChangePct: -100 })).toBeNull();
  });
});
