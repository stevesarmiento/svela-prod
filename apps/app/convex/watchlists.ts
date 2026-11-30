import { v } from "convex/values";
import { getCanonicalClerkId, getUserByClerkId } from "./_lib/user_lookup";
import {
  getCanonicalHoldingsByCoinId,
  partitionHoldingsByGroup,
  pruneCanonicalHoldingsIfUnlisted,
  resolveHoldingsByCoinId,
  setCanonicalHoldings,
  withCanonicalHoldings,
} from "./_lib/holdings";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

// Input bounds for the identity-gated mutations below. The deployment URL is
// public, so every signed-in caller can send arbitrary arguments.
const MAX_BULK_COIN_IDS = 500;
const MAX_GROUPS_PER_USER = 200;
const COIN_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;

function assertGroupText(args: {
  name?: string;
  description?: string;
  icon?: string;
  color?: string;
}): void {
  if (args.name !== undefined && args.name.length > 80) throw new Error("Name is too long");
  if (args.description !== undefined && args.description.length > 500) {
    throw new Error("Description is too long");
  }
  if (args.icon !== undefined && args.icon.length > 64) throw new Error("Icon is too long");
  if (args.color !== undefined && args.color.length > 32) throw new Error("Color is too long");
}

const watchlistGroupValidator = v.object({
  _id: v.id("watchlistGroups"),
  _creationTime: v.number(),
  userId: v.id("users"),
  name: v.string(),
  slug: v.string(),
  description: v.optional(v.string()),
  icon: v.optional(v.string()),
  color: v.optional(v.string()),
  isDefault: v.boolean(),
  createdAt: v.number(),
  updatedAt: v.number(),
});

const watchlistItemValidator = v.object({
  _id: v.id("watchlists"),
  _creationTime: v.number(),
  userId: v.id("users"),
  watchlistGroupId: v.id("watchlistGroups"),
  coinId: v.string(),
  holdings: v.optional(v.number()),
});

async function getCurrentUser(ctx: QueryCtx | MutationCtx) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) return null;
  const user = await getUserByClerkId(ctx.db, identity.subject);
  return user ?? null;
}

function buildOverviewSnapshotCacheKey(clerkId: string): string {
  return `overview:watchlist:snapshot:v4:${clerkId}`;
}

async function markOverviewSnapshotStale(ctx: MutationCtx, clerkId: string) {
  // Canonicalize so prod + linked dev sessions invalidate the same cache entries.
  const canonicalClerkId = await getCanonicalClerkId(ctx.db, clerkId);
  const keys = [
    buildOverviewSnapshotCacheKey(canonicalClerkId),
    `overview:dailyBrief:${canonicalClerkId}:watchlist:24h`,
    `overview:dailyBrief:${canonicalClerkId}:watchlist:7d`,
  ];

  await Promise.all(
    keys.map(async (cacheKey) => {
      const existing = await ctx.db
        .query("apiCache")
        .withIndex("by_key", (q) => q.eq("cacheKey", cacheKey))
        .first();
      if (!existing) return;
      await ctx.db.patch(existing._id, { expiresAt: 0 });
    }),
  );
}

async function listWatchlistGroupsForUser(ctx: QueryCtx, userId: Id<"users">) {
  return await ctx.db
    .query("watchlistGroups")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .order("desc")
    .collect();
}

async function getDefaultWatchlistGroupForUser(ctx: QueryCtx, userId: Id<"users">) {
  return await ctx.db
    .query("watchlistGroups")
    .withIndex("by_user_default", (q) => q.eq("userId", userId).eq("isDefault", true))
    .first();
}

// Helper function to generate URL-friendly slug
function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '') // Remove special characters
    .trim()
    .replace(/\s+/g, '-') // Replace spaces with hyphens
    .replace(/-+/g, '-') // Replace multiple hyphens with single
    .substring(0, 50); // Limit length
}

// ================================
// Authenticated (browser → Convex)
// ================================

export const listMyWatchlistGroups = query({
  args: {},
  returns: v.array(watchlistGroupValidator),
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];

    return await ctx.db
      .query("watchlistGroups")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .order("desc")
      .collect();
  },
});

