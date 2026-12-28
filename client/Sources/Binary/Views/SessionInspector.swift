import SwiftUI

/// A session's details (the info sheet): where it runs, how it is organized,
/// what it has used, and the sessions and subagents it started.
struct SessionInspector: View {
    let conn: ServerConnection
    let sessionID: String
    var connected = true
    /// The subagent being viewed, when the detail shows one.
    var currentAgent: String? = nil
    let referenceCard: GitHubReferenceCard
    var onRename: (() -> Void)? = nil

    @Environment(SessionOrganizer.self) private var org
    @Environment(Navigation.self) private var nav
    @Environment(\.theme) private var theme
    @State private var notice: String?
    @State private var taskOutput: TaskOutputRequest?
    @State private var newGroup = false
    @State private var groupName = ""
    /// The whole subagent list is open (else only the latest few).
    @State private var showAllAgents = false
    @State private var missingAgents = false
    @State private var retry = 0
    @Environment(\.scenePhase) private var phase

    private struct RosterKey: Equatable {
        let ref: SessionRef
        let count: Int?
        let swarm: SwarmStatus?
        let active: Bool
        let retry: Int
    }

    private var s: SessionSummary? { conn.sessions[sessionID] }
    private var ref: SessionRef { SessionRef(server: conn.id, session: sessionID) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let s {
                    sessionCard(s)
                    referenceCard
                    if s.live { processCard(s) } else if s.hold != nil && !(s.tasks ?? []).isEmpty { heldTasksCard(s) }
                    tasksCard(s)
                    usageCard(s)
                    organizeCard(s)
                    actionsCard(s)
                } else {
                    Text(tr("This session is no longer on the server."))
                        .font(theme.font(.callout))
                        .foregroundStyle(theme.c.textMuted)
                }
            }
            .padding(12)
            .slimScrollers()
        }
        .fillAvailable()
        .background(theme.c.background)
        .sheet(item: $taskOutput) { TaskOutputView(request: $0) }
        .task(id: RosterKey(ref: ref, count: s?.subagentCount, swarm: s?.swarm, active: phase == .active, retry: retry)) {
            missingAgents = false
            guard phase == .active, let s, (s.subagentCount ?? 0) > 0 || s.swarm != nil else { return }
            // The session summary can precede the roster, even on a successful GET.
            for delay in [0, 500, 1500, 3000] {
                if delay > 0 { try? await Task.sleep(for: .milliseconds(delay)) }
                guard !Task.isCancelled, conn.supportsSubagents else { return }
                await conn.loadSubagents(sessionID)
                guard !Task.isCancelled, conn.subagents[sessionID]?.isEmpty != false else { return }
            }
            missingAgents = true
        }
        // The panel stays while sessions are switched (DetailColumn).
        .onChange(of: sessionID) { _, _ in
            notice = nil
            showAllAgents = false
        }
        .alert(tr("New Group"), isPresented: $newGroup) {
            TextField(tr("Group name"), text: $groupName)
            Button(tr("Cancel"), role: .cancel) {}
            Button(tr("Create")) {
                let g = groupName.trimmingCharacters(in: .whitespacesAndNewlines)
                if !g.isEmpty { setGroup(g) }
            }
        }
    }

    // MARK: Cards

    private func sessionCard(_ s: SessionSummary) -> some View {
        InspectorCard("session", title: tr("Session")) {
            HStack(spacing: 8) {
                StatusPill(state: s.shownState, live: s.live, hold: s.hold, background: s.hasBackgroundWork, text: s.statusText)
                if let activity = s.activity, !activity.isEmpty, activity != s.statusText {
                    Text(activity).font(theme.font(.caption)).foregroundStyle(theme.c.textMuted)
                }
                Spacer()
                if !connected {
                    Image(systemName: "wifi.exclamationmark").foregroundStyle(theme.c.warning)
                }
            }
            if let h = s.hold {
                InfoRow(icon: h.icon, label: tr("Held by"), value: h.shortName + " · " + h.activityName)
            }
            if s.status == .error, let e = s.error, !e.isEmpty {
                Text(e)
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.danger)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let host = s.sshHost {
                InfoRow(icon: "network", label: tr("Location"), value: "SSH · " + host)
            } else if conn.isViewOnly(s) {
                InfoRow(icon: "questionmark.folder", label: tr("Location"), value: tr("Folder no longer exists"))
            }
            InfoRow(icon: "cpu", label: tr("Agent"), value: s.provider.name) {
                AgentIcon(kind: s.provider)
            }
            if let w = s.worktree, !w.isEmpty {
                InfoRow(icon: "square.stack.3d.up", label: "Worktree", value: Format.path(w, cwd: nil), mono: true, scrollable: true, help: w)
            }
            InfoRow(icon: "server.rack", label: tr("Server"), value: conn.displayName,
                    help: ([conn.config.url] + (conn.info.map { ["\($0.hostname) · \($0.os)/\($0.arch) · binaryd \($0.version)"] } ?? [])).joined(separator: "\n"))
            InfoRow(icon: "folder", label: tr("Directory"), value: Format.path(s.cwd, cwd: nil), mono: true, scrollable: true, help: s.cwd) {
                Button { copy(s.cwd) } label: { Image(systemName: "doc.on.doc") }
                    .buttonStyle(.icon(size: 20))
                    .help(tr("Copy path"))
            }
            if let b = s.gitBranch, !b.isEmpty, b != "HEAD" {
                InfoRow(icon: "arrow.triangle.branch", label: tr("Branch"), value: b, mono: true)
            }
            InfoRow(icon: "number", label: "ID", value: String(s.nativeID.prefix(8)) + "…", mono: true, help: s.nativeID) {
                Button { copy(s.nativeID) } label: { Image(systemName: "doc.on.doc") }
                    .buttonStyle(.icon(size: 20))
                    .help(tr("Copy session ID"))
            }
            if let e = s.agentSource ?? s.entrypoint, !e.isEmpty {
                InfoRow(icon: "app.connected.to.app.below.fill", label: tr("Source"), value: e)
            }
        }
    }

    /// What keeps the process alive: the turn, background tasks, or nothing
    /// (then when the idle timeout closes it).
    private func processCard(_ s: SessionSummary) -> some View {
        let tasks = (s.tasks ?? []).sorted { ($0.ambient == true ? 1 : 0, $0.startedAt ?? .distantPast) < ($1.ambient == true ? 1 : 0, $1.startedAt ?? .distantPast) }
        let busy = s.busyTasks.count
        return InspectorCard("process", title: tr("Process"), trailing: busy > 0 ? tr("\(busy) running") : nil) {
            if let pid = s.pid {
                InfoRow(icon: "terminal", label: "PID", value: String(pid), mono: true)
            }
            ForEach(tasks) { t in
                BackgroundTaskRow(
                    task: t,
                    onOutput: outputAction(t, provider: s.provider),
                    onStop: s.provider == .claude ? {
                        Task {
                            do { try await conn.stopTask(s.id, task: t.id) } catch { notice = error.localizedDescription }
                        }
                    } : nil
                )
            }
            if busy == 0 && s.shownState == .idle {
                Text(idleLine(s))
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.textMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let notice {
                Text(notice)
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Button {
                Task { try? await conn.stop(s.id) }
            } label: {
                Label(tr("Stop Process"), systemImage: "stop.circle")
            }
            .buttonStyle(.themed(.secondary, compact: true))
            .help(busy > 0 ? tr("Ends the process and its background tasks; the session can be resumed")
                  : tr("Ends the process; the session can be resumed"))
        }
    }

    /// Background tasks of a process another program holds, as its transcript
    /// tells them; only that program can stop them.
    private func heldTasksCard(_ s: SessionSummary) -> some View {
        let tasks = (s.tasks ?? []).sorted { ($0.startedAt ?? .distantPast) < ($1.startedAt ?? .distantPast) }
        return InspectorCard("process", title: tr("Process"), trailing: tr("\(tasks.count) running")) {
            ForEach(tasks) { t in BackgroundTaskRow(task: t, onOutput: outputAction(t, provider: s.provider), onStop: nil) }
            if let x = s.hold {
                Text(tr("Running in \(x.holderName); stop them there."))
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.textMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func outputAction(_ task: BackgroundTask, provider: AgentKind) -> (() -> Void)? {
        guard task.type == "shell" else { return nil }
        if provider == .agy && !task.id.hasPrefix("task-") { return nil }
        return {
            taskOutput = TaskOutputRequest(session: ref, task: task.id, title: task.description)
        }
    }

    private func idleLine(_ s: SessionSummary) -> String {
        let head = tr("Idle: nothing running in the background. The process stays open so the next message starts fast.")
        guard let at = s.closesAt else { return head }
        if at <= Date() { return head + " " + tr("It closes shortly.") }
        return head + " " + tr("Closes \(Format.relativeFuture(at)) if unused.")
    }

    private func organizeCard(_ s: SessionSummary) -> some View {
        InspectorCard("organize", title: tr("Organize"), initiallyOpen: false) {
            HStack(spacing: 8) {
                Label(tr("Group"), systemImage: "folder")
                    .foregroundStyle(theme.c.textMuted)
                Spacer()
                Menu {
                    let groups = org.orderedGroups(conn.id, inUse: conn.groupNames)
                    ForEach(groups, id: \.self) { g in
                        Button { setGroup(g) } label: {
                            if s.group == g { Label(g, systemImage: "checkmark") } else { Text(g) }
                        }
                    }
                    if !groups.isEmpty { Divider() }
                    Button(tr("New Group…")) {
                        groupName = ""
                        newGroup = true
                    }
                    if s.group != nil {
                        Button(tr("Remove from Group")) { setGroup("") }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(s.group ?? tr("None"))
                            .foregroundStyle(s.group == nil ? theme.c.textFaint : theme.c.tag)
                        Image(systemName: "chevron.up.chevron.down")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(theme.c.textFaint)
                    }
                }
                .plainMenu()
            }
            .font(theme.font(.callout))
            ToggleRow(icon: "pin", label: tr("Pinned"),
                      isOn: Binding(get: { org.isPinned(ref) }, set: { org.setPinned([ref], $0) }))
            ToggleRow(icon: "archivebox", label: tr("Archived"),
                      isOn: Binding(get: { org.isArchived(ref) }, set: { org.setArchived([ref], $0) }))
            if let notice {
                Text(notice)
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func usageCard(_ s: SessionSummary) -> some View {
        InspectorCard("usage", title: tr("Usage"), initiallyOpen: false) {
            InfoRow(icon: "dollarsign.circle", label: tr("Cost"), value: Format.cost(s.costUsd) ?? "—",
                    help: tr("Estimated at list price"))
            // 0 means "not counted yet" (the server hasn't loaded the log), not empty.
            InfoRow(icon: "text.bubble", label: tr("Messages"), value: s.messages > 0 ? "\(s.messages)" : "—",
                    help: s.messages > 0 ? nil : tr("Not counted until the session is opened"))
            ContextRow(context: s.context)
            InfoRow(icon: "cpu", label: tr("Model"), value: Format.modelSetting(s.model, last: s.lastModel, info: conn.info?.scoped(s.provider, s.agentOptions)).text)
            InfoRow(icon: "gauge.with.dots.needle.50percent", label: tr("Effort"), value: Format.effortSetting(s.effort, applied: s.appliedEffort).text)
            InfoRow(icon: "lock.shield", label: tr("Permissions"), value: Format.mode(s.permissionMode, agent: s.provider))
            InfoRow(icon: "calendar", label: tr("Created"), value: s.createdAt.formatted(Date.FormatStyle().month().day().hour().minute().locale(Format.locale)))
            InfoRow(icon: "clock", label: tr("Updated"), value: Format.relative(s.updatedAt))
        }
    }

    @ViewBuilder
    private func tasksCard(_ s: SessionSummary) -> some View {
        let children = conn.children(of: s.id).sorted(by: SidebarBuilder.sorter(.updated))
        let agents = conn.subagents[s.id] ?? []
        let roster = agents.filter { $0.swarmState != "stopped" }
        let hasRoster = roster.contains { $0.swarmState != nil }
        let preview = hasRoster ? roster : SidebarBuilder.shownAgents(agents, showAll: false)
        let shown = showAllAgents ? agents : preview
        let count = children.count + max(agents.count, s.subagentCount ?? 0)
        if count > 0 || s.swarm != nil {
            InspectorCard("subtasks", title: tr("Subtasks"), inlineCount: count) {
                if let swarm = s.swarm {
                    Text(swarm.summary).font(theme.font(.caption)).foregroundStyle(theme.c.textMuted)
                    if let warning = swarm.warning {
                        Text(warning).font(theme.font(.caption)).foregroundStyle(theme.c.warning)
                    }
                }
                ForEach(children) { c in
                    TaskRow(icon: nil, state: c.status, live: c.live, title: c.title,
                            detail: Format.relative(c.updatedAt), selected: false) {
                        nav.selection = SessionRef(server: conn.id, session: c.id)
                    }
                }
                if agents.count > preview.count {
                    Button {
                        showAllAgents = shown.count < agents.count
                    } label: {
                        Text(shown.count < agents.count ? tr("Show all \(agents.count) subagents")
                             : hasRoster ? tr("Hide stopped workers") : tr("Show only the latest \(SidebarBuilder.agentPreview)"))
                            .font(theme.font(.caption).weight(.medium))
                            .foregroundStyle(theme.c.textMuted)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.vertical, 2)
                }
                ForEach(shown) { a in
                    // A running one shows the pulsing dot in place of its icon.
                    TaskRow(icon: a.running == true ? nil : "person.2.fill", state: .running, live: true,
                            title: a.shortTitle,
                            detail: a.swarmLabel ?? [(a.updatedAt ?? a.startedAt).map { Format.relative($0) }, a.entries.map { tr("\($0) entries") }]
                                .compactMap { $0 }.joined(separator: " · "),
                            selected: currentAgent == a.id) {
                        nav.selection = SessionRef(server: conn.id, session: s.id, agent: a.id)
                    }
                }
                if missingAgents && conn.supportsSubagents {
                    Button(tr("Retry loading subagents")) { retry += 1 }
                        .font(theme.font(.caption))
                } else if agents.isEmpty && (s.subagentCount ?? 0) > 0 {
                    Text(conn.supportsSubagents ? tr("Loading subagents…") : tr("This server can't list subagents"))
                        .font(theme.font(.caption))
                        .foregroundStyle(theme.c.textFaint)
                }
                if currentAgent != nil {
                    Button {
                        nav.selection = ref
                    } label: {
                        Label(tr("Back to Parent Session"), systemImage: "arrow.turn.left.up")
                    }
                    .buttonStyle(.themed(.secondary, compact: true))
                }
            }
        }
    }

    private func actionsCard(_ s: SessionSummary) -> some View {
        InspectorCard("actions", title: tr("Actions"), initiallyOpen: false) {
            if let onRename {
                ActionRow(icon: "pencil", label: tr("Rename…"), action: onRename)
            }
            ActionRow(icon: "plus.bubble", label: tr("New Child Session…")) {
                nav.newChildSession(of: ref)
            }
            ActionRow(icon: "terminal", label: tr("Copy Resume Command")) {
                copy(s.resumeCommand)
            }
        }
    }

    // MARK: Actions

    private func setGroup(_ g: String) {
        notice = nil
        if !g.isEmpty { org.addGroup(conn.id, g) }
        Task {
            do { try await conn.setGroup([sessionID], g) } catch { notice = error.localizedDescription }
        }
    }
}

// MARK: - Pieces

/// Older pages are scanned separately so opening the inspector doesn't expand the transcript.
struct GitHubReferenceCard: View {
    var cache: GitHubIssueCache = .direct
    var controller: SessionController?
    let references: GitHubReferences

    @Environment(\.theme) private var theme
    @State private var attempt = 0

    private var rows: [GitHubReference] {
        var all = references
        if let older = controller?.referenceHistory?.references { all.merge(older) }
        return all.values
    }

    var body: some View {
        let rows = rows
        let hasEarlier = controller?.needsReferenceHistory == true
        let kinds = Set(rows.map { cache.lookups[$0.id]?.details?.kind ?? $0.kind })
        let heading = kinds == ["PR"] ? tr("Pull Requests") : kinds == ["Issue"] ? tr("Issues") : tr("Issues and PRs")
        if !rows.isEmpty || hasEarlier {
            InspectorCard("issues", title: heading, inlineCount: rows.count) {
                if !rows.isEmpty {
                    GitHubReferenceList(rows: rows, cache: cache)
                        .id(ObjectIdentifier(cache))
                        .id(controller?.ref)
                }
                if controller?.referenceHistoryFailed == true {
                    Button(tr("Retry loading earlier references")) { attempt += 1 }
                } else if hasEarlier {
                    Text(controller?.connected == true ? tr("Checking earlier messages…") : tr("Loaded messages only"))
                        .foregroundStyle(theme.c.textMuted)
                }
            }
            .font(theme.font(.callout))
            .task(id: "\(controller?.referenceHistoryKey ?? "")|\(attempt)") {
                await controller?.loadEarlierReferences()
            }
        }
    }
}

private struct GitHubReferenceList: View {
    let rows: [GitHubReference]
    let cache: GitHubIssueCache

    @Environment(\.theme) private var theme
    @State private var expanded = false
    @State private var order: [String] = []

    var body: some View {
        let byID = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
        let known = Set(order)
        let ranked = order.compactMap { byID[$0] } + rows.filter { !known.contains($0.id) }
        let visible = ranked.prefix(expanded ? ranked.count : GitHubReference.previewCount)
        VStack(alignment: .leading, spacing: 2) {
            if rows.count > GitHubReference.previewCount {
                Button {
                    expanded.toggle()
                } label: {
                    Text(expanded ? tr("Show fewer") : tr("See all"))
                        .padding(.vertical, 4)
                }
                .buttonStyle(.plain)
                .font(theme.font(.caption))
                .foregroundStyle(theme.c.link)
            }
            ForEach(visible) { row in
                GitHubReferenceRow(row: row, lookup: cache.lookups[row.id])
            }
        }
        .onChange(of: cache.revision, initial: true) { _, _ in
            // Publish one order per batch, never one per network response.
            order = GitHubReference.visible(rows, expanded: true) { cache.lookups[$0.id]?.details }.map(\.id)
        }
        .task(id: rows.map(\.id)) {
            while !Task.isCancelled {
                await cache.refresh(rows)
                do { try await Task.sleep(for: .seconds(cache.refreshDelay(for: rows))) } catch { return }
            }
        }
    }
}

struct InspectorCard<Content: View>: View {
    let title: String
    var trailing: String? = nil
    var inlineCount: Int? = nil
    @ViewBuilder let content: () -> Content
    @Environment(\.theme) private var theme
    @AppStorage private var open: Bool

    init(_ section: String, title: String, trailing: String? = nil, inlineCount: Int? = nil,
         initiallyOpen: Bool = true, @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self.trailing = trailing
        self.inlineCount = inlineCount
        self.content = content
        _open = AppStorage(wrappedValue: initiallyOpen, "inspector.open." + section)
    }

    var body: some View {
        let isOpen = open
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeOut(duration: 0.15)) { open = !isOpen }
            } label: {
                HStack(spacing: 6) {
                    Text(title)
                        .font(theme.font(.callout).weight(.semibold))
                        .foregroundStyle(theme.c.heading)
                    if let inlineCount {
                        Text("· \(inlineCount)")
                            .font(theme.font(.caption).monospacedDigit())
                            .foregroundStyle(theme.c.textMuted)
                    }
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(theme.c.textFaint)
                        .rotationEffect(.degrees(isOpen ? 0 : -90))
                    Spacer()
                    if let trailing {
                        Text(trailing)
                            .font(theme.font(.caption).monospacedDigit())
                            .foregroundStyle(theme.c.textFaint)
                    }
                }
                .frame(minHeight: 38)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if isOpen {
                VStack(alignment: .leading, spacing: 9) {
                    content()
                }
                .padding(.top, 11)
            }
        }
        .padding(.horizontal, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct InfoRow<Trailing: View>: View {
    let icon: String
    let label: String
    let value: String
    var mono = false
    var scrollable = false
    var help: String? = nil
    @ViewBuilder var trailing: () -> Trailing
    @Environment(\.theme) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: theme.size(.caption)))
                    .foregroundStyle(theme.c.textFaint)
                    .frame(width: 16)
                Text(label)
                    .font(theme.font(.callout))
                    .foregroundStyle(theme.c.textMuted)
                    .fixedSize()
                if scrollable {
                    Spacer(minLength: 0)
                } else {
                    valueText
                        .truncationMode(.head)
                        .frame(minWidth: 0, maxWidth: .infinity, alignment: .trailing)
                        .clipped()
                }
                HStack(spacing: 8) {
                    trailing()
                }
                .fixedSize()
            }
            if scrollable {
                ScrollView(.horizontal) {
                    valueText.fixedSize(horizontal: true, vertical: false)
                }
                .scrollIndicators(.hidden)
                .defaultScrollAnchor(.trailing)
                .frame(height: theme.size(.callout) + 8)
            }
        }
    }

    private var valueText: some View {
        Text(value)
            .font(mono ? theme.mono(theme.size(.callout) - 1) : theme.font(.callout))
            .foregroundStyle(theme.c.text)
            .lineLimit(1)
            .textSelection(.enabled)
            .help(help ?? value)
    }
}

extension InfoRow where Trailing == EmptyView {
    init(icon: String, label: String, value: String, mono: Bool = false, scrollable: Bool = false, help: String? = nil) {
        self.init(icon: icon, label: label, value: value, mono: mono, scrollable: scrollable, help: help) { EmptyView() }
    }
}

private struct ToggleRow: View {
    let icon: String
    let label: String
    @Binding var isOn: Bool
    @Environment(\.theme) private var theme

    var body: some View {
        Toggle(isOn: $isOn) {
            Label(label, systemImage: icon)
                .font(theme.font(.callout))
                .foregroundStyle(theme.c.textMuted)
        }
        .toggleStyle(.switch)
        .controlSize(.mini)
    }
}

private struct TaskRow: View {
    var icon: String?
    var state: SessionState = .idle
    var live = false
    let title: String
    var detail: String?
    let selected: Bool
    let action: () -> Void
    @Environment(\.theme) private var theme
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                if let icon {
                    IconTile(icon: icon, tint: selected ? theme.c.selectionText : theme.c.external, size: 18)
                } else {
                    StatusDot(state: state, live: live).frame(width: 18)
                }
                Text(title)
                    .font(theme.font(.callout))
                    .foregroundStyle(selected ? theme.c.selectionText : theme.c.text)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let detail {
                    Text(detail)
                        .font(theme.font(.caption))
                        .foregroundStyle(selected ? theme.c.selectionText.opacity(0.75) : theme.c.textFaint)
                        .lineLimit(1)
                        .fixedSize()
                }
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 4)
            .background(RoundedRectangle(cornerRadius: theme.rowRadius, style: .continuous)
                .fill(selected ? theme.c.selection : hover ? theme.c.hover : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .padding(.horizontal, -6)
    }
}

/// A background task: what it is, how long it has run, and a stop button.
private struct BackgroundTaskRow: View {
    let task: BackgroundTask
    let onOutput: (() -> Void)?
    /// Absent when Binary can't stop it (another program runs it).
    let onStop: (() -> Void)?
    @Environment(\.theme) private var theme
    @State private var hover = false
    @State private var stopping = false

    private var icon: String {
        switch task.type {
        case "shell": return "terminal"
        case "subagent": return "person.2.fill"
        case "monitor": return "eye"
        case "workflow": return "flowchart"
        default: return "gearshape.2"
        }
    }

    private var kind: String {
        switch task.type {
        case "shell": return tr("Shell")
        case "subagent": return task.agentType.map { "Agent · \($0)" } ?? "Agent"
        case "monitor": return tr("Monitor")
        case "workflow": return "Workflow"
        default: return task.type
        }
    }

    var body: some View {
        let ambient = task.ambient == true
        HStack(alignment: .top, spacing: 8) {
            IconTile(icon: icon, tint: ambient ? theme.c.textFaint : theme.c.focus, size: 18)
            VStack(alignment: .leading, spacing: 1) {
                Text(task.description.isEmpty ? kind : task.description)
                    .font(theme.font(.callout))
                    .foregroundStyle(ambient ? theme.c.textMuted : theme.c.text)
                    .lineLimit(2)
                    .help(task.description)
                Text([kind, ambient ? tr("housekeeping") : nil,
                      task.startedAt.map { tr("started \(Format.relative($0))") }]
                    .compactMap { $0 }.joined(separator: " · "))
                    .font(theme.font(.small))
                    .foregroundStyle(theme.c.textFaint)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            if let onOutput {
                Button(action: onOutput) { Image(systemName: "text.alignleft") }
                    .buttonStyle(.icon(size: 22))
                    .help(tr("View output"))
                    .accessibilityLabel(tr("View output"))
            }
            if let onStop {
                Button {
                    stopping = true
                    onStop()
                } label: {
                    if stopping { ProgressView().controlSize(.mini) } else { Image(systemName: "stop.fill") }
                }
                .buttonStyle(.icon(size: 22))
                .opacity(hover || stopping ? 1 : 0.35)
                .disabled(stopping)
                .help(tr("Stop this task"))
            }
        }
        .padding(.vertical, 3)
        .contentShape(Rectangle())
        .onHover { hover = $0 }
    }
}

private struct ActionRow: View {
    let icon: String
    let label: String
    var danger = false
    let action: () -> Void
    @Environment(\.theme) private var theme
    @Environment(\.isEnabled) private var enabled
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Label(label, systemImage: icon)
                .font(theme.font(.callout))
                .foregroundStyle(danger ? theme.c.danger : theme.c.text)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 6)
                .padding(.vertical, 4)
                .background(RoundedRectangle(cornerRadius: theme.rowRadius, style: .continuous)
                    .fill(hover && enabled ? theme.c.hover : .clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .opacity(enabled ? 1 : 0.4)
        .onHover { hover = $0 }
        .padding(.horizontal, -6)
    }
}

/// Context window use in the info panel: a full-width bar under the label.
struct ContextRow: View {
    let context: ContextUsage?
    @Environment(\.theme) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                Image(systemName: "gauge.with.needle")
                    .font(.system(size: theme.size(.caption)))
                    .foregroundStyle(theme.c.textFaint)
                    .frame(width: 16)
                Text(tr("Context")).font(theme.font(.callout)).foregroundStyle(theme.c.textMuted)
                Spacer()
                Text(context.map { "\(Int($0.percent.rounded()))%" } ?? "—")
                    .font(theme.font(.callout).monospacedDigit())
                    .foregroundStyle((context?.percent ?? 0) >= 80 ? theme.c.warning : theme.c.text)
            }
            if let c = context {
                UsageBar(percent: c.percent).padding(.leading, 24)
                Text("\(Format.tokens(c.tokens)) / \(Format.tokens(c.max))")
                    .font(theme.font(.small).monospacedDigit())
                    .foregroundStyle(theme.c.textFaint)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
        }
        .help(context == nil ? tr("Known after a turn run from Binary") : tr("Context window used, as of the latest turn"))
    }
}
