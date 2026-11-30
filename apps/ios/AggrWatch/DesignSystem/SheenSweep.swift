import SwiftUI

/// A soft light sweeping over a glossy chip: the copy-code highlight from the Rex docs
/// (`Sheen.metal`), with its timing. Ported with the shader from the wallet app. The view draws one moment of the sweep, `sheen`, so the
/// caller decides the clock: a loader loops it, a confirmation fires it once.
///
/// `lightFill` is how light the surface under it is, 0 to 1. A light surface has no headroom
/// for light, so the sweep shows by contrast: the flanks deepen towards `tint` and the view
/// multiplies into the surface. Over anything darker it lays white at an alpha, which screens.
struct SheenSweep: View {
    let size: CGSize
    let cornerRadius: CGFloat
    /// The block's line height; lobe widths follow it so a one-line block gets a narrow core.
    let line: Double
    /// Where the light is: 0 fully before the block, 1 fully past it, negative for none.
    let sheen: Double
    var lightFill: Double = 0
    var tint: Color = Theme.accent
    @Environment(\.displayScale) private var displayScale

    private static let shaders = ShaderLibrary.default

    var body: some View {
        Rectangle()
            .fill(.white)
            .colorEffect(Self.shaders.sheenSweep(
                .float2(size),
                .float(line),
                .float(min(cornerRadius, size.width / 2, size.height / 2)),
                .float(1 / displayScale),
                .float(sheen),
                .float(lightFill),
                .color(tint)
            ))
            .blendMode(lightFill > 0.5 ? .multiply : .normal)
            .frame(width: size.width, height: size.height)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }

    // MARK: Timing, from the source
    // Pure arithmetic, so callers inside animator closures (not main-actor) can use it.

    /// A 391ms run, slowed up to 1.6x for large blocks; the light crosses in the first 84% of
    /// it (the rest was the source's scale pop settling).
    private nonisolated static let baseDuration: TimeInterval = 0.391
    private nonisolated static let largeSlowdown = 1.6
    private nonisolated static let slant = 0.358
    private nonisolated static let sheenShare = 0.84

    /// The run slows as the block grows, measured in line heights along the lit diagonal.
    nonisolated static func duration(for size: CGSize, line: Double) -> TimeInterval {
        let lines = (size.width + size.height * slant + size.height * 2) / line
        let large = smoothstep(10, 70, lines)
        return baseDuration * (1 + (largeSlowdown - 1) * large)
    }

    /// Where the light is `elapsed` into a run of `duration`, cosine-eased; -1 once it has gone.
    nonisolated static func sheen(at elapsed: TimeInterval, duration: TimeInterval) -> Double {
        let share = elapsed / (duration * sheenShare)
        guard share >= 0, share <= 1 else { return -1 }
        return (1 - cos(share * .pi)) / 2
    }

    private nonisolated static func smoothstep(_ edge0: Double, _ edge1: Double, _ x: Double) -> Double {
        let t = min(max((x - edge0) / (edge1 - edge0), 0), 1)
        return t * t * (3 - 2 * t)
    }
}
