import Foundation

/// Pure parts of the web's `lib/realtime-prices`: the Pyth Pro websocket protocol
/// (`pyth-pro-protocol.ts`) and the rules that keep a streamed price honest
/// (`pyth-feed-selection.ts`). Message shapes follow https://docs.pyth.network/pro/subscribe-to-prices.
public enum PythPro {
  public static let streamHosts: [URL] = [
    URL(string: "wss://pyth-lazer-0.dourolabs.app/v1/stream")!,
    URL(string: "wss://pyth-lazer-1.dourolabs.app/v1/stream")!,
    URL(string: "wss://pyth-lazer-2.dourolabs.app/v1/stream")!,
  ]

  /// The short-lived JWT travels as a websocket subprotocol pair: this marker, then the token.
  public static let authSubprotocol = "pyth-lazer-auth"

  /// Slowest channel Pyth offers, and the fastest our plan allows.
  public static let channel = "fixed_rate@1000ms"

  public struct Tick: Sendable, Hashable {
    public var feedId: Int
    public var priceUsd: Double
    /// Wall-clock time Pyth produced this price, in ms.
    public var publishTimeMs: Double?
    public init(feedId: Int, priceUsd: Double, publishTimeMs: Double?) {
      self.feedId = feedId; self.priceUsd = priceUsd; self.publishTimeMs = publishTimeMs
    }
  }

  // MARK: Protocol

  public static func subscribeMessage(subscriptionId: Int, feedIds: [Int]) -> String {
    let ids = feedIds.map(String.init).joined(separator: ",")
    return #"{"type":"subscribe","subscriptionId":\#(subscriptionId),"priceFeedIds":[\#(ids)],"#
      + #""properties":["price","exponent","feedUpdateTimestamp"],"formats":[],"deliveryFormat":"json","#
      + #""parsed":true,"channel":"\#(channel)","ignoreInvalidFeeds":true}"#
  }

  public static func unsubscribeMessage(subscriptionId: Int) -> String {
    #"{"type":"unsubscribe","subscriptionId":\#(subscriptionId)}"#
  }

  /// `price × 10^exponent`; Pyth delivers the i64 mantissa as a JSON string. Nil on non-positive / non-finite.
  public static func priceUsd(mantissa: Any?, exponent: Any?) -> Double? {
    guard let raw = number(mantissa), let expo = number(exponent) else { return nil }
    let value = raw * pow(10.0, expo)
    return value.isFinite && value > 0 ? value : nil
  }

  /// The ticks in one `streamUpdated` frame. Every other frame (subscription acks, errors, noise) is empty.
  public static func ticks(inMessage raw: String) -> [Tick] {
    guard let data = raw.data(using: .utf8),
          let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          message["type"] as? String == "streamUpdated",
          let parsed = message["parsed"] as? [String: Any],
          let feeds = parsed["priceFeeds"] as? [[String: Any]] else { return [] }
    let frameTimeMs = microsToMs(parsed["timestampUs"])
    return feeds.compactMap { feed in
      guard let id = integer(feed["priceFeedId"]),
            let price = priceUsd(mantissa: feed["price"], exponent: feed["exponent"]) else { return nil }
      return Tick(feedId: id, priceUsd: price, publishTimeMs: microsToMs(feed["feedUpdateTimestamp"]) ?? frameTimeMs)
    }
  }

  // MARK: Feed lookup and trust

  /// The feed for a coin ticker in the server's ticker → feed-id directory (exact `Crypto.<TICKER>/USD` feeds only).
  public static func feedId(in directory: [String: Int], symbol: String?) -> Int? {
    guard let symbol else { return nil }
    let ticker = symbol.trimmingCharacters(in: .whitespaces).uppercased()
    return ticker.isEmpty ? nil : directory[ticker]
  }

  /// Whether a streamed price can belong to the coin whose quote is `reference`. Unrelated coins
  /// share tickers (and so a feed); their prices almost never sit within 2x of each other, while a
  /// coin's own quote, at most a few minutes old, almost always does. Without a reference there is
  /// nothing to check against, so the price is not trusted.
  public static func isPlausibleLivePrice(_ live: Double, reference: Double?) -> Bool {
    guard live.isFinite, live > 0, let reference, reference.isFinite, reference > 0 else { return false }
    let ratio = live / reference
    return ratio > 0.5 && ratio < 2
  }

