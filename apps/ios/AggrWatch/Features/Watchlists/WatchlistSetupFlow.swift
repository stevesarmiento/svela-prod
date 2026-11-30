import AggrAPI
import AggrCore
import SwiftUI

/// Holds a new watchlist's draft until the final confirmation. Nothing is created while moving
/// between steps.
@MainActor @Observable
final class WatchlistSetupModel {
  enum Step: Int, Equatable, CaseIterable { case name, color, icon, ready }

  private(set) var step: Step = .name
  var name = ""
  // A failed create leaves its message up until the draft changes again.
  var color = ColorThemes.defaultKey { didSet { error = nil } }
  var icon = WatchlistGroupIcons.defaultKey { didSet { error = nil } }
  private(set) var busy = false
  var error: String?
  /// The id Convex returned once the watchlist exists.
  private(set) var createdId: String?

  var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
  var canContinue: Bool { step != .name || !trimmedName.isEmpty }
  var canFinish: Bool { step == .icon && !busy }

  func next() {
    error = nil
    switch step {
    case .name:
      guard !trimmedName.isEmpty else { error = "Choose a name for your watchlist."; return }
      step = .color
    case .color: step = .icon
    default: break
    }
  }

  /// Returns false when Back should close the flow.
  func back() -> Bool {
    guard !busy, createdId == nil else { return false }
    error = nil
    switch step {
    case .name, .ready: return false
    case .color: step = .name
    case .icon: step = .color
    }
    return true
  }

  func finish(using data: WatchlistDataStore) async {
    guard canFinish else { return }
    busy = true
    error = nil
    defer { busy = false }
    do {
      createdId = try await data.createGroup(name: trimmedName, icon: icon, color: color)
      Haptics.success()
      step = .ready
    } catch {
      self.error = "The watchlist couldn’t be created. Check your connection and try again."
    }
  }
}

/// Create a watchlist in steps (name, colour, icon, done) on a full-screen page, after the
/// wallet app's setup flow: a progress bar and glass back control up top, one question per
/// page, the live card preview, and a pinned primary button.
struct WatchlistSetupFlow: View {
  let close: () -> Void
  @Environment(AppEnvironment.self) private var env
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var model = WatchlistSetupModel()
  @FocusState private var nameFocused: Bool
  @State private var showingIcons = false

  /// The zoom anchor of the Watchlists header's create button.
  static let headerSourceID = "watchlist-setup-header"

  /// Stand-ins for the preview card before the watchlist has any tokens.
  static let sampleCoins: [CoinQuote] = [
    CoinQuote(id: "bitcoin", name: "Bitcoin", symbol: "BTC", image: "https://coin-images.coingecko.com/coins/images/1/large/bitcoin.png", marketCapRank: 1, currentPrice: 43250.32, priceChangePercentage24h: 2.47),
    CoinQuote(id: "ethereum", name: "Ethereum", symbol: "ETH", image: "https://coin-images.coingecko.com/coins/images/279/large/ethereum.png", marketCapRank: 2, currentPrice: 2650.85, priceChangePercentage24h: -1.23),
    CoinQuote(id: "solana", name: "Solana", symbol: "SOL", image: "https://coin-images.coingecko.com/coins/images/4128/large/solana.png", marketCapRank: 5, currentPrice: 98.45, priceChangePercentage24h: 4.82),
  ]

  var body: some View {
    VStack(spacing: 0) {
      chrome
      ScrollView {
        VStack(alignment: .leading, spacing: 20) {
          heading
          page
          if let error = model.error {
            Text(error).font(.subheadline).foregroundStyle(Theme.lossRed)
              .accessibilityIdentifier("watchlist-setup-error")
          }
        }
        .padding(.horizontal, 24)
        .padding(.top, 16)
        .padding(.bottom, 24)
        .frame(maxWidth: 600, alignment: .leading)
        .frame(maxWidth: .infinity)
        .id(model.step)
      }
      .scrollDismissesKeyboard(.interactively)
      .scrollIndicators(.hidden)
      footer
        .padding(.horizontal, 24)
        .padding(.vertical, 12)
    }
    .background(Theme.background.ignoresSafeArea())
    .foregroundStyle(Theme.text)
    .fontDesign(.rounded)
    .animation(Motion.animation(Motion.ui, reduceMotion: reduceMotion), value: model.step)
    .onChange(of: model.step) { _, step in nameFocused = step == .name }
    // First-step focus waits for the zoom to land so the keyboard doesn't fight the transition.
    .onAppearAfterTransition { if model.step == .name { nameFocused = true } }
    .sheet(isPresented: $showingIcons) { iconPicker }
  }

  // MARK: Chrome

  private var chrome: some View {
    ZStack {
      SetupProgressBar(step: model.step.rawValue, count: WatchlistSetupModel.Step.allCases.count)
      HStack {
        Button {
          nameFocused = false
          if !model.back() { close() }
        } label: {
          Image(systemName: closesFlow ? "xmark" : "chevron.left")
            .font(.title3.weight(.semibold))
            .foregroundStyle(.primary)
            .frame(width: Theme.hitTarget, height: Theme.hitTarget)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .circle)
        .disabled(model.busy)
        .accessibilityLabel(closesFlow ? "Close" : "Back")
        .accessibilityIdentifier("watchlist-setup-back")
        Spacer()
      }
    }
    .frame(height: 52)
    .padding(.horizontal, 20)
    .padding(.top, 4)
  }

  private var closesFlow: Bool { model.step == .name || model.step == .ready }