export const createMyWatchlistGroup = mutation({
  args: {
    name: v.string(),
    description: v.optional(v.string()),
    icon: v.optional(v.string()),
    color: v.optional(v.string()),
  },
  returns: v.id("watchlistGroups"),
  handler: async (ctx, args) => {
    assertGroupText(args);
    const user = await getCurrentUser(ctx);
    if (!user) throw new Error("Not authenticated");

    const existingWatchlistItem = await ctx.db
      .query("watchlists")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .first();
    const shouldSeedDefaults = existingWatchlistItem === null;

    const existingGroups = await ctx.db
      .query("watchlistGroups")
      .withIndex("by_user_slug", (q) => q.eq("userId", user._id))
      .take(MAX_GROUPS_PER_USER + 1);
    if (existingGroups.length > MAX_GROUPS_PER_USER) throw new Error("Too many watchlists");

    let baseSlug = generateSlug(args.name);
    if (!baseSlug) baseSlug = "watchlist";

    let slug = baseSlug;
    let counter = 1;
    while (true) {
      const existing = await ctx.db
        .query("watchlistGroups")
        .withIndex("by_user_slug", (q) => q.eq("userId", user._id).eq("slug", slug))
        .first();
      if (!existing) break;
      slug = `${baseSlug}-${counter}`;
      counter += 1;
    }

    const now = Date.now();
    const groupId = await ctx.db.insert("watchlistGroups", {
      userId: user._id,
      name: args.name,
      slug,
      description: args.description,
      icon: args.icon,
      color: args.color,
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    });

    if (shouldSeedDefaults) {
      const seedCoinIds = ["bitcoin", "ethereum", "solana"] as const;

      await Promise.all(
        seedCoinIds.map(async (coinId) => {
          const existing = await ctx.db
            .query("watchlists")
            .withIndex("by_group_coin", (q) => q.eq("watchlistGroupId", groupId).eq("coinId", coinId))
            .first();
          if (existing) return;
          await ctx.db.insert("watchlists", {
            userId: user._id,
            watchlistGroupId: groupId,
            coinId,
          });
        }),
      );

      await ctx.runMutation(internal.coingeckoState._touchTrackedCoinsBatch, {
        coingeckoIds: [...seedCoinIds],
        reason: "watchlist",
        lastSeen: now,
      });

      await ctx.scheduler.runAfter(0, internal.coingeckoJobs.refreshMarketsByIds, {
        coingeckoIds: [...seedCoinIds],
      });

      await Promise.all(
        seedCoinIds.flatMap((coingeckoId) => [
          ctx.scheduler.runAfter(0, internal.coingeckoJobs.refreshSingleMarketChart, {
            coingeckoId,
            days: "7",
          }),
          ctx.scheduler.runAfter(0, internal.coingeckoJobs.refreshSingleMarketChart, {
            coingeckoId,
            days: "1",
          }),
          ctx.scheduler.runAfter(0, internal.coingeckoJobs.refreshSingleOhlc, {
            coingeckoId,
            days: "1",
          }),
        ]),
      );
    }

    return groupId;
  },
});

export const updateMyWatchlistGroup = mutation({
  args: {
    groupId: v.id("watchlistGroups"),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    icon: v.optional(v.string()),
    color: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    assertGroupText(args);
    const user = await getCurrentUser(ctx);
    if (!user) throw new Error("Not authenticated");

    const group = await ctx.db.get(args.groupId);
    if (!group || group.userId !== user._id) throw new Error("Watchlist group not found");

    const now = Date.now();
    const updates: {
      updatedAt: number;
      name?: string;
      slug?: string;
      description?: string;
      icon?: string;
      color?: string;
    } = { updatedAt: now };

    if (args.name !== undefined) {
      const trimmed = args.name.trim();
      updates.name = trimmed;

      if (trimmed !== group.name) {
        let baseSlug = generateSlug(trimmed);
        if (!baseSlug) baseSlug = "watchlist";

        let slug = baseSlug;
        let counter = 1;
        while (true) {
          const existing = await ctx.db
            .query("watchlistGroups")
            .withIndex("by_user_slug", (q) => q.eq("userId", user._id).eq("slug", slug))
            .first();
          if (!existing || existing._id === args.groupId) break;
          slug = `${baseSlug}-${counter}`;
          counter += 1;
        }
        updates.slug = slug;
      }
    }

    if (args.description !== undefined) updates.description = args.description;
    if (args.icon !== undefined) updates.icon = args.icon;
    if (args.color !== undefined) updates.color = args.color;

    await ctx.db.patch(args.groupId, updates);

    return null;
  },
});