  /// Carries a snapshot's percent change forward to a live price: the snapshot price and its change
  /// imply a reference price, and the live change is measured against that same reference so price
  /// and change never disagree.
  public static func liveAdjustedChange(snapshotPriceUsd: Double?, snapshotChangePct: Double?, livePriceUsd: Double?) -> (changePct: Double, moveUsd: Double)? {
    guard let snapshotPriceUsd, let snapshotChangePct, let livePriceUsd,
          snapshotPriceUsd > 0, livePriceUsd > 0, snapshotChangePct.isFinite else { return nil }
    let growth = 1 + snapshotChangePct / 100
    guard growth > 0 else { return nil }
    let reference = snapshotPriceUsd / growth
    let changePct = (livePriceUsd / reference - 1) * 100
    guard changePct.isFinite else { return nil }
    return (changePct, livePriceUsd - reference)
  }

  // MARK: Demand → feeds

  /// One coin a screen wants live.
  public struct LiveRow: Sendable, Hashable {
    /// CoinGecko id: the key the live price is stored under.
    public var coinId: String
    /// The coin's ticker, used to find its Pyth feed.
    public var symbol: String?
    /// The coin's own quote. A tick is only accepted while it sits near this, which is what keeps
    /// another coin's price out when two coins share a ticker.
    public var referencePriceUsd: Double?
    public init(coinId: String, symbol: String?, referencePriceUsd: Double?) {
      self.coinId = coinId; self.symbol = symbol; self.referencePriceUsd = referencePriceUsd
    }
  }

  public struct LivePlan: Sendable, Equatable {
    /// Feed id → the coins that take their price from it.
    public var coinsByFeed: [Int: [String]] = [:]
    public var referenceByCoin: [String: Double] = [:]
    public init() {}
  }

  /// Turns everything the app is asking for into the feeds to stream. Rows come in priority
  /// order; coins past `maxCoins` are left on their snapshot price. The same coin may be asked
  /// for by several screens: the first usable ticker and the first usable quote win.
  public static func livePlan(rows: [LiveRow], directory: [String: Int], maxCoins: Int) -> LivePlan {
    var plan = LivePlan()
    var symbolByCoin: [String: String] = [:]
    var order: [String] = []
    var admitted = Set<String>()
    for row in rows {
      if !admitted.contains(row.coinId) {
        guard admitted.count < maxCoins else { continue }
        admitted.insert(row.coinId)
        order.append(row.coinId)
      }
      if symbolByCoin[row.coinId] == nil, let symbol = row.symbol, !symbol.trimmingCharacters(in: .whitespaces).isEmpty {
        symbolByCoin[row.coinId] = symbol
      }
      if plan.referenceByCoin[row.coinId] == nil, let reference = row.referencePriceUsd, reference.isFinite, reference > 0 {
        plan.referenceByCoin[row.coinId] = reference
      }
    }
    for coinId in order {
      guard let feedId = feedId(in: directory, symbol: symbolByCoin[coinId]) else { continue }
      plan.coinsByFeed[feedId, default: []].append(coinId)
    }
    return plan
  }

  // MARK: JSON helpers

  private static func number(_ value: Any?) -> Double? {
    let parsed: Double? = switch value {
    case let string as String: Double(string)
    case let number as NSNumber: number.doubleValue
    default: nil
    }
    return parsed.flatMap { $0.isFinite ? $0 : nil }
  }

  private static func integer(_ value: Any?) -> Int? {
    guard let number = value as? NSNumber else { return nil }
    let double = number.doubleValue
    return double == double.rounded() ? number.intValue : nil
  }

  /// Pyth timestamps are microseconds, as a number or a numeric string.
  private static func microsToMs(_ value: Any?) -> Double? {
    guard let micros = number(value), micros > 0 else { return nil }
    return (micros / 1000).rounded(.down)
  }
}

/// `RealtimeQuoteStatusKind`
public enum RealtimeQuoteStatus: String, Sendable, Hashable {
  case realtime, lastKnown, fallback, disabled

  public var label: String {
    switch self {
    case .realtime: "LIVE"
    case .lastKnown: "WARM"
    case .fallback: "CACHED"
    case .disabled: ""
    }
  }
}
