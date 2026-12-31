import Foundation

/// One session row, with the sessions started from it nested below.
struct SidebarNode: Identifiable, Equatable {
    let session: SessionSummary
    let ref: SessionRef
    var children: [SidebarNode] = []
    var pinned = false
    var archived = false
    /// What matched in its messages, in search results.
    var hit: ContentHit?
    var id: SessionRef { ref }

    /// Pending approvals in nested sessions, shown on the parent.
    var childPending: Int { children.reduce(0) { $0 + $1.session.pending + $1.childPending } }

    /// Sessions in this tree with a turn running, here or in another program.
    var busy: Int {
        let s = session.shownState
        return (s.isBusy || s == .external ? 1 : 0) + children.reduce(0) { $0 + $1.busy }
    }
}

struct SidebarGroup: Identifiable, Equatable {
    let name: String
    var nodes: [SidebarNode]
    var collapsed: Bool
    var id: String { name }
}

/// One server's ungrouped sessions in one project folder, when those are
/// split by project.
struct ProjectGroup: Identifiable, Equatable {
    let server: UUID
    let folder: String
    /// The folder's name, with its parent when two projects share it.
    var name: String
    var nodes: [SidebarNode]
    var collapsed: Bool
    var id: String { Self.id(server, folder) }

    static func id(_ server: UUID, _ folder: String) -> String { "\(server.uuidString)|\(folder)" }

    /// Sessions with a turn running, shown on the header while it's folded.
    var busy: Int { nodes.reduce(0) { $0 + $1.busy } }

    /// The project a session's folder belongs to: a worktree under
    /// .claude/worktrees counts as its repository's.
    static func folder(of cwd: String) -> String {
        if isScratch(cwd) { return scratchFolder }
        var f = cwd
        if let r = f.range(of: "/.claude/worktrees/") ?? f.range(of: "/.binary/worktrees/") { f = String(f[..<r.lowerBound]) }
        while f.count > 1 && f.hasSuffix("/") { f.removeLast() }
        return f
    }

    /// Stands in for every scratch folder, so throwaway sessions fold into
    /// one project instead of one each. Not a real path.
    static let scratchFolder = "<scratch>"

    /// Folders under the temp dirs and Claude desktop's scratch workspaces.
    static func isScratch(_ cwd: String) -> Bool {
        let roots = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders",
                     NSHomeDirectory() + "/Library/Application Support/Claude/scratch-workspaces"]
        let marker = "/Library/Application Support/Claude/scratch-workspaces"
        return roots.contains { cwd == $0 || cwd.hasPrefix($0 + "/") } || cwd.contains(marker + "/")
    }

    var isScratch: Bool { folder == Self.scratchFolder }
    /// Whether the section stands for one real folder (star, save, copy path, new session).
    var hasFolder: Bool { !folder.isEmpty && !isScratch }

    /// Every ungrouped session of the project on its server, shown or not,
    /// to archive the project as a whole.
    @MainActor
    func allSessions(on conn: ServerConnection) -> [SessionRef] {
        conn.sessions.values.filter { $0.group == nil && Self.folder(of: $0.projectDir) == folder }.map { SessionRef(server: server, session: $0.id) }
    }
}

/// A server's saved projects as the sidebar uses them when grouping by
/// project (`ProjectStore.sidebarProjects`), by `ProjectGroup.folder`.
struct SidebarProjects {
    /// Starred folders in the order they were starred; each gets a section
    /// of its own, sessions or not.
    var starred: [String] = []
    /// Project names, shown instead of the folder's.
    var names: [String: String] = [:]
}

/// A session row in an area that spans servers.
struct PlacedNode: Identifiable {
    let node: SidebarNode
    let conn: ServerConnection
    var id: SessionRef { node.ref }
}

struct MergedGroup: Identifiable {
    let name: String
    var items: [PlacedNode]
    var collapsed: Bool
    var id: String { name }
}

/// Pinned sessions and groups from every server, shown above the servers'
/// own (ungrouped) sessions. Nil while searching or showing the archive.
struct MergedSidebar {
    var pinned: [PlacedNode] = []
    var groups: [MergedGroup] = []
    var groupNames: [String] { groups.map(\.name) }
}

