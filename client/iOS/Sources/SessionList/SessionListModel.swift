import SwiftUI

/// One row of the session list. The list is worked out as flat rows, one
/// view each, so only the rows on screen are built: rows that came as a
/// group of views (a session with its search matches, child sessions and
/// subagents) made the list build every one of them, on every change.
enum ListRow: Identifiable, Equatable {
    case session(SessionEntry)
    /// A message that matched the search, under its session.
    case snippet(session: SessionRef, hit: ContentHit, depth: Int)
    case subagent(session: SessionRef, info: SubagentInfo, depth: Int)
    /// "Show all N subagents" / "Show only the latest".
    case agentsToggle(session: SessionRef, shown: Int, total: Int, depth: Int)
    /// An expanded session whose subagents aren't here (yet).
    case agentsNote(session: SessionRef, supported: Bool, depth: Int)
    case project(ProjectEntry)
    /// The fold holding the projects that aren't starred.
    case otherProjects(server: UUID, count: Int, busy: Int, collapsed: Bool)
    case note(id: String, text: String)
    /// "No sessions" under a project without any.
    case projectNote(project: String)
    case older(server: UUID, count: Int, showing: Bool)
    /// Copies hidden on a server because another one runs them.
    case mirrors(server: UUID, count: Int, hosts: [String])

    var id: String {
        switch self {
        case .session(let e): return "s|\(e.node.ref.server.uuidString)|\(e.node.ref.session)"
        case .snippet(let s, _, _): return "h|\(s.server)|\(s.session)"
        case .subagent(let s, let a, _): return "a|\(s.session)|\(a.id)"
        case .agentsToggle(let s, _, _, _): return "t|\(s.session)"
        case .agentsNote(let s, _, _): return "n|\(s.session)"
        case .project(let p): return "p|\(p.group.id)"
        case .otherProjects(let server, _, _, _): return "o|\(server.uuidString)"
        case .note(let id, _): return "e|\(id)"
        case .projectNote(let p): return "pe|\(p)"
        case .older(let server, _, _): return "old|\(server.uuidString)"
        case .mirrors(let server, _, _): return "m|\(server.uuidString)"
        }
    }
}

/// What the list itself reads off a row: its insets, what is behind it (the
/// session's state on the leading edge) and the hairlines around it.
struct ListRowStyle {
    /// Nil for the list's own.
    var insets: EdgeInsets?
    var state: SessionState?
    var live = false
    var background = false
    var top = false
    var bottom = false

    /// A session or subagent: edge to edge, hairlines between rows.
    static func session(state: SessionState?, live: Bool = false, background: Bool = false, bottom: Bool = true) -> ListRowStyle {
        ListRowStyle(insets: EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 0), state: state, live: live, background: background,
                     top: true, bottom: bottom)
    }
    /// Tight rows on the list's own background.
    static let compact = ListRowStyle(insets: EdgeInsets(top: 5, leading: 12, bottom: 5, trailing: 8))
    /// A folding title inside a section (as `FoldHeader` sets for a section's header).
    static let title = ListRowStyle(insets: EdgeInsets(top: 6, leading: 12, bottom: 2, trailing: 8))
}

extension ListRow {
    var style: ListRowStyle {
        switch self {
        case .session(let e):
            let s = e.node.session
            // What follows a session (its search matches) stays attached to it.
            return .session(state: s.shownState, live: s.live, background: s.hasBackgroundWork, bottom: e.node.hit == nil)
        case .subagent(_, let info, _):
            return .session(state: info.running == true ? .running : nil)
        case .project, .otherProjects:
            return .title
        case .projectNote:
            return ListRowStyle()
        case .snippet, .agentsToggle, .agentsNote, .note, .older, .mirrors:
            return .compact
        }
    }
}

struct SessionEntry: Equatable {
    var node: SidebarNode
    var depth: Int
    var expandable: Bool
    var expanded: Bool
    /// SSH session or missing folder: can be read but not sent to.
    var viewOnly: Bool
    /// The server's name, in areas that mix servers.
    var serverTag: String?
}

