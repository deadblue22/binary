import Foundation
import Observation

/// Suggestions for a message that starts with "/": the slash commands and
/// skills Claude Code offers there, filtered as the name is typed.
@MainActor @Observable
final class SlashSuggestions {
    private(set) var commands: [SlashCommand] = []
    private(set) var loading = false
    var selected = 0
    /// The name Esc closed the menu for; typing on opens it again.
    var dismissed: String?
    private var key: String?
    private var loadedAt = Date.distantPast

    /// The name being typed: what follows a leading "/", up to a space.
    static func query(_ text: String) -> String? {
        guard text.hasPrefix("/") else { return nil }
        let q = text.dropFirst()
        return q.contains(where: \.isWhitespace) ? nil : String(q)
    }

    /// The exact name first, then names that start with it, aliases that do,
    /// and names that contain it; each in the server's order.
    func matches(_ query: String) -> [SlashCommand] {
        let q = query.lowercased()
        guard !q.isEmpty else { return commands }
        var tiers: [[SlashCommand]] = [[], [], [], []]
        for c in commands {
            let name = c.name.lowercased()
            if name == q { tiers[0].append(c) }
            else if name.hasPrefix(q) { tiers[1].append(c) }
            else if (c.aliases ?? []).contains(where: { $0.lowercased().hasPrefix(q) }) { tiers[2].append(c) }
            else if name.contains(q) { tiers[3].append(c) }
        }
        return tiers.flatMap { $0 }
    }

    /// Reads the list again once it is half a minute old, or for another session or folder.
    func load(conn: ServerConnection, session: String?, cwd: String?) async {
        let k = "\(conn.id) \(session ?? "") \(cwd ?? "")"
        guard k != key || Date().timeIntervalSince(loadedAt) > 30 else { return }
        if k != key { commands = [] }
        key = k
        loading = true
        let list = await conn.slashCommands(session: session, cwd: cwd)
        guard k == key else { return }
        loading = false
        if let list {
            commands = list
            loadedAt = Date()
        }
    }
}
