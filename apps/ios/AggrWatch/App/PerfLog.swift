import AggrAPI
import Foundation
import QuartzCore
import UIKit

/// Performance harness. Inert unless launched with `--perf-log` or `--perf-auto` (DEBUG only):
/// `Perf.mark` timestamps, a frame-gap monitor, and a scripted driver (`--perf-scenario <name>`,
/// `--perf-ticks` for synthetic live prices). Read the marks with `log stream` (simulator) or
/// `devicectl device process launch --console` (device), filtering on "PERF".
nonisolated enum Perf {
  #if DEBUG
  static let enabled = ProcessInfo.processInfo.arguments.contains { $0 == "--perf-log" || $0 == "--perf-auto" }
  static func flag(_ name: String) -> Bool { ProcessInfo.processInfo.arguments.contains(name) }
  #else
  static let enabled = false
  static func flag(_ name: String) -> Bool { false }
  #endif
  static func mark(_ name: @autoclosure () -> String) {
    #if DEBUG
    guard enabled else { return }
    NSLog("PERF %@ cpu=%.0f t=%.1f", name(), Double(clock()) / Double(CLOCKS_PER_SEC) * 1000, Date().timeIntervalSince1970 * 1000)
    #endif
  }
}

#if DEBUG

/// Logs every main-run-loop frame gap above 25 ms (a 60 Hz frame is 16.7 ms).
@MainActor final class FrameMonitor: NSObject {
  static let shared = FrameMonitor()
  private var link: CADisplayLink?
  private var last: CFTimeInterval = 0
  private(set) var frames = 0
  /// Seconds the main run loop has spent awake (working or blocked in a call), not sleeping.
  private(set) var awake: CFTimeInterval = 0
  private var wokeAt: CFTimeInterval = CACurrentMediaTime()
  func start() {
    guard Perf.enabled, link == nil else { return }
    let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue | CFRunLoopActivity.afterWaiting.rawValue, true, 0) { _, activity in
      MainActor.assumeIsolated {
        let now = CACurrentMediaTime()
        if activity == .beforeWaiting { FrameMonitor.shared.awake += now - FrameMonitor.shared.wokeAt }
        else { FrameMonitor.shared.wokeAt = now }
      }
    }
    CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
    let l = CADisplayLink(target: self, selector: #selector(tick(_:)))
    l.preferredFrameRateRange = CAFrameRateRange(minimum: 80, maximum: 120, preferred: 120)
    l.add(to: .main, forMode: .common); link = l
  }
  @objc private func tick(_ l: CADisplayLink) {
    let now = CACurrentMediaTime()
    frames += 1
    if last > 0 {
      let gap = (now - last) * 1000
      let period = (l.targetTimestamp - l.timestamp) * 1000
      if gap > max(period * 1.6, 13) { NSLog("PERF hitch gap=%.0f period=%.1f frame=%d t=%.1f", gap, period, frames, Date().timeIntervalSince1970 * 1000) }
    }
    last = now
    // `--perf-fps`: one line per second, for scrolling by hand.
    if Self.reportsFps, now - secondStart >= 1 {
      NSLog("PERF fps=%d awake=%d%%", Int((Double(frames - secondFrames) / (now - secondStart)).rounded()), Int((awake - secondAwake) / (now - secondStart) * 100))
      secondStart = now; secondFrames = frames; secondAwake = awake
    }
  }
  private static let reportsFps = Perf.flag("--perf-fps")
  private var secondStart: CFTimeInterval = 0
  private var secondFrames = 0
  private var secondAwake: CFTimeInterval = 0
}

/// Drives opens and scrolls from inside the app so no XCUITest accessibility
/// snapshots stall the main thread during measurement. Enabled by `--perf-auto`.
@MainActor final class PerfAuto: NSObject {
  static let shared = PerfAuto()
  private var started = false
  private var link: CADisplayLink?
  private var scroll: UIScrollView?
  private var velocity: CGFloat = 0
  private var remaining = 0
  private var flingEnd: CFTimeInterval = 0