/// A temporary, cross-project filter. Imported history and interrupted
/// sessions have no current turn even if the source still has a process.
enum SessionActivity: CaseIterable, Hashable {
    case running, starting, waiting, error, liveIdle, background, idle, history, interrupted

    init(_ session: SessionSummary) {
        if session.pending > 0 { self = .waiting; return }
        if session.requiresHandoff == true {
            self = session.agentSource == "Binary" ? .interrupted : .history
            return
        }
        switch session.shownState {
        case .running, .external: self = .running
        case .starting: self = .starting
        case .waiting: self = .waiting
        case .error: self = .error
        case .idle:
            if session.hasBackgroundWork { self = .background }
            else { self = session.live ? .liveIdle : .idle }
        }
    }

    var label: String {
        switch self {
        case .running: return SessionState.running.label
        case .starting: return SessionState.starting.label
        case .waiting: return SessionState.waiting.label
        case .error: return SessionState.error.label
        case .liveIdle: return tr("Idle · process running")
        case .background: return tr("Idle · background tasks running")
        case .idle: return SessionState.idle.label
        case .history: return tr("External history")
        case .interrupted: return tr("Interrupted session")
        }
    }

    var symbol: String {
        switch self {
        case .running: return "play.fill"
        case .starting: return "hourglass"
        case .waiting: return "hand.raised"
        case .error: return "exclamationmark.circle"
        case .liveIdle: return "circle"
        case .background: return "circle.fill"
        case .idle: return "moon"
        case .history: return "clock.arrow.circlepath"
        case .interrupted: return "pause.circle"
        }
    }
}

/// Contiguous calendar ranges in descending activity order.
struct ActivityPeriod: Identifiable {
    enum Range: CaseIterable { case today, yesterday, week, month, older }
    let id: Range
    var items: [PlacedNode] = []
    var label: String {
        switch id {
        case .today: return tr("Today")
        case .yesterday: return tr("Yesterday")
        case .week: return tr("Last 7 days")
        case .month: return tr("Last 30 days")
        case .older: return tr("Older")
        }
    }

    static func split(_ timeline: [PlacedNode], now: Date, calendar: Calendar = .current) -> [ActivityPeriod] {
        let today = calendar.startOfDay(for: now)
        func start(_ offset: Int) -> Date {
            calendar.date(byAdding: .day, value: offset, to: today) ?? .distantPast
        }
        let yesterday = start(-1), week = start(-6), month = start(-29)
        // A turn can start yesterday and still be updating today. Bucket by
        // the actual update, retaining the stable order within each period.
        var buckets: [Range: [PlacedNode]] = [:]
        for item in timeline {
            let date = item.node.session.updatedAt
            let range: Range
            if date >= today { range = .today }
            else if date >= yesterday { range = .yesterday }
            else if date >= week { range = .week }
            else if date >= month { range = .month }
            else { range = .older }
            buckets[range, default: []].append(item)
        }
        return Range.allCases.compactMap { range in
            buckets[range].map { ActivityPeriod(id: range, items: $0) }
        }
    }
}

/// What the sidebar shows for one server.
struct SidebarSection: Identifiable {
    let conn: ServerConnection
    var activityCounts: [SessionActivity: Int] = [:]
    var agentCounts: [AgentKind: Int] = [:]
    /// Archived rows are flat but still belong to a foldable server section.
    var flat: [SidebarNode]?
    var serverFoldable = true
    /// An agent or status filter narrows the list: empty groups stay hidden.
    var filtered = false
    var pinned: [SidebarNode] = []
    var groups: [SidebarGroup] = []
    var ungrouped: [SidebarNode] = []
    /// Grouping by project: the sessions not pinned, by folder; starred
    /// projects have their own sections, the rest sit in one fold.
    var projects: [ProjectGroup] = []
    var otherProjects: [ProjectGroup] = []
    var otherProjectsCollapsed = true
    /// Recent: sessions left out for being older than the window (not
    /// archived ones); with `showingOlder` they are listed and this counts them.
    var older = 0
    var showingOlder = false
    var id: UUID { conn.id }

