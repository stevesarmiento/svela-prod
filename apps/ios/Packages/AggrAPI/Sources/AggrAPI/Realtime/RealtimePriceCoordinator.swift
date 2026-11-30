import AggrCore
import Foundation
import Observation

/// Live prices for the whole app: port of the web's `use-realtime-quote.ts`, `use-live-prices.ts`
/// and `live-spot-store.ts` on top of one Pyth Pro websocket.
///
/// Two kinds of demand feed the same stream:
/// - a token page calls `subscribe(coingeckoId:symbol:referencePriceUsd:)`, which adds the Convex
///   warm start and the 20s last-known persistence;
/// - every list screen declares its visible coins with `setLiveRows(_:scope:)`.
///
/// Each coin's state lives in its own observable box, so a view reading `livePrice(_:)` for one
/// coin re-renders only when that coin's price changes, never when another one ticks.
@MainActor
@Observable
public final class RealtimePriceCoordinator {
  public struct LiveSpot: Sendable, Hashable {
    public enum Source: String, Sendable { case pyth, lastKnown }
    public var priceUsd: Double
    public var updatedAtMs: Double
    public var source: Source
    public init(priceUsd: Double, updatedAtMs: Double, source: Source) {
      self.priceUsd = priceUsd; self.updatedAtMs = updatedAtMs; self.source = source
    }
  }

  public typealias LiveRow = PythPro.LiveRow

  @Observable
  final class CoinState {
    var spot: LiveSpot?
    var status: RealtimeQuoteStatus = .disabled
    /// The price while it is ticking, nil otherwise. Changes only when the value does.
    var livePriceUsd: Double?
  }

  /// Bulk snapshots (not observable; per-coin reads go through `spot(_:)` / `status(_:)`).
  public var spotByCoin: [String: LiveSpot] { states.compactMapValues(\.spot) }
  public var statusByCoin: [String: RealtimeQuoteStatus] { states.compactMapValues { $0.status == .disabled ? nil : $0.status } }

  static let persistIntervalMs: Double = 20_000
  /// A coin with no accepted tick for this long is no longer live.
  static let realtimeStaleMs: Double = 7_500
  static let sweepInterval: Duration = .seconds(2)
  static let directoryRetry: Duration = .seconds(30)
  /// Coins past this many keep their snapshot price; token pages first, then screens in the order declared.
  static let maxLiveCoins = 150

  private let stream: PythProStream
  private let source: any PythProSource
  private let lastKnown: LastKnownPriceRepository
  private let convex: ConvexService
  @ObservationIgnored private var states: [String: CoinState] = [:]
  /// Token-page subscriptions: the only coins that warm-start and persist.
  @ObservationIgnored private var tokenRows: [String: LiveRow] = [:]
  @ObservationIgnored private var warmTasks: [String: Task<Void, Never>] = [:]
  @ObservationIgnored private var scopes: [String: [LiveRow]] = [:]
  @ObservationIgnored private var scopeOrder: [String] = []
  @ObservationIgnored private var coinsByFeed: [Int: [String]] = [:]
  @ObservationIgnored private var referenceByCoin: [String: Double] = [:]
  @ObservationIgnored private var directory: [String: Int]?
  @ObservationIgnored private var directoryTask: Task<Void, Never>?
  @ObservationIgnored private var feedsRevision = 0
  @ObservationIgnored private var lastTickAtMs: [String: Double] = [:]
  @ObservationIgnored private var lastPersistAtMs: [String: Double] = [:]
  @ObservationIgnored private var sweepTask: Task<Void, Never>?
  @ObservationIgnored private var consumeTask: Task<Void, Never>?
  @ObservationIgnored private var isSuspended = false
  @ObservationIgnored private var sessionId: String

  public init(source: any PythProSource, convex: ConvexService, stream: PythProStream? = nil) {
    self.source = source
    self.stream = stream ?? PythProStream(source: source)
    self.convex = convex
    self.lastKnown = LastKnownPriceRepository(convex: convex)
    #if DEBUG
    if convex.isPreview { sessionId = "preview"; return }
    #endif
    let key = "SVELA_REALTIME_PRICE_SESSION_ID"
    if let existing = UserDefaults.standard.string(forKey: key), existing.count > 8 {
      sessionId = existing
    } else {
      let next = UUID().uuidString
      UserDefaults.standard.set(next, forKey: key)
      sessionId = next
    }
    let ticks = self.stream.ticks
    consumeTask = Task { [weak self] in
      for await tick in ticks { self?.handle(tick) }
    }
  }

  // MARK: Reads

  public func spot(_ coinId: String) -> LiveSpot? { state(coinId).spot }
  public func status(_ coinId: String) -> RealtimeQuoteStatus { state(coinId).status }
  /// The coin's price while it is ticking; nil means "show the snapshot price".
  public func livePrice(_ coinId: String) -> Double? { state(coinId).livePriceUsd }

