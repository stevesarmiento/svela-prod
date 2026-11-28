"use client";

import { type ReactNode, useEffect, useMemo, useRef } from "react";
import { formatUsdPrice } from "@/lib/format-usd";
import {
  useFreshLivePriceUsd,
  useFreshLivePricesUsd,
} from "@/lib/realtime-prices/live-spot-store";
import {
  impliedStartPriceUsd,
  liveChangeFromStart,
} from "@/lib/realtime-prices/pyth-feed-selection";

/**
 * Building blocks for prices that tick. They read the live store by coin id
 * and fall back to the snapshot the caller already has, so a coin without a
 * feed (or a stream that went quiet) renders exactly as it did before.
 *
 * Something on the page must be streaming the coin — see `useLivePrices`.
 */

const FLASH_UP_COLOR = "oklch(0.7688 0.1687 161.95)"; // emerald-400
const FLASH_DOWN_COLOR = "oklch(0.7192 0.1687 13.43)"; // rose-400
const FLASH_MS = 900;

/** The coin's ticking price, else the snapshot. `isLive` says which one it is. */
export function useLivePriceUsd(
  coinId: string | null | undefined,
  snapshotPriceUsd: number | null | undefined,
): { priceUsd: number | null; isLive: boolean } {
  const live = useFreshLivePriceUsd(coinId);
  if (live != null) return { priceUsd: live, isLive: true };
  const snapshot =
    typeof snapshotPriceUsd === "number" &&
    Number.isFinite(snapshotPriceUsd) &&
    snapshotPriceUsd > 0
      ? snapshotPriceUsd
      : null;
  return { priceUsd: snapshot, isLive: false };
}

/**
 * Tints an element green or red for a moment each time its displayed value
 * moves, then lets it fade back to its own color. `shown` is what the reader
 * sees (the formatted text), so ticks below display precision do not flash.
 * Runs on the Web Animations API: no re-render, no layout, and nothing at all
 * for users who asked for reduced motion.
 */
function useTickFlash<T extends HTMLElement>(args: {
  value: number | null;
  shown: string | null;
  enabled: boolean;
}): React.RefObject<T | null> {
  const { value, shown, enabled } = args;
  const ref = useRef<T | null>(null);
  const lastRef = useRef<{ value: number | null; shown: string | null }>({
    value: null,
    shown: null,
  });

  useEffect(() => {
    const last = lastRef.current;
    if (!enabled) {
      // Snapshot → live is a source change, not a move: start clean.
      lastRef.current = { value: null, shown: null };
      return;
    }
    if (shown === last.shown) return;
    lastRef.current = { value, shown };
    if (value == null || last.value == null || value === last.value) return;

    const element = ref.current;
    if (!element || typeof element.animate !== "function") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    element.animate(
      [{ color: value > last.value ? FLASH_UP_COLOR : FLASH_DOWN_COLOR }, {}],
      { duration: FLASH_MS, easing: "ease-out" },
    );
  }, [value, shown, enabled]);

  return ref;
}

interface LivePriceProps {
  coinId: string | null | undefined;
  /** The price the surface already has (CoinGecko quote); shown until a tick arrives. */
  snapshotPriceUsd: number | null | undefined;
  className?: string;
  /** Rendered when there is no price at all. */
  placeholder?: ReactNode;
  format?: (priceUsd: number) => string;
}

/** A USD price that follows the live stream and flashes on each move. */
export function LivePrice({
  coinId,
  snapshotPriceUsd,
  className,
  placeholder = "—",
  format = formatUsdPrice,
}: LivePriceProps) {
  const { priceUsd, isLive } = useLivePriceUsd(coinId, snapshotPriceUsd);
  const text = priceUsd == null ? null : format(priceUsd);
  const ref = useTickFlash<HTMLSpanElement>({
    value: priceUsd,
    shown: text,
    enabled: isLive,
  });

  return (
    <span ref={ref} className={className} data-live={isLive ? "" : undefined}>
      {text ?? placeholder}
    </span>
  );
}

export interface LiveTotalItem {
  coinId: string;
  quantity: number;
  /** The price the surface already has; used for coins that are not ticking. */
  snapshotPriceUsd: number | null | undefined;
}

/**
 * A sum of positions priced live (a portfolio's value): each quantity times
 * its coin's ticking price, falling back per coin to the snapshot price.
 */
export function LiveTotal({
  items,
  className,
  format = formatUsdPrice,
}: {
  items: readonly LiveTotalItem[];
  className?: string;
  format?: (valueUsd: number) => string;
}) {
  const coinIds = useMemo(() => items.map((item) => item.coinId), [items]);
  const livePrices = useFreshLivePricesUsd(coinIds);
  const total = useMemo(() => {
    let sum = 0;
    for (const item of items) {
      const price = livePrices.get(item.coinId) ?? item.snapshotPriceUsd;
      if (typeof price !== "number" || !Number.isFinite(price)) continue;
      if (!Number.isFinite(item.quantity)) continue;
      sum += item.quantity * price;
    }
    return sum;
  }, [items, livePrices]);

  const text = format(total);
  const ref = useTickFlash<HTMLSpanElement>({
    value: total,
    shown: text,
    enabled: livePrices.size > 0,
  });

  return (
    <span ref={ref} className={className}>
      {text}
    </span>
  );
}

/**
 * A percent change (and the USD move it implies) kept in step with the live
 * price. Until a tick arrives it is exactly the snapshot change.
 *
 * The change is re-measured from its own starting price. By default that is
 * the one `snapshotPriceUsd` and `snapshotChangePct` imply, which holds when
 * both come from the same quote. Pass `startPriceUsd` when they do not (a
 * chart return shown beside a quote price).
 */
export function useLiveChange(args: {
  coinId: string | null | undefined;
  snapshotPriceUsd: number | null | undefined;
  snapshotChangePct: number | null | undefined;
  startPriceUsd?: number | null;
}): { changePct: number | null; priceUsd: number | null; isLive: boolean } {
  const { priceUsd, isLive } = useLivePriceUsd(
    args.coinId,
    args.snapshotPriceUsd,
  );
  const snapshotChangePct =
    typeof args.snapshotChangePct === "number" &&
    Number.isFinite(args.snapshotChangePct)
      ? args.snapshotChangePct
      : null;
  if (!isLive) return { changePct: snapshotChangePct, priceUsd, isLive };
  const startPriceUsd =
    args.startPriceUsd ??
    impliedStartPriceUsd({
      endPriceUsd: args.snapshotPriceUsd,
      changePct: snapshotChangePct,
    });
  const adjusted = liveChangeFromStart({
    startPriceUsd,
    livePriceUsd: priceUsd,
  });
  return {
    changePct: adjusted ? adjusted.changePct : snapshotChangePct,
    priceUsd,
    isLive,
  };
}