export const deleteMyWatchlistGroup = mutation({
  args: { groupId: v.id("watchlistGroups") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) throw new Error("Not authenticated");
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Not authenticated");

    const group = await ctx.db.get(args.groupId);
    if (!group || group.userId !== user._id) throw new Error("Watchlist group not found");
    if (group.isDefault) throw new Error("Cannot delete default watchlist");

    const watchlistItems = await ctx.db
      .query("watchlists")
      .withIndex("by_group", (q) => q.eq("watchlistGroupId", args.groupId))
      .collect();

    const coinIds = Array.from(new Set(watchlistItems.map((item) => item.coinId)));
    await Promise.all(watchlistItems.map((item) => ctx.db.delete(item._id)));

    await Promise.all(
      coinIds.map(async (coinId) => {
        const remaining = await ctx.db
          .query("watchlists")
          .withIndex("by_coin", (q) => q.eq("coinId", coinId))
          .first();
        if (remaining) return;
        await ctx.runMutation(internal.coingeckoState._removeTrackedCoinReason, {
          coingeckoId: coinId,
          reason: "watchlist",
        });
      }),
    );

    // Drop canonical holdings for coins that no longer appear on any of the
    // user's watchlists.
    await Promise.all(
      coinIds.map((coinId) => pruneCanonicalHoldingsIfUnlisted(ctx.db, user._id, coinId)),
    );

    await ctx.db.delete(args.groupId);
    await markOverviewSnapshotStale(ctx, identity.subject);
    return null;
  },
});

export const getMyDefaultWatchlist = query({
  args: {},
  returns: v.array(watchlistItemValidator),
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];

    const defaultGroup = await ctx.db
      .query("watchlistGroups")
      .withIndex("by_user_default", (q) => q.eq("userId", user._id).eq("isDefault", true))
      .first();
    if (!defaultGroup) return [];

    const items = await ctx.db
      .query("watchlists")
      .withIndex("by_group", (q) => q.eq("watchlistGroupId", defaultGroup._id))
      .collect();
    return await withCanonicalHoldings(ctx.db, user._id, items);
  },
});

export const getMyWatchlistByGroup = query({
  args: { groupId: v.id("watchlistGroups") },
  returns: v.array(watchlistItemValidator),
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];

    const group = await ctx.db.get(args.groupId);
    if (!group || group.userId !== user._id) return [];

    const items = await ctx.db
      .query("watchlists")
      .withIndex("by_group", (q) => q.eq("watchlistGroupId", args.groupId))
      .collect();
    return await withCanonicalHoldings(ctx.db, user._id, items);
  },
});

export const getMyWatchlistBySlug = query({
  args: { slug: v.string() },
  returns: v.union(
    v.object({
      group: watchlistGroupValidator,
      items: v.array(watchlistItemValidator),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;

    const group = await ctx.db
      .query("watchlistGroups")
      .withIndex("by_user_slug", (q) => q.eq("userId", user._id).eq("slug", args.slug))
      .first();
    if (!group) return null;

    const items = await ctx.db
      .query("watchlists")
      .withIndex("by_group", (q) => q.eq("watchlistGroupId", group._id))
      .collect();

    return { group, items: await withCanonicalHoldings(ctx.db, user._id, items) };
  },
});

export const getMyAllWatchlistCoinIds = query({
  args: {},
  returns: v.array(v.string()),
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];

    const items = await ctx.db
      .query("watchlists")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .collect();

    const unique = Array.from(new Set(items.map((item) => item.coinId))).filter((id) => id.length > 0);
    unique.sort();
    return unique;
  },
});

