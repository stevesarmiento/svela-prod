import AggrCore
import Foundation
import Observation
import SwiftUI

/// Port of `hooks/use-watchlist-selection.ts` + bottom-nav selection mode. One store per app; the hosting
/// screen registers its selectable ids and (optionally) a bulk-remove handler.
@Observable
final class SelectionStore {
  static let maxAnalyzeTokens = 5

  struct BulkRemoveError: Error { let removedCount: Int; let failedCount: Int }

  /// For search lists, where a selection is added to or removed from the target watchlist.
  struct WatchlistAction {
    enum Kind { case add, remove }
    let watchlistName: String
    /// Remove when every selected token is already in the watchlist; add (the missing ones) otherwise.
    let kind: (_ ids: [String]) -> Kind
    let perform: (_ ids: [String], _ kind: Kind) async throws -> Void
  }

  private(set) var selected: Set<String> = [] {
    didSet {
      selectionSnapshot = selected
      for id in oldValue.symmetricDifference(selected) {
        rowStates[id]?.isSelected = selected.contains(id)
      }
      let active = !selected.isEmpty
      if isActive != active { isActive = active }
    }
  }
  @Observable fileprivate final class RowState {
    var isSelected: Bool
    init(isSelected: Bool) { self.isSelected = isSelected }
  }
  // Each row observes its own flag; looking it up must not subscribe to the
  // entire selection set (including on the first render of a lazy row).
  @ObservationIgnored private var rowStates: [String: RowState] = [:]
  @ObservationIgnored private var selectionSnapshot: Set<String> = []
  private(set) var selectableIds: [String] = []
  private(set) var isRemoving = false
  /// nil for read-only tables (screener) → the dock hides Remove.
  var onRemove: ((_ ids: [String]) async throws -> Void)?
  var onAnalyze: ((_ ids: [String]) -> Void)?
  /// Set for search lists, which offer this in place of Analyze.
  var watchlistAction: WatchlistAction?
  /// Owner token so a screen leaving can release the selection without clobbering another's.
  private(set) var ownerId: String?

  var openRowID: String?
  var analysisCoinIds: [String] { Array(Set(selected.map { String($0.split(separator: "|").last ?? "") })).sorted() }
  var canAnalyze: Bool { !analysisCoinIds.isEmpty && analysisCoinIds.count <= Self.maxAnalyzeTokens && !isRemoving }

  private(set) var isActive = false
  var canRemove: Bool { onRemove != nil }
  var totalCount: Int { selectableIds.count }
  var allSelected: Bool { !selectableIds.isEmpty && selected.count == selectableIds.count }

  func register(owner: String, selectableIds: [String], onRemove: ((_ ids: [String]) async throws -> Void)?,
                onAnalyze: ((_ ids: [String]) -> Void)?, watchlistAction: WatchlistAction? = nil) {
    if ownerId != owner { clear() }
    ownerId = owner
    self.selectableIds = selectableIds
    self.onRemove = onRemove
    self.onAnalyze = onAnalyze
    self.watchlistAction = watchlistAction
    // A loaded empty list must not leave stale actions enabled.
    let remaining = selected.intersection(selectableIds)
    if remaining != selected { selected = remaining }
  }

  func release(owner: String) {
    guard ownerId == owner else { return }
    clear(); selectableIds = []; onRemove = nil; onAnalyze = nil; watchlistAction = nil; ownerId = nil
  }

  /// What the watchlist segment would do with the current selection.
  var watchlistActionKind: WatchlistAction.Kind? {
    guard let watchlistAction, !selected.isEmpty else { return nil }
    return watchlistAction.kind(Array(selected))
  }

  func toggle(_ id: String) {
    guard selectableIds.contains(id), !isRemoving else { return }
    if openRowID != nil { openRowID = nil }
    if selected.contains(id) { selected.remove(id) } else { selected.insert(id) }
  }
  func isSelected(_ id: String) -> Bool {
    let state: RowState
    if let existing = rowStates[id] { state = existing }
    else {
      state = RowState(isSelected: selectionSnapshot.contains(id))
      rowStates[id] = state
    }
    return state.isSelected
  }
  func selectAll(_ on: Bool) {
    guard !isRemoving else { return }
    if openRowID != nil { openRowID = nil }
    let next = on ? Set(selectableIds) : []
    if next != selected { selected = next }
  }
  func clear() {
    if !selected.isEmpty { selected = [] }
    if openRowID != nil { openRowID = nil }
  }
  func reset() {
    clear(); selectableIds = []; onRemove = nil; onAnalyze = nil; watchlistAction = nil; ownerId = nil
    isRemoving = false
  }

