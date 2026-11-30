/**
 * Server-only guard for Convex public functions.
 *
 * Goal: prevent direct calls to Convex functions from the public internet.
 * Next.js server routes/actions must pass `serverToken` from their env.
 */

export function requireServerToken(serverToken: string): void {
  const expected = process.env.INTERNAL_CONVEX_SERVER_TOKEN;
  if (!expected) {
    throw new Error(
      "Missing INTERNAL_CONVEX_SERVER_TOKEN in Convex environment. " +
        "Set it in the Convex deployment environment variables.",
    );
  }
  if (!constantTimeEqual(serverToken, expected)) {
    throw new Error("Unauthorized");
  }
}

/** Compare without leaking, through timing, how much of the token matched. */
export function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}
