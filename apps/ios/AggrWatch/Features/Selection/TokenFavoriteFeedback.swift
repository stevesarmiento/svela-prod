import SwiftUI

/// Starring a token, ported from the wallet app. Here a star means "in a watchlist": the swipe
/// panel, the confirmation on the row and the badge on the logo all share this treatment.
nonisolated enum TokenFavoriteAction: Hashable, Sendable {
  case star, unstar

  var image: Image {
    Image(self == .star ? "FavoriteStarFilled" : "FavoriteStarSlash").renderingMode(.template)
  }

  /// Gold adds a star; gray removes one.
  var color: Color {
    self == .star ? Color(red: 1, green: 0.70, blue: 0.02) : Color(red: 0.51, green: 0.56, blue: 0.60)
  }
}

/// A new identity restarts the confirmation when a user quickly stars, then unstars.
nonisolated struct TokenFavoriteFeedback: Equatable, Sendable {
  let action: TokenFavoriteAction
  let id = UUID()
}

extension EnvironmentValues {
  @Entry var tokenFavoriteFeedback: TokenFavoriteFeedback? = nil
  @Entry var tokenRowIsSelecting = false
  /// True while a touch rests on the row or has slid it off its resting place (a swipe in
  /// progress, or a panel left open).
  @Entry var tokenRowIsSwiping = false
}

/// The supplied artwork, with the slash separated so it can draw from top-left to bottom-right.
/// `progress` runs the entrance: the star turns in, the slash draws.
struct TokenFavoriteGlyph: View {
  let action: TokenFavoriteAction
  var progress: CGFloat = 1

  var body: some View {
    GeometryReader { geometry in
      if action == .star {
        action.image.resizable().scaledToFit()
          .rotationEffect(.degrees(-180 * Double(1 - progress)), anchor: .center)
      } else {
        Image("FavoriteStarSlashBody")
          .renderingMode(.template).resizable().scaledToFit()
          .overlay {
            FavoriteSlash().trim(from: 0, to: progress)
              .stroke(style: StrokeStyle(lineWidth: geometry.size.width * 2.5 / 32, lineCap: .round, lineJoin: .round))
          }
      }
    }
    .aspectRatio(1, contentMode: .fit)
  }
}

private nonisolated struct FavoriteSlash: Shape {
  func path(in rect: CGRect) -> Path {
    Path { path in
      path.move(to: CGPoint(x: rect.width * 8 / 32, y: rect.height * 8 / 32))
      path.addLine(to: CGPoint(x: rect.width * 26 / 32, y: rect.height * 26 / 32))
    }
  }
}

/// The round badge that lands on a token logo. The wallet's is 24pt on a 44pt logo; `size`
/// keeps that proportion on our smaller logos.
struct TokenFavoriteBadge: View {
  let action: TokenFavoriteAction
  var size: CGFloat = 24
  @State private var entered = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    TokenFavoriteGlyph(action: action, progress: reduceMotion || entered ? 1 : 0)
      .frame(width: size * 2 / 3, height: size * 2 / 3)
      .foregroundStyle(.white)
      .frame(width: size, height: size)
      .background(action.color, in: .circle)
      .overlay(Circle().strokeBorder(Theme.background, lineWidth: max(1.5, size / 12)))
      .onAppear {
        withAnimation(reduceMotion ? nil : .timingCurve(0.16, 1, 0.3, 1, duration: 0.4)) {
          entered = true
        }
      }
  }
}

