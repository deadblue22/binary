import Foundation
import Observation

enum SessionSort: String, Codable, CaseIterable, Identifiable, Sendable {
    case updated, created, title, project
    var id: String { rawValue }

    var label: String {
        switch self {
        case .updated: return tr("Recent Activity")
        case .created: return tr("Created")
        case .title: return tr("Title")
        case .project: return tr("Project Folder")
        }
    }
}

/// How sessions outside the groups are listed: as one list per server, or
/// split by project folder. Groups show either way.
enum SessionGrouping: String, Codable, Sendable {
    case groups, project
}

enum SessionFilter: String, Codable, CaseIterable, Identifiable, Sendable {
    /// `followUp`: the Recent list without the sessions whose title leads
    /// with a done status (`TitleStatus.isDone`).
    case recent, followUp, all, archived
    var id: String { rawValue }

    var label: String {
        switch self {
        case .recent: return tr("Recent")
        case .followUp: return tr("Follow-up")
        case .all: return tr("All")
        case .archived: return tr("Archived")
        }
    }
}

/// Client-side organization of one server's sessions. Group membership itself
/// lives on the server (the session's tag); pinned and archived are kept on
/// newer servers too (`SharedLayout`) and synced, the rest is this client's.
struct ServerLayout: Codable, Equatable, Sendable {
    var pinned: Set<String> = []
    var archived: Set<String> = []
    /// When pinned / archived last changed, as the server stamps them (ms);
    /// 0 when never synced with it.
    var pinnedAt: Double = 0
    var archivedAt: Double = 0
    /// Group display order. Also keeps groups that have no sessions yet.
    var groups: [String] = []
    var collapsed: Set<String> = []
    /// Sessions whose nested rows (child sessions and subagents) are shown.
    var expanded: Set<String> = []
    /// The whole server section is folded down to its header.
    var sectionCollapsed = false

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        pinned = try c.decodeIfPresent(Set<String>.self, forKey: .pinned) ?? []
        archived = try c.decodeIfPresent(Set<String>.self, forKey: .archived) ?? []
        pinnedAt = try c.decodeIfPresent(Double.self, forKey: .pinnedAt) ?? 0
        archivedAt = try c.decodeIfPresent(Double.self, forKey: .archivedAt) ?? 0
        groups = try c.decodeIfPresent([String].self, forKey: .groups) ?? []
        collapsed = try c.decodeIfPresent(Set<String>.self, forKey: .collapsed) ?? []
        expanded = try c.decodeIfPresent(Set<String>.self, forKey: .expanded) ?? []
        sectionCollapsed = try c.decodeIfPresent(Bool.self, forKey: .sectionCollapsed) ?? false
    }
}

/// Pinned, archived, group order, collapsed state, sort, filter and grouping. Persisted
/// to sidebar.json next to servers.json; pinned, archived and the group order
/// are also kept on newer servers, so every client shows the same (newest
/// change wins, field by field).

@MainActor
@Observable
final class SessionOrganizer {
    private(set) var layouts: [UUID: ServerLayout] = [:]
    var sort: SessionSort = .updated { didSet { save() } }
    var filter: SessionFilter = .recent { didSet { save() } }
    var activityView = false { didSet { save() } }
    var grouping: SessionGrouping = .groups { didSet { save() } }
    /// Show This Mac's view-only copies of sessions another server runs.
    var showMirrors = false { didSet { save() } }
    /// A device preference. A missing or stale layout must not undo a user's choice.
    var hideRunningElsewhere = false {
        didSet {
            guard !loading else { return }
            preferences?.set(hideRunningElsewhere, forKey: Self.otherAppsKey)
            save()
        }
    }
    /// Hide read-only external history sessions imported from other clients.
    var hideExternalHistory = false { didSet { save() } }
    /// Show a title's leading `[status]` as a chip; off shows the title as written.
    var showStatusTags = true { didSet { save() } }
    /// Show each session row's agent icon; off leaves the width to the title.
    var showAgentIcons = true { didSet { save() } }
    /// Follow-up keeps done sessions changed since the user last looked, and
    /// rows mark them with a dot. Off: done sessions leave Follow-up at once.
    var keepUnseenInFollowUp = false { didSet { save() } }
    /// Servers this device leaves out of the sidebar. Only the view changes:
    /// their connections, notifications and pending counts stay. Kept on this
    /// device, not on the servers.
    private(set) var hiddenServers: Set<UUID> = []
    /// Groups span servers: one display order and folded state for a name,
    /// whichever servers have sessions tagged with it.
    private(set) var groupOrder: [String] = []
    /// When the group order last changed (ms), as on the servers; 0 when never synced.
    @ObservationIgnored private var groupOrderAt: Double = 0
    private(set) var collapsedGroups: Set<String> = []
    var pinnedCollapsed = false { didSet { save() } }
    /// Folded project sections, as `ProjectKey.id` (server and folder).
    private(set) var collapsedProjects: Set<String> = []
    /// Servers whose Other Projects fold (projects not starred) is open; it
    /// starts folded.
    private(set) var openOtherProjects: Set<String> = []
    /// Servers whose sessions past the Recent window are shown anyway, after
    /// "Show more". Not saved: the list starts short again next launch.
    private(set) var showingOlder: Set<UUID> = []

