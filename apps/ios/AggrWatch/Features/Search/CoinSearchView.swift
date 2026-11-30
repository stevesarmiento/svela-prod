import AggrAPI
import AggrCore
import SwiftUI

/// Command palette replacement (`command-search-popover-content.tsx` + `use-hybrid-coin-search.ts`).
/// - Search tab: navigate to a token, swipe to add/remove from the selected watchlist.
/// - Sheet (`.coinSearch(targetGroupId:)`): add mode with a target watchlist picker.
struct CoinSearchView: View {
  enum Mode { case navigate, addToWatchlist }
  var mode: Mode = .navigate
  var initialTargetGroupId: String? = nil

  @Environment(AppEnvironment.self) private var env
  @Environment(\.dismiss) private var dismiss
  @State private var query = ""
  @State private var debounced = ""
  @State private var results: [CoinQuote] = []
  @State private var topCoins: [CoinQuote] = []
  @State private var isLoading = false
  /// The add sheet opens straight into typing.
  @FocusState private var searchFocused: Bool
  @State private var error: String?
  @State private var targetGroupId: String?
  @State private var pendingIds: Set<String> = []
  /// Bumped whenever the visible ids can change; `onChange` keys on it instead of mapping the
  /// visible coins to an array of ids on every body.
  @State private var visibleRevision = 0

  private var visibleCoins: [CoinQuote] { debounced.isEmpty ? topCoins : results }
  private var selectionOwner: String { mode == .navigate ? "search" : "search-add" }
  private var target: WatchlistGroup? {
    let data = env.watchlistData
    return data.groups.first { $0.id == (targetGroupId ?? initialTargetGroupId) } ?? data.selectedGroup
  }

  var body: some View {
    let data = env.watchlistData
    let target = self.target
    // One pass over the target's items per body, not one scan per row.
    let targetCoinIds: Set<String> = target.map { Set(data.coinIds(in: $0)) } ?? []
    List {
      // Just the tokens: no section titles over the list.
      Section {
        if debounced.isEmpty {
          ForEach(topCoins) { coin in row(coin, target: target, targetCoinIds: targetCoinIds) }
        } else {
          if results.isEmpty {
            Text(isLoading ? "Searching…" : "No tokens match \"\(debounced)\"")
              .foregroundStyle(.secondary)
              .listRowBackground(Color.black)
              .listRowSeparator(.hidden)
          }
          ForEach(results) { coin in row(coin, target: target, targetCoinIds: targetCoinIds) }
        }
      }
      if let error { Section { Text(error).font(.footnote).foregroundStyle(Color.lossRed) } }
    }
    .listStyle(.plain)
    .scrollContentBackground(.hidden)
    .background(Theme.background)
    // The sheet's only close control is the search field's cancel button: cancelling the search
    // closes the sheet. (Must sit inside `.searchable` to see its state.)
    .background { if mode == .addToWatchlist { SearchCancelProbe { dismiss() } } }
    .overlay { if mode == .addToWatchlist { ToastOverlay() } }
    .scrollDismissesKeyboard(.interactively)
    // The Search tab's field is hoisted into the tab bar by the system. The add sheet has no tab
    // bar, so it asks for the same native field at the bottom of its toolbar instead of the
    // older drawer under the navigation bar.
    .searchable(text: $query, placement: mode == .addToWatchlist ? .toolbar : .navigationBarDrawer(displayMode: .always),
                prompt: "Search tokens")
    .searchFocused($searchFocused)
    // Typing must not hide the sheet's toolbar: the target picker and the close button stay put.
    .searchPresentationToolbarBehavior(.avoidHidingContent)
    .textInputAutocapitalization(.never)
    .autocorrectionDisabled()
    .navigationTitle("")
    .navigationBarTitleDisplayMode(.inline)
    // Tab and sheet share one header: "Search" leading, the watchlist the stars go into trailing.
    .modifier(SelectionNavigationModifier(
      tab: mode == .navigate ? .search : env.router.tab,
      owner: selectionOwner,
      title: "Search"
    ))
    .toolbar {
      // The target is fixed while a selection is open (it decides Add vs Remove), and "Select
      // all" takes its place; both there would collapse into an overflow menu.
      if !data.groups.isEmpty && !env.selection.isActive {
        ToolbarItem(placement: .topBarTrailing) { targetMenu(target: target) }
      }
      if mode == .addToWatchlist {
        DefaultToolbarItem(kind: .search, placement: .bottomBar)
      }
    }
    .task {
      guard mode == .addToWatchlist else { return }
      // After the sheet settles, so the keyboard rises with it rather than racing it.
      try? await Task.sleep(for: .milliseconds(350))
      searchFocused = true
    }
    .onAppear { registerSelection(target: target) }
    .onChange(of: visibleRevision) { _, _ in registerSelection(target: target) }
    .onChange(of: target?.id) { _, _ in
      env.selection.release(owner: selectionOwner)
      registerSelection(target: target)
    }
    .onChange(of: env.router.tab) { _, tab in
      if mode == .navigate && tab == .search { registerSelection(target: target) }
    }
    .onChange(of: env.router.sheet) { _, sheet in
      if mode == .navigate && sheet == nil { registerSelection(target: target) }
    }
    .onChange(of: env.selection.isActive) { _, active in
      if active && env.selection.ownerId == selectionOwner { searchFocused = false }
    }
    .onDisappear { env.selection.release(owner: selectionOwner) }
    .task { await loadTop() }
    .task(id: query) {
      // 250ms debounce like the screener search; the debounced value is the query key.
      try? await Task.sleep(for: .milliseconds(250))
      guard !Task.isCancelled else { return }
      let trimmed = query.trimmingCharacters(in: .whitespaces)
      if trimmed.isEmpty != debounced.isEmpty { visibleRevision += 1 }
      debounced = trimmed
      await search(debounced)
    }
  }