export const addToMyWatchlist = mutation({
  args: { coinId: v.string(), groupId: v.optional(v.id("watchlistGroups")) },
  returns: v.id("watchlists"),
  handler: async (ctx, args) => {
    if (!COIN_ID_RE.test(args.coinId)) throw new Error("Invalid coin id");
    const user = await getCurrentUser(ctx);
    if (!user) throw new Error("Not authenticated");
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Not authenticated");

    let targetGroupId = args.groupId;
    if (!targetGroupId) {
      const defaultGroup = await ctx.db
        .query("watchlistGroups")
        .withIndex("by_user_default", (q) => q.eq("userId", user._id).eq("isDefault", true))
        .first();

      if (!defaultGroup) {
        const now = Date.now();
        targetGroupId = await ctx.db.insert("watchlistGroups", {
          userId: user._id,
          name: "My Watchlist",
          slug: "my-watchlist",
          description: "Default watchlist",
          isDefault: true,
          createdAt: now,
          updatedAt: now,
        });
      } else {
        targetGroupId = defaultGroup._id;
      }
    }

    const group = await ctx.db.get(targetGroupId);
    if (!group || group.userId !== user._id) throw new Error("Watchlist group not found");

    const existing = await ctx.db
      .query("watchlists")
      .withIndex("by_group_coin", (q) => q.eq("watchlistGroupId", targetGroupId).eq("coinId", args.coinId))
      .first();
    if (existing) return existing._id;

    const id = await ctx.db.insert("watchlists", {
      userId: user._id,
      watchlistGroupId: targetGroupId,
      coinId: args.coinId,
    });

    await ctx.runMutation(internal.coingeckoState._touchTrackedCoin, {
      coingeckoId: args.coinId,
      reason: "watchlist",
      lastSeen: Date.now(),
    });

    await ctx.scheduler.runAfter(0, internal.coingeckoJobs.refreshMarketsByIds, {
      coingeckoIds: [args.coinId],
    });
    await ctx.scheduler.runAfter(0, internal.coingeckoJobs.refreshSingleMarketChart, {
      coingeckoId: args.coinId,
      days: "7",
    });
    await ctx.scheduler.runAfter(0, internal.coingeckoJobs.refreshSingleMarketChart, {
      coingeckoId: args.coinId,
      days: "1",
    });
    await ctx.scheduler.runAfter(0, internal.coingeckoJobs.refreshSingleOhlc, {
      coingeckoId: args.coinId,
      days: "1",
    });

    await markOverviewSnapshotStale(ctx, identity.subject);

    return id;
  },
});

export const removeFromMyWatchlist = mutation({
  args: { coinId: v.string(), groupId: v.optional(v.id("watchlistGroups")) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;

    let targetGroupId = args.groupId;
    if (!targetGroupId) {
      const defaultGroup = await ctx.db
        .query("watchlistGroups")
        .withIndex("by_user_default", (q) => q.eq("userId", user._id).eq("isDefault", true))
        .first();
      if (!defaultGroup) return null;
      targetGroupId = defaultGroup._id;
    } else {
      // A caller-supplied group must belong to the caller.
      const group = await ctx.db.get(targetGroupId);
      if (!group || group.userId !== user._id) return null;
    }

    const row = await ctx.db
      .query("watchlists")
      .withIndex("by_group_coin", (q) => q.eq("watchlistGroupId", targetGroupId).eq("coinId", args.coinId))
      .first();
    if (!row || row.userId !== user._id) return null;

    await ctx.db.delete(row._id);
    await pruneCanonicalHoldingsIfUnlisted(ctx.db, user._id, args.coinId);

    const remaining = await ctx.db
      .query("watchlists")
      .withIndex("by_coin", (q) => q.eq("coinId", args.coinId))
      .first();
    if (!remaining) {
      await ctx.runMutation(internal.coingeckoState._removeTrackedCoinReason, {
        coingeckoId: args.coinId,
        reason: "watchlist",
      });
    }

    await markOverviewSnapshotStale(ctx, identity.subject);
    return null;
  },
});

/**
 * Set or clear the canonical token quantity for a coin. The `groupId` only
 * scopes the permission check (the coin must be on that watchlist); the value
 * itself is stored once per (user, coin) in `coinHoldings`, so it shows up on
 * every watchlist containing the coin. Passing `null` or `0` clears the
 * position — holdings are strictly positive everywhere else in the system.
 */