  func startIfRequested(_ env: AppEnvironment) {
    guard !started, ProcessInfo.processInfo.arguments.contains("--perf-auto") else { return }
    started = true
    let args = ProcessInfo.processInfo.arguments
    let scenario = args.firstIndex(of: "--perf-scenario").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "default"
    if args.contains("--perf-ticks") {
      Task { @MainActor in
        try? await Task.sleep(for: .seconds(2))
        var prices: [String: Double] = [:]
        while true {
          for q in PreviewFixtures.quotes.prefix(150) {
            let base = prices[q.id] ?? q.currentPrice ?? 100
            let next = base * (1 + Double.random(in: -0.002...0.002))
            prices[q.id] = next
            env.realtime.perfInject(coinId: q.id, priceUsd: next)
          }
          try? await Task.sleep(for: .seconds(1))
        }
      }
    }
    Task { @MainActor in
      func wait(_ s: Double) async { try? await Task.sleep(for: .milliseconds(Int(s * 1000))) }
      func flings(_ label: String, rounds: Int = 2) async {
        for round in 0..<rounds {
          Perf.mark("AUTO \(label)-scroll-begin \(round)")
          await self.fling(pointsPerSecond: 3000, seconds: 2.0)
          await self.fling(pointsPerSecond: -3000, seconds: 2.0)
          Perf.mark("AUTO \(label)-scroll-end \(round)")
          await wait(1)
        }
      }
      await wait(3)
      switch scenario {
      case "screener":
        Perf.mark("AUTO tab screener"); env.router.tab = .screener; await wait(3)
        await flings("screener", rounds: 3)
        Perf.mark("AUTO open screener-token"); env.router.openToken("ethereum"); await wait(4)
        Perf.mark("AUTO close"); self.closeTopPage(); await wait(2.5)
        Perf.mark("AUTO tab compare"); env.router.tab = .compare; await wait(2)
        Perf.mark("AUTO tab screener-2"); env.router.tab = .screener; await wait(2)
      case "full":
        await flings("overview")
        Perf.mark("AUTO tab watchlists"); env.router.tab = .watchlists; await wait(3)
        await flings("watchlists")
        Perf.mark("AUTO push watchlist-page"); env.router.watchlistsPath.append(.watchlist(groupId: "preview-core")); await wait(3)
        await flings("watchlist-page")
        Perf.mark("AUTO pop watchlist-page"); env.router.watchlistsPath.removeAll(); await wait(2)
        Perf.mark("AUTO tab compare"); env.router.tab = .compare; await wait(3)
        Perf.mark("AUTO tab overview"); env.router.tab = .overview; await wait(2)
        Perf.mark("AUTO tab watchlists-2"); env.router.tab = .watchlists; await wait(2)
      case "watchlist-page":
        Perf.mark("AUTO push watchlist-page"); env.router.comparePath.append(.watchlist(groupId: "preview-core")); await wait(3)
        await flings("watchlist-page")
        Perf.mark("AUTO open token-from-page"); env.router.openToken("bitcoin", groupSlug: "core-holdings"); await wait(4)
        Perf.mark("AUTO close"); self.closeTopPage(); await wait(2.5)
        Perf.mark("AUTO pop watchlist-page"); env.router.comparePath.removeAll(); await wait(2)
      case "analysis":
        for (i, ids) in [["bitcoin"], ["bitcoin", "ethereum", "solana"], ["ethereum"]].enumerated() {
          Perf.mark("AUTO open-analysis \(i) n=\(ids.count)"); env.router.openAnalysis(ids); await wait(9)
          await flings("analysis-\(i)", rounds: 1)
          Perf.mark("AUTO close-analysis \(i)"); self.closeTopPage(); await wait(2.5)
        }
      case "ticks":
        Perf.mark("AUTO idle-list-begin"); await wait(8); Perf.mark("AUTO idle-list-end")
        await flings("list")
        Perf.mark("AUTO open token"); env.router.openToken("bitcoin", groupSlug: "core-holdings", sourceID: "compare|preview-core|bitcoin"); await wait(4)
        Perf.mark("AUTO idle-token-begin"); await wait(8); Perf.mark("AUTO idle-token-end")
        await flings("token", rounds: 1)
        Perf.mark("AUTO close"); self.closeTopPage(); await wait(2.5)
        Perf.mark("AUTO tab screener"); env.router.tab = .screener; await wait(3)
        Perf.mark("AUTO idle-screener-begin"); await wait(8); Perf.mark("AUTO idle-screener-end")
        await flings("screener", rounds: 1)
      case "opens":
        for (i, coin) in ["bitcoin", "ethereum", "bitcoin", "solana"].enumerated() {
          Perf.mark("AUTO open \(i) \(coin)")
          env.router.openToken(coin, groupSlug: "core-holdings", sourceID: "compare|preview-core|\(coin)")
          await wait(4)
          if i == 0 { await flings("token", rounds: 1) }
          Perf.mark("AUTO close \(i)")
          self.closeTopPage()
          await wait(2.5)
        }
        await flings("list", rounds: 2)
        Perf.mark("AUTO tab screener"); env.router.tab = .screener; await wait(2.5)
        Perf.mark("AUTO tab search"); env.router.tab = .search; await wait(2)
        Perf.mark("AUTO tab compare"); env.router.tab = .compare; await wait(2)
        Perf.mark("AUTO tab screener-2"); env.router.tab = .screener; await wait(2)
        Perf.mark("AUTO tab compare-2"); env.router.tab = .compare; await wait(2)
      case "ticks-idle":
        Perf.mark("AUTO idle-list"); await wait(6)
        Perf.mark("AUTO open token"); env.router.openToken("bitcoin", groupSlug: "core-holdings", sourceID: "compare|preview-core|bitcoin"); await wait(3.5)
        Perf.mark("AUTO idle-token"); await wait(6)
        Perf.mark("AUTO close"); self.closeTopPage(); await wait(2)
        Perf.mark("AUTO tab screener"); env.router.tab = .screener; await wait(2.5)
        Perf.mark("AUTO idle-screener"); await wait(6)
      case "scroll-probe":
        Perf.mark("AUTO probe home"); await flings("home", rounds: 1)
        Perf.mark("AUTO probe token"); env.router.openToken("bitcoin", groupSlug: "core-holdings", sourceID: "compare|preview-core|bitcoin"); await wait(3.5)
        await flings("token", rounds: 1)
        self.closeTopPage(); await wait(2)
        Perf.mark("AUTO probe watchlist-page"); env.router.comparePath.append(.watchlist(groupId: "preview-core")); await wait(2.5)
        await flings("watchlist-page", rounds: 1)
        env.router.comparePath.removeAll(); await wait(1.5)
        Perf.mark("AUTO probe analysis"); env.router.openAnalysis(["bitcoin"]); await wait(3.5)
        await flings("analysis", rounds: 1)
        self.closeTopPage(); await wait(2)
        Perf.mark("AUTO probe screener"); env.router.tab = .screener; await wait(2.5)
        await flings("screener", rounds: 1)
      default: break
      }
      Perf.mark("AUTO done")
    }
  }

