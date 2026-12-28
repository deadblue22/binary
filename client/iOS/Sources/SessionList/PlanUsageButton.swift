import SwiftUI

/// A single toolbar hit target, even when three accounts have readings.
struct PlanUsageButton: View {
    @Environment(ServerStore.self) private var store
    @AppStorage("planUsageServer") private var serverID = ""
    @State private var presented = false

    private var selected: ServerConnection? {
        let servers = store.orderedConnections
        return servers.first { $0.id.uuidString == serverID }
            ?? servers.first { !$0.usages.isEmpty } ?? servers.first
    }

    var body: some View {
        if let conn = selected {
            Button { presented = true } label: {
                ViewThatFits(in: .horizontal) {
                    if !conn.usages.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(conn.usages, id: \.agent) { item in
                                UsageRing(agent: item.agent, usage: item.usage)
                            }
                        }.fixedSize()
                    }
                    Image(systemName: "chart.bar.xaxis")
                }
                .frame(minWidth: 32, minHeight: 32)
                .contentShape(Rectangle())
            }
            .accessibilityLabel(tr("Plan usage"))
            .accessibilityValue(conn.displayName)
            .sheet(isPresented: $presented) {
                PlanUsageSheet(conn: conn, servers: store.orderedConnections, serverID: $serverID)
            }
            #if DEBUG
            .onAppear { if PhoneDebugHooks.env["BINARY_USAGE"] == "1" { presented = true } }
            #endif
        }
    }
}

private struct UsageRing: View {
    let agent: AgentKind
    let usage: PlanUsage
    @Environment(\.theme) private var theme

    var body: some View {
        ZStack {
            ForEach(usage.arcs, id: \.window.kind) { arc in
                let base = arc.window.kind == "five_hour" ? theme.c.success : theme.c.focus
                let fraction = min(1, max(0, arc.window.percent / 100))
                let stroke = StrokeStyle(lineWidth: 2.2, lineCap: .round)
                ZStack {
                    Circle().trim(from: 0, to: arc.sweep / 360)
                        .stroke(base.opacity(0.22), style: stroke)
                    if fraction > 0 {
                        Circle().trim(from: 0, to: arc.sweep * fraction / 360)
                            .stroke(arc.window.percent >= 80 ? theme.c.warning : base, style: stroke)
                    }
                }
                .rotationEffect(.degrees(arc.start - 90))
            }
            AgentIcon(kind: agent, size: 13, tint: theme.c.text)
        }
        .frame(width: 22, height: 22).padding(1)
    }
}

private struct PlanUsageSheet: View {
    let conn: ServerConnection
    let servers: [ServerConnection]
    @Binding var serverID: String
    @Environment(\.theme) private var theme
    @Environment(\.dismiss) private var dismiss
    @AppStorage("planUsageExactReset") private var exact = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                HStack {
                    if servers.count > 1 {
                        Menu {
                            ForEach(servers) { server in
                                Button { serverID = server.id.uuidString } label: {
                                    if server.id == conn.id { Label(server.displayName, systemImage: "checkmark") }
                                    else { Text(server.displayName) }
                                }
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Text(conn.displayName).lineLimit(1)
                                Image(systemName: "chevron.down").font(.caption)
                            }
                        }
                    } else {
                        Text(conn.displayName).lineLimit(1)
                    }
                    Spacer()
                    if conn.usages.contains(where: { $0.usage.windows.contains { $0.resetsAt != nil } }) {
                        Button { exact.toggle() } label: {
                            HStack(spacing: 5) {
                                Text(exact ? tr("Resets at") : tr("Resets in"))
                                Image(systemName: "arrow.left.arrow.right")
                            }
                            .font(.subheadline)
                            .frame(minHeight: 44).contentShape(Rectangle())
                        }
                    }
                    Button { Task { await conn.refreshUsage(force: true) } } label: {
                        if conn.refreshingUsage { ProgressView() }
                        else { Image(systemName: "arrow.clockwise") }
                    }
                    .frame(minWidth: 44, minHeight: 44)
                    .disabled(conn.refreshingUsage)
                    .accessibilityLabel(tr("Refresh"))
                }
                .padding(.leading, 20).padding(.trailing, 8)

                if conn.usages.isEmpty {
                    ContentUnavailableView(tr("No plan usage (API key, or not read yet)"), systemImage: "chart.bar.xaxis")
                } else {
                    TimelineView(.periodic(from: .now, by: 60)) { context in
                        ScrollView {
                            VStack(spacing: 14) {
                                ForEach(conn.usages, id: \.agent) { item in
                                    UsageSection(agent: item.agent, usage: item.usage, now: context.date, exact: exact)
                                }
                            }
                            .padding(.horizontal, 14).padding(.bottom, 16)
                        }
                        .id(conn.id)
                        .refreshable { await conn.refreshUsage(force: true) }
                    }
                }
            }
            .background(theme.c.background)
            .navigationTitle(tr("Plan usage"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(tr("Done")) { dismiss() }
                }
            }
        }
        .presentationDragIndicator(.visible)
    }
}

private struct UsageSection: View {
    let agent: AgentKind
    let usage: PlanUsage
    let now: Date
    let exact: Bool
    @Environment(\.theme) private var theme

    var body: some View {
        let hasReset = usage.windows.contains { $0.resetsAt.flatMap(WireDate.parse) != nil }
        let groups = usage.groups(for: agent)
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                UsageRing(agent: agent, usage: usage)
                Text(agent.name).font(.headline)
                Spacer(minLength: 0)
                if let plan = usage.plan {
                    Text(plan.capitalized).foregroundStyle(theme.c.textMuted).font(.subheadline)
                }
            }
            Grid(horizontalSpacing: 12, verticalSpacing: 8) {
                ForEach(groups, id: \.title) { group in
                    GridRow {
                        Text(group.title).font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if group.title == groups.first?.title {
                            Text(tr("Used")).gridColumnAlignment(.trailing)
                            if hasReset {
                                Text(exact ? tr("Resets at") : tr("Resets in"))
                                    .frame(minWidth: exact ? 118 : 100, alignment: .trailing)
                                    .gridColumnAlignment(.trailing)
                            }
                        }
                    }
                    .foregroundStyle(theme.c.textMuted).font(.caption)
                    ForEach(group.windows, id: \.kind) { window in
                        GridRow {
                            Text(window.label(for: agent)).frame(maxWidth: .infinity, alignment: .leading)
                            Text("\(Int(window.percent.rounded()))%").fontWeight(.semibold)
                                .foregroundStyle(window.percent >= 80 ? theme.c.warning : theme.c.heading)
                            if hasReset {
                                Text(exact ? Format.clock(window.resetsAt) ?? "—" : window.resetIn(now: now))
                                    .font(.subheadline).foregroundStyle(theme.c.textMuted).multilineTextAlignment(.trailing)
                            }
                        }
                    }
                }
            }
            .font(.body).monospacedDigit()
            if let at = WireDate.parse(usage.at) {
                Text(tr("as of \(Format.relative(at))")).font(.caption).foregroundStyle(theme.c.textMuted)
            }
        }
        .foregroundStyle(theme.c.text)
        .padding(14)
        .background(theme.c.surface, in: RoundedRectangle(cornerRadius: theme.cardRadius))
    }
}
