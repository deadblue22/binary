import SwiftUI

struct AgentIcon: View {
    let kind: AgentKind
    var size: CGFloat = 17
    /// The session's state color; nil draws the icon muted.
    var tint: Color? = nil
    @Environment(\.theme) private var theme

    var body: some View {
        Image(kind.asset)
            .renderingMode(.template).resizable().scaledToFit()
            .frame(width: size, height: size)
            .foregroundStyle(tint ?? theme.c.textMuted)
            .accessibilityLabel(kind.name)
            .help(kind.name)
    }
}

struct AgentPicker: View {
    let conn: ServerConnection
    @Binding var config: StartConfig
    @Environment(\.theme) private var theme
    @State private var settings = false

    var body: some View {
        VStack(spacing: 12) {
            HStack(spacing: 8) {
                ForEach(AgentKind.allCases) { kind in
                    let active = kind == config.provider
                    let option = conn.info?.agent(kind)
                    let ready = conn.info?.canStart(kind) == true
                    let model = active ? config.model : config.agentDefaults?[kind.rawValue]?.model
                    Button {
                        if ready { config.select(kind) } else { settings = true }
                    } label: {
                        VStack(spacing: 6) {
                            AgentIcon(kind: kind, size: 27)
                            Text(kind.name).font(theme.font(.callout).weight(.semibold))
                                .foregroundStyle(theme.c.text)
                            Text(ready ? Format.model(model, info: conn.info?.scoped(kind)) : option?.label ?? tr("Unavailable"))
                                .font(theme.font(.caption)).foregroundStyle(theme.c.textMuted)
                        }
                        .lineLimit(1).minimumScaleFactor(0.72)
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 3).padding(.vertical, 14)
                        .background(active ? theme.c.focus.opacity(0.08) : theme.c.surface, in: RoundedRectangle(cornerRadius: 13))
                        .overlay(RoundedRectangle(cornerRadius: 13)
                            .strokeBorder(active ? theme.c.focus : theme.c.border, lineWidth: active ? 1.5 : 1))
                        .overlay(alignment: .topTrailing) {
                            if active { Image(systemName: "checkmark.circle.fill").foregroundStyle(theme.c.focus).padding(7) }
                        }
                        .opacity(ready ? 1 : 0.65)
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(active ? .isSelected : [])
                }
            }
            Text(config.provider.hint).font(theme.font(.caption))
                .foregroundStyle(theme.c.textMuted).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: 570)
        .sheet(isPresented: $settings) { AgentSettings(initial: conn.id) }
    }
}

/// The row under the search field: Activity View, one-click status filters
/// for the states worth watching, and a menu for agent and other statuses.
struct AgentFilterBar: View {
    /// Sessions per agent and per status, each counted before its own filter.
    let counts: [AgentKind: Int]
    let states: [SessionActivity: Int]
    /// Some server runs more than Claude Code.
    let multi: Bool
    /// No server is shown: nothing to filter.
    var hidden = false
    @Binding var selected: AgentKind?
    /// Shown statuses; empty shows all. Each toggles on its own.
    @Binding var activity: Set<SessionActivity>
    @Environment(SessionOrganizer.self) private var org
    @Environment(\.theme) private var theme

    /// States kept one click away; the rest live in the menu.
    private static let quick: [SessionActivity] = [.running, .liveIdle, .background, .waiting]

    var body: some View {
        if !hidden {
            let others = SessionActivity.allCases.filter { activity.contains($0) && !Self.quick.contains($0) }
            VStack(spacing: 5) {
                HStack(spacing: 2) {
                    activityToggle
                    Divider().frame(height: 14).padding(.horizontal, 3)
                    ForEach(Self.quick, id: \.self) { state in
                        quickChip(state, states[state, default: 0])
                    }
                    Spacer(minLength: 4)
                    menu(counts: counts, states: states, multi: multi)
                }
                if !others.isEmpty {
                    Button { activity.subtract(others) } label: {
                        HStack(spacing: 6) {
                            ForEach(others, id: \.self) { Image(systemName: $0.symbol) }
                            Text(others.map(\.label).joined(separator: ", ")).fontWeight(.medium).lineLimit(1)
                            Text("\(others.reduce(0) { $0 + states[$1, default: 0] })").monospacedDigit()
                            Spacer()
                            Image(systemName: "xmark")
                        }
                        .font(theme.font(.caption)).foregroundStyle(theme.c.focus)
                        .padding(.horizontal, 10).frame(minHeight: 28)
                        .background(theme.c.focus.opacity(0.09), in: RoundedRectangle(cornerRadius: 8))
                        .contentShape(Rectangle())
                    }.buttonStyle(.plain).help(tr("Clear status filter"))
                        .accessibilityHint(tr("Clear status filter"))
                }
            }
            .padding(.horizontal, 9).padding(.bottom, 6)
        }
    }