  private func closeTopPage() {
    let window = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first { $0.isKeyWindow }
    var vc = window?.rootViewController
    while let next = vc?.presentedViewController { vc = next }
    if let page = vc as? PagePresenter.PageController { page.pullDismissal?.dismiss() } else { Perf.mark("AUTO no-page-to-close") }
  }

  private func topScrollView() -> UIScrollView? {
    let window = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first { $0.isKeyWindow }
    var best: UIScrollView?
    func walk(_ v: UIView) {
      if let s = v as? UIScrollView, s.window != nil, !s.isHidden, s.bounds.height > 300,
         s.contentSize.height > s.bounds.height + 50, s.convert(s.bounds, to: nil).intersects(window?.bounds ?? .zero) {
        // Later (topmost) matches win.
        best = s
      }
      v.subviews.forEach(walk)
    }
    if let window { walk(window) }
    return best
  }

  private func fling(pointsPerSecond: CGFloat, seconds: Double) async {
    guard let s = topScrollView() else { Perf.mark("AUTO no-scroll-view"); return }
    Perf.mark("AUTO fling content=\(Int(s.contentSize.height)) v=\(Int(pointsPerSecond))")
    scroll = s; velocity = pointsPerSecond; remaining = 1; flingEnd = CACurrentMediaTime() + seconds
    let l = CADisplayLink(target: self, selector: #selector(step(_:)))
    l.preferredFrameRateRange = CAFrameRateRange(minimum: 80, maximum: 120, preferred: 120)
    l.add(to: .main, forMode: .common); link = l
    let startFrames = FrameMonitor.shared.frames, start = CACurrentMediaTime(), startAwake = FrameMonitor.shared.awake
    try? await Task.sleep(for: .milliseconds(Int(seconds * 1000)))
    let fps = Double(FrameMonitor.shared.frames - startFrames) / (CACurrentMediaTime() - start)
    let busy = (FrameMonitor.shared.awake - startAwake) / (CACurrentMediaTime() - start) * 100
    Perf.mark("AUTO fling-fps \(Int(fps.rounded())) awake=\(Int(busy))%")
    try? await Task.sleep(for: .milliseconds(150))
    link?.invalidate(); link = nil
  }

  @objc private func step(_ l: CADisplayLink) {
    guard let s = scroll, CACurrentMediaTime() < flingEnd else { return }
    let dt = max(1.0 / 120, l.targetTimestamp - l.timestamp)
    let maxY = max(0, s.contentSize.height - s.bounds.height + s.adjustedContentInset.bottom)
    let y = min(maxY, max(-s.adjustedContentInset.top, s.contentOffset.y + velocity * dt))
    s.setContentOffset(CGPoint(x: s.contentOffset.x, y: y), animated: false)
  }
}
#endif
