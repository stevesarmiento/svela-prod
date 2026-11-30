/**
 * Fetches and extracts readable article text for news sentiment analysis.
 * Ported from the legacy /api/coingecko/news route so Convex actions can
 * analyze article bodies instead of headlines alone.
 */

function isSafeHttpUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }

  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  // Publisher articles live on public domain names. Refusing every IP literal
  // (v4, v6, and bare-number forms) and single-label or internal-only names
  // covers loopback, private and link-local ranges without listing them.
  if (host.includes(":") || host.startsWith("[")) return false;
  if (/^[0-9.]+$/.test(host) || /^0x/.test(host)) return false;
  if (!host.includes(".")) return false;
  if (/(^|\.)(localhost|local|internal|lan|home|corp)$/.test(host)) return false;
  if (u.username || u.password) return false;
  return true;
}

/** Read at most `maxBytes` of a response body; null when it is larger. */
async function readTextCapped(res: Response, maxBytes: number): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return await res.text();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function decodeHtmlEntities(text: string): string {
  return text
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&nbsp;", " ");
}

function stripHtmlToText(html: string): string {
  const withoutNoise = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<head[\s\S]*?<\/head>/gi, " ");

  const raw = withoutNoise.replace(/<\/?[^>]+>/g, " ");
  return decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();
}

function pickMetaDescription(html: string): string | null {
  const metaPatterns = [
    /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["'][^>]*>/i,
    /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["'][^>]*>/i,
  ];

  for (const re of metaPatterns) {
    const match = html.match(re);
    const content = match?.[1]?.trim();
    if (content && content.length >= 40) return decodeHtmlEntities(content);
  }
  return null;
}

function pickArticleText(html: string): string | null {
  const match = html.match(/<article[\s\S]*?<\/article>/i);
  if (!match?.[0]) return null;
  const text = stripHtmlToText(match[0]);
  return text.length >= 200 ? text : null;
}

export async function fetchArticleText(url: string): Promise<string | null> {
  if (!isSafeHttpUrl(url)) return null;

  // Guarded: not every isolate runtime exposes AbortController.
  const ctrl =
    typeof AbortController === "function" ? new AbortController() : null;
  const timeout = ctrl ? setTimeout(() => ctrl.abort(), 6000) : null;

  try {
    // Follow redirects by hand so every hop passes the same host check.
    let current = url;
    let res: Response | null = null;
    for (let hop = 0; hop <= 3; hop++) {
      if (!isSafeHttpUrl(current)) return null;
      const next = await fetch(current, {
        redirect: "manual",
        headers: {
          // Some publishers block default user agents.
          "user-agent":
            "Mozilla/5.0 (compatible; SvelaBot/1.0; +https://svela.dev)",
          accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      if (next.status >= 300 && next.status < 400) {
        const location = next.headers.get("location");
        if (!location) return null;
        current = new URL(location, current).toString();
        continue;
      }
      res = next;
      break;
    }

    if (!res || !res.ok) return null;

    const ct = res.headers.get("content-type") ?? "";
    if (!ct.toLowerCase().includes("text/html")) return null;

    const len = Number(res.headers.get("content-length") ?? "0");
    // Skip very large pages.
    if (Number.isFinite(len) && len > 1_500_000) return null;

    // content-length is optional, so the cap is enforced while reading.
    const html = await readTextCapped(res, 1_500_000);
    if (!html) return null;

    const meta = pickMetaDescription(html);
    const article = pickArticleText(html);
    const fullText = stripHtmlToText(html);

    // Prefer <article>, otherwise prefer full body text over meta (meta often mirrors headline).
    const chosen = article ?? fullText ?? meta ?? "";

    // Cap input size to keep prompts sane.
    const clipped = chosen.slice(0, 6000);
    return clipped.length >= 200 ? clipped : null;
  } catch {
    return null;
  } finally {
    if (timeout !== null) clearTimeout(timeout);
  }
}