  /// Which watchlist the star adds to: the watchlist's icon and name; the menu lists the others
  /// the same way.
  private func targetMenu(target: WatchlistGroup?) -> some View {
    Menu {
      ForEach(env.watchlistData.groups) { g in
        Button { targetGroupId = g.id } label: {
          Label { Text(g.name) } icon: { WatchlistGroupIconView(icon: g.icon, size: 16) }
        }
      }
    } label: {
      HStack(spacing: 6) {
        // Small beside the name: it identifies the watchlist, the name carries the control.
        WatchlistGroupIconView(icon: target?.icon, size: 12)
          .imageScale(.small)
        Text(target?.name ?? "Choose watchlist").fontWeight(.semibold).lineLimit(1)
      }
      .fixedSize()
      .padding(.horizontal, 6)
    }
    .accessibilityLabel("Add to \(target?.name ?? "watchlist")")
    .accessibilityHint("Choose the watchlist to add tokens to")
  }

  @ViewBuilder
  private func row(_ coin: CoinQuote, target: WatchlistGroup?, targetCoinIds: Set<String>) -> some View {
    let inTarget = targetCoinIds.contains(coin.id)
    let bookmark: (() async -> Void)? = target.map { group in
      { await toggle(coin, target: group, currentlyIn: inTarget) }
    }
    SelectableRow(id: coin.id, removalTitle: "Remove from \(target?.name ?? "watchlist")?",
                  onBookmark: bookmark,
                  isBookmarked: inTarget, backgroundColor: .black) {
      Button {
        if env.selection.isActive {
          env.selection.toggle(coin.id)
        } else if mode == .navigate {
          env.router.openToken(coin.id, groupSlug: target?.slug, sourceID: "search|\(coin.id)")
        } else {
          Task { await toggle(coin, target: target, currentlyIn: inTarget) }
        }
      } label: {
        HStack(spacing: 12) {
          // A token already in the watchlist wears the star badge the swipe puts on it.
          TokenLogo(symbol: coin.symbol, imageURL: coin.image, size: 34)
            .overlay(Circle().strokeBorder(.white.opacity(0.12), lineWidth: 1))
            .tokenFavoriteFeedback(logoSize: 34, isFavorite: inTarget, showsBadgeWhenFavorite: true)
          // Same layout as the watchlist rows: name and symbol on one line, the USD move under
          // them, and the price over its percent on the trailing side.
          VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
              Text(LogoOverrides.cleanTokenName(coin.name))
                .font(.subheadline.weight(.semibold)).lineLimit(1)
              Text(coin.symbol.uppercased())
                .font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                .fixedSize()
            }
            Text(coin.usdMove24h.map { UsdFormat.signedPrice($0) } ?? "—")
              .font(.footnote.monospacedDigit())
              .foregroundStyle(Color.change(coin.usdMove24h))
              .lineLimit(1)
          }
          Spacer(minLength: 8)
          VStack(alignment: .trailing, spacing: 3) {
            UsdText(value: coin.currentPrice, font: .subheadline.weight(.medium))
            PercentBadge(pct: coin.priceChangePercentage24h, compact: true, animated: false)
          }
          .fixedSize(horizontal: true, vertical: false)
        }
        .contentShape(.rect)
      }
      .buttonStyle(TokenRowButtonStyle())
      .accessibilityValue(inTarget ? "In watchlist" : "")
      .accessibilityIdentifier("search-token-\(coin.id)")
    }
    .disabled(pendingIds.contains(coin.id))
    .tokenTransitionSource("search|\(coin.id)")
    .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
    .listRowBackground(Color.black)
    .listRowSeparator(.hidden)
  }

  /// A selection here is starred, not analysed: the bar offers Add (the missing ones) or Remove
  /// (when every selected token is already in the target watchlist).
  private func registerSelection(target: WatchlistGroup?) {
    guard mode == .addToWatchlist || (env.router.tab == .search && env.router.searchPath.isEmpty) else { return }
    // The add sheet owns its selection while covering the tab beneath it.
    guard mode == .addToWatchlist || env.router.sheet == nil else { return }
    let data = env.watchlistData
    let action: SelectionStore.WatchlistAction? = target.map { group in
      SelectionStore.WatchlistAction(
        watchlistName: group.name,
        kind: { ids in
          let present = Set(data.coinIds(in: group))
          return ids.allSatisfy { present.contains($0) } ? .remove : .add
        },
        perform: { ids, kind in
          switch kind {
          case .add:
            let present = Set(data.coinIds(in: group))
            for id in ids where !present.contains(id) { try await data.add(coinId: id, to: group.id) }
          case .remove:
            _ = try await data.removeBulk(coinIds: ids, from: group.id)
          }
        })
    }
    env.selection.register(owner: selectionOwner, selectableIds: visibleCoins.map(\.id), onRemove: nil, onAnalyze: nil,
                           watchlistAction: action)
  }

  private func toggle(_ coin: CoinQuote, target: WatchlistGroup?, currentlyIn: Bool) async {
    guard let target, !pendingIds.contains(coin.id) else { return }
    pendingIds.insert(coin.id)
    defer { pendingIds.remove(coin.id) }
    do {
      if currentlyIn {
        try await env.watchlistData.remove(coinId: coin.id, from: target.id)
        env.toasts.success("Removed from \(target.name)")
      } else {
        try await env.watchlistData.add(coinId: coin.id, to: target.id)
        env.toasts.success("Added \(coin.symbol.uppercased()) to \(target.name)")
      }
    } catch {
      env.toasts.error("Could not update watchlist", error.localizedDescription)
    }
  }

  private func loadTop() async {
    let limit = mode == .navigate ? 25 : 50
    do {
      let response = try await env.queryCache.fetch(.init("top-quotes", String(limit)), policy: .topCoins) { [market = env.market] in
        try await market.quotes(limit: limit)
      }
      topCoins = response.data.values
        .filter { ($0.currentPrice ?? 0) > 0 && ($0.marketCapRank ?? 0) > 0 }
        .sorted { ($0.marketCapRank ?? .max) < ($1.marketCapRank ?? .max) }
      visibleRevision += 1
    } catch {
      self.error = error.localizedDescription
    }
  }

  private func search(_ q: String) async {
    guard !q.isEmpty else { results = []; visibleRevision += 1; return }
    isLoading = true
    defer { isLoading = false }
    do {
      let limit = mode == .navigate ? 5 : 50
      let fetchLimit = max(HybridSearchRanking.searchSlateSize, limit)
      let summaries = try await env.queryCache.fetch(.init("coins-search", q, String(fetchLimit)), policy: .search) { [market = env.market] in
        try await market.searchCoins(query: q, limit: fetchLimit)
      }
      guard !Task.isCancelled else { return }
      let ids = summaries.map(\.coingeckoId)
      let quotes = ids.isEmpty ? [:] : try await env.watchlistData.fetchQuotes(ids: ids, force: false)
      guard !Task.isCancelled else { return }
      let candidates = summaries.map { s in
        HybridSearchRanking.Candidate(id: s.coingeckoId, name: s.name, symbol: s.symbol, marketCap: quotes[s.coingeckoId]?.marketCap)
      }
      let ranked = HybridSearchRanking.rank(candidates, query: q, limit: limit)
      results = ranked.map { c in
        if var qte = quotes[c.id] { qte.name = c.name; qte.symbol = c.symbol; if qte.image.isEmpty { qte.image = summaries.first { $0.coingeckoId == c.id }?.logoUrl ?? "" }; return qte }
        let s = summaries.first { $0.coingeckoId == c.id }
        return CoinQuote(id: c.id, name: c.name, symbol: c.symbol, image: s?.logoUrl ?? "")
      }
      visibleRevision += 1
      error = nil
    } catch is CancellationError {
    } catch {
      self.error = error.localizedDescription
    }
  }
}

#if DEBUG
#Preview("Populated") {
  PreviewHost(tab: .search) { _ in CoinSearchView(mode: .navigate) }
}
#endif

#if DEBUG
#Preview("Add tokens") {
  PreviewHost { _ in CoinSearchView(mode: .addToWatchlist, initialTargetGroupId: PreviewFixtures.group.id) }
}
#endif

/// Reports the search being cancelled (its cancel button, which ends the search): the one way a
/// sheet built around searching is closed.
private struct SearchCancelProbe: View {
  let onCancel: () -> Void
  @Environment(\.isSearching) private var isSearching

  var body: some View {
    Color.clear
      .onChange(of: isSearching) { was, now in
        if was && !now { onCancel() }
      }
  }
}
