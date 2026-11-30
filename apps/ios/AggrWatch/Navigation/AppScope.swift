import Foundation

/// Which parts of the app are shown. The reduced scope is a trial of a smaller mobile app: the
/// hidden screens stay in the codebase, and `--full-navigation` (used by the UI tests) or
/// switching `current` to `.full` brings them back.
struct AppScope: Equatable, Sendable {
  var hiddenTabs: Set<AppTab> = []
  var showsCompareChart = true
  /// Watchlists on the Compare page start expanded, so their tokens are on screen without a tap.
  var opensWatchlistsByDefault = false
  /// A watchlist header on the Compare page opens that watchlist's own page (chart and tokens)
  /// instead of toggling it; expanding and collapsing is left to the toolbar's all-at-once button.
  var compareHeadersOpenWatchlist = false

  static let full = AppScope()
  static let reduced = AppScope(hiddenTabs: [.overview, .watchlists], showsCompareChart: false, opensWatchlistsByDefault: true,
                                 compareHeadersOpenWatchlist: true)
  static let current: AppScope = ProcessInfo.processInfo.arguments.contains("--full-navigation") ? .full : .reduced

  func shows(_ tab: AppTab) -> Bool { !hiddenTabs.contains(tab) }

  /// Where a link, reset or launch lands: the requested tab, or Compare when that tab is hidden.
  func resolved(_ tab: AppTab) -> AppTab { shows(tab) ? tab : .compare }

  /// With the Watchlists tab hidden, Compare is where watchlists live, so it takes the name.
  var compareTitle: String { shows(.watchlists) ? "Compare" : "Watchlists" }

  /// Overview and Watchlists carry the settings button; Compare takes it over when both are hidden.
  var compareHostsSettings: Bool { !shows(.overview) && !shows(.watchlists) }
}
