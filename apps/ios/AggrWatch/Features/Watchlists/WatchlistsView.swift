import AggrAPI
import AggrCore
import SwiftUI
import UIKit

/// The grid chooses a watchlist; its comparison remains mounted while the chooser is open.
struct WatchlistsView: View {
  @Environment(AppEnvironment.self) private var env
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var groupToDelete: WatchlistGroup?

  private var choosing: Bool { env.router.showsWatchlistChooser || env.watchlistData.selectedGroup == nil }
  private var transitionAnimation: Animation? { PageTransition.animation(reduceMotion: reduceMotion) }

  var body: some View {
    let router = env.router
    let data = env.watchlistData
    GeometryReader { viewport in
      ZStack {
        if let error = data.bootstrapError {
          EmptyState(systemImage: "exclamationmark.triangle", title: "Couldn’t load watchlists", message: error,
                     actionTitle: "Retry") { data.start() }
        } else if !data.hasLoadedBootstrap {
          RingLoader(size: .large)
        } else if data.groups.isEmpty {
          ScrollView {
            EmptyState(illustration: .watchlists, title: "Build your first watchlist",
                       message: "Add tokens, track your groups’ performance, and spot trends at a glance.",
                       actionTitle: "Create Watchlist") { router.watchlistSetup = .init(sourceID: nil) }
              .padding(.top, 24)
          }
        } else {
          // Keep the motion outside the group's identity: switching to a different
          // watchlist must fade in just like reopening the already-mounted one.
          ZStack {
            if let group = data.selectedGroup {
              ScrollView {
                WatchlistDetailSection(group: group)
                  .padding(.top, 12).padding(.bottom, 24)
              }
              .id(group.id)
            }
          }
          .modifier(PageMotion(visible: !choosing, hiddenScale: 0.98))
          ScrollView {
            WatchlistsGrid(onSelect: { group in
              Haptics.pageChanged()
              env.selection.clear()
              withAnimation(transitionAnimation) {
                data.selectedGroupSlug = group.slug
                router.showsWatchlistChooser = false
              }
            }, onEdit: { router.sheet = .editGroup($0) }, onDelete: { groupToDelete = $0 })
            .environment(\.cardLoadingVisible, choosing && router.tab == .watchlists)
            .padding(.top, 12).padding(.bottom, 24)
          }
          .modifier(PageMotion(visible: choosing, hiddenScale: 1.055))
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .animation(transitionAnimation, value: choosing)
      .navigationTitle("")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .principal) {
          WatchlistNavigationHeader(viewportSize: viewport.size, onShowChooser: showChooser,
                                    onDelete: { groupToDelete = $0 })
        }
        .sharedBackgroundVisibility(.hidden)
      }
    }
    .alert("Delete \"\(groupToDelete?.name ?? "")\"?", isPresented: Binding(get: { groupToDelete != nil }, set: { if !$0 { groupToDelete = nil } }), presenting: groupToDelete) { group in
      Button("Cancel", role: .cancel) {}
      Button("Delete watchlist", role: .destructive) {
        Task {
          do { try await data.deleteGroup(group); env.toasts.success("Watchlist deleted") }
          catch { env.toasts.error("Failed to delete watchlist", error.localizedDescription) }
        }
      }
    } message: { _ in Text("Tokens in this watchlist will be removed from it.") }
  }
  private func showChooser() {
    guard !choosing else { return }
    Haptics.pageChanged()
    env.selection.clear()
    withAnimation(transitionAnimation) { env.router.showsWatchlistChooser = true }
  }
}

/// Observe navigation inside the toolbar host itself. Its content must update on
/// the first selection, independently of the parent navigation bar's cached body.
private struct WatchlistNavigationHeader: View {
  let viewportSize: CGSize
  let onShowChooser: () -> Void
  let onDelete: (WatchlistGroup) -> Void
  @Environment(AppEnvironment.self) private var env
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var choosing: Bool { env.router.showsWatchlistChooser || env.watchlistData.selectedGroup == nil }

