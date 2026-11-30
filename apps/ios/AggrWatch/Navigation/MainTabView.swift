import AggrAPI
import SwiftUI

/// Mirrors the web bottom dock (`components/navigation/bottom-nav-constants.ts`): Overview, Watchlists, Compare, Screener.
/// The system search tab replaces the `/` command palette. `AppScope` decides which tabs are shown.
enum AppTab: Hashable {
  case overview, watchlists, compare, screener, search
}

struct MainTabView: View {
  @Environment(AppEnvironment.self) private var env
  @State private var tokenSources = TokenTransitionSources()

  var body: some View {
    @Bindable var router = env.router
    let scope = router.scope
    TabView(selection: $router.tab) {
      if scope.shows(.overview) {
        Tab(value: .overview) {
          NavigationStack(path: $router.overviewPath) {
            OverviewView().navigationDestination(for: Route.self, destination: destination)
              .modifier(SelectionNavigationModifier(tab: .overview))
          }
        } label: {
          Image("NavigationOverview").renderingMode(.template).accessibilityLabel("Overview")
        }
      }
      if scope.shows(.watchlists) {
        Tab(value: .watchlists) {
          NavigationStack(path: $router.watchlistsPath) {
            WatchlistsView().navigationDestination(for: Route.self, destination: destination)
              .modifier(SelectionNavigationModifier(tab: .watchlists))
          }
        } label: {
          Image("NavigationWatchlists").renderingMode(.template).accessibilityLabel("Watchlists")
        }
      }
      Tab(value: .compare) {
        NavigationStack(path: $router.comparePath) {
          CompareView().navigationDestination(for: Route.self, destination: destination)
        }
      } label: {
        Image("NavigationCompare").renderingMode(.template).accessibilityLabel(scope.compareTitle)
      }
      Tab(value: .screener) {
        NavigationStack(path: $router.screenerPath) {
          ScreenerView().navigationDestination(for: Route.self, destination: destination)
            .modifier(SelectionNavigationModifier(tab: .screener))
        }
      } label: {
        Image("NavigationScreener").renderingMode(.template).accessibilityLabel("Screener")
      }
      Tab(value: .search, role: .search) {
        NavigationStack(path: $router.searchPath) {
          CoinSearchView(mode: .navigate).navigationDestination(for: Route.self, destination: destination)
        }
      } label: {
        Image("NavigationSearch").renderingMode(.template).accessibilityLabel("Search")
      }
    }
    .environment(\.tokenTransitionSources, tokenSources)
    .tabBarMinimizeBehavior(.onScrollDown)
    .background {
      PagePresenter(token: $router.tokenPresentation, analysis: $router.analysisPresentation, env: env, sources: tokenSources,
                    otherSheetPresented: router.sheet != nil)
        .frame(width: 0, height: 0)
    }
    .onChange(of: router.tab) { _, _ in
      Haptics.pageChanged()
      env.selection.clear()
    }
    .sheet(item: $router.sheet) { sheet in
      switch sheet {
      case .editGroup(let g): GroupEditorSheet(group: g)
      case .coinSearch(let targetGroupId):
        NavigationStack {
          CoinSearchView(mode: .addToWatchlist, initialTargetGroupId: targetGroupId)
        }
          .presentationDetents([.large])
      case .settings: SettingsView()
      }
    }
    // Creating a watchlist is a page, not a sheet: it zooms out of the create button and
    // collapses back into it on pull or close.
    .fullScreenPage(item: $router.watchlistSetup, sourceID: { $0.sourceID }) { _, close in
      WatchlistSetupFlow(close: close)
    }
    .overlay { ToastOverlay() }
    .onAppear {
      Perf.mark("main-tab-appear")
      #if DEBUG
      PerfAuto.shared.startIfRequested(env)
      #endif
    }
    .task { env.warnIfAPIHostUnreachableFromDevice() }
    .task(id: "\(env.isReadyForUserData)|\(env.isSceneActive)|\(env.foregroundRevision)") {
      if env.isReadyForUserData && env.isSceneActive { await env.watchlistData.refreshOnForeground() }
      else { env.watchlistData.pause() }
    }
  }

  @ViewBuilder
  private func destination(_ route: Route) -> some View {
    switch route {
    case .tokenDetail(let coinId, let groupSlug): TokenDetailView(coinId: coinId, groupSlug: groupSlug)
    case .watchlist(let groupId): WatchlistPageView(groupId: groupId)
    }
  }
}

/// Keep the TabView and its navigation stacks alive; only their controls change.
/// Selection replaces the system tab bar rather than adding an accessory above it.
struct SelectionNavigationModifier: ViewModifier {
  let tab: AppTab
  var owner: String? = nil
  /// A large leading title. An empty string shows none at rest but keeps the leading
  /// "N Selected" header while selecting.
  var title: String? = nil
  @Environment(AppEnvironment.self) private var env
  @State private var confirmingRemoval = false
  @State private var confirmingWatchlistRemoval = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  private var usesWatchlistHeader: Bool { tab == .watchlists && owner == nil && title == nil }
  private var selecting: Bool {
    env.router.tab == tab && env.selection.isActive
      && (owner.map { env.selection.ownerId == $0 } ?? (env.selection.ownerId != "search-add"))
  }

