import Foundation
import Observation

struct EnvVar: Codable, Hashable, Identifiable, Sendable {
    var id = UUID()
    var key: String
    var value: String

    /// Letters, digits and underscores, not starting with a digit.
    static func isValidName(_ k: String) -> Bool {
        guard let first = k.unicodeScalars.first, !CharacterSet.decimalDigits.contains(first) else { return false }
        return k.unicodeScalars.allSatisfy { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "_") }
    }
}

/// A place to start sessions: a folder on a server, plus how to start there
/// (branch, worktree, environment variables). Kept on the server it belongs
/// to, so every client has the same (`ProjectStore.sync`).
struct Project: Codable, Hashable, Identifiable, Sendable {
    var id = UUID()
    var name: String
    var server: UUID
    var folder: String
    /// Branch to start from; nil means whatever is checked out.
    var branch: String?
    var worktree = false
    var env: [EnvVar] = []
    /// New-session settings: what the last session started here used, or
    /// what was set in the project editor. Empty means the server default.
    var model = ""
    var effort = ""
    var permissionMode = ""
    var preferredAgent: String?
    var agentDefaults: [String: AgentPreferences]?
    var starred = false
    var lastUsed: Date?

    init(name: String, server: UUID, folder: String) {
        self.name = name
        self.server = server
        self.folder = folder
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(UUID.self, forKey: .id) ?? UUID()
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        server = try c.decode(UUID.self, forKey: .server)
        folder = try c.decodeIfPresent(String.self, forKey: .folder) ?? ""
        branch = try c.decodeIfPresent(String.self, forKey: .branch)
        worktree = try c.decodeIfPresent(Bool.self, forKey: .worktree) ?? false
        env = try c.decodeIfPresent([EnvVar].self, forKey: .env) ?? []
        model = try c.decodeIfPresent(String.self, forKey: .model) ?? ""
        effort = try c.decodeIfPresent(String.self, forKey: .effort) ?? ""
        permissionMode = try c.decodeIfPresent(String.self, forKey: .permissionMode) ?? ""
        preferredAgent = try c.decodeIfPresent(String.self, forKey: .preferredAgent)
        agentDefaults = try c.decodeIfPresent([String: AgentPreferences].self, forKey: .agentDefaults)
        starred = try c.decodeIfPresent(Bool.self, forKey: .starred) ?? false
        lastUsed = try c.decodeIfPresent(Date.self, forKey: .lastUsed)
    }

    var startConfig: StartConfig {
        get {
            var v = StartConfig(branch: branch, worktree: worktree, model: model, effort: effort, permissionMode: permissionMode)
            v.agentDefaults = agentDefaults
            v.select(AgentKind(rawValue: preferredAgent ?? "") ?? .claude)
            return v
        }
        set {
            branch = newValue.branch
            worktree = newValue.worktree
            preferredAgent = newValue.agent
            var saved = newValue
            saved.select(.claude)
            model = saved.model
            effort = saved.effort
            permissionMode = saved.permissionMode
            agentDefaults = saved.agentDefaults
        }
    }

    var envDictionary: [String: String] {
        Dictionary(env.filter { !$0.key.isEmpty }.map { ($0.key, $0.value) }, uniquingKeysWith: { _, b in b })
    }

    static func defaultName(for folder: String) -> String {
        let last = (folder as NSString).lastPathComponent
        return last.isEmpty ? folder : last
    }
}

/// Where a new session starts: a saved project, or just a folder.
struct StartTarget: Codable, Hashable {
    var server: UUID
    var folder: String
    var project: UUID?
}

/// How a new session starts in a project or folder.
struct StartConfig: Codable, Hashable, Sendable {
    var agent: String?
    var agentDefaults: [String: AgentPreferences]?
    var provider: AgentKind { AgentKind(rawValue: agent ?? "") ?? .claude }

