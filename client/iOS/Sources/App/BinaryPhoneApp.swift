import SwiftUI
import UIKit
import UserNotifications

@main
struct BinaryPhoneApp: App {
    @UIApplicationDelegateAdaptor(PhoneDelegate.self) private var delegate
    @State private var store = ServerStore()
    @State private var nav = Navigation()
    @State private var appearance = AppearanceStore()
    @State private var organizer = SessionOrganizer()
    @State private var projects = ProjectStore()

    var body: some Scene {
        let _ = appearance.language
        WindowGroup {
            RootView()
                .environment(store)
                .environment(nav)
                .environment(organizer)
                .environment(projects)
                .themed(appearance)
                .preferredColorScheme(appearance.colorScheme)
                .onAppear {
                    PhoneNotifier.shared.attach(store: store, nav: nav)
                    KeyboardDismisser.shared.start()
                    organizer.sync(with: store)
                    projects.sync(with: store)
                    PhoneDebugHooks.run(store: store, nav: nav, appearance: appearance)
                    PerfProbe.shared.start()
                }
        }
    }
}

final class PhoneDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = PhoneNotifier.shared
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken data: Data) {
        PhoneNotifier.shared.register(data.map { String(format: "%02x", $0) }.joined())
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NSLog("APNs registration failed: %@", error.localizedDescription)
    }
}

/// Keeps the live streams running for the short while iOS allows after the
/// app goes to the background, so a turn that ends then still notifies.
@MainActor
final class BackgroundGrace {
    static let shared = BackgroundGrace()
    private var task: UIBackgroundTaskIdentifier = .invalid

    func begin() {
        guard task == .invalid else { return }
        task = UIApplication.shared.beginBackgroundTask(withName: "Live sessions") {
            // Called on the main thread when the time is up.
            MainActor.assumeIsolated { BackgroundGrace.shared.end() }
        }
    }

    func end() {
        guard task != .invalid else { return }
        UIApplication.shared.endBackgroundTask(task)
        task = .invalid
    }
}

/// Posts a notification when a session needs approval, finishes or fails
/// while the app is in the background (as long as iOS keeps it running), and
/// keeps the app icon badge at the number of pending approvals.
@MainActor
final class PhoneNotifier: NSObject, UNUserNotificationCenterDelegate {
    static let shared = PhoneNotifier()
    private weak var store: ServerStore?
    private weak var nav: Navigation?
    private var attached = false
    private var pendingSelection: SessionRef?
    private var token: String?
    private var registered = Set<UUID>()
    private var requests: [UUID: Task<Void, Never>] = [:]
    /// Set from the scene phase: notifications are only for when the app isn't in front.
    var active = true

    func attach(store: ServerStore, nav: Navigation) {
        self.store = store
        self.nav = nav
        if let ref = pendingSelection {
            nav.selection = ref
            pendingSelection = nil
        }
        guard !attached else { return }
        attached = true
        store.onTransition = { [weak self] conn, old, new in self?.transition(conn, old, new) }
        let center = UNUserNotificationCenter.current()
        guard DebugHooks.env["BINARY_NO_NOTIFICATIONS"] != "1" else { return }
        store.onAgentNotification = { [weak self] conn, ev in self?.agentNotification(conn, ev) }
        store.onConnected = { [weak self] conn in self?.sync(conn) }
        store.onRemoving = { [weak self] conn in self?.sync(conn, remove: true) }
        Task {
            if (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) == true {
                #if BINARY_APNS
                UIApplication.shared.registerForRemoteNotifications()
                #endif
            }
        }
    }

    func register(_ token: String) {
        self.token = token
        for conn in store?.orderedConnections ?? [] { sync(conn) }
    }

    private var previews = UserDefaults.standard.bool(forKey: "agentPreviews")

    func updatePreviews(_ enabled: Bool) {
        previews = enabled
        for conn in store?.orderedConnections ?? [] { sync(conn) }
    }