struct ProjectEntry: Equatable {
    var group: ProjectGroup
    var starred: Bool
}

struct ListSection: Identifiable, Equatable {
    enum Kind: Equatable {
        /// Rows without a header.
        case bare
        case period(String)
        case pinned(count: Int)
        /// `template`: its latest session, where a new one in it starts from.
        case group(name: String, count: Int, collapsed: Bool, template: SessionRef?)
        case server(UUID, hiddenMirrors: Set<String>, expanded: Bool)
    }
    var id: String
    var kind: Kind
    var rows: [ListRow]
}

/// What the session list draws.
struct ListContent: Equatable {
    var sections: [ListSection] = []
    /// Groups in display order, for a group's Move Up / Down.
    var groupNames: [String] = []
    /// The filter bar's counts.
    var agentCounts: [AgentKind: Int] = [:]
    var activityCounts: [SessionActivity: Int] = [:]
    var hasServers = false
    /// Some server runs more than Claude Code.
    var multipleAgents = false
    /// Minutes on the clock: rows show how long ago, which moves on without any event.
    var minute = 0
}

/// Works the list out from the servers' sessions and the organizer, apart
/// from the view: at most a few times a second however many events arrive,
/// and not at all while a session covers the list. Done in the view's body,
/// it ran for every event of every session, also under an open session.
@MainActor
@Observable
final class SessionListModel {
    struct Inputs: Equatable {
        var server: UUID?
        var query = ""
        var agent: AgentKind?
        var activity: Set<SessionActivity> = []
        /// Sessions whose whole subagent list is open.
        var showAllAgents: Set<SessionRef> = []
        var date = Date()
    }

    private(set) var content = ListContent()

    /// Changes closer together than this are drawn as one.
    static let pause: TimeInterval = 0.2

    @ObservationIgnored private var store: ServerStore?
    @ObservationIgnored private var org: SessionOrganizer?
    @ObservationIgnored private var projects: ProjectStore?
    @ObservationIgnored private var search: ContentSearch?
    @ObservationIgnored private var inputs = Inputs()
    @ObservationIgnored private var visible = true
    /// Something the list is made from changed since it was worked out.
    @ObservationIgnored private var stale = false
    @ObservationIgnored private var pending: Task<Void, Never>?
    @ObservationIgnored private var last: TimeInterval = 0
    @ObservationIgnored private var clock: Task<Void, Never>?

