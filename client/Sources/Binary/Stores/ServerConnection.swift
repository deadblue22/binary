import Foundation
import Observation
import SwiftUI

struct AgentNotification: Decodable, Sendable, Identifiable {
    let at: Double
    let id: String
    let session: String
    let title: String
    let message: String
    let priority: String?
}

enum ConnectionStatus: Equatable {
    case connecting
    case online
    case offline(String)
}

/// A live connection to one binaryd: server info plus the session list kept
/// current through the global event stream.
@MainActor
@Observable
final class ServerConnection: Identifiable {
    let config: ServerConfig
    let api: APIClient?
    nonisolated var id: UUID { config.id }

    private(set) var status: ConnectionStatus = .connecting
    private(set) var info: ServerInfo?

    func configure(_ agent: AgentKind, enabled: Bool?) async throws {
        let api = try requireAPI()
        let path = "/agents/\(agent.rawValue)"
        let result: AgentList
        if let enabled {
            result = try await api.send("PUT", path, body: ["enabled": enabled])
        } else {
            result = try await api.post(path + "/refresh")
        }
        info?.agents = result.agents
    }

    func configureClaudeSdk(autoUpdate: Bool? = nil) async throws {
        let api = try requireAPI()
        let body = autoUpdate.map { ["autoUpdate": $0] } ?? ["rollback": true]
        let result: AgentList = try await api.send("PUT", "/agents/claude/sdk", body: body)
        info?.agents = result.agents
    }

    func checkUpdates(_ agent: AgentKind? = nil, force: Bool = false) async throws {
        let api = try requireAPI()
        let path = agent.map { "/agents/\($0.rawValue)/check-update" } ?? "/agents/check-updates"
        let result: AgentList = try await api.post(path, query: force ? ["force": "1"] : [:])
        info?.agents = result.agents
    }

    func upgrade(_ agent: AgentKind) async throws {
        let api = try requireAPI()
        let result: AgentList = try await api.post("/agents/\(agent.rawValue)/upgrade")
        info?.agents = result.agents
    }
    /// The account's plan usage on this server (5-hour and weekly windows).
    private(set) var usage: PlanUsage?
    /// Other agents' plan usage on this server (Codex), by agent id.
    private(set) var agentUsage: [String: PlanUsage] = [:]
    /// Each agent's readable plan usage, Claude first.
    var usages: [(agent: AgentKind, usage: PlanUsage)] {
        AgentKind.allCases.compactMap { kind in
            let u = kind == .claude ? usage : agentUsage[kind.rawValue]
            guard let u, u.available, !u.windows.isEmpty else { return nil }
            return (kind, u)
        }
    }
    private(set) var refreshingUsage = false
    @ObservationIgnored private var usageTask: Task<Void, Never>?
    @ObservationIgnored private(set) var sidebarRecency = SidebarRecency()
    private(set) var sessions: [String: SessionSummary] = [:] {
        didSet {
            let names = Set(sessions.values.compactMap(\.group))
            if names != groupNames { groupNames = names }
        }
    }
    /// All group names in use on this server. Kept with the sessions: every
    /// sidebar row's menu reads it, and rescanning per row made each sidebar
    /// rebuild quadratic in the number of sessions.
    private(set) var groupNames: Set<String> = []
    /// Subagent lists, loaded when a session is expanded or opened.
    private(set) var subagents: [String: [SubagentInfo]] = [:]
    /// False once the server answered a subagent request in a way that shows
    /// it predates that feature.
    private(set) var supportsSubagents = true

    private(set) var unread: [AgentNotification] = []
    private(set) var unreadBySession: [String: Int] = [:]
    @ObservationIgnored var onConnected: ((ServerConnection) -> Void)?
    @ObservationIgnored var onAgentNotification: ((ServerConnection, AgentNotification) -> Void)?
    @ObservationIgnored var onInboxChange: (() -> Void)?
    /// Pinned, archived and group order as the server keeps them; nil until it
    /// sends them (older servers never do).
    @ObservationIgnored private(set) var layout: SharedLayout?
    /// Called with the server's layout on connecting and whenever it changes.
    @ObservationIgnored var onLayout: ((ServerConnection, SharedLayout) -> Void)?

    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private(set) lazy var streams = SessionStreams(conn: self)
    /// The app is in the background (iOS), where the system cuts the stream:
    /// that isn't shown as offline, `resume()` connects again quietly.
    @ObservationIgnored var suspended = false

