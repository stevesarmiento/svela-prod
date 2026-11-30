import AggrAPI
import AggrCore
import SwiftUI

/// `/comparison` — aggregate view across ALL watchlists: normalized multi-line chart + accordion table.
/// With `AppScope.showsCompareChart` off, only the time range and the table remain.
struct CompareView: View {
  @Environment(AppEnvironment.self) private var env
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  /// Beside the chart the range is a per-visit control; without the chart it lives in the sort
  /// menu as a remembered setting.
  @State private var sessionScale: TimeScale = .d7
  @AppStorage("compare.timeScale") private var savedScale: TimeScale = .d7
  @State private var focusedGroupIDs: Set<String> = []
  @State private var expanded: Set<String> = []
  /// Watchlists already opened by default once; collapsing one afterwards sticks.
  @State private var openedByDefault: Set<String> = []
  @AppStorage("compare.watchlistSort") private var sort: WatchlistCardSort = .original
  @State private var seriesByGroup: [String: [TimePoint]] = [:]
  @State private var changeByCoin: [String: Double] = [:]
  @State private var loading = false
  /// Scrubbing the comparison chart turns the accordion rows into its readout.
  @State private var scrub = ComparisonScrubStore()
  @State private var membershipKey = ""
  @State private var showsRangeAndSort = false

  private var showsChart: Bool { env.router.scope.showsCompareChart }
  private var scale: TimeScale { showsChart ? sessionScale : savedScale }
  private var scaleBinding: Binding<TimeScale> { showsChart ? $sessionScale : $savedScale }

  var body: some View {
    let data = env.watchlistData
    ScrollView {
      VStack(spacing: 16) {
        if let error = data.bootstrapError {
          EmptyState(systemImage: "exclamationmark.triangle", title: "Couldn’t load watchlists", message: error,
                     actionTitle: "Retry") { data.start() }
        } else if !data.hasLoadedBootstrap {
          RingLoader(size: .large).padding(.top, 60)
        } else if data.groups.isEmpty {
          EmptyState(illustration: .comparison, title: "No watchlists to compare", message: "Create some watchlists to compare their performance here.",
                     actionTitle: "Create Watchlist") { env.router.watchlistSetup = .init(sourceID: nil) }
        } else {
          if showsChart { chartCard }
          WatchlistSectionHeader(sort: $sort, changePeriod: scale.label, accessibilityID: "comparison-watchlist-sort",
                                 timeScale: showsChart ? nil : scaleBinding, isPanelPresented: $showsRangeAndSort)
            .padding(.top, showsChart ? 0 : 8)
          WatchlistAccordionTable(scale: scale, expanded: $expanded, focusedGroupIDs: $focusedGroupIDs, sort: sort, seriesByGroup: seriesByGroup, changeByCoin: changeByCoin, loading: loading, scrub: scrub)
        }
      }
      .padding(.bottom, 24)
    }
    // Scrolling the page closes the panel, as it would a menu.
    .onScrollPhaseChange { _, phase in
      if phase == .interacting && showsRangeAndSort {
        showsRangeAndSort = false
      }
    }
    .rangeAndSortPanel(isPresented: $showsRangeAndSort, timeScale: scaleBinding, sort: $sort, changePeriod: scale.label,
                       accessibilityID: "comparison-watchlist-sort")
    .onChange(of: env.router.tab) { _, _ in showsRangeAndSort = false }
    .navigationTitle("")
    // Beside the profile button the page needs no title: the tab already says where you are.
    .modifier(SelectionNavigationModifier(tab: .compare, title: env.router.scope.compareHostsSettings ? "" : env.router.scope.compareTitle))
    .toolbar {
      if env.router.scope.compareHostsSettings && !env.selection.isActive {
        ToolbarItem(placement: .topBarLeading) { SettingsProfileButton() }
          .sharedBackgroundVisibility(.hidden)
      }
      if !env.selection.isActive {
        ToolbarItemGroup(placement: .topBarTrailing) {
          Button {
            let all = Set(data.groups.map(\.id))
            withAnimation(Motion.animation(Motion.ui, reduceMotion: reduceMotion)) {
              expanded = expanded == all ? [] : all
            }
          } label: { Label(expanded.count == data.groups.count ? "Collapse all" : "Expand all", image: expanded.count == data.groups.count ? "ActionCollapseWatchlists" : "ActionExpandWatchlists") }
          Button { env.router.sheet = .coinSearch(targetGroupId: data.selectedGroup?.id) } label: { Label("Add token", image: "ActionAddToken") }
          Button { env.router.watchlistSetup = .init(sourceID: nil) } label: { Label("Create watchlist", image: "ActionCreateWatchlist") }
        }
      }
    }
    .onChange(of: data.bootstrap, initial: true) { _, bootstrap in
      // The membership key sorts and joins every group; derive it when the bootstrap changes, not per body.
      let next = bootstrap.membershipKey
      if next != membershipKey { membershipKey = next }
      // Each watchlist opens the first time it appears (including one just created).
      if env.router.scope.opensWatchlistsByDefault {
        let fresh = Set(data.groups.map(\.id)).subtracting(openedByDefault)
        if !fresh.isEmpty {
          openedByDefault.formUnion(fresh)
          expanded.formUnion(fresh)
        }
      }
    }
    .task(id: "\(scale.rawValue)|\(membershipKey)|\(env.isSceneActive)|\(env.foregroundRevision)") {
      guard env.isSceneActive, !membershipKey.isEmpty else { return }
      var warmingPolls = 0
      while !Task.isCancelled {
        let warming = await loadSeries()
        // Re-poll warming series every few seconds (bounded) so the chart fills in without a
        // scale change; otherwise wait for the regular refresh.
        let interval: Duration
        if warming, warmingPolls < WatchlistDataStore.warmingPollLimit { warmingPolls += 1; interval = WatchlistDataStore.warmingPollInterval }
        else { warmingPolls = 0; interval = QueryPolicy.aggregateChart.refetchInterval ?? .seconds(300) }
        do { try await Task.sleep(for: interval) } catch { return }
      }
    }
  }

