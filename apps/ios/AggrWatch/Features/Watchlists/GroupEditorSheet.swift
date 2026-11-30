import AggrAPI
import AggrCore
import SwiftUI

/// Edit a watchlist group: live preview card + editor panel
/// (`watchlists-grid.tsx` EditWatchlistDialog, `watchlist-group-editor-panel.tsx`).
/// Creating one is `WatchlistSetupFlow`.
struct GroupEditorSheet: View {
  let group: WatchlistGroup
  @Environment(AppEnvironment.self) private var env
  @Environment(\.dismiss) private var dismiss

  @State private var name: String
  @State private var icon: String
  @State private var color: String
  @State private var nameError: String?
  @State private var showIconPicker = false
  @State private var isSaving = false

  init(group: WatchlistGroup) {
    self.group = group
    _name = State(initialValue: group.name)
    _icon = State(initialValue: group.icon ?? WatchlistGroupIcons.defaultKey)
    _color = State(initialValue: group.color ?? ColorThemes.defaultKey)
  }

  private var previewCoins: [CoinQuote] {
    env.watchlistData.coinIds(in: group).compactMap { env.watchlistData.quote($0) }
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(spacing: 20) {
          previewCard
          if showIconPicker {
            IconGridPicker(selection: $icon) { withAnimation(Motion.ui) { showIconPicker = false } }
              .frame(minHeight: 320)
          } else {
            details
          }
        }
        .padding(20)
      }
      .navigationTitle(showIconPicker ? "Choose icon" : "Edit Watchlist")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          if showIconPicker {
            Button("Back") { withAnimation(Motion.ui) { showIconPicker = false } }
          } else {
            Button("Cancel") { dismiss() }
          }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button("Save") { Task { await submit() } }
            .disabled(isSaving || showIconPicker)
        }
      }
    }
    .presentationDetents([.large])
    .presentationBackground(.thinMaterial)
  }

  private var previewCard: some View {
    let coins = previewCoins
    return WatchlistCardView(
      name: name.isEmpty ? group.name : name, icon: icon, color: color,
      coins: coins, coinsCount: coins.count,
      aggregate: env.watchlistData.aggregate1dByGroup[group.id] ?? [],
      aggregateChange: env.watchlistData.aggregateChange1d(for: group)
    )
  }

  private var details: some View {
    VStack(spacing: 20) {
      HStack(spacing: 10) {
        Button { withAnimation(Motion.ui) { showIconPicker = true } } label: {
          WatchlistGroupIconView(icon: icon, size: 20)
            .frame(width: 48, height: 48)
            .glassEffect(.regular.interactive(), in: .rect(cornerRadius: Theme.Radius.sm))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Choose icon")
        VStack(alignment: .leading, spacing: 4) {
          TextField("Watchlist name", text: $name)
            .textFieldStyle(.plain)
            .padding(.horizontal, 14).frame(height: 48)
            .background(Theme.surface, in: .rect(cornerRadius: Theme.Radius.sm))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.sm).strokeBorder(nameError == nil ? Theme.border : Color.lossRed.opacity(0.7)))
            .onChange(of: name) { _, v in if !v.trimmingCharacters(in: .whitespaces).isEmpty { nameError = nil } }
          if let nameError { Text(nameError).font(.footnote).foregroundStyle(Color.lossRed) }
        }
      }
      ColorGridPicker(selection: $color)
    }
  }

  private func submit() async {
    let trimmed = name.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty else { nameError = "Enter a watchlist name"; return }
    isSaving = true
    defer { isSaving = false }
    do {
      try await env.watchlistData.updateGroup(group, name: trimmed, icon: icon, color: color)
      Haptics.success()
      env.toasts.success("Watchlist updated")
      dismiss()
    } catch {
      env.toasts.error("Failed to update watchlist", error.localizedDescription)
    }
  }
}

#if DEBUG
#Preview("Edit watchlist") {
  PreviewHost(navigation: false) { _ in GroupEditorSheet(group: PreviewFixtures.group) }
}
#endif
