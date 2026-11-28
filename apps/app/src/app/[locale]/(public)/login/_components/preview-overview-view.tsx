"use client";

import { EventsFeedGroups } from "@/app/[locale]/(dashboard)/overview/overview-events-feed-card/events-feed-list";
import { PortfolioValueCard } from "@/app/[locale]/(dashboard)/overview/overview-portfolio-value-card";
import { useReducedMotion } from "motion/react";
import { useMemo, useState } from "react";
import type { ShowcaseOverview } from "../_lib/showcase-types";

const noop = () => {};

/**
 * Mirrors `OverviewHoldingsSection`'s render tree with static data: the real
 * `PortfolioValueCard` on the left and real `EventCard`s on the right.
 * The live page splits its columns 5/7; the preview keeps that split at the
 * app's 1440px width.
 */
export function PreviewOverviewView({
  overview,
  generatedAtMs,
}: {
  overview: ShowcaseOverview;
  generatedAtMs: number;
}) {
  const [activeTimeScale, setActiveTimeScale] = useState("1d");
  const shouldReduceMotion = useReducedMotion();
  const groups = useMemo(
    () => [{ label: "Today", events: overview.events }],
    [overview.events],
  );

  return (
    <div className="grid w-full grid-cols-12 items-start gap-4">
      {/* The card renders as two surfaces (value and chart, then breadth), so
          the column keeps them stacked the way the live page does. */}
      <div className="col-span-5 space-y-4">
        <PortfolioValueCard
          displayValueUsd={overview.valueUsd}
          livePositions={null}
          hasHoldings
          rangeChange={overview.rangeChange}
          chartNote={null}
          activeTimeScale={activeTimeScale}
          setActiveTimeScale={setActiveTimeScale}
          portfolioChartPoints={overview.portfolioPoints}
          marketPoints={overview.marketPoints}
          onScrub={noop}
          breadth={overview.breadth}
          breadthGroups={overview.breadthGroups}
          breadthLoading={false}
        />
      </div>
      {/* The live feed's shell is a transparent Card; its insets alone are
          what the picture needs. */}
      <div className="col-span-7 px-5 pb-5">
        <section aria-label="Activity feed">
          <EventsFeedGroups
            groups={groups}
            nowMs={generatedAtMs}
            shouldReduceMotion={shouldReduceMotion}
            showEventActions={false}
          />
        </section>
      </div>
    </div>
  );
}
