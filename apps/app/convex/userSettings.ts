import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import { getUserByClerkId } from "./_lib/user_lookup";
import type { Id } from "./_generated/dataModel";

const defaultUserSettings = {
  memoryEnabled: true,
  autoCleanupEnabled: false,
  retentionDays: "30",
  theme: "system",
  currency: "USD",
  dateFormat: "MM/DD/YYYY",
  emailNotifications: true,
  pushNotifications: true,
  priceAlerts: true,
  analyticsEnabled: true,
  shareUsageData: false,
} as const;

const userSettingsValueValidator = v.object({
  memoryEnabled: v.boolean(),
  autoCleanupEnabled: v.boolean(),
  retentionDays: v.string(),
  theme: v.string(),
  currency: v.string(),
  dateFormat: v.string(),
  emailNotifications: v.boolean(),
  pushNotifications: v.boolean(),
  priceAlerts: v.boolean(),
  analyticsEnabled: v.boolean(),
  shareUsageData: v.boolean(),
});

interface UserSettingsWrite {
  userId: Id<"users">;
  memoryEnabled: boolean;
  autoCleanupEnabled: boolean;
  retentionDays: string;
  createdAt: number;
  updatedAt: number;
  theme?: string;
  currency?: string;
  dateFormat?: string;
  emailNotifications?: boolean;
  pushNotifications?: boolean;
  priceAlerts?: boolean;
  analyticsEnabled?: boolean;
  shareUsageData?: boolean;
}

async function getCurrentUserId(ctx: QueryCtx | MutationCtx): Promise<Id<"users">> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("Not authenticated");

  const user = await getUserByClerkId(ctx.db, identity.subject);
  if (!user) throw new Error("User not found");
  return user._id;
}

export const getMyUserSettings = query({
  args: {},
  returns: userSettingsValueValidator,
  handler: async (ctx) => {
    const userId = await getCurrentUserId(ctx);

    const settings = await ctx.db
      .query("userSettings")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();

    if (!settings) return defaultUserSettings;

    return {
      memoryEnabled: settings.memoryEnabled,
      autoCleanupEnabled: settings.autoCleanupEnabled,
      retentionDays: settings.retentionDays,
      theme: settings.theme ?? defaultUserSettings.theme,
      currency: settings.currency ?? defaultUserSettings.currency,
      dateFormat: settings.dateFormat ?? defaultUserSettings.dateFormat,
      emailNotifications: settings.emailNotifications ?? defaultUserSettings.emailNotifications,
      pushNotifications: settings.pushNotifications ?? defaultUserSettings.pushNotifications,
      priceAlerts: settings.priceAlerts ?? defaultUserSettings.priceAlerts,
      analyticsEnabled: settings.analyticsEnabled ?? defaultUserSettings.analyticsEnabled,
      shareUsageData: settings.shareUsageData ?? defaultUserSettings.shareUsageData,
    };
  },
});

export const upsertMyUserSettings = mutation({
  args: {
    memoryEnabled: v.optional(v.boolean()),
    autoCleanupEnabled: v.optional(v.boolean()),
    retentionDays: v.optional(v.string()),
    theme: v.optional(v.string()),
    currency: v.optional(v.string()),
    dateFormat: v.optional(v.string()),
    emailNotifications: v.optional(v.boolean()),
    pushNotifications: v.optional(v.boolean()),
    priceAlerts: v.optional(v.boolean()),
    analyticsEnabled: v.optional(v.boolean()),
    shareUsageData: v.optional(v.boolean()),
  },
  returns: v.id("userSettings"),
  handler: async (ctx, args) => {
    for (const value of [args.retentionDays, args.theme, args.currency, args.dateFormat]) {
      if (value !== undefined && value.length > 32) throw new Error("Setting value is too long");
    }
    const userId = await getCurrentUserId(ctx);
    const settingsData = args;

    const existingSettings = await ctx.db
      .query("userSettings")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();

    const now = Date.now();

    if (existingSettings) {
      const nextSettings: UserSettingsWrite = {
        userId,
        memoryEnabled:
          settingsData.memoryEnabled ??
          existingSettings.memoryEnabled ??
          defaultUserSettings.memoryEnabled,
        autoCleanupEnabled:
          settingsData.autoCleanupEnabled ??
          existingSettings.autoCleanupEnabled ??
          defaultUserSettings.autoCleanupEnabled,
        retentionDays:
          settingsData.retentionDays ??
          existingSettings.retentionDays ??
          defaultUserSettings.retentionDays,
        createdAt: existingSettings.createdAt ?? now,
        updatedAt: now,
      };

      const theme = settingsData.theme ?? existingSettings.theme;
      if (theme !== undefined) nextSettings.theme = theme;
      const currency = settingsData.currency ?? existingSettings.currency;
      if (currency !== undefined) nextSettings.currency = currency;
      const dateFormat = settingsData.dateFormat ?? existingSettings.dateFormat;
      if (dateFormat !== undefined) nextSettings.dateFormat = dateFormat;
      const emailNotifications = settingsData.emailNotifications ?? existingSettings.emailNotifications;
      if (emailNotifications !== undefined) nextSettings.emailNotifications = emailNotifications;
      const pushNotifications = settingsData.pushNotifications ?? existingSettings.pushNotifications;
      if (pushNotifications !== undefined) nextSettings.pushNotifications = pushNotifications;
      const priceAlerts = settingsData.priceAlerts ?? existingSettings.priceAlerts;
      if (priceAlerts !== undefined) nextSettings.priceAlerts = priceAlerts;
      const analyticsEnabled = settingsData.analyticsEnabled ?? existingSettings.analyticsEnabled;
      if (analyticsEnabled !== undefined) nextSettings.analyticsEnabled = analyticsEnabled;
      const shareUsageData = settingsData.shareUsageData ?? existingSettings.shareUsageData;
      if (shareUsageData !== undefined) nextSettings.shareUsageData = shareUsageData;

      await ctx.db.replace(existingSettings._id, nextSettings);
      return existingSettings._id;
    }

    return await ctx.db.insert("userSettings", {
      userId,
      memoryEnabled: settingsData.memoryEnabled ?? defaultUserSettings.memoryEnabled,
      autoCleanupEnabled: settingsData.autoCleanupEnabled ?? defaultUserSettings.autoCleanupEnabled,
      retentionDays: settingsData.retentionDays ?? defaultUserSettings.retentionDays,
      theme: settingsData.theme,
      currency: settingsData.currency,
      dateFormat: settingsData.dateFormat,
      emailNotifications: settingsData.emailNotifications,
      pushNotifications: settingsData.pushNotifications,
      priceAlerts: settingsData.priceAlerts,
      analyticsEnabled: settingsData.analyticsEnabled,
      shareUsageData: settingsData.shareUsageData,
      createdAt: now,
      updatedAt: now,
    });
  },
});