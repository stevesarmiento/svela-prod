"use client";

import { MENU_ITEMS } from "@/components/navigation/bottom-nav-constants";
import { CommandSearchPillShell } from "@/components/navigation/command-search-pill-shell";
import { CommandSearchTrigger } from "@/components/navigation/command-search-trigger";
import { DockShell } from "@/components/navigation/navigation-dock";
import { NavigationItemButton } from "@/components/navigation/navigation-item-button";
import {
  TopNavAvatarButton,
  getRouteGreeting,
} from "@/components/navigation/top-nav";
import type { Act } from "@/components/stageshow/kit/act";
import { Roll } from "@/components/stageshow/kit/motion/Roll";
import { Stage } from "@/components/stageshow/kit/stage";
import { Window } from "@/components/stageshow/kit/window";
import { getShortcutForRoute } from "@/lib/keyboard-shortcuts";
import { bottomNavChromeMotionStyle } from "@/lib/motion-tokens";
import { SvelaLogo } from "@v1/ui/svela-logo";
import { TooltipProvider } from "@v1/ui/tooltip";
import { useEffect, useState } from "react";
import type { LoginShowcaseData } from "../_lib/showcase-types";
import "./login-preview.css";
import { PreviewOverviewView } from "./preview-overview-view";
import { PreviewScreenerView } from "./preview-screener-view";
import { PreviewWatchlistsView } from "./preview-watchlists-view";

type PreviewView = "watchlists" | "screener" | "overview";

interface SceneState {
  view: PreviewView;
}

const PREVIEW_USER_NAME = "Steven Sarmiento";

/** Dock tab → preview view. "Compare" has no preview pane (stays inert). */
const VIEW_BY_HREF: Partial<Record<string, PreviewView>> = {
  "/overview": "overview",
  "/watchlists": "watchlists",
  "/screener": "screener",
};

/** Same titles `TopNav` derives from the route. */
const STATIC_TITLES: Record<Exclude<PreviewView, "overview">, string> = {
  watchlists: "Watch",
  screener: "Token Screener",
};

/** The route each page lives at, for the browser's address bar. */
const PATHS: Record<PreviewView, string> = {
  watchlists: "watchlists",
  screener: "screener",
  overview: "overview",
};

/** Empty surface beside the dock, where the cursor rests before its first move. */
const REST = { x: 1100, y: 1002 };

const INITIAL: SceneState = { view: "watchlists" };
/** Reduced motion and thumbnails show the payoff: the portfolio overview. */
const POSTER: SceneState = { view: "overview" };

/**
 * The story: three pages of one app, each opened from the dock the way a
 * person would. Watchlists at rest, then the cursor presses Screener, then
 * Overview (the payoff: the portfolio value, held longest), then Watchlists
 * again, which is the loop's reset, with a cause. About 13 seconds.
 */
async function script(a: Act<SceneState>) {
  a.mark("watchlists");
  await a.wait(2600);
  await a.click({ at: "dock-screener", x: 0.7, y: 0.65 });
  a.put({ view: "screener" });
  a.mark("screener");
  await a.move(park(a));
  await a.wait(3000);
  await a.click({ at: "dock-overview", x: 0.7, y: 0.65 });
  a.put({ view: "overview" });
  a.mark("overview");
  await a.move(park(a));
  await a.wait(3400);
  await a.click({ at: "dock-watchlists", x: 0.7, y: 0.65 });
  a.put({ view: "watchlists" });
  await a.move(REST);
}

/**
 * After a press the cursor leaves the button it pressed: the empty band of
 * window under the dock, just past the search pill, measured so it holds at
 * every scale.
 */
function park(a: Act<SceneState>) {
  const pill = a.rect("search");
  return { x: pill.x + pill.width + 48, y: pill.y + pill.height + 14 };
}

function noop() {}

/**
 * The login page's product preview: the REAL dashboard shell (top nav, page
 * content, dock) rendered from the app's own components over static showcase
 * data, framed and choreographed on a stageshow `Stage`.
 */
