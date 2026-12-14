import SwiftUI

struct AgentIcon: View {
    let kind: AgentKind
    var size: CGFloat = 17
    @Environment(\.theme) private var theme

    var body: some View {
        Image(kind.asset)
            .renderingMode(.template).resizable().scaledToFit()
            .frame(width: size, height: size)
            .foregroundStyle(theme.c.textMuted)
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

struct AgentFilterBar: View {
    let sections: [SidebarSection]
    @Binding var selected: AgentKind?
    @Binding var activity: SessionActivity?
    @Environment(\.theme) private var theme
    @State private var settings = false

    var body: some View {
        if !sections.isEmpty {
            let counts = sections.reduce(into: [AgentKind: Int]()) { $0.merge($1.agentCounts, uniquingKeysWith: +) }
            let states = sections.reduce(into: [SessionActivity: Int]()) { $0.merge($1.activityCounts, uniquingKeysWith: +) }
            let multi = sections.contains { $0.conn.info?.agents != nil }
            VStack(spacing: 5) {
                HStack(spacing: 3) {
                    if multi || selected != nil {
                        filter(nil, counts.values.reduce(0, +))
                        ForEach(AgentKind.allCases) { kind in filter(kind, counts[kind, default: 0]) }
                    } else {
                        Spacer()
                    }
                    if let running = states[.running], running > 0, activity != .running {
                        Button { activity = .running } label: {
                            HStack(spacing: 3) {
                                Image(systemName: "play.fill").imageScale(.small)
                                Text("\(running)").monospacedDigit()
                            }.font(theme.font(.caption)).foregroundStyle(theme.c.running)
                                .padding(.horizontal, 4).frame(minHeight: 28).contentShape(Rectangle())
                        }.buttonStyle(.plain).help(SessionState.running.label)
                            .accessibilityLabel(SessionState.running.label).accessibilityValue("\(running)")
                    }
                    Menu {
                        Picker(tr("Filter by status"), selection: $activity) {
                            Text(tr("All statuses")).tag(SessionActivity?.none)
                            ForEach(SessionActivity.allCases, id: \.self) { state in
                                Label("\(state.label)  \(states[state, default: 0])", systemImage: state.symbol)
                                    .tag(Optional(state))
                            }
                        }.pickerStyle(.inline)
                    } label: {
                        Image(systemName: "circle.lefthalf.filled").frame(width: 26, height: 28)
                            .foregroundStyle(activity == nil ? theme.c.textMuted : theme.c.focus)
                    }.plainMenu().help(tr("Filter by status")).accessibilityLabel(tr("Filter by status"))
                    if multi {
                        Button { settings = true } label: {
                            Image(systemName: "slider.horizontal.3").frame(width: 26, height: 28)
                                .foregroundStyle(theme.c.textMuted)
                        }.buttonStyle(.plain).help(tr("Agent settings")).accessibilityLabel(tr("Agent settings"))
                    }
                }
                if let state = activity {
                    Button { activity = nil } label: {
                        HStack(spacing: 6) {
                            Image(systemName: state.symbol)
                            Text(state.label).fontWeight(.medium)
                            Text("\(states[state, default: 0])").monospacedDigit()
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
            .sheet(isPresented: $settings) { AgentSettings(initial: sections.first?.conn.id) }
        }
    }

    private func filter(_ kind: AgentKind?, _ count: Int) -> some View {
        Button { selected = selected == kind ? nil : kind } label: {
            HStack(spacing: 4) {
                if let kind { AgentIcon(kind: kind, size: 16) }
                else { Text(tr("All")).font(theme.font(.caption)) }
                Text("\(count)").font(theme.font(.small).monospacedDigit())
            }
            .lineLimit(1).minimumScaleFactor(0.65)
            .frame(maxWidth: .infinity, minHeight: 29)
            .foregroundStyle(kind == selected ? theme.c.focus : theme.c.textMuted)
            .background(kind == selected ? theme.c.surface : Color.clear, in: RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(kind == selected ? theme.c.border : Color.clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(kind == selected ? .isSelected : [])
    }
}

struct AgentSettings: View {
    let initial: UUID?
    @Environment(ServerStore.self) private var store
    @Environment(ProjectStore.self) private var projects
    @Environment(\.dismiss) private var dismiss
    @State private var selection: UUID?
    @State private var projectID: UUID?
    @State private var notice: String?
    @State private var working = false

    private var conn: ServerConnection? {
        (selection ?? initial).flatMap { store.connection($0) } ?? store.orderedConnections.first
    }

    var body: some View {
        NavigationStack {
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
                }
            }
            .formStyle(.grouped)
            .navigationTitle(tr("Agent settings"))
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(tr("Done")) { dismiss() } } }
        }
        #if os(macOS)
        .frame(width: 540, height: 550)
        #endif
    }

    private func row(_ conn: ServerConnection, _ agent: AgentInfo, _ kind: AgentKind) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                AgentIcon(kind: kind, size: 23)
                VStack(alignment: .leading) {
                    Text(kind.name)
                    Text([agent.version, agent.label].compactMap { $0 }.joined(separator: " · "))
                        .font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if kind != .claude && agent.status != "disabled" {
                    Button { configure(conn, kind, nil) } label: { Image(systemName: "arrow.clockwise") }
                        .buttonStyle(.borderless).accessibilityLabel(tr("Refresh"))
                }
                Toggle(kind.name, isOn: Binding(get: { agent.status != "disabled" }, set: { configure(conn, kind, $0) }))
                    .labelsHidden().toggleStyle(.switch)
            }
            if agent.status == "login" || agent.status == "missing" {
                let command = agent.status == "missing" ? kind.rawValue : (kind == .agy ? "agy login --no-browser" : "codex login")
                Text(agent.status == "missing" ? tr("Install \(command) on this server and refresh.") : tr("Run \(command) on this server and refresh."))
                    .font(.caption).textSelection(.enabled)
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
            Text(tr("Binary cannot see whether the original client is still running. Stop it before resuming here. A fork shares the working directory."))
                .font(theme.font(.callout)).foregroundStyle(theme.c.textMuted)
                .fixedSize(horizontal: false, vertical: true)
            if let queued = session.queued, !queued.isEmpty {
                Text(tr("Resuming will send \(queued.count) queued message(s).")).font(theme.font(.caption)).foregroundStyle(theme.c.warning)
            }
            HStack {
                Button(tr("Resume original")) { resume = true }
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
