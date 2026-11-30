import Foundation
import Testing
@testable import AggrCore

@Suite struct PythProTests {
  @Test func scalesTheMantissaByTheExponent() {
    #expect(abs((PythPro.priceUsd(mantissa: "9434838140", exponent: -8) ?? 0) - 94.3483814) < 1e-6)
    #expect(abs((PythPro.priceUsd(mantissa: 7_706_588_208_239, exponent: -8) ?? 0) - 77065.88208239) < 1e-6)
    #expect(PythPro.priceUsd(mantissa: nil, exponent: -8) == nil)
    #expect(PythPro.priceUsd(mantissa: "abc", exponent: -8) == nil)
    #expect(PythPro.priceUsd(mantissa: "0", exponent: -8) == nil)
    #expect(PythPro.priceUsd(mantissa: "100", exponent: nil) == nil)
  }

  @Test func subscribeMessageAsksForParsedJsonOnThePlanSafeChannel() throws {
    let data = try #require(PythPro.subscribeMessage(subscriptionId: 6, feedIds: [6, 1]).data(using: .utf8))
    let message = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    #expect(message["type"] as? String == "subscribe")
    #expect(message["subscriptionId"] as? Int == 6)
    #expect(message["priceFeedIds"] as? [Int] == [6, 1])
    #expect(message["channel"] as? String == "fixed_rate@1000ms")
    #expect(message["deliveryFormat"] as? String == "json")
    #expect(message["parsed"] as? Bool == true)
    #expect(message["ignoreInvalidFeeds"] as? Bool == true)
    #expect((message["properties"] as? [String])?.contains("price") == true)
    #expect(PythPro.unsubscribeMessage(subscriptionId: 6) == #"{"type":"unsubscribe","subscriptionId":6}"#)
  }

  // Shape captured from wss://pyth-lazer-0.dourolabs.app/v1/stream on 2026-11-25.
  @Test func readsTicksFromAStreamFrame() {
    let frame = #"{"type":"streamUpdated","subscriptionId":1,"parsed":{"timestampUs":"1795658189000000","priceFeeds":[{"priceFeedId":6,"price":"7100587847","exponent":-8,"feedUpdateTimestamp":1795658189000000},{"priceFeedId":1,"price":"6085164003667","exponent":-8},{"priceFeedId":9999,"exponent":-8}]}}"#
    let ticks = PythPro.ticks(inMessage: frame)
    #expect(ticks.map(\.feedId) == [6, 1])
    #expect(abs(ticks[0].priceUsd - 71.00587847) < 1e-6)
    #expect(ticks[0].publishTimeMs == 1_795_658_189_000)
    // No per-feed timestamp: falls back to the frame's.
    #expect(ticks[1].publishTimeMs == 1_795_658_189_000)
  }

  @Test func otherFramesCarryNoTicks() {
    #expect(PythPro.ticks(inMessage: #"{"type":"subscribedWithInvalidFeedIdsIgnored","subscriptionId":1,"subscribedFeedIds":[6],"ignoredInvalidFeedIds":{"unknownIds":[],"notEntitled":[]}}"#).isEmpty)
    #expect(PythPro.ticks(inMessage: #"{"type":"subscriptionError","subscriptionId":2,"error":"No valid feeds to subscribe to"}"#).isEmpty)
    #expect(PythPro.ticks(inMessage: #"{"type":"streamUpdated"}"#).isEmpty)
    #expect(PythPro.ticks(inMessage: "not json").isEmpty)
  }

  @Test func looksUpFeedsByExactTicker() {
    let directory = ["BTC": 1, "SOL": 6, "KPEPE": 500]
    #expect(PythPro.feedId(in: directory, symbol: " sol ") == 6)
    #expect(PythPro.feedId(in: directory, symbol: "btc") == 1)
    // A unit-scaled look-alike is its own ticker, never the base coin's.
    #expect(PythPro.feedId(in: directory, symbol: "PEPE") == nil)
    #expect(PythPro.feedId(in: directory, symbol: "") == nil)
    #expect(PythPro.feedId(in: directory, symbol: nil) == nil)
  }