    var isEmpty: Bool { (flat ?? []).isEmpty && pinned.isEmpty && groups.isEmpty && ungrouped.isEmpty && projects.isEmpty && otherProjects.isEmpty }
    var groupNames: [String] { groups.map(\.name) }
}

/// Sessions that show up on more than one server. Claude desktop mirrors an
/// SSH session's transcript to this Mac under the same id, so the same session
/// can be listed by This Mac (view-only) and by the machine that runs it.
struct MirrorIndex {
    /// Per server: ids hidden there, each mapped to the server shown instead.
    var target: [UUID: [String: UUID]] = [:]
    /// Per server: parent links taken from a hidden copy (the copy on This Mac
    /// has the desktop's parentId; the Linux side has none).
    var parents: [UUID: [String: String]] = [:]

    func hidden(on server: UUID) -> Set<String> { target[server].map { Set($0.keys) } ?? [] }

    /// Where a selection should go: the other copy when this one is hidden.
    func redirect(_ ref: SessionRef) -> SessionRef? {
        guard let t = target[ref.server]?[ref.session] else { return nil }
        return SessionRef(server: t, session: ref.session, agent: ref.agent)
    }

    /// A desktop SSH mirror: has sshHost, or (record gone) a Linux home path
    /// listed by a Mac server.
    @MainActor
    static func isMirror(_ s: SessionSummary, on c: ServerConnection) -> Bool {
        s.sshHost != nil || (c.info?.os == "darwin" && s.cwd.hasPrefix("/home/"))
    }

    @MainActor
    init(_ conns: [ServerConnection]) {
        let online = conns.filter { $0.status == .online }
        guard online.count > 1 else { return }
        // Which online servers list each id, and where it can be driven.
        var listedOn: [String: [ServerConnection]] = [:]
        var live: [String: UUID] = [:]
        for c in online {
            for s in c.sessions.values {
                listedOn[s.id, default: []].append(c)
                if live[s.id] == nil && !c.isViewOnly(s) { live[s.id] = c.id }
            }
        }
        for c in conns {
            for s in c.sessions.values where c.isViewOnly(s) {
                guard let others = listedOn[s.id]?.filter({ $0.id != c.id }), !others.isEmpty else { continue }
                var to: ServerConnection?
                if let l = live[s.id], l != c.id {
                    // (a) another server can drive it.
                    to = others.first { $0.id == l }
                } else if Self.isMirror(s, on: c) {
                    // (b) a desktop mirror: show the copy on the machine it lives on,
                    // even when that one is view-only too.
                    to = others.first { o in o.sessions[s.id].map { !Self.isMirror($0, on: o) } ?? false }
                }
                guard let to else { continue }
                target[c.id, default: [:]][s.id] = to.id
                if let p = s.parentId, to.sessions[s.id]?.parentId == nil, to.sessions[p] != nil {
                    parents[to.id, default: [:]][s.id] = p
                }
            }
        }
    }

    init() {}
}

/// Where a row sits in the sidebar (see `SidebarBuilder.place`).
struct RowPlace: Equatable {
    enum Area: Equatable {
        case pinned
        case group(String)
        /// A project section, by `ProjectGroup.id`; `other` when it sits in
        /// the Other Projects fold.
        case project(String, other: Bool)
        /// Search and Activity View bypass the saved server fold.
        case server(foldable: Bool)
    }
    var area: Area
    /// Rows the session is nested under, outermost first.
    var ancestors: [SessionRef]
}

/// One per server. Record the first update of a turn even if its row is
/// hidden. Sorting itself must never mutate the keys it is comparing.
struct SidebarRecency {
    private struct Anchor {
        let since: Date
        let active: Bool
        var seen: Date
    }
    private var anchors: [String: Anchor] = [:]

    mutating func update(_ s: SessionSummary, now: Date = Date()) {
        let state = s.shownState
        let date = s.updatedAt
        // During process startup updatedAt can still belong to yesterday's turn.
        let recent = now.timeIntervalSince(date) < Format.justNow
        let active = state == .starting ? recent : state.isBusy || state == .external
        guard active || recent else {
            remove(s.id)
            return
        }
        // Preserve short bursts of idle updates as before. A running turn
        // keeps its place even across long tool calls and approval waits.
        if var old = anchors[s.id], old.active == active,
           active || date.timeIntervalSince(old.seen) < Format.justNow {
            old.seen = max(old.seen, date)
            anchors[s.id] = old
        } else {
            anchors[s.id] = Anchor(since: date, active: active, seen: date)
        }
    }