  private var chartCard: some View {
    let data = env.watchlistData
    let colors = ChartColors.generatePastelColors(data.groups.count)
    let series = data.groups.enumerated().map { i, g in
      MultiLineComparisonChart.Series(id: g.id, label: g.name, color: colors[i], points: seriesByGroup[g.id] ?? [])
    }
    return VStack {
      if series.allSatisfy({ $0.points.count < 2 }) {
        if loading { RingLoader().frame(height: 220) }
        else { Text(scale.isAggregateChangeUnavailable ? "N/A for this interval" : "No chart data yet").font(.footnote).foregroundStyle(.secondary).frame(height: 220) }
      } else {
        MultiLineComparisonChart(series: series, selectedIDs: focusedGroupIDs,
          datasetID: "watchlists", scale: scale, isActive: env.isSceneActive && env.router.tab == .compare,
          accessibilityID: "watchlists-comparison-chart", onSelection: scrub.setSelection)
        .frame(height: 300)
      }
      TimeScalePicker(scales: TimeScale.compareScales, selection: scaleBinding)
        .padding(.top, 12)
    }
    .padding(.vertical, 14)
    .padding(.horizontal, 16)
  }

  /// One batched market-chart fetch over the union of coins, then equal-weight series per group.
  /// Returns true when some series are still warming on the server and should be re-polled soon.
  @discardableResult
  private func loadSeries() async -> Bool {
    let data = env.watchlistData
    guard !scale.isAggregateChangeUnavailable else { seriesByGroup = [:]; changeByCoin = [:]; return false }
    let ids = data.bootstrap.allCoinIds
    guard !ids.isEmpty else { seriesByGroup = [:]; changeByCoin = [:]; loading = false; return false }
    loading = seriesByGroup.isEmpty
    let days = scale.marketChartDaysParam
    let fetched = await WatchlistDataStore.fetchMarketChartSeries(ids: ids, days: days, market: env.market, cache: env.queryCache, force: false)
    guard !Task.isCancelled else { return false }
    let end = scale.rangeEndMs()
    var out: [String: [TimePoint]] = [:]
    for g in data.groups {
      var byCoin: [String: [TimePoint]] = [:]; var warming = Set<String>()
      for id in data.coinIds(in: g) { if let s = fetched[id] { byCoin[id] = s.points; if s.warming { warming.insert(id) } } }
      out[g.id] = AggregateSeries.equalWeightReturnSeries(.init(byCoin: byCoin, warming: warming), scale: scale, rangeEndMs: end)
    }
    seriesByGroup = out
    changeByCoin = AggregateSeries.changePctByCoinId(fetched.mapValues(\.points))
    scrub.prices = fetched.mapValues(\.points)
    scrub.windowStart = out.values.compactMap { $0.first?.epochSeconds }.min().map(Double.init)
    loading = false
    // A token page opens on 1D. One batched request now means that chart is already cached when
    // a row is tapped, instead of being requested after the page is on screen.
    WatchlistDataStore.prefetchDayCharts(ids: ids, market: env.market, cache: env.queryCache)
    return await WatchlistDataStore.invalidateWarmingSeries(ids: ids, fetched: fetched, days: days, cache: env.queryCache)
  }
}