export function LoginProductPreview({ data }: { data: LoginShowcaseData }) {
  const [mounted, setMounted] = useState(false);
  const [greeting, setGreeting] = useState<string | null>(null);

  // Client-only bits: canvas charts + time-of-day greeting (hydration-safe,
  // same pattern as TopNav).
  useEffect(() => {
    setMounted(true);
    setGreeting(getRouteGreeting());
  }, []);

  const firstName = PREVIEW_USER_NAME.split(" ")[0] ?? PREVIEW_USER_NAME;

  return (
    <TooltipProvider>
      <Stage<SceneState>
        width={1584}
        height={1048}
        fill
        theme="dark"
        initial={INITIAL}
        poster={POSTER}
        script={script}
        cursor={{ at: REST, style: "large" }}
        tokens={{ "--ss-font": "var(--font-abc-diatype), sans-serif" }}
        className="lp"
      >
        {(s) => {
          const title =
            s.view === "overview"
              ? `${greeting ?? "Good morning"}, ${firstName}`
              : STATIC_TITLES[s.view];
          return (
            <Window
              aria-label="A preview of the aggr.watch interface: the watchlists, screener and overview pages, opened from the dock"
              className="lp-win"
              url={
                <>
                  aggr.watch/<Roll>{PATHS[s.view]}</Roll>
                </>
              }
              urlShape="pill"
              body={{
                className: "lp-screen dark font-diatype text-white",
                // Sample UI: swallow every link/row click so nothing navigates
                // away from the login page (next/link bails when defaultPrevented).
                onClickCapture: (event) => event.preventDefault(),
              }}
            >
              <header className="lp-head">
                <span className="lp-logo">
                  <SvelaLogo width={20} height={20} adaptive={true} />
                </span>
                <span className="lp-title font-diatype-bold">
                  <Roll>{title}</Roll>
                </span>
                <span className="lp-avatar">
                  <TopNavAvatarButton displayName={PREVIEW_USER_NAME} />
                </span>
              </header>

              <div className="lp-body">
                <div className="lp-zoom">
                  <div
                    className="lp-view lp-view--watchlists"
                    data-on={s.view === "watchlists" || undefined}
                  >
                    <PreviewWatchlistsView
                      watchlists={data.watchlists}
                      chartsReady={mounted}
                    />
                  </div>
                  <div
                    className="lp-view lp-view--screener"
                    data-on={s.view === "screener" || undefined}
                  >
                    <PreviewScreenerView
                      coins={data.screenerCoins}
                      trailById={data.screenerTrailById}
                    />
                  </div>
                  <div
                    className="lp-view lp-view--overview"
                    data-on={s.view === "overview" || undefined}
                  >
                    <PreviewOverviewView
                      overview={data.overview}
                      generatedAtMs={data.generatedAtMs}
                    />
                  </div>
                </div>
              </div>

              <PreviewDock view={s.view} />
            </Window>
          );
        }}
      </Stage>
    </TooltipProvider>
  );
}

/** `BottomNav` chrome: dock + search pill, where the product puts them. */
function PreviewDock({ view }: { view: PreviewView }) {
  return (
    <nav aria-label="Preview navigation" className="lp-dock">
      <div
        className="relative flex max-w-full shrink-0 flex-nowrap items-center gap-2"
        style={bottomNavChromeMotionStyle()}
      >
        <DockShell mode="navigation">
          <div className="flex items-center gap-2">
            {MENU_ITEMS.map((item) => {
              const itemView = VIEW_BY_HREF[item.href];
              const isActive = itemView !== undefined && itemView === view;
              return (
                <span
                  key={item.href}
                  className="lp-dock__target"
                  data-target={itemView ? `dock-${itemView}` : undefined}
                >
                  <NavigationItemButton
                    icon={item.icon}
                    label={item.title}
                    tooltipLabel={item.title}
                    shortcut={getShortcutForRoute(item.href)}
                    isActive={isActive}
                    isExactActive={isActive}
                    onClick={noop}
                  />
                </span>
              );
            })}
          </div>
        </DockShell>

        <div className="lp-search" data-target="search">
          <CommandSearchPillShell>
            <div className="flex items-center">
              <CommandSearchTrigger onOpen={noop} />
            </div>
          </CommandSearchPillShell>
        </div>
      </div>
    </nav>
  );
}
