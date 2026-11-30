import AggrCore
import AggrLiveline
import SwiftUI
import UIKit

/// Shared native comparison for watchlist returns and individual token returns.
struct MultiLineComparisonChart: View {
  struct Series: Identifiable, Hashable {
    let id: String
    let label: String
    let color: String
    let points: [TimePoint]
    var latest: Double? { points.last?.value }
  }

  let series: [Series]
  var selectedIDs: Set<String> = []
  var datasetID = "comparison"
  var scale: TimeScale = .d1
  var isActive = true
  var accessibilityID = "comparison-chart"
  /// Hosts route selections into a `ComparisonScrubStore` so their rows become the readout.
  var onSelection: (LivelineSelection?) -> Void = { _ in }
  @State private var isVisible = true
  @Environment(\.scenePhase) private var scenePhase

  static func input(series: [Series], selectedIDs: Set<String>, datasetID: String, scale: TimeScale) -> LivelineInput {
    let focused = selectedIDs.intersection(series.map(\.id))
    let lines = series.map { s in
      LivelineSeries(id: s.id,
        points: LivelineMath.clean(s.points.map { .init(time: Double($0.epochSeconds), value: $0.value) }),
        color: Color(oklch: s.color).livelineColor, width: 1.4,
        opacity: focused.isEmpty || focused.contains(s.id) ? 1 : 0.18)
    }
    let times = lines.flatMap { $0.points.map(\.time) }
    let start = times.min() ?? 0, end = times.max() ?? 1
    let primary = lines.first { $0.visible && $0.points.count >= 2 }
    return .init(id: "\(datasetID)|\(scale.rawValue)", series: lines,
                 primaryID: primary?.id ?? lines.first?.id ?? "none",
                 viewport: .historical(start...max(start + 1, end)), state: primary == nil ? .empty : .ready)
  }

  var body: some View {
    NativeComparisonPlot(series: series, selectedIDs: selectedIDs, datasetID: datasetID,
                         scale: scale, isActive: isActive && isVisible && scenePhase == .active,
                         accessibilityID: accessibilityID, onSelection: onSelection)
      .equatable()
      .onScrollVisibilityChange(threshold: 0.01) { isVisible = $0 }
      .onChange(of: scale) { _, _ in onSelection(nil) }
      .onChange(of: selectedIDs) { _, _ in onSelection(nil) }
      .onDisappear { onSelection(nil) }
  }
}

/// Preparation is keyed by data, not selection or visibility. This is an
/// unobserved memo: updating it never schedules another SwiftUI render.
@MainActor final class ComparisonChartPreparation {
  private var series: [MultiLineComparisonChart.Series] = []
  private var datasetID: String?
  private var scale: TimeScale?
  private var prepared: LivelineInput?
  #if DEBUG
  private(set) var preparationCount = 0
  #endif

  func input(series: [MultiLineComparisonChart.Series], selectedIDs: Set<String>, datasetID: String, scale: TimeScale) -> LivelineInput {
    if prepared == nil || self.series != series || self.datasetID != datasetID || self.scale != scale {
      prepared = MultiLineComparisonChart.input(series: series, selectedIDs: [], datasetID: datasetID, scale: scale)
      self.series = series; self.datasetID = datasetID; self.scale = scale
      #if DEBUG
      preparationCount += 1
      #endif
    }
    var input = prepared!
    let focused = selectedIDs.intersection(input.series.map(\.id))
    for index in input.series.indices {
      input.series[index].opacity = focused.isEmpty || focused.contains(input.series[index].id) ? 1 : 0.18
    }
    return input
  }
}

/// Inspection updates only the tooltip, without rebuilding every series.
private struct NativeComparisonPlot: View, Equatable {
  let series: [MultiLineComparisonChart.Series]
  let selectedIDs: Set<String>
  let datasetID: String
  let scale: TimeScale
  let isActive: Bool
  let accessibilityID: String
  let onSelection: (LivelineSelection?) -> Void
  @State private var preparation = ComparisonChartPreparation()
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    let input = preparation.input(series: series, selectedIDs: selectedIDs, datasetID: datasetID, scale: scale)
    var config = LivelineConfiguration()
    let _ = {
      config.fill = false; config.badge = false; config.dot = false
      config.pulse = false; config.extrema = false; config.referenceValue = 0
      // The host's scrub store ticks per inspected point, like the token page.
      config.scrubStartHaptic = false
      config.reduceMotion = reduceMotion
      config.seriesLabels = Dictionary(uniqueKeysWithValues: series.map { ($0.id, $0.label) })
    }()
    ZStack {
      LivelineView(input: input, configuration: config, isActive: isActive && input.state == .ready,
        tracksScrollVisibility: false,
        formatValue: { UsdFormat.signedPercent($0, fractionDigits: 1) },
        formatTime: { time in
          let date = Date(timeIntervalSince1970: time)
          return date.formatted(scale == .d1 ? .dateTime.hour().minute() : .dateTime.month(.abbreviated).day())
        }, onSelection: onSelection)
        .opacity(input.state == .ready ? 1 : 0)
        .accessibilityIdentifier(accessibilityID)
        .accessibilityLabel("Comparison performance chart")
      if input.state == .empty {
        Text("No chart data yet")
          .font(.footnote).foregroundStyle(.secondary).allowsHitTesting(false)
      }
    }
  }

  static func == (a: Self, b: Self) -> Bool {
    a.series == b.series && a.selectedIDs == b.selectedIDs
      && a.datasetID == b.datasetID && a.scale == b.scale && a.isActive == b.isActive
      && a.accessibilityID == b.accessibilityID
  }
}

