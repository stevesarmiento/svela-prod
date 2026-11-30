import { env } from "@/env.mjs";
import {
  type PythFeedDirectory,
  type PythSymbolEntry,
  buildPythFeedDirectory,
} from "@/lib/realtime-prices/pyth-feed-selection";

/**
 * Server-side Pyth Pro access. The long-lived API key never leaves this
 * module: browsers get a short-lived JWT minted here (see
 * /api/realtime/pyth-token) and the feed directory is read on the server.
 *
 * Docs: https://docs.pyth.network/pro/frontend-auth, /pro/price-feed-ids
 */

const PYTH_AUTH_ORIGIN = "https://pyth.dourolabs.app";

const DIRECTORY_TTL_MS = 60 * 60 * 1000;
const DIRECTORY_RETRY_TTL_MS = 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 6_000;

function readPythApiKey(): string | null {
  const key = env.PYTH_API_KEY?.trim();
  return key ? key : null;
}

export function isPythConfigured(): boolean {
  return readPythApiKey() != null;
}

export interface PythAccessToken {
  accessToken: string;
  /** RFC 3339 expiry as returned by Pyth. */
  expiresAt: string;
}

/**
 * Mint a short-lived browser token. Pyth caps the TTL server-side (15 minutes
 * at the time of writing); omitting `ttl_seconds` asks for that maximum.
 */
export async function mintPythAccessToken(): Promise<PythAccessToken | null> {
  const key = readPythApiKey();
  if (!key) return null;
  try {
    const res = await fetch(`${PYTH_AUTH_ORIGIN}/auth/token`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: "{}",
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error("[pyth] token mint failed", res.status);
      return null;
    }
    const json = (await res.json()) as {
      access_token?: unknown;
      expires_at?: unknown;
    };
    if (
      typeof json.access_token !== "string" ||
      typeof json.expires_at !== "string"
    ) {
      return null;
    }
    return { accessToken: json.access_token, expiresAt: json.expires_at };
  } catch (error) {
    console.error("[pyth] token mint error", error);
    return null;
  }
}

export type PythFeedDirectoryResult =
  | { status: "ok"; feeds: PythFeedDirectory }
  | { status: "unconfigured" }
  /** The upstream listing failed or timed out; callers must not cache this and should retry. */
  | { status: "error" };

let directoryCache: { feeds: PythFeedDirectory; expiresAtMs: number } | null =
  null;
let directoryInFlight: Promise<PythFeedDirectoryResult> | null = null;

/**
 * Every crypto/USD feed this key's plan may stream, by ticker (~430 feeds,
 * built from a ~430 KB listing). One answer covers a whole page of prices, so
 * the browser never looks tickers up one at a time. Cached per instance for an
 * hour; a failed refresh keeps serving the previous copy.
 */
export async function loadPythFeedDirectory(): Promise<PythFeedDirectoryResult> {
  const key = readPythApiKey();
  if (!key) return { status: "unconfigured" };
  if (directoryCache && directoryCache.expiresAtMs > Date.now()) {
    return { status: "ok", feeds: directoryCache.feeds };
  }
  if (directoryInFlight) return directoryInFlight;

  directoryInFlight = (async (): Promise<PythFeedDirectoryResult> => {
    try {
      const res = await fetch(
        `${PYTH_AUTH_ORIGIN}/v1/symbols?entitled_only=true`,
        {
          headers: { Authorization: `Bearer ${key}` },
          cache: "no-store",
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS * 2),
        },
      );
      if (!res.ok) throw new Error(`symbols ${res.status}`);
      const json = (await res.json()) as unknown;
      if (!Array.isArray(json)) throw new Error("symbols: not an array");
      const feeds = buildPythFeedDirectory(json as PythSymbolEntry[]);
      directoryCache = { feeds, expiresAtMs: Date.now() + DIRECTORY_TTL_MS };
      return { status: "ok", feeds };
    } catch (error) {
      console.error("[pyth] feed directory load failed", error);
      if (!directoryCache) return { status: "error" };
      directoryCache.expiresAtMs = Date.now() + DIRECTORY_RETRY_TTL_MS;
      return { status: "ok", feeds: directoryCache.feeds };
    } finally {
      directoryInFlight = null;
    }
  })();
  return directoryInFlight;
}
