"use client";

import {
  type WatchlistCardCoin,
  WatchlistCardView,
} from "@/app/[locale]/(dashboard)/watchlist/_components/watchlist-card";
import { WatchlistHeaderActionButton } from "@/app/[locale]/(dashboard)/watchlist/_components/watchlist-page-view";
import {
  AddTokenIcon,
  CreateWatchlistIcon,
  WatchlistsIcon,
} from "@/components/watchlist-icons";
import type { AggregateDataPoint } from "@/hooks/use-coingecko-watchlist-aggregate-chart-isolated";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
} from "@v1/ui/breadcrumb";
import type { UTCTimestamp } from "lightweight-charts";
import { useMemo } from "react";
import type { ShowcaseWatchlist } from "../_lib/showcase-types";

const noop = () => {};

/** Four columns, three rows, as the app lays them out at 1440px. */
const CARD_COUNT = 12;

/**
 * Mirrors `WatchlistPageView` (header row) + `WatchlistsGrid` (grid) with the
 * real `WatchlistCardView`, fed precomputed series instead of live queries.
 * The preview's window sets the insets; this view is only the content column.
 */
export function PreviewWatchlistsView({
  watchlists,
  chartsReady,
}: {
  watchlists: ReadonlyArray<ShowcaseWatchlist>;
  /** Charts are canvas-only; the initial paint keeps the card's placeholder. */
  chartsReady: boolean;
}) {
  const cards = useMemo(
    () =>
      watchlists.slice(0, CARD_COUNT).map((watchlist) => ({
        ...watchlist,
        aggregateData: watchlist.aggregatePoints.map(
          (point): AggregateDataPoint => ({
            time: point.time as UTCTimestamp,
            value: point.value,
          }),
        ),
        // ShowcaseCoin satisfies the card's stricter coin type structurally.
        cardCoins: watchlist.coins as WatchlistCardCoin[],
      })),
    [watchlists],
  );

  return (
    <div className="w-full space-y-6">
      <div className="flex items-center justify-between py-1">
        <div className="flex items-center gap-4">
          <div className="rounded-md">
            <Breadcrumb>
              <BreadcrumbList>
                <BreadcrumbItem>
                  <BreadcrumbPage className="inline-flex items-center gap-2 text-sm">
                    <WatchlistsIcon className="size-5 text-muted-foreground" />
                    <span>Watchlists</span>
                  </BreadcrumbPage>
                </BreadcrumbItem>
              </BreadcrumbList>
            </Breadcrumb>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <WatchlistHeaderActionButton
            ariaLabel="Create Watchlist"
            icon={CreateWatchlistIcon}
            tooltip={{ label: "Create Watchlist", keys: ["Shift", "N"] }}
            onClick={noop}
          />
          <WatchlistHeaderActionButton
            ariaLabel="Add Token"
            icon={AddTokenIcon}
            tooltip={{ label: "Add Token", keys: ["Shift", "A"] }}
            onClick={noop}
          />
        </div>
      </div>

      {/* The live grid is viewport-responsive; the preview's column is laid out
          at 1440px, where the app shows four columns. */}
      <div className="relative grid grid-cols-4 gap-6">
        {cards.map((card) => (
          <div key={card.group._id}>
            <WatchlistCardView
              name={card.group.name}
              icon={card.group.icon}
              color={card.group.color}
              coins={card.cardCoins}
              aggregateData={card.aggregateData}
              isChartReady={chartsReady && card.aggregateData.length > 0}
              isChartPending={!chartsReady}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
