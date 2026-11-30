import AggrAPI
import AggrCore
import SwiftUI
import UIKit

/// One watchlist as its own page, pushed from the Compare tab: its tokens charted together over a
/// chosen range, and its token table (holdings, sorting, selection). The same section the
/// Watchlists tab shows for its selected watchlist.
struct WatchlistPageView: View {
  let groupId: String
  /// The tab whose stack this page is pushed onto.
  var tab: AppTab = .compare
  @Environment(AppEnvironment.self) private var env
  @Environment(\.dismiss) private var dismiss
  @State private var confirmingDelete = false

  var body: some View {
    let data = env.watchlistData
    let group = data.groups.first { $0.id == groupId }
    ScrollView {
      if let group {
        WatchlistDetailSection(group: group, pageTab: tab)
          .padding(.top, 12).padding(.bottom, 24)
      }
    }
    // Same header as the tab's root: a round control, then the name large on the leading side.
    // Here the control is the watchlist's own icon on its colour, and it goes back.
    .navigationTitle("")
    .navigationBarBackButtonHidden(true)
    .modifier(SelectionNavigationModifier(tab: tab, title: group?.name ?? ""))
    .toolbar {
      if let group, !env.selection.isActive {
        ToolbarItem(placement: .topBarLeading) { WatchlistBackButton(group: group) { dismiss() } }
          .sharedBackgroundVisibility(.hidden)
        ToolbarItemGroup(placement: .topBarTrailing) {
          Button { env.router.sheet = .coinSearch(targetGroupId: group.id) } label: { Label("Add token", image: "ActionAddToken") }
          Menu {
            Button { env.router.sheet = .editGroup(group) } label: { Label("Edit watchlist", systemImage: "pencil.tip.crop.circle") }
            if !group.isDefault {
              Button(role: .destructive) { confirmingDelete = true } label: { Label("Delete watchlist", systemImage: "trash.fill") }
            }
          } label: {
            Label("Watchlist actions", systemImage: "ellipsis")
          }
        }
      }
    }
    .alert("Delete \"\(group?.name ?? "")\"?", isPresented: $confirmingDelete, presenting: group) { group in
      Button("Cancel", role: .cancel) {}
      Button("Delete watchlist", role: .destructive) {
        Task {
          do { try await data.deleteGroup(group); env.toasts.success("Watchlist deleted") }
          catch { env.toasts.error("Failed to delete watchlist", error.localizedDescription) }
        }
      }
    } message: { _ in Text("Tokens in this watchlist will be removed from it.") }
    // The watchlist went away (deleted here or elsewhere): there is nothing left to show.
    .onChange(of: group == nil) { _, missing in
      if missing && data.hasLoadedBootstrap { dismiss() }
    }
    .accessibilityIdentifier("watchlist-page-\(groupId)")
    .background(EdgeSwipeBack())
  }
}

/// Hiding the system back button also switches off the swipe-from-the-edge back gesture. This
/// switches it back on for the page it is attached to, and hands the gesture back on leaving.
private struct EdgeSwipeBack: UIViewControllerRepresentable {
  func makeUIViewController(context: Context) -> Controller { Controller() }
  func updateUIViewController(_ controller: Controller, context: Context) {}

  final class Controller: UIViewController, UIGestureRecognizerDelegate {
    private weak var recognizer: UIGestureRecognizer?
    private weak var previousDelegate: (any UIGestureRecognizerDelegate)?

    override func viewDidAppear(_ animated: Bool) {
      super.viewDidAppear(animated)
      guard let pop = navigationController?.interactivePopGestureRecognizer, pop.delegate !== self else { return }
      recognizer = pop
      previousDelegate = pop.delegate
      pop.delegate = self
      pop.isEnabled = true
    }

    override func viewWillDisappear(_ animated: Bool) {
      super.viewWillDisappear(animated)
      if let recognizer, recognizer.delegate === self { recognizer.delegate = previousDelegate }
    }

    /// Only when there is a page to go back to: the gesture on a root page would hang the stack.
    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
      (navigationController?.viewControllers.count ?? 0) > 1
    }
  }
}

/// The watchlist's icon on its theme colour, as a round bar button that returns to the list.
/// Built like `SettingsProfileButton`, which sits in the same spot on the root page: a circular
/// fill clipped to the hit target, under the interactive glass.
private struct WatchlistBackButton: View {
  let group: WatchlistGroup
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      ZStack {
        Circle().fill(Color(oklch: ColorThemes.resolve(group.color).background))
        WatchlistGroupIconView(icon: group.icon, size: 20)
          .foregroundStyle(.white.opacity(0.9))
      }
      .frame(width: Theme.hitTarget, height: Theme.hitTarget)
      .clipShape(Circle())
    }
    .buttonStyle(.plain)
    .glassEffect(.regular.interactive(), in: .circle)
    .accessibilityLabel("Back to watchlists")
    .accessibilityIdentifier("watchlist-page-back")
  }
}

#if DEBUG
#Preview("Watchlist page") {
  PreviewHost(tab: .compare) { _ in
    NavigationStack { WatchlistPageView(groupId: PreviewFixtures.group.id) }
  }
}
#endif
