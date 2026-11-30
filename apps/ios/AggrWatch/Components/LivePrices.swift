import AggrAPI
import AggrCore
import SwiftUI

/// Building blocks for prices that tick. They read the realtime coordinator by coin id and fall
/// back to the snapshot the caller already has, so a coin without a feed (or a stream that went
/// quiet) renders exactly as it did before.
///
/// A screen declares what it shows with `.livePrices(_:scope:)`; its rows use the views below.
/// Each one observes a single coin, so a tick re-renders that readout and nothing around it.

typealias LiveRow = RealtimePriceCoordinator.LiveRow

extension View {
  /// Streams live prices for the coins this screen is showing (in display order) for as long as
  /// it is on screen. Coins without a feed, and rows past the coordinator's limit, are left alone.
  func livePrices(_ rows: [LiveRow], scope: String) -> some View {
    modifier(LivePricesModifier(rows: rows, scope: scope))
  }
}

private struct LivePricesModifier: ViewModifier {
  let rows: [LiveRow]
  let scope: String
  @Environment(AppEnvironment.self) private var env

  func body(content: Content) -> some View {
    content
      // `.task` re-runs on every appearance (a tab switch back) as well as when the rows change.
      .task(id: rows) { env.realtime.setLiveRows(rows, scope: scope) }
      .onDisappear { env.realtime.clearLiveRows(scope: scope) }
  }
}

/// A price that changes the way the web's does: the new value simply replaces the old one, and
/// the text turns green or red for a moment to say which way it went. No digit animation.
struct TickingUsdText: View {
  let value: Double?
  var font: Font = .body
  /// Only live ticks flash; quote refreshes, scrubbing and hidden rows swap silently.
  var flashes = true
  @State private var tint: Color?
  /// The last flash colour, kept while it fades out.
  @State private var flashColor: Color?
  @State private var fade: Task<Void, Never>?
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private static let hold: Duration = .milliseconds(150)
  private static let fadeOut: Animation = .easeOut(duration: 0.75)

  var body: some View {
    // The flash is a tinted copy fading out over the plain text. Animating the text's own colour
    // re-rasterises the glyphs every frame of the fade, on every ticking row; opacity does not.
    UsdText(value: value, font: font)
      .foregroundStyle(Color.primary)
      .overlay {
        if let color = flashColor {
          UsdText(value: value, font: font)
            .foregroundStyle(color)
            .opacity(tint == nil ? 0 : 1)
            .accessibilityHidden(true)
        }
      }
      .onChange(of: value) { old, new in
        // Flash on what the reader can see change, not on ticks below display precision.
        guard flashes, !reduceMotion, let old, let new, new != old, UsdFormat.price(new) != UsdFormat.price(old) else { return }
        fade?.cancel()
        let color: Color = new > old ? .gainGreen : .lossRed
        flashColor = color
        tint = color
        fade = Task {
          try? await Task.sleep(for: Self.hold)
          guard !Task.isCancelled else { return }
          withAnimation(Self.fadeOut) { tint = nil }
        }
      }
      .onChange(of: flashes) { _, flashes in
        if !flashes { fade?.cancel(); tint = nil }
      }
  }
}

/// A USD price that follows the live stream, falling back to the snapshot the screen already has.
struct LiveUsdText: View {
  let coinId: String
  /// The price the screen already has (CoinGecko quote); shown until a tick arrives.
  let snapshot: Double?
  var font: Font = .body
  @Environment(AppEnvironment.self) private var env: AppEnvironment?

  var body: some View {
    let live = env?.realtime.livePrice(coinId)
    TickingUsdText(value: live ?? snapshot, font: font, flashes: live != nil)
  }
}

/// USD move + percent badge kept in step with the live price.
struct LiveMoveWithBadge: View {
  let coinId: String
  let snapshotPrice: Double?
  let snapshotPct: Double?
  /// List rows keep the badge static; a single headline readout can let it morph.
  var animated = false
  @Environment(AppEnvironment.self) private var env: AppEnvironment?

  var body: some View {
    let readout = env?.realtime.liveReadout(coinId: coinId, snapshotPriceUsd: snapshotPrice, snapshotChangePct: snapshotPct)
      ?? .init(priceUsd: snapshotPrice, changePct: snapshotPct, isLive: false)
    let move = readout.priceUsd.flatMap { price in readout.changePct.flatMap { MarketMetrics.usdMove(priceUsd: price, percentChange: $0) } }
    MoveWithBadge(usdMove: move, pct: readout.changePct, animated: animated)
  }
}

/// A quantity priced live: holdings × price.
struct LiveHoldingsValue: View {
  let coinId: String
  let amount: Double
  let snapshotPrice: Double?
  @Environment(AppEnvironment.self) private var env: AppEnvironment?

  var body: some View {
    if let price = env?.realtime.livePrice(coinId) ?? snapshotPrice, price > 0 {
      Text("·").foregroundStyle(.tertiary)
      Text(UsdFormat.price(amount * price)).foregroundStyle(.secondary)
    }
  }
}

/// An equal-weight aggregate return with live prices folded in: every coin's move since its quote
/// lifts the mean by its share. Exact for a single coin; for a basket it treats each coin's
/// interval return as the basket's, which is what the percent badge can show.
enum LiveAggregate {
  @MainActor
  static func adjusted(_ aggregatePct: Double?, quotes: [CoinQuote], realtime: RealtimePriceCoordinator?) -> Double? {
    guard let aggregatePct, let realtime, !quotes.isEmpty else { return aggregatePct }
    var drift = 0.0
    for quote in quotes {
      guard let live = realtime.livePrice(quote.id), let snapshot = quote.currentPrice, snapshot > 0 else { continue }
      drift += live / snapshot - 1
    }
    return aggregatePct + (1 + aggregatePct / 100) * (drift / Double(quotes.count)) * 100
  }
}