/// `watchlist-table.tsx`: accordion rows per watchlist with its tokens, aggregate %, coin rows (selection-enabled).
///
/// Group order, per-group aggregate change and the market-cap-sorted items are memoised on the
/// data they depend on; headers and rows are leaf views, so a scrub step only re-evaluates the
/// readouts that display the inspected value.
struct WatchlistAccordionTable: View {
  let scale: TimeScale
  @Binding var expanded: Set<String>
  @Binding var focusedGroupIDs: Set<String>
  var sort: WatchlistCardSort = .original
  let seriesByGroup: [String: [TimePoint]]
  let changeByCoin: [String: Double]
  let loading: Bool
  /// Chart scrub state; rows read the inspected return and price from it.
  var scrub = ComparisonScrubStore()
  @Environment(AppEnvironment.self) private var env
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var preparation = AccordionPreparation()

  var body: some View {
    let data = env.watchlistData
    let models = preparation.models(data: data, scale: scale, sort: sort, seriesByGroup: seriesByGroup)
    let isActive = env.isSceneActive && env.router.tab == .compare
    // Lazy and flat: only the rows on screen exist, so launch, a live tick, and coming back from a
    // token page cost what is visible, not every token in every watchlist. The gaps the nested
    // stacks used to give are padding on each row instead.
    let rowGap: CGFloat = env.selection.isActive ? 10 : 0
    LazyVStack(spacing: 0) {
      ForEach(models) { model in
        let isOpen = expanded.contains(model.id)
        GroupHeaderRow(model: model, scale: scale, loading: loading, isActive: isActive,
                       opensWatchlist: env.router.scope.compareHeadersOpenWatchlist,
                       canFocus: env.router.scope.showsCompareChart,
                       isExpanded: expanded.contains(model.id), isFocused: focusedGroupIDs.contains(model.id),
                       scrub: scrub, reduceMotion: reduceMotion,
                       toggleExpanded: {
                         withAnimation(Motion.animation(Motion.ui, reduceMotion: reduceMotion)) {
                           if expanded.contains(model.id) { expanded.remove(model.id) } else { expanded.insert(model.id) }
                         }
                       },
                       openWatchlist: {
                         env.selection.clear()
                         env.router.comparePath.append(.watchlist(groupId: model.id))
                       },
                       toggleFocused: {
                         if focusedGroupIDs.contains(model.id) { focusedGroupIDs.remove(model.id) } else { focusedGroupIDs.insert(model.id) }
                       })
          .padding(.bottom, 10)
        if isOpen {
          // Bare rows sit flush; they space out once they become cards for selection. An open
          // watchlist keeps its tokens clear of the next header.
          ForEach(model.rows) { row in
            CoinPanelRow(row: row, group: model.group, scale: scale, changeByCoin: changeByCoin, scrub: scrub)
              .padding(.bottom, row.id == model.rows.last?.id ? 20 : rowGap)
          }
        }
      }
    }
    .padding(.horizontal, 16)
    // Expanded watchlists first: their rows are the prices on screen; the rest feed the header badges.
    .livePrices((models.filter { expanded.contains($0.id) } + models.filter { !expanded.contains($0.id) }).flatMap { model in
      model.rows.map { LiveRow(coinId: $0.item.coinId, symbol: $0.symbol, referencePriceUsd: $0.currentPrice) }
    }, scope: "compare")
    .onAppear { registerSelection() }
    .onChange(of: expanded) { _, _ in registerSelection() }
    .onChange(of: data.bootstrap) { _, _ in
      registerSelection()
      focusedGroupIDs.formIntersection(data.groups.map(\.id))
    }
    .onChange(of: env.router.sheet) { _, sheet in
      if sheet == nil { registerSelection() }
    }
    // Back from a pushed watchlist page: the table is in front again and takes selection back.
    .onChange(of: env.router.comparePath.isEmpty) { _, isRoot in
      if isRoot { registerSelection() }
    }
    .onDisappear { env.selection.release(owner: "compare") }
  }

