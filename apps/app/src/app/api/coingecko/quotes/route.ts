import { isCoinGeckoId } from "@/lib/api/params";
import { Effect } from "effect";
import { NextResponse, type NextRequest } from "next/server";
import { api } from "../../../../../convex/_generated/api";
import { env } from "@/env.mjs";
import { ConvexService } from "@/lib/effect/server/convex";
import { effectRoute } from "@/lib/effect/server/route";
import { UpstreamHttp } from "@/lib/effect/server/upstream-http";
import {
  COINGECKO_PRO_BASE_URL,
  type CoinGeckoMarketsRow,
  coingeckoHeaders,
  decodeCoinResponse,
  decodeMarketsRows,
} from "@/lib/effect/server/vendors/coingecko";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

function parseCsv(value: string | null): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

function parseSparkline(args: { raw: string | null; defaultValue: boolean }): boolean {
  if (!args.raw) return args.defaultValue;
  const v = args.raw.trim().toLowerCase();
  if (v === "0" || v === "false" || v === "no") return false;
  if (v === "1" || v === "true" || v === "yes") return true;
  return args.defaultValue;
}

function parseLimit(args: {
  raw: string | null;
  requestedIdsCount: number;
}): number {
  // For explicit ID lookups, default to "all requested" (up to 500) so bulk quote
  // callers don't accidentally trigger partial maps + expensive fallbacks.
  if (!args.raw) {
    if (args.requestedIdsCount > 0) return Math.min(500, Math.max(1, args.requestedIdsCount));
    return 100;
  }

  const parsed = Number(args.raw);
  if (!Number.isFinite(parsed)) return args.requestedIdsCount > 0 ? Math.min(500, Math.max(1, args.requestedIdsCount)) : 100;

  // Top-coins mode uses a single `coins/markets` page (max 250). ID mode supports chunking (max 500).
  const max = args.requestedIdsCount > 0 ? 500 : 250;
  return Math.min(max, Math.max(1, Math.floor(parsed)));
}

function marketsUrl(args: {
  ids?: ReadonlyArray<string>;
  perPage: number;
  sparkline: boolean;
}): string {
  const url = new URL(`${COINGECKO_PRO_BASE_URL}/coins/markets`);
  url.searchParams.set("vs_currency", "usd");
  url.searchParams.set("order", "market_cap_desc");
  url.searchParams.set("per_page", String(Math.min(250, Math.max(1, args.perPage))));
  url.searchParams.set("page", "1");
  // Sparkline is expensive for large batches; allow callers to disable.
  url.searchParams.set("sparkline", args.sparkline ? "true" : "false");
  url.searchParams.set("price_change_percentage", "1h,24h,7d,30d");
  if (args.ids && args.ids.length > 0) {
    url.searchParams.set("ids", args.ids.join(","));
    url.searchParams.set("per_page", String(Math.min(250, args.ids.length)));
  }
  return url.toString();
}

function coinUrl(id: string): string {
  const url = new URL(`${COINGECKO_PRO_BASE_URL}/coins/${encodeURIComponent(id)}`);
  url.searchParams.set("localization", "false");
  url.searchParams.set("tickers", "false");
  url.searchParams.set("market_data", "true");
  url.searchParams.set("community_data", "false");
  url.searchParams.set("developer_data", "false");
  url.searchParams.set("sparkline", "false");
  return url.toString();
}

