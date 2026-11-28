import { NextResponse } from "next/server";
import { withAuthRatelimit } from "@/lib/api/with-auth-ratelimit";
import { loadPythFeedDirectory } from "@/lib/realtime-prices/pyth-pro-server";

/**
 * The Pyth Pro feeds the browser can subscribe to, by coin ticker:
 * GET /api/realtime/pyth-feeds → { feeds: { "SOL": 6, "BTC": 1, ... } }
 */

// Feed ids and plan coverage change rarely; the browser may reuse the answer.
const CACHEABLE = { "Cache-Control": "private, max-age=3600" } as const;
const NO_STORE = { "Cache-Control": "no-store" } as const;

export const GET = withAuthRatelimit(
  async () => {
    const directory = await loadPythFeedDirectory();
    switch (directory.status) {
      case "unconfigured":
        return NextResponse.json(
          { status: "unconfigured" },
          { status: 503, headers: NO_STORE },
        );
      case "error":
        // Upstream hiccup: never let the browser cache this as "no feeds".
        return NextResponse.json(
          { status: "error" },
          { status: 502, headers: NO_STORE },
        );
      case "ok":
        return NextResponse.json(
          { status: "ok", feeds: directory.feeds },
          { headers: CACHEABLE },
        );
    }
  },
  { name: "pyth-feeds", requireAuth: true },
);