  private var selecting: Bool {
    env.router.tab == .watchlists && env.selection.isActive && env.selection.ownerId != "search-add"
  }

  var body: some View {
    // Keep the native toolbar item and its bounds stable during selection. Replacing
    // it with separate principal/trailing items makes UIKit move both header states.
    ZStack {
      if selecting {
        selectionHeader
          .transition(reduceMotion ? .identity : AnyTransition(.blurReplace))
      } else {
        ZStack {
          comparisonHeader
            .modifier(PageMotion(visible: !choosing, hiddenScale: 0.98,
                                         distanceAboveCenter: (viewportSize.height + 44) / 2))
          chooserHeader
            .modifier(PageMotion(visible: choosing, hiddenScale: 1.055,
                                         distanceAboveCenter: (viewportSize.height + 44) / 2))
        }
        .transition(reduceMotion ? .identity : AnyTransition(.blurReplace))
      }
    }
    .frame(width: max(0, viewportSize.width - 40), height: Theme.hitTarget)
    .animation(Motion.animation(Motion.close, reduceMotion: reduceMotion), value: selecting)
    .animation(PageTransition.animation(reduceMotion: reduceMotion), value: choosing)
  }

  private var selectionHeader: some View {
    HStack(spacing: 12) {
      Text("\(env.selection.selected.count) Selected")
        .font(.number(.title2, weight: .bold))
        .lineLimit(1)
        .contentTransition(reduceMotion ? .identity : .numericText())
        .animation(Motion.animation(Motion.close, reduceMotion: reduceMotion), value: env.selection.selected.count)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier("watchlist-selection-title")
      Button(env.selection.allSelected ? "Deselect all" : "Select all") {
        withAnimation(Motion.animation(Motion.ui, reduceMotion: reduceMotion)) {
          env.selection.selectAll(!env.selection.allSelected)
        }
      }
      .font(.system(.body, design: .rounded, weight: .semibold))
      .padding(.horizontal, 16)
      .frame(height: Theme.hitTarget)
      .buttonStyle(.plain)
      .foregroundStyle(.tint)
      .glassEffect(.regular.interactive(), in: .capsule)
      .disabled(env.selection.isRemoving)
    }
    .frame(height: Theme.hitTarget)
  }

  private var chooserHeader: some View {
    HStack {
      SettingsProfileButton()
      Spacer(minLength: 0)
      Button { env.router.watchlistSetup = .init(sourceID: WatchlistSetupFlow.headerSourceID) } label: {
        Image("ActionCreateWatchlist").renderingMode(.template)
          .foregroundStyle(.tint)
          .frame(width: Theme.hitTarget, height: Theme.hitTarget)
      }
      .buttonStyle(.plain)
      .glassEffect(.regular.interactive(), in: .circle)
      .tokenTransitionSource(WatchlistSetupFlow.headerSourceID, cornerRadius: Theme.hitTarget / 2)
      .accessibilityLabel("Create watchlist")
    }
    .overlay {
      Text("Watchlists")
        .font(.system(.title2, design: .rounded, weight: .bold))
        .lineLimit(1)
        .padding(.horizontal, 52)
        .accessibilityAddTraits(.isHeader)
        .allowsHitTesting(false)
    }
  }

