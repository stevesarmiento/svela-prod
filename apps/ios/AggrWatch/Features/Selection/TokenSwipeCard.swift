import AggrAPI
import AggrCore
import SwiftUI

/// Two-directional swipe row for cards hosted in a ScrollView (no List, so no
/// system swipeActions). The card slides and reveals a solid panel with the
/// same rounded-rect shape, full row height, tucked under the card so the pair
/// reads as one continuous shape — with just an icon, no caption.
///
/// Swipe LEFT stars or unstars the token, i.e. adds it to or removes it from a
/// watchlist (gold star or gray struck-out star, panel on the trailing edge):
/// releasing once the panel is fully revealed commits. A removal asks through a
/// confirmation alert; the row stays revealed while the alert is up and springs
/// back when it closes. No resting open state.
///
/// Swipe RIGHT selects (blue, checklist, panel on the leading edge): releasing
/// once the panel is fully revealed toggles the row and it springs back closed.
/// Neither panel is a Button — release is the commit.
///
/// (The wallet app this is ported from has them the other way round; here selection,
/// the more frequent action, sits under the more natural rightward swipe.)
///
/// A finger resting on the card lightens it (a press state), so a tap reads
/// as landing on the card before anything happens.
///
/// While the parent has a selection ("selection mode") the right swipe goes
/// inert (delete lives in the action bar), the card's own controls are
/// disabled, and a tap anywhere on the card toggles it.
///
/// The drag is a UIKit pan (`TokenHorizontalPanGesture`) so UIKit arbitrates it
/// against the ScrollView: anything not clearly horizontal never begins and
/// scrolls normally. `openRowID` marks the row currently showing its delete
/// alert (revealed), so exactly one row is ever armed.
struct TokenSwipeCard<Content: View>: View {
    let id: String
    @Binding var openRowID: String?
    var isSelected = false
    var inSelectionMode = false
    /// False leaves the select swipe inert: the card only rubber-bands that way.
    var canSelect = true
    var onToggleSelection: () -> Void = {}
    var selectionIcon = "checklist"
    var selectionAccessibilityLabel = "Select"
    var deselectionAccessibilityLabel = "Deselect"
    let deleteTitle: String
    var deleteButtonTitle: String = "Remove token"
    var deleteMessage: String = "If this is the token’s last watchlist, its saved holdings will also be cleared."
    var deleteAccessibilityLabel: String = "Remove from watchlist"
    /// What the right swipe does: `.star` adds to a watchlist, `.unstar` removes.
    var favoriteAction: TokenFavoriteAction = .unstar
    var requiresDeleteConfirmation = true
    var onDelete: (() -> Void)? = nil
    @ViewBuilder let content: () -> Content

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var layoutDirection
    /// `TokenSwipeRules` works in "star travel" (positive) and "select travel" (negative).
    /// Star is a LEFT swipe in left-to-right layouts, so screen x maps to travel reversed.
    private var direction: CGFloat { layoutDirection == .leftToRight ? -1 : 1 }
    private var openAnimation: Animation? { Motion.animation(Motion.ui, reduceMotion: reduceMotion) }
    private var closeAnimation: Animation? { Motion.animation(Motion.close, reduceMotion: reduceMotion) }

    // Capture the action at touch-down. Updating the watchlist must not turn the closing
    // gold Star panel into a gray Unstar panel halfway through its return animation.
    @State private var swipeAction: TokenFavoriteAction?
    @State private var translation: CGFloat = 0
    @State private var confirmingDelete = false
    @State private var selectionFeedback = 0
    /// Driven by the pan recognizer's raw touches: true from touch-down through
    /// a swipe; false on lift, cancel, or when the scroll takes the touch.
    @State private var isPressed = false

    private var canDelete: Bool { onDelete != nil && !inSelectionMode }
    private var isOpen: Bool { openRowID == id }
    private var baseOffset: CGFloat { isOpen ? TokenSwipeRules.revealWidth : 0 }
    private var offset: CGFloat {
        TokenSwipeRules.offset(base: baseOffset, translation: translation, canDelete: canDelete, canSelect: canSelect)
    }
    private var deleteTravel: CGFloat { max(0, offset) }
    private var selectTravel: CGFloat { max(0, -offset) }

