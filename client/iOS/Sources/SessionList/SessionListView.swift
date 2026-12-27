import SwiftUI

/// The home screen: every server's sessions, organized like the Mac sidebar
/// (pinned, groups spanning servers, then each server's own sessions).
/// `SessionListModel` works out what to show; this draws it, one view per row.
struct SessionListView: View {
    @Environment(ServerStore.self) private var store
    @Environment(Navigation.self) private var nav
    @Environment(SessionOrganizer.self) private var org
    @Environment(ProjectStore.self) private var projects
    @Environment(\.theme) private var theme
    @AppStorage("usageCollapsed") private var usageCollapsed = false
    @State private var model = SessionListModel()
    @State private var agentFilter: AgentKind?
    @State private var activityDate = Date()
    @State private var activityFilter: Set<SessionActivity> = []
    @State private var query = ""
    @State private var search = ContentSearch()
    @State private var prompt: ListPrompt?
    @State private var promptText = ""
    @State private var notice: String?
    /// Sessions whose whole subagent list is open.
    @State private var showAllAgents: Set<SessionRef> = []
    @State private var inbox = false
    @State private var settings = false
    @State private var agentSettings = false
    @State private var addingServer = false
    @State private var orderingGroups = false

    /// More than one server shown in the list.
    private var multipleServers: Bool { org.visible(store.orderedConnections).count > 1 }

    private var inputs: SessionListModel.Inputs {
        SessionListModel.Inputs(query: query, agent: agentFilter, activity: activityFilter, showAllAgents: showAllAgents, date: activityDate)
    }

    /// A change that folds or unfolds rows, animated: the list is worked out
    /// inside the animation (on its own it follows a moment later, unanimated).
    private func fold(_ change: () -> Void) {
        withAnimation(.easeOut(duration: 0.15)) {
            change()
            model.refresh()
        }
    }

