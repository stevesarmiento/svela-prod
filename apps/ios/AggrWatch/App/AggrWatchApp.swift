import AggrAPI
import ClerkKit
import SwiftUI
import UIKit

@main
struct AggrWatchApp: App {
  @State private var environment: AppEnvironment
  @Environment(\.scenePhase) private var scenePhase

  init() {
    Perf.mark("app-init-start")
    #if DEBUG
    FrameMonitor.shared.start()
    #endif
    defer { Perf.mark("app-init-end") }
    AppTypography.configureNavigation()
    #if DEBUG
    if PreviewData.isRunning {
      _environment = State(initialValue: PreviewData.environment(
        state: ProcessInfo.processInfo.arguments.contains("--preview-empty") ? .empty : .populated))
      return
    }
    #endif
    let config = AppConfig.load()
    Clerk.configure(publishableKey: config.clerkPublishableKey)
    let env = AppEnvironment(config: config)
    env.applyLaunchArguments()
    _environment = State(initialValue: env)
  }

  var body: some Scene {
    WindowGroup {
      RootView()
        .environment(environment)
        .preferredColorScheme(.dark)
        .onOpenURL { url in
          Task {
            #if DEBUG
            if environment.convex.isPreview { return }
            #endif
            if (try? await Clerk.shared.handle(url)) == true { return }
            environment.handleDeepLink(url)
          }
        }
        .onChange(of: scenePhase) { _, phase in
          // `.inactive` is Control Centre, a notification banner pulled down, or a glance at the
          // app switcher: the app is still on screen. Only a real trip to the background gives up
          // the price socket and restarts every screen's data on return.
          switch phase {
          case .active: Task { await environment.handleActive() }
          case .background: environment.handleBackground()
          default: break
          }
        }
    }
  }
}
#if DEBUG
#Preview("App") {
  PreviewHost(navigation: false) { _ in RootView() }
}
#endif

/// Native navigation chrome does not always inherit SwiftUI's font design environment.
@MainActor enum AppTypography {
  static func configureNavigation() {
    func rounded(_ style: UIFont.TextStyle) -> UIFont {
      let base = UIFont.preferredFont(forTextStyle: style)
      return UIFont(descriptor: base.fontDescriptor.withDesign(.rounded) ?? base.fontDescriptor, size: 0)
    }
    UINavigationBar.appearance().titleTextAttributes = [.font: rounded(.headline)]
    UINavigationBar.appearance().largeTitleTextAttributes = [.font: rounded(.largeTitle)]
    UIBarButtonItem.appearance().setTitleTextAttributes([.font: rounded(.body)], for: .normal)
  }
}