    mutating func remove(_ id: String) { anchors[id] = nil }

    mutating func replace(with sessions: [String: SessionSummary]) {
        anchors = anchors.filter { sessions[$0.key] != nil }
        let now = Date()
        for s in sessions.values { update(s, now: now) }
    }

    func date(for s: SessionSummary, now: Date) -> Date {
        guard let a = anchors[s.id], a.active || now.timeIntervalSince(s.updatedAt) < Format.justNow else {
            return s.updatedAt
        }
        return a.since
    }
}

@MainActor
enum SidebarBuilder {
    static let recentWindow: TimeInterval = 3 * 86400

    static func timeline(_ sections: [SidebarSection]) -> [PlacedNode] {
        sections.flatMap { section in
            (section.flat ?? []).map { PlacedNode(node: $0, conn: section.conn) }
        }.sorted(by: placedSorter(.updated))
    }

    /// `hits`: sessions whose messages match `query` (ContentSearch), by id.
    /// `projects`: the server's saved projects, for grouping by project.
    static func build(_ conn: ServerConnection, org: SessionOrganizer, query: String, projects: SidebarProjects = SidebarProjects(),
                      mirrors: MirrorIndex = MirrorIndex(), hits: [String: ContentHit] = [:], agent: AgentKind? = nil, activity: Set<SessionActivity> = []) -> SidebarSection {
        let layout = org.layout(conn.id)
        let hidden = org.showMirrors ? [] : mirrors.hidden(on: conn.id)
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        var section = SidebarSection(conn: conn)
        section.filtered = agent != nil || !activity.isEmpty
        // Count each facet before applying its own selection so switching
        // agents or states always shows the number of matching rows.
        let all = conn.sessions.filter { id, session in
            guard !hidden.contains(id), q.isEmpty || hits[id] != nil || matches(session, q) else { return false }
            if org.hideRunningElsewhere && session.fromOtherApp { return false }
            if org.hideExternalHistory && session.isExternalHistory { return false }
            if org.activityView && q.isEmpty && activity.isEmpty && layout.archived.contains(id) { return false }
            let state = SessionActivity(session)
            let agentMatches = agent == nil || session.provider == agent
            let stateMatches = activity.isEmpty || activity.contains(state)
            if agentMatches { section.activityCounts[state, default: 0] += 1 }
            if stateMatches { section.agentCounts[session.provider, default: 0] += 1 }
            return agentMatches && stateMatches
        }
        let extraParents = mirrors.parents[conn.id] ?? [:]
        func parent(_ s: SessionSummary) -> String? { s.parentId ?? extraParents[s.id] }
        let order = sorter(org.sort, on: conn)
        let byProject = org.grouping == .project

        func node(_ s: SessionSummary) -> SidebarNode {
            SidebarNode(session: s, ref: SessionRef(server: conn.id, session: s.id),
                        pinned: layout.pinned.contains(s.id), archived: layout.archived.contains(s.id))
        }

        // A status filter narrows the grouped view in place; only search
        // and Activity View list sessions flat.
        if org.activityView || !q.isEmpty {
            section.serverFoldable = false
            section.flat = all.values.map {
                var n = node($0)
                if !q.isEmpty { n.hit = hits[$0.id] }
                return n
            }
            if !org.activityView { section.flat?.sort { order($0.session, $1.session) } }
            return section
        }
        if org.filter == .archived {
            section.flat = all.values.filter { layout.archived.contains($0.id) }.sorted(by: order).map(node)
            return section
        }
        let cutoff = Date().addingTimeInterval(-recentWindow)
        // Follow-up is Recent without the sessions whose title says done,
        // except, when kept, those changed since the user last looked.
        let followUp = org.filter == .followUp
        func dropped(_ s: SessionSummary) -> Bool { followUp && isDone(s) && !(org.keepUnseenInFollowUp && s.isUnseen) }
        let showingOlder = (org.filter == .recent || followUp) && org.showingOlder.contains(conn.id)
        section.showingOlder = showingOlder
        func shown(_ s: SessionSummary) -> Bool {
            // Archived sessions come back while they wait for an approval.
            if layout.archived.contains(s.id) && s.pending == 0 { return false }
            if dropped(s) { return false }
            if org.filter == .all || !activity.isEmpty { return true }
            if isRecent(s, pinned: layout.pinned.contains(s.id), cutoff: cutoff) { return true }
            section.older += 1
            return showingOlder
        }

        // Sessions started from another session nest under it; a shown
        // session with a shown ancestor appears inside that ancestor's tree.
        var childrenOf: [String: [SessionSummary]] = [:]
        for s in all.values {
            if let p = parent(s), p != s.id, all[p] != nil { childrenOf[p, default: []].append(s) }
        }
        let candidates = Set(all.values.filter(shown).map(\.id))
        // A nested session that is pinned, or put in another group (project)
        // than its parent's, stands on its own there instead of under its parent.
        func independent(_ s: SessionSummary) -> Bool {
            guard let p = parent(s), let ps = all[p] else { return false }
            if layout.pinned.contains(s.id) { return true }
            if s.group != ps.group { return true }
            return byProject && s.group == nil && ProjectGroup.folder(of: s.projectDir) != ProjectGroup.folder(of: ps.projectDir)
        }
        func hasShownAncestor(_ s: SessionSummary) -> Bool {
            if independent(s) { return false }
            var seen: Set<String> = [s.id]
            var cur = parent(s)
            while let p = cur, let ps = all[p], seen.insert(p).inserted {
                if candidates.contains(p) { return true }
                cur = parent(ps)
            }
            return false
        }
        func tree(_ s: SessionSummary, depth: Int) -> SidebarNode {
            var n = node(s)
            if depth < 4 {
                n.children = (childrenOf[s.id] ?? []).filter { !independent($0) && !dropped($0) }.sorted(by: order).map { tree($0, depth: depth + 1) }
            }
            return n
        }
        let roots = all.values.filter { candidates.contains($0.id) && !hasShownAncestor($0) }
            .sorted(by: order)
            .map { tree($0, depth: 0) }

        section.pinned = roots.filter(\.pinned)
        let rest = roots.filter { !$0.pinned }
        let byGroup = Dictionary(grouping: rest.filter { $0.session.group != nil }) { $0.session.group! }
        let used = conn.groupNames
        for name in org.orderedGroups(conn.id, inUse: used) {
            let nodes = byGroup[name] ?? []
            // Pinning the last session must not remove the group.
            if nodes.isEmpty && section.filtered { continue }
            section.groups.append(SidebarGroup(name: name, nodes: nodes, collapsed: org.isCollapsed(name)))
        }
        let ungrouped = rest.filter { $0.session.group == nil }
        if byProject {
            let starred = Set(projects.starred)
            let isStarred = { (n: SidebarNode) in starred.contains(ProjectGroup.folder(of: n.session.projectDir)) }
            section.projects = projectGroups(ungrouped.filter(isStarred), server: conn.id, org: org,
                                             names: projects.names, order: activity.isEmpty ? projects.starred : nil)
            section.otherProjects = projectGroups(ungrouped.filter { !isStarred($0) }, server: conn.id, org: org,
                                                  names: projects.names)
            section.otherProjectsCollapsed = org.isOtherProjectsCollapsed(conn.id)
        } else {
            section.ungrouped = ungrouped
        }
        return section
    }