    mutating func select(_ kind: AgentKind) {
        guard kind != provider else { return }
        var values = agentDefaults ?? [:]
        values[provider.rawValue] = AgentPreferences(model: model, effort: effort, permissionMode: permissionMode)
        let selected = values[kind.rawValue] ?? AgentPreferences()
        agentDefaults = values
        agent = kind == .claude ? nil : kind.rawValue
        model = selected.model
        effort = selected.effort
        permissionMode = selected.permissionMode
    }
    var branch: String?
    var worktree = false
    var model = ""
    var effort = ""
    var permissionMode = ""
}

/// projects.json next to servers.json; new-session.json keeps the last
/// place a session was started and the settings used in plain folders.
private struct StartMemory: Codable {
    var last: StartTarget?
    var folders: [String: StartConfig] = [:]
    /// Recent folders removed from the project list, as `ProjectStore.key`.
    var hidden: [String] = []

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        last = try c.decodeIfPresent(StartTarget.self, forKey: .last)
        folders = try c.decodeIfPresent([String: StartConfig].self, forKey: .folders) ?? [:]
        hidden = try c.decodeIfPresent([String].self, forKey: .hidden) ?? []
    }
}

/// projects.json next to servers.json, a copy of what the servers keep;
/// projects-sync.json says when each server's list last changed.
@MainActor
@Observable
final class ProjectStore {
    private(set) var projects: [Project] = []
    private var memory = StartMemory()
    private let fileURL = ClientFiles.url("projects.json")
    private let memoryURL = ClientFiles.url("new-session.json")
    private let syncURL = ClientFiles.url("projects-sync.json")
    /// Per server id: when its projects last changed here or were taken from
    /// it (ms, as the server stamps them). No entry: never synced.
    @ObservationIgnored private var syncedAt: [String: Double] = [:]
    @ObservationIgnored private weak var store: ServerStore?

    init() {
        if let data = try? Data(contentsOf: memoryURL), let m = try? JSONDecoder().decode(StartMemory.self, from: data) {
            memory = m
        }
        if let data = try? Data(contentsOf: syncURL), let s = try? JSONDecoder().decode([String: Double].self, from: data) {
            syncedAt = s
        }
        guard let data = try? Data(contentsOf: fileURL) else { return }
        let dec = JSONDecoder()
        dec.dateDecodingStrategy = .iso8601
        projects = (try? dec.decode([Project].self, from: data)) ?? []
    }

    /// Where the last new session was started.
    var lastTarget: StartTarget? { memory.last }

    /// The settings a new session in this project or folder starts with.
    func config(for t: StartTarget) -> StartConfig {
        if let p = project(t.project) ?? project(server: t.server, folder: t.folder) { return p.startConfig }
        return memory.folders[Self.key(t)] ?? StartConfig()
    }

    /// A session was started here with these settings: they become the
    /// defaults for the next one, and this the default place.
    func remember(_ t: StartTarget, _ c: StartConfig) {
        if let i = projects.firstIndex(where: { $0.id == t.project || ($0.server == t.server && $0.folder == t.folder) }) {
            projects[i].startConfig = c
            projects[i].lastUsed = Date()
            persist()
            changed(projects[i].server)
        } else {
            memory.folders[Self.key(t)] = c
        }
        // A folder sessions start in again is back in the list.
        memory.hidden.removeAll { $0 == Self.key(t) }
        memory.last = t
        persistMemory()
    }

    /// A place was picked for a new session, from the sidebar's + or the
    /// project list: the next one starts there too, even if this one is
    /// left without a message. Its settings are kept only once one is sent.
    func rememberPlace(_ t: StartTarget) {
        guard memory.last != t else { return }
        memory.last = t
        persistMemory()
    }

    private static func key(_ t: StartTarget) -> String { key(t.server, t.folder) }
    private static func key(_ server: UUID, _ folder: String) -> String { "\(server.uuidString)|\(folder)" }

    // MARK: Recent folders

    /// The server's recent folders minus those removed from the list on this
    /// client.
    func shownRecent(_ dirs: [String], on server: UUID) -> [String] {
        let hidden = Set(memory.hidden)
        return dirs.filter { !hidden.contains(Self.key(server, $0)) }
    }

