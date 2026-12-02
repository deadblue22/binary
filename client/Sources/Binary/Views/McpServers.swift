import SwiftUI

/// What /mcp shows above a session's message box: its MCP servers, as its
/// running process reports them, and reconnecting one.
@MainActor @Observable
final class McpServers {
    private(set) var servers: [McpServer] = []
    private(set) var live = true
    private(set) var loaded = false
    private(set) var failure: String?
    /// Servers being reconnected.
    private(set) var reconnecting: Set<String> = []
    /// Why the last reconnect of a server failed, until it is read again.
    private(set) var reconnectErrors: [String: String] = [:]
    var selected = 0

    func reset() {
        servers = []
        live = true
        loaded = false
        failure = nil
        reconnecting = []
        reconnectErrors = [:]
        selected = 0
    }

    func load(conn: ServerConnection, session: String) async {
        do {
            let r = try await conn.mcpServers(session: session)
            servers = r.servers
            live = r.live
            failure = nil
        } catch {
            failure = error.localizedDescription
        }
        loaded = true
        selected = min(selected, max(servers.count - 1, 0))
    }

    /// Whether the list should be read again soon: a server is still connecting.
    var settling: Bool { servers.contains { $0.status == "pending" } }

    func reconnect(_ name: String, conn: ServerConnection, session: String) async {
        guard !reconnecting.contains(name) else { return }
        reconnecting.insert(name)
        reconnectErrors[name] = nil
        do {
            try await conn.reconnectMcp(session: session, name: name)
        } catch {
            reconnectErrors[name] = error.localizedDescription
        }
        await load(conn: conn, session: session)
        reconnecting.remove(name)
    }

    static func canReconnect(_ m: McpServer) -> Bool { m.status != "disabled" }
}

struct McpMenu: View {
    let model: McpServers
    let reconnect: (McpServer) -> Void
    let close: () -> Void
    @Environment(\.theme) private var theme

    #if os(macOS)
    private static let rows = 8
    #else
    private static let rows = 5
    #endif

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.controlRadius + 2, style: .continuous)
        let selected = min(model.selected, max(model.servers.count - 1, 0))
        let start = selected < Self.rows ? 0 : selected - Self.rows + 1
        let window = Array(model.servers.enumerated()).dropFirst(start).prefix(Self.rows)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Text(model.loaded && model.live && model.failure == nil
                     ? tr("MCP servers · \(model.servers.count)") : tr("MCP servers"))
                Spacer(minLength: 0)
                Button(action: close) {
                    Image(systemName: "xmark")
                        .font(.system(size: 9, weight: .bold))
                        .frame(width: 16, height: 16)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(tr("Close (⎋)"))
                .accessibilityLabel(tr("Close"))
            }
            .font(theme.font(.caption))
            .foregroundStyle(theme.c.textFaint)
            .padding(.horizontal, 8)
            .padding(.top, 4)
            .padding(.bottom, 4)

            if !model.loaded {
                note {
                    ProgressView().controlSize(.small)
                    Text(tr("Reading MCP servers…"))
                }
            } else if let failure = model.failure {
                note { Text(failure).foregroundStyle(theme.c.danger) }
            } else if !model.live {
                note { Text(tr("No running process: MCP servers connect when this session next runs.")) }
            } else if model.servers.isEmpty {
                note { Text(tr("No MCP servers in this session.")) }
            } else {
                ForEach(window, id: \.element.id) { i, m in
                    McpRow(server: m, selected: i == selected,
                           reconnecting: model.reconnecting.contains(m.name),
                           reconnectError: model.reconnectErrors[m.name],
                           reconnect: { reconnect(m) })
                        .contentShape(Rectangle())
                        .onTapGesture { model.selected = i }
                }
                #if os(macOS)
                Text(tr("↑↓ to choose, ↩ to reconnect, ⎋ to close"))
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.textFaint)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                #endif
            }
        }
        .padding(4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(shape.fill(theme.c.surface))
        .overlay(shape.strokeBorder(theme.c.border))
        .shadow(color: theme.c.shadow, radius: 8, y: 2)
    }

    private func note<C: View>(@ViewBuilder _ content: () -> C) -> some View {
        HStack(spacing: 6) { content() }
            .font(theme.font(.caption))
            .foregroundStyle(theme.c.textFaint)
            .padding(10)
    }
}

private struct McpRow: View {
    let server: McpServer
    let selected: Bool
    let reconnecting: Bool
    let reconnectError: String?
    let reconnect: () -> Void
    @Environment(\.theme) private var theme
    @State private var hover = false

    var body: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(dot)
                .frame(width: 8, height: 8)
                .frame(width: 16)
            Text(server.name)
                .font(theme.font(.body).weight(.medium))
                .foregroundStyle(selected ? theme.c.selectionText : theme.c.text)
                .layoutPriority(1)
            Text(detail)
                .font(theme.font(.caption))
                .foregroundStyle(selected ? theme.c.selectionText.opacity(0.8)
                                 : reconnectError != nil || server.status == "failed" ? theme.c.danger : theme.c.textMuted)
                .help(reconnectError ?? server.error ?? "")
            Spacer(minLength: 0)
            if reconnecting {
                ProgressView().controlSize(.small)
            } else if McpServers.canReconnect(server) {
                Button(tr("Reconnect"), action: reconnect)
                    .font(theme.font(.caption))
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }
        }
        .lineLimit(1)
        .truncationMode(.tail)
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(RoundedRectangle(cornerRadius: theme.controlRadius, style: .continuous)
            .fill(selected ? theme.c.selection : hover ? theme.c.hover : .clear))
        .onHover { hover = $0 }
        .accessibilityElement(children: .combine)
        .accessibilityAction(named: tr("Reconnect"), reconnect)
    }

    private var dot: Color {
        switch server.status {
        case "connected": return theme.c.success
        case "failed": return theme.c.danger
        case "needs-auth": return theme.c.warning
        default: return theme.c.textFaint
        }
    }

    private var detail: String {
        if reconnecting { return tr("Reconnecting…") }
        if let reconnectError { return tr("Reconnect failed: \(reconnectError)") }
        let scope = server.scope.map { " · " + $0 } ?? ""
        switch server.status {
        case "connected": return tr("Connected · \(server.tools) tools") + scope
        case "failed": return server.error.map { tr("Failed: \($0)") } ?? tr("Failed")
        case "needs-auth": return tr("Needs sign-in: run claude in a terminal and sign in with /mcp")
        case "pending": return tr("Connecting…")
        case "disabled": return tr("Disabled") + scope
        default: return server.status
        }
    }
}
