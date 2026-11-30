import { v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalMutation, mutation, query } from "./_generated/server";

const sentimentValidator = v.union(
  v.literal("bullish"),
  v.literal("bearish"),
  v.literal("neutral"),
);

const newsCategoryValidator = v.union(
  v.literal("regulation"),
  v.literal("security"),
  v.literal("etf"),
  v.literal("partnership"),
  v.literal("market"),
  v.literal("tech"),
  v.literal("macro"),
  v.literal("other"),
);

export const listNewsByCoinId = query({
  args: {
    coingeckoId: v.string(),
    limit: v.optional(v.number()),
  },
  returns: v.array(
    v.object({
      articleId: v.id("coingeckoNewsArticles"),
      title: v.string(),
      url: v.string(),
      sourceName: v.union(v.string(), v.null()),
      postedAtIso: v.union(v.string(), v.null()),
      postedAtMs: v.number(),
      sentiment: v.union(sentimentValidator, v.null()),
      sentimentConfidence: v.union(v.number(), v.null()),
      sentimentUpdatedAt: v.union(v.number(), v.null()),
      aiSummary: v.union(v.string(), v.null()),
      aiCategory: v.union(newsCategoryValidator, v.null()),
    }),
  ),
  handler: async (ctx, args) => {
    // Cap matches the floating feed's largest "Pull" size.
    const limit = Math.min(50, Math.max(1, args.limit ?? 5));

    const links = await ctx.db
      .query("coingeckoNewsCoinLinks")
      .withIndex("by_coingecko_id_and_posted_at_ms", (q) =>
        q.eq("coingeckoId", args.coingeckoId),
      )
      .order("desc")
      .take(limit);

    const docs = await Promise.all(links.map((l) => ctx.db.get(l.articleId)));
    const out: Array<{
      articleId: (typeof links)[number]["articleId"];
      title: string;
      url: string;
      sourceName: string | null;
      postedAtIso: string | null;
      postedAtMs: number;
      sentiment: "bullish" | "bearish" | "neutral" | null;
      sentimentConfidence: number | null;
      sentimentUpdatedAt: number | null;
      aiSummary: string | null;
      aiCategory:
        | "regulation"
        | "security"
        | "etf"
        | "partnership"
        | "market"
        | "tech"
        | "macro"
        | "other"
        | null;
    }> = [];

    for (let i = 0; i < links.length; i++) {
      const link = links[i]!;
      const doc = docs[i];
      if (!doc) continue;
      out.push({
        articleId: doc._id,
        title: doc.title,
        url: doc.url,
        sourceName: doc.sourceName ?? null,
        postedAtIso: doc.postedAtIso ?? null,
        postedAtMs: doc.postedAtMs ?? link.postedAtMs,
        sentiment: doc.sentiment ?? null,
        sentimentConfidence: doc.sentimentConfidence ?? null,
        sentimentUpdatedAt: doc.sentimentUpdatedAt ?? null,
        aiSummary: doc.aiSummary ?? null,
        aiCategory: doc.aiCategory ?? null,
      });
    }

    return out;
  },
});

const NEWS_REFRESH_COOLDOWN_MS = 2 * 60 * 1000;
const NEWS_COIN_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * Gate for the user-triggered news refreshes: the coin must be a known
 * CoinGecko coin and not refreshed within the cooldown. Each refresh is a paid
 * CoinGecko call plus Gemini sentiment work, so callers cannot loop it or point
 * it at made-up ids.
 */
export const _claimNewsRefresh = internalMutation({
  args: { coingeckoId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    if (!NEWS_COIN_ID_RE.test(args.coingeckoId)) return false;

    const coin = await ctx.db
      .query("coingeckoCoins")
      .withIndex("by_coingecko_id", (q) => q.eq("coingeckoId", args.coingeckoId))
      .first();
    if (!coin) return false;

    const now = Date.now();
    const jobKey = `warmup:news-view:${args.coingeckoId}`;
    const existing = await ctx.db
      .query("jobState")
      .withIndex("by_job_key", (q) => q.eq("jobKey", jobKey))
      .first();
    if (existing && now - existing.updatedAt < NEWS_REFRESH_COOLDOWN_MS) return false;

    if (existing) {
      await ctx.db.patch(existing._id, { updatedAt: now });
    } else {
      await ctx.db.insert("jobState", { jobKey, cursor: undefined, createdAt: now, updatedAt: now });
    }
    return true;
  },
});

export const refreshNewsForCoin = mutation({
  args: {
    coingeckoId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const claimed: boolean = await ctx.runMutation(internal.coingeckoNews._claimNewsRefresh, {
      coingeckoId: args.coingeckoId,
    });
    if (!claimed) return null;

    await ctx.runMutation(internal.coingeckoState._touchTrackedCoin, {
      coingeckoId: args.coingeckoId,
      reason: "news",
      lastSeen: Date.now(),
    });

    await ctx.scheduler.runAfter(
      0,
      internal.coingeckoNewsJobs.refreshCoinNews,
      {
        coingeckoId: args.coingeckoId,
        perPage: 5,
      },
    );

    return null;
  },
});

export const refreshNewsForCoinNow = action({
  args: {
    coingeckoId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const claimed: boolean = await ctx.runMutation(internal.coingeckoNews._claimNewsRefresh, {
      coingeckoId: args.coingeckoId,
    });
    if (!claimed) return null;

    // Ensure this coin joins the rotation so future cron refreshes keep it warm.
    await ctx.runMutation(internal.coingeckoState._touchTrackedCoin, {
      coingeckoId: args.coingeckoId,
      reason: "news",
      lastSeen: Date.now(),
    });

    // Run the refresh action and wait for DB writes.
    await ctx.runAction(internal.coingeckoNewsJobs.refreshCoinNews, {
      coingeckoId: args.coingeckoId,
      perPage: 5,
    });

    return null;
  },
});

export const requestSentimentForArticles = mutation({
  args: {
    articleIds: v.array(v.id("coingeckoNewsArticles")),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const unique = Array.from(new Set(args.articleIds)).slice(0, 20);
    if (unique.length === 0) return null;

    await ctx.scheduler.runAfter(
      0,
      internal.coingeckoNewsJobs.analyzeSentimentBatch,
      {
        articleIds: unique,
      },
    );

    return null;
  },
});