  @Test func trustsOnlyPricesNearTheCoinsOwnQuote() {
    #expect(PythPro.isPlausibleLivePrice(71.02, reference: 70.4))
    #expect(PythPro.isPlausibleLivePrice(0.0000021783, reference: 0.0000022))
    #expect(PythPro.isPlausibleLivePrice(130, reference: 70))
    // Another coin's price on a shared ticker.
    #expect(!PythPro.isPlausibleLivePrice(5.2, reference: 27.4))
    #expect(!PythPro.isPlausibleLivePrice(60_850, reference: 0.00004))
    #expect(!PythPro.isPlausibleLivePrice(141, reference: 70))
    // Nothing to check against.
    #expect(!PythPro.isPlausibleLivePrice(71, reference: nil))
    #expect(!PythPro.isPlausibleLivePrice(71, reference: 0))
    #expect(!PythPro.isPlausibleLivePrice(.nan, reference: 71))
  }

  @Test func plansFeedsFromEverythingAskedFor() {
    let directory = ["BTC": 1, "SOL": 6, "TON": 40]
    let plan = PythPro.livePlan(rows: [
      // The token page does not know the ticker or quote yet; a list behind it does.
      .init(coinId: "solana", symbol: nil, referencePriceUsd: nil),
      .init(coinId: "bitcoin", symbol: "btc", referencePriceUsd: 60_000),
      .init(coinId: "solana", symbol: "SOL", referencePriceUsd: 71),
      // Two different coins trading under one ticker share its feed; the quote check sorts them out.
      .init(coinId: "the-open-network", symbol: "TON", referencePriceUsd: 5.2),
      .init(coinId: "tokamak-network", symbol: "TON", referencePriceUsd: 27.4),
      .init(coinId: "no-feed-coin", symbol: "NOPE", referencePriceUsd: 1),
      .init(coinId: "unquoted", symbol: "BTC", referencePriceUsd: 0),
    ], directory: directory, maxCoins: 150)
    #expect(plan.coinsByFeed == [6: ["solana"], 1: ["bitcoin", "unquoted"], 40: ["the-open-network", "tokamak-network"]])
    #expect(plan.referenceByCoin == ["bitcoin": 60_000, "solana": 71, "the-open-network": 5.2, "tokamak-network": 27.4, "no-feed-coin": 1])
  }

  @Test func coinsPastTheLimitKeepTheirSnapshot() {
    let rows = ["BTC", "SOL", "TON"].enumerated().map { PythPro.LiveRow(coinId: "coin-\($0.offset)", symbol: $0.element, referencePriceUsd: 1) }
    let plan = PythPro.livePlan(rows: rows + [rows[0]], directory: ["BTC": 1, "SOL": 6, "TON": 40], maxCoins: 2)
    #expect(plan.coinsByFeed == [1: ["coin-0"], 6: ["coin-1"]])
    #expect(PythPro.livePlan(rows: [], directory: ["BTC": 1], maxCoins: 2) == PythPro.LivePlan())
  }

  @Test func carriesASnapshotChangeForwardToTheLivePrice() {
    // Snapshot: $110 after +10% → reference $100. Live $121 → +21%, +$21.
    let live = PythPro.liveAdjustedChange(snapshotPriceUsd: 110, snapshotChangePct: 10, livePriceUsd: 121)
    #expect(abs((live?.changePct ?? 0) - 21) < 1e-9)
    #expect(abs((live?.moveUsd ?? 0) - 21) < 1e-9)
    let unchanged = PythPro.liveAdjustedChange(snapshotPriceUsd: 70.5, snapshotChangePct: -3.2, livePriceUsd: 70.5)
    #expect(abs((unchanged?.changePct ?? 0) + 3.2) < 1e-9)
    #expect(PythPro.liveAdjustedChange(snapshotPriceUsd: 100, snapshotChangePct: 5, livePriceUsd: nil) == nil)
    #expect(PythPro.liveAdjustedChange(snapshotPriceUsd: 0, snapshotChangePct: 5, livePriceUsd: 101) == nil)
    #expect(PythPro.liveAdjustedChange(snapshotPriceUsd: 100, snapshotChangePct: nil, livePriceUsd: 101) == nil)
    #expect(PythPro.liveAdjustedChange(snapshotPriceUsd: 100, snapshotChangePct: -100, livePriceUsd: 101) == nil)
  }
}