  private var heading: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(title).font(.system(size: 24, weight: .bold, design: .rounded)).accessibilityAddTraits(.isHeader)
      Text(subtitle).font(.system(size: 15)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var title: String {
    switch model.step {
    case .name: "Name your watchlist"
    case .color: "Choose a color"
    case .icon: "Pick an icon"
    case .ready: "Your watchlist is ready."
    }
  }

  private var subtitle: String {
    switch model.step {
    case .name: "Pick a name that makes this watchlist easy to recognize."
    case .color: "Make it yours. You can change this color later."
    case .icon: "An emoji or symbol to spot your watchlist at a glance."
    case .ready: "\(model.trimmedName) has been created. Add some tokens to get started."
    }
  }

  // MARK: Pages

  @ViewBuilder private var page: some View {
    @Bindable var model = model
    switch model.step {
    case .name:
      TextField("Watchlist name", text: $model.name)
        .font(.system(size: 21, weight: .semibold, design: .rounded))
        .focused($nameFocused).submitLabel(.continue)
        .onSubmit { model.next() }
        .onChange(of: model.name) { _, _ in model.error = nil }
        .accessibilityIdentifier("watchlist-setup-name")
      Text("You can change this name at any time.").font(.footnote).foregroundStyle(.secondary)
    case .color:
      previewCard
      LazyVGrid(columns: [GridItem(.adaptive(minimum: 44, maximum: 52), spacing: 8)], spacing: 8) {
        ForEach(ColorThemes.all) { theme in
          let selected = model.color == theme.key
          Button { model.color = theme.key; Haptics.selection() } label: {
            Circle().fill(Color(oklch: theme.background))
              .overlay(Circle().strokeBorder(Color(oklch: theme.border), lineWidth: 1))
              .frame(width: 40, height: 40)
              .frame(minWidth: 44, minHeight: 44)
              .overlay { if selected { Circle().strokeBorder(.white, lineWidth: 3).padding(5) } }
          }
          .buttonStyle(.plain).accessibilityLabel(theme.name)
          .accessibilityAddTraits(selected ? .isSelected : [])
        }
      }
    case .icon:
      Button { showingIcons = true } label: {
        ZStack(alignment: .bottomTrailing) {
          WatchlistGroupIconView(icon: model.icon, size: 66)
            .foregroundStyle(.white)
            .frame(width: 152, height: 152)
            .background(Color(oklch: ColorThemes.resolve(model.color).background), in: .circle)
            .glassEffect(.regular, in: .circle)
          Image(systemName: "pencil").font(.title3.weight(.semibold))
            .frame(width: 48, height: 48).glassEffect(.regular.interactive(), in: .circle)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 20)
      }
      .buttonStyle(.plain).disabled(model.busy)
      .accessibilityLabel("Choose icon")
      .accessibilityIdentifier("watchlist-setup-icon")
      Text("Tap to browse emojis and symbols.").font(.footnote).foregroundStyle(.secondary)
    case .ready:
      previewCard
    }
  }

  private var previewCard: some View {
    WatchlistCardView(name: model.trimmedName.isEmpty ? "New Watchlist" : model.trimmedName, icon: model.icon, color: model.color,
                      coins: Self.sampleCoins, coinsCount: Self.sampleCoins.count, aggregate: [], aggregateChange: (1.83, false))
      .accessibilityHidden(true)
  }

  private var iconPicker: some View {
    @Bindable var model = model
    return NavigationStack {
      IconGridPicker(selection: $model.icon) { showingIcons = false }
        .padding(24)
        .navigationTitle("Watchlist Icon")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showingIcons = false } } }
    }
    .presentationDetents([.large])
  }

  // MARK: Footer

  @ViewBuilder private var footer: some View {
    switch model.step {
    case .name, .color:
      primary("Continue", enabled: model.canContinue) { model.next() }
    case .icon:
      primary(model.busy ? "Creating…" : "Create Watchlist", enabled: model.canFinish) {
        nameFocused = false
        Task { await model.finish(using: env.watchlistData) }
      }
    case .ready:
      primary("View Watchlist") { viewCreated() }
    }
  }

  private func primary(_ title: String, enabled: Bool = true, action: @escaping () -> Void) -> some View {
    Button(action: action) { Text(title).font(.system(.headline, design: .rounded)).frame(maxWidth: .infinity, minHeight: 26) }
      .buttonStyle(.glassProminent).controlSize(.large).tint(Theme.text).foregroundStyle(Theme.background)
      .disabled(!enabled).accessibilityIdentifier("watchlist-setup-continue")
  }

  /// Lands on the new watchlist: its page where headers open one, else the Watchlists tab.
  private func viewCreated() {
    let router = env.router
    close()
    guard let id = model.createdId else { return }
    if router.scope.compareHeadersOpenWatchlist {
      router.push(.watchlist(groupId: id), on: .compare)
    } else if router.scope.shows(.watchlists) {
      router.tab = .watchlists
    }
  }
}

/// Capsule progress: the current step is the long, accented one.
struct SetupProgressBar: View {
  let step: Int
  let count: Int

  var body: some View {
    HStack(spacing: 7) {
      ForEach(0..<max(count, 1), id: \.self) { index in
        Capsule()
          .fill(index == step ? Theme.text : Color.white.opacity(0.16))
          .frame(width: index == step ? 44 : 22, height: 5)
      }
    }
    .animation(.snappy(duration: 0.3), value: step)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Step \(step + 1) of \(count)")
    .accessibilityIdentifier("watchlist-setup-progress")
  }
}

#if DEBUG
#Preview("Create watchlist") {
  PreviewHost(navigation: false) { _ in WatchlistSetupFlow(close: {}) }
}
#endif