export const setMyWatchlistItemHoldings = mutation({
  args: {
    groupId: v.id("watchlistGroups"),
    coinId: v.string(),
    holdings: v.union(v.number(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) throw new Error("Not authenticated");
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Not authenticated");

    const group = await ctx.db.get(args.groupId);
    if (!group || group.userId !== user._id) throw new Error("Watchlist group not found");

    const row = await ctx.db
      .query("watchlists")
      .withIndex("by_group_coin", (q) =>
        q.eq("watchlistGroupId", args.groupId).eq("coinId", args.coinId),
      )
      .first();
    if (!row || row.userId !== user._id) throw new Error("Watchlist item not found");

    if (args.holdings !== null && (!Number.isFinite(args.holdings) || args.holdings < 0)) {
      throw new Error("Holdings must be a non-negative number");
    }

    // Zero means "no position": normalize to null so clearing is this
    // mutation's explicit contract, not a side effect of the canonical
    // layer's strictly-positive validity gate silently deleting the row.
    const holdings = args.holdings === 0 ? null : args.holdings;

    await setCanonicalHoldings(ctx.db, user._id, args.coinId, holdings);

    // Clear any lingering legacy row-level values for this coin so the
    // deprecated field can't disagree with the canonical table.
    const userRows = await ctx.db
      .query("watchlists")
      .withIndex("by_user_coin", (q) => q.eq("userId", user._id).eq("coinId", args.coinId))
      .collect();
    await Promise.all(
      userRows
        .filter((userRow) => userRow.holdings !== undefined)
        .map((userRow) =>
          ctx.db.replace(userRow._id, {
            userId: userRow.userId,
            watchlistGroupId: userRow.watchlistGroupId,
            coinId: userRow.coinId,
          }),
        ),
    );

    await markOverviewSnapshotStale(ctx, identity.subject);
    return null;
  },
});

export const removeBulkFromMyWatchlist = mutation({
  args: { coinIds: v.array(v.string()), groupId: v.optional(v.id("watchlistGroups")) },
  returns: v.object({ removedCount: v.number() }),
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) return { removedCount: 0 };
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return { removedCount: 0 };

    let targetGroupId = args.groupId;
    if (!targetGroupId) {
      const defaultGroup = await ctx.db
        .query("watchlistGroups")
        .withIndex("by_user_default", (q) => q.eq("userId", user._id).eq("isDefault", true))
        .first();
      if (!defaultGroup) return { removedCount: 0 };
      targetGroupId = defaultGroup._id;
    } else {
      // A caller-supplied group must belong to the caller.
      const group = await ctx.db.get(targetGroupId);
      if (!group || group.userId !== user._id) return { removedCount: 0 };
    }

    const uniqueCoinIds = Array.from(new Set(args.coinIds))
      .filter((id) => id.length > 0)
      .slice(0, MAX_BULK_COIN_IDS);
    if (uniqueCoinIds.length === 0) return { removedCount: 0 };

    const rows = await Promise.all(
      uniqueCoinIds.map((coinId) =>
        ctx.db
          .query("watchlists")
          .withIndex("by_group_coin", (q) => q.eq("watchlistGroupId", targetGroupId!).eq("coinId", coinId))
          .first(),
      ),
    );

    const toDelete = rows.filter(
      (r): r is NonNullable<typeof r> => r !== null && r.userId === user._id,
    );
    await Promise.all(toDelete.map((r) => ctx.db.delete(r._id)));
    await Promise.all(
      toDelete.map((r) => pruneCanonicalHoldingsIfUnlisted(ctx.db, user._id, r.coinId)),
    );

    await Promise.all(
      uniqueCoinIds.map(async (coinId) => {
        const remaining = await ctx.db
          .query("watchlists")
          .withIndex("by_coin", (q) => q.eq("coinId", coinId))
          .first();
        if (remaining) return;
        await ctx.runMutation(internal.coingeckoState._removeTrackedCoinReason, {
          coingeckoId: coinId,
          reason: "watchlist",
        });
      }),
    );

    await markOverviewSnapshotStale(ctx, identity.subject);
    return { removedCount: toDelete.length };
  },
});

export const removeFromAllMyWatchlists = mutation({
  args: { coinId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user) return null;
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;

    const rows = await ctx.db
      .query("watchlists")
      .withIndex("by_user_coin", (q) => q.eq("userId", user._id).eq("coinId", args.coinId))
      .collect();
    if (rows.length === 0) return null;

    await Promise.all(rows.map((row) => ctx.db.delete(row._id)));
    await pruneCanonicalHoldingsIfUnlisted(ctx.db, user._id, args.coinId);

    const remaining = await ctx.db
      .query("watchlists")
      .withIndex("by_coin", (q) => q.eq("coinId", args.coinId))
      .first();
    if (!remaining) {
      await ctx.runMutation(internal.coingeckoState._removeTrackedCoinReason, {
        coingeckoId: args.coinId,
        reason: "watchlist",
      });
    }

    await markOverviewSnapshotStale(ctx, identity.subject);
    return null;
  },
});

