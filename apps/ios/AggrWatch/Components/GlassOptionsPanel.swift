import AggrCore
import SwiftUI

/// Where a glass options trigger sits, so its panel can open from it. A screen places the slot
/// (`Color.clear` at hit-target size with this anchor) in its header; `.glassOptionsPanel` draws
/// the trigger there and, when open, the panel in its place.
struct RangeAndSortAnchorKey: PreferenceKey {
  static let defaultValue: Anchor<CGRect>? = nil
  static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) {
    value = value ?? nextValue()
  }
}

/// The slot a glass options trigger occupies. The trigger itself is drawn by the panel host, in
/// the same glass container as the panel, so one can morph into the other.
struct GlassOptionsSlot: View {
  var body: some View {
    Color.clear
      .frame(width: Theme.hitTarget, height: Theme.hitTarget)
      .anchorPreference(key: RangeAndSortAnchorKey.self, value: .bounds) { $0 }
      .accessibilityHidden(true)
  }
}

extension View {
  /// Draws a filter trigger in the header's slot and, when open, `panel` in its place, the way an
  /// iOS 26 menu opens: the trigger's glass flows into the panel and back. Drawn here rather than
  /// as a menu because a menu cannot lay four ranges out evenly or style their pills, and rather
  /// than as a popover because a popover brings an arrow.
  func glassOptionsPanel<Panel: View>(
    isPresented: Binding<Bool>, isActive: Bool, width: CGFloat = 270,
    accessibilityLabel: String, accessibilityValue: String, accessibilityID: String,
    @ViewBuilder panel: @escaping (_ dismiss: @escaping () -> Void) -> Panel
  ) -> some View {
    modifier(GlassOptionsPanelHost(isPresented: isPresented, isActive: isActive, width: width,
                                   accessibilityLabel: accessibilityLabel, accessibilityValue: accessibilityValue,
                                   accessibilityID: accessibilityID, panel: panel))
  }
}

private struct GlassOptionsPanelHost<Panel: View>: ViewModifier {
  @Binding var isPresented: Bool
  let isActive: Bool
  let width: CGFloat
  let accessibilityLabel: String
  let accessibilityValue: String
  let accessibilityID: String
  let panel: (_ dismiss: @escaping () -> Void) -> Panel
  @Namespace private var glass
  /// What is on screen, which trails `isPresented`: closing first fades the contents, and only
  /// then lets the glass shrink back into the trigger. (A view being removed is frozen in its last
  /// state, so the fade has to finish before the panel is taken away.)
  @State private var panelShown = false
  @State private var contentVisible = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private static var glassID: String { "glass-options" }
  /// The system menu's open and close: a quick spring with a little give.
  private var animation: Animation {
    reduceMotion ? .easeOut(duration: 0.15) : .spring(response: 0.38, dampingFraction: 0.82)
  }

  func body(content: Content) -> some View {
    content.overlayPreferenceValue(RangeAndSortAnchorKey.self) { anchor in
      GeometryReader { proxy in
        if let anchor {
          let slot = proxy[anchor]
          ZStack(alignment: .topLeading) {
            if panelShown {
              // A tap anywhere outside the panel closes it, as with a menu.
              Color.clear
                .contentShape(.rect)
                .onTapGesture { setPresented(false) }
                .accessibilityHidden(true)
            }
            // One container holds both shapes, and they share a glass ID: opening merges the
            // trigger's circle into the panel and closing pulls it back out, as a system menu does.
            GlassEffectContainer {
              if panelShown {
                panel { setPresented(false) }
                  .opacity(contentVisible ? 1 : 0)
                  .frame(width: width)
                  .glassEffect(.regular, in: .rect(cornerRadius: 26))
                  .glassEffectID(Self.glassID, in: glass)
                  // Opens over its trigger, top-right corners together, kept on screen.
                  .offset(x: max(8, min(slot.maxX - width, proxy.size.width - width - 8)),
                          y: slot.minY)
              } else {
                Button { setPresented(true) } label: {
                  FilterTriggerIcon(isActive: isActive)
                }
                .buttonStyle(.plain)
                // No visible glass on the trigger, just the icon; the identity glass still gives the
                // panel a shape to grow out of and fold back into.
                .glassEffect(.identity, in: .circle)
                .glassEffectID(Self.glassID, in: glass)
                .offset(x: slot.minX, y: slot.minY)
                .accessibilityLabel(accessibilityLabel)
                .accessibilityValue(accessibilityValue)
                .accessibilityIdentifier(accessibilityID)
              }
            }
          }
        }
      }
    }
    // Every open and close goes through here, whoever asked (the trigger, a tap outside, a pick,
    // a scroll or a tab switch on the screen).
    .onChange(of: isPresented) { _, presented in
      if presented {
        contentVisible = false
        withAnimation(animation) { panelShown = true }
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2).delay(0.06)) { contentVisible = true }
      } else {
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.08)) {
          contentVisible = false
        } completion: {
          guard !isPresented else { return }
          withAnimation(animation) { panelShown = false }
        }
      }
    }
  }

  private func setPresented(_ presented: Bool) { isPresented = presented }
}

/// The time ranges as evenly spread pills. Picking one keeps the panel open so ranges can be compared.
struct RangePillsRow: View {
  let scales: [TimeScale]
  let timeScale: Binding<TimeScale>
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    HStack(spacing: 4) {
      ForEach(scales) { scale in
        let selected = timeScale.wrappedValue == scale
        Button {
          withAnimation(Motion.animation(Motion.ui, reduceMotion: reduceMotion)) { timeScale.wrappedValue = scale }
          Haptics.selection()
        } label: {
          Text(scale.label)
            .font(.number(.subheadline, weight: selected ? .semibold : .medium))
            .foregroundStyle(selected ? .primary : .secondary)
            .frame(maxWidth: .infinity, minHeight: 34)
            .background {
              if selected { Capsule().fill(.white.opacity(0.14)) }
            }
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
      }
    }
    .padding(10)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Time range")
  }
}

/// A checkmark list row inside a glass options panel. Picking one closes the panel, as a menu choice would.
struct OptionsPanelRow: View {
  let title: String
  var systemImage: String? = nil
  let selected: Bool
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 10) {
        Image(systemName: "checkmark")
          .font(.footnote.weight(.semibold))
          .opacity(selected ? 1 : 0)
          .frame(width: 16)
        Text(title)
          .font(.body)
          .frame(maxWidth: .infinity, alignment: .leading)
        if let systemImage {
          Image(systemName: systemImage).font(.body).foregroundStyle(.secondary)
        }
      }
      .padding(.horizontal, 16)
      .frame(minHeight: 44)
      .contentShape(.rect)
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }
}

/// The filter glyph at hit-target size; accent-coloured while a non-default choice is active.
struct FilterTriggerIcon: View {
  let isActive: Bool

  var body: some View {
    Image("ActionFilter").renderingMode(.template)
      .resizable().scaledToFit()
      .frame(width: 18, height: 18)
      .foregroundStyle(isActive ? Color.accentColor : Color.secondary)
      .frame(width: Theme.hitTarget, height: Theme.hitTarget)
      .contentShape(.rect)
  }
}