    func attach(store: ServerStore, org: SessionOrganizer, projects: ProjectStore, search: ContentSearch) {
        guard self.store == nil else { return }
        self.store = store
        self.org = org
        self.projects = projects
        self.search = search
        refresh()
        clock = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 30_000_000_000)
                guard let self else { return }
                if self.visible { self.refresh() } else { self.stale = true }
            }
        }
    }

    /// What the user picked in the view (search text, filters): drawn at once.
    func set(_ new: Inputs) {
        guard new != inputs else { return }
        inputs = new
        refresh()
    }

    func setVisible(_ on: Bool) {
        visible = on
        if on, stale { refresh() }
    }

    /// Works the list out now. Call it inside `withAnimation` after a change
    /// that should animate (folding): the change alone is drawn a moment later.
    func refresh() {
        pending?.cancel()
        pending = nil
        stale = false
        last = ProcessInfo.processInfo.systemUptime
        let new = withObservationTracking {
            Perf.time("list.build") { compute() }
        } onChange: { [weak self] in
            DispatchQueue.main.async { self?.changed() }
        }
        if new != content { content = new }
    }

    private func changed() {
        stale = true
        guard visible, pending == nil else { return }
        let wait = max(0, Self.pause - (ProcessInfo.processInfo.systemUptime - last))
        pending = Task { [weak self] in
            if wait > 0 { try? await Task.sleep(nanoseconds: UInt64(wait * 1e9)) }
            guard !Task.isCancelled, let self else { return }
            self.pending = nil
            if self.visible { self.refresh() }
        }
    }

    // MARK: Rows

    private func compute() -> ListContent {
        guard let store, let org, let projects, let search else { return ListContent() }
        var out = ListContent()
        out.minute = Int(Date().timeIntervalSinceReferenceDate / 60)
        out.hasServers = !store.servers.isEmpty
        let visible = org.visible(store.orderedConnections)
        let conns = visible.first { $0.id == inputs.server }.map { [$0] } ?? visible
        // Only shown servers: a copy whose server is hidden stays listed.
        let mirrors = MirrorIndex(conns)
        let query = inputs.query
        let searching = !query.trimmingCharacters(in: .whitespaces).isEmpty
        let sidebar = conns.map {
            SidebarBuilder.build($0, org: org, query: query, projects: projects.sidebarProjects(on: $0.id), mirrors: mirrors,
                                 hits: search.hits(for: $0.id, query: query), agent: inputs.agent, activity: inputs.activity)
        }
        for s in sidebar {
            out.agentCounts.merge(s.agentCounts, uniquingKeysWith: +)
            out.activityCounts.merge(s.activityCounts, uniquingKeysWith: +)
        }
        out.multipleAgents = conns.contains { $0.info?.agents != nil }
        // Server names on rows only when the list shows more than one server.
        func tag(_ c: ServerConnection) -> String? { conns.count > 1 ? c.displayName : nil }
        let flat = Flattener(org: org, showAll: inputs.showAllAgents)

        if org.activityView {
            let timeline = SidebarBuilder.timeline(sidebar)
            if timeline.isEmpty && !sidebar.isEmpty {
                out.sections.append(ListSection(id: "none", kind: .bare, rows: [.note(id: "none", text: tr("No matches"))]))
            }
            for period in ActivityPeriod.split(timeline, now: inputs.date) {
                var rows: [ListRow] = []
                for p in period.items { flat.add(p.node, conn: p.conn, serverTag: tag(p.conn), to: &rows) }
                out.sections.append(ListSection(id: "period|\(period.id)", kind: .period(period.label), rows: rows))
            }
            return out
        }

        let merged = SidebarBuilder.merge(sidebar, org: org)
        if let merged {
            out.groupNames = merged.groupNames
            if !merged.pinned.isEmpty {
                var rows: [ListRow] = []
                for p in merged.pinned {
                    // The header says they're pinned; the row's pin would only take room.
                    var n = p.node
                    n.pinned = false
                    flat.add(n, conn: p.conn, serverTag: tag(p.conn), to: &rows)
                }
                out.sections.append(ListSection(id: "pinned", kind: .pinned(count: merged.pinned.count), rows: rows))
            }
            for g in merged.groups {
                var rows: [ListRow] = []
                if g.items.isEmpty {
                    rows.append(.note(id: "group|\(g.name)", text: tr("Use Move to Group on a session (long press) to add it here")))
                }
                for p in g.items { flat.add(p.node, conn: p.conn, serverTag: tag(p.conn), to: &rows) }
                let latest = g.items.max { $0.node.session.updatedAt < $1.node.session.updatedAt }?.node.ref
                out.sections.append(ListSection(id: "group|\(g.name)",
                                                kind: .group(name: g.name, count: g.items.count, collapsed: g.collapsed, template: latest),
                                                rows: rows))
            }
        }

        for section in sidebar {
            let conn = section.conn
            let hidden = org.showMirrors ? [] : mirrors.hidden(on: conn.id)
            let filtering = searching || !inputs.activity.isEmpty
            // Search shows matches even in folded servers, without unfolding them.
            let expanded = section.flat != nil && filtering ? true : !org.isServerCollapsed(conn.id)
            var rows: [ListRow] = []
            if let list = section.flat {
                if list.isEmpty {
                    rows.append(.note(id: "empty|\(conn.id)", text: filtering ? tr("No matches") : tr("No archived sessions")))
                }
                for n in list { flat.add(n, conn: conn, to: &rows) }
            } else {
                if merged == nil {
                    for n in section.pinned { flat.add(n, conn: conn, to: &rows) }
                    for g in section.groups {
                        for n in g.nodes { flat.add(n, conn: conn, to: &rows) }
                    }
                }
                func project(_ p: ProjectGroup) {
                    let starred = p.hasFolder && projects.project(server: conn.id, section: p.folder)?.starred == true
                    rows.append(.project(ProjectEntry(group: p, starred: starred)))
                    guard !p.collapsed else { return }
                    if p.nodes.isEmpty { rows.append(.projectNote(project: p.id)) }
                    for n in p.nodes { flat.add(n, conn: conn, to: &rows) }
                }
                section.projects.forEach(project)
                if !section.otherProjects.isEmpty {
                    rows.append(.otherProjects(server: conn.id, count: section.otherProjects.reduce(0) { $0 + $1.nodes.count },
                                               busy: section.otherProjects.reduce(0) { $0 + $1.busy },
                                               collapsed: section.otherProjectsCollapsed))
                    if !section.otherProjectsCollapsed { section.otherProjects.forEach(project) }
                }
                for n in section.ungrouped { flat.add(n, conn: conn, to: &rows) }
                let empty = merged != nil ? section.ungrouped.isEmpty && section.projects.isEmpty && section.otherProjects.isEmpty
                                          : section.isEmpty
                if empty, conn.status == .online, section.older == 0 || section.showingOlder {
                    rows.append(.note(id: "empty|\(conn.id)",
                                      text: section.filtered ? tr("No matches")
                                          : org.filter == .recent ? tr("No activity in the last 3 days") : tr("No sessions")))
                }
                if section.older > 0 {
                    rows.append(.older(server: conn.id, count: section.older, showing: section.showingOlder))
                }
            }
            if !hidden.isEmpty {
                let hosts = Set(hidden.compactMap { mirrors.target[conn.id]?[$0] }).compactMap { store.connection($0)?.displayName }.sorted()
                rows.append(.mirrors(server: conn.id, count: hidden.count, hosts: hosts))
            }
            out.sections.append(ListSection(id: "server|\(conn.id)", kind: .server(conn.id, hiddenMirrors: hidden, expanded: expanded), rows: rows))
        }
        return out
    }

    /// Turns a session's tree into rows: the session, its search matches
    /// and, when expanded, its child sessions and subagents.
    private struct Flattener {
        let org: SessionOrganizer
        let showAll: Set<SessionRef>

        @MainActor
        func add(_ n: SidebarNode, conn: ServerConnection, depth: Int = 0, serverTag: String? = nil, to rows: inout [ListRow]) {
            let nests = !org.activityView
            let expanded = nests && org.isExpanded(n.ref)
            let allAgents = conn.subagents[n.session.id] ?? []
            let expandable = nests && (!n.children.isEmpty || (n.session.subagentCount ?? 0) > 0 || !allAgents.isEmpty)
            rows.append(.session(SessionEntry(node: n, depth: depth, expandable: expandable, expanded: expanded,
                                              viewOnly: conn.isViewOnly(n.session), serverTag: serverTag)))
            if let hit = n.hit, !hit.snippets.isEmpty {
                rows.append(.snippet(session: n.ref, hit: hit, depth: depth))
            }
            guard expanded, expandable else { return }
            for c in n.children { add(c, conn: conn, depth: depth + 1, to: &rows) }
            let agents = SidebarBuilder.shownAgents(allAgents, showAll: showAll.contains(n.ref))
            for a in agents { rows.append(.subagent(session: n.ref, info: a, depth: depth + 1)) }
            if allAgents.count > SidebarBuilder.agentPreview + 1 {
                rows.append(.agentsToggle(session: n.ref, shown: agents.count, total: allAgents.count, depth: depth + 1))
            }
            if allAgents.isEmpty && n.children.isEmpty {
                rows.append(.agentsNote(session: n.ref, supported: conn.supportsSubagents, depth: depth + 1))
            }
        }
    }
}