    private var activityToggle: some View {
        let on = org.activityView
        return Button { org.activityView.toggle() } label: {
            Image(systemName: on ? "clock.fill" : "clock")
                .font(theme.font(.caption))
                .foregroundStyle(on ? theme.c.focus : theme.c.textMuted)
                .frame(width: 28, height: 26)
                .background(on ? theme.c.focus.opacity(0.14) : Color.clear, in: RoundedRectangle(cornerRadius: 7))
                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(on ? theme.c.focus.opacity(0.5) : Color.clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(tr("Activity View"))
        .accessibilityLabel(tr("Activity View"))
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    private func quickChip(_ state: SessionActivity, _ count: Int) -> some View {
        let on = activity.contains(state)
        let tint: Color = switch state {
        case .running: theme.c.running
        case .waiting: theme.c.warning
        default: theme.c.success
        }
        return Button { toggle(state) } label: {
            HStack(spacing: 3) {
                // Symbols differ in height (the raised hand is tall): fit each in one box.
                Image(systemName: state.symbol).resizable().scaledToFit()
                    .frame(width: 10, height: 10)
                Text("\(count)").monospacedDigit()
            }
            .font(theme.font(.caption))
            .foregroundStyle(tint)
            .opacity(count == 0 && !on ? 0.4 : 1)
            .padding(.horizontal, 6).frame(minHeight: 26)
            .background(on ? tint.opacity(0.14) : Color.clear, in: RoundedRectangle(cornerRadius: 7))
            .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(on ? tint.opacity(0.5) : Color.clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(state.label)
        .accessibilityLabel(state.label).accessibilityValue("\(count)")
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    private func toggle(_ state: SessionActivity) {
        if activity.contains(state) { activity.remove(state) } else { activity.insert(state) }
    }

    private func menu(counts: [AgentKind: Int], states: [SessionActivity: Int], multi: Bool) -> some View {
        let otherStatus = activity.contains { !Self.quick.contains($0) }
        let active = selected != nil || otherStatus
        return Menu {
            if multi || selected != nil {
                Picker(tr("Agent"), selection: $selected) {
                    Text("\(tr("All"))  \(counts.values.reduce(0, +))").tag(AgentKind?.none)
                    ForEach(AgentKind.allCases) { kind in
                        Text("\(kind.name)  \(counts[kind, default: 0])").tag(Optional(kind))
                    }
                }.pickerStyle(.inline)
            }
            Section(tr("Filter by status")) {
                Button(tr("All statuses")) { activity = [] }.disabled(activity.isEmpty)
                ForEach(SessionActivity.allCases, id: \.self) { state in
                    Toggle(isOn: Binding(get: { activity.contains(state) }, set: { _ in toggle(state) })) {
                        Label("\(state.label)  \(states[state, default: 0])", systemImage: state.symbol)
                    }
                }
            }
        } label: {
            Group {
                if let selected { AgentIcon(kind: selected, size: 15) }
                else { Image(systemName: "line.3.horizontal.decrease") }
            }
            .frame(width: 28, height: 26)
            .foregroundStyle(active ? theme.c.focus : theme.c.textMuted)
            .background(active ? theme.c.focus.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: 7))
        }
        .plainMenu()
        .help(tr("Filter by agent or status"))
        .accessibilityLabel(tr("Filter by agent or status"))
    }
}

struct AgentSettings: View {
    var initial: UUID? = nil
    var embedded = false
    @Environment(ServerStore.self) private var store
    @Environment(ProjectStore.self) private var projects
    @Environment(\.dismiss) private var dismiss
    @State private var selection: UUID?
    @State private var projectID: UUID?
    @State private var notice: String?
    @State private var working = false
    @State private var checkingUpdates = false
    @State private var expandedLogs: Set<AgentKind> = []

    private var conn: ServerConnection? {
        (selection ?? initial).flatMap { store.connection($0) } ?? store.orderedConnections.first
    }

    private func anyChecking(_ conn: ServerConnection) -> Bool {
        checkingUpdates || (conn.info?.agents?.contains { $0.upgrade?.status == "checking" } ?? false)
    }

    var body: some View {
        if embedded {
            form
        } else {
            NavigationStack {
                form
                    .navigationTitle(tr("Agent settings"))
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button(tr("Done")) { dismiss() } } }
            }
        }
    }

    private var form: some View {
        Form {
            if let conn {
                Picker(tr("Server"), selection: Binding(get: { conn.id }, set: { selection = $0; projectID = nil; notice = nil })) {
                    ForEach(store.orderedConnections) { Text($0.displayName).tag($0.id) }
                }
                Section {
                    ForEach(AgentKind.allCases) { kind in
                        if let agent = conn.info?.agent(kind) {
                            row(conn, agent, kind)
                        }
                    }
                } header: {
                    HStack {
                        Text(tr("Agents"))
                        Spacer()
                        if anyChecking(conn) {
                            ProgressView().controlSize(.small)
                        } else {
                            Button(tr("Check for updates")) { checkUpdates(conn) }
                                .buttonStyle(.borderless)
                                .font(.caption)
                                .disabled(working)
                        }
                    }
                } footer: {
                    Text(tr("These settings apply to everyone connected to this server.") + " " + AgentKind.agy.hint)
                }
                if let notice { Text(notice).foregroundStyle(.red) }
                let list = projects.projects(on: conn.id)
                if let p = list.first(where: { $0.id == projectID }) ?? list.first {
                    Section(tr("Project defaults")) {
                        Picker(tr("Project"), selection: Binding(get: { p.id }, set: { projectID = $0 })) {
                            ForEach(list) { Text($0.name).tag($0.id) }
                        }
                        AgentDefaults(conn: conn, project: Binding(get: {
                            projects.project(p.id) ?? p
                        }, set: { projects.save($0) }))
                    }
                }
            } else {
                Text(tr("Select or add a server"))
                    .foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
        .task(id: conn?.info?.agents == nil ? nil : conn?.id) {
            guard let conn, conn.info?.agents != nil else { return }
            do { try await conn.checkUpdates() }
            catch { if !Task.isCancelled { notice = error.localizedDescription } }
        }
    }

    private func updateLabel(_ agent: AgentInfo, _ kind: AgentKind) -> String? {
        guard agent.status == "ready", let u = agent.upgrade else { return agent.label }
        if !u.supported { return kind == .claude && u.reason != nil ? tr("Managed by Binary") : tr("Manual updates") }
        if u.status == "checking" { return tr("Checking…") }
        if u.status == "upgrading" || u.updateAvailable == true { return nil }
        if u.status == "error" { return tr("Update failed") }
        if u.updateAvailable == false && (u.latestVersion != nil || u.status == "done") { return tr("Up to date") }
        return u.checkedAt == nil ? tr("Not checked") : tr("Could not check for updates")
    }

    private func row(_ conn: ServerConnection, _ agent: AgentInfo, _ kind: AgentKind) -> some View {
        let u = agent.upgrade
        let upgrading = u?.status == "upgrading"
        let hasUpdate = u?.supported == true && u?.updateAvailable == true && !upgrading
            && u?.status != "checking" && agent.status != "disabled" && agent.status != "missing"
        let logText = u?.output?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let showLogControl = (upgrading || u?.status == "error") && !logText.isEmpty
        let logExpanded = expandedLogs.contains(kind)
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                AgentIcon(kind: kind, size: 23)
                VStack(alignment: .leading, spacing: 2) {
                    Text(kind.name)
                    HStack(spacing: 6) {
                        Text([agent.version, u?.sdkVersion.map { "SDK " + $0 }, updateLabel(agent, kind)].compactMap { $0 }.joined(separator: " · "))
                            .font(.caption).foregroundStyle(.secondary)
                        if hasUpdate {
                            Text(u?.latestVersion.map { (u?.sdkVersion == nil ? "→ " : "→ SDK ") + $0 } ?? tr("Update available"))
                                .font(.caption2.weight(.medium))
                                .padding(.horizontal, 6).padding(.vertical, 1)
                                .background(Color.accentColor.opacity(0.15), in: Capsule())
                                .foregroundStyle(Color.accentColor)
                        }
                    }
                }
                Spacer()
                if upgrading {
                    HStack(spacing: 5) {
                        ProgressView().controlSize(.small)
                        Text(tr("Updating…")).font(.caption).foregroundStyle(.secondary)
                    }
                } else if hasUpdate {
                    Button(tr("Update")) { startUpgrade(conn, kind) }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                }
                Toggle(kind.name, isOn: Binding(get: { agent.status != "disabled" }, set: { configure(conn, kind, $0) }))
                    .labelsHidden().toggleStyle(.switch)
                    .disabled(working || upgrading)
            }
            if kind == .claude, let auto = u?.autoUpdate {
                Toggle(tr("Auto-update Claude SDK"), isOn: Binding(get: { auto }, set: { sdk(conn, auto: $0) }))
                    .font(.caption).foregroundStyle(.secondary)
                    .disabled(upgrading || u?.status == "checking")
                if let base = u?.sdkBase, base != u?.sdkVersion {
                    Button(tr("Restore \(base)")) { sdk(conn, auto: nil) }
                        .buttonStyle(.borderless).font(.caption)
                        .disabled(upgrading || u?.status == "checking" || agent.status == "disabled")
                    Text(tr("Restoring the bundled SDK turns off automatic updates.")).font(.caption2).foregroundStyle(.secondary)
                }
            }
            if agent.status == "login" || agent.status == "missing" {
                let command = agent.status == "missing" ? kind.rawValue : (kind == .agy ? "agy login --no-browser" : "codex login")
                Text(agent.status == "missing" ? tr("Install \(command) on this server and refresh.") : tr("Run \(command) on this server and refresh."))
                    .font(.caption).textSelection(.enabled)
            }
            if u?.status == "error", let err = u?.error, !err.isEmpty {
                Text(err).font(.caption).foregroundStyle(.red)
            }
            if showLogControl {
                VStack(alignment: .leading, spacing: 4) {
                    Button(logExpanded ? tr("Hide log") : tr("Show log")) {
                        if logExpanded { expandedLogs.remove(kind) } else { expandedLogs.insert(kind) }
                    }
                    .buttonStyle(.borderless)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    if logExpanded {
                        let tail = logText.split(separator: "\n", omittingEmptySubsequences: false).suffix(5).joined(separator: "\n")
                        Text(tail)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(6)
                            .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 6))
                    }
                }
            }
        }.disabled(working)
    }

    private func configure(_ conn: ServerConnection, _ kind: AgentKind, _ enabled: Bool?) {
        notice = nil
        working = true
        Task {
            defer { working = false }
            do { try await conn.configure(kind, enabled: enabled) }
            catch { notice = error.localizedDescription }
        }
    }

    private func sdk(_ conn: ServerConnection, auto: Bool?) {
        notice = nil
        working = true
        Task {
            defer { working = false }
            do { try await conn.configureClaudeSdk(autoUpdate: auto) }
            catch { notice = error.localizedDescription }
        }
    }

    private func checkUpdates(_ conn: ServerConnection) {
        notice = nil
        checkingUpdates = true
        Task {
            defer { checkingUpdates = false }
            do { try await conn.checkUpdates(force: true) }
            catch { notice = error.localizedDescription }
        }
    }

    private func startUpgrade(_ conn: ServerConnection, _ kind: AgentKind) {
        notice = nil
        expandedLogs.insert(kind)
        Task {
            do { try await conn.upgrade(kind) }
            catch { notice = error.localizedDescription }
        }
    }
}

struct AgentDefaults: View {
    let conn: ServerConnection
    @Binding var project: Project