  /// Adds the selection to the target watchlist, or removes it, per `watchlistActionKind`.
  func performWatchlistAction(toasts: ToastCenter) async {
    guard let watchlistAction, let kind = watchlistActionKind, !isRemoving else { return }
    let ids = Array(selected)
    let owner = ownerId
    isRemoving = true
    defer { isRemoving = false }
    do {
      try await watchlistAction.perform(ids, kind)
      if ownerId == owner { clear() }
      let count = "\(ids.count) \(ids.count == 1 ? "token" : "tokens")"
      switch kind {
      case .add: toasts.success("Added \(count) to \(watchlistAction.watchlistName)")
      case .remove: toasts.success("Removed \(count) from \(watchlistAction.watchlistName)")
      }
    } catch {
      toasts.error("Could not update watchlist", error.localizedDescription)
    }
  }

  /// `handleRemoveSelected` with the partial-success toast copy.
  func removeSelected(toasts: ToastCenter) async {
    guard let onRemove, !selected.isEmpty, !isRemoving else { return }
    let ids = Array(selected)
    let owner = ownerId
    isRemoving = true
    defer { isRemoving = false }
    do {
      try await onRemove(ids)
      if ownerId == owner { clear() }
      toasts.success("Removed \(ids.count) \(ids.count == 1 ? "coin" : "coins") from watchlist")
    } catch let e as BulkRemoveError where e.removedCount > 0 {
      toasts.error("Removed \(e.removedCount), failed \(e.failedCount)", "Some coins could not be removed — try again.")
    } catch {
      toasts.error("Error", "Failed to remove selected coins")
    }
  }
}

/// For the buttons inside a `SelectableRow`. It draws nothing of its own: the card shows the
/// press, and the row sets its own opacity while selecting. A `.plain` button would dim its
/// label whenever selection mode disables the row's controls, selected rows included.
struct TokenRowButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
  }
}

/// Shared card wrapper for watchlist, comparison, and screener tokens.
struct SelectableRow<Content: View>: View {
  let id: String
  var removalTitle = "Remove token?"
  var onRemove: (() async throws -> Void)? = nil
  var onBookmark: (() async -> Void)? = nil
  var isBookmarked = false
  var backgroundColor: Color? = nil
  /// False for plain lists (search): no swipe, long press or tap selects the row.
  var canSelect = true
  /// Bare at rest: no card surface and no side padding, so the row's content lines up with the
  /// headers around it. The card comes back while selecting, swiping, or confirming a star.
  var bareWhenIdle = false
  @ViewBuilder var content: () -> Content
  @Environment(AppEnvironment.self) private var env
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var isRemoving = false
  /// The star / unstar confirmation playing on this row (badge on the logo, shine, tint).
  @State private var favoriteFeedback: TokenFavoriteFeedback?

  /// The right swipe stars a token that can be added to the watchlist, and unstars otherwise.
  private var favoriteAction: TokenFavoriteAction { onBookmark != nil && !isBookmarked ? .star : .unstar }

