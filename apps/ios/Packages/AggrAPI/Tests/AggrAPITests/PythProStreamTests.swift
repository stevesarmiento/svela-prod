import AggrCore
import Foundation
import Testing
@testable import AggrAPI

private struct FixedTokenSource: PythProSource {
  let jwt: String
  func accessToken() async -> PythTokenResult { .token(PythAccessToken(accessToken: jwt, expiresAt: Date().addingTimeInterval(600))) }
  func invalidateAccessToken() async {}
  func feedDirectory() async -> [String: Int]? { nil }
}

@Suite struct PythProAPITests {
  @Test func parsesPythsNanosecondExpiry() {
    let parsed = PythProAPI.parseExpiry("2026-11-26T02:10:46.662542870Z")
    #expect(parsed == ISO8601DateFormatter().date(from: "2026-11-26T02:10:46Z"))
    #expect(PythProAPI.parseExpiry("2026-11-26T02:10:46Z") != nil)
    #expect(PythProAPI.parseExpiry("soon") == nil)
  }
}

/// Talks to Pyth's real stream. Runs only when a short-lived token is supplied:
/// `PYTH_PRO_TEST_JWT=<jwt> swift test --package-path Packages/AggrAPI --filter PythProLive`.
@Suite(.enabled(if: ProcessInfo.processInfo.environment["PYTH_PRO_TEST_JWT"] != nil))
struct PythProLiveTests {
  @Test func streamsTicksAndFollowsTheFeedSet() async throws {
    let jwt = try #require(ProcessInfo.processInfo.environment["PYTH_PRO_TEST_JWT"])
    let stream = PythProStream(source: FixedTokenSource(jwt: jwt))
    // BTC = 1, SOL = 6.
    await stream.setFeeds([1, 6], revision: 1)

    var seen: [Int: Double] = [:]
    var afterNarrowing: [Int] = []
    var narrowedAt: Date?
    let deadline = Date().addingTimeInterval(20)
    for await tick in stream.ticks {
      if let narrowedAt {
        // Allow a moment for the unsubscribe to land, then only BTC may arrive.
        if Date().timeIntervalSince(narrowedAt) > 1.5 { afterNarrowing.append(tick.feedId) }
        if afterNarrowing.count >= 3 { break }
      } else {
        seen[tick.feedId] = tick.priceUsd
        if seen.count == 2 {
          await stream.setFeeds([1], revision: 2)
          narrowedAt = Date()
        }
      }
      if Date() > deadline { break }
    }
    await stream.suspend()

    #expect((seen[1] ?? 0) > 1_000)
    #expect((seen[6] ?? 0) > 1)
    #expect(afterNarrowing.count >= 3)
    #expect(afterNarrowing.allSatisfy { $0 == 1 })
  }
}