function chunk<T>(items: ReadonlyArray<T>, size: number): Array<Array<T>> {
  const out: Array<Array<T>> = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function quoteFromMarketsRow(row: CoinGeckoMarketsRow) {
  const sparkline7d =
    Array.isArray(row.sparkline_in_7d?.price) && row.sparkline_in_7d.price.length >= 2
      ? row.sparkline_in_7d.price.filter((v) => typeof v === "number" && Number.isFinite(v))
      : undefined;

  return {
    id: row.id,
    name: row.name,
    symbol: row.symbol?.toUpperCase?.() ? row.symbol.toUpperCase() : row.symbol,
    market_cap_rank: row.market_cap_rank ?? null,
    image: row.image,
    current_price: row.current_price ?? null,
    market_cap: row.market_cap ?? null,
    total_volume: row.total_volume ?? null,
    price_change_percentage_24h: row.price_change_percentage_24h ?? null,
    price_change_percentage_1h_in_currency: row.price_change_percentage_1h_in_currency ?? null,
    price_change_percentage_7d_in_currency: row.price_change_percentage_7d_in_currency ?? null,
    price_change_percentage_30d_in_currency: row.price_change_percentage_30d_in_currency ?? null,
    circulating_supply: row.circulating_supply ?? null,
    max_supply: row.max_supply ?? null,
    last_updated: row.last_updated ?? new Date().toISOString(),
    sparkline7d,
  };
}

interface CoingeckoMarketUpsertItem {
  coingeckoId: string;
  symbol: string;
  name: string;
  image: string;
  currentPrice?: number;
  marketCap?: number;
  marketCapRank?: number;
  totalVolume?: number;
  circulatingSupply?: number;
  maxSupply?: number;
  lastUpdated: string;
}

const MAX_QUOTE_IDS = 500;
const MAX_LOOKUP_TERMS = 50;

export const GET = effectRoute(
  (request: NextRequest) =>
    Effect.gen(function* () {
      const convex = yield* ConvexService;
      const http = yield* UpstreamHttp;

      const searchParams = request.nextUrl.searchParams;
      // Ids become upstream URLs and Convex tracking rows, so only well-formed
      // ids pass; symbol/name lookups are capped so they cannot fan out.
      const ids = parseCsv(searchParams.get("ids")).filter(isCoinGeckoId).slice(0, MAX_QUOTE_IDS);
      const symbols = parseCsv(searchParams.get("symbols"))
        .filter((s) => s.length <= 32)
        .slice(0, MAX_LOOKUP_TERMS);
      const names = parseCsv(searchParams.get("names"))
        .filter((s) => s.length <= 64)
        .slice(0, MAX_LOOKUP_TERMS);
      const category = searchParams.get("category");
      const limit = parseLimit({ raw: searchParams.get("limit"), requestedIdsCount: ids.length });

      let resolvedIds: string[] = [];
      let warning: string | null = null;

      if (ids.length > 0) {
        resolvedIds = ids;
      } else if (symbols.length > 0) {
        const symbolMatches = yield* Effect.all(
          symbols.map((symbol) =>
            convex.serverQuery(
              api.coins.getCoinGeckoCoinsBySymbol,
              { symbol },
              { label: "getCoinGeckoCoinsBySymbol" },
            ),
          ),
          { concurrency: 16 },
        );
        resolvedIds = symbolMatches.flat().map((c) => c.coingeckoId);
      } else if (names.length > 0) {
        const nameMatches = yield* Effect.all(
          names.map((name) =>
            convex.serverQuery(
              api.coins.searchCoinGeckoCoins,
              { query: name, limit: Math.min(25, limit) },
              { label: "searchCoinGeckoCoins" },
            ),
          ),
          { concurrency: 16 },
        );
        resolvedIds = nameMatches.flat().map((c) => c.coingeckoId);
      } else if (category) {
        warning = "Category filtering is not yet available; returning top coins.";
      }

      resolvedIds = Array.from(new Set(resolvedIds)).slice(0, limit);

      const sparkline = parseSparkline({
        raw: searchParams.get("sparkline"),
        // Default: keep sparkline for small sets, disable for large bulk requests to avoid timeouts.
        defaultValue: resolvedIds.length <= 150,
      });

      const data: Record<string, unknown> = {};

      const apiKey = env.X_CG_PRO_API_KEY;

      if (apiKey) {
        const headers = coingeckoHeaders(apiKey);
        const fetchMarkets = (chunkIds?: ReadonlyArray<string>, perPage?: number) =>
          http.requestJson({
            vendor: "coingecko",
            endpoint: marketsUrl({
              ids: chunkIds,
              perPage: perPage ?? chunkIds?.length ?? limit,
              sparkline,
            }),
            decode: decodeMarketsRows,
            init: { headers, next: { revalidate: 30 } },
            timeoutMs: 15_000,
          });

        const rows =
          resolvedIds.length > 0
            ? (yield* Effect.all(
                chunk(resolvedIds, 250).map((idChunk) => fetchMarkets(idChunk)),
                { concurrency: 3 },
              )).flat()
            : yield* fetchMarkets(undefined, limit);

        for (const row of rows) {
          data[row.id] = quoteFromMarketsRow(row);
        }

        if (resolvedIds.length > 0) {
          const missingIds = resolvedIds.filter((id) => data[id] === undefined);
          if (missingIds.length > 0) {
            // Fallback: some valid CoinGecko ids occasionally don't show up in `coins/markets`.
            // Try the per-coin endpoint to avoid blank watchlist rows.
            const MAX_FALLBACK_COINS = 25;
            if (missingIds.length > MAX_FALLBACK_COINS) {
              warning = warning
                ? `${warning} ${missingIds.length} coins missing from markets; skipping per-coin fallback.`
                : `${missingIds.length} coins missing from markets; skipping per-coin fallback.`;
            } else {
              yield* Effect.all(
                missingIds.map((id) =>
                  http
                    .requestJson({
                      vendor: "coingecko",
                      endpoint: coinUrl(id),
                      decode: decodeCoinResponse,
                      init: { headers, next: { revalidate: 30 } },
                      retry: false,
                    })
                    .pipe(
                      Effect.map((coin) => {
                        const md = coin.market_data;
                        const image = coin.image?.large ?? coin.image?.small ?? coin.image?.thumb ?? "";
                        data[id] = {
                          id: coin.id ?? id,
                          name: coin.name ?? id,
                          symbol: coin.symbol?.toUpperCase?.() ? coin.symbol.toUpperCase() : (coin.symbol ?? "N/A"),
                          market_cap_rank: md?.market_cap_rank ?? null,
                          image,
                          current_price: md?.current_price?.usd ?? null,
                          market_cap: md?.market_cap?.usd ?? null,
                          total_volume: md?.total_volume?.usd ?? null,
                          price_change_percentage_24h: md?.price_change_percentage_24h ?? null,
                          price_change_percentage_1h_in_currency:
                            md?.price_change_percentage_1h_in_currency?.usd ?? null,
                          price_change_percentage_7d_in_currency:
                            md?.price_change_percentage_7d_in_currency?.usd ?? null,
                          price_change_percentage_30d_in_currency:
                            md?.price_change_percentage_30d_in_currency?.usd ?? null,
                          circulating_supply: md?.circulating_supply ?? null,
                          max_supply: md?.max_supply ?? null,
                          last_updated: md?.last_updated ?? new Date().toISOString(),
                        };
                      }),
                      // Per-item swallow (matches previous behavior), but visible in logs.
                      Effect.catch((error) =>
                        Effect.sync(() => {
                          console.warn(`[coingecko-quotes] per-coin fallback failed for ${id}: ${error._tag}`);
                        }),
                      ),
                    ),
                ),
                { concurrency: 6 },
              );
            }

            const stillMissing = missingIds.filter((id) => data[id] === undefined);

            // Only schedule a backend refresh when something is actually missing;
            // don't make every read pay for a no-op mutation round trip.
            if (stillMissing.length > 0) {
              yield* convex.warmup(
                api.coingeckoWarmup.requestMarketsRefresh,
                { coingeckoIds: stillMissing },
                "coingecko-quotes:requestMarketsRefresh",
              );
            }
          }

          // Persist what we *did* fetch into Convex so portfolio/watchlist rendering works even
          // when clients later fall back to cached DB data.
          const marketItems: CoingeckoMarketUpsertItem[] = [];
          for (const id of resolvedIds) {
            const row = data[id] as
              | {
                  id: string;
                  name: string;
                  symbol: string;
                  image: string;
                  current_price: number | null;
                  market_cap: number | null;
                  market_cap_rank: number | null;
                  total_volume: number | null;
                  circulating_supply: number | null;
                  max_supply: number | null;
                  last_updated: string;
                }
              | undefined;
            if (!row) continue;
            marketItems.push({
              coingeckoId: row.id,
              symbol: row.symbol,
              name: row.name,
              image: row.image,
              currentPrice: row.current_price ?? undefined,
              marketCap: row.market_cap ?? undefined,
              marketCapRank:
                row.market_cap_rank !== null && row.market_cap_rank > 0 ? row.market_cap_rank : undefined,
              totalVolume: row.total_volume ?? undefined,
              circulatingSupply: row.circulating_supply ?? undefined,
              maxSupply: row.max_supply ?? undefined,
              lastUpdated: row.last_updated,
            });
          }

          // Fire-and-forget: persisting fresh quotes into Convex is a cache
          // warm, not part of the response. Don't serialize mutation chunks
          // on the hot read path.
          for (const itemChunk of chunk(marketItems, 100)) {
            yield* convex.warmup(
              api.coingeckoMarkets.upsertMarketDataBatch,
              { items: itemChunk },
              "coingecko-quotes:upsertMarketDataBatch",
            );
          }
        }
      } else {
        warning = warning
          ? `${warning} Missing CoinGecko API key; falling back to cached DB.`
          : "Missing CoinGecko API key; falling back to cached DB.";

        const marketDocs =
          resolvedIds.length > 0
            ? yield* Effect.all(
                resolvedIds.map((id) =>
                  convex.serverQuery(
                    api.coingeckoMarkets.getMarketDataByCoingeckoId,
                    { coingeckoId: id },
                    { label: "getMarketDataByCoingeckoId" },
                  ),
                ),
                { concurrency: 16 },
              )
            : yield* convex.serverQuery(
                api.coingeckoMarkets.getTopMarketDataByRank,
                { limit },
                { label: "getTopMarketDataByRank" },
              );

        for (const doc of marketDocs) {
          if (!doc) continue;
          data[doc.coingeckoId] = {
            id: doc.coingeckoId,
            name: doc.name,
            symbol: doc.symbol,
            market_cap_rank: doc.marketCapRank ?? null,
            image: doc.image,
            current_price: doc.currentPrice ?? null,
            market_cap: doc.marketCap ?? null,
            total_volume: doc.totalVolume ?? null,
            price_change_percentage_24h: doc.priceChangePercentage24h ?? null,
            circulating_supply: doc.circulatingSupply ?? null,
            max_supply: doc.maxSupply ?? null,
            last_updated: doc.lastUpdated,
          };
        }
      }

      return NextResponse.json(
        {
          data,
          status: {
            timestamp: new Date().toISOString(),
            error_code: 0,
            error_message: warning ?? "",
          },
        },
        {
          status: 200,
          headers: {
            "Cache-Control": "private, max-age=30, stale-while-revalidate=60",
          },
        },
      );
    }),
  { name: "coingecko-quotes", requireAuth: true },
);