  private var comparisonHeader: some View {
    HStack(spacing: 12) {
      if let group = env.watchlistData.selectedGroup {
        Button(action: onShowChooser) {
          WatchlistGroupIconView(icon: group.icon, size: 20)
            .foregroundStyle(.tint)
            .frame(width: Theme.hitTarget, height: Theme.hitTarget).compositingGroup()
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .circle)
        .accessibilityIdentifier("watchlist-chooser")
        .accessibilityLabel("Choose watchlist, current watchlist: \(group.name)")

        Button(action: onShowChooser) {
          Text(group.name)
            .font(.system(.title2, design: .rounded, weight: .bold))
            .lineLimit(1).truncationMode(.tail)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Return to watchlists, current watchlist: \(group.name)")
        .accessibilityIdentifier("comparison-title")

        HStack(spacing: 0) {
          Button { env.router.sheet = .coinSearch(targetGroupId: group.id) } label: {
            Image("ActionAddToken").renderingMode(.template)
              .frame(width: Theme.hitTarget, height: Theme.hitTarget)
          }
          .accessibilityLabel("Add token")
          Menu {
            Button { env.router.sheet = .editGroup(group) } label: { Label("Edit watchlist", systemImage: "pencil.tip.crop.circle") }
            if !group.isDefault {
              Button(role: .destructive) { onDelete(group) } label: { Label("Delete watchlist", systemImage: "trash.fill") }
            }
            Button { env.router.watchlistSetup = .init(sourceID: nil) } label: { Label("Create watchlist", image: "ActionCreateWatchlist") }
          } label: {
            Image(systemName: "ellipsis").frame(width: Theme.hitTarget, height: Theme.hitTarget)
          }
          .accessibilityLabel("Watchlist actions")
        }
        .font(.title3.weight(.semibold))
        .foregroundStyle(.tint)
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .capsule)
      }
    }
  }

}

/// Local display order only; never changes the saved watchlists or selected group.
enum WatchlistCardSort: String, CaseIterable {
  case original, changeDescending, changeAscending, nameAscending, nameDescending, mostTokens, fewestTokens

  var title: String {
    switch self {
    case .original: "Oldest first (default)"
    case .changeDescending: "24h change: high to low"
    case .changeAscending: "24h change: low to high"
    case .nameAscending: "Name: A–Z"
    case .nameDescending: "Name: Z–A"
    case .mostTokens: "Most tokens"
    case .fewestTokens: "Fewest tokens"
    }
  }

  func title(changePeriod: String) -> String {
    switch self {
    case .changeDescending: "\(changePeriod) change: high to low"
    case .changeAscending: "\(changePeriod) change: low to high"
    default: title
    }
  }

  func ordered(_ groups: [WatchlistGroup], change: (WatchlistGroup) -> Double?,
               tokenCount: (WatchlistGroup) -> Int) -> [WatchlistGroup] {
    if self == .original {
      // Preserve the stored "original" preference while making its order explicit.
      // Fall back to Convex's document timestamp for older records without createdAt.
      let dated = groups.enumerated().map { index, group in
        let date = [group.createdAt, group.creationTime].first { $0.isFinite && $0 > 0 } ?? .infinity
        return (index: index, group: group, date: date)
      }
      return dated.sorted {
        $0.date == $1.date ? $0.index < $1.index : $0.date < $1.date
      }.map(\.group)
    }
    // Calculate once per group, not on every comparison while sorting.
    let entries = groups.enumerated().map { index, group in
      let value = change(group)
      return (index: index, group: group, change: value.flatMap { $0.isFinite ? $0 : nil }, count: tokenCount(group))
    }
    return entries.sorted { lhs, rhs in
      switch self {
      case .original: break
      case .changeDescending, .changeAscending:
        // Unavailable prices always go last, including when sorting ascending.
        if let a = lhs.change, let b = rhs.change {
          if a != b { return self == .changeDescending ? a > b : a < b }
        } else if (lhs.change == nil) != (rhs.change == nil) {
          return lhs.change != nil
        }
      case .nameAscending, .nameDescending:
        let order = lhs.group.name.localizedStandardCompare(rhs.group.name)
        if order != .orderedSame { return self == .nameAscending ? order == .orderedAscending : order == .orderedDescending }
      case .mostTokens, .fewestTokens:
        if lhs.count != rhs.count { return self == .mostTokens ? lhs.count > rhs.count : lhs.count < rhs.count }
      }
      return lhs.index < rhs.index
    }.map(\.group)
  }
}