    /// Whether the Recent list keeps a session: pinned, running, waiting,
    /// active within the window, or titled with a status still open
    /// (`[waiting on review]…`), which stays until the title says it's done.
    static func isRecent(_ s: SessionSummary, pinned: Bool, cutoff: Date) -> Bool {
        pinned || s.live || s.status != .idle || s.pending > 0 || s.updatedAt > cutoff || TitleStatus.isOpen(s.title)
    }

    /// Whether the title leads with a done status; Follow-up leaves these out.
    static func isDone(_ s: SessionSummary) -> Bool { TitleStatus(s.title)?.isDone == true }

    /// Done but changed since the user last looked: what the unseen dot marks.
    static func isUnseenDone(_ s: SessionSummary, org: SessionOrganizer) -> Bool {
        org.keepUnseenInFollowUp && s.isUnseen && isDone(s)
    }

    /// Sessions by project folder, the projects in the order their first
    /// session comes in `nodes`. With `order`, in that order instead, each
    /// folder in it shown even with no sessions. Saved projects show their
    /// name from `names`, other folders theirs.
    static func projectGroups(_ nodes: [SidebarNode], server: UUID, org: SessionOrganizer,
                              names saved: [String: String] = [:], order: [String]? = nil) -> [ProjectGroup] {
        var folders = order ?? []
        var listed = Set(folders)
        var members: [String: [SidebarNode]] = [:]
        for n in nodes {
            let f = ProjectGroup.folder(of: n.session.projectDir)
            if listed.insert(f).inserted { folders.append(f) }
            members[f, default: []].append(n)
        }
        func last(_ f: String) -> String { (f as NSString).lastPathComponent }
        let names = Dictionary(grouping: folders.filter { saved[$0] == nil }, by: last).mapValues(\.count)
        return folders.map { f in
            var name = f.isEmpty ? tr("No Folder") : f == ProjectGroup.scratchFolder ? tr("Scratch") : saved[f] ?? last(f)
            if saved[f] == nil, names[name, default: 0] > 1 {
                let up = last((f as NSString).deletingLastPathComponent)
                if !up.isEmpty && up != "/" { name = up + "/" + name }
            }
            let id = ProjectGroup.id(server, f)
            return ProjectGroup(server: server, folder: f, name: name, nodes: members[f] ?? [], collapsed: org.isProjectCollapsed(id))
        }
    }