export const removeBulkFromAllMyWatchlists = mutation({
  args: { coinIds: v.array(v.string()) },
  returns: v.object({ removedCount: v.number() }),
  handler: async (ctx, args) => {
    if (args.coinIds.length > MAX_BULK_COIN_IDS) throw new Error("Too many coin ids");
    const user = await getCurrentUser(ctx);
    if (!user) return { removedCount: 0 };
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return { removedCount: 0 };

    const uniqueCoinIds = Array.from(new Set(args.coinIds)).filter((id) => id.length > 0);
    if (uniqueCoinIds.length === 0) return { removedCount: 0 };

    const removedByCoin = await Promise.all(
      uniqueCoinIds.map(async (coinId) => {
        const rows = await ctx.db
          .query("watchlists")
          .withIndex("by_user_coin", (q) => q.eq("userId", user._id).eq("coinId", coinId))
          .collect();
        if (rows.length === 0) return { coinId, removed: 0 };
        await Promise.all(rows.map((row) => ctx.db.delete(row._id)));
        await pruneCanonicalHoldingsIfUnlisted(ctx.db, user._id, coinId);
        return { coinId, removed: rows.length };
      }),
    );

    const removedCount = removedByCoin.reduce((sum, row) => sum + row.removed, 0);

    await Promise.all(
      removedByCoin.flatMap(({ coinId, removed }) => {
        if (removed <= 0) return [];
        return [
          (async () => {
            const remaining = await ctx.db
              .query("watchlists")
              .withIndex("by_coin", (q) => q.eq("coinId", coinId))
              .first();
            if (remaining) return;
            await ctx.runMutation(internal.coingeckoState._removeTrackedCoinReason, {
              coingeckoId: coinId,
              reason: "watchlist",
            });
          })(),
        ];
      }),
    );

    await markOverviewSnapshotStale(ctx, identity.subject);
    return { removedCount };
  },
});

export const getMyWatchlistBootstrap = query({
  args: {},
  returns: v.object({
    groups: v.array(watchlistGroupValidator),
    defaultGroup: v.union(watchlistGroupValidator, v.null()),
    defaultItems: v.array(watchlistItemValidator),
    allCoinIds: v.array(v.string()),
  }),
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) {
      return {
        groups: [],
        defaultGroup: null,
        defaultItems: [],
        allCoinIds: [],
      };
    }

    const [groups, defaultGroup, items] = await Promise.all([
      ctx.db
        .query("watchlistGroups")
        .withIndex("by_user", (q) => q.eq("userId", user._id))
        .order("desc")
        .collect(),
      ctx.db
        .query("watchlistGroups")
        .withIndex("by_user_default", (q) => q.eq("userId", user._id).eq("isDefault", true))
        .first(),
      ctx.db
        .query("watchlists")
        .withIndex("by_user", (q) => q.eq("userId", user._id))
        .collect(),
    ]);

    const defaultItems = defaultGroup
      ? await ctx.db
          .query("watchlists")
          .withIndex("by_group", (q) => q.eq("watchlistGroupId", defaultGroup._id))
          .collect()
      : [];

    const allCoinIds = Array.from(new Set(items.map((item) => item.coinId))).filter((id) => id.length > 0);
    allCoinIds.sort();

    return {
      groups,
      defaultGroup: defaultGroup ?? null,
      defaultItems: await withCanonicalHoldings(ctx.db, user._id, defaultItems),
      allCoinIds,
    };
  },
});

export const getMyWatchlistNavBootstrap = query({
  args: {},
  returns: v.object({
    groups: v.array(watchlistGroupValidator),
    defaultGroup: v.union(watchlistGroupValidator, v.null()),
  }),
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) {
      return {
        groups: [],
        defaultGroup: null,
      };
    }

    const [groups, defaultGroup] = await Promise.all([
      listWatchlistGroupsForUser(ctx, user._id),
      getDefaultWatchlistGroupForUser(ctx, user._id),
    ]);

    return {
      groups,
      defaultGroup: defaultGroup ?? null,
    };
  },
});