    var body: some View {
        content()
            // From touch-down, so a bare row is already a padded card when the swipe starts.
            .environment(\.tokenRowIsSwiping, offset != 0 || isPressed)
            // Chips and sliders go quiet in selection mode; the pan below is
            // attached OUTSIDE this subtree so the left swipe keeps working.
            .disabled(inSelectionMode)
            .overlay {
                // Conditional child, not a conditional modifier chain: the
                // content keeps its identity (mixer state, peaks task) when
                // entering and leaving the mode.
                if inSelectionMode {
                    Color.clear
                        .contentShape(.rect(cornerRadius: Theme.Radius.md))
                        .onTapGesture {
                            withAnimation(openAnimation) { toggleSelection() }
                        }
                }
            }
            // Press state: a touch resting on the card lightens it.
            .overlay {
                Color.white.opacity(isPressed ? 0.07 : 0)
                    .clipShape(.rect(cornerRadius: Theme.Radius.md))
                    .allowsHitTesting(false)
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isPressed)
            }
            // TrackCard's fill is 6% white over black; without an opaque
            // backing the panel tucked underneath would tint the card. At rest
            // nothing is underneath, and a bare row must not pick up the tint.
            .background(offset != 0 ? Theme.background : .clear, in: .rect(cornerRadius: Theme.Radius.md))
            .offset(x: offset * direction)
            .gesture(pan)
            // Panels are backgrounds attached AFTER the offset: sized to the
            // card's own layout frame (full row height) and they stay put
            // while the card slides over them.
            .background(alignment: .trailing) {
                if deleteTravel > 0.5 && canDelete {
                    deletePanel
                }
            }
            .background(alignment: .leading) {
                if selectTravel > 0.5 && canSelect {
                    selectPanel
                }
            }
            // Feedback belongs to the committed interaction, not threshold
            // crossings or external selection changes across several rows.
            .onChange(of: selectionFeedback) { _, _ in Haptics.tap() }
            .onChange(of: confirmingDelete) { _, showing in if showing { Haptics.warning() } }
            .accessibilityAddTraits(isSelected ? .isSelected : [])
            .accessibilityActions {
                if canSelect {
                    Button(isSelected ? deselectionAccessibilityLabel : selectionAccessibilityLabel) {
                        withAnimation(openAnimation) { toggleSelection() }
                    }
                }
                if canDelete { Button(deleteAccessibilityLabel) { performBookmarkAction() } }
            }
            .alert(deleteTitle, isPresented: $confirmingDelete) {
                Button("Cancel", role: .cancel) {}
                Button(deleteButtonTitle, role: .destructive) { onDelete?() }
            } message: {
                Text(deleteMessage)
            }
            .onChange(of: inSelectionMode) { _, active in
                if active {
                    withAnimation(closeAnimation) {
                        if translation != 0 { translation = 0 }
                        if openRowID != nil { openRowID = nil }
                    }
                }
            }
            .onDisappear { if isOpen { openRowID = nil } }
            .onChange(of: confirmingDelete) { _, showing in
                // Cancel/dismiss: don't leave the row sitting armed.
                if !showing && isOpen {
                    withAnimation(closeAnimation) { openRowID = nil }
                }
            }
    }

    /// Panels rest dark grey and take their action colour as the drag
    /// completes, so "fully dragged" is visible before the finger lifts.
    private var restingFill: Color { Color(white: 0.22) }

    /// Gold adds a star; gray removes one. The glyph stays white in both states and
    /// plays its entrance with the drag: the star turns in, the slash draws.
    private var deletePanel: some View { starPanel(travel: deleteTravel, edge: .trailing) }

    private func starPanel(travel: CGFloat, edge: HorizontalEdge) -> some View {
        let progress = TokenSwipeRules.fillProgress(travel: travel)
        let action = swipeAction ?? favoriteAction
        return panel(travel: travel, fill: action.color.opacity(0.35 + 0.65 * progress), edge: edge) {
            TokenFavoriteGlyph(action: action, progress: reduceMotion ? 1 : 1 - pow(1 - progress, 3))
                .frame(width: 28, height: 28)
                .foregroundStyle(.white)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    /// Grey → blue with a white checklist glyph. Indicator only; release at
    /// the reveal is what toggles.
    private var selectPanel: some View {
        let progress = TokenSwipeRules.fillProgress(travel: selectTravel)
        return panel(travel: selectTravel, fill: restingFill.mix(with: .blue, by: progress), edge: .leading) {
            Image(systemName: selectionIcon)
                .font(.body.weight(.bold))
                .foregroundStyle(.white)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    /// Full row height, rounded only on its outer edge (`edge`) and square
    /// where it meets the card, extending under the card so no gap shows
    /// through the card's corner. The icon is always full size, centered in
    /// the VISIBLE travel and clipped to the panel, so it slides out from
    /// under the card edge rather than fading or growing in.
    private func panel(
        travel: CGFloat,
        fill: Color,
        edge: HorizontalEdge,
        @ViewBuilder icon: () -> some View
    ) -> some View {
        let outer: CGFloat = 16
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: edge == .leading ? outer : 0,
            bottomLeadingRadius: edge == .leading ? outer : 0,
            bottomTrailingRadius: edge == .trailing ? outer : 0,
            topTrailingRadius: edge == .trailing ? outer : 0
        )
        return shape
            .fill(fill)
            .frame(width: TokenSwipeRules.panelWidth(travel: travel))
            .overlay(alignment: edge == .leading ? .leading : .trailing) {
                icon()
                    .frame(width: max(0, travel))
            }
            .clipShape(shape)
    }

    /// Entering the mode never leaves a delete row armed.
    private func toggleSelection() {
        if openRowID != nil { openRowID = nil }
        onToggleSelection()
        selectionFeedback += 1
    }

    private func performBookmarkAction() {
        if requiresDeleteConfirmation {
            confirmingDelete = true
        } else {
            openRowID = nil
            onDelete?()
        }
    }

    private var pan: TokenHorizontalPanGesture {
        TokenHorizontalPanGesture(
            onBegan: { x in
                swipeAction = favoriteAction
                // A clearly horizontal drag on this row closes any OTHER open row.
                if openRowID != nil, openRowID != id {
                    withAnimation(closeAnimation) { openRowID = nil }
                }
                translation = x * direction
            },
            onChanged: { x in
                translation = x * direction
            },
            onEnded: { x, _ in
                let outcome = TokenSwipeRules.outcome(
                    base: baseOffset,
                    translation: x * direction,
                    canDelete: canDelete,
                    canSelect: canSelect
                )
                // Same motion as the transport: a row settling INTO its
                // revealed state lands with the disclose spring; anything
                // closing snaps shut with the decisive ease-out.
                withAnimation(outcome == .commitDelete ? openAnimation : closeAnimation) {
                    translation = 0
                    switch outcome {
                    case .commitDelete:
                        // Stay revealed while the alert is up; closes on dismiss.
                        openRowID = id
                        performBookmarkAction()
                    case .close:
                        openRowID = nil
                    case .toggleSelect:
                        toggleSelection()
                    }
                }
            },
            onCancelled: {
                withAnimation(closeAnimation) { translation = 0 }
            },
            onPressChanged: { pressed in
                // Off the touch callback: mutating view state synchronously
                // inside UIKit's touch delivery re-renders mid-gesture.
                Task { @MainActor in isPressed = pressed }
            }
        )
    }
}

#if DEBUG
#Preview("Swipe right to select, left to remove") {
  PreviewValue(false) { selected in
    PreviewValue(String?.none) { openRow in
      ScrollView {
        TokenSwipeCard(id: "bitcoin", openRowID: openRow, isSelected: selected.wrappedValue,
                       inSelectionMode: selected.wrappedValue, onToggleSelection: { selected.wrappedValue.toggle() },
                       deleteTitle: "Remove Bitcoin?", onDelete: {}) {
          HStack(spacing: 10) {
            GlassTokenLogo(symbol: PreviewFixtures.quotes[0].symbol, imageURL: PreviewFixtures.quotes[0].image, size: 36)
            Text(LogoOverrides.cleanTokenName(PreviewFixtures.quotes[0].name)).font(.headline)
            Spacer()
          }
        }.padding()
      }
    }
  }.preferredColorScheme(.dark)
}
#endif
