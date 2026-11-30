import AggrAPI
import CryptoKit
import Foundation

/// The last watchlists and quotes a signed-in user saw, kept on disk so the next launch paints
/// real rows the moment the session is restored instead of waiting for the subscription and the
/// quotes request. It is a picture of the past: live data replaces it as soon as it arrives.
///
/// One file per user in Caches (not backed up, purgeable by the system), removed on sign-out.
nonisolated struct WatchlistSnapshot: Codable, Equatable, Sendable {
  var userId: String
  var bootstrap: WatchlistsPageBootstrap
  var quotes: [String: CoinQuote]

  private static let prefix = "watchlist-snapshot-"

  private static var directory: URL? {
    FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
  }

  /// The user id is hashed: it never appears in a file name.
  static func url(userId: String) -> URL? {
    let digest = SHA256.hash(data: Data(userId.utf8)).prefix(12).map { String(format: "%02x", $0) }.joined()
    return directory?.appendingPathComponent("\(prefix)\(digest).json")
  }

  static func load(userId: String) -> WatchlistSnapshot? {
    guard let url = url(userId: userId), let data = try? Data(contentsOf: url),
          let snapshot = try? JSONDecoder().decode(WatchlistSnapshot.self, from: data),
          snapshot.userId == userId else { return nil }
    return snapshot
  }

  func save() {
    guard let url = Self.url(userId: userId), let data = try? JSONEncoder().encode(self) else { return }
    try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }

  static func removeAll() {
    guard let directory, let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) else { return }
    for file in files where file.lastPathComponent.hasPrefix(prefix) { try? FileManager.default.removeItem(at: file) }
  }
}