    var body: some View {
        let content = model.content
        List {
            if store.servers.isEmpty {
                WelcomeCard { addingServer = true }
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 12))
            }
            ForEach(content.sections) { section in
                sectionView(section, content)
            }
            usageSection
        }
        .listStyle(.plain)
        .safeAreaInset(edge: .top, spacing: 0) {
            AgentFilterBar(counts: content.agentCounts, states: content.activityCounts, multi: content.multipleAgents,
                           hidden: !content.hasServers, selected: $agentFilter, activity: $activityFilter)
                .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged)) { _ in activityDate = Date() }
                .onReceive(NotificationCenter.default.publisher(for: .NSSystemTimeZoneDidChange)) { _ in activityDate = Date() }
                .background(theme.c.sidebar)
        }
        .environment(\.defaultMinListRowHeight, 28)
        .scrollContentBackground(.hidden)
        .background(theme.c.sidebar)
        .searchable(text: $query, prompt: tr("Search titles, folders, content, groups"))
        .task(id: query) { await search.run(query, on: store.orderedConnections) }
        .refreshable { await refresh() }
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(theme.c.sidebar, for: .navigationBar)
        .toolbar { toolbar }
        .safeAreaInset(edge: .bottom) {
            if let notice {
                NoticeBar(text: notice) { self.notice = nil }
                    .task(id: notice) {
                        try? await Task.sleep(nanoseconds: 6_000_000_000)
                        if self.notice == notice { self.notice = nil }
                    }
            }
        }
        .onAppear {
            model.attach(store: store, org: org, projects: projects, search: search)
            model.set(inputs)
            model.setVisible(true)
        }
        // Covered by a session: the list waits until it shows again.
        .onDisappear { model.setVisible(false) }
        .onChange(of: inputs) { _, new in model.set(new) }
        .sheet(isPresented: $inbox) { NotificationInbox() }
        .sheet(isPresented: $settings) { SettingsSheet() }
        .sheet(isPresented: $agentSettings) {
            AgentSettings(initial: org.visible(store.orderedConnections).first?.id ?? store.orderedConnections.first?.id)
        }
        .sheet(isPresented: $orderingGroups) { GroupOrderSheet() }
        .task {
            guard DebugHooks.env["BINARY_SETTINGS"] == "1" else { return }
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            settings = true
        }
        .sheet(isPresented: $addingServer) {
            NavigationStack {
                ServerEditor(config: nil, standalone: true) { store.add($0) }
            }
        }
        .alert(prompt?.title ?? "", isPresented: Binding(get: { prompt != nil }, set: { if !$0 { prompt = nil } }), presenting: prompt) { p in
            TextField(p.placeholder, text: $promptText)
            Button(tr("Cancel"), role: .cancel) {}
            Button(p.confirm) { commit(p, promptText.trimmingCharacters(in: .whitespacesAndNewlines)) }
        } message: { p in
            if let m = p.message { Text(m) }
        }
    }

    // MARK: Toolbar

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            Button { settings = true } label: {
                Label(tr("Settings"), systemImage: "gearshape")
            }
        }
        ToolbarItemGroup(placement: .topBarTrailing) {
            Button { inbox = true } label: {
                Image(systemName: "bell")
                    .overlay(alignment: .topTrailing) {
                        if store.unreadCount > 0 {
                            Text(store.unreadCount > 99 ? "99+" : String(store.unreadCount))
                                .font(.system(size: 10, weight: .bold)).monospacedDigit()
                                .foregroundStyle(.white).padding(.horizontal, 4).frame(minWidth: 16, minHeight: 16)
                                .background(.red, in: Capsule()).offset(x: 9, y: -7)
                        }
                    }
            }
            .accessibilityLabel(tr("Unread notifications"))
            .accessibilityValue(String(store.unreadCount))
            Menu {
                Picker(tr("Show"), selection: Binding(get: { org.filter }, set: { org.activityView = false; activityFilter = []; org.filter = $0 })) {
                    ForEach(SessionFilter.allCases) { f in Text(f.label).tag(f) }
                }
                Toggle(tr("Hide External History"), isOn: Binding(get: { org.hideExternalHistory }, set: { org.hideExternalHistory = $0 }))
                Toggle(tr("Show Status Tags"), isOn: Binding(get: { org.showStatusTags }, set: { org.showStatusTags = $0 }))
                Toggle(tr("Show Agent Icons"), isOn: Binding(get: { org.showAgentIcons }, set: { org.showAgentIcons = $0 }))
                Toggle(tr("Keep Unseen Done Sessions in Follow-up"), isOn: Binding(get: { org.keepUnseenInFollowUp }, set: { org.keepUnseenInFollowUp = $0 }))
                Toggle(tr("Ungrouped Sessions by Project"), isOn: Binding(get: { org.grouping == .project }, set: { org.activityView = false; org.grouping = $0 ? .project : .groups }))
                Picker(tr("Sort"), selection: Binding(get: { org.sort }, set: { org.activityView = false; org.sort = $0 })) {
                    ForEach(SessionSort.allCases) { s in Text(s.label).tag(s) }
                }
                .pickerStyle(.menu)
                if multipleServers {
                    Toggle(tr("Show Copies from Other Servers"), isOn: Binding(get: { org.showMirrors }, set: { org.showMirrors = $0 }))
                }
                if store.orderedConnections.count > 1 {
                    let all = store.orderedConnections.map(\.id)
                    Menu(tr("Servers in Sidebar")) {
                        ForEach(store.orderedConnections) { c in
                            Toggle(c.displayName, isOn: Binding(get: { !org.isServerHidden(c.id) },
                                                                set: { org.setServerHidden(c.id, !$0, among: all) }))
                        }
                    }
                }
                Divider()
                if let first = store.orderedConnections.first {
                    Button(tr("New Group…")) { ask(.newGroup(first.id, [])) }
                }
                Button(tr("Group Order…")) { orderingGroups = true }
                    .disabled(store.orderedConnections.allSatisfy { $0.groupNames.isEmpty } && org.groupOrder.isEmpty)
                if store.orderedConnections.contains(where: { $0.info?.agents != nil }) {
                    Button(tr("Agent settings…")) { agentSettings = true }
                }
            } label: {
                Label(tr("Show and Sort"), systemImage: org.filter == .recent && org.sort == .updated && org.grouping == .groups && !org.hideExternalHistory
                      ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
            }
            Button { nav.newSession() } label: {
                Label(tr("New Session"), systemImage: "square.and.pencil")
            }
            .disabled(store.servers.isEmpty)
        }
    }

    // MARK: Sections

    @ViewBuilder
    private func sectionView(_ section: ListSection, _ content: ListContent) -> some View {
        switch section.kind {
        case .bare:
            rows(section)
        case .period(let label):
            Section {
                rows(section)
            } header: {
                Text(label).textCase(nil).font(theme.font(.caption).weight(.semibold))
                    .foregroundStyle(theme.c.textMuted)
            }
        case .pinned(let count):
            Section(isExpanded: Binding(get: { !org.pinnedCollapsed }, set: { on in fold { org.pinnedCollapsed = !on } })) {
                rows(section)
            } header: {
                SectionTitle(icon: "pin.fill", title: tr("Pinned"), count: count, expanded: !org.pinnedCollapsed) {
                    fold { org.pinnedCollapsed.toggle() }
                }
            }
        case .group(let name, let count, let collapsed, let template):
            Section(isExpanded: Binding(get: { !collapsed }, set: { on in if on == collapsed { fold { org.toggleCollapsed(name) } } })) {
                rows(section)
            } header: {
                SectionTitle(icon: "folder", title: name, count: count, expanded: !collapsed) {
                    fold { org.toggleCollapsed(name) }
                } menu: {
                    groupMenu(name, template: template, order: content.groupNames)
                }
            }
        case .server(let id, let hidden, let expanded):
            if let conn = store.connection(id) {
                Section(isExpanded: Binding(get: { expanded }, set: { on in fold { org.setServerCollapsed(id, !on) } })) {
                    rows(section)
                } header: {
                    serverHeader(conn, hidden: hidden, expanded: expanded)
                }
            }
        }
    }

    /// One view per row, whatever its kind: the list then builds only those
    /// on screen. The stack is what makes it one: a `switch` alone counts as
    /// any number of views, and the list builds every row to count them. What
    /// the list reads off a row (insets, background, separators, swipes) is
    /// set on the stack, since it doesn't pass through it.
    private func rows(_ section: ListSection) -> some View {
        ForEach(section.rows) { row in
            let style = row.style
            VStack(alignment: .leading, spacing: 0) { rowView(row) }
                .listRowInsets(style.insets)
                .listRowBackground(StatusStripe(state: style.state, live: style.live, background: style.background))
                .listRowSeparator(style.top ? .visible : .hidden, edges: .top)
                .listRowSeparator(style.bottom ? .visible : .hidden, edges: .bottom)
                .listRowSeparatorTint(theme.c.border)
                .swipeActions(edge: .leading, allowsFullSwipe: true) {
                    if case .session(let e) = row {
                        let pinned = org.isPinned(e.node.ref)
                        Button { org.setPinned([e.node.ref], !pinned) } label: {
                            Label(pinned ? tr("Unpin") : tr("Pin"), systemImage: pinned ? "pin.slash" : "pin")
                        }
                        .tint(theme.c.warning)
                    }
                }
                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                    if case .session(let e) = row {
                        let archived = org.isArchived(e.node.ref)
                        Button { org.setArchived([e.node.ref], !archived) } label: {
                            Label(archived ? tr("Unarchive") : tr("Archive"), systemImage: archived ? "tray.and.arrow.up" : "archivebox")
                        }
                        .tint(theme.c.textMuted)
                    }
                }
        }
    }

    @ViewBuilder
    private func groupMenu(_ name: String, template: SessionRef?, order: [String]) -> some View {
        let i = order.firstIndex(of: name) ?? 0
        let any = store.orderedConnections.first?.id ?? UUID()
        // A new session in the group starts from the folder of its latest one.
        Button { nav.newSession(group: name, template: template) } label: { Label(tr("New Session in Group"), systemImage: "square.and.pencil") }
        Divider()
        Button { ask(.renameGroup(any, name)) } label: { Label(tr("Rename Group…"), systemImage: "pencil") }
        Button { reorderGroups(order, name, to: i - 1) } label: { Label(tr("Move Up"), systemImage: "arrow.up") }
            .disabled(i == 0)
        Button { reorderGroups(order, name, to: i + 1) } label: { Label(tr("Move Down"), systemImage: "arrow.down") }
            .disabled(i >= order.count - 1)
        Button { orderingGroups = true } label: { Label(tr("Group Order…"), systemImage: "arrow.up.arrow.down") }
        Divider()
        Button { ask(.newGroup(any, [])) } label: { Label(tr("New Group…"), systemImage: "folder.badge.plus") }
        Button(role: .destructive) { dissolveEverywhere(name) } label: { Label(tr("Ungroup"), systemImage: "folder.badge.minus") }
    }

    private func serverHeader(_ conn: ServerConnection, hidden: Set<String>, expanded: Bool) -> some View {
        let all = org.visible(store.orderedConnections).map(\.id)
        return ServerSectionHeader(conn: conn, hidden: hidden, expanded: expanded,
                                   onPending: { query = ""; agentFilter = nil; activityFilter = activityFilter == [.waiting] ? [] : [.waiting] },
                                   onToggle: { fold { org.setServerCollapsed(conn.id, expanded) } }) {
            Button { conn.reconnect() } label: { Label(tr("Reconnect"), systemImage: "arrow.clockwise") }
            Button { ask(.newGroup(conn.id, [])) } label: { Label(tr("New Group…"), systemImage: "folder.badge.plus") }
            if all.count > 1 {
                Divider()
                Button { fold { org.collapseOthers(conn.id, among: all) } } label: { Label(tr("Collapse Others"), systemImage: "rectangle.compress.vertical") }
                Button { fold { org.expandAll(all) } } label: { Label(tr("Expand All"), systemImage: "rectangle.expand.vertical") }
                Divider()
                Button { org.setServerHidden(conn.id, true, among: store.orderedConnections.map(\.id)) } label: {
                    Label(tr("Hide from Sidebar"), systemImage: "eye.slash")
                }
            }
        }
    }

    // MARK: Rows

    @ViewBuilder
    private func rowView(_ row: ListRow) -> some View {
        switch row {
        case .session(let e):
            sessionRow(e)
        case .snippet(let session, let snippet, let depth):
            SnippetListRow(snippet: snippet, query: query, depth: depth) { nav.open(session, at: snippet.uuid) }
        case .subagent(let session, let info, let depth):
            SubagentListRow(info: info, depth: depth) {
                nav.selection = SessionRef(server: session.server, session: session.session, agent: info.id)
            }
            .contextMenu {
                Button { copy(info.id) } label: { Label(tr("Copy Subagent ID"), systemImage: "doc.on.doc") }
            }
        case .agentsToggle(let session, let shown, let total, let depth):
            Button {
                if shown < total { showAllAgents.insert(session) } else { showAllAgents.remove(session) }
            } label: {
                Text(shown < total ? tr("Show all \(total) subagents") : tr("Show only the latest \(SidebarBuilder.agentPreview)"))
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.focus)
                    .padding(.leading, SessionListRow.indent(depth) + 4)
            }
        case .agentsNote(_, let supported, let depth):
            Text(supported ? tr("Loading subagents…") : tr("This server can't list subagents"))
                .font(theme.font(.caption))
                .foregroundStyle(theme.c.textFaint)
                .padding(.leading, SessionListRow.indent(depth) + 4)
        case .project(let p):
            projectTitle(p)
        case .otherProjects(let server, let count, let busy, let collapsed):
            // Projects that aren't starred, folded into one section until wanted.
            SectionTitle(icon: "folder.badge.questionmark", title: tr("Other Projects"), count: count, expanded: !collapsed, busy: busy) {
                fold { org.setOtherProjectsCollapsed(server, !collapsed) }
            }
        case .note(_, let text):
            Text(text)
                .font(theme.font(.caption))
                .foregroundStyle(theme.c.textFaint)
        case .projectNote:
            Text(tr("No sessions"))
                .font(theme.font(.caption))
                .foregroundStyle(theme.c.textFaint)
        case .older(let server, let count, let showing):
            Button { fold { org.setShowingOlder(server, !showing) } } label: {
                Text(showing ? tr("Including \(count) older · Show less") : tr("\(count) older hidden · Show more"))
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.textFaint)
            }
        case .mirrors(_, let count, let hosts):
            Button { org.showMirrors = true } label: {
                Text(tr("\(count) copies hidden (they run on \(hosts.joined(separator: ", "))) · Show"))
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.textFaint)
            }
        }
    }

    /// A project inside its server's section (lists don't nest sections):
    /// a folding title row; its sessions are the rows after it.
    private func projectTitle(_ entry: ProjectEntry) -> some View {
        let p = entry.group
        return SectionTitle(icon: "folder", title: p.name, count: p.nodes.count, expanded: !p.collapsed, busy: p.busy,
                            onToggle: { fold { org.setProjectCollapsed(p.id, !p.collapsed) } }) {
            Button { newSession(in: p) } label: { Label(tr("New Session in Project"), systemImage: "square.and.pencil") }
            if p.hasFolder {
                Button { projects.setStarred(server: p.server, section: p.folder, !entry.starred) } label: {
                    Label(entry.starred ? tr("Unstar") : tr("Star"), systemImage: entry.starred ? "star.slash" : "star")
                }
                Button { copy(p.folder) } label: { Label(tr("Copy Path"), systemImage: "doc.on.doc") }
            }
            Divider()
            Button {
                guard let conn = store.connection(p.server) else { return }
                let refs = p.allSessions(on: conn)
                org.setArchived(refs, true)
                notice = tr("Archived \(refs.count) sessions of \(p.name). Show → Archived lists them.")
            } label: { Label(tr("Archive Project's Sessions"), systemImage: "archivebox") }
        }
    }

    /// A project's New Session: in its folder. A starred project with no
    /// sessions has none to take the server from, so it becomes the place
    /// new sessions start instead.
    private func newSession(in p: ProjectGroup) {
        guard let latest = p.nodes.max(by: { $0.session.updatedAt < $1.session.updatedAt })?.ref else {
            if let saved = projects.project(server: p.server, section: p.folder) {
                projects.rememberPlace(StartTarget(server: p.server, folder: saved.folder, project: saved.id))
            }
            nav.newSession()
            return
        }
        nav.newSession(template: latest, folder: p.hasFolder ? p.folder : nil)
    }

    private func sessionRow(_ e: SessionEntry) -> some View {
        let n = e.node
        let subagents = e.expanded && (n.session.subagentCount ?? 0) > 0
        return SessionListRow(node: n, depth: e.depth, expandable: e.expandable, expanded: e.expanded,
                              viewOnly: e.viewOnly, serverTag: e.serverTag,
                              onOpen: { nav.selection = n.ref },
                              onToggle: { fold { org.setExpanded(n.ref, !e.expanded) } })
            .contextMenu { sessionMenu(n) }
            .task(id: subagents ? "\(n.session.id)|\(n.session.updatedAt.timeIntervalSince1970)" : "") {
                guard subagents else { return }
                await store.connection(n.ref.server)?.loadSubagents(n.session.id)
            }
    }

    @ViewBuilder
    private func sessionMenu(_ n: SidebarNode) -> some View {
        let s = n.session
        let pinned = org.isPinned(n.ref)
        Button { org.setPinned([n.ref], !pinned) } label: {
            Label(pinned ? tr("Unpin") : tr("Pin"), systemImage: pinned ? "pin.slash" : "pin")
        }
        Menu {
            let groups = org.orderedGroups(inUse: store.orderedConnections.reduce(into: Set<String>()) { $0.formUnion($1.groupNames) })
            ForEach(groups, id: \.self) { g in
                Button { move([n.ref], to: g) } label: {
                    if s.group == g { Label(g, systemImage: "checkmark") } else { Text(g) }
                }
                .disabled(s.group == g)
            }
            if !groups.isEmpty { Divider() }
            Button(tr("New Group…")) { ask(.newGroup(n.ref.server, [n.ref])) }
            if s.group != nil {
                Button(tr("Remove from Group")) { move([n.ref], to: "") }
            }
        } label: {
            Label(tr("Move to Group"), systemImage: "folder")
        }
        let archived = org.isArchived(n.ref)
        Button { org.setArchived([n.ref], !archived) } label: {
            Label(archived ? tr("Unarchive") : tr("Archive"), systemImage: archived ? "tray.and.arrow.up" : "archivebox")
        }
        Divider()
        Button { ask(.renameSession(n.ref, s.title)) } label: { Label(tr("Rename…"), systemImage: "pencil") }
        Button { nav.newChildSession(of: n.ref) } label: { Label(tr("New Child Session"), systemImage: "plus.bubble") }
        Button { copy(s.nativeID) } label: { Label(tr("Copy Session ID"), systemImage: "number") }
        Button { copy(s.resumeCommand) } label: { Label(tr("Copy Resume Command"), systemImage: "terminal") }
        Button { copy(s.cwd) } label: { Label(tr("Copy Working Directory"), systemImage: "folder") }
        if s.live {
            Divider()
            Button(role: .destructive) {
                Task {
                    do { try await store.connection(n.ref.server)?.stop(s.id) } catch { notice = error.localizedDescription }
                }
            } label: { Label(tr("Stop Process"), systemImage: "stop.circle") }
        }
    }

    // MARK: Plan usage

    @ViewBuilder
    private var usageSection: some View {
        let conns = store.orderedConnections
        if !conns.isEmpty {
            Section(isExpanded: Binding(get: { !usageCollapsed }, set: { usageCollapsed = !$0 })) {
                ForEach(conns) { c in
                    let list = c.usages
                    if !list.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            if conns.count > 1 {
                                Text(c.displayName)
                                    .font(theme.font(.caption).weight(.semibold))
                                    .foregroundStyle(theme.c.textMuted)
                            }
                            ForEach(list, id: \.agent) { item in
                                if list.count > 1 || item.agent != .claude {
                                    HStack(spacing: 5) {
                                        AgentIcon(kind: item.agent, size: 13)
                                        Text(item.agent.name)
                                        if let plan = item.usage.plan { Text(plan.capitalized).foregroundStyle(theme.c.textFaint) }
                                    }
                                    .font(theme.font(.caption).weight(.medium))
                                    .foregroundStyle(theme.c.textMuted)
                                    .padding(.top, 2)
                                }
                                ForEach(item.usage.windows, id: \.kind) { w in
                                    PlanWindowRow(label: Format.planWindowName(w.kind), window: w, showReset: true)
                                }
                            }
                        }
                        .padding(.vertical, 2)
                        .compactRow()
                    } else {
                        Button { Task { await c.refreshUsage(force: true) } } label: {
                            Label(c.displayName + " · " + (c.refreshingUsage ? tr("Refreshing…") : tr("Refresh")), systemImage: "arrow.clockwise")
                        }.disabled(c.refreshingUsage).compactRow()
                    }
                }
            } header: {
                SectionTitle(icon: "chart.bar.xaxis", title: tr("Plan usage"), count: nil, expanded: !usageCollapsed) {
                    withAnimation(.easeOut(duration: 0.15)) { usageCollapsed.toggle() }
                }
            }
        }
    }

    // MARK: Actions

    private func refresh() async {
        for c in store.orderedConnections { c.reconnect() }
        // The list fills in as the streams come back; give them a moment.
        try? await Task.sleep(nanoseconds: 800_000_000)
        for c in store.orderedConnections { await c.refreshUsage(force: true) }
    }

    private func ask(_ p: ListPrompt) {
        promptText = p.initial
        prompt = p
    }

    private func commit(_ p: ListPrompt, _ text: String) {
        guard !text.isEmpty else { return }
        switch p {
        case .renameSession(let ref, _):
            guard let conn = store.connection(ref.server) else { return }
            Task {
                do { try await conn.update(ref.session, SettingsUpdate(title: text)) } catch { notice = error.localizedDescription }
            }
        case .newGroup(let server, let refs):
            org.addGroup(server, text)
            if !refs.isEmpty { move(refs, to: text) }
        case .renameGroup(_, let old):
            // Groups span servers: rename the tag wherever it is used.
            guard text != old else { return }
            Task {
                do {
                    for conn in store.orderedConnections {
                        let ids = conn.sessions.values.filter { $0.group == old }.map(\.id)
                        if !ids.isEmpty { try await conn.setGroup(ids, text) }
                    }
                    org.renameGroup(old, text)
                } catch { notice = error.localizedDescription }
            }
        }
    }

    private func move(_ refs: [SessionRef], to group: String) {
        for (server, list) in Dictionary(grouping: refs.filter { $0.agent == nil }, by: \.server) {
            guard let conn = store.connection(server) else { continue }
            if !group.isEmpty { org.addGroup(server, group) }
            Task {
                do { try await conn.setGroup(list.map(\.session), group) } catch { notice = error.localizedDescription }
            }
        }
    }

    private func dissolveEverywhere(_ name: String) {
        for conn in store.orderedConnections where conn.groupNames.contains(name) {
            let ids = conn.sessions.values.filter { $0.group == name }.map(\.id)
            Task {
                do { try await conn.setGroup(ids, "") } catch { notice = error.localizedDescription }
            }
        }
        org.removeGroup(name)
    }

    private func reorderGroups(_ order: [String], _ name: String, to index: Int) {
        var o = order
        guard let i = o.firstIndex(of: name), index >= 0, index < o.count else { return }
        o.remove(at: i)
        o.insert(name, at: index)
        org.setGroupOrder(o + org.groupOrder.filter { !o.contains($0) })
    }
}