    /// Takes a recent folder out of the project list on this client, until
    /// it's shown again or a session starts there.
    func hideRecent(server: UUID, folder: String) {
        let k = Self.key(server, folder)
        guard !memory.hidden.contains(k) else { return }
        memory.hidden.append(k)
        persistMemory()
    }

    /// Puts the server's removed recent folders back in the list.
    func showHiddenRecent(on server: UUID) {
        let prefix = server.uuidString + "|"
        guard memory.hidden.contains(where: { $0.hasPrefix(prefix) }) else { return }
        memory.hidden.removeAll { $0.hasPrefix(prefix) }
        persistMemory()
    }

    private func persistMemory() {
        guard let data = try? JSONEncoder().encode(memory) else { return }
        ClientFiles.write(data, to: memoryURL)
    }

    /// Starred projects in the order they were starred; ⌥⌘1…9 pick the first nine.
    var favorites: [Project] { projects.filter(\.starred) }

    /// A server's projects as the sidebar groups sessions by them: the names,
    /// and the starred ones in the order they were starred.
    func sidebarProjects(on server: UUID) -> SidebarProjects {
        var out = SidebarProjects()
        for p in projects where p.server == server {
            let f = ProjectGroup.folder(of: p.folder)
            if out.names[f] == nil, !p.name.isEmpty { out.names[f] = p.name }
            if p.starred, !out.starred.contains(f) { out.starred.append(f) }
        }
        return out
    }

    /// The project a sidebar section stands for (`ProjectGroup.folder`).
    func project(server: UUID, section folder: String) -> Project? {
        projects.first { $0.server == server && ProjectGroup.folder(of: $0.folder) == folder }
    }

    /// A folder as a new project, with the settings sessions there were last
    /// started with.
    func draft(server: UUID, folder: String) -> Project {
        var p = Project(name: Project.defaultName(for: folder), server: server, folder: folder)
        p.startConfig = config(for: StartTarget(server: server, folder: folder, project: nil))
        return p
    }

    /// Stars or unstars a sidebar section's project; starring a folder that
    /// isn't one saves it as a project.
    func setStarred(server: UUID, section folder: String, _ on: Bool) {
        if let p = project(server: server, section: folder) {
            setStarred(p.id, on)
        } else if on {
            var p = draft(server: server, folder: folder)
            p.starred = true
            save(p)
        }
    }

    func projects(on server: UUID) -> [Project] {
        projects.filter { $0.server == server }
            .sorted { ($0.lastUsed ?? .distantPast, $1.name) > ($1.lastUsed ?? .distantPast, $0.name) }
    }

    func project(_ id: UUID?) -> Project? { id.flatMap { i in projects.first { $0.id == i } } }

    func project(server: UUID, folder: String) -> Project? {
        projects.first { $0.server == server && $0.folder == folder }
    }

    func save(_ p: Project) {
        let old = project(p.id)?.server
        if let i = projects.firstIndex(where: { $0.id == p.id }) {
            projects[i] = p
        } else {
            projects.append(p)
        }
        persist()
        if let old, old != p.server { changed(old) }
        changed(p.server)
    }

    func delete(_ id: UUID) {
        guard let server = project(id)?.server else { return }
        projects.removeAll { $0.id == id }
        persist()
        changed(server)
    }

    func setStarred(_ id: UUID, _ on: Bool) {
        guard let i = projects.firstIndex(where: { $0.id == id }) else { return }
        var p = projects.remove(at: i)
        p.starred = on
        // Newly starred ones go last so existing shortcuts keep their number.
        projects.append(p)
        persist()
        changed(p.server)
    }

    func markUsed(_ id: UUID) {
        guard let i = projects.firstIndex(where: { $0.id == id }) else { return }
        projects[i].lastUsed = Date()
        persist()
        changed(projects[i].server)
    }

    // MARK: Sync with servers

    /// Follows the servers' projects from now on, and catches up with those
    /// already received.
    func sync(with store: ServerStore) {
        self.store = store
        store.observeLayouts { [weak self] conn, l in self?.merge(conn.id, l) }
    }

