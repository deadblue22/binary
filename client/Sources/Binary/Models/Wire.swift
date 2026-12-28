import Foundation

// Types mirroring binaryd's JSON API (see docs/DESIGN.md).

struct ServerInfo: Decodable, Sendable {
    var agents: [AgentInfo]?
    var fastMode: Bool?
    var githubIssueDetails: Bool?
    var pushTopic: String? = nil
    var name: String
    var hostname: String
    var os: String
    var arch: String
    var version: String
    var claudePath: String
    var claudeVersion: String
    var home: String
    var models: [ModelInfo]
    var effortLevels: [String]
    var permissionModes: [String]
    var defaultPermissionMode: String
    /// Newer servers: the account's plan usage as last read.
    var usage: PlanUsage?
    /// Newer servers: other agents' plan usage (Codex), by agent id.
    var agentUsage: [String: PlanUsage]?
}

/// The account's plan usage windows (5 hours, 7 days, per model), as Claude Code's /usage reports them.
struct PlanUsage: Codable, Hashable, Sendable {
    struct Window: Codable, Hashable, Sendable {
        var kind: String
        var percent: Double
        var resetsAt: String?
    }
    var available: Bool
    var windows: [Window]
    var at: String
    /// The subscription (pro, max, plus, ...), when the server reports it.
    var plan: String?

    func window(_ kind: String) -> Window? { windows.first { $0.kind == kind } }
}

/// How full a session's context window was after its latest turn.
struct ContextUsage: Codable, Hashable, Sendable {
    var percent: Double
    var tokens: Int
    var max: Int
}

struct ModelInfo: Codable, Hashable, Identifiable, Sendable {
    var value: String
    var displayName: String
    var description: String?
    var supportsFastMode: Bool?
    var isDefault: Bool?
    var resolvedModel: String?
    var supportedEffortLevels: [String]?
    var id: String { value }
}

enum SessionState: String, Sendable {
    case idle, starting, running, waiting, error, external

    var label: String {
        switch self {
        case .idle: return tr("Idle")
        case .starting: return tr("Starting")
        case .running: return tr("Running")
        case .waiting: return tr("Waiting for approval")
        case .error: return tr("Error")
        case .external: return tr("Running elsewhere")
        }
    }

    var isBusy: Bool { self == .running || self == .starting || self == .waiting }
}

struct SessionSummary: Codable, Identifiable, Hashable, Sendable {
    var agent: String?
    var agentSource: String?
    var requiresHandoff: Bool?
    var agentOptions: AgentOptions?
    var provider: AgentKind { AgentKind(rawValue: agent ?? "") ?? .claude }
    var nativeID: String {
        let prefix = provider.rawValue + "-"
        return provider != .claude && id.hasPrefix(prefix) ? String(id.dropFirst(prefix.count)) : id
    }
    var id: String
    var title: String
    var cwd: String
    var project: String
    var gitBranch: String?
    var entrypoint: String?
    var createdAt: Date
    var updatedAt: Date
    var state: String
    var live: Bool
    var pid: Int?
    var activity: String?
    var lastSummary: String?
    var preview: String?
    var fastMode: Bool?
    var model: String?
    var effort: String?
    var permissionMode: String
    var lastModel: String?
    /// The effort Claude Code applied on the latest turn, after its own
    /// defaults and model limits: what Default came to.
    var appliedEffort: String?
    /// Newer servers: context window use after the latest turn Binary ran.
    var context: ContextUsage?
    /// Newer servers: background work of the live process (shells, subagents, monitors…).
    var tasks: [BackgroundTask]?
    /// Newer servers: when an idle live process gets closed by the idle timeout.
    var closesAt: Date?
    var pending: Int
    var costUsd: Double?
    var messages: Int
    var managed: Bool
    var error: String?
    // Newer servers only; older ones leave these out.
    var tag: String?
    var parentId: String?
    var subagentCount: Int?
    var swarm: SwarmStatus?
    /// Worktree path when the session runs in one.
    var worktree: String?
    /// Set for sessions that ran over SSH from Claude desktop.
    var sshHost: String?
    /// False when the session's folder doesn't exist on the server's machine.
    var cwdExists: Bool?
    /// The main repository when the folder is a git worktree (newer servers).
    var mainDir: String?
    /// How far the user has looked at it on any client (newer servers).
    var seenAt: Date?
    /// The folder the sidebar groups the session under.
    var projectDir: String { mainDir ?? cwd }
    /// Changed since the user last looked at it on any client; false on
    /// servers that don't track that.
    var isUnseen: Bool { seenAt.map { updatedAt > $0 } ?? false }
    /// For state "external": which program also has the session open and
    /// whether a turn is running there (newer servers only).
    var external: ExternalHold?
    /// Messages waiting for the other program's turn to end; the server sends
    /// them in order (newer servers).
    var queued: [QueuedMessage]?