  private func registerSelection() {
    guard env.router.tab == .compare, env.router.comparePath.isEmpty, env.router.sheet == nil else { return }
    let data = env.watchlistData
    let visibleKeys = data.groups.filter { expanded.contains($0.id) }.flatMap { g in data.items(in: g).map { "\(g.id)|\($0.coinId)" } }
    env.selection.register(owner: "compare", selectableIds: visibleKeys, onRemove: { keys in
      var removed = 0, failed = 0
      let byGroup = Dictionary(grouping: keys.compactMap { k -> (String, String)? in let p = k.split(separator: "|"); return p.count == 2 ? (String(p[0]), String(p[1])) : nil }, by: \.0)
      for (groupId, pairs) in byGroup {
        do { removed += try await data.removeBulk(coinIds: pairs.map(\.1), from: groupId) } catch { failed += pairs.count }
      }
      if failed > 0 { throw SelectionStore.BulkRemoveError(removedCount: removed, failedCount: failed) }
    }, onAnalyze: { keys in
      env.router.openAnalysis(Array(Set(keys.map { String($0.split(separator: "|").last ?? "") })), sourceID: "selection-analyze")
    })
  }
}

/// Everything a header or panel needs, resolved once per data change.
struct AccordionGroupModel: Identifiable {
  struct Row: Identifiable {
    let item: WatchlistItem
    let symbol: String
    let name: String
    let imageURL: String?
    let currentPrice: Double?
    /// Quote-based change for the scale, used when the chart has no per-coin series.
    let quoteChange: Double?
    var id: String { item.id }
  }
  let group: WatchlistGroup
  let background: Color
  let border: Color
  let avatars: [TokenAvatarStack.Item]
  /// Aggregate return over the range, drawn beside the name while the watchlist is open.
  let series: [TimePoint]
  /// Latest charted return, else the quote-based estimate.
  let aggregateChange: Double?
  let isEstimate: Bool
  /// Items sorted by market cap, with their quote fields.
  let rows: [Row]
  var id: String { group.id }
}

/// Unobserved memo keyed on (bootstrap, quotes refresh, scale, sort, series). Building it inside
/// the table body still registers those reads with Observation, which is what the table needs.
@MainActor final class AccordionPreparation {
  private var bootstrap: WatchlistsPageBootstrap?
  private var quotesRevision: Int?
  private var scale: TimeScale?
  private var sort: WatchlistCardSort?
  private var seriesByGroup: [String: [TimePoint]] = [:]
  private var models: [AccordionGroupModel] = []
  private var colors: [String: (background: Color, border: Color)] = [:]