/// Shared watchlist heading and local display-order menu.
struct WatchlistSectionHeader: View {
  @Binding var sort: WatchlistCardSort
  var changePeriod = "24h"
  var accessibilityID = "watchlist-sort"
  /// When set, the control also chooses the range the returns cover, and the header names it.
  var timeScale: Binding<TimeScale>? = nil
  /// Drives the range-and-sort panel. The screen draws the trigger and the panel with
  /// `.rangeAndSortPanel(...)` so they can float over the page. Required alongside `timeScale`.
  var isPanelPresented: Binding<Bool>? = nil

  var body: some View {
    let sortTitle = sort.title(changePeriod: changePeriod)
    if let timeScale, isPanelPresented != nil {
      ListHeaderRow(title: "Your Watchlists", detail: timeScale.wrappedValue.label) {
        // The trigger itself is drawn by `.rangeAndSortPanel`, so one can morph into the other.
        GlassOptionsSlot()
      }
    } else {
      ListFilterHeader(title: "Your Watchlists", actionLabel: "Sort watchlists", value: sortTitle,
                       isActive: sort != .original, accessibilityID: accessibilityID) {
        Picker("Sort watchlists", selection: $sort) {
          ForEach(WatchlistCardSort.allCases, id: \.self) { option in
            Text(option.title(changePeriod: changePeriod)).tag(option)
          }
        }
      }
    }
  }
}

extension View {
  /// The Watchlists screens' range-and-sort control: ranges as pills over the sort list, opening
  /// from the header's filter icon (see `glassOptionsPanel`).
  func rangeAndSortPanel(isPresented: Binding<Bool>, timeScale: Binding<TimeScale>,
                         sort: Binding<WatchlistCardSort>, changePeriod: String,
                         accessibilityID: String) -> some View {
    glassOptionsPanel(isPresented: isPresented, isActive: sort.wrappedValue != .original,
                      accessibilityLabel: "Range and sort",
                      accessibilityValue: "\(timeScale.wrappedValue.label), \(sort.wrappedValue.title(changePeriod: changePeriod))",
                      accessibilityID: accessibilityID) { dismiss in
      RangeAndSortPanel(timeScale: timeScale, sort: sort, changePeriod: changePeriod, dismiss: dismiss)
    }
  }
}

/// The range row and the sort list in one panel. Picking a range keeps the panel open so ranges
/// can be compared; picking a sort closes it, as a menu choice would.
private struct RangeAndSortPanel: View {
  let timeScale: Binding<TimeScale>
  @Binding var sort: WatchlistCardSort
  let changePeriod: String
  let dismiss: () -> Void

  var body: some View {
    VStack(spacing: 0) {
      RangePillsRow(scales: TimeScale.compareScales, timeScale: timeScale)
      Divider()
      VStack(spacing: 0) {
        ForEach(WatchlistCardSort.allCases, id: \.self) { option in
          OptionsPanelRow(title: option.title(changePeriod: changePeriod), selected: sort == option) {
            sort = option
            Haptics.selection()
            dismiss()
          }
        }
      }
      .padding(.vertical, 6)
    }
  }
}

/// Title, an optional current-setting label beside it, and a trailing control.
struct ListHeaderRow<Trailing: View>: View {
  let title: String
  /// A current setting worth reading without opening the control (the time range).
  var detail: String? = nil
  @ViewBuilder var trailing: () -> Trailing

  var body: some View {
    HStack {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(title)
          .font(.system(.headline, design: .rounded, weight: .semibold))
          .accessibilityAddTraits(.isHeader)
        if let detail {
          Text(detail)
            .font(.number(.subheadline, weight: .medium))
            .foregroundStyle(.secondary)
        }
      }
      Spacer()
      trailing()
    }
    .padding(.leading, 22)
    .padding(.trailing, 12)
  }
}

