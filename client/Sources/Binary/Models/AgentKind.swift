import Foundation

enum AgentKind: String, CaseIterable, Codable, Identifiable, Sendable {
    case claude, codex, agy
    var id: String { rawValue }
    var name: String {
        switch self {
        case .claude: return "Claude Code"
        case .codex: return "Codex"
        case .agy: return "Antigravity"
        }
    }
    var asset: String { "Agent" + name.replacingOccurrences(of: " ", with: "") }
    var worktreeFolder: String { self == .claude ? ".claude/worktrees" : ".binary/worktrees" }
    func worktreeHint(base: String) -> String {
        tr("New worktree in \(worktreeFolder) on branch \(rawValue)/<name> from \(base)")
    }

    var hint: String {
        switch self {
        case .claude: return tr("Includes Claude Code sessions from the terminal, IDE and desktop.")
        case .codex: return tr("External threads open as history until you confirm the other client has stopped.")
        case .agy: return tr("Only CLI and ACP sessions are available. App and IDE conversations stay in their original app.")
        }
    }
}

struct AgentPreferences: Codable, Hashable, Sendable {
    var model = ""
    var effort = ""
    var permissionMode = ""
}

struct AgentOptions: Codable, Hashable, Sendable {
    var models: [ModelInfo]?
    var effortLevels: [String]?
    var permissionModes: [String]?
}

struct AgentUpgradeInfo: Decodable, Equatable, Sendable {
    var sdkVersion: String?
    var sdkBase: String?
    var autoUpdate: Bool?
    var supported: Bool
    var reason: String?
    var status: String
    var latestVersion: String?
    var updateAvailable: Bool?
    var checkedAt: String?
    var startedAt: String?
    var finishedAt: String?
    var fromVersion: String?
    var toVersion: String?
    var output: String?
    var error: String?
}

struct AgentInfo: Decodable, Identifiable, Sendable {
    var id: String
    var status: String
    var version: String?
    var models: [ModelInfo]
    var effortLevels: [String]
    var permissionModes: [String]
    var canFork: Bool
    var upgrade: AgentUpgradeInfo?

    var label: String {
        switch status {
        case "ready": return tr("Available")
        case "missing": return tr("Not installed")
        case "checking": return tr("Checking…")
        case "login": return tr("Sign in required")
        case "disabled": return tr("Disabled")
        default: return tr("Unavailable")
        }
    }
}
struct AgentList: Decodable { let agents: [AgentInfo] }

extension ServerInfo {
    func agent(_ kind: AgentKind) -> AgentInfo? { agents?.first { $0.id == kind.rawValue } }

    func canStart(_ kind: AgentKind) -> Bool {
        if let descriptor = agent(kind) { return descriptor.status == "ready" }
        return kind == .claude
    }

    /// Existing model and effort controls use a projection for this agent.
    func scoped(_ kind: AgentKind, _ options: AgentOptions? = nil) -> ServerInfo {
        guard kind != .claude else { return self }
        let desc = agent(kind)
        var copy = self
        copy.fastMode = kind == .codex && fastMode == true
        copy.models = options?.models ?? desc?.models ?? []
        copy.effortLevels = options?.effortLevels ?? desc?.effortLevels ?? []
        copy.permissionModes = options?.permissionModes ?? desc?.permissionModes ?? []
        copy.defaultPermissionMode = kind == .codex ? "on-request" : "default"
        copy.usage = nil
        return copy
    }

    func supportsFast(_ model: String?) -> Bool {
        guard fastMode == true else { return false }
        if let model, !model.isEmpty, model != "default" {
            return models.first { $0.value == model }?.supportsFastMode == true
        }
        return models.first { $0.isDefault == true || $0.value == "default" }?.supportsFastMode == true
    }

    func levels(_ model: String?) -> [String] {
        guard let model, !model.isEmpty,
              let m = models.first(where: { $0.value == model || $0.resolvedModel == model }),
              let levels = m.supportedEffortLevels, !levels.isEmpty else { return effortLevels }
        return levels
    }
}