    func isServerHidden(_ server: UUID) -> Bool { hiddenServers.contains(server) }

    /// Hides or shows a server in the sidebar. The last server shown can't be
    /// hidden: an empty sidebar would look like lost data.
    func setServerHidden(_ server: UUID, _ hidden: Bool, among all: [UUID]) {
        if hidden {
            guard all.contains(where: { $0 != server && !hiddenServers.contains($0) }) else { return }
            hiddenServers.insert(server)
        } else {
            hiddenServers.remove(server)
        }
        save()
    }

    /// Whether hiding `server` would leave at least one server shown.
    func canHideServer(_ server: UUID, among all: [UUID]) -> Bool {
        !hiddenServers.contains(server) && all.contains { $0 != server && !hiddenServers.contains($0) }
    }

    /// The connections the sidebar shows, in order. All of them when every one
    /// is hidden (servers removed or added since), so the sidebar never empties.
    func visible(_ conns: [ServerConnection]) -> [ServerConnection] {
        let shown = conns.filter { !hiddenServers.contains($0.id) }
        return shown.isEmpty ? conns : shown
    }

    /// The connections left out of the sidebar, in order.
    func hidden(_ conns: [ServerConnection]) -> [ServerConnection] {
        let shown = visible(conns)
        return conns.filter { c in !shown.contains { $0.id == c.id } }
    }

    func setShowingOlder(_ server: UUID, _ on: Bool) {
        if on { showingOlder.insert(server) } else { showingOlder.remove(server) }
    }

    @ObservationIgnored private var loading = false
    @ObservationIgnored private weak var store: ServerStore?
    private let fileURL: URL?
    private let preferences: UserDefaults?
    private static let otherAppsKey = "sidebar.hideRunningElsewhere"

    /// Recover just this option when an older layout contains an unknown enum value.
    private struct LegacyFilter: Decodable {
        var hideRunningElsewhere: Bool?
    }

    private struct Stored: Codable {
        var sort: SessionSort?
        var filter: SessionFilter?
        var activityView: Bool?
        var grouping: SessionGrouping?
        var showMirrors: Bool?
        var hideRunningElsewhere: Bool?
        var hideExternalHistory: Bool?
        var showStatusTags: Bool?
        var showAgentIcons: Bool?
        var keepUnseenInFollowUp: Bool?
        var hiddenServers: [UUID]?
        var groupOrder: [String]?
        var groupOrderAt: Double?
        var collapsedGroups: Set<String>?
        var pinnedCollapsed: Bool?
        var collapsedProjects: Set<String>?
        var openOtherProjects: Set<String>?
        var servers: [String: ServerLayout]?
    }