/// What the rename and new-group alerts ask for.
enum ListPrompt {
    case renameSession(SessionRef, String)
    case newGroup(UUID, [SessionRef])
    case renameGroup(UUID, String)

    var title: String {
        switch self {
        case .renameSession: return tr("Rename Session")
        case .newGroup: return tr("New Group")
        case .renameGroup: return tr("Rename Group")
        }
    }

    var message: String? {
        switch self {
        case .newGroup: return tr("Groups live on the server (the session's tag) and show on every client.")
        case .renameGroup: return tr("Every session in the group moves to the renamed group.")
        default: return nil
        }
    }

    var placeholder: String {
        switch self {
        case .renameSession: return tr("Title")
        default: return tr("Group name")
        }
    }

    var confirm: String {
        switch self {
        case .newGroup: return tr("Create")
        default: return tr("Save")
        }
    }

    var initial: String {
        switch self {
        case .renameSession(_, let t): return t
        case .renameGroup(_, let n): return n
        case .newGroup: return ""
        }
    }
}

private struct NotificationInbox: View {
    @Environment(ServerStore.self) private var store
    @Environment(Navigation.self) private var nav
    @Environment(\.dismiss) private var dismiss
    @Environment(\.theme) private var theme
    @State private var saving = false
    @State private var failed = false

