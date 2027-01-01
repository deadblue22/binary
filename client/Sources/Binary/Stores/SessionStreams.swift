import Foundation

extension SessionSummary {
    /// Match the Mac client's background subscriptions. A process left open
    /// or running only housekeeping does not need a transcript stream.
    var needsLiveTranscript: Bool {
        live && requiresHandoff != true && (status.isBusy || queued?.isEmpty == false || hasBackgroundWork)
    }
}

/// One server's open conversation and up to eight other live transcripts.
/// Only the global stream changes which sessions to follow. A delayed
/// transcript snapshot must not restart a session the list already removed.
@MainActor
final class SessionStreams {
    nonisolated static let limit = 8
    private unowned let conn: ServerConnection
    private let grace: Duration
    private var active: [String] = []
    private weak var foreground: SessionController?
    private(set) var background: [SessionController] = []
    private(set) var expiry: [String: Task<Void, Never>] = [:]

    init(conn: ServerConnection, grace: Duration = .seconds(30)) {
        self.conn = conn
        self.grace = grace
    }

    func replace(_ sessions: [String: SessionSummary]) {
        active = sessions.values.filter(\.needsLiveTranscript).sorted { $0.updatedAt > $1.updatedAt }.map(\.id)
        for c in background where sessions[c.id] == nil || sessions[c.id]?.requiresHandoff == true {
            take(c.id)?.stop()
        }
        fill()
    }

    func update(_ session: SessionSummary) {
        let id = session.id
        let busy = session.needsLiveTranscript
        if session.requiresHandoff == true { take(id)?.stop() }
        guard active.contains(id) != busy else { return }
        if busy { active.append(id) } else { active.removeAll { $0 == id } }
        fill()
    }

    func remove(_ id: String) {
        active.removeAll { $0 == id }
        take(id)?.stop()
        fill()
    }

    func open(_ id: String, firstMessage: OutgoingMessage? = nil) -> SessionController {
        if let foreground, foreground.id == id { return foreground }
        let previous = foreground
        let controller = take(id) ?? SessionController(conn: conn, id: id)
        foreground = controller
        controller.show(firstMessage: firstMessage)
        controller.start()
        if let previous { park(previous) }
        fill()
        return controller
    }

    func close(_ controller: SessionController) {
        guard foreground === controller else { return }
        foreground = nil
        park(controller)
        fill()
    }

    private func take(_ id: String) -> SessionController? {
        expiry.removeValue(forKey: id)?.cancel()
        guard let index = background.firstIndex(where: { $0.id == id }) else { return nil }
        return background.remove(at: index)
    }

    private func park(_ controller: SessionController) {
        let id = controller.id
        guard let session = conn.sessions[id], session.requiresHandoff != true, session.state != "external" else {
            controller.stop()
            return
        }
        if background.count == Self.limit {
            // Prefer the turn just left, but never evict running work for an idle view.
            let idle = background.first { expiry[$0.id] != nil }
            if idle == nil && !active.contains(id) { return controller.stop() }
            take((idle ?? background[0]).id)?.stop()
        }
        controller.hide()
        background.append(controller)
    }

    private func fill() {
        for c in background {
            let id = c.id
            if active.contains(id) {
                expiry.removeValue(forKey: id)?.cancel()
            } else if expiry[id] == nil {
                expiry[id] = Task { [weak self, grace] in
                    try? await Task.sleep(for: grace)
                    guard !Task.isCancelled else { return }
                    self?.take(id)?.stop()
                }
            }
        }
        // Keep existing streams stable when more than eight sessions are busy.
        for id in active where id != foreground?.id && !background.contains(where: { $0.id == id }) {
            if background.count == Self.limit {
                guard let idle = background.first(where: { expiry[$0.id] != nil }) else { break }
                take(idle.id)?.stop()
            }
            let c = SessionController(conn: conn, id: id)
            c.hide()
            background.append(c)
            c.start()
        }
    }

    func restart() {
        for c in background { c.stop(); c.start() }
        foreground?.stop()
        foreground?.start()
    }

    func stop() {
        foreground?.stop()
        foreground = nil
        active.removeAll()
        for c in background { take(c.id)?.stop() }
    }
}
