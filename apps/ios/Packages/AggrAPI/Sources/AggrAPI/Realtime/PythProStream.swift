import AggrCore
import Foundation

/// A short-lived Pyth Pro JWT minted by our server (`POST /api/realtime/pyth-token`).
public struct PythAccessToken: Sendable, Equatable {
  public var accessToken: String
  public var expiresAt: Date
  public init(accessToken: String, expiresAt: Date) { self.accessToken = accessToken; self.expiresAt = expiresAt }
}

public enum PythTokenResult: Sendable, Equatable {
  case token(PythAccessToken)
  /// No API key on the server, or no session: nothing a quick retry will fix.
  case unavailable
  /// Transient failure (network, upstream): retry with backoff.
  case failed
}

/// Where the stream gets its credentials and feed ids. `PythProAPI` in the app; a stub in tests.
public protocol PythProSource: Sendable {
  func accessToken() async -> PythTokenResult
  /// Drop the cached token: Pyth refused it.
  func invalidateAccessToken() async
  /// Ticker (upper case) → feed id for every feed we can stream; nil when it could not be loaded.
  func feedDirectory() async -> [String: Int]?
}

/// The server routes behind the stream. The long-lived Pyth key stays on the server; the app only
/// ever holds a 15-minute token and the public ticker → feed-id directory.
public actor PythProAPI: PythProSource {
  private let client: APIClient
  private let defaults: UserDefaults
  private var cachedToken: PythAccessToken?
  private var directory: (feeds: [String: Int], expiresAt: Date)?

  /// A cached token is reused until this close to its expiry.
  static let tokenReuseMargin: TimeInterval = 90
  static let directoryTTL: TimeInterval = 6 * 60 * 60
  // Bump when the response shape changes so stale copies are ignored.
  static let directoryDefaultsKey = "SVELA_PYTH_PRO_FEEDS:v1"

  public init(client: APIClient, defaults: UserDefaults = .standard) {
    self.client = client
    self.defaults = defaults
  }

  private struct TokenResponse: Decodable { var accessToken: String; var expiresAt: String? }
  private struct DirectoryResponse: Decodable { var feeds: [String: Int] }
  private struct StoredDirectory: Codable { var feeds: [String: Int]; var expiresAtMs: Double }

  public func accessToken() async -> PythTokenResult {
    if let cachedToken, cachedToken.expiresAt.timeIntervalSinceNow > Self.tokenReuseMargin { return .token(cachedToken) }
    do {
      let (data, _) = try await client.data(for: .init(method: "POST", path: "/api/realtime/pyth-token", timeout: 10, retries: 0))
      let response = try JSONDecoder().decode(TokenResponse.self, from: data)
      // Pyth caps the lifetime at 15 minutes; assume a conservative 10 when the expiry is unreadable.
      let expiresAt = response.expiresAt.flatMap(Self.parseExpiry) ?? Date().addingTimeInterval(10 * 60)
      let token = PythAccessToken(accessToken: response.accessToken, expiresAt: expiresAt)
      cachedToken = token
      return .token(token)
    } catch let error as APIError {
      switch error {
      case .unauthorized, .status(_, 503, _): return .unavailable
      default: return .failed
      }
    } catch {
      return .failed
    }
  }

  public func invalidateAccessToken() { cachedToken = nil }

  public func feedDirectory() async -> [String: Int]? {
    if let directory, directory.expiresAt > Date() { return directory.feeds }
    if directory == nil, let data = defaults.data(forKey: Self.directoryDefaultsKey),
       let stored = try? JSONDecoder().decode(StoredDirectory.self, from: data),
       stored.expiresAtMs > Date().timeIntervalSince1970 * 1000 {
      directory = (stored.feeds, Date(timeIntervalSince1970: stored.expiresAtMs / 1000))
      return stored.feeds
    }
    do {
      let response: DirectoryResponse = try await client.get("/api/realtime/pyth-feeds", timeout: 10)
      let expiresAt = Date().addingTimeInterval(Self.directoryTTL)
      directory = (response.feeds, expiresAt)
      if let data = try? JSONEncoder().encode(StoredDirectory(feeds: response.feeds, expiresAtMs: expiresAt.timeIntervalSince1970 * 1000)) {
        defaults.set(data, forKey: Self.directoryDefaultsKey)
      }
      return response.feeds
    } catch {
      // An expired copy beats no prices at all while the refresh fails.
      return directory?.feeds
    }
  }

  /// RFC 3339 with up to nanosecond fractions (`2026-11-26T02:10:46.662542870Z`), which
  /// `ISO8601DateFormatter` does not accept: the fraction is dropped before parsing.
  static func parseExpiry(_ value: String) -> Date? {
    let withoutFraction = value.replacingOccurrences(of: #"\.\d+"#, with: "", options: .regularExpression)
    return ISO8601DateFormatter().date(from: withoutFraction)
  }
}

/// One Pyth Pro websocket for the whole app, multiplexing every live price on screen.
///
/// Callers declare the feeds they want with `setFeeds`; the stream opens the socket on the first
/// feed, keeps its subscriptions in step, reconnects with jittered backoff across Pyth's three
/// hosts, and reopens with a fresh token shortly before the current one expires. Each feed is its
/// own subscription (subscription id = feed id), so adding or dropping one never disturbs the rest.
public actor PythProStream {
  /// Every tick for a currently wanted feed. Single consumer.
  public nonisolated let ticks: AsyncStream<PythPro.Tick>
  private let continuation: AsyncStream<PythPro.Tick>.Continuation

  private let source: any PythProSource
  private let session: URLSession
  private let hosts: [URL]

  private var desired: Set<Int> = []
  private var subscribed: Set<Int> = []
  private var lastRevision = 0
  private var socket: URLSessionWebSocketTask?
  private var loop: Task<Void, Never>?
  private var loopId = 0
  private var linger: Task<Void, Never>?
  private var isSuspended = false
  private var hostIndex = 0

  /// Keep the socket this long after the last feed is dropped, so moving between screens does not reconnect.
  static let idleLinger: Duration = .seconds(20)
  /// Reopen with a fresh token this long before the current one expires.
  static let tokenRefreshMargin: TimeInterval = 60
  static let unavailableRetry: Duration = .seconds(60)

  public init(source: any PythProSource, session: URLSession = .shared, hosts: [URL] = PythPro.streamHosts) {
    self.source = source
    self.session = session
    self.hosts = hosts
    (ticks, continuation) = AsyncStream.makeStream(of: PythPro.Tick.self, bufferingPolicy: .bufferingNewest(1024))
  }

  /// Declares the full set of wanted feeds. `revision` orders calls made from unstructured tasks:
  /// an older set never replaces a newer one.
  public func setFeeds(_ feeds: Set<Int>, revision: Int) {
    guard revision > lastRevision else { return }
    lastRevision = revision
    desired = feeds
    linger?.cancel()
    linger = nil
    syncSubscriptions()
    if feeds.isEmpty {
      guard loop != nil else { return }
      linger = Task { [weak self] in
        try? await Task.sleep(for: Self.idleLinger)
        guard !Task.isCancelled else { return }
        await self?.closeIfIdle()
      }
    } else {
      startLoopIfNeeded()
    }
  }

  /// Closes the socket and stops reconnecting until `resume` (app in the background).
  public func suspend() {
    isSuspended = true
    stop()
  }

  public func resume() {
    isSuspended = false
    startLoopIfNeeded()
  }

  private func closeIfIdle() {
    if desired.isEmpty { stop() }
  }

  private func stop() {
    linger?.cancel()
    linger = nil
    loop?.cancel()
    loop = nil
    socket?.cancel(with: .goingAway, reason: nil)
    socket = nil
    subscribed = []
  }

  private func startLoopIfNeeded() {
    guard loop == nil, !isSuspended, !desired.isEmpty else { return }
    loopId += 1
    let id = loopId
    loop = Task { [weak self] in await self?.run(id: id) }
  }

  /// Brings the open socket's subscriptions in line with `desired`. Sends made before the
  /// handshake completes are queued by URLSession.
  private func syncSubscriptions() {
    guard let socket else { return }
    for feedId in subscribed.subtracting(desired) {
      socket.send(.string(PythPro.unsubscribeMessage(subscriptionId: feedId))) { _ in }
    }
    for feedId in desired.subtracting(subscribed) {
      socket.send(.string(PythPro.subscribeMessage(subscriptionId: feedId, feedIds: [feedId]))) { _ in }
    }
    subscribed = desired
  }

  private var shouldRun: Bool { !Task.isCancelled && !desired.isEmpty && !isSuspended }

  private func run(id: Int) async {
    var backoff: Duration = .seconds(1)
    while shouldRun {
      let token: PythAccessToken
      switch await source.accessToken() {
      case .token(let minted): token = minted
      case .unavailable:
        try? await Task.sleep(for: Self.unavailableRetry)
        continue
      case .failed:
        try? await Task.sleep(for: backoff * Double.random(in: 0.7...1.3))
        backoff = min(backoff * 2, .seconds(30))
        continue
      }
      guard shouldRun else { break }

      let task = session.webSocketTask(with: hosts[hostIndex % hosts.count], protocols: [PythPro.authSubprotocol, token.accessToken])
      socket = task
      subscribed = []
      task.resume()
      syncSubscriptions()

      let refreshAt = token.expiresAt.addingTimeInterval(-Self.tokenRefreshMargin)
      var receivedAny = false
      var isRefreshing = false
      do {
        while !Task.isCancelled {
          let message = try await task.receive()
          guard socket === task else { break }
          receivedAny = true
          backoff = .seconds(1)
          if case .string(let text) = message {
            for tick in PythPro.ticks(inMessage: text) where desired.contains(tick.feedId) { continuation.yield(tick) }
          }
          if Date() >= refreshAt { isRefreshing = true; break }
        }
      } catch {}

      task.cancel(with: .goingAway, reason: nil)
      if socket === task {
        socket = nil
        subscribed = []
      }
      guard shouldRun else { break }
      // The cached token is already inside its reuse margin, so the next pass mints a new one.
      if isRefreshing { continue }
      // A close before any message usually means the token was refused: mint anew next time.
      if !receivedAny { await source.invalidateAccessToken() }
      hostIndex += 1
      try? await Task.sleep(for: backoff * Double.random(in: 0.7...1.3))
      backoff = min(backoff * 2, .seconds(30))
    }
    if loopId == id { loop = nil }
  }
}