    private struct Item: Identifiable {
        let conn: ServerConnection
        let note: AgentNotification
        var id: String { conn.id.uuidString + note.id }
    }

    var body: some View {
        let items = store.orderedConnections.flatMap { conn in
            conn.unread.map { Item(conn: conn, note: $0) }
        }.sorted { $0.note.at > $1.note.at }
        NavigationStack {
            List {
                if failed { Text(tr("Could not mark notifications as read.")).foregroundStyle(theme.c.warning) }
                ForEach(items) { item in
                    Button { read([item], open: item) } label: {
                        row(item)
                    }
                    .buttonStyle(.plain)
                    .swipeActions {
                        Button(tr("Mark as read")) { read([item]) }.tint(theme.c.focus)
                    }
                }
            }
            .disabled(saving)
            .listStyle(.plain)
            .overlay {
                if items.isEmpty {
                    ContentUnavailableView(tr("No unread notifications"), systemImage: "checkmark.circle")
                }
            }
            .navigationTitle(tr("Unread notifications"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(tr("Done")) { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button(tr("Mark all as read")) { read(items) }.disabled(items.isEmpty || saving)
                }
            }
        }
    }

    private func row(_ item: Item) -> some View {
        let n = item.note
        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline) {
                if n.priority == "high" { Image(systemName: "exclamationmark.circle.fill").foregroundStyle(theme.c.warning) }
                Text(n.title).font(.headline)
                Spacer()
                Text(Date(timeIntervalSince1970: n.at / 1000), style: .relative).font(.caption).foregroundStyle(.secondary)
            }
            Text(n.message).font(.callout)
            Text(item.conn.displayName + " · " + (item.conn.sessions[n.session]?.title ?? n.session))
                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
        }
        .padding(.vertical, 5).contentShape(Rectangle())
    }

    private func read(_ items: [Item], open item: Item? = nil) {
        saving = true
        failed = false
        Task {
            defer { saving = false }
            for group in Dictionary(grouping: items, by: { $0.conn.id }).values {
                guard let conn = group.first?.conn else { continue }
                do { try await conn.readNotifications(group.map { $0.note.id }) }
                catch { failed = true }
            }
            if let item, !failed {
                dismiss()
                nav.selection = SessionRef(server: item.conn.id, session: item.note.session)
            }
        }
    }
}