    init(fileURL: URL? = ClientFiles.url("sidebar.json"), preferences: UserDefaults? = nil) {
        self.fileURL = fileURL
        self.preferences = preferences
        loading = true
        defer { loading = false }
        // Distinguish an explicit "off" from a device that has not migrated yet.
        let choice = preferences?.object(forKey: Self.otherAppsKey) as? Bool
        hideRunningElsewhere = choice ?? false
        guard let fileURL, let data = try? Data(contentsOf: fileURL) else { return }
        let decoder = JSONDecoder()
        let stored = try? decoder.decode(Stored.self, from: data)
        if choice == nil {
            let legacy = stored?.hideRunningElsewhere ?? (try? decoder.decode(LegacyFilter.self, from: data).hideRunningElsewhere)
            if let legacy {
                hideRunningElsewhere = legacy
                preferences?.set(legacy, forKey: Self.otherAppsKey)
            }
        }
        guard let s = stored else { return }
        sort = s.sort ?? .updated
        filter = s.filter ?? .recent
        activityView = s.activityView ?? false
        grouping = s.grouping ?? .groups
        collapsedProjects = s.collapsedProjects ?? []
        openOtherProjects = s.openOtherProjects ?? []
        showMirrors = s.showMirrors ?? false
        hideExternalHistory = s.hideExternalHistory ?? false
        showStatusTags = s.showStatusTags ?? true
        showAgentIcons = s.showAgentIcons ?? true
        keepUnseenInFollowUp = s.keepUnseenInFollowUp ?? false
        hiddenServers = Set(s.hiddenServers ?? [])
        for (k, v) in s.servers ?? [:] {
            if let id = UUID(uuidString: k) { layouts[id] = v }
        }
        pinnedCollapsed = s.pinnedCollapsed ?? false
        if let order = s.groupOrder {
            groupOrder = order
            groupOrderAt = s.groupOrderAt ?? 0
            collapsedGroups = s.collapsedGroups ?? []
        } else {
            // Before groups spanned servers: each server kept its own order.
            for l in layouts.values {
                for g in l.groups where !groupOrder.contains(g) { groupOrder.append(g) }
                collapsedGroups.formUnion(l.collapsed)
            }
        }
    }

    func layout(_ server: UUID) -> ServerLayout { layouts[server] ?? ServerLayout() }

    private func edit(_ server: UUID, _ f: (inout ServerLayout) -> Void) {
        let old = layouts[server] ?? ServerLayout()
        var l = old
        f(&l)
        guard l != old else { return }
        // Pinned and archived go to the server too, stamped now.
        var u = LayoutUpdate()
        let known = store?.connection(server)?.layout?.at
        if l.pinned != old.pinned {
            l.pinnedAt = Self.stamp(after: max(old.pinnedAt, known?.pinned ?? 0))
            u.pinned = l.pinned.sorted()
            u.at["pinned"] = l.pinnedAt
        }
        if l.archived != old.archived {
            l.archivedAt = Self.stamp(after: max(old.archivedAt, known?.archived ?? 0))
            u.archived = l.archived.sorted()
            u.at["archived"] = l.archivedAt
        }
        layouts[server] = l
        save()
        if !u.isEmpty { send(u, to: server) }
    }

    // MARK: Pin / archive

    func isPinned(_ ref: SessionRef) -> Bool { layout(ref.server).pinned.contains(ref.session) }
    func isArchived(_ ref: SessionRef) -> Bool { layout(ref.server).archived.contains(ref.session) }

    func setPinned(_ refs: [SessionRef], _ on: Bool) {
        for (server, ids) in Dictionary(grouping: refs, by: \.server) {
            edit(server) { l in
                for r in ids {
                    if on {
                        l.pinned.insert(r.session)
                        l.archived.remove(r.session)
                    } else {
                        l.pinned.remove(r.session)
                    }
                }
            }
        }
    }

    /// Archiving clears a session away: its process stops too, even mid-turn.
    func setArchived(_ refs: [SessionRef], _ on: Bool) {
        if on {
            for r in refs {
                guard let conn = store?.connection(r.server), conn.sessions[r.session]?.live == true else { continue }
                Task { try? await conn.stop(r.session) }
            }
        }
        for (server, ids) in Dictionary(grouping: refs, by: \.server) {
            edit(server) { l in
                for r in ids {
                    if on {
                        l.archived.insert(r.session)
                        l.pinned.remove(r.session)
                    } else {
                        l.archived.remove(r.session)
                    }
                }
            }
        }
    }

    // MARK: Groups
    // Shared by all servers; a group's members are sessions tagged with its
    // name on whichever server they live.