    private func agentNotification(_ conn: ServerConnection, _ ev: AgentNotification) {
        guard !registered.contains(conn.id) else { return } // APNs delivers this one.
        let content = UNMutableNotificationContent()
        content.title = tr(ev.priority == "high" ? "Agent needs attention" : "Agent update")
        content.subtitle = previews ? ev.title : ""
        content.body = previews ? ev.message : tr("Open Binary to view the session.")
        content.sound = .default
        content.userInfo = ["server": conn.id.uuidString, "session": ev.session, "agentNotification": ev.id]
        let req = UNNotificationRequest(identifier: ev.id, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }

    private func sync(_ conn: ServerConnection, remove: Bool = false) {
        let id = conn.id
        requests[id]?.cancel()
        guard let token, let api = conn.api, let topic = conn.info?.pushTopic,
              topic == Bundle.main.bundleIdentifier else {
            registered.remove(id)
            return
        }
        struct Registration: Encodable { let server: String; let token: String; let agentPreviews: Bool }
        let body = Registration(server: id.uuidString, token: token, agentPreviews: previews)
        struct Reply: Decodable { var registered: Bool }
        if remove {
            registered.remove(id)
            Task { let _: Reply? = try? await api.send("DELETE", "/push", body: body) }
            return
        }
        requests[id] = Task {
            let reply: Reply? = try? await api.send("PUT", "/push", body: body)
            guard !Task.isCancelled else { return }
            requests[id] = nil
            if reply?.registered == true { registered.insert(id) }
            else { registered.remove(id) }
        }
    }

    private func transition(_ conn: ServerConnection, _ old: SessionSummary?, _ new: SessionSummary) {
        updateBadge()
        guard let old, !active, !registered.contains(conn.id) else { return }
        if new.pending > old.pending {
            post(conn, new, title: tr("Needs approval"), body: new.activity ?? new.title)
        } else if old.status.isBusy && new.status == .idle && new.live {
            post(conn, new, title: tr("Finished"), body: new.lastSummary ?? new.preview ?? new.title)
        } else if new.status == .error && old.status != .error {
            post(conn, new, title: tr("Error"), body: new.error ?? new.title)
        }
    }

    private func post(_ conn: ServerConnection, _ s: SessionSummary, title: String, body: String) {
        let content = UNMutableNotificationContent()
        content.title = "\(title) · \(s.title)"
        content.subtitle = "\(conn.displayName) · \(s.project)"
        content.body = body
        content.sound = .default
        content.userInfo = ["server": conn.id.uuidString, "session": s.id]
        let req = UNNotificationRequest(identifier: "\(s.id)-\(title)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }

    func updateBadge() {
        let total = store?.orderedConnections.reduce(0) { $0 + $1.pendingCount } ?? 0
        UNUserNotificationCenter.current().setBadgeCount(total)
    }

    // Completion-handler variants, not `async`: the async ones hand the
    // completion back to UIKit from a cooperative-pool thread, and UIKit
    // asserts it's on the main thread (opening a notification crashed).
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        let server = (info["server"] as? String).flatMap(UUID.init(uuidString:))
        let session = info["session"] as? String
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                if let server, let session {
                    let ref = SessionRef(server: server, session: session)
                    if let nav = self.nav { nav.selection = ref }
                    else { self.pendingSelection = ref }
                }
            }
            completionHandler()
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        let remote = notification.request.trigger is UNPushNotificationTrigger
        let info = notification.request.content.userInfo
        let agentAlert = info["agentNotification"] != nil
        let server = (info["server"] as? String).flatMap(UUID.init(uuidString:))
        let session = info["session"] as? String
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                let selected = self.nav?.selection
                let viewing = selected?.server == server && selected?.session == session
                let suppress = self.active && (agentAlert ? viewing : remote)
                completionHandler(suppress ? [] : [.banner, .sound])
            }
        }
    }
}