    var status: SessionState {
        // Older servers and cached lists marked all read-only history as external.
        // Preserve real external holds and legacy Claude sessions.
        if state == "external", requiresHandoff == true, external == nil { return .idle }
        return SessionState(rawValue: state) ?? .idle
    }
    /// The group (tag) name, nil when ungrouped.
    var group: String? {
        guard let t = tag?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
        return t
    }

    /// Continues the session in a terminal on its machine.
    var resumeCommand: String {
        let command = provider == .codex ? "codex resume" : provider == .agy ? "agy --resume" : "claude --resume"
        return "cd \(shellQuote(cwd)) && \(command) \(nativeID)"
    }
}

func shellQuote(_ s: String) -> String {
    if s.allSatisfy({ $0.isLetter || $0.isNumber || "/._-~".contains($0) }) { return s }
    return "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

/// Another program has the session open.
struct ExternalHold: Codable, Hashable, Sendable {
    /// A turn is in progress there.
    var busy: Bool
    /// Only a background task (dev server, watcher) keeps it busy; the turn
    /// has ended, so it counts as idle.
    var background: Bool?
    /// "desktop", "tmux", "terminal", "ide" or "other".
    var holder: String

    /// A turn is running there right now: messages sent here wait for it.
    var working: Bool { busy && background != true }

    /// What it is doing there, for the info panel and tooltips.
    var activityName: String {
        if working { return tr("working") }
        return background == true ? tr("background task") : tr("idle")
    }

    var holderName: String {
        switch holder {
        case "desktop": return tr("the Claude desktop app")
        case "tmux": return "tmux"
        case "terminal": return tr("a terminal")
        case "ide": return tr("an IDE")
        default: return tr("another program")
        }
    }

    /// Short form for pills and the info panel.
    var shortName: String {
        switch holder {
        case "desktop": return tr("Claude desktop")
        case "tmux": return "tmux"
        case "terminal": return tr("Terminal")
        case "ide": return "IDE"
        default: return tr("another app")
        }
    }

    var icon: String {
        switch holder {
        case "desktop": return "macwindow"
        case "tmux": return "rectangle.split.3x1"
        case "terminal": return "terminal"
        case "ide": return "chevron.left.forwardslash.chevron.right"
        default: return "app.dashed"
        }
    }
}

extension SessionSummary {
    /// The state as shown: a session another program has open looks idle
    /// unless a turn is running there, and one whose turn has ended still
    /// counts as working while a subagent or workflow it started runs on.
    var shownState: SessionState {
        var s = status
        if s == .external, let x = external { s = x.working ? .external : .idle }
        guard s == .idle, agentTasks > 0 else { return s }
        return hold == nil ? .running : .external
    }

    /// Held by another program (newer servers say which).
    var hold: ExternalHold? { status == .external ? external : nil }

    var fromOtherApp: Bool {
        guard pending == 0, requiresHandoff != true else { return false }
        if state == "external" && shownState == .external { return true }
        return provider == .claude && agentSource == "External" && !live &&
            queued?.isEmpty != false && shownState == .idle
    }

    /// Imported history from another client (not started in Binary).
    var isExternalHistory: Bool { requiresHandoff == true && agentSource != "Binary" }

    /// Status in words. A turn running elsewhere names the program.
    var statusText: String {
        if requiresHandoff == true {
            return agentSource == "Binary" ? tr("Interrupted session") : tr("External history")
        }
        let shown = shownState
        if let x = hold {
            return shown == .external ? tr("Working in \(x.shortName)") : SessionState.idle.label
        }
        if shown == .running && status == .idle {
            let n = agentTasks
            return tr("\(n) subagent\(n == 1 ? "" : "s") running")
        }
        return status.label
    }

    /// "Held by Claude desktop · idle" for tooltips.
    var holdText: String? {
        hold.map { tr("Held by \($0.shortName) · \($0.activityName)") }
    }
}

/// A message the server holds until the other program's turn ends.
struct BackgroundTask: Codable, Identifiable, Hashable, Sendable {
    var id: String
    /// shell, subagent, monitor, workflow…
    var type: String
    var description: String
    var agentType: String?
    /// Housekeeping such as watchers: not activity.
    var ambient: Bool?
    var startedAt: Date?
}

extension SessionSummary {
    /// Background tasks that are real work, not housekeeping.
    var busyTasks: [BackgroundTask] { (tasks ?? []).filter { $0.ambient != true } }

    /// Subagents and workflows still running in the background: Claude's own
    /// work, unlike a shell or monitor it left behind.
    var agentTasks: Int { busyTasks.filter { $0.type == "subagent" || $0.type == "workflow" }.count }

    /// Idle, but a background shell, monitor or agent still runs: worth a look,
    /// unlike a process that is merely open.
    var hasBackgroundWork: Bool { !busyTasks.isEmpty }
}

struct QueuedMessage: Codable, Identifiable, Hashable, Sendable {
    var id: String
    /// Up to 200 characters of the message.
    var text: String?
    /// Number of images.
    var images: Int?
    var at: String?
}

/// A subagent run inside a session (GET /sessions/{id}/subagents).
struct SwarmStatus: Codable, Hashable, Sendable {
    var running: Int
    var waiting: Int
    var idle: Int
    var stopped: Int
    var boardSeq: Int?
    var waitSince: Int?
    var lastReadSeq: Int?
    var updatedAt: Double?

    var summary: String {
        var parts = [tr("\(running) running")]
        if waiting > 0 { parts.append(tr("\(waiting) waiting")) }
        if idle > 0 { parts.append(tr("\(idle) idle")) }
        if stopped > 0 { parts.append(tr("\(stopped) stopped")) }
        return parts.joined(separator: " · ")
    }

    var warning: String? {
        guard let waitSince, let boardSeq, waitSince > boardSeq else { return nil }
        let hint = tr("Coordinator waiting after #\(waitSince), but the latest board message is #\(boardSeq).")
        return hint + (lastReadSeq.map { " " + tr("Read through #\($0).") } ?? "")
    }
}

struct SubagentInfo: Decodable, Identifiable, Hashable, Sendable {
    var id: String
    var title: String?
    var entries: Int?
    var startedAt: Date?
    /// Last activity (newer servers); falls back to startedAt.
    var updatedAt: Date?
    /// The full prompt the subagent got (newer servers, up to 4000 chars).
    var prompt: String?
    /// Still working (newer servers).
    var running: Bool?
    var swarmState: String?

    var shortTitle: String {
        guard let title, !title.isEmpty else { return "Subagent" }
        if title.hasPrefix("Swarm Worker ("), title.hasSuffix(")") {
            return String(title.dropFirst("Swarm Worker (".count).dropLast())
        }
        return title
    }

    var swarmLabel: String? {
        switch swarmState {
        case "running": return SessionState.running.label
        case "waiting": return tr("Waiting for messages")
        case "idle": return SessionState.idle.label
        case "stopped": return tr("Stopped")
        default: return nil
        }
    }
}

struct SubagentsResponse: Decodable { var subagents: [SubagentInfo] }
struct EntriesResponse: Decodable { var entries: [Entry] }

/// A slash command Claude Code offers: its own, or a command or skill of the
/// user, the project, a plugin or an MCP server.
struct SlashCommand: Decodable, Hashable, Identifiable, Sendable {
    var name: String
    var description: String
    var argumentHint: String?
    var aliases: [String]?
    var builtin: Bool?
    var id: String { name }
}

struct CommandsResponse: Decodable { var commands: [SlashCommand] }

/// An MCP server of a session's running process.
struct McpServer: Decodable, Hashable, Identifiable, Sendable {
    var name: String
    /// connected, failed, needs-auth, pending or disabled.
    var status: String
    var error: String?
    var scope: String?
    var tools: Int
    var id: String { name }
}

/// A session's MCP servers; none while it has no running process.
struct McpResponse: Decodable { var live: Bool; var servers: [McpServer] }

struct Block: Codable, Hashable, Sendable {
    var type: String
    var text: String?
    var id: String?
    var name: String?
    var input: JSONValue?
    var toolUseId: String?
    var isError: Bool?
    var truncated: Bool?
    /// For user image blocks: key for GET /sessions/{id}/images/{key}.
    var image: String?
}

struct Entry: Codable, Identifiable, Hashable, Sendable {
    var seq: Int64
    var uuid: String
    var kind: String
    var time: String?
    var model: String?
    var messageId: String?
    var blocks: [Block]?
    var subtype: String?
    /// For subtype "app_event": the desktop event tag, e.g. "side-sessions-event".
    var event: String?
    var outputTaskId: String?
    var text: String?
    var isError: Bool?
    var costUsd: Double?
    var durationMs: Int64?
    var numTurns: Int?
    var id: String { uuid }
}

struct Partial: Decodable, Hashable, Sendable {
    var messageId: String
    var index: Int
    var type: String
    var name: String?
    var text: String?
    var size: Int
}

struct PermissionRequest: Decodable, Identifiable, Hashable, Sendable {
    var id: String
    var toolName: String
    var displayName: String?
    var title: String?
    var description: String?
    var input: JSONValue
    var suggestions: JSONValue?
    var blockedPath: String?
    var decisionReason: String?
    var toolUseId: String?
    var createdAt: Date
}

struct DirListing: Decodable, Sendable {
    var path: String
    var parent: String?
    var home: String
    var isGit: Bool?
    var entries: [DirEntry]
}

struct DirEntry: Decodable, Identifiable, Hashable, Sendable {
    var name: String
    var path: String
    var isGit: Bool?
    var id: String { path }
}

// MARK: - Event payloads

struct EventEnvelope: Decodable { var type: String }

struct SessionsEvent: Decodable { var sessions: [SessionSummary] }
struct SessionEvent: Decodable { var session: SessionSummary }
struct RemovedEvent: Decodable { var id: String }

struct SnapshotEvent: Decodable {
    var gen: String
    var entries: [Entry]
    var hasMore: Bool
    var session: SessionSummary
    var partial: Partial?
    var permissions: [PermissionRequest]
}

struct EntriesEvent: Decodable {
    var gen: String
    var entries: [Entry]
}

/// Sent instead of a snapshot when the client named (with `after=`) an entry
/// the server still has: only the entries after that anchor.
struct DeltaEvent: Decodable {
    var gen: String
    var anchor: String
    var anchorSeq: Int64
    var entries: [Entry]
    var session: SessionSummary
    var partial: Partial?
    var permissions: [PermissionRequest]
}

struct PartialEvent: Decodable { var partial: Partial? }
struct PermissionEvent: Decodable { var permission: PermissionRequest }
struct PermissionsEvent: Decodable { var permissions: [PermissionRequest] }
struct PermissionResolvedEvent: Decodable { var id: String }
struct NoticeEvent: Decodable { var level: String; var text: String }

struct EntriesPage: Decodable {
    var entries: [Entry]
    /// Missing when paging by uuid and the server doesn't know it.
    var hasMore: Bool?
    var gen: String?
}

struct UpdateResponse: Decodable {
    var session: SessionSummary
    var warnings: [String]?
}

// MARK: - Requests

struct CreateSessionRequest: Encodable {
    var agent: String?
    var cwd: String
    var prompt: String
    var model: String
    var effort: String
    var fastMode: Bool?
    var permissionMode: String
    var title: String
    /// Newer servers: start the session as a child of another one, in a group.
    var parentId: String?
    var tag: String?
    /// Branch to start on; with `worktree` a new worktree is cut from it.
    var branch: String?
    var worktree: Bool?
    var env: [String: String]?
    var images: [WireImage]?
}

/// An image or document sent with a message (base64 in JSON).
struct WireImage: Encodable, Sendable {
    var mediaType: String
    var data: String
    /// A document's file name.
    var name: String?
}

/// GET /fs/git?path=…
struct GitInfo: Decodable, Sendable, Equatable {
    var isRepo: Bool
    var root: String?
    var current: String?
    var branches: [String]?
    var dirty: Bool?
    var worktrees: [GitWorktree]?

    /// The branches a picker offers: the server's short recent list, plus a
    /// chosen branch that has dropped off it, so the selection still shows.
    func pickerBranches(keeping selected: String?) -> [String] {
        let list = branches ?? []
        guard let selected, !selected.isEmpty, !list.contains(selected) else { return list }
        return [selected] + list
    }
}

struct GitWorktree: Decodable, Sendable, Equatable {
    var path: String
    var branch: String?
}

/// Pinned and archived sessions, the group order and the server's projects,
/// kept by newer servers so every client shows the same (GET / PUT /layout,
/// and the "layout" event on the global stream). Each field is stamped with
/// when a client last changed it (ms); 0 means never.
struct SharedLayout: Codable, Equatable, Sendable {
    struct Stamps: Codable, Equatable, Sendable {
        var pinned: Double = 0
        var archived: Double = 0
        var groupOrder: Double = 0
        var projects: Double?
    }
    var pinned: [String] = []
    var archived: [String] = []
    var groupOrder: [String] = []
    /// Nil from servers that don't keep projects yet.
    var projects: [SharedProject]?
    var at = Stamps()
}

/// A project as the server keeps it for every client: `Project` without the
/// server (each client has its own id for it), dates as ms.
struct SharedProject: Codable, Equatable, Sendable {
    struct Env: Codable, Equatable, Sendable {
        var key: String
        var value: String
    }
    var id: String
    var name = ""
    var folder = ""
    var branch: String?
    var worktree = false
    var env: [Env] = []
    var model = ""
    var effort = ""
    var permissionMode = ""
    var preferredAgent: String?
    var agentDefaults: [String: AgentPreferences]?
    var starred = false
    var lastUsed: Double?

    init(id: String) { self.id = id }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        folder = try c.decodeIfPresent(String.self, forKey: .folder) ?? ""
        branch = try c.decodeIfPresent(String.self, forKey: .branch)
        worktree = try c.decodeIfPresent(Bool.self, forKey: .worktree) ?? false
        env = try c.decodeIfPresent([Env].self, forKey: .env) ?? []
        model = try c.decodeIfPresent(String.self, forKey: .model) ?? ""
        effort = try c.decodeIfPresent(String.self, forKey: .effort) ?? ""
        permissionMode = try c.decodeIfPresent(String.self, forKey: .permissionMode) ?? ""
        preferredAgent = try c.decodeIfPresent(String.self, forKey: .preferredAgent)
        agentDefaults = try c.decodeIfPresent([String: AgentPreferences].self, forKey: .agentDefaults)
        starred = try c.decodeIfPresent(Bool.self, forKey: .starred) ?? false
        lastUsed = try c.decodeIfPresent(Double.self, forKey: .lastUsed)
    }
}