    func isCollapsed(_ group: String) -> Bool { collapsedGroups.contains(group) }
    func isCollapsed(_ server: UUID, _ group: String) -> Bool { isCollapsed(group) }

    func toggleCollapsed(_ group: String) {
        if collapsedGroups.contains(group) { collapsedGroups.remove(group) } else { collapsedGroups.insert(group) }
        save()
    }
    func toggleCollapsed(_ server: UUID, _ group: String) { toggleCollapsed(group) }

    /// Group names in display order: the saved order first, then any other
    /// group in use, alphabetically.
    func orderedGroups(inUse: Set<String>) -> [String] {
        let rest = inUse.subtracting(groupOrder).sorted { $0.localizedStandardCompare($1) == .orderedAscending }
        return groupOrder + rest
    }
    func orderedGroups(_ server: UUID, inUse: Set<String>) -> [String] { orderedGroups(inUse: inUse) }

    func addGroup(_ name: String) {
        if !groupOrder.contains(name) {
            groupOrder.append(name)
            groupOrderChanged()
        }
        collapsedGroups.remove(name)
        save()
    }
    func addGroup(_ server: UUID, _ name: String) { addGroup(name) }

    /// Records the full display order, e.g. after a reorder.
    func setGroupOrder(_ order: [String]) {
        guard order != groupOrder else { return }
        groupOrder = order
        groupOrderChanged()
        save()
    }
    func setGroupOrder(_ server: UUID, _ order: [String]) { setGroupOrder(order) }

    func renameGroup(_ old: String, _ new: String) {
        let before = groupOrder
        if let i = groupOrder.firstIndex(of: old) {
            groupOrder[i] = new
            groupOrder = groupOrder.enumerated().filter { $0.element != new || $0.offset == i }.map(\.element)
        } else if !groupOrder.contains(new) {
            groupOrder.append(new)
        }
        if groupOrder != before { groupOrderChanged() }
        if collapsedGroups.remove(old) != nil { collapsedGroups.insert(new) }
        save()
    }
    func renameGroup(_ server: UUID, _ old: String, _ new: String) { renameGroup(old, new) }

    func removeGroup(_ name: String) {
        if groupOrder.contains(name) {
            groupOrder.removeAll { $0 == name }
            groupOrderChanged()
        }
        collapsedGroups.remove(name)
        save()
    }
    func removeGroup(_ server: UUID, _ name: String) { removeGroup(name) }

    // MARK: Projects

    func isProjectCollapsed(_ id: String) -> Bool { collapsedProjects.contains(id) }

    func setProjectCollapsed(_ id: String, _ on: Bool) {
        guard on != collapsedProjects.contains(id) else { return }
        if on { collapsedProjects.insert(id) } else { collapsedProjects.remove(id) }
        save()
    }

    func isOtherProjectsCollapsed(_ server: UUID) -> Bool { !openOtherProjects.contains(server.uuidString) }

    func setOtherProjectsCollapsed(_ server: UUID, _ on: Bool) {
        guard on != isOtherProjectsCollapsed(server) else { return }
        if on { openOtherProjects.remove(server.uuidString) } else { openOtherProjects.insert(server.uuidString) }
        save()
    }

    // MARK: Server sections

    func isServerCollapsed(_ server: UUID) -> Bool { layout(server).sectionCollapsed }

    func setServerCollapsed(_ server: UUID, _ on: Bool) {
        edit(server) { $0.sectionCollapsed = on }
    }

    /// ⌥-click: this server open, every other one folded.
    func collapseOthers(_ server: UUID, among all: [UUID]) {
        for s in all { setServerCollapsed(s, s != server) }
    }

    func expandAll(_ all: [UUID]) {
        for s in all { setServerCollapsed(s, false) }
    }

    // MARK: Subagent rows

    func isExpanded(_ ref: SessionRef) -> Bool { layout(ref.server).expanded.contains(ref.session) }

    func setExpanded(_ ref: SessionRef, _ on: Bool) {
        edit(ref.server) { l in
            if on { l.expanded.insert(ref.session) } else { l.expanded.remove(ref.session) }
        }
    }

    // MARK: Sync with servers

    private static var now: Double { (Date().timeIntervalSince1970 * 1000).rounded() }

