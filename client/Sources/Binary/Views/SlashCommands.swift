import SwiftUI

extension View {
    /// Offers slash commands above a message box while its text starts with
    /// "/". Picking one fills in its name.
    /// `mcp` is whether a session's /mcp list is open in the menu's place.
    func slashCommands(buffer: ComposerBuffer, focused: Bool, conn: ServerConnection?,
                       session: String? = nil, cwd: String? = nil, mcp: Binding<Bool>? = nil) -> some View {
        modifier(SlashMenuModifier(buffer: buffer, focused: focused, conn: conn, session: session, cwd: cwd,
                                   mcp: mcp ?? .constant(false)))
    }
}

private struct SlashMenuModifier: ViewModifier {
    let buffer: ComposerBuffer
    let focused: Bool
    let conn: ServerConnection?
    let session: String?
    let cwd: String?
    @Binding var mcp: Bool
    @State private var s = SlashSuggestions()
    @State private var servers = McpServers()

    private var query: String? { buffer.slashQuery }
    private var open: Bool { focused && query != nil && s.dismissed != query }
    private var shown: [SlashCommand] { open ? s.matches(query ?? "") : [] }
    private var selected: Int { min(s.selected, max(shown.count - 1, 0)) }
    private var mcpOpen: Bool { mcp && session != nil && conn != nil }

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .top) {
                // A zero-height anchor at the box's top edge; the menu grows up from it.
                Color.clear
                    .frame(height: 0)
                    .overlay(alignment: .bottom) {
                        if mcpOpen, let conn, let session {
                            McpMenu(model: servers,
                                    reconnect: { m in Task { await servers.reconnect(m.name, conn: conn, session: session) } },
                                    close: { mcp = false })
                                .keepsKeyboard()
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(.bottom, 6)
                                .transition(.opacity)
                        } else if open && (!shown.isEmpty || s.loading) {
                            SlashMenu(commands: shown, selected: selected, loading: s.loading, pick: accept)
                                .keepsKeyboard()
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(.bottom, 6)
                                .transition(.opacity)
                        }
                    }
            }
            .onChange(of: query) { _, _ in
                s.selected = 0
                s.dismissed = nil
            }
            .task(id: open) {
                guard open, let conn else { return }
                await s.load(conn: conn, session: session, cwd: cwd)
            }
            .task(id: mcpOpen) {
                // Read on opening, then again while a server is still connecting.
                guard mcpOpen, let conn, let session else { return }
                servers.reset()
                await servers.load(conn: conn, session: session)
                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                    if Task.isCancelled { return }
                    if servers.settling { await servers.load(conn: conn, session: session) }
                }
            }
            // Typing a message closes the list.
            .onChange(of: buffer.isEmpty) { _, empty in if mcp && !empty { mcp = false } }
            .onChange(of: session) { _, _ in mcp = false }
    }

    /// A command that takes arguments gets its name and a space; one that
    /// doesn't gets just its name, so the next ↩ sends it.
    private func accept(_ c: SlashCommand) {
        if c.name == "mcp" && session != nil {
            // Binary's own: opens the server list rather than filling in.
            buffer.replace(with: "")
            mcp = true
        } else if (c.argumentHint ?? "").isEmpty {
            buffer.replace(with: "/" + c.name)
        } else {
            complete(c)
        }
    }

    private func complete(_ c: SlashCommand) {
        buffer.replace(with: "/\(c.name) ")
    }

}

private struct SlashMenu: View {
    let commands: [SlashCommand]
    let selected: Int
    let loading: Bool
    let pick: (SlashCommand) -> Void
    @Environment(\.theme) private var theme

    private static let rows = 5

    var body: some View {
        // The rows around the selection; typing narrows the rest.
        let start = selected < Self.rows ? 0 : selected - Self.rows + 1
        let window = Array(commands.enumerated()).dropFirst(start).prefix(Self.rows)
        let shape = RoundedRectangle(cornerRadius: theme.controlRadius + 2, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            if commands.isEmpty && loading {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text(tr("Loading commands…"))
                }
                .font(theme.font(.caption))
                .foregroundStyle(theme.c.textFaint)
                .padding(10)
            }
            ForEach(window, id: \.element.id) { i, c in
                SlashRow(command: c, selected: i == selected)
                    .contentShape(Rectangle())
                    .onTapGesture { pick(c) }
            }
            if commands.count > Self.rows {
                Text(footer)
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.textFaint)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
            }
        }
        .padding(4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(shape.fill(theme.c.surface))
        .overlay(shape.strokeBorder(theme.c.border))
        .shadow(color: theme.c.shadow, radius: 8, y: 2)
    }

    private var footer: String {
        tr("\(commands.count) commands · keep typing to narrow them down")
    }
}

private struct SlashRow: View {
    let command: SlashCommand
    let selected: Bool
    @Environment(\.theme) private var theme
    @State private var hover = false

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: command.builtin == true ? "terminal" : "wand.and.stars")
                .font(.system(size: theme.size(.caption)))
                .foregroundStyle(selected ? theme.c.selectionText : theme.c.textFaint)
                .frame(width: 16)
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text("/" + command.name)
                        .font(theme.font(.body).weight(.medium))
                        .foregroundStyle(selected ? theme.c.selectionText : theme.c.text)
                    if let hint = command.argumentHint, !hint.isEmpty {
                        Text(hint)
                            .font(theme.font(.caption))
                            .foregroundStyle(theme.c.textFaint)
                    }
                    if let aliases = command.aliases, !aliases.isEmpty {
                        Text(aliases.map { "/" + $0 }.joined(separator: " "))
                            .font(theme.font(.caption))
                            .foregroundStyle(theme.c.textFaint)
                    }
                }
                if !command.description.isEmpty {
                    Text(command.description)
                        .font(theme.font(.caption))
                        .foregroundStyle(selected ? theme.c.selectionText.opacity(0.8) : theme.c.textMuted)
                }
            }
            .lineLimit(1)
            .truncationMode(.tail)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(RoundedRectangle(cornerRadius: theme.controlRadius, style: .continuous)
            .fill(selected ? theme.c.selection : hover ? theme.c.hover : .clear))
        .onHover { hover = $0 }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
    }
}
