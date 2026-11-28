import { NextResponse } from "next/server";
import { withAuthRatelimit } from "@/lib/api/with-auth-ratelimit";
import {
  isPythConfigured,
  mintPythAccessToken,
} from "@/lib/realtime-prices/pyth-pro-server";

/**
 * Mints a short-lived Pyth Pro JWT for the browser price stream.
 *
 * The long-lived PYTH_API_KEY stays on the server; the JWT is capped by Pyth
 * at 15 minutes and can only read what our plan is entitled to. Every JWT
 * draws on the shared Pro quota, so minting needs a session and is rate
 * limited per user: a tab needs one token per 15 minutes.
 */

const NO_STORE = { "Cache-Control": "no-store" } as const;

export const POST = withAuthRatelimit(
  async () => {
    if (!isPythConfigured()) {
      return NextResponse.json(
        { error: "pyth_unconfigured" },
        { status: 503, headers: NO_STORE },
      );
    }
    const token = await mintPythAccessToken();
    if (!token) {
      return NextResponse.json(
        { error: "pyth_token_unavailable" },
        { status: 502, headers: NO_STORE },
      );
    }
    return NextResponse.json(token, { headers: NO_STORE });
  },
  { name: "pyth-token", requireAuth: true, limiter: "token-mint" },
);
