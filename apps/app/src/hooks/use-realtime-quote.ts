"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useConvexAuth, useMutation, useQuery as useConvexQuery } from "convex/react";
import { api } from "../../convex/_generated/api";
import { usePythFeedDirectory } from "@/hooks/use-live-prices";
import { setLiveSpotPrice } from "@/lib/realtime-prices/live-spot-store";
import { lookupPythFeed } from "@/lib/realtime-prices/pyth-feed-directory";
import { isPlausibleLivePrice } from "@/lib/realtime-prices/pyth-feed-selection";
import { subscribePythFeed } from "@/lib/realtime-prices/pyth-pro-client";
import type { PythPriceTick, PythUnavailableReason } from "@/lib/realtime-prices/pyth-pro-protocol";

const UI_THROTTLE_MS = 1_000;
const PERSIST_INTERVAL_MS = 20_000;
const REALTIME_STALE_MS = 7_500;
const PRICE_SOURCE = "pyth";

function getOrCreateSessionId(): string {
  if (typeof window === "undefined") return "server";
  const key = "SVELA_REALTIME_PRICE_SESSION_ID";
  const existing = window.localStorage.getItem(key);
  if (existing && existing.length > 8) return existing;
  const next = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Date.now());
  window.localStorage.setItem(key, next);
  return next;
}

export interface UseRealtimeQuoteArgs {
  coingeckoId: string;
  /** CoinGecko symbol; resolved to the coin's Pyth crypto/USD feed. Without it there is no stream. */
  symbol?: string;
  /**
   * The coin's own quote. Ticks are only accepted while they sit near it, which
   * keeps another coin's price out when two coins share a ticker.
   */
  referencePriceUsd: number | null | undefined;
  enabled?: boolean;
  /** If false, do not start the realtime stream/persistence yet (warm start can still run). */
  streamEnabled?: boolean;
}

export type RealtimeQuoteStatusKind = "realtime" | "last-known" | "fallback" | "disabled";

export type RealtimeQuoteReason =
  /** No Pyth feed for this ticker on our plan. */
  | "not_found"
  /** The feed's price is nowhere near the coin's quote: another coin's ticker. */
  | "mismatch"
  | PythUnavailableReason
  | "disconnected"
  | "stale";

export interface RealtimeQuoteStatus {
  kind: RealtimeQuoteStatusKind;
  updatedAtMs: number | null;
  source: "pyth" | "coingecko" | "none";
  /** Why the quote is not realtime, when known. */
  reason?: RealtimeQuoteReason;
}

const INITIAL_STATUS: RealtimeQuoteStatus = { kind: "fallback", updatedAtMs: null, source: "coingecko" };
const DISABLED_STATUS: RealtimeQuoteStatus = { kind: "disabled", updatedAtMs: null, source: "none" };