    /// The stamp for a change made now: later than `known` even when this
    /// device's clock is behind the one that set it, so the server takes it.
    static func stamp(after known: Double) -> Double { max(now, known + 1) }

    /// Follows the servers' layouts from now on, and catches up with those
    /// already received.
    func sync(with store: ServerStore) {
        self.store = store
        store.observeLayouts { [weak self] conn, l in self?.merge(conn.id, l) }
    }

    /// Takes a server's layout: per field, whichever side changed it last
    /// wins, and what is newer here goes back to the server. What this client
    /// kept before it ever synced (pins from before servers stored them) is
    /// added to the server's, not dropped.
    private func merge(_ server: UUID, _ remote: SharedLayout) {
        var l = layout(server)
        var u = LayoutUpdate()
        func sync(_ local: inout Set<String>, _ at: inout Double, _ theirs: [String], _ theirAt: Double, _ key: String) -> [String]? {
            let remoteSet = Set(theirs)
            if at == 0 {
                let union = remoteSet.union(local)
                local = union
                if union == remoteSet { at = theirAt; return nil }
                at = Self.stamp(after: theirAt)
            } else if theirAt > at {
                local = remoteSet
                at = theirAt
                return nil
            } else if at == theirAt {
                return nil
            }
            u.at[key] = at
            return local.sorted()
        }
        u.pinned = sync(&l.pinned, &l.pinnedAt, remote.pinned, remote.at.pinned, "pinned")
        u.archived = sync(&l.archived, &l.archivedAt, remote.archived, remote.at.archived, "archived")
        if l != layouts[server] {
            layouts[server] = l
            save()
        }

        // The group order spans servers: the newest copy wins on all of them.
        if groupOrderAt == 0 {
            let union = remote.groupOrder + groupOrder.filter { !remote.groupOrder.contains($0) }
            groupOrder = union
            groupOrderAt = union == remote.groupOrder ? remote.at.groupOrder : Self.stamp(after: remote.at.groupOrder)
            save()
        } else if remote.at.groupOrder > groupOrderAt {
            groupOrder = remote.groupOrder
            groupOrderAt = remote.at.groupOrder
            save()
        }
        if !u.isEmpty { send(u, to: server) }
        spreadGroupOrder()
    }

    /// The group order changed here: stamp it and send it everywhere.
    private func groupOrderChanged() {
        guard !loading else { return }
        let known = (store?.orderedConnections ?? []).compactMap { $0.layout?.at.groupOrder }.max() ?? 0
        groupOrderAt = Self.stamp(after: max(groupOrderAt, known))
        spreadGroupOrder()
    }

    /// Sends the group order to the servers holding an older one.
    private func spreadGroupOrder() {
        for c in store?.orderedConnections ?? [] {
            guard let l = c.layout, l.at.groupOrder < groupOrderAt else { continue }
            send(LayoutUpdate(groupOrder: groupOrder, at: ["groupOrder": groupOrderAt]), to: c.id)
        }
    }

    /// Sends to servers that keep layouts; older ones don't.
    private func send(_ u: LayoutUpdate, to server: UUID) {
        guard let c = store?.connection(server), c.layout != nil else { return }
        Task { await c.sendLayout(u) }
    }

    // MARK: Persistence

    private func save() {
        guard !loading, let fileURL else { return }
        let stored = Stored(sort: sort, filter: filter, activityView: activityView, grouping: grouping, showMirrors: showMirrors, hideRunningElsewhere: hideRunningElsewhere, hideExternalHistory: hideExternalHistory, showStatusTags: showStatusTags, showAgentIcons: showAgentIcons,
                            keepUnseenInFollowUp: keepUnseenInFollowUp, hiddenServers: hiddenServers.isEmpty ? nil : hiddenServers.sorted { $0.uuidString < $1.uuidString },
                            groupOrder: groupOrder, groupOrderAt: groupOrderAt, collapsedGroups: collapsedGroups, pinnedCollapsed: pinnedCollapsed,
                            collapsedProjects: collapsedProjects, openOtherProjects: openOtherProjects,
                            servers: Dictionary(uniqueKeysWithValues: layouts.map { ($0.key.uuidString, $0.value) }))
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? enc.encode(stored) else { return }
        ClientFiles.write(data, to: fileURL)
    }
}