  func models(data: WatchlistDataStore, scale: TimeScale, sort: WatchlistCardSort, seriesByGroup: [String: [TimePoint]]) -> [AccordionGroupModel] {
    let bootstrap = data.bootstrap, quotesRevision = data.quotesRevision
    if self.bootstrap == bootstrap, self.quotesRevision == quotesRevision, self.scale == scale, self.sort == sort,
       self.seriesByGroup == seriesByGroup {
      return models
    }
    self.bootstrap = bootstrap; self.quotesRevision = quotesRevision; self.scale = scale; self.sort = sort
    self.seriesByGroup = seriesByGroup
    var byGroup: [String: AccordionGroupModel] = [:]
    for group in data.groups {
      let items = data.items(in: group)
      let quotes = items.map { data.quote($0.coinId) }
      let chartChange = scale.isAggregateChangeUnavailable ? nil : seriesByGroup[group.id]?.last?.value
      let estimate: Double? = (chartChange == nil && !scale.isAggregateChangeUnavailable)
        ? AggregateSeries.equalWeightFromQuotes(quotes.map { quote in
            quote.flatMap { AggregateSeries.quoteIntervalChange(scale: scale, change24h: $0.priceChangePercentage24h,
                                                                change7d: $0.priceChangePercentage7d, change30d: $0.priceChangePercentage30d) }
          })
        : nil
      let rows = zip(items, quotes).map { item, quote in
        (marketCap: quote?.marketCap ?? 0,
         row: AccordionGroupModel.Row(item: item, symbol: quote?.symbol ?? item.coinId, name: quote?.name ?? item.coinId,
                                      imageURL: quote?.image, currentPrice: quote?.currentPrice,
                                      quoteChange: quote.flatMap { AggregateSeries.quoteIntervalChange(scale: scale, change24h: $0.priceChangePercentage24h,
                                                                                                      change7d: $0.priceChangePercentage7d, change30d: $0.priceChangePercentage30d) }))
      }
      .sorted { $0.marketCap > $1.marketCap }
      .map(\.row)
      let themeKey = group.color ?? "default"
      let palette = colors[themeKey] ?? {
        let theme = ColorThemes.resolve(group.color)
        let resolved = (background: Color(oklch: theme.background), border: Color(oklch: theme.border))
        colors[themeKey] = resolved
        return resolved
      }()
      byGroup[group.id] = AccordionGroupModel(
        group: group, background: palette.background, border: palette.border,
        avatars: zip(items, quotes).map { .init(symbol: $1?.symbol ?? $0.coinId, imageURL: $1?.image) },
        series: seriesByGroup[group.id] ?? [], aggregateChange: chartChange ?? estimate,
        isEstimate: chartChange == nil && estimate != nil, rows: rows)
    }
    models = sort.ordered(data.groups, change: { byGroup[$0.id]?.aggregateChange }, tokenCount: { data.coinIds(in: $0).count })
      .compactMap { byGroup[$0.id] }
    return models
  }
}


/// One watchlist header: the name over its aggregate badge, and on the trailing side the
/// watchlist's tokens while it is closed or its aggregate chart once it is open (the tokens are
/// then listed right below). Open it is a bare row; closed it is a card like a token row. Only
/// the badge observes the scrub store.
private struct GroupHeaderRow: View {
  let model: AccordionGroupModel
  let scale: TimeScale
  let loading: Bool
  let isActive: Bool
  /// A tap opens the watchlist's page; otherwise it expands or collapses the row.
  let opensWatchlist: Bool
  /// Swipe-to-focus highlights the watchlist's line; without the chart the header is a plain row.
  let canFocus: Bool
  let isExpanded: Bool
  let isFocused: Bool
  let scrub: ComparisonScrubStore
  let reduceMotion: Bool
  let toggleExpanded: () -> Void
  let openWatchlist: () -> Void
  let toggleFocused: () -> Void
  /// About the subheadline name's height, so the inline icon grows with the text at larger type sizes.
  @ScaledMetric(relativeTo: .subheadline) private var inlineIconSize = 14.0

