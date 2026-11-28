"use client"

import { useCallback, useRef, useSyncExternalStore } from "react"

/**
 * Per-coin live spot prices, keyed by CoinGecko id.
 *
 * Listeners are registered per key, so a tick re-renders only the components
 * showing that coin — with a table full of streaming rows that is one cell per
 * tick, not the table.
 *
 * `pyth` means "ticking right now". A price that stops ticking is downgraded
 * to `last-known` by a sweep, so readers can treat `source === "pyth"` as
 * fresh without looking at a clock during render.
 */

export type LiveSpotSource = "pyth" | "last-known"

export interface LiveSpotPrice {
  priceUsd: number
  /** When the price was produced (Pyth's clock for ticks). */
  updatedAtMs: number
  source: LiveSpotSource
}

/** A `pyth` price with no newer tick for this long is no longer live. */
const LIVE_SPOT_MAX_AGE_MS = 10_000
const SWEEP_INTERVAL_MS = 2_000

interface Entry {
  spot: LiveSpotPrice
  /** Local clock, so freshness does not depend on Pyth's and the browser's clocks agreeing. */
  receivedAtMs: number
}

const entriesById = new Map<string, Entry>()
const listenersById = new Map<string, Set<() => void>>()
let sweepTimer: ReturnType<typeof setInterval> | null = null

function emit(id: string): void {
  const listeners = listenersById.get(id)
  if (!listeners) return
  for (const listener of Array.from(listeners)) listener()
}

function sweep(): void {
  const now = Date.now()
  let liveCount = 0
  for (const [id, entry] of entriesById) {
    if (entry.spot.source !== "pyth") continue
    if (now - entry.receivedAtMs <= LIVE_SPOT_MAX_AGE_MS) {
      liveCount += 1
      continue
    }
    entriesById.set(id, {
      spot: { ...entry.spot, source: "last-known" },
      receivedAtMs: entry.receivedAtMs,
    })
    emit(id)
  }
  if (liveCount === 0 && sweepTimer != null) {
    clearInterval(sweepTimer)
    sweepTimer = null
  }
}

export function setLiveSpotPrice(coingeckoId: string, spot: LiveSpotPrice): void {
  const id = coingeckoId.trim()
  if (!id) return
  if (!Number.isFinite(spot.priceUsd) || spot.priceUsd <= 0) return

  const prev = entriesById.get(id)
  // A warm start must never replace a price that is ticking, or a newer one.
  if (
    spot.source === "last-known" &&
    prev &&
    (prev.spot.source === "pyth" || prev.spot.updatedAtMs >= spot.updatedAtMs)
  ) {
    return
  }

  const now = Date.now()
  const isUnchanged =
    !!prev &&
    prev.spot.priceUsd === spot.priceUsd &&
    prev.spot.updatedAtMs === spot.updatedAtMs &&
    prev.spot.source === spot.source
  if (isUnchanged) {
    // Same tick again: still proof the feed is alive, but nothing to re-render.
    prev.receivedAtMs = now
    return
  }

  entriesById.set(id, { spot, receivedAtMs: now })
  if (spot.source === "pyth" && sweepTimer == null && typeof window !== "undefined") {
    sweepTimer = setInterval(sweep, SWEEP_INTERVAL_MS)
  }
  emit(id)
}

function getLiveSpotPrice(coingeckoId: string): LiveSpotPrice | null {
  return entriesById.get(coingeckoId.trim())?.spot ?? null
}

/** The price only while it is ticking; null for warm-start and stale values. */
function getFreshLivePriceUsd(coingeckoId: string): number | null {
  const spot = getLiveSpotPrice(coingeckoId)
  return spot && spot.source === "pyth" ? spot.priceUsd : null
}

function subscribeId(id: string, onStoreChange: () => void): () => void {
  if (!id) return () => {}
  const set = listenersById.get(id) ?? new Set<() => void>()
  set.add(onStoreChange)
  listenersById.set(id, set)
  return () => {
    const current = listenersById.get(id)
    if (!current) return
    current.delete(onStoreChange)
    if (current.size === 0) listenersById.delete(id)
  }
}

const getServerSpot = (): LiveSpotPrice | null => null
const getServerPrice = (): number | null => null

/** Latest known spot for a coin, live or warm-start. */
export function useLiveSpotPrice(coingeckoId: string): LiveSpotPrice | null {
  const id = coingeckoId.trim()
  const subscribe = useCallback((onStoreChange: () => void) => subscribeId(id, onStoreChange), [id])
  const getSnapshot = useCallback(() => getLiveSpotPrice(id), [id])
  return useSyncExternalStore(subscribe, getSnapshot, getServerSpot)
}

/** The coin's price while it is ticking, else null (callers fall back to their snapshot price). */
export function useFreshLivePriceUsd(coingeckoId: string | null | undefined): number | null {
  const id = (coingeckoId ?? "").trim()
  const subscribe = useCallback((onStoreChange: () => void) => subscribeId(id, onStoreChange), [id])
  const getSnapshot = useCallback(() => getFreshLivePriceUsd(id), [id])
  return useSyncExternalStore(subscribe, getSnapshot, getServerPrice)
}

const NO_PRICES: ReadonlyMap<string, number> = new Map()
const getServerPrices = (): ReadonlyMap<string, number> => NO_PRICES

/**
 * Ticking prices for many coins at once, for values derived from several rows
 * (a portfolio total, a watchlist aggregate). Coins that are not live are
 * absent from the map. The map identity changes only when one of its prices
 * does.
 */
export function useFreshLivePricesUsd(coingeckoIds: readonly string[]): ReadonlyMap<string, number> {
  const idsKey = coingeckoIds.join("\u0000")
  const cacheRef = useRef<{ idsKey: string; map: ReadonlyMap<string, number> }>({ idsKey: "", map: NO_PRICES })

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const ids = idsKey ? idsKey.split("\u0000") : []
      const unsubscribes = ids.map((id) => subscribeId(id.trim(), onStoreChange))
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe()
      }
    },
    [idsKey],
  )

  const getSnapshot = useCallback(() => {
    const cached = cacheRef.current
    const ids = idsKey ? idsKey.split("\u0000") : []
    let isSame = cached.idsKey === idsKey
    const next = new Map<string, number>()
    for (const id of ids) {
      const price = getFreshLivePriceUsd(id)
      if (price != null) next.set(id, price)
      if (isSame && cached.map.get(id) !== (price ?? undefined)) isSame = false
    }
    if (isSame && cached.map.size === next.size) return cached.map
    const map: ReadonlyMap<string, number> = next.size === 0 ? NO_PRICES : next
    cacheRef.current = { idsKey, map }
    return map
  }, [idsKey])

  return useSyncExternalStore(subscribe, getSnapshot, getServerPrices)
}