    static func merge(_ sections: [SidebarSection], org: SessionOrganizer) -> MergedSidebar? {
        guard !sections.contains(where: { $0.flat != nil }) else { return nil }
        let order = placedSorter(org.sort)
        func sorted(_ items: [PlacedNode]) -> [PlacedNode] { items.sorted(by: order) }
        var out = MergedSidebar()
        out.pinned = sorted(sections.flatMap { s in s.pinned.map { PlacedNode(node: $0, conn: s.conn) } })
        let inUse = sections.reduce(into: Set<String>()) { $0.formUnion($1.conn.groupNames) }
        let filtered = sections.contains(where: \.filtered)
        for name in org.orderedGroups(inUse: inUse) {
            let items = sorted(sections.flatMap { s in
                (s.groups.first { $0.name == name }?.nodes ?? []).map { PlacedNode(node: $0, conn: s.conn) }
            })
            if items.isEmpty && filtered { continue }
            out.groups.append(MergedGroup(name: name, items: items, collapsed: org.isCollapsed(name)))
        }
        return out
    }

    static func matches(_ s: SessionSummary, _ q: String) -> Bool {
        s.title.lowercased().contains(q) || s.cwd.lowercased().contains(q) || s.provider.name.lowercased().contains(q)
            || (s.preview?.lowercased().contains(q) ?? false) || s.id.hasPrefix(q) || s.nativeID.hasPrefix(q)
            || (s.group?.lowercased().contains(q) ?? false)
    }

    static func sorter(_ sort: SessionSort, on conn: ServerConnection) -> (SessionSummary, SessionSummary) -> Bool {
        let now = Date()
        return { precedes($0, conn, $1, conn, sort: sort, now: now) }
    }

    private static func placedSorter(_ sort: SessionSort) -> (PlacedNode, PlacedNode) -> Bool {
        let now = Date()
        return { precedes($0.node.session, $0.conn, $1.node.session, $1.conn, sort: sort, now: now) }
    }

    private static func precedes(_ a: SessionSummary, _ left: ServerConnection, _ b: SessionSummary, _ right: ServerConnection,
                                 sort: SessionSort, now: Date) -> Bool {
        switch sort {
        case .updated: break
        case .created:
            if a.createdAt != b.createdAt { return a.createdAt > b.createdAt }
        case .title, .project:
            let r = sort == .title ? a.title.localizedStandardCompare(b.title) : a.cwd.localizedStandardCompare(b.cwd)
            if r != .orderedSame { return r == .orderedAscending }
        }
        let x = left.sidebarRecency.date(for: a, now: now)
        let y = right.sidebarRecency.date(for: b, now: now)
        if x != y { return x > y }
        if a.id != b.id { return a.id < b.id }
        return left.id.uuidString < right.id.uuidString
    }