  /// What a row should show: the ticking price with the snapshot's change carried forward to it,
  /// or the snapshot untouched while the coin is not live. Works for any interval's change.
  public struct LiveReadout: Sendable, Equatable {
    public var priceUsd: Double?
    public var changePct: Double?
    public var isLive: Bool
    public init(priceUsd: Double?, changePct: Double?, isLive: Bool) {
      self.priceUsd = priceUsd; self.changePct = changePct; self.isLive = isLive
    }
  }

  public func liveReadout(coinId: String, snapshotPriceUsd: Double?, snapshotChangePct: Double?) -> LiveReadout {
    guard let live = livePrice(coinId) else {
      return LiveReadout(priceUsd: snapshotPriceUsd, changePct: snapshotChangePct, isLive: false)
    }
    let adjusted = PythPro.liveAdjustedChange(snapshotPriceUsd: snapshotPriceUsd, snapshotChangePct: snapshotChangePct, livePriceUsd: live)
    return LiveReadout(priceUsd: live, changePct: adjusted?.changePct ?? snapshotChangePct, isLive: true)
  }

  private func state(_ coinId: String) -> CoinState {
    if let existing = states[coinId] { return existing }
    let created = CoinState()
    states[coinId] = created
    return created
  }

  private func setSpot(_ coinId: String, _ next: LiveSpot?) {
    let box = state(coinId)
    if box.spot != next { box.spot = next }
  }

  private func setStatus(_ coinId: String, _ next: RealtimeQuoteStatus) {
    let box = state(coinId)
    if box.status != next { box.status = next }
  }

  private func setLivePrice(_ coinId: String, _ next: Double?) {
    let box = state(coinId)
    if box.livePriceUsd != next { box.livePriceUsd = next }
  }

  private var isDisabled: Bool {
    #if DEBUG
    if convex.isPreview { return true }
    #endif
    return false
  }

  #if DEBUG
  /// Perf harness only: a synthetic tick, bypassing the socket.
  public func perfInject(coinId: String, priceUsd: Double) {
    let now = Date().timeIntervalSince1970 * 1000
    setSpot(coinId, LiveSpot(priceUsd: priceUsd, updatedAtMs: now, source: .pyth))
    setLivePrice(coinId, priceUsd)
    setStatus(coinId, .realtime)
  }
  #endif

  // MARK: Demand

  /// Starts warm-start + stream + persistence for a token page's coin. Call again whenever the
  /// symbol or quote changes: an established stream is updated in place, never torn down.
  public func subscribe(coingeckoId: String, symbol: String?, referencePriceUsd: Double?) {
    guard !isDisabled else { return }
    let id = coingeckoId.trimmingCharacters(in: .whitespaces)
    guard !id.isEmpty else { return }
    let row = LiveRow(coinId: id, symbol: symbol, referencePriceUsd: referencePriceUsd)
    let isNew = tokenRows[id] == nil
    guard isNew || tokenRows[id] != row else { return }
    tokenRows[id] = row
    if isNew {
      if status(id) == .disabled { setStatus(id, .fallback) }
      startWarmStart(coinId: id)
    }
    rebuild()
  }

  public func unsubscribe(coingeckoId: String) {
    guard tokenRows.removeValue(forKey: coingeckoId) != nil else { return }
    warmTasks.removeValue(forKey: coingeckoId)?.cancel()
    lastPersistAtMs[coingeckoId] = nil
    rebuild()
  }

  /// Declares the coins one screen is showing, replacing its previous set. Pass them in display order.
  public func setLiveRows(_ rows: [LiveRow], scope: String) {
    guard !isDisabled else { return }
    if rows.isEmpty { clearLiveRows(scope: scope); return }
    guard scopes[scope] != rows else { return }
    if scopes[scope] == nil { scopeOrder.append(scope) }
    scopes[scope] = rows
    rebuild()
  }

  public func clearLiveRows(scope: String) {
    guard scopes.removeValue(forKey: scope) != nil else { return }
    scopeOrder.removeAll { $0 == scope }
    rebuild()
  }

  /// App moved to the background: give the socket back, keep what every screen asked for.
  public func suspend() {
    guard !isDisabled, !isSuspended else { return }
    isSuspended = true
    markNothingLive()
    Task { [stream] in await stream.suspend() }
  }

  public func resume() {
    guard !isDisabled, isSuspended else { return }
    isSuspended = false
    Task { [stream] in await stream.resume() }
    rebuild()
  }

  /// Sign-out / user switch: forget every demand and every price.
  public func stopAll() {
    for task in warmTasks.values { task.cancel() }
    warmTasks = [:]
    tokenRows = [:]
    scopes = [:]
    scopeOrder = []
    lastPersistAtMs = [:]
    directoryTask?.cancel()
    directoryTask = nil
    markNothingLive()
    for box in states.values {
      if box.spot != nil { box.spot = nil }
      if box.status != .disabled { box.status = .disabled }
    }
    rebuild()
  }

  private func markNothingLive() {
    lastTickAtMs = [:]
    sweepTask?.cancel()
    sweepTask = nil
    for box in states.values {
      if box.livePriceUsd != nil { box.livePriceUsd = nil }
      if box.status == .realtime { box.status = .fallback }
    }
  }