/// PUT /layout: the fields to set, each with when it changed here.
struct LayoutUpdate: Encodable {
    var pinned: [String]?
    var archived: [String]?
    var groupOrder: [String]?
    var projects: [SharedProject]?
    var at: [String: Double] = [:]

    var isEmpty: Bool { pinned == nil && archived == nil && groupOrder == nil && projects == nil }
}

struct SettingsUpdate: Encodable {
    var fastMode: Bool?
    var model: String?
    var effort: String?
    var permissionMode: String?
    var title: String?
    /// Group name; "" removes the session from its group.
    var tag: String?
}

struct PermissionDecision: Encodable {
    var behavior: String
    var message: String?
    var updatedInput: JSONValue?
    var remember: Bool?
}

// MARK: - Dates

enum WireDate {
    private static let fractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let plain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    /// Parses Go's RFC 3339 output, which may carry up to nine fractional digits.
    static func parse(_ s: String) -> Date? {
        if let d = fractional.date(from: s) ?? plain.date(from: s) { return d }
        // Trim the fraction to milliseconds: 2026-10-20T04:42:31.123456789+08:00
        guard let dot = s.firstIndex(of: ".") else { return nil }
        var end = s.index(after: dot)
        while end < s.endIndex, s[end].isNumber { end = s.index(after: end) }
        let digits = s[s.index(after: dot)..<end].prefix(3)
        let trimmed = String(s[..<dot]) + "." + digits + String(s[end...])
        return fractional.date(from: trimmed)
    }

    static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { decoder in
            let c = try decoder.singleValueContainer()
            let s = try c.decode(String.self)
            return parse(s) ?? Date(timeIntervalSince1970: 0)
        }
        return d
    }()

    /// Writes dates the way the decoder reads them back (the local cache).
    static func encoder() -> JSONEncoder {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .custom { date, encoder in
            var c = encoder.singleValueContainer()
            try c.encode(fractional.string(from: date))
        }
        return e
    }
}

/// A session whose messages match a search (GET /search, newer servers).
struct ContentHit: Codable, Hashable, Sendable {
    struct Snippet: Codable, Hashable, Sendable {
        /// The transcript entry the match is in.
        var uuid: String
        var role: String
        var time: Date?
        /// Text around the first match.
        var text: String
    }
    var id: String
    /// Messages that match.
    var hits: Int
    var snippets: [Snippet]
}

/// A background task's output so far (GET /sessions/:id/tasks/:task/output).
struct TaskOutput: Decodable {
    var text: String
    var truncated: Bool
}
