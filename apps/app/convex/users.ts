import { v } from "convex/values";
import { getUserByClerkId } from "./_lib/user_lookup";
import { mutation } from "./_generated/server";

const isDebug = process.env.LOG_LEVEL === "debug";

export const upsertCurrentUser = mutation({
  args: {
    email: v.optional(v.string()),
    fullName: v.optional(v.string()),
    avatarUrl: v.optional(v.string()),
  },
  returns: v.id("users"),
  handler: async (ctx, args) => {
    // Profile fields are client-supplied display data; keep them bounded.
    if ((args.email?.length ?? 0) > 320) throw new Error("Email is too long");
    if ((args.fullName?.length ?? 0) > 200) throw new Error("Name is too long");
    if ((args.avatarUrl?.length ?? 0) > 2048) throw new Error("Avatar URL is too long");
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Not authenticated");

    const clerkId = identity.subject;
    const email = args.email?.trim() || undefined;

    const existing = await getUserByClerkId(ctx.db, clerkId);

    if (existing) {
      // When matched via the linked devClerkId (local dev session), don't
      // overwrite production profile data with dev-instance values.
      if (existing.clerkId === clerkId) {
        await ctx.db.patch(existing._id, {
          email,
          fullName: args.fullName,
          avatarUrl: args.avatarUrl,
        });
      }
      return existing._id;
    }

    const id = await ctx.db.insert("users", {
      clerkId,
      email,
      fullName: args.fullName,
      avatarUrl: args.avatarUrl,
    });
    if (isDebug) console.log("[users.upsertCurrentUser] inserted", { userId: id });
    return id;
  },
});