extension Color {
  var livelineColor: LivelineColor {
    var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 1
    UIColor(self).getRed(&r, green: &g, blue: &b, alpha: &a)
    return .init(r, g, b, a)
  }
}

/// Compact, noninteractive Liveline renderer shared by cards and accordion rows.
struct AggrSparkline: View, Equatable {
  let points: [TimePoint]
  var isActive = true
  var color: Color = .white.opacity(0.65)
  var lineWidth: Double = 1.4
  var fadeLeading = true
  /// Off for a sparkline outside any scroll view (a page header): scroll visibility never
  /// reports there, and a pending report would leave the line paused before its first frame.
  var pausesWhenScrolledOut = true
  @State private var isVisible = true
  @State private var preparation = SparklinePreparation()
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase

  var body: some View {
    // Cleaning is memoised on the points: visibility and scene toggles reuse the last result.
    let series = preparation.cleaned(points)
    let start = series.first?.time ?? 0
    let end = max(start + 1, series.last?.time ?? start + 1)
    let input = LivelineInput(id: "sparkline", series: [
      .init(id: "price", points: series, color: color.livelineColor, width: lineWidth)
    ], viewport: .historical(start...end))
    var config = LivelineConfiguration.sparkline
    let _ = { config.reduceMotion = reduceMotion }()
    LivelineView(input: input, configuration: config, isActive: isActive && isVisible && scenePhase == .active,
                 formatValue: { UsdFormat.signedPercent($0) }, formatTime: { _ in "" })
      .mask {
        if fadeLeading {
          LinearGradient(stops: [.init(color: .clear, location: 0), .init(color: .black, location: 0.12), .init(color: .black, location: 1)],
                         startPoint: .leading, endPoint: .trailing)
        } else { Color.black }
      }
      .onScrollVisibilityChange(threshold: 0.01) { if pausesWhenScrolledOut { isVisible = $0 } }
      .allowsHitTesting(false).accessibilityHidden(true)
  }

  static func == (a: Self, b: Self) -> Bool {
    a.points == b.points && a.isActive == b.isActive && a.color == b.color
      && a.lineWidth == b.lineWidth && a.fadeLeading == b.fadeLeading
  }
}

/// Unobserved memo of `LivelineMath.clean` keyed on the source points.
@MainActor final class SparklinePreparation {
  private var points: [TimePoint]?
  private var cleaned: [LivelinePoint] = []

  func cleaned(_ points: [TimePoint]) -> [LivelinePoint] {
    if self.points != points {
      cleaned = LivelineMath.clean(points.map { .init(time: Double($0.epochSeconds), value: $0.value) })
      self.points = points
    }
    return cleaned
  }
}

#if DEBUG
#Preview("Liveline comparison · select and scrub") {
  let scrub = ComparisonScrubStore()
  PreviewValue(Set<String>()) { selected in
    VStack(spacing: 16) {
      MultiLineComparisonChart(series: [
        .init(id: "btc", label: "BTC", color: ChartColors.pastel[0], points: PreviewFixtures.returns),
        .init(id: "eth", label: "ETH", color: ChartColors.pastel[1], points: PreviewFixtures.returns.map { .init(epochSeconds: $0.epochSeconds, value: $0.value * 0.6 - 2) })
      ], selectedIDs: selected.wrappedValue, onSelection: scrub.setSelection).frame(height: 300)
      HStack { PercentBadge(pct: scrub.value(for: "btc")); PercentBadge(pct: scrub.value(for: "eth")) }
    }.padding().preferredColorScheme(.dark)
  }
}
#Preview("Liveline comparison · many watchlists") {
  let series: [MultiLineComparisonChart.Series] = (0..<19).map { index in
    let points = PreviewFixtures.returns.map { point in
      TimePoint(epochSeconds: point.epochSeconds, value: point.value * Double(index + 1) / 10 - Double(index))
    }
    return MultiLineComparisonChart.Series(id: "group-\(index)", label: "Watchlist \(index + 1)",
      color: ChartColors.pastel[index % ChartColors.pastel.count], points: points)
  }
  PreviewValue(Set<String>()) { selected in
    MultiLineComparisonChart(series: series, selectedIDs: selected.wrappedValue).frame(height: 300).padding().preferredColorScheme(.dark)
  }
}
#endif