  func body(content: Content) -> some View {
    content
      .toolbar(selecting ? .hidden : .visible, for: .tabBar)
      .navigationBarTitleDisplayMode(selecting || tab == .watchlists || title != nil ? .inline : .automatic)
      .toolbar {
        // Watchlists owns both states inside one persistent, full-width header.
        if !usesWatchlistHeader && (selecting || title != nil) {
          ToolbarItem(placement: title == nil ? .principal : .topBarLeading) {
            ZStack(alignment: title == nil ? .center : .leading) {
              if selecting {
                Text("\(env.selection.selected.count) Selected")
                  .font(title == nil ? .number(.headline, weight: .regular) : .number(.title2, weight: .bold))
                  .contentTransition(reduceMotion ? .opacity : .numericText())
                  .transition(SelectionMotion.disclose(anchor: title == nil ? .center : .leading, reduceMotion: reduceMotion))
              } else if let title, !title.isEmpty {
                Text(title)
                  .font(.system(.title2, design: .rounded, weight: .bold))
                  .transition(SelectionMotion.disclose(anchor: .leading, reduceMotion: reduceMotion))
              }
            }
            .fixedSize()
            .accessibilityAddTraits(.isHeader)
            .animation(Motion.animation(Motion.ui, reduceMotion: reduceMotion), value: selecting)
            .animation(Motion.animation(Motion.ui, reduceMotion: reduceMotion), value: env.selection.selected.count)
          }
          .sharedBackgroundVisibility(.hidden)
        }
        if selecting && !usesWatchlistHeader {
          ToolbarItem(placement: .topBarTrailing) {
            Button(env.selection.allSelected ? "Deselect all" : "Select all") {
              withAnimation(Motion.animation(Motion.ui, reduceMotion: reduceMotion)) { env.selection.selectAll(!env.selection.allSelected) }
            }
            .disabled(env.selection.isRemoving)
          }
        }
      }
      .safeAreaInset(edge: .bottom, spacing: 0) {
        VStack(spacing: 8) {
          if selecting {
            TokenSelectionActionBar(
              canRemove: env.selection.canRemove, isBusy: env.selection.isRemoving,
              canAnalyze: env.selection.canAnalyze,
              watchlist: env.selection.watchlistActionKind,
              onCancel: { withAnimation(Motion.animation(Motion.ui, reduceMotion: reduceMotion)) { env.selection.clear() } },
              onRemove: { confirmingRemoval = true },
              onAnalyze: { env.selection.onAnalyze?(Array(env.selection.selected)) },
              onWatchlist: {
                // Adding is cheap to undo; leaving a watchlist is confirmed, as the swipe is.
                if env.selection.watchlistActionKind == .remove { confirmingWatchlistRemoval = true }
                else { Task { await env.selection.performWatchlistAction(toasts: env.toasts) } }
              }
            )
            .transition(SelectionMotion.disclose(anchor: .bottom, edge: .bottom, reduceMotion: reduceMotion))
            if env.selection.watchlistAction == nil && !env.selection.canAnalyze && !env.selection.isRemoving {
              Text("Select up to \(SelectionStore.maxAnalyzeTokens) different tokens to analyze.")
                .font(.footnote).foregroundStyle(.secondary)
                .padding(.horizontal, 20)
                .transition(.opacity)
            }
          }
        }
        .frame(maxWidth: .infinity)
        .padding(.bottom, selecting ? 8 : 0)
        .animation(Motion.animation(Motion.ui, reduceMotion: reduceMotion), value: selecting)
      }
      .animation(Motion.animation(Motion.ui, reduceMotion: reduceMotion), value: selecting)
      .confirmationDialog("Remove selected tokens?", isPresented: $confirmingRemoval, titleVisibility: .visible) {
        Button("Remove \(env.selection.selected.count) tokens", role: .destructive) {
          Task { await env.selection.removeSelected(toasts: env.toasts) }
        }
      } message: {
        Text("Tokens are removed from their selected watchlists. Holdings are also cleared when a token leaves its last watchlist.")
      }
      .confirmationDialog("Remove from \(env.selection.watchlistAction?.watchlistName ?? "watchlist")?", isPresented: $confirmingWatchlistRemoval, titleVisibility: .visible) {
        Button("Remove \(env.selection.selected.count) \(env.selection.selected.count == 1 ? "token" : "tokens")", role: .destructive) {
          Task { await env.selection.performWatchlistAction(toasts: env.toasts) }
        }
      } message: {
        Text("If this is a token’s last watchlist, its saved holdings will also be cleared.")
      }
      .onChange(of: selecting) { _, active in if !active { confirmingRemoval = false; confirmingWatchlistRemoval = false } }
  }
}

private struct PlaceholderScreen: View {
  let title: String
  var body: some View {
    ContentUnavailableView(title, systemImage: "hammer", description: Text("Coming in a later phase."))
      .navigationTitle(title)
  }
}



#if DEBUG
#Preview("Bottom navigation") {
  PreviewHost(navigation: false) { _ in MainTabView() }
}
#Preview("Watchlists and swipe selection") {
  PreviewHost(tab: .watchlists, navigation: false) { _ in MainTabView() }
}
#Preview("Screener navigation") {
  PreviewHost(tab: .screener, navigation: false) { _ in MainTabView() }
}
#endif

#if DEBUG
private struct SelectionTabPreview: View {
  @State private var selectedInitialRows = false
  var body: some View {
    PreviewHost(tab: .screener, navigation: false) { env in
      MainTabView()
        .task(id: env.selection.selectableIds) {
          guard !selectedInitialRows, env.selection.selectableIds.count >= 2 else { return }
          selectedInitialRows = true
          for id in env.selection.selectableIds.prefix(2) { env.selection.toggle(id) }
        }
    }
  }
}
#Preview("Selection replaces bottom navigation") { SelectionTabPreview() }
#endif