/// A short shine only on a successful star: a diagonal band of light crossing the logo, with the
/// glossy-chip sweep (`SheenSweep`) riding the same clock so its lit rim and bloom travel with
/// the band. The band alone read as a stripe, the sweep alone as a pulse.
struct TokenFavoriteShine: ViewModifier {
  let feedback: TokenFavoriteFeedback?
  let size: CGFloat
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func body(content: Content) -> some View {
    // Read environment state on the main actor before entering the animator's closure.
    let motionAllowed = !reduceMotion
    let showsShine = feedback?.action == .star && motionAllowed
    let bounds = CGSize(width: size, height: size)
    // A logo has no text. The source sizes its lobes from a line height, on a block many lines
    // wide; a sixth of the logo keeps the bloom inside the disc, so the sweep adds the lit rim
    // and a soft lift rather than flashing the whole logo.
    let line = Double(size / 6)
    let duration = SheenSweep.duration(for: bounds, line: line)
    // Animate only the overlay. Keeping the token logo outside the animator preserves its
    // artwork throughout rapid changes and after the shine finishes.
    return content.overlay {
      Color.clear.keyframeAnimator(initialValue: TimeInterval(-1), trigger: feedback?.id) { _, elapsed in
        let sheen = SheenSweep.sheen(at: elapsed, duration: duration)
        if showsShine, sheen >= 0 {
          ZStack {
            // The band's centre tracks the sweep's core: both cross the logo's centre at the
            // halfway mark and sit fully outside it at either end.
            let x = -1 + 2 * sheen
            LinearGradient(colors: [.clear, .white.opacity(0.55), .clear], startPoint: .leading, endPoint: .trailing)
              .frame(width: size * 0.53, height: size * 2.06)
              .rotationEffect(.degrees(45))
              .offset(x: x * size * 1.3, y: x * size * 1.3)
              .frame(width: size, height: size)
              .clipShape(.circle)
            // Logos are any colour, so the light is laid over them as over a dark fill.
            SheenSweep(size: bounds, cornerRadius: size / 2, line: line, sheen: sheen)
          }
          .allowsHitTesting(false)
          .accessibilityHidden(true)
        }
      } keyframes: { _ in
        LinearKeyframe(0, duration: 0)
        LinearKeyframe(duration, duration: duration)
      }
      .allowsHitTesting(false)
      .accessibilityHidden(true)
    }
  }
}

extension View {
  /// Puts the star confirmation on a token logo inside a `SelectableRow`: the shine when the
  /// token is starred, and the badge for both starring and unstarring. While rows are being
  /// selected, starred tokens keep their badge so the selection shows what is already saved;
  /// `showsBadgeWhenFavorite` keeps it on a starred token at all times.
  func tokenFavoriteFeedback(logoSize: CGFloat, isFavorite: Bool = false, showsBadgeWhenFavorite: Bool = false) -> some View {
    modifier(TokenLogoFavoriteFeedback(logoSize: logoSize, isFavorite: isFavorite, showsBadgeWhenFavorite: showsBadgeWhenFavorite))
  }
}

private struct TokenLogoFavoriteFeedback: ViewModifier {
  let logoSize: CGFloat
  let isFavorite: Bool
  let showsBadgeWhenFavorite: Bool
  @Environment(\.tokenFavoriteFeedback) private var feedback
  @Environment(\.tokenRowIsSelecting) private var isSelecting
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var badge: TokenFavoriteAction? {
    feedback?.action ?? ((isSelecting || showsBadgeWhenFavorite) && isFavorite ? .star : nil)
  }

  func body(content: Content) -> some View {
    let badgeSize = max(16, (logoSize * 24 / 44).rounded())
    content
      .modifier(TokenFavoriteShine(feedback: feedback, size: logoSize))
      .overlay(alignment: .topLeading) {
        ZStack {
          if let badge {
            TokenFavoriteBadge(action: badge, size: badgeSize)
              .transition(reduceMotion ? .opacity : .scale(scale: 0, anchor: .center))
              .id(badge)
          }
        }
        // Keep the badge's position and bounds fixed while its contents scale.
        .frame(width: badgeSize, height: badgeSize)
        .offset(x: -badgeSize / 3, y: -badgeSize / 3)
        .accessibilityHidden(true)
      }
  }
}

#if DEBUG
#Preview("Star and unstar") {
  struct Host: View {
    @State private var starred = false
    @State private var feedback: TokenFavoriteFeedback?

    var body: some View {
      VStack(spacing: 28) {
        TokenLogo(symbol: "SOL", imageURL: nil, size: 34)
          .tokenFavoriteFeedback(logoSize: 34, isFavorite: starred)
          .environment(\.tokenFavoriteFeedback, feedback)
        HStack(spacing: 20) {
          TokenFavoriteGlyph(action: .star).frame(width: 28, height: 28).foregroundStyle(TokenFavoriteAction.star.color)
          TokenFavoriteGlyph(action: .unstar).frame(width: 28, height: 28).foregroundStyle(TokenFavoriteAction.unstar.color)
          TokenFavoriteBadge(action: .star)
          TokenFavoriteBadge(action: .unstar, size: 19)
        }
        Button(starred ? "Unstar" : "Star") {
          starred.toggle()
          withAnimation(.spring(duration: 0.24, bounce: 0.18)) {
            feedback = TokenFavoriteFeedback(action: starred ? .star : .unstar)
          }
        }
      }
      .padding(40)
      .preferredColorScheme(.dark)
    }
  }
  return Host()
}
#endif