    var body: some View {
        let config = project.startConfig
        let info = conn.info?.scoped(config.provider)
        Picker(tr("Default agent"), selection: Binding(get: { config.provider }, set: { kind in
            var c = project.startConfig
            c.select(kind)
            project.startConfig = c
        })) {
            ForEach(AgentKind.allCases) { kind in
                Text(kind.name).tag(kind).disabled(conn.info?.canStart(kind) != true)
            }
        }
        Picker(tr("Model"), selection: Binding(get: { config.model }, set: { model in
            var c = project.startConfig
            c.model = model
            if info?.levels(model).contains(c.effort) != true { c.effort = "" }
            project.startConfig = c
        })) {
            Text(tr("Default")).tag("")
            ForEach((info?.models ?? []).filter { $0.value != "default" }) { Text($0.displayName).tag($0.value) }
            if !config.model.isEmpty, info?.models.contains(where: { $0.value == config.model }) != true {
                Text(config.model).tag(config.model)
            }
        }
        Picker(tr("Effort"), selection: $project.startConfig.effort) {
            Text(tr("Default")).tag("")
            ForEach(info?.levels(config.model) ?? [], id: \.self) { Text(Format.effort($0)).tag($0) }
        }
        Picker(tr("Permissions"), selection: $project.startConfig.permissionMode) {
            Text(tr("Default")).tag("")
            ForEach(info?.permissionModes ?? [], id: \.self) { Text(Format.mode($0, agent: config.provider)).tag($0) }
        }
    }
}

struct HandoffIcon: View {
    let session: SessionSummary
    var compact = true
    @Environment(\.theme) private var theme

