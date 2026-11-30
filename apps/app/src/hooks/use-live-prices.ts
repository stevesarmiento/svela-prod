"use client";

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { setLiveSpotPrice } from "@/lib/realtime-prices/live-spot-store";
import {
  getPythFeedDirectory,
  lookupPythFeed,
  subscribePythFeedDirectory,
} from "@/lib/realtime-prices/pyth-feed-directory";
import { isPlausibleLivePrice } from "@/lib/realtime-prices/pyth-feed-selection";
import { subscribePythFeed } from "@/lib/realtime-prices/pyth-pro-client";

/** Rows past this many keep their snapshot price; pass rows in the order they are shown. */
const LIVE_PRICE_ROW_LIMIT = 150;

export interface LivePriceRow {
  /** CoinGecko id: the key the live price is stored under. */
  coinId: string;
  /** The coin's ticker, used to find its Pyth feed. */
  symbol: string | null | undefined;
  /**
   * The coin's own quote. A tick is only stored while it sits near this, which
   * is what keeps another coin's price out when two coins share a ticker.
   */
  referencePriceUsd: number | null | undefined;
}

const getServerDirectory = (): null => null;
const subscribeNothing = (): (() => void) => () => {};

/**
 * The ticker → feed directory, or null until it has loaded. Disabled callers
 * do not trigger the load (the login preview renders real tables signed out).
 */
export function usePythFeedDirectory(
  enabled = true,
): ReadonlyMap<string, number> | null {
  const directory = useSyncExternalStore(
    enabled ? subscribePythFeedDirectory : subscribeNothing,
    getPythFeedDirectory,
    getServerDirectory,
  );
  return enabled ? directory : null;
}

/**
 * Streams live prices for a set of coins into the live store, where
 * `<LivePrice>` and friends read them. Call it once per surface with the rows
 * on screen; several surfaces asking for the same coin share one subscription.
 *
 * Coins without a Pyth feed (and rows past the limit) are simply left on their
 * snapshot price.
 */
export function useLivePrices(
  rows: readonly LivePriceRow[],
  enabled = true,
): void {
  const directory = usePythFeedDirectory(enabled);

  const targets = useMemo(() => {
    const out = new Map<string, number>();
    if (!directory) return out;
    for (const row of rows) {
      if (out.size >= LIVE_PRICE_ROW_LIMIT) break;
      const coinId = row.coinId.trim();
      if (!coinId || out.has(coinId)) continue;
      const feedId = lookupPythFeed(directory, row.symbol);
      if (feedId != null) out.set(coinId, feedId);
    }
    return out;
  }, [rows, directory]);

  // Reference prices change on every quote refresh; reading them through a ref
  // keeps that from tearing down and rebuilding the subscriptions.
  const referenceByCoinRef = useRef(new Map<string, number | null | undefined>());
  useEffect(() => {
    const next = new Map<string, number | null | undefined>();
    for (const row of rows) next.set(row.coinId.trim(), row.referencePriceUsd);
    referenceByCoinRef.current = next;
  }, [rows]);

  // Only the *set* of coins matters: a re-sort of the same rows changes nothing.
  const signature = useMemo(
    () =>
      Array.from(targets, ([coinId, feedId]) => `${coinId}\u0000${feedId}`)
        .sort()
        .join("\u0001"),
    [targets],
  );

  const subscriptionsRef = useRef(new Map<string, () => void>());

  // Reconcile instead of resubscribing: coins that stay on screen keep their
  // subscription when rows are added or removed around them.
  useEffect(() => {
    const active = subscriptionsRef.current;
    const wanted = new Map<string, { coinId: string; feedId: number }>();
    if (signature) {
      for (const part of signature.split("\u0001")) {
        const [coinId = "", feedIdRaw = ""] = part.split("\u0000");
        wanted.set(part, { coinId, feedId: Number(feedIdRaw) });
      }
    }

    for (const [key, unsubscribe] of active) {
      if (wanted.has(key)) continue;
      unsubscribe();
      active.delete(key);
    }
    for (const [key, { coinId, feedId }] of wanted) {
      if (active.has(key)) continue;
      active.set(
        key,
        subscribePythFeed(feedId, {
          onTick: (tick) => {
            const reference = referenceByCoinRef.current.get(coinId);
            if (!isPlausibleLivePrice(tick.priceUsd, reference)) return;
            setLiveSpotPrice(coinId, {
              priceUsd: tick.priceUsd,
              updatedAtMs: tick.publishTimeMs ?? Date.now(),
              source: "pyth",
            });
          },
        }),
      );
    }
  }, [signature]);

  useEffect(() => {
    const active = subscriptionsRef.current;
    return () => {
      for (const unsubscribe of active.values()) unsubscribe();
      active.clear();
    };
  }, []);
}