export const getMyWatchlistsPageBootstrap = query({
  args: {},
  returns: v.object({
    groups: v.array(watchlistGroupValidator),
    defaultGroup: v.union(watchlistGroupValidator, v.null()),
    itemsByGroupId: v.record(v.string(), v.array(watchlistItemValidator)),
  }),
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) {
      return {
        groups: [],
        defaultGroup: null,
        itemsByGroupId: {},
      };
    }

    const [groups, defaultGroup, rawItems] = await Promise.all([
      listWatchlistGroupsForUser(ctx, user._id),
      getDefaultWatchlistGroupForUser(ctx, user._id),
      ctx.db
        .query("watchlists")
        .withIndex("by_user", (q) => q.eq("userId", user._id))
        .collect(),
    ]);

    const items = await withCanonicalHoldings(ctx.db, user._id, rawItems);

    const itemsByGroupId: Record<string, Array<(typeof items)[number]>> = {};
    for (const group of groups) {
      itemsByGroupId[group._id] = [];
    }
    for (const item of items) {
      const groupId = item.watchlistGroupId;
      if (!itemsByGroupId[groupId]) {
        itemsByGroupId[groupId] = [];
      }
      itemsByGroupId[groupId]!.push(item);
    }

    return {
      groups,
      defaultGroup: defaultGroup ?? null,
      itemsByGroupId,
    };
  },
});

export const getMyHoldingsAcrossWatchlists = query({
  args: {},
  returns: v.object({
    positions: v.array(
      v.object({
        coinId: v.string(),
        holdings: v.number(),
      }),
    ),
    totalHoldings: v.number(),
    coinsWithHoldings: v.number(),
  }),
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) {
      return { positions: [], totalHoldings: 0, coinsWithHoldings: 0 };
    }

    const [rows, canonicalByCoinId] = await Promise.all([
      ctx.db
        .query("watchlists")
        .withIndex("by_user", (q) => q.eq("userId", user._id))
        .collect(),
      getCanonicalHoldingsByCoinId(ctx.db, user._id),
    ]);

    // One canonical value per coin — a coin on several watchlists is still a
    // single position and is never summed across rows.
    const holdingsByCoinId = resolveHoldingsByCoinId(rows, canonicalByCoinId);

    const positions = Array.from(holdingsByCoinId.entries())
      .map(([coinId, holdings]) => ({ coinId, holdings }))
      .sort((a, b) => a.coinId.localeCompare(b.coinId));

    const totalHoldings = positions.reduce((sum, row) => sum + row.holdings, 0);

    return {
      positions,
      totalHoldings,
      coinsWithHoldings: positions.length,
    };
  },
});

export const getMyHoldingsBreakdownByWatchlistGroup = query({
  args: {},
  returns: v.array(
    v.object({
      group: watchlistGroupValidator,
      positions: v.array(
        v.object({
          coinId: v.string(),
          holdings: v.number(),
        }),
      ),
      totalHoldings: v.number(),
      coinsWithHoldings: v.number(),
    }),
  ),
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return [];

    const [groups, rows, canonicalByCoinId] = await Promise.all([
      ctx.db
        .query("watchlistGroups")
        .withIndex("by_user", (q) => q.eq("userId", user._id))
        .collect(),
      ctx.db
        .query("watchlists")
        .withIndex("by_user", (q) => q.eq("userId", user._id))
        .collect(),
      getCanonicalHoldingsByCoinId(ctx.db, user._id),
    ]);

    const groupsById = new Map(groups.map((group) => [group._id, group] as const));

    // Attribute each coin's canonical holdings to exactly one group so
    // summing group totals never double-counts multi-watchlist coins.
    const holdingsByCoinId = resolveHoldingsByCoinId(rows, canonicalByCoinId);
    const holdingsByGroupId = partitionHoldingsByGroup(rows, holdingsByCoinId);

    const result = Array.from(holdingsByGroupId.entries())
      .map(([groupId, byCoin]) => {
        const group = groupsById.get(groupId);
        if (!group) return null;

        const positions = Array.from(byCoin.entries())
          .map(([coinId, coinHoldings]) => ({ coinId, holdings: coinHoldings }))
          .sort((a, b) => a.coinId.localeCompare(b.coinId));

        const totalHoldings = positions.reduce((sum, row) => sum + row.holdings, 0);

        return {
          group,
          positions,
          totalHoldings,
          coinsWithHoldings: positions.length,
        };
      })
      .filter(
        (row): row is NonNullable<typeof row> =>
          row !== null && row.positions.length > 0,
      );

    // Stable ordering for UI; we’ll sort by USD client-side once quotes arrive.
    result.sort((a, b) => a.group.name.localeCompare(b.group.name));
    return result;
  },
});
