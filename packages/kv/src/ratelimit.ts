import "server-only";

import { Ratelimit } from "@upstash/ratelimit";
import { client, isRedisConfigured } from ".";

interface RatelimitResult {
  success: boolean;
  remaining: number;
  reset: number;
}

interface RatelimitLike {
  limit: (identifier: string) => Promise<RatelimitResult>;
}

type Window = `${number}s` | `${number}m` | `${number}h`;

function windowToMs(window: Window): number {
  const value = Number(window.slice(0, -1));
  const unit = window.slice(-1);
  return value * (unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1_000);
}

const MAX_TRACKED_KEYS = 20_000;

/**
 * Per-process fixed-window limiter. It is the fallback when Redis is not
 * configured or a Redis call fails, so a missing env var or an Upstash outage
 * degrades to a per-instance budget instead of no limit at all.
 */
function createMemoryRatelimit(tokens: number, window: Window): RatelimitLike {
  const windowMs = windowToMs(window);
  const buckets = new Map<string, { count: number; reset: number }>();
  return {
    limit: async (identifier) => {
      const now = Date.now();
      let bucket = buckets.get(identifier);
      if (!bucket || bucket.reset <= now) {
        if (buckets.size >= MAX_TRACKED_KEYS) {
          for (const [key, value] of buckets) {
            if (value.reset <= now) buckets.delete(key);
          }
          if (buckets.size >= MAX_TRACKED_KEYS) buckets.clear();
        }
        bucket = { count: 0, reset: now + windowMs };
        buckets.set(identifier, bucket);
      }
      bucket.count += 1;
      return {
        success: bucket.count <= tokens,
        remaining: Math.max(0, tokens - bucket.count),
        reset: bucket.reset,
      };
    },
  };
}

let warnedUnconfigured = false;

function withMemoryFallback(
  primary: RatelimitLike | null,
  tokens: number,
  window: Window,
): RatelimitLike {
  const memory = createMemoryRatelimit(tokens, window);
  if (!primary) {
    if (process.env.NODE_ENV === "production" && !warnedUnconfigured) {
      warnedUnconfigured = true;
      console.error(
        "[ratelimit] UPSTASH_REDIS_REST_URL/TOKEN are not set; using per-instance in-memory limits.",
      );
    }
    return memory;
  }
  return {
    limit: async (identifier) => {
      try {
        return await primary.limit(identifier);
      } catch (error) {
        console.warn("[ratelimit] Redis error; using in-memory limit:", error);
        return memory.limit(identifier);
      }
    },
  };
}

export const ratelimit: RatelimitLike = withMemoryFallback(
  isRedisConfigured()
    ? new Ratelimit({
        limiter: Ratelimit.fixedWindow(10, "10s"),
        redis: client,
      })
    : null,
  10,
  "10s",
);

/**
 * Create a rate limiter with a custom budget, e.g. `createRatelimit(120, "60s")`.
 * Backed by Redis when configured, with an in-memory fallback otherwise.
 */
export function createRatelimit(tokens: number, window: Window): RatelimitLike {
  return withMemoryFallback(
    isRedisConfigured()
      ? new Ratelimit({
          limiter: Ratelimit.slidingWindow(tokens, window),
          redis: client,
        })
      : null,
    tokens,
    window,
  );
}