  // MARK: Feed set

  /// Recomputes which feeds the socket should carry from everything currently asked for:
  /// token pages first, then screens in the order they declared themselves.
  private func rebuild() {
    let rows = tokenRows.values.sorted { $0.coinId < $1.coinId } + scopeOrder.flatMap { scopes[$0] ?? [] }
    var plan = PythPro.LivePlan()
    if !rows.isEmpty {
      if let directory {
        plan = PythPro.livePlan(rows: rows, directory: directory, maxCoins: Self.maxLiveCoins)
      } else {
        loadDirectoryIfNeeded()
      }
    }
    referenceByCoin = plan.referenceByCoin
    let next = plan.coinsByFeed

    // Coins nobody streams any more go back to their snapshot price.
    let stillStreamed = Set(next.values.joined())
    for coinId in lastTickAtMs.keys where !stillStreamed.contains(coinId) {
      lastTickAtMs[coinId] = nil
      setLivePrice(coinId, nil)
      if status(coinId) == .realtime { setStatus(coinId, .fallback) }
    }

    guard next != coinsByFeed else { return }
    let feedsChanged = Set(next.keys) != Set(coinsByFeed.keys)
    coinsByFeed = next
    guard feedsChanged else { return }
    feedsRevision += 1
    let feeds = Set(next.keys)
    let revision = feedsRevision
    Task { [stream] in await stream.setFeeds(feeds, revision: revision) }
  }

  private func loadDirectoryIfNeeded() {
    guard directoryTask == nil else { return }
    directoryTask = Task { [weak self, source] in
      while !Task.isCancelled {
        if let loaded = await source.feedDirectory() {
          guard !Task.isCancelled, let self else { return }
          self.directory = loaded
          self.directoryTask = nil
          self.rebuild()
          return
        }
        try? await Task.sleep(for: Self.directoryRetry)
      }
    }
  }

  // MARK: Ticks

  private func handle(_ tick: PythPro.Tick) {
    guard !isSuspended, let coins = coinsByFeed[tick.feedId] else { return }
    let now = Date().timeIntervalSince1970 * 1000
    for coinId in coins {
      // Not this coin's price (or no quote to judge it by yet): show nothing, persist nothing.
      guard PythPro.isPlausibleLivePrice(tick.priceUsd, reference: referenceByCoin[coinId]) else { continue }
      lastTickAtMs[coinId] = now
      setSpot(coinId, LiveSpot(priceUsd: tick.priceUsd, updatedAtMs: tick.publishTimeMs ?? now, source: .pyth))
      setLivePrice(coinId, tick.priceUsd)
      setStatus(coinId, .realtime)

      guard tokenRows[coinId] != nil else { continue }
      // The warm-start subscription would otherwise echo our own upserts back for the page lifetime.
      warmTasks.removeValue(forKey: coinId)?.cancel()
      if now - (lastPersistAtMs[coinId] ?? 0) >= Self.persistIntervalMs, convex.authStatus == .authenticated {
        lastPersistAtMs[coinId] = now
        let sid = sessionId
        Task { [lastKnown] in
          _ = try? await lastKnown.upsert(coingeckoId: coinId, sessionId: sid, priceUsd: tick.priceUsd, publishTimeMs: tick.publishTimeMs, confidence: nil)
        }
      }
    }
    startSweepIfNeeded()
  }

  /// One timer for every coin: anything without an accepted tick for `realtimeStaleMs` stops
  /// being live, so readers never have to look at a clock.
  private func startSweepIfNeeded() {
    guard sweepTask == nil, !lastTickAtMs.isEmpty else { return }
    sweepTask = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: Self.sweepInterval)
        guard !Task.isCancelled, let self else { return }
        let now = Date().timeIntervalSince1970 * 1000
        for (coinId, lastAt) in self.lastTickAtMs where now - lastAt > Self.realtimeStaleMs {
          self.lastTickAtMs[coinId] = nil
          self.setLivePrice(coinId, nil)
          if self.status(coinId) == .realtime { self.setStatus(coinId, .fallback) }
        }
        if self.lastTickAtMs.isEmpty {
          self.sweepTask = nil
          return
        }
      }
    }
  }

  // MARK: Warm start

  /// Seeds a token page from Convex last-known (unauthenticated query) until the first live tick.
  private func startWarmStart(coinId: String) {
    warmTasks[coinId]?.cancel()
    warmTasks[coinId] = Task { [weak self, lastKnown] in
      do {
        for try await row in lastKnown.latest(coingeckoId: coinId) {
          guard !Task.isCancelled, let self, self.tokenRows[coinId] != nil else { return }
          guard let row, row.priceUsd.isFinite, row.priceUsd > 0 else { continue }
          if self.status(coinId) != .realtime {
            self.setSpot(coinId, LiveSpot(priceUsd: row.priceUsd, updatedAtMs: min(row.publishTime ?? row.updatedAt, row.updatedAt), source: .lastKnown))
            self.setStatus(coinId, .lastKnown)
          }
        }
      } catch {}
    }
  }
}