    /// Takes a server's projects when they changed after ours; sends ours when
    /// newer. The first time, projects only this client has are added to the
    /// server's rather than dropped, and a star on either side stays.
    private func merge(_ server: UUID, _ remote: SharedLayout) {
        guard let theirs = remote.projects else { return }
        let theirAt = remote.at.projects ?? 0
        let key = server.uuidString
        let mine = projects.filter { $0.server == server }.map(Self.shared)
        if let at = syncedAt[key] {
            if theirAt > at {
                replace(server, mine: mine, with: theirs)
                syncedAt[key] = theirAt
                persistSync()
            } else if theirAt < at {
                push(server)
            }
            return
        }
        var merged = theirs
        for p in mine {
            if let i = theirs.firstIndex(where: { $0.id == p.id || $0.folder == p.folder }) {
                if p.starred { merged[i].starred = true }
            } else {
                merged.append(p)
            }
        }
        replace(server, mine: mine, with: merged)
        syncedAt[key] = merged == theirs ? theirAt : SessionOrganizer.stamp(after: theirAt)
        persistSync()
        if merged != theirs { push(server) }
    }

    private func replace(_ server: UUID, mine: [SharedProject], with list: [SharedProject]) {
        guard list != mine else { return }
        projects = projects.filter { $0.server != server } + list.compactMap { Self.project($0, on: server) }
        persist()
    }

    /// A server's projects changed here: stamp them and send them. Before the
    /// first sync there's nothing to stamp; that sync adds them.
    private func changed(_ server: UUID) {
        let key = server.uuidString
        guard let at = syncedAt[key] else { return }
        let known = store?.connection(server)?.layout?.at.projects ?? 0
        syncedAt[key] = SessionOrganizer.stamp(after: max(at, known))
        persistSync()
        push(server)
    }

    /// Sends to servers that keep projects; older ones don't.
    private func push(_ server: UUID) {
        guard let c = store?.connection(server), c.layout?.projects != nil, let at = syncedAt[server.uuidString] else { return }
        let list = projects.filter { $0.server == server }.map(Self.shared)
        Task { await c.sendLayout(LayoutUpdate(projects: list, at: ["projects": at])) }
    }

    private static func shared(_ p: Project) -> SharedProject {
        var s = SharedProject(id: p.id.uuidString)
        s.name = p.name
        s.folder = p.folder
        s.branch = p.branch
        s.worktree = p.worktree
        s.env = p.env.map { SharedProject.Env(key: $0.key, value: $0.value) }
        s.preferredAgent = p.preferredAgent
        s.agentDefaults = p.agentDefaults
        s.model = p.model
        s.effort = p.effort
        s.permissionMode = p.permissionMode
        s.starred = p.starred
        s.lastUsed = p.lastUsed.map { ($0.timeIntervalSince1970 * 1000).rounded() }
        return s
    }

    private static func project(_ s: SharedProject, on server: UUID) -> Project? {
        guard let id = UUID(uuidString: s.id) else { return nil }
        var p = Project(name: s.name, server: server, folder: s.folder)
        p.id = id
        p.branch = s.branch
        p.worktree = s.worktree
        p.env = s.env.map { EnvVar(key: $0.key, value: $0.value) }
        p.preferredAgent = s.preferredAgent
        p.agentDefaults = s.agentDefaults
        p.model = s.model
        p.effort = s.effort
        p.permissionMode = s.permissionMode
        p.starred = s.starred
        p.lastUsed = s.lastUsed.map { Date(timeIntervalSince1970: $0 / 1000) }
        return p
    }

    private func persistSync() {
        guard let data = try? JSONEncoder().encode(syncedAt) else { return }
        ClientFiles.write(data, to: syncURL)
    }

    private func persist() {
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        enc.dateEncodingStrategy = .iso8601
        guard let data = try? enc.encode(projects) else { return }
        ClientFiles.write(data, to: fileURL)
    }
}