struct ListFilterHeader<MenuContent: View>: View {
  let title: String
  let actionLabel: String
  let value: String
  let isActive: Bool
  let accessibilityID: String
  @ViewBuilder var menu: () -> MenuContent

  var body: some View {
    ListHeaderRow(title: title) {
      Menu {
        menu()
      } label: {
        FilterTriggerIcon(isActive: isActive)
      }
      .buttonStyle(.plain)
      .accessibilityLabel(actionLabel)
      .accessibilityValue(value)
      .accessibilityIdentifier(accessibilityID)
    }
  }
}

/// `watchlists-grid.tsx`: responsive grid of cards.
struct WatchlistsGrid: View {
  @Environment(AppEnvironment.self) private var env
  @State private var cardWidth: CGFloat = 0
  @AppStorage("watchlists.cardSort") private var sort: WatchlistCardSort = .original
  @State private var sparklines = CardSparklinePreparation()
  let onSelect: (WatchlistGroup) -> Void
  let onEdit: (WatchlistGroup) -> Void
  let onDelete: (WatchlistGroup) -> Void

  var body: some View {
    let data = env.watchlistData
    VStack(spacing: 12) {
      WatchlistSectionHeader(sort: $sort)

      cards(data: data)
        .livePrices(data.groups.flatMap { data.coinIds(in: $0) }.map { id in
          let quote = data.quote(id)
          return LiveRow(coinId: id, symbol: quote?.symbol, referencePriceUsd: quote?.currentPrice)
        }, scope: "watchlist-cards")
    }
  }

  /// Per-card inputs, resolved once per body (not once in the sort comparator and again per card).
  private struct CardModel: Identifiable {
    let group: WatchlistGroup
    let coins: [CoinQuote]
    let coinsCount: Int
    let aggregate: [TimePoint]
    let aggregateChange: (value: Double, isEstimate: Bool)?
    var id: String { group.id }
  }

  private func cardModels(data: WatchlistDataStore) -> [CardModel] {
    var byGroup: [String: CardModel] = [:]
    for group in data.groups {
      let ids = data.coinIds(in: group)
      byGroup[group.id] = CardModel(group: group, coins: ids.compactMap { data.quote($0) }, coinsCount: ids.count,
                                    aggregate: sparklines.downsampled(data.aggregate1dByGroup[group.id] ?? [], for: group.id),
                                    aggregateChange: data.aggregateChange1d(for: group))
    }
    return sort.ordered(data.groups, change: { byGroup[$0.id]?.aggregateChange?.value },
                        tokenCount: { byGroup[$0.id]?.coinsCount ?? 0 }).compactMap { byGroup[$0.id] }
  }

  private func cards(data: WatchlistDataStore) -> some View {
    let models = cardModels(data: data)
    let selectedID = data.selectedGroup?.id
    let quotesLoading = data.isQuotesLoading
    // Share glass rendering without blending neighboring cards together.
    return GlassEffectContainer(spacing: 0) {
      LazyVGrid(columns: Array(repeating: GridItem(.flexible(minimum: 0), spacing: 8), count: 2), spacing: 8) {
        ForEach(models) { model in
          let group = model.group
          let card = WatchlistCardView(
            name: group.name, icon: group.icon, color: group.color,
            coins: model.coins, coinsCount: model.coinsCount,
            aggregate: model.aggregate,
            aggregateChange: model.aggregateChange,
            isLoading: quotesLoading || data.aggregatePendingGroupIDs.contains(group.id),
            selected: selectedID == group.id,
            loadingIdentity: group.id
          )
          Button { onSelect(group) } label: {
            card
              .contentShape(.rect(cornerRadius: Theme.Radius.lg))
          }
          .buttonStyle(CardPressStyle())
          .contentShape(.contextMenuPreview, .rect(cornerRadius: Theme.Radius.lg))
          .accessibilityIdentifier("watchlist-card-\(group.id)")
          .accessibilityHint("Open watchlist comparison")
          .accessibilityAddTraits(selectedID == group.id ? .isSelected : [])
          .contextMenu {
            Button { onEdit(group) } label: { Label("Edit", systemImage: "pencil.tip.crop.circle") }
            if !group.isDefault {
              Button(role: .destructive) { onDelete(group) } label: { Label("Delete", systemImage: "trash.fill") }
            }
          } preview: {
            // A dedicated glass host lifts the complete card, not just its selection halo.
            GlassEffectContainer(spacing: 0) { card }
              .modifier(CardLoadingOverlay())
              .frame(width: cardWidth > 0 ? cardWidth : nil)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
      }
    }
    .modifier(CardLoadingOverlay())
    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width in
      cardWidth = max(0, (width - 8) / 2)
    }
    .padding(.horizontal, 12)
    .background { WatchlistTouchResponse().frame(width: 0, height: 0) }
  }
}

/// Unobserved memo: a 16pt-high card sparkline needs ~120 points, not the full 1D series.
/// Downsampling runs once per data change; unchanged series return the same array instance so
/// `AggrSparkline`'s equality check short-circuits.
@MainActor final class CardSparklinePreparation {
  private var sources: [String: [TimePoint]] = [:]
  private var results: [String: [TimePoint]] = [:]
  static let maxPoints = 120