  var body: some View {
    let g = model.group
    Group {
      if canFocus {
        TokenSwipeCard(id: "scope-\(g.id)", openRowID: .constant(nil), isSelected: isFocused,
                       onToggleSelection: toggleFocused,
                       selectionIcon: "scope", selectionAccessibilityLabel: "Focus watchlist chart",
                       deselectionAccessibilityLabel: "Remove watchlist from chart focus", deleteTitle: "") { header }
      } else {
        header
      }
    }
    .accessibilityIdentifier("comparison-watchlist-\(g.id)")
    .accessibilityValue("\(isExpanded ? "Expanded" : "Collapsed")\(isFocused ? ", Chart focused" : "")")
    .accessibilityHint((opensWatchlist ? "Opens this watchlist." : "Tap to \(isExpanded ? "hide" : "show") tokens.")
      + (canFocus ? " Swipe right to \(isFocused ? "remove this watchlist from chart focus" : "focus this watchlist’s chart")." : ""))
  }

  private var header: some View {
    let g = model.group
    return Button(action: opensWatchlist ? openWatchlist : toggleExpanded) {
      HStack(spacing: 8) {
        // The watchlist's icon lives on its own page now. It stays here only where the row can be
        // swiped to focus the comparison chart, because the focus badge sits on it.
        if canFocus {
          // Sized to the two lines beside it (name over percent).
          WatchlistGroupIconView(icon: g.icon, size: 18)
            .foregroundStyle(.white.opacity(0.9))
            .frame(width: 32, height: 32)
            .background(model.background, in: .rect(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(model.border))
            .overlay(alignment: .bottomTrailing) {
              Image(systemName: "scope")
                .resizable()
                .scaledToFit()
                .fontWeight(.bold)
                .padding(4)
                .foregroundStyle(.white)
                .frame(width: 18, height: 18)
                .background(.blue, in: Circle())
                // The ring matches the page so the badge reads as cut out of the icon.
                .overlay(Circle().strokeBorder(Theme.background, lineWidth: 2))
                .scaleEffect(isFocused || reduceMotion ? 1 : 0, anchor: .center)
                .opacity(isFocused ? 1 : 0)
                .animation(reduceMotion ? nil : .snappy(duration: 0.25, extraBounce: 0.1), value: isFocused)
                .offset(x: 4, y: 4)
            }
            .accessibilityHidden(true)
        }

        VStack(alignment: .leading, spacing: 3) {
          // Open, the name is a label over its tokens and steps back so the token symbols lead.
          // Closed, it is the row's own title and keeps full strength.
          HStack(spacing: 6) {
            // The watchlist's own emoji or symbol, at the name's size and in the name's colour,
            // so it reads as part of the title. Where the large icon tile is shown it is not needed.
            if !canFocus {
              WatchlistGroupIconView(icon: g.icon, size: inlineIconSize)
                .foregroundStyle(isExpanded ? .secondary : .primary)
                .accessibilityHidden(true)
            }
            Text(g.name)
              .font(.system(.subheadline, design: .rounded, weight: .semibold))
              .foregroundStyle(isExpanded ? .secondary : .primary).lineLimit(1)
          }
          GroupHeaderBadge(groupID: g.id, scale: scale, loading: loading,
                           aggregateChange: model.aggregateChange, isEstimate: model.isEstimate, scrub: scrub)
        }
        .frame(maxWidth: .infinity, alignment: .leading)

        // Trailing: the aggregate chart while open, the watchlist's tokens while closed.
        if !isExpanded {
          TokenAvatarStack(items: model.avatars, maxVisible: 3, size: 24, usesGlass: false, leadingOnTop: true)
            .fixedSize().accessibilityHidden(true)
        } else if model.series.count >= 2 {
          AggrSparkline(points: model.series, isActive: isActive,
                        color: Color.change(model.aggregateChange), lineWidth: 1.5, fadeLeading: false)
            .equatable()
            .frame(width: 88, height: 30)
            .accessibilityHidden(true)
        } else if loading && !scale.isAggregateChangeUnavailable {
          SkeletonBlock(height: 18, width: 88)
        }

        if !opensWatchlist {
          Image(systemName: "chevron.down")
            .font(.system(size: 9, weight: .semibold)).foregroundStyle(.secondary)
            .rotationEffect(.degrees(isExpanded ? 0 : -90))
            .accessibilityHidden(true)
        }
      }
      // Open, the header is a bare title over its tokens. Closed, it is the only thing standing
      // for the watchlist, so it takes the same card as a token row. Open, it sits on the lines of
      // the "Your Watchlists" header above it: the name under that title (20pt from the edge) and
      // the chart ending under the filter icon. The table itself is already inset 16pt.
      .padding(.leading, isExpanded ? 6 : 14)
      .padding(.trailing, isExpanded ? 2 : 14)
      .padding(.vertical, isExpanded ? 0 : 14)
      .frame(maxWidth: .infinity, minHeight: isExpanded ? 44 : 64, alignment: .leading)
      .background(isExpanded ? Color.clear : Theme.surface, in: .rect(cornerRadius: Theme.Radius.md))
      .contentShape(.rect(cornerRadius: Theme.Radius.md))
    }
    .buttonStyle(.plain)
  }
}

/// The header's percent badge; while the chart is scrubbed it reads the inspected return.
private struct GroupHeaderBadge: View {
  let groupID: String
  let scale: TimeScale
  let loading: Bool
  let aggregateChange: Double?
  let isEstimate: Bool
  let scrub: ComparisonScrubStore
  @Environment(AppEnvironment.self) private var env: AppEnvironment?

