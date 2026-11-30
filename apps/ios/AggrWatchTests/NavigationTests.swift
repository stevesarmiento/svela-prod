import Foundation
import Testing
import UIKit
@testable import AggrWatch

@Test @MainActor func tokenPresentationReturnsToItsOriginWithoutPushing() {
  let router = AppRouter()
  router.tab = .compare
  router.openToken("bitcoin", groupSlug: "core", sourceID: "compare|core|bitcoin")
  #expect(router.tokenPresentation?.sourceID == "compare|core|bitcoin")
  #expect(router.tokenPresentation?.groupSlug == "core")
  #expect(router.comparePath.isEmpty)
  router.tokenPresentation = nil
  #expect(router.tab == .compare)
  #expect(router.comparePath.isEmpty)
}

#if DEBUG
@Test @MainActor func navigationLinksRestoreComparisonAndResetDismissesDetails() {
  let env = PreviewData.environment()
  let slug = PreviewFixtures.group.slug
  env.router.handle(.token(coinId: "bitcoin", groupSlug: slug), watchlistData: env.watchlistData)
  #expect(env.router.tab == env.router.scope.resolved(.watchlists))
  #expect(!env.router.showsWatchlistChooser)
  #expect(env.router.watchlistsPath.isEmpty)
  #expect(env.router.tokenPresentation?.sourceID == nil)
  #expect(env.watchlistData.selectedGroup?.slug == slug)
  env.router.handle(.watchlists(segment: "grid", groupSlug: slug), watchlistData: env.watchlistData)
  #expect(env.router.showsWatchlistChooser)
  #expect(env.router.tokenPresentation == nil)
  env.router.handle(.watchlists(segment: nil, groupSlug: slug), watchlistData: env.watchlistData)
  #expect(!env.router.showsWatchlistChooser)
  env.router.openToken("ethereum")
  env.router.resetAll()
  #expect(env.router.tokenPresentation == nil)
  #expect(env.router.showsWatchlistChooser)
}

@Test @MainActor func deepLinksLeaveTokenPresentationBeforeOpeningAnotherDestination() {
  let env = PreviewData.environment()
  env.router.openToken("bitcoin")
  env.router.handle(.settings, watchlistData: env.watchlistData)
  #expect(env.router.tokenPresentation == nil)
  #expect(env.router.sheet == nil)
  env.router.tokenDidDismiss()
  #expect(env.router.sheet == .settings)
  env.router.sheet = nil
  env.router.openToken("bitcoin")
  env.router.handle(.tab(.overview), watchlistData: env.watchlistData)
  #expect(env.router.tokenPresentation == nil)
  #expect(env.router.tab == env.router.scope.resolved(.overview))
}

@Test @MainActor func reducedScopeLandsHiddenTabsOnCompare() {
  let data = PreviewData.environment().watchlistData
  let slug = PreviewFixtures.group.slug
  let reduced = AppRouter(scope: .reduced)
  #expect(reduced.tab == .compare)
  reduced.handle(.tab(.overview), watchlistData: data)
  #expect(reduced.tab == .compare)
  reduced.tab = .screener
  reduced.handle(.token(coinId: "bitcoin", groupSlug: slug), watchlistData: data)
  #expect(reduced.tab == .compare)
  #expect(reduced.tokenPresentation?.coinId == "bitcoin", "The token page still opens over the fallback tab")
  reduced.handle(.tab(.screener), watchlistData: data)
  #expect(reduced.tab == .screener)
  reduced.resetAll()
  #expect(reduced.tab == .compare)

  let full = AppRouter(scope: .full)
  #expect(full.tab == .watchlists)
  full.handle(.tab(.overview), watchlistData: data)
  #expect(full.tab == .overview)
  #expect(!AppScope.reduced.showsCompareChart && AppScope.reduced.compareHostsSettings)
  #expect(AppScope.full.showsCompareChart && !AppScope.full.compareHostsSettings)
}
#endif

@Test @MainActor func transitionSourcesIgnoreDetachedAndEmptyViews() {
  let sources = TokenTransitionSources()
  let empty = UIView()
  sources.register(empty, id: "empty")
  #expect(sources.view(for: "empty") == nil)
  let row = UIView(frame: CGRect(x: 10, y: 20, width: 44, height: 44))
  sources.register(row, id: "row")
  #expect(sources.view(for: "row") == nil, "A source outside any window cannot anchor a transition")
  let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
  let container = UIView(frame: CGRect(x: 100, y: 100, width: 200, height: 200))
  window.addSubview(container)
  container.addSubview(row)
  window.isHidden = false
  defer { window.isHidden = true }
  #expect(sources.view(for: "row") === row)
  #expect(sources.frame(for: "row", in: window) == CGRect(x: 110, y: 120, width: 44, height: 44))
  #expect(sources.frame(for: "row", in: UIView()) == nil)
  sources.remove(row, id: "row")
  #expect(sources.view(for: "row") == nil)
}

@Test @MainActor func pullDismissalSnapshotsTheBackdropAndFindsThePresentedPage() {
  let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
  let root = UIViewController()
  window.rootViewController = root
  window.isHidden = false
  defer { window.isHidden = true }
  let row = UIView(frame: CGRect(x: 16, y: 300, width: 358, height: 72))
  root.view.addSubview(row)
  let page = UIViewController()
  let dismissal = TokenPageDismissal(page: page, source: root.view, rowSource: row, rowCornerRadius: 20, reduceMotion: true)
  #expect(dismissal.backdropView === root.view)
  #expect(!dismissal.isFinishing)
  #expect(page.view.gestureRecognizers?.contains { $0 is UIPanGestureRecognizer } == true)
  #expect(root.pageBackdropView === root.view)
  root.present(page, animated: false)
  #expect(root.pageBackdropView === page.view)
}

@Test @MainActor func analysisPresentationOpensAndResets() {
  let router = AppRouter()
  router.openAnalysis(["bitcoin", "ethereum"], sourceID: "selection-analyze")
  #expect(router.analysisPresentation?.coinIds == ["bitcoin", "ethereum"])
  #expect(router.analysisPresentation?.sourceID == "selection-analyze")
  router.openAnalysis([])
  #expect(router.analysisPresentation != nil, "An empty selection never replaces an open analysis")
  router.resetAll()
  #expect(router.analysisPresentation == nil)
}

#if DEBUG
@Test @MainActor func settingsLinkWaitsForTheAnalysisPage() {
  let env = PreviewData.environment()
  let router = env.router
  let data = env.watchlistData
  router.openAnalysis(["bitcoin"])
  router.handle(.settings, watchlistData: data)
  #expect(router.analysisPresentation == nil)
  #expect(router.sheet == nil)
  router.tokenDidDismiss()
  #expect(router.sheet == nil, "Only the analysis page's dismissal releases its pending sheet")
  router.analysisDidDismiss()
  #expect(router.sheet == .settings)
  router.openAnalysis(["bitcoin"])
  router.handle(.tab(.overview), watchlistData: data)
  #expect(router.analysisPresentation == nil)
}
#endif