  func downsampled(_ points: [TimePoint], for groupID: String) -> [TimePoint] {
    if let cached = results[groupID], sources[groupID] == points { return cached }
    let next = ChartSeries.downsample(points, max: Self.maxPoints)
    sources[groupID] = points
    results[groupID] = next
    return next
  }
}

/// Deliver touch-down to the grid's buttons immediately. UIKit still owns tap,
/// scroll cancellation, and context menus; no second gesture activates a card.
private struct WatchlistTouchResponse: UIViewRepresentable {
  func makeUIView(context: Context) -> TouchResponseView { TouchResponseView() }
  func updateUIView(_ uiView: TouchResponseView, context: Context) { uiView.configureScrollView() }
  static func dismantleUIView(_ uiView: TouchResponseView, coordinator: ()) { uiView.restore() }

  final class TouchResponseView: UIView {
    private weak var configuredScroll: UIScrollView?
    private var originalDelay = true

    override func didMoveToWindow() {
      super.didMoveToWindow()
      configureScrollView()
    }

    override func layoutSubviews() {
      super.layoutSubviews()
      configureScrollView()
    }

    func configureScrollView() {
      var ancestor = superview
      while let view = ancestor {
        if let scroll = view as? UIScrollView {
          guard configuredScroll !== scroll else { return }
          restore()
          configuredScroll = scroll
          originalDelay = scroll.delaysContentTouches
          scroll.delaysContentTouches = false
          return
        }
        ancestor = view.superview
      }
    }

    func restore() {
      configuredScroll?.delaysContentTouches = originalDelay
      configuredScroll = nil
    }
  }
}

#if DEBUG
#Preview("Watchlist chooser") {
  PreviewHost(tab: .watchlists) { env in
    WatchlistsView().onAppear { env.router.showsWatchlistChooser = true }
  }
}
#Preview("Selected comparison") {
  PreviewHost(tab: .watchlists) { env in
    WatchlistsView().onAppear { env.router.showsWatchlistChooser = false }
  }
}
#Preview("Empty") {
  PreviewHost(state: .empty, tab: .watchlists) { _ in WatchlistsView() }
}
#Preview("Loading") {
  PreviewHost(state: .loading, tab: .watchlists) { _ in WatchlistsView() }
}
#Preview("Load error") {
  PreviewHost(state: .error, tab: .watchlists) { _ in WatchlistsView() }
}
#endif

#if DEBUG
#Preview("Watchlist grid") {
  PreviewHost { _ in ScrollView { WatchlistsGrid(onSelect: { _ in }, onEdit: { _ in }, onDelete: { _ in }) } }
}
#endif
