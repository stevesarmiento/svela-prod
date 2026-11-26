# Rehearsal: login product preview

The right pane of `/login`: the real aggr.watch dashboard (its own components
over static showcase data) framed and choreographed on a stageshow `Stage`
(`login-product-preview.tsx`, `login-preview.css`, the three `preview-*-view`
files). The kit lives in `src/components/stageshow/kit` (stage, cursor, Roll
and Window only; the rest of the kit was not copied).

Gold: `dark-hero` (a dark browser window inset top-left on a dark page, off the
right, one lit change on a real row). Kept: the corner-bleed layout, one 40px
gutter, the kit `Window` with the app's address in a pill, dark theme. Changed:
the ground is the page's painting rather than black, so the window carries a
long soft shadow; the window is whole vertically (inset top and bottom) because
the product's dock is anchored to its foot; three pages instead of one list,
switched from the dock by a cursor.

Beats (about 13s, `script` in `login-product-preview.tsx`):
1. Watchlists at rest, 2.6s. The cursor waits off shot.
2. Cursor presses Screener in the dock; the body crossfades (200ms, 8px rise),
   the title rolls to "Token Screener", the address rolls to `/screener`. 3.4s.
3. Cursor presses Overview; "Good morning, Steven" and the portfolio value.
   The payoff, held 3.8s.
4. Cursor presses Watchlists: the reset, with a cause. The cursor moves back
   to empty surface, where the loop began.

Poster (reduced motion, thumbnails): the overview.

Captured: width 1600 (pane 880, scale 0.92); host page at 1280×900,
1920×1080 and 1920×800; states (`--states`); one full loop at 500ms; reduced
motion (`--reduced --still`); the opening still and the payoff still with
`--gate`. No phone width: the pane is `hidden lg:block`, so there is no stage
under 1024px and no `compact` design.

Gate (last run, all four):
- loop: `rehearsal passed (necessary, not sufficient: …)`
- states: `rehearsal passed (…)`
- opening still: `rehearsal passed (…)`
- payoff still (`--at overview`): `rehearsal passed (…)`
Coverage is reported `inconclusive` on every motion run (largest sampling gap
135 to 190ms): the page is heavy (Liveline canvases, NumberFlow). The gate
counts never-intentional lines only, and those are at 0.

Film lines that remain (candidates, not gate lines), each judged on a frame:
- `translucent icon`, `touching "+5"`, `half-pixel glyph` (Smart Search icon),
  `near-tangent` (card ring): the product's own components (watchlist card,
  AvatarCircles, screener filter button). Left as the product draws them.
- `clipped … by div.ss-window__body` on the overview and `layout: … leaves
  -Npx below its last child`: the breadth list and the feed run under the dock
  and past the window's foot, as the product's page does when scrolled. The
  body now dissolves over its last 40px (`.lp-body` mask) so no row is sliced
  by the window's edge; the dock sits outside the mask.
- `hard edge`/`jump: ck-qr-shine` and `jump: span "—"`,
  `appears with no entrance: svela-number-flow-react`: the cards' loading
  shine and the first values landing in the first ~1.4s after page load, once,
  before the charts are ready. The product's own loading state.
- `manual: … geometry is moving` on `--at overview --still`: the still is
  taken as the page crossfade lands; the payoff frame itself is settled.

Fixed during rehearsal (each from a gate line or a frame):
- `uneven gutters` ×4: the hand-drawn app panel read as a tile with cards set
  on it; replaced with the kit `Window` (browser chrome, the real address).
- `unsized text "Watchlists"`: the breadcrumb sized to 14px.
- `framing: "Updated:" cut by the crop`: the auto-refresh indicator dropped.
- `spills its slot` ×3: event-card chips wrapped at the feed's width; the
  overview columns are 376/440 so every card's chips sit on one line.
- `lands on a transform`: pages keep a layer (`will-change: transform`).
- `clipped` third card row under the dock: four cards, two rows.
- `near aligned` title vs breadcrumb: the logo is 20px with an 8px gap, the
  same slot the page header gives its icon, so both texts share one edge.

Review: see the fresh-eye list below.

Assumptions:
- The painting stays as the pane's ground (the brief was the mocks, not the
  page); the window's shadow is tuned for it.
- The dock is the product's bottom chrome, so it floats over content as it
  does in the app; content under it fades rather than slices.
- Hover-to-pause and clicking the dock were dropped: the preview is an
  authored loop now (`pointer-events: none`), not an interactive sample.

Unresolved:
- The dock covers the right end of the breadth rows and the feed's fourth
  card; the product does the same.

Not checked:
- A real browser at speed on a device (Chrome headless only, via film.mjs on
  macOS); pause/resume on tab hide; Safari and Firefox.
- The `sunrise`/other theme classes: the stage is always `dark`.
- A viewport shorter than 800px at 1920 wide, where the stage overflows the
  pane by a few px and the window's gutters shrink.