  var body: some View {
    let scrubbing = scrub.isScrubbing
    let inspected = scrubbing ? scrub.value(for: groupID) : nil
    // The return follows the live prices of the watchlist's coins.
    let data = env?.watchlistData
    let quotes = data?.groups.first { $0.id == groupID }.map { group in data?.coinIds(in: group).compactMap { data?.quote($0) } ?? [] } ?? []
    let liveAggregate = LiveAggregate.adjusted(aggregateChange, quotes: quotes, realtime: env?.realtime)
    let isTicking = liveAggregate != aggregateChange
    let change = inspected ?? liveAggregate
    HStack(spacing: 5) {
      if scale.isAggregateChangeUnavailable {
        PercentBadge(pct: nil, compact: true)
      } else if let change {
        // A morph per header per scrub step is the dominant scrub cost with many watchlists;
        // the badge morphs only for data changes, and is plain text while the finger is down
        // or while live ticks are moving it every second.
        PercentBadge(pct: change, compact: true, animated: !scrubbing && !isTicking)
        if isEstimate && inspected == nil {
          Text("est.").font(.system(.caption2, design: .rounded)).foregroundStyle(.secondary)
        }
      } else if loading {
        SkeletonBlock(height: 16, width: 48)
      } else {
        PercentBadge(pct: nil, compact: true)
      }
    }
  }
}

/// One token row inside an expanded watchlist. Only its readout observes the scrub store.
private struct CoinPanelRow: View {
  let row: AccordionGroupModel.Row
  let group: WatchlistGroup
  let scale: TimeScale
  let changeByCoin: [String: Double]
  let scrub: ComparisonScrubStore
  @Environment(AppEnvironment.self) private var env

  var body: some View {
    let data = env.watchlistData
    let key = "\(group.id)|\(row.item.coinId)"
    let liveChange = changeByCoin[row.item.coinId] ?? row.quoteChange
    SelectableRow(id: key, removalTitle: "Remove from \(group.name)?", onRemove: {
      try await data.remove(coinId: row.item.coinId, from: group.id)
    }, bareWhenIdle: true) {
      Button {
        if env.selection.isActive { env.selection.toggle(key) } else { env.router.openToken(row.item.coinId, groupSlug: group.slug, sourceID: "compare|\(key)") }
      } label: {
        HStack(spacing: 12) {
          TokenLogo(symbol: row.symbol, imageURL: row.imageURL, size: 34)
            .overlay(Circle().strokeBorder(.white.opacity(0.12), lineWidth: 1))
          let readout = CoinPanelReadout(coinId: row.item.coinId, currentPrice: row.currentPrice, liveChange: liveChange,
                                         changeUnavailable: scale.isAggregateChangeUnavailable, scrub: scrub)
          // Name and symbol share the top line (the name leads, the symbol is the quiet tag that
          // never truncates); the USD move sits under them, the price over its percent trailing.
          VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
              Text(LogoOverrides.cleanTokenName(row.name))
                .font(.subheadline.weight(.semibold)).lineLimit(1)
              Text(row.symbol.uppercased())
                .font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                .fixedSize()
            }
            readout.move
          }
          Spacer(minLength: 8)
          readout.price
        }
        .contentShape(.rect)
      }
      .buttonStyle(TokenRowButtonStyle())
    }
    .accessibilityIdentifier("comparison-token-\(key)")
    .tokenTransitionSource("compare|\(key)")
  }
}

