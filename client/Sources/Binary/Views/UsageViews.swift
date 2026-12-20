import SwiftUI

/// A thin progress bar for a percentage; warning color from `warnAt`.
struct UsageBar: View {
    let percent: Double
    var warnAt: Double = 80
    var height: CGFloat = 5
    @Environment(\.theme) private var theme

    var body: some View {
        GeometryReader { g in
            ZStack(alignment: .leading) {
                Capsule().fill(theme.c.border)
                Capsule().fill(percent >= warnAt ? theme.c.warning : theme.c.focus)
                    .frame(width: max(height, g.size.width * min(max(percent, 0), 100) / 100))
            }
        }
        .frame(height: height)
        .accessibilityElement()
        .accessibilityValue("\(Int(percent.rounded()))%")
    }
}

/// "Week ▓▓▓░░ 60%" for one plan window.
struct PlanWindowRow: View {
    let label: String
    let window: PlanUsage.Window
    var showReset = false
    /// Whose account the window belongs to, drawn before the label.
    var agent: AgentKind? = nil
    @Environment(\.theme) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                if let agent { AgentIcon(kind: agent, size: 12).frame(width: 14) }
                Text(label)
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.textMuted)
                    .frame(width: 48, alignment: .leading)
                UsageBar(percent: window.percent)
                // Room for "100%" at any text size, so the bars line up and nothing wraps.
                Text("100%")
                    .font(theme.font(.caption).monospacedDigit())
                    .lineLimit(1)
                    .fixedSize()
                    .hidden()
                    .overlay(alignment: .trailing) {
                        Text("\(Int(window.percent.rounded()))%")
                            .font(theme.font(.caption).monospacedDigit())
                            .foregroundStyle(window.percent >= 80 ? theme.c.warning : theme.c.text)
                            .lineLimit(1)
                            .fixedSize()
                    }
            }
            if showReset, let r = Format.planReset(window) {
                Text(r)
                    .font(theme.font(.small))
                    .foregroundStyle(theme.c.textFaint)
                    .padding(.leading, agent == nil ? 56 : 78)
            }
        }
        .help(Format.planWindow(window))
    }
}

#if os(macOS)
/// Plan usage at the bottom of the sidebar: one server's windows, each row
/// marked with its agent (one agent: weekly and 5-hour; several: weekly each),
/// with a menu to pick the server and a popover listing them all.
struct UsageFooter: View {
    @Environment(ServerStore.self) private var store
    @Environment(Navigation.self) private var nav
    @Environment(\.theme) private var theme
    /// Picked in the menu; otherwise the selected session's server.
    @AppStorage("usageServer") private var pinnedServer = ""
    @State private var showAll = false

    private var withUsage: [ServerConnection] {
        store.orderedConnections.filter { !$0.usages.isEmpty }
    }

    private var shown: ServerConnection? {
        let list = withUsage
        if let c = list.first(where: { $0.id.uuidString == pinnedServer }) { return c }
        if let s = nav.selection, let c = list.first(where: { $0.id == s.server }) { return c }
        return list.first
    }

    var body: some View {
        if let conn = shown, case let list = conn.usages, !list.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 4) {
                    Menu {
                        Button(tr("Follow Selected Session")) { pinnedServer = "" }
                        Divider()
                        ForEach(withUsage) { c in
                            Button { pinnedServer = c.id.uuidString } label: {
                                if c.id == conn.id { Label(c.displayName, systemImage: "checkmark") } else { Text(c.displayName) }
                            }
                        }
                    } label: {
                        HStack(spacing: 3) {
                            Text(conn.displayName).font(theme.font(.caption).weight(.semibold))
                            if withUsage.count > 1 { Image(systemName: "chevron.up.chevron.down").font(.system(size: 8, weight: .semibold)) }
                        }
                        .foregroundStyle(theme.c.textMuted)
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .help(tr("Plan usage of this server's agent accounts"))
                    Spacer()
                    Button { showAll = true } label: {
                        Image(systemName: "chart.bar.xaxis").font(.system(size: 11))
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(theme.c.textFaint)
                    .help(tr("All servers"))
                    .popover(isPresented: $showAll, arrowEdge: .top) { UsageDetail() }
                }
                ForEach(list, id: \.agent) { item in
                    if let w = item.usage.window("seven_day") { PlanWindowRow(label: tr("Week"), window: w, agent: item.agent) }
                    if list.count == 1, let w = item.usage.window("five_hour") { PlanWindowRow(label: tr("5 hours"), window: w, agent: item.agent) }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(theme.c.sidebar)
            .overlay(alignment: .top) { Rectangle().fill(theme.c.border).frame(height: 1) }
        } else if !store.orderedConnections.isEmpty {
            Button { showAll = true } label: {
                HStack {
                    Label(tr("Plan usage"), systemImage: "chart.bar.xaxis")
                    Spacer()
                    Image(systemName: "chevron.up")
                }
                .font(theme.font(.caption).weight(.medium))
                .foregroundStyle(theme.c.textMuted)
                .padding(.horizontal, 12).padding(.vertical, 9)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .overlay(alignment: .top) { Rectangle().fill(theme.c.border).frame(height: 1) }
            .popover(isPresented: $showAll, arrowEdge: .top) { UsageDetail() }
        }
    }
}
#endif

/// Every server's plan windows, with reset times.
struct UsageDetail: View {
    @Environment(ServerStore.self) private var store
    @Environment(\.theme) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(store.orderedConnections) { c in
                VStack(alignment: .leading, spacing: 7) {
                    HStack(spacing: 6) {
                        Text(c.displayName)
                            .font(theme.font(.callout).weight(.semibold))
                            .foregroundStyle(theme.c.text)
                            .lineLimit(1)
                        Spacer()
                        if let at = c.usage?.at ?? c.usages.first?.usage.at,
                           let d = ISO8601DateFormatter.withFraction.date(from: at) {
                            Text(tr("as of \(Format.relative(d))"))
                                .font(theme.font(.small)).foregroundStyle(theme.c.textFaint)
                                .lineLimit(1)
                        }
                        Button {
                            Task { await c.refreshUsage(force: true) }
                        } label: {
                            if c.refreshingUsage {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: "arrow.clockwise")
                                    .font(.system(size: 11, weight: .medium))
                            }
                        }
                        .buttonStyle(.icon(size: 22))
                        .disabled(c.refreshingUsage)
                        .help(c.refreshingUsage ? tr("Refreshing…") : tr("Refresh"))
                        .accessibilityLabel(c.refreshingUsage ? tr("Refreshing…") : tr("Refresh"))
                    }
                    let list = c.usages
                    if !list.isEmpty {
                        ForEach(list, id: \.agent) { item in
                            if list.count > 1 || item.agent != .claude {
                                HStack(spacing: 5) {
                                    AgentIcon(kind: item.agent, size: 13)
                                    Text(item.agent.name)
                                    if let plan = item.usage.plan { Text(plan.capitalized).foregroundStyle(theme.c.textFaint) }
                                }
                                .font(theme.font(.caption).weight(.medium)).foregroundStyle(theme.c.textMuted)
                                .padding(.top, 2)
                            }
                            ForEach(item.usage.windows, id: \.kind) { w in
                                PlanWindowRow(label: Format.planWindowName(w.kind), window: w, showReset: true)
                            }
                        }
                    } else {
                        Text(tr("No plan usage (API key, or not read yet)"))
                            .font(theme.font(.caption)).foregroundStyle(theme.c.textFaint)
                    }
                }
            }
        }
        .padding(16)
        .frame(width: 340)
    }
}
