"use client";

import { useUser, useClerk, useSignIn } from "@clerk/nextjs";
import { useMutation, useQuery, useConvexAuth } from "convex/react";
import type { WatchlistGroup, WatchlistItem } from "@/lib/effect/watchlist-models";
import { useCallback } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";

interface AuthUser {
  id: string;
  email?: string;
  fullName?: string;
  avatarUrl?: string;
  walletAddress?: string;
  createdAt?: Date | number | null;
}

export function useAuth() {
  const { user, isLoaded } = useUser();
  const clerk = useClerk();
  const { signIn: clerkSignIn } = useSignIn();

  return {
    user: user
      ? ({
          id: user.id,
          email: user.emailAddresses[0]?.emailAddress,
          fullName: user.fullName ?? undefined,
          avatarUrl: user.imageUrl,
          walletAddress: user.primaryWeb3Wallet?.web3Wallet ?? undefined,
          createdAt: user.createdAt ?? null,
        } satisfies AuthUser)
      : null,
    signIn: (provider?: string) => {
      if (provider === "google" && clerkSignIn) {
        clerkSignIn.authenticateWithRedirect({
          strategy: "oauth_google",
          redirectUrl: "/sso-callback",
          redirectUrlComplete: "/watchlists",
        });
      } else {
        clerk.openSignIn({
          appearance: {
            baseTheme: undefined,
          },
        });
      }
    },
    signOut: () => clerk.signOut(),
    isLoading: !isLoaded,
    isAuthenticated: !!user,
  };
}

export function useWatchlist() {
  const { user, isLoaded } = useUser();
  const { isAuthenticated, isLoading: isConvexAuthLoading } = useConvexAuth();
  const enabled = Boolean(isLoaded && user?.id && isAuthenticated && !isConvexAuthLoading);

  const data = useQuery(
    api.watchlists.getMyDefaultWatchlist,
    enabled ? {} : "skip",
  ) as Array<WatchlistItem> | undefined;

  return data;
}

export function useWatchlistGroups() {
  const { user, isLoaded } = useUser();
  const { isAuthenticated, isLoading: isConvexAuthLoading } = useConvexAuth();
  const enabled = Boolean(isLoaded && user?.id && isAuthenticated && !isConvexAuthLoading);

  const data = useQuery(
    api.watchlists.listMyWatchlistGroups,
    enabled ? {} : "skip",
  ) as Array<WatchlistGroup> | undefined;

  return data;
}

export function useWatchlistByGroup(groupId?: string) {
  const { user, isLoaded } = useUser();
  const { isAuthenticated, isLoading: isConvexAuthLoading } = useConvexAuth();
  const enabled = Boolean(isLoaded && user?.id && groupId && isAuthenticated && !isConvexAuthLoading);

  const data = useQuery(
    api.watchlists.getMyWatchlistByGroup,
    enabled ? { groupId: groupId as Id<"watchlistGroups"> } : "skip",
  ) as Array<WatchlistItem> | undefined;

  return data;
}

export function useWatchlistBySlug(slug?: string) {
  const { user, isLoaded } = useUser();
  const { isAuthenticated, isLoading: isConvexAuthLoading } = useConvexAuth();
  const enabled = Boolean(isLoaded && user?.id && slug && isAuthenticated && !isConvexAuthLoading);

  const data = useQuery(
    api.watchlists.getMyWatchlistBySlug,
    enabled ? { slug: String(slug) } : "skip",
  ) as { group: WatchlistGroup; items: Array<WatchlistItem> } | null | undefined;

  return data;
}

export function useCreateWatchlistGroup() {
  const create = useMutation(api.watchlists.createMyWatchlistGroup);
  return (name: string, description?: string, icon?: string, color?: string) =>
    create({ name, description, icon, color });
}

export function useUpdateWatchlistGroup() {
  const update = useMutation(api.watchlists.updateMyWatchlistGroup);
  return (
    groupId: string,
    name?: string,
    description?: string,
    icon?: string,
    color?: string,
  ) => update({ groupId: groupId as Id<"watchlistGroups">, name, description, icon, color });
}

export function useDeleteWatchlistGroup() {
  const del = useMutation(api.watchlists.deleteMyWatchlistGroup);
  return (groupId: string) => del({ groupId: groupId as Id<"watchlistGroups"> });
}

export function useAddToWatchlistGroup() {
  const add = useMutation(api.watchlists.addToMyWatchlist);
  return (coinId: string, groupId?: string) =>
    add({ coinId, groupId: groupId ? (groupId as Id<"watchlistGroups">) : undefined });
}

export function useRemoveFromWatchlistGroup() {
  const remove = useMutation(api.watchlists.removeFromMyWatchlist);
  return (coinId: string, groupId?: string) =>
    remove({ coinId, groupId: groupId ? (groupId as Id<"watchlistGroups">) : undefined });
}

const BULK_REMOVE_CHUNK = 500;

export function useRemoveBulkFromWatchlist() {
  const bulkRemove = useMutation(api.watchlists.removeBulkFromMyWatchlist);
  // Stable identity: callers feed this into effect deps (e.g. the bottom-nav
  // selection bridge); a fresh closure per render would loop those effects.
  return useCallback(
    async (coinIds: string[], groupId?: string) => {
      // The server accepts at most BULK_REMOVE_CHUNK ids per call (see
      // MAX_BULK_COIN_IDS in convex/watchlists.ts); larger selections go out
      // in several calls so nothing is silently left behind.
      let removedCount = 0;
      for (let start = 0; start < coinIds.length; start += BULK_REMOVE_CHUNK) {
        const result = await bulkRemove({
          coinIds: coinIds.slice(start, start + BULK_REMOVE_CHUNK),
          groupId: groupId ? (groupId as Id<"watchlistGroups">) : undefined,
        });
        removedCount += result.removedCount;
      }
      return { removedCount };
    },
    [bulkRemove],
  );
}

export function useSetWatchlistItemHoldings() {
  const setHoldings = useMutation(api.watchlists.setMyWatchlistItemHoldings);
  return (groupId: string, coinId: string, holdings: number | null) =>
    setHoldings({
      groupId: groupId as Id<"watchlistGroups">,
      coinId,
      holdings,
    });
}
