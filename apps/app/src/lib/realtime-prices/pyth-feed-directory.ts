"use client";

import { normalizePythTicker } from "@/lib/realtime-prices/pyth-feed-selection";

/**
 * Browser copy of /api/realtime/pyth-feeds: every ticker we can stream, with
 * its Pyth feed id. One small request covers every price on every page, and it
 * is kept in localStorage so most page loads make none.
 */

// Bump when the response shape or selection rules change so stale copies are ignored.
const STORAGE_KEY = "SVELA_PYTH_PRO_FEEDS:v1";
const TTL_MS = 6 * 60 * 60 * 1000;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;
/** No API key on the server, or no session: nothing a quick retry will fix. */
const UNAVAILABLE_RETRY_MS = 5 * 60_000;

type Listener = () => void;

let feedsByTicker: ReadonlyMap<string, number> | null = null;
let expiresAtMs = 0;
let inFlight: Promise<void> | null = null;
let retryTimer: number | null = null;
let retryAttempt = 0;
const listeners = new Set<Listener>();

function toFeedMap(value: unknown): Map<string, number> | null {
  if (!value || typeof value !== "object") return null;
  const map = new Map<string, number>();
  for (const [ticker, feedId] of Object.entries(value)) {
    if (typeof feedId === "number" && Number.isInteger(feedId)) {
      map.set(ticker, feedId);
    }
  }
  return map;
}

function readStored(): boolean {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { feeds?: unknown; expiresAtMs?: unknown };
    if (
      typeof parsed.expiresAtMs !== "number" ||
      parsed.expiresAtMs <= Date.now()
    ) {
      return false;
    }
    const map = toFeedMap(parsed.feeds);
    if (!map) return false;
    feedsByTicker = map;
    expiresAtMs = parsed.expiresAtMs;
    return true;
  } catch {
    return false;
  }
}

function adopt(map: Map<string, number>): void {
  feedsByTicker = map;
  expiresAtMs = Date.now() + TTL_MS;
  retryAttempt = 0;
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ feeds: Object.fromEntries(map), expiresAtMs }),
    );
  } catch {
    // Storage may be unavailable (private mode, quota); the in-memory copy still works.
  }
  for (const listener of Array.from(listeners)) listener();
}

function scheduleRetry(delayMs: number): void {
  if (retryTimer != null || listeners.size === 0) return;
  retryTimer = window.setTimeout(() => {
    retryTimer = null;
    void load();
  }, delayMs);
}

function load(): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const res = await fetch("/api/realtime/pyth-feeds");
      if (res.status === 503 || res.status === 401) {
        scheduleRetry(UNAVAILABLE_RETRY_MS);
        return;
      }
      const map = res.ok
        ? toFeedMap(((await res.json()) as { feeds?: unknown }).feeds)
        : null;
      if (map) {
        adopt(map);
        return;
      }
    } catch {
      // Network failure: retried below.
    } finally {
      inFlight = null;
    }
    // Transient failure: back off 5 s, 10 s, 20 s … capped at 60 s while anything is listening.
    scheduleRetry(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(retryAttempt++, 6)));
  })();
  return inFlight;
}

function ensureLoaded(): void {
  if (typeof window === "undefined") return;
  if (feedsByTicker && expiresAtMs > Date.now()) return;
  // An expired copy keeps serving while the refresh runs.
  if (!feedsByTicker && readStored()) return;
  void load();
}

/** The current directory, or null until it has loaded. */
export function getPythFeedDirectory(): ReadonlyMap<string, number> | null {
  return feedsByTicker;
}

/**
 * Listen for the directory becoming available (or refreshing). Subscribing
 * starts the load; the callback is not invoked for the copy already in memory.
 */
export function subscribePythFeedDirectory(listener: Listener): () => void {
  listeners.add(listener);
  ensureLoaded();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && retryTimer != null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
  };
}

export function lookupPythFeed(
  directory: ReadonlyMap<string, number> | null,
  symbol: string | null | undefined,
): number | null {
  if (!directory) return null;
  return directory.get(normalizePythTicker(symbol)) ?? null;
}