export function useRealtimeQuote(args: UseRealtimeQuoteArgs): RealtimeQuoteStatus {
  const coingeckoId = args.coingeckoId;
  const enabled = (args.enabled ?? true) && coingeckoId.length > 0;
  const streamEnabled = enabled && (args.streamEnabled ?? true);
  const symbolUpper = (args.symbol ?? "").trim().toUpperCase();

  const directory = usePythFeedDirectory(enabled);
  const feedId = lookupPythFeed(directory, symbolUpper);
  const hasNoFeed = directory != null && symbolUpper.length > 0 && feedId == null;

  // The status is tagged with the coin it belongs to, so a coin change reads
  // as "nothing yet" during render instead of showing the previous coin's
  // status until an effect resets it.
  const [statusState, setStatusState] = useState<{ coingeckoId: string; status: RealtimeQuoteStatus }>({
    coingeckoId,
    status: INITIAL_STATUS,
  });
  const status = statusState.coingeckoId === coingeckoId ? statusState.status : INITIAL_STATUS;
  const updateStatus = useCallback(
    (update: (prev: RealtimeQuoteStatus) => RealtimeQuoteStatus) => {
      setStatusState((prev) => {
        const isSameCoin = prev.coingeckoId === coingeckoId;
        const base = isSameCoin ? prev.status : INITIAL_STATUS;
        const next = update(base);
        return isSameCoin && next === base ? prev : { coingeckoId, status: next };
      });
    },
    [coingeckoId],
  );

  const lastKnown = useConvexQuery(
    api.lastKnownPrices.getLastKnownPrice,
    enabled ? { coingeckoId, source: PRICE_SOURCE } : "skip",
  );

  const { isAuthenticated, isLoading: isAuthLoading } = useConvexAuth();
  const upsertLastKnown = useMutation(api.lastKnownPrices.upsertLastKnownPrice);

  const sessionIdRef = useRef<string | null>(null);
  const latestTickRef = useRef<PythPriceTick | null>(null);
  const lastRealtimeTickAtRef = useRef<number | null>(null);
  const lastUiUpdateAtRef = useRef(0);
  const lastPersistAtRef = useRef(0);

  // Resolve the session id after mount: getOrCreateSessionId touches
  // localStorage, so it must not run during render.
  useEffect(() => {
    if (sessionIdRef.current === null) {
      sessionIdRef.current = getOrCreateSessionId();
    }
  }, []);

  // The quote refreshes on its own schedule; a ref keeps that from restarting the stream.
  const referencePriceRef = useRef(args.referencePriceUsd);
  useEffect(() => {
    referencePriceRef.current = args.referencePriceUsd;
  }, [args.referencePriceUsd]);

  // Surface "this coin has no feed" on the status.
  useEffect(() => {
    if (!enabled || !hasNoFeed) return;
    updateStatus((prev) =>
      prev.kind === "realtime" || prev.reason === "not_found" ? prev : { ...prev, reason: "not_found" },
    );
  }, [enabled, hasNoFeed, updateStatus]);

  // Warm start: seed the live spot store from Convex last-known.
  useEffect(() => {
    if (!enabled) return;
    if (!lastKnown) return;
    if (!Number.isFinite(lastKnown.priceUsd) || lastKnown.priceUsd <= 0) return;

    setLiveSpotPrice(coingeckoId, {
      priceUsd: lastKnown.priceUsd,
      updatedAtMs: lastKnown.updatedAt,
      source: "last-known",
    });

    updateStatus((prev) => {
      if (prev.kind === "realtime") return prev;
      if (prev.kind === "last-known" && prev.updatedAtMs === lastKnown.updatedAt) return prev;
      return { kind: "last-known", updatedAtMs: lastKnown.updatedAt, source: "pyth", reason: prev.reason };
    });
  }, [enabled, lastKnown, coingeckoId, updateStatus]);

  // Stream realtime ticks into the live spot store (throttled).
  useEffect(() => {
    if (!streamEnabled) return;
    if (feedId == null) return;

    // A new subscription must never persist or age out the previous coin's tick.
    latestTickRef.current = null;
    lastRealtimeTickAtRef.current = null;
    lastUiUpdateAtRef.current = 0;

    const unsubscribe = subscribePythFeed(feedId, {
      onStatus: (next) => {
        if (next.kind === "subscribed") return;
        const reason: RealtimeQuoteReason = next.kind === "unavailable" ? next.reason : "disconnected";
        updateStatus((prev) => {
          if (prev.kind !== "realtime") return prev.reason === reason ? prev : { ...prev, reason };
          return { kind: "fallback", updatedAtMs: prev.updatedAtMs, source: "coingecko", reason };
        });
      },
      onTick: (tick) => {
        const now = Date.now();
        if (!isPlausibleLivePrice(tick.priceUsd, referencePriceRef.current)) {
          // Not this coin's price (or no quote to judge it by yet): show nothing, persist nothing.
          latestTickRef.current = null;
          lastRealtimeTickAtRef.current = null;
          updateStatus((prev) =>
            prev.kind !== "realtime" && prev.reason === "mismatch"
              ? prev
              : { kind: "fallback", updatedAtMs: prev.updatedAtMs, source: "coingecko", reason: "mismatch" },
          );
          return;
        }
        latestTickRef.current = tick;
        lastRealtimeTickAtRef.current = now;

        if (now - lastUiUpdateAtRef.current < UI_THROTTLE_MS) return;
        lastUiUpdateAtRef.current = now;

        const updatedAtMs = tick.publishTimeMs ?? now;
        setLiveSpotPrice(coingeckoId, {
          priceUsd: tick.priceUsd,
          updatedAtMs,
          source: "pyth",
        });

        // Avoid rerendering the entire page on every tick; UI reads live price from the store.
        updateStatus((prev) => (prev.kind === "realtime" ? prev : { kind: "realtime", updatedAtMs, source: "pyth" }));
      },
    });

    return () => unsubscribe();
  }, [streamEnabled, feedId, coingeckoId, updateStatus]);

  // Degrade realtime status if ticks go stale.
  useEffect(() => {
    if (!streamEnabled) return;
    if (feedId == null) return;

    const intervalId = window.setInterval(() => {
      const lastAt = lastRealtimeTickAtRef.current;
      if (lastAt == null) return;
      if (Date.now() - lastAt <= REALTIME_STALE_MS) return;

      updateStatus((prev) => {
        if (prev.kind !== "realtime") return prev;
        return { kind: "fallback", updatedAtMs: prev.updatedAtMs, source: "coingecko", reason: "stale" };
      });
    }, 1_000);

    return () => window.clearInterval(intervalId);
  }, [streamEnabled, feedId, updateStatus]);

  // Periodically persist last-known snapshot back to Convex (hybrid model).
  useEffect(() => {
    if (!streamEnabled) return;
    if (feedId == null) return;
    if (isAuthLoading) return;
    if (!isAuthenticated) return;

    const sessionId = sessionIdRef.current;
    if (!sessionId) return;

    const intervalId = window.setInterval(() => {
      const tick = latestTickRef.current;
      if (!tick || tick.feedId !== feedId) return;

      const now = Date.now();
      if (now - lastPersistAtRef.current < PERSIST_INTERVAL_MS) return;
      lastPersistAtRef.current = now;

      // Best-effort persistence — swallow rejections instead of surfacing
      // an unhandled promise rejection every 2s when offline.
      upsertLastKnown({
        coingeckoId,
        source: PRICE_SOURCE,
        sessionId,
        priceUsd: tick.priceUsd,
        publishTime: tick.publishTimeMs ?? undefined,
      }).catch(() => {});
    }, 2_000);

    return () => window.clearInterval(intervalId);
  }, [streamEnabled, feedId, isAuthenticated, isAuthLoading, upsertLastKnown, coingeckoId]);

  // Derived during render (no adjustment effect): while disabled report the
  // disabled status; the internal state machine keeps the last stream status,
  // which the warm-start/stream effects refresh on re-enable.
  return enabled ? status : DISABLED_STATUS;
}
