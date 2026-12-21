import AppKit
import SwiftUI

struct ContentView: View {
    @Environment(Navigation.self) private var nav
    @Environment(\.theme) private var theme
    @Environment(\.openSettings) private var openSettings
    @AppStorage("sidebarWidth") private var sidebarWidth = 320.0
    @AppStorage("showSidebar") private var showSidebar = true

    var body: some View {
        @Bindable var nav = nav
        // Plain columns: the split view's sidebar floats in an outlined, rounded
        // panel on recent macOS, which costs room and looks boxed in.
        HStack(spacing: 0) {
            if showSidebar {
                NavigationStack { SidebarView() }
                    .frame(width: sidebarWidth)
                    .background(theme.c.sidebar)
                ColumnDivider(width: $sidebarWidth, range: 240...520, side: .leading)
            }
            // Its own view: the open session changing doesn't run this body,
            // which would rebuild the whole sidebar on every switch.
            NavigationStack { DetailColumn() }
                .frame(minWidth: 420)
        }
        .toolbar {
            ToolbarItem(placement: .navigation) {
                Button { withAnimation(.easeOut(duration: 0.15)) { showSidebar.toggle() } } label: {
                    Label(tr("Toggle Sidebar"), systemImage: "sidebar.left")
                }
                .shortcut(.toggleSidebar)
                .help(ShortcutStore.shared.help(tr("Show or hide the sidebar"), .toggleSidebar))
            }
        }
        .background(theme.c.background)
        .toolbarBackground(theme.c.background, for: .windowToolbar)
        .sheet(item: $nav.filePreview) { FilePreviewView(request: $0) }
        .sheet(item: $nav.taskOutput) { TaskOutputView(request: $0) }
        .task {
            guard DebugHooks.openSettings else { return }
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            openSettings()
        }
    }
}

/// The detail column: the open session, a subagent, or a new session.
struct DetailColumn: View {
    @Environment(ServerStore.self) private var store
    @Environment(Navigation.self) private var nav
    @Environment(AppearanceStore.self) private var appearance
    @Environment(\.theme) private var theme
    @State private var controller: SessionController?
    @State private var agent: SubagentController?

    var body: some View {
        detail
            .environment(\.performanceHUD, appearance.performanceHUD)
            // Here rather than in the session's view, which is built anew for
            // each session: the panel stays and only its contents change.
            .sessionInspector(isPresented: Binding(get: { appearance.showInspector && nav.draft == nil && (agent != nil || controller != nil) },
                                                   set: { appearance.showInspector = $0 }),
                              width: InspectorLayout.width(theme)) {
                if let agent {
                    SubagentInspector(controller: agent)
                } else if let controller {
                    OpenSessionInspector(controller: controller)
                }
            }
            .onChange(of: nav.selection, initial: true) { _, ref in
                if ref != nil, nav.draft != nil { nav.draft = nil }
                select(ref)
            }
            .onChange(of: theme.lang) { _, _ in reconnectForLanguage() }
    }

    @ViewBuilder
    private var detail: some View {
        if let draft = nav.draft {
            NewSessionView(draft: draft)
                .id(draft.serial)
                .performanceHUDCorner()
        } else if let agent {
            SubagentDetailView(controller: agent)
                .id(agent.ref)
        } else if let controller {
            SessionDetailView(controller: controller)
                .id(controller.ref)
        } else if store.servers.isEmpty {
            WelcomeView()
                .performanceHUDCorner()
        } else {
            EmptyDetail()
                .performanceHUDCorner()
        }
    }

    /// The server words activity, errors and notices in the language a stream
    /// was opened with, so reopen every stream after a switch.
    private func reconnectForLanguage() {
        for c in store.orderedConnections { c.reconnect() }
        let ref = nav.selection
        controller?.stop()
        controller = nil
        agent?.stop()
        agent = nil
        select(ref)
    }

    private func select(_ ref: SessionRef?) {
        if let ref, ref.agent != nil {
            if agent?.ref == ref { return }
            controller?.stop()
            controller = nil
            agent?.stop()
            guard let conn = store.connection(ref.server), let id = ref.agent else {
                agent = nil
                return
            }
            let a = SubagentController(conn: conn, sessionID: ref.session, agentID: id)
            a.start()
            agent = a
            return
        }
        agent?.stop()
        agent = nil
        if controller?.ref == ref { return }
        controller?.stop()
        guard let ref, let conn = store.connection(ref.server) else {
            controller = nil
            return
        }
        DebugHooks.openStarted = Date()
        let c = SessionController(conn: conn, id: ref.session)
        c.start()
        controller = c
    }
}

/// The info panel of the open session; reads its connection state here so
/// the detail column doesn't redraw when it changes.
private struct OpenSessionInspector: View {
    let controller: SessionController
    @Environment(Navigation.self) private var nav

    var body: some View {
        SessionInspector(conn: controller.conn, sessionID: controller.id, connected: controller.connected,
                         referenceCard: GitHubReferenceCard(controller: controller, references: controller.references)) {
            nav.renameRequest += 1
        }
    }
}

struct EmptyDetail: View {
    @Environment(Navigation.self) private var nav
    @Environment(\.theme) private var theme

    var body: some View {
        VStack(spacing: 14) {
            IconTile(icon: "rectangle.stack", tint: theme.c.focus, size: 54)
            Text(tr("Select a Session"))
                .font(theme.font(.title))
                .foregroundStyle(theme.c.heading)
            Text(ShortcutStore.shared.label(.newSession).map { tr("Pick a session on the left to follow it live, or press \($0) to start a new one.") }
                ?? tr("Pick a session on the left to follow it live, or start a new one."))
                .font(theme.font(.callout))
                .foregroundStyle(theme.c.textMuted)
            Button(tr("New Session")) { nav.newSession() }
                .buttonStyle(.themed(.primary))
                .padding(.top, 4)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.c.background)
    }
}

struct WelcomeView: View {
    @Environment(ServerStore.self) private var store
    @Environment(\.theme) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(tr("Welcome to Binary"))
                .font(theme.font(.h1))
                .foregroundStyle(theme.c.heading)
            Text(tr("Binary manages Claude Code sessions on this Mac or on remote servers through binaryd."))
                .font(theme.font(.body))
                .foregroundStyle(theme.c.textMuted)
            VStack(alignment: .leading, spacing: 8) {
                Text(tr("1. Run the server on the machine you want to manage:")).font(theme.font(.body).weight(.semibold))
                MonoBox(text: tr("binaryd serve\nbinaryd token   # shows the address and token"), maxHeight: 80)
                Text(tr("2. A server on this Mac is found automatically; add remote servers in Settings.")).font(theme.font(.body).weight(.semibold))
            }
            .foregroundStyle(theme.c.text)
            HStack {
                Button(tr("Detect Local Server")) {
                    if let local = ServerStore.localServerConfig() { store.add(local) }
                }
                .buttonStyle(.themed(.primary))
                SettingsLink { Text(tr("Open Settings…")) }
                    .buttonStyle(.themed(.secondary))
            }
        }
        .padding(40)
        .frame(maxWidth: 600)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.c.background)
    }
}
