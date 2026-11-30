import AggrAPI
import ClerkKit
import SwiftUI

/// Auth gate: Clerk loading → spinner; no user → Login; user → main tabs.
/// Also drives the `users:upsertCurrentUser` bootstrap whenever Convex auth becomes live.
struct RootView: View {
  @Environment(AppEnvironment.self) private var env
  private var clerk: ClerkSessionStore { env.clerkSession }

  var body: some View {
    Group {
      if !clerk.isLoaded {
        RingLoader("Loading…", size: .large)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .background(Theme.background)
      } else if clerk.user == nil && !bypass {
        LoginView()
      } else if !bypass && !env.isReadyForUserData {
        ConnectingAccountView()
      } else {
        MainTabView()
          .environment(env.toasts)
      }
    }
    .fontDesign(.rounded)
    .tint(Theme.accent)
    .task(id: BootstrapKey(userId: clerk.user?.id, convexStatus: env.convex.authStatus)) {
      #if DEBUG
      if env.convex.isPreview { return }
      #endif
      await env.synchronizeUserSession()
      guard !Task.isCancelled else { return }
      await env.userBootstrap.bootstrapIfNeeded()
    }
  }

  private var bypass: Bool {
    #if DEBUG
    env.debugBypassAuth
    #else
    false
    #endif
  }

  private struct BootstrapKey: Equatable {
    var userId: String?
    var convexStatus: ConvexAuthStatus
  }
}

/// The moment between a restored session and its data. Every cold start passes through here, so
/// it is only a loader: the ways out (retry, sign out) appear when the connection has failed or
/// has taken long enough that something is probably wrong.
private struct ConnectingAccountView: View {
  @Environment(AppEnvironment.self) private var env
  @State private var isSlow = false

  var body: some View {
    let error = env.userBootstrap.lastError
    VStack(spacing: 16) {
      if let error {
        ContentUnavailableView("Couldn’t load your account", systemImage: "exclamationmark.triangle", description: Text(error))
      } else {
        RingLoader("Connecting your account…")
      }
      if error != nil || isSlow {
        Button { Task { await env.retryUserData() } } label: {
          // The prominent style fills with the accent, which is white: the label must be dark.
          Text("Retry").foregroundStyle(.black)
        }
          .buttonStyle(.glassProminent)
          .disabled(env.userBootstrap.isLoading)
          .transition(.opacity)
        Button("Sign out") { Task { _ = await env.signOut() } }
          .buttonStyle(.glass)
          .transition(.opacity)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Theme.background)
    .animation(.easeOut(duration: 0.2), value: error != nil || isSlow)
    .task {
      try? await Task.sleep(for: .seconds(6))
      if !Task.isCancelled { isSlow = true }
    }
  }
}

#if DEBUG
#Preview("Signed in") {
  PreviewHost(navigation: false) { _ in RootView() }
}
#Preview("Signed out") {
  PreviewHost(signedIn: false, navigation: false) { _ in RootView() }
}
#endif