    var body: some View {
        Image(systemName: session.agentSource == "Binary" ? "pause.circle" : "clock.arrow.circlepath")
            .font(.system(size: theme.size(compact ? .small : .callout), weight: .medium))
            .symbolRenderingMode(.monochrome)
            .accessibilityLabel(session.statusText)
    }
}

struct HandoffBar: View {
    let controller: SessionController
    let session: SessionSummary
    @Environment(\.theme) private var theme
    @State private var resume = false
    @State private var confirmFork = false
    private var interrupted: Bool { session.agentSource == "Binary" }
    private var sendQueued: Bool { interrupted && !(session.queued ?? []).isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                HandoffIcon(session: session, compact: false)
                    .foregroundStyle(theme.c.textMuted)
                    .accessibilityHidden(true)
                Text(session.statusText)
                    .font(theme.font(.body).weight(.semibold))
                    .foregroundStyle(theme.c.heading)
            }
            Text(interrupted
                ? tr("The server restarted during the last turn. Resuming won’t resend that turn.")
                : tr("Binary cannot see whether the original client is still running. Stop it before resuming here. A fork shares the working directory."))
                .font(theme.font(.callout)).foregroundStyle(theme.c.textMuted)
                .fixedSize(horizontal: false, vertical: true)
            if let queued = session.queued, !queued.isEmpty {
                Text(tr("Resuming will send \(queued.count) queued message(s).")).font(theme.font(.caption)).foregroundStyle(theme.c.warning)
            }
            HStack {
                Button(sendQueued ? tr("Resume and send") : tr("Resume original")) {
                    if interrupted { Task { await controller.takeover() } }
                    else { resume = true }
                }
                .buttonStyle(.themed(.secondary))
                if controller.canFork {
                    Button(tr("Continue in a fork")) { confirmFork = true }
                        .buttonStyle(.themed(.primary))
                }
            }.disabled(controller.forking)
            .confirmFork(controller, presented: $confirmFork)
        }
        .alert(tr("Has the other client stopped?"), isPresented: $resume) {
            Button(tr("Cancel"), role: .cancel) {}
            Button(tr("Stopped, resume here")) { Task { await controller.takeover() } }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .card(fill: theme.c.surface, shadow: false)
        .padding(theme.gutter)
    }
}

struct AgentUnavailableBar: View {
    let conn: ServerConnection
    let kind: AgentKind
    @State private var showing = false
    var body: some View {
        HStack {
            AgentIcon(kind: kind)
            Text(kind.name)
            Text(conn.info?.agent(kind)?.label ?? tr("Unavailable")).foregroundStyle(.secondary)
            Spacer()
            Button(tr("Agent settings")) { showing = true }
        }.padding().sheet(isPresented: $showing) { AgentSettings(initial: conn.id) }
    }
}

private struct ForkConfirmation: ViewModifier {
    let controller: SessionController
    @Binding var presented: Bool
    @Environment(Navigation.self) private var nav

    func body(content: Content) -> some View {
        content.alert(tr("Continue in a fork?"), isPresented: $presented) {
            Button(tr("Cancel"), role: .cancel) {}
            Button(tr("Continue in a fork")) { Task { await controller.openFork(nav) } }
        } message: {
            Text(tr("The copy shares this working directory. Avoid simultaneous edits.") + "\n" + (controller.summary?.cwd ?? ""))
        }
    }
}

extension View {
    func confirmFork(_ controller: SessionController, presented: Binding<Bool>) -> some View {
        modifier(ForkConfirmation(controller: controller, presented: presented))
    }
}
