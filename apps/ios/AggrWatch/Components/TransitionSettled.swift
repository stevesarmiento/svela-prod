import SwiftUI
import UIKit

@MainActor
enum TransitionSettled {
  /// Runs `action` once the view controller transition carrying `view` finishes, or right away
  /// when none is running. Raising the keyboard mid-zoom animates the keyboard and the safe-area
  /// relayout on top of the transition, which reads as a jumping footer.
  static func perform(for view: UIView, _ action: @escaping () -> Void) {
    var responder: UIResponder? = view
    while let current = responder, !(current is UIViewController) { responder = current.next }
    guard let coordinator = (responder as? UIViewController)?.transitionCoordinator else {
      action()
      return
    }
    coordinator.animate(alongsideTransition: nil) { context in
      if !context.isCancelled { action() }
    }
  }
}

extension View {
  /// Like `onAppear`, but waits for the push or presentation that revealed the view to settle.
  func onAppearAfterTransition(_ action: @escaping () -> Void) -> some View {
    background(TransitionSettledProbe(action: action).allowsHitTesting(false))
  }
}

private struct TransitionSettledProbe: UIViewRepresentable {
  let action: () -> Void

  func makeUIView(context: Context) -> ProbeView {
    let view = ProbeView()
    view.isUserInteractionEnabled = false
    view.action = action
    return view
  }

  func updateUIView(_ view: ProbeView, context: Context) {
    view.action = action
  }

  final class ProbeView: UIView {
    var action: (() -> Void)?

    override func didMoveToWindow() {
      super.didMoveToWindow()
      guard window != nil else { return }
      TransitionSettled.perform(for: self) { [weak self] in
        guard self?.window != nil else { return }
        self?.action?()
      }
    }
  }
}