    /// Where a session's row is drawn: the area holding it and the rows it is
    /// nested under (outermost first). A session pinned, or in another group
    /// than its parent, stands on its own, so a parent link alone says
    /// nothing about where it is. Nil when the row isn't in the list.
    static func place(of session: SessionRef, sections: [SidebarSection], merged: MergedSidebar?) -> RowPlace? {
        func path(in nodes: [SidebarNode], _ above: [SessionRef] = []) -> [SessionRef]? {
            for n in nodes {
                if n.ref == session { return above }
                if let p = path(in: n.children, above + [n.ref]) { return p }
            }
            return nil
        }
        if let merged {
            if let p = path(in: merged.pinned.map(\.node)) { return RowPlace(area: .pinned, ancestors: p) }
            for g in merged.groups {
                if let p = path(in: g.items.map(\.node)) { return RowPlace(area: .group(g.name), ancestors: p) }
            }
        }
        for s in sections where s.conn.id == session.server {
            if let flat = s.flat {
                return path(in: flat).map { RowPlace(area: .server(foldable: s.serverFoldable), ancestors: $0) }
            }
            if let p = path(in: s.pinned) { return RowPlace(area: .pinned, ancestors: p) }
            for g in s.groups {
                if let p = path(in: g.nodes) { return RowPlace(area: .group(g.name), ancestors: p) }
            }
            for g in s.projects {
                if let p = path(in: g.nodes) { return RowPlace(area: .project(g.id, other: false), ancestors: p) }
            }
            for g in s.otherProjects {
                if let p = path(in: g.nodes) { return RowPlace(area: .project(g.id, other: true), ancestors: p) }
            }
            if let p = path(in: s.ungrouped) { return RowPlace(area: .server(foldable: true), ancestors: p) }
        }
        return nil
    }

    /// How many recent subagents show before "Show all".
    static let agentPreview = 5

    /// Subagents listed under a session (newest first): the most recent few,
    /// unless the list is opened fully.
    static func shownAgents(_ all: [SubagentInfo], showAll: Bool) -> [SubagentInfo] {
        guard !showAll, all.count > agentPreview + 1 else { return all }
        return Array(all.prefix(agentPreview))
    }

    /// Rows in display order, for keyboard navigation and ⇧-click ranges.
    static func visibleOrder(_ sections: [SidebarSection], merged: MergedSidebar? = nil, org: SessionOrganizer,
                             showAll: Set<SessionRef> = []) -> [SessionRef] {
        var out: [SessionRef] = []
        func walk(_ n: SidebarNode, _ conn: ServerConnection) {
            out.append(n.ref)
            guard org.isExpanded(n.ref) else { return }
            for c in n.children { walk(c, conn) }
            for a in shownAgents(conn.subagents[n.session.id] ?? [], showAll: showAll.contains(n.ref)) {
                out.append(SessionRef(server: n.ref.server, session: n.session.id, agent: a.id))
            }
        }
        if let merged {
            if !org.pinnedCollapsed { merged.pinned.forEach { walk($0.node, $0.conn) } }
            for g in merged.groups where !g.collapsed { g.items.forEach { walk($0.node, $0.conn) } }
        }
        for s in sections {
            // Folded servers are skipped by ⌥⌘↑/↓; search results still count.
            if s.serverFoldable, org.isServerCollapsed(s.conn.id) { continue }
            if let flat = s.flat {
                flat.forEach { walk($0, s.conn) }
                continue
            }
            if merged == nil {
                s.pinned.forEach { walk($0, s.conn) }
                for g in s.groups where !g.collapsed { g.nodes.forEach { walk($0, s.conn) } }
            }
            for g in s.projects where !g.collapsed { g.nodes.forEach { walk($0, s.conn) } }
            if !s.otherProjectsCollapsed {
                for g in s.otherProjects where !g.collapsed { g.nodes.forEach { walk($0, s.conn) } }
            }
            s.ungrouped.forEach { walk($0, s.conn) }
        }
        return out
    }
}
