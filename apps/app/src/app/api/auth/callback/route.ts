import { NextResponse } from "next/server";

export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const requested = searchParams.get("next") ?? "/";
  // Same-origin paths only: "@evil.com" or ".evil.com" appended to the origin
  // would otherwise turn this into a redirect to another host.
  const next = /^\/(?![\/\\])[^\s]*$/.test(requested) ? requested : "/";

  // Convex Auth handles OAuth callbacks internally
  // This route is kept for backward compatibility
  return NextResponse.redirect(new URL(next, origin));
}