    init(config: ServerConfig) {
        self.config = config
        if let url = URL(string: config.url.trimmingCharacters(in: .whitespaces)), url.scheme != nil {
            api = APIClient(baseURL: url, token: config.token)
        } else {
            api = nil
            status = .offline(tr("Invalid URL"))
        }
        // The list as last seen, so the sidebar fills in before the server answers.
        if let saved = LocalCache.shared.sessions(server: config.id) {
            sessions = Dictionary(saved.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
            groupNames = Set(saved.compactMap(\.group))  // didSet doesn't run in init
        }
    }

    private func saveSessions() {
        LocalCache.shared.storeSessions(server: id, Array(sessions.values))
    }

    @ObservationIgnored private lazy var serverIssueCache = GitHubIssueCache(server: api)
    var githubIssueCache: GitHubIssueCache { info?.githubIssueDetails == true ? serverIssueCache : .direct }

    var displayName: String {
        config.name.isEmpty ? (info?.name ?? config.url) : config.name
    }

    func start() {
        guard let api, task == nil else { return }
        task = Task { [weak self] in
            var delay: UInt64 = 1
            while !Task.isCancelled {
                guard let self else { return }
                do {
                    let info: ServerInfo = try await api.get("/info")
                    try Task.checkCancellation()
                    self.info = info
                    self.onConnected?(self)
                    if let u = info.usage { self.usage = u }
                    if let a = info.agentUsage { self.agentUsage.merge(a) { _, new in new } }
                    self.status = .online
                    self.usageTask?.cancel()
                    self.usageTask = Task { [weak self] in
                        // Plan usage moves slowly; the server caches it for a few minutes too.
                        while !Task.isCancelled {
                            await self?.refreshUsage()
                            try? await Task.sleep(nanoseconds: 300_000_000_000)
                        }
                    }
                    for try await data in api.events("/events") {
                        try Task.checkCancellation()
                        // Only an event says the stream works: with /info
                        // answering and /events failing, starting over here
                        // retried every second for good.
                        delay = 1
                        self.handle(data)
                    }
                } catch is CancellationError {
                    return
                } catch {
                    if Task.isCancelled { return }
                    if !self.suspended { self.status = .offline(error.localizedDescription) }
                }
                try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
                delay = min(delay * 2, 15)
            }
        }
    }

    /// Plan usage, read through GET /usage (the server caches it a few minutes).
    func refreshUsage(force: Bool = false) async {
        struct R: Decodable { var usage: PlanUsage?; var agentUsage: [String: PlanUsage]? }
        guard !refreshingUsage else { return }
        if force { refreshingUsage = true }
        defer { if force { refreshingUsage = false } }
        let query = force ? ["refresh": "1", "probe": "1"] : [:]
        guard let r: R = try? await requireAPI().get("/usage", query: query) else { return }
        if let u = r.usage { usage = u }
        if let a = r.agentUsage { agentUsage.merge(a) { _, new in new } }
    }

    private func stopGlobalStream() {
        usageTask?.cancel()
        usageTask = nil
        task?.cancel()
        task = nil
    }

    func stop() {
        stopGlobalStream()
        streams.stop()
    }

    func reconnect() {
        stopGlobalStream()
        status = .connecting
        start()
        streams.restart()
    }

    /// Back from the background: connects again keeping the status shown, so
    /// the list doesn't blink offline and back. A failure still shows.
    func resume() {
        suspended = false
        stopGlobalStream()
        start()
        streams.restart()
    }

    func replaceInbox(_ notices: [AgentNotification]) {
        unread = notices
        unreadBySession = notices.reduce(into: [:]) { $0[$1.session, default: 0] += 1 }
        onInboxChange?()
    }

    func handle(_ data: Data) {
        let dec = WireDate.decoder
        guard let env = try? dec.decode(EventEnvelope.self, from: data) else { return }
        switch env.type {
        case "agents":
            if let ev = try? dec.decode(AgentList.self, from: data) { info?.agents = ev.agents }
        case "sessions":
            guard let ev = try? dec.decode(SessionsEvent.self, from: data) else { return }
            replaceSessions(ev.sessions)
            streams.replace(sessions)
        case "session":
            guard let ev = try? dec.decode(SessionEvent.self, from: data) else { return }
            upsert(ev.session)
            streams.update(ev.session)
        case "usage":
            struct UsageEvent: Decodable { var usage: PlanUsage }
            if let ev = try? dec.decode(UsageEvent.self, from: data) { usage = ev.usage }
        case "notificationInbox":
            struct Inbox: Decodable { var unread: [AgentNotification] }
            if let inbox = try? dec.decode(Inbox.self, from: data) {
                replaceInbox(inbox.unread)
            }
        case "agentNotification":
            if let ev = try? dec.decode(AgentNotification.self, from: data) { onAgentNotification?(self, ev) }
        case "agentUsage":
            struct AgentUsageEvent: Decodable { var agent: String; var usage: PlanUsage }
            if let ev = try? dec.decode(AgentUsageEvent.self, from: data) { agentUsage[ev.agent] = ev.usage }
        case "layout":
            struct LayoutEvent: Decodable { var layout: SharedLayout }
            if let ev = try? dec.decode(LayoutEvent.self, from: data) { received(ev.layout) }
        case "models":
            struct ModelsEvent: Decodable { var models: [ModelInfo] }
            if let ev = try? dec.decode(ModelsEvent.self, from: data) { info?.models = ev.models }
        case "removed":
            guard let ev = try? dec.decode(RemovedEvent.self, from: data) else { return }
            sidebarRecency.remove(ev.id)
            sessions[ev.id] = nil
            streams.remove(ev.id)
            saveSessions()
        default:
            break
        }
    }

    func replaceSessions(_ snapshot: [SessionSummary]) {
        let next = Dictionary(snapshot.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        sidebarRecency.replace(with: next)
        sessions = next
        saveSessions()
    }

    /// Applies a summary we received from any stream (global or per-session).
    func upsert(_ s: SessionSummary) {
        let old = sessions[s.id]
        if old == s { return }
        sidebarRecency.update(s)
        sessions[s.id] = s
        saveSessions()
    }

    func readNotifications(_ ids: [String]) async throws {
        struct Reply: Decodable { let ok: Bool }
        let _: Reply = try await requireAPI().send("POST", "/notifications/read", body: ["ids": ids])
    }

    private func received(_ l: SharedLayout) {
        layout = l
        onLayout?(self, l)
    }

    /// Sends layout changes made here (PUT /layout).
    func sendLayout(_ u: LayoutUpdate) async {
        struct R: Decodable { var layout: SharedLayout }
        guard let r: R = try? await requireAPI().send("PUT", "/layout", body: u), r.layout != layout else { return }
        received(r.layout)
    }

    /// Tells the server the user has seen the session as it is now, so no
    /// client shows it as unseen (POST /sessions/{id}/seen).
    func markSeen(_ id: String) async {
        guard sessions[id]?.isUnseen == true,
              let r: SessionSummary = try? await requireAPI().post("/sessions/\(id)/seen"),
              var s = sessions[id], s.seenAt != r.seenAt else { return }
        // Only the mark: the rest of this answer may be older than the stream's.
        s.seenAt = r.seenAt
        upsert(s)
    }

    var pendingCount: Int { sessions.values.reduce(0) { $0 + $1.pending } }

    /// Sessions started from the given session (by parentId).
    func children(of id: String) -> [SessionSummary] {
        sessions.values.filter { $0.parentId == id && $0.id != id }
    }

    // MARK: - API

    func requireAPI() throws -> APIClient {
        guard let api else { throw APIError(message: tr("Invalid server address")) }
        return api
    }

    /// Ends the session's Claude Code process (the session stays).
    func stop(_ id: String) async throws {
        let _: OK = try await requireAPI().post("/sessions/\(id)/stop")
    }

    /// Stops one background task of a live session.
    func stopTask(_ id: String, task: String) async throws {
        let _: OK = try await requireAPI().post("/sessions/\(id)/tasks/\(task)/stop")
    }

    func taskOutput(_ id: String, task: String) async throws -> TaskOutput {
        try await requireAPI().get("/sessions/\(id)/tasks/\(task)/output")
    }

    /// Takes a session over from the program running it (POST /sessions/{id}/takeover):
    /// ends that turn and makes this server the holder.
    @discardableResult
    func takeover(_ id: String) async throws -> SessionSummary {
        struct Response: Decodable { var session: SessionSummary }
        let r: Response = try await requireAPI().post("/sessions/\(id)/takeover")
        upsert(r.session)
        return r.session
    }

    /// PATCH /sessions/{id}; returns the updated summary.
    @discardableResult
    func update(_ id: String, _ u: SettingsUpdate) async throws -> SessionSummary {
        let r: UpdateResponse = try await requireAPI().send("PATCH", "/sessions/\(id)", body: u)
        upsert(r.session)
        return r.session
    }

    /// Moves sessions into a group ("" = out of any group).
    func setGroup(_ ids: [String], _ tag: String) async throws {
        for id in ids {
            let s = try await update(id, SettingsUpdate(tag: tag))
            let want = tag.trimmingCharacters(in: .whitespacesAndNewlines)
            if (s.group ?? "") != want {
                throw APIError(message: tr("This server doesn't support groups; it needs a newer binaryd with the tag field"))
            }
        }
    }

    func loadSubagents(_ id: String) async {
        guard supportsSubagents, let api else { return }
        do {
            let r: SubagentsResponse = try await api.get("/sessions/\(id)/subagents")
            // Running first, then newest first (the server lists them oldest first).
            let list = r.subagents.enumerated().sorted { a, b in
                if (a.element.running == true) != (b.element.running == true) {
                    return a.element.running == true
                }
                switch (a.element.startedAt, b.element.startedAt) {
                case let (x?, y?) where x != y: return x > y
                default: return a.offset > b.offset
                }
            }.map(\.element)
            if subagents[id] != list { subagents[id] = list }
        } catch let e as APIError where e.status == 404 || e.status == 405 {
            // Older binaryd: no subagent API. A 404 for one session with a
            // newer server just means it has none.
            if sessions[id]?.subagentCount == nil { supportsSubagents = false }
            subagents[id] = []
        } catch {
            // Keep whatever we had; the row retries on its next refresh.
        }
    }

    /// Sessions whose folder turned out to be missing on this server (checked
    /// when opened, or learned from a failed send).
    private(set) var missingFolders: Set<String> = []

    /// Sessions Binary can show but not drive: they ran elsewhere (SSH) and
    /// their folder isn't on this machine.
    func isViewOnly(_ s: SessionSummary) -> Bool {
        s.sshHost != nil || s.cwdExists == false || missingFolders.contains(s.id)
    }

    func markFolderMissing(_ id: String) { missingFolders.insert(id) }

    /// Checks the folder once when the server doesn't say whether it exists.
    func checkFolder(_ s: SessionSummary) async {
        guard s.cwdExists == nil, s.sshHost == nil, !missingFolders.contains(s.id), !s.cwd.isEmpty else { return }
        do {
            let _: DirListing = try await requireAPI().get("/fs/dirs", query: ["path": s.cwd])
        } catch let e as APIError where e.status == 400 || e.status == 404 {
            // Only the server saying the folder is gone counts; a 404 for the
            // endpoint itself (older or other servers) doesn't.
            if e.message.contains("ENOENT") || e.message.localizedCaseInsensitiveContains("not exist")
                || e.message.localizedCaseInsensitiveContains("no such file") {
                missingFolders.insert(s.id)
            }
        } catch {}
    }

    /// Images in user messages, cached in memory and on disk (keys never
    /// change); nil when the server no longer has it.
    @ObservationIgnored private let imageCache = NSCache<NSString, PlatformImage>()
    @ObservationIgnored private var missingImages: Set<String> = []

    /// A file a message points at, from the server (relative to the session's folder).
    func file(session: String, path: String) async throws -> (Data, String, String?) {
        try await requireAPI().file("/sessions/\(session)/file", query: ["path": path])
    }

    func image(session: String, key: String) async -> PlatformImage? {
        let k = "\(session)/\(key)" as NSString
        if let img = imageCache.object(forKey: k) { return img }
        if missingImages.contains(k as String) { return nil }
        if let data = LocalCache.shared.image(server: id, session: session, key: key), let img = PlatformImage(data: data) {
            imageCache.setObject(img, forKey: k, cost: data.count)
            return img
        }
        do {
            let data = try await requireAPI().data("/sessions/\(session)/images/\(key)")
            guard let img = PlatformImage(data: data) else { return nil }
            imageCache.setObject(img, forKey: k, cost: data.count)
            LocalCache.shared.storeImage(server: id, session: session, key: key, data)
            return img
        } catch let e as APIError where e.status == 404 {
            missingImages.insert(k as String)
            return nil
        } catch {
            return nil
        }
    }

    /// Image bytes as served, for "Open in Preview".
    func imageData(session: String, key: String) async -> Data? {
        if let data = LocalCache.shared.image(server: id, session: session, key: key) { return data }
        return try? await requireAPI().data("/sessions/\(session)/images/\(key)")
    }

    /// Sessions whose messages contain every word of `query`. Empty from
    /// servers without full-text search.
    func searchContent(_ query: String) async throws -> [ContentHit] {
        struct R: Decodable { var results: [ContentHit] }
        do {
            let r: R = try await requireAPI().get("/search", query: ["q": query, "limit": "200"])
            return r.results
        } catch let e as APIError where e.status == 404 {
            return []
        }
    }

    /// Slash commands for a session, or for a folder before its session exists.
    func slashCommands(session: String?, cwd: String?) async -> [SlashCommand]? {
        var q: [String: String] = [:]
        if let session { q["session"] = session } else if let cwd { q["cwd"] = cwd }
        let r: CommandsResponse? = try? await requireAPI().get("/commands", query: q)
        return r?.commands
    }

    /// A session's MCP servers, as its running process reports them.
    func mcpServers(session: String) async throws -> McpResponse {
        try await requireAPI().get("/sessions/\(session)/mcp")
    }

    /// Has a session's running process connect to an MCP server again.
    func reconnectMcp(session: String, name: String) async throws {
        let _: OK = try await requireAPI().post("/sessions/\(session)/mcp/\(name)/reconnect")
    }

    func gitInfo(_ path: String) async -> GitInfo? {
        try? await requireAPI().get("/fs/git", query: ["path": path])
    }

    func subagentEntries(_ id: String, agent: String) async throws -> [Entry] {
        let r: EntriesResponse = try await requireAPI().get("/sessions/\(id)/subagents/\(agent)/entries")
        return r.entries
    }

    func create(_ req: CreateSessionRequest) async throws -> SessionSummary {
        let s: SessionSummary = try await requireAPI().send("POST", "/sessions", body: req)
        upsert(s)
        return s
    }

    func listDirs(_ path: String, hidden: Bool = false) async throws -> DirListing {
        var q = ["path": path]
        if hidden { q["hidden"] = "1" }
        return try await requireAPI().get("/fs/dirs", query: q)
    }

    func recentDirs() async throws -> [String] {
        struct R: Decodable { var dirs: [String] }
        let r: R = try await requireAPI().get("/fs/recent")
        return r.dirs
    }

    func mkdir(_ path: String) async throws -> String {
        struct B: Encodable { var path: String }
        struct R: Decodable { var path: String }
        let r: R = try await requireAPI().send("POST", "/fs/mkdir", body: B(path: path))
        return r.path
    }

    /// Effort levels the given model supports (all levels when unknown).
    func effortLevels(for model: String?) -> [String] {
        info?.levels(model) ?? ["low", "medium", "high", "xhigh", "max"]
    }
}