  var body: some View {
    @Bindable var selection = env.selection
    TokenSwipeCard(
      id: id, openRowID: $selection.openRowID,
      isSelected: selection.isSelected(id), inSelectionMode: canSelect && selection.isActive,
      canSelect: canSelect,
      onToggleSelection: { selection.toggle(id) }, deleteTitle: removalTitle,
      deleteAccessibilityLabel: favoriteAction == .star ? "Add to watchlist" : "Remove from watchlist",
      favoriteAction: favoriteAction,
      requiresDeleteConfirmation: onBookmark == nil || isBookmarked,
      onDelete: onBookmark.map { bookmark in {
        guard !isRemoving else { return }
        isRemoving = true
        Task {
          defer { isRemoving = false }
          await bookmark()
        }
      } } ?? onRemove.map { remove in {
        guard !isRemoving else { return }
        isRemoving = true
        Task {
          defer { isRemoving = false }
          do { try await remove(); env.toasts.success("Removed from watchlist") }
          catch { env.toasts.error("Could not remove token", error.localizedDescription) }
        }
      } }
    ) {
      HStack(spacing: 10) {
        content()
          .environment(\.tokenFavoriteFeedback, favoriteFeedback)
          .environment(\.tokenRowIsSelecting, canSelect && selection.isActive)
          // While selecting, the chosen rows stay at full strength and the rest step back.
          .opacity(canSelect && selection.isActive && !selection.isSelected(id) ? 0.45 : 1)
        if canSelect && selection.isActive {
          Image(systemName: selection.isSelected(id) ? "checkmark.circle.fill" : "circle.dashed")
            .font(.title3).foregroundStyle(selection.isSelected(id) ? Color.accentColor : .secondary)
            .opacity(selection.isSelected(id) ? 1 : 0.5)
            .contentTransition(reduceMotion ? .opacity : .symbolEffect(.replace.offUp.byLayer))
            .transition(SelectionMotion.disclose(anchor: .trailing, edge: .trailing, reduceMotion: reduceMotion))
            .accessibilityHidden(true)
        }
      }
      .modifier(SelectableRowCard(
        // Bare rows become cards while selecting, swiping, or confirming a star.
        showsCard: !bareWhenIdle || (canSelect && selection.isActive) || favoriteFeedback != nil,
        fill: backgroundColor ?? (selection.isSelected(id) ? Theme.elevated : Theme.surface),
        wash: (favoriteFeedback?.action.color ?? .clear).opacity(favoriteFeedback?.action == .star ? 0.10 : 0.14)))
      .animation(Motion.animation(Motion.ui, reduceMotion: reduceMotion), value: selection.isActive)
      .animation(Motion.animation(Motion.ui, reduceMotion: reduceMotion), value: selection.isSelected(id))
      .onLongPressGesture {
        guard canSelect else { return }
        withAnimation(Motion.animation(Motion.ui, reduceMotion: reduceMotion)) { selection.toggle(id) }
      }
    }
    .disabled(isRemoving || selection.isRemoving)
    .onChange(of: isBookmarked) { _, bookmarked in
      withAnimation(reduceMotion ? .easeOut(duration: 0.15) : .spring(duration: 0.24, bounce: 0.18)) {
        favoriteFeedback = TokenFavoriteFeedback(action: bookmarked ? .star : .unstar)
      }
    }
    .onDisappear { favoriteFeedback = nil }
    .task(id: favoriteFeedback?.id) {
      guard let feedback = favoriteFeedback else { return }
      do { try await Task.sleep(for: .milliseconds(900)) } catch { return }
      guard !Task.isCancelled, favoriteFeedback?.id == feedback.id else { return }
      withAnimation(.easeOut(duration: 0.22)) { favoriteFeedback = nil }
    }
  }
}

/// The row's card: side padding, the action wash, and the surface. Reads the swipe state the
/// card wrapper publishes below it, so a bare row turns into a card as soon as it slides.
private struct SelectableRowCard: ViewModifier {
  let showsCard: Bool
  let fill: Color
  let wash: Color
  @Environment(\.tokenRowIsSwiping) private var isSwiping
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func body(content: Content) -> some View {
    let showsCard = showsCard || isSwiping
    content
      // Bare, the content sits where an open watchlist header's content does.
      .padding(.horizontal, showsCard ? 14 : 6)
      .padding(.vertical, 14)
      .frame(maxWidth: .infinity, minHeight: 64, alignment: .leading)
      // The card takes a wash of the action's colour while the confirmation plays.
      .background(wash, in: .rect(cornerRadius: Theme.Radius.md))
      .background(showsCard ? fill : .clear, in: .rect(cornerRadius: Theme.Radius.md))
      .clipShape(.rect(cornerRadius: Theme.Radius.md))
      .contentShape(.rect(cornerRadius: Theme.Radius.md))
      .animation(Motion.animation(Motion.ui, reduceMotion: reduceMotion), value: showsCard)
  }
}

#if DEBUG
import AggrAPI
#Preview("Selectable token cards") {
  PreviewHost { env in
    ScrollView {
      VStack(spacing: 10) {
        ForEach(PreviewFixtures.quotes) { quote in
          SelectableRow(id: quote.id) {
            HStack(spacing: 10) {
              GlassTokenLogo(symbol: quote.symbol, imageURL: quote.image, size: 36)
              Text(LogoOverrides.cleanTokenName(quote.name)).font(.headline)
              Spacer()
            }
          }
        }
      }.padding()
    }
    .onAppear { env.selection.register(owner: "preview", selectableIds: PreviewFixtures.quotes.map(\.id), onRemove: nil, onAnalyze: { _ in }) }
  }
}
#endif
