import { ConvexHttpClient } from "convex/browser"
import { env } from "@/env.mjs"

const convexUrl = env.NEXT_PUBLIC_CONVEX_URL
if (!convexUrl) throw new Error("NEXT_PUBLIC_CONVEX_URL is not configured")

export const convex = new ConvexHttpClient(convexUrl)

export function getServerToken(): string {
  const token = env.INTERNAL_CONVEX_SERVER_TOKEN
  if (!token) throw new Error("INTERNAL_CONVEX_SERVER_TOKEN is not configured")
  return token
}


/**
 * A Convex client that acts as the signed-in user. `getToken` is Clerk's
 * `auth().getToken`; the Convex JWT template is tried first, then the session
 * token, matching the browser provider. Returns null when no token is issued.
 */
export async function convexForUser(
  getToken: (options?: { template?: string }) => Promise<string | null>,
): Promise<ConvexHttpClient | null> {
  const templated = await getToken({ template: "convex" }).catch(() => null)
  const token = templated ?? (await getToken().catch(() => null))
  if (!token) return null
  const client = new ConvexHttpClient(convexUrl as string)
  client.setAuth(token)
  return client
}