/// Price and change for a row, inspected while scrubbing, live otherwise. The row shows them in
/// two places (the USD move under the name, the price over its percent), each its own small view,
/// so a scrub step or a tick re-renders those and not the logo and name.
private struct CoinPanelReadout {
  let coinId: String
  let currentPrice: Double?
  let liveChange: Double?
  let changeUnavailable: Bool
  let scrub: ComparisonScrubStore

  var move: some View { CoinPanelMove(readout: self) }
  var price: some View { CoinPanelPrice(readout: self) }

  struct Values {
    var price: Double?
    var change: Double?
    var isLive: Bool
    var inspecting: Bool
  }

  @MainActor func values(_ realtime: RealtimePriceCoordinator) -> Values {
    let inspecting = scrub.isScrubbing
    // The interval's change is carried forward to the ticking price, so the USD move and the
    // percent stay in step with the price.
    let live = realtime.liveReadout(coinId: coinId, snapshotPriceUsd: currentPrice, snapshotChangePct: liveChange)
    return Values(price: inspecting ? (scrub.price(for: coinId) ?? live.priceUsd) : live.priceUsd,
                  change: inspecting ? (scrub.change(for: coinId) ?? live.changePct) : live.changePct,
                  isLive: live.isLive, inspecting: inspecting)
  }
}

private struct CoinPanelMove: View {
  let readout: CoinPanelReadout
  @Environment(AppEnvironment.self) private var env

  var body: some View {
    let v = readout.values(env.realtime)
    let move = v.price.flatMap { price in v.change.flatMap { MarketMetrics.usdMove(priceUsd: price, percentChange: $0) } }
    Text(readout.changeUnavailable ? "N/A" : (move.map { UsdFormat.signedPrice($0) } ?? "—"))
      .font(.footnote.monospacedDigit())
      .foregroundStyle(readout.changeUnavailable ? Color.secondary : Color.change(move))
      .lineLimit(1)
      .transaction { if v.inspecting { $0.animation = nil } }
  }
}

private struct CoinPanelPrice: View {
  let readout: CoinPanelReadout
  @Environment(AppEnvironment.self) private var env

  var body: some View {
    let v = readout.values(env.realtime)
    VStack(alignment: .trailing, spacing: 3) {
      TickingUsdText(value: v.price, font: .subheadline.weight(.medium), flashes: !v.inspecting && v.isLive)
      if let change = v.change, !readout.changeUnavailable {
        PercentBadge(pct: change, compact: true, animated: false)
      } else {
        Text("N/A").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
      }
    }
    .fixedSize(horizontal: true, vertical: false)
    .transaction { if v.inspecting { $0.animation = nil } }
  }
}

#if DEBUG
#Preview("Populated") {
  PreviewHost(tab: .compare) { _ in CompareView() }
}
#Preview("Empty") {
  PreviewHost(state: .empty, tab: .compare) { _ in CompareView() }
}
#endif

#if DEBUG
#Preview("Expanded comparison table") {
  PreviewHost(tab: .compare) { _ in
    PreviewValue(Set([PreviewFixtures.group.id])) { expanded in
      PreviewValue(Set<String>()) { focused in
        ScrollView {
          WatchlistAccordionTable(scale: .d7, expanded: expanded, focusedGroupIDs: focused,
            seriesByGroup: [PreviewFixtures.group.id: PreviewFixtures.returns],
            changeByCoin: ["bitcoin": 2.84, "ethereum": -1.32, "solana": 6.12], loading: false).padding()
        }
      }
    }
  }
}
#endif
