import SwiftUI

/// A blank session in the detail column. It starts in the project last
/// picked for a new session, with the settings last used there; the bar under
/// the message box changes either until the first message is sent, which
/// creates the session.
struct NewSessionView: View {
    let draft: NewSessionDraft
    @Environment(ServerStore.self) private var store
    @Environment(Navigation.self) private var nav
    @Environment(SessionOrganizer.self) private var org
    @Environment(ProjectStore.self) private var projects
    @Environment(\.theme) private var theme

    @State private var target: StartTarget?
    @State private var config = StartConfig()
    @State private var git: GitInfo?
    @State private var parent: SessionRef?
    @State private var group = ""
    @Bindable private var drafts = ComposerDrafts.shared
    /// The prompt; on a Mac its text stays in the text view.
    @State private var buffer = ComposerBuffer()
    private var images: [PendingImage] {
        get { drafts.newSessionImages }
        nonmutating set { drafts.newSessionImages = newValue }
    }
    @State private var creating = false
    @State private var hud = StepHUD()
    @State private var error: String?
    @State private var picking = false
    #if os(macOS)
    /// The project list, which AppKit shows so it stays clear of the Dock.
    @State private var pickerPopover = ScreenPopover()
    #endif
    @State private var browsing = false
    /// Which server "Open Folder…" browses when it isn't the one in the composer.
    @State private var browseServer: UUID?
    @State private var editing: EditRequest?
    @State private var paste = PasteCatcher()
    @State private var dropTarget = false
    @State private var composing = false
    @State private var composingWatcher = ComposingWatcher()
    #if os(macOS)
    @State private var focused = false
    #else
    @FocusState private var focused: Bool
    #endif

    private struct EditRequest: Identifiable {
        let project: Project
        let isNew: Bool
        var id: UUID { project.id }
    }

    private var conn: ServerConnection? { target.flatMap { store.connection($0.server) } ?? store.orderedConnections.first }
    /// The server "Open Folder…" browses: the one picked in the project list,
    /// otherwise the one already in the composer.
    private var browseConnection: ServerConnection? {
        browseServer.flatMap { store.connection($0) } ?? conn ?? store.orderedConnections.first
    }
    /// A folder on another server can't start from this one's path.
    private var browseInitial: String {
        guard browseServer == nil || browseServer == target?.server else { return "~" }
        return folder.isEmpty ? "~" : folder
    }
    private var scoped: ServerInfo? { conn?.info?.scoped(config.provider) }
    private var project: Project? { projects.project(target?.project) }
    private var folder: String { target?.folder ?? "" }
    private var parentSummary: SessionSummary? {
        guard let parent, parent.server == target?.server else { return nil }
        return conn?.sessions[parent.session]
    }
    private var isRepo: Bool { git?.isRepo == true }
    private var canSend: Bool {
        (buffer.hasVisibleText || !images.isEmpty)
            && !creating && !folder.isEmpty && conn?.status == .online && conn?.info?.canStart(config.provider) == true
    }

    var body: some View {
        VStack(spacing: 0) {
            ViewThatFits(in: .vertical) {
                header.fixedSize(horizontal: false, vertical: true)
                ScrollView { header.padding(.vertical, 10) }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            composer
                .keepsKeyboard(while: focused)
        }
        .fillAvailable()
        .background(theme.c.background)
        .overlay {
            if dropTarget {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(theme.c.focus, style: StrokeStyle(lineWidth: 2, dash: [6, 4]))
                    .background(theme.c.focus.opacity(0.06))
                    .padding(10)
                    .allowsHitTesting(false)
            }
        }
        .imageDrop(isTargeted: $dropTarget) { add($0) }
        .background {
            // ⌥⌘1…9 pick starred projects, ⌥⌘0 adds one, without opening the list.
            ForEach(0..<min(9, projects.favorites.count), id: \.self) { i in
                Button("") { picking = false; choose(projects.favorites[i]) }
                    .keyboardShortcut(KeyEquivalent(Character("\(i + 1)")), modifiers: [.command, .option])
                    .hidden()
            }
            Button("") { picking = false; newProject() }.keyboardShortcut("0", modifiers: [.command, .option]).hidden()
        }
        .navigationTitle(parent == nil ? tr("New Session") : tr("New Child Session"))
        #if os(macOS)
        .navigationSubtitle(conn?.displayName ?? "")
        #else
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .onAppear(perform: setUp)
        .onDisappear { paste.remove(); composingWatcher.remove() }
        .onChange(of: config.model) { _, _ in
            if !effortLevels.isEmpty && !config.effort.isEmpty && !effortLevels.contains(config.effort) { config.effort = "" }
        }
        .onChange(of: browsing) { _, open in if !open { browseServer = nil } }
        #if os(macOS)
        .onChange(of: picking) { _, open in
            if open {
                // How tall the list gets once recent folders arrive.
                pickerPopover.show(tallest: 560, onClose: { picking = false }) { room in
                    picker(maxHeight: room)
                }
            } else {
                pickerPopover.close()
            }
        }
        #endif
        .onChange(of: focused) { _, f in paste.active = f }
        .onChange(of: buffer.isEmpty) { _, _ in composing = focused && ComposingWatcher.composing() }
        // Unsent text survives leaving this page and restarts.
        .onAppear {
            buffer.replace(with: drafts.newSessionText)
            buffer.track { ComposerDrafts.shared.newSessionText = $0 }
        }
        .onDisappear { buffer.flush() }
        .onChange(of: nav.effortStep) { _, step in stepEffort(step.delta) }
        .onChange(of: nav.modelStep) { _, step in stepModel(step.delta) }
        .task(id: target) { await loadGit() }
        // A child starts in its parent's folder; that isn't a place picked.
        .onChange(of: target) { _, t in
            if let t, !t.folder.isEmpty, parent == nil { projects.rememberPlace(t) }
        }
        .task {
            try? await Task.sleep(nanoseconds: 150_000_000)
            if !Task.isCancelled { focused = true }
        }
        .sheet(isPresented: $browsing) {
            if let c = browseConnection {
                DirectoryBrowser(conn: c, initial: browseInitial) { path in
                    browseServer = nil
                    pickFolder(server: c.id, path)
                }
            }
        }
        .sheet(item: $editing) { req in
            ProjectEditor(draft: req.project, isNew: req.isNew, onSave: { p in
                projects.save(p)
                // Editing the open project's defaults applies them here too.
                if req.isNew || target?.project == p.id { choose(p) }
            }, onDelete: req.isNew ? nil : {
                projects.delete(req.project.id)
                if target?.project == req.project.id { target?.project = nil }
            })
        }
    }

    // MARK: Empty state

    private var header: some View {
        VStack(spacing: 10) {
            IconTile(icon: parent == nil ? "square.and.pencil" : "plus.bubble", tint: theme.c.focus, size: 46)
            Text(project?.name ?? (folder.isEmpty ? tr("New Session") : Project.defaultName(for: folder)))
                .font(theme.font(.title))
                .foregroundStyle(theme.c.heading)
            if !folder.isEmpty {
                Text(Format.path(folder, cwd: nil))
                    .font(theme.mono(theme.size(.caption)))
                    .foregroundStyle(theme.c.textFaint)
                    .lineLimit(1)
                    .truncationMode(.head)
                    .textSelection(.enabled)
            }
            if let conn, conn.info?.agents != nil || config.provider != .claude, parent == nil {
                AgentPicker(conn: conn, config: $config)
                    .padding(.top, 8).disabled(creating)
            }
            if let p = parentSummary {
                RemovableChip(icon: "arrow.turn.down.right", text: tr("Child of \(p.title)")) { parent = nil }
                    .help(tr("Start an independent session instead"))
            }
            if let c = conn, case .offline(let m) = c.status {
                Label(tr("Server offline: \(m)"), systemImage: "wifi.slash")
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.warning)
            }
            #if os(macOS)
            if parent == nil { shortcutHints }
            #endif
        }
        .padding(.horizontal, theme.gutter)
    }

    /// The one key this screen answers to that isn't in the menu bar, written
    /// faintly under the title so the blank screen shows it without competing
    /// with the composer.
    private var shortcutHints: some View {
        hint("⌥⌘0", tr("New Project"))
            .foregroundStyle(theme.c.textFaint)
            .opacity(0.55)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .padding(.top, 34)
    }

    /// Key and action as one centered pair: no fixed key column, so the pair
    /// sits on the same axis as the icon and title above it.
    private func hint(_ key: String, _ label: String) -> some View {
        HStack(spacing: 12) {
            Text(key)
                .font(theme.font(.body).weight(.medium))
            Text(label)
                .font(theme.font(.body))
        }
    }

    // MARK: Composer

    private var composer: some View {
        let shape = RoundedRectangle(cornerRadius: theme.isPrimary ? 10 : 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 7) {
            if let error {
                Label(error, systemImage: "xmark.octagon")
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.danger)
                    .lineLimit(4)
                    .textSelection(.enabled)
            }
            if !images.isEmpty { AttachmentStrip(images: $drafts.newSessionImages) }
            HStack(alignment: .bottom, spacing: 8) {
                AttachButton { add($0) }
                ZStack(alignment: .topLeading) {
                    if buffer.isEmpty && !composing {
                        theme.placeholder(folder.isEmpty ? tr("Choose a project below first…") : tr("Message \(config.provider.name)…"))
                            .font(theme.font(.body))
                            .lineLimit(1)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                    #if os(macOS)
                    MessageInput(buffer: buffer, focused: $focused, onSubmit: create, label: tr("Message \(config.provider.name)…"))
                    #else
                    TextField("", text: buffer.binding, axis: .vertical)
                        .textFieldStyle(.plain)
                        .font(theme.font(.body))
                        .foregroundStyle(theme.c.text)
                        .lineSpacing(theme.lineSpacing * 0.6)
                        .lineLimit(1...12)
                        .focused($focused)
                        .onSubmit(create)
                        .shiftReturnNewline(when: focused)
                    #endif
                }
                .padding(.vertical, 5)
                Button(action: create) {
                    Group {
                        if creating {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.up").font(.system(size: 13, weight: .bold))
                        }
                    }
                    .frame(width: theme.sendButton, height: theme.sendButton)
                    .background(Circle().fill(canSend ? theme.c.accent : theme.c.border))
                    .foregroundStyle(canSend ? theme.c.onAccent : theme.c.textFaint)
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .help(tr("Start the session (↩)"))
                .accessibilityLabel(tr("Start the session"))
            }
            .padding(.leading, 6)
            .padding(.trailing, 8)
            .padding(.vertical, 7)
            // The shadow comes from the box's shape alone: cast from the
            // editor's content, it would be redrawn with every scroll.
            .background(shape.fill(theme.c.input).shadow(color: theme.c.shadow, radius: focused ? 8 : 4, y: 2))
            .overlay(shape.strokeBorder(focused ? theme.c.focus.opacity(0.8) : theme.c.border, lineWidth: focused ? 1.5 : 1))
            .contentShape(shape)
            .onTapGesture { focused = true }
            .slashCommands(buffer: buffer, focused: focused, conn: config.provider == .claude ? conn : nil, cwd: folder.isEmpty ? nil : folder)
            controls
                .padding(.horizontal, 4)
        }
        .padding(.horizontal, theme.gutter)
        .padding(.top, 6)
        .padding(.bottom, 10)
        .frame(maxWidth: theme.readingWidth)
        .stepHUD(hud, levels: effortLevels, info: scoped)
        .frame(maxWidth: .infinity)
        .background(theme.c.background)
    }

    // MARK: Controls

    private var controls: some View {
        #if os(macOS)
        ViewThatFits(in: .horizontal) {
            controlBar(text: true)
            controlBar(text: false)
        }
        .lineLimit(1)
        #else
        // A phone is too narrow for every setting with its value: scroll.
        ScrollView(.horizontal) {
            controlBar(text: true)
                .lineLimit(1)
        }
        .scrollIndicators(.never)
        #endif
    }

    private func controlBar(text showText: Bool) -> some View {
        HStack(spacing: 4) {
            serverMenu(showText)
            projectButton
            if isRepo { branchMenu(showText) }
            if !group.isEmpty || !(conn.map { org.orderedGroups($0.id, inUse: $0.groupNames) } ?? []).isEmpty {
                groupMenu(showText)
            }
            Spacer(minLength: 8)
            modeMenu(showText)
            modelMenu(showText)
            if !effortLevels.isEmpty { effortMenu(showText) }
        }
    }

    private func serverMenu(_ showText: Bool) -> some View {
        Menu {
            // Servers hidden from the sidebar still take new sessions; they come last.
            ForEach(org.visible(store.orderedConnections) + org.hidden(store.orderedConnections)) { c in
                let name = org.isServerHidden(c.id) ? tr("\(c.displayName) (hidden)") : c.displayName
                Button {
                    guard c.id != conn?.id else { return }
                    target = StartTarget(server: c.id, folder: "", project: nil)
                    config = StartConfig()
                    git = nil
                    parent = nil
                    group = ""
                    error = nil
                } label: {
                    if c.id == conn?.id {
                        Label(name, systemImage: "checkmark")
                    } else {
                        Text(name)
                    }
                }
            }
        } label: {
            ControlLabel(icon: "server.rack", text: conn?.displayName ?? tr("Server"), showText: showText)
        }
        .plainMenu()
        .help(tr("Server"))
        .accessibilityLabel(tr("Server"))
    }

    private var projectButton: some View {
        Button { picking = true } label: {
            ControlLabel(icon: config.worktree ? "square.stack.3d.up" : (project != nil ? "folder.fill" : "folder"),
                         text: project?.name ?? (folder.isEmpty ? tr("Choose a project…") : Project.defaultName(for: folder)))
        }
        .buttonStyle(.plain)
        .help(tr("Project (⌥⌘1…9 for starred ones)"))
        .disabled(conn == nil)
        #if os(macOS)
        .popoverAnchor(pickerPopover)
        #else
        .popover(isPresented: $picking, arrowEdge: .bottom) { picker(maxHeight: nil) }
        #endif
    }

    @ViewBuilder
    private func picker(maxHeight: CGFloat?) -> some View {
        if let conn {
            ProjectPicker(server: conn.id, current: target, onPick: { t in
                picking = false
                if let p = projects.project(t.project) { choose(p) } else { pickFolder(server: t.server, t.folder) }
            }, onNew: { server in
                picking = false
                newProject(on: server)
            }, onEdit: { p in
                picking = false
                editing = EditRequest(project: p, isNew: false)
            }, onEditFolder: { server, path in
                picking = false
                var p = Project(name: Project.defaultName(for: path), server: server, folder: path)
                p.startConfig = projects.config(for: StartTarget(server: server, folder: path, project: nil))
                editing = EditRequest(project: p, isNew: true)
            }, onBrowse: { server in
                picking = false
                browseServer = server
                browsing = true
            }, maxHeight: maxHeight)
            .environment(store)
            .environment(projects)
            .environment(\.theme, theme)
        }
    }

    private func branchMenu(_ showText: Bool) -> some View {
        let base = config.branch ?? git?.current ?? "HEAD"
        return Menu {
            Picker(tr("Start From"), selection: Binding(get: { config.branch ?? "" }, set: { config.branch = $0.isEmpty ? nil : $0 })) {
                Text(tr("Current") + (git?.current.map { " (\($0))" } ?? "")).tag("")
                ForEach(git?.pickerBranches(keeping: config.branch) ?? [], id: \.self) { b in Text(b).tag(b) }
            }
            .pickerStyle(.inline)
            Divider()
            Toggle(tr("New Worktree for Each Session"), isOn: $config.worktree)
        } label: {
            ControlLabel(icon: config.worktree ? "square.stack.3d.up" : "arrow.triangle.branch",
                         text: config.worktree ? "worktree · \(base)" : base, showText: showText,
                         tint: switchesDirtyFolder ? theme.c.warning : nil)
        }
        .plainMenu()
        .help(branchHelp)
    }

    private var switchesDirtyFolder: Bool {
        !config.worktree && config.branch != nil && config.branch != git?.current && git?.dirty == true
    }

    private var branchHelp: String {
        if config.worktree {
            return config.provider.worktreeHint(base: config.branch ?? git?.current ?? "HEAD")
        }
        if let b = config.branch, b != git?.current {
            let dirty = git?.dirty == true ? tr(" (it has uncommitted changes)") : ""
            return tr("Switches the folder to \(b)\(dirty)")
        }
        return tr("Works in the folder itself")
    }

    private func groupMenu(_ showText: Bool) -> some View {
        Menu {
            Picker(tr("Group"), selection: $group) {
                Text(tr("None")).tag("")
                if let conn {
                    ForEach(org.orderedGroups(conn.id, inUse: conn.groupNames), id: \.self) { g in Text(g).tag(g) }
                }
            }
            .pickerStyle(.inline)
        } label: {
            ControlLabel(icon: "tag", text: group.isEmpty ? tr("No Group") : group, showText: showText)
        }
        .plainMenu()
        .help(tr("Group"))
    }

    private func modeMenu(_ showText: Bool) -> some View {
        let mode = effectiveMode
        let risky = Format.unrestricted(mode)
        return Menu {
            Picker(tr("Permission Mode"), selection: Binding(get: { mode }, set: { config.permissionMode = $0 })) {
                ForEach(scoped?.permissionModes ?? Format.modeKeys, id: \.self) { m in Text(Format.mode(m, agent: config.provider)).tag(m) }
            }
            .pickerStyle(.inline)
        } label: {
            ControlLabel(icon: risky ? "exclamationmark.shield" : "lock.shield", text: Format.mode(mode, agent: config.provider),
                         showText: showText, tint: risky ? theme.c.warning : nil)
        }
        .plainMenu()
        .help(tr("Permission mode"))
    }

    private func modelMenu(_ showText: Bool) -> some View {
        let models = (scoped?.models ?? []).filter { $0.value != "default" }
        let name = models.first { $0.value == config.model }?.displayName ?? (config.model.isEmpty ? tr("Default") : config.model)
        return Menu {
            Picker(tr("Model"), selection: $config.model) {
                Text(tr("Default")).tag("")
                ForEach(models) { m in Text(m.displayName).tag(m.value) }
                if !config.model.isEmpty, !models.contains(where: { $0.value == config.model }) {
                    Text(config.model).tag(config.model)
                }
            }
            .pickerStyle(.inline)
        } label: {
            ControlLabel(icon: "cpu", text: name, showText: showText)
        }
        .plainMenu()
        .help(tr("Model"))
    }

    private var effortLevels: [String] { scoped?.levels(config.model) ?? [] }

    private func effortMenu(_ showText: Bool) -> some View {
        Menu {
            Picker("Effort", selection: $config.effort) {
                Text(tr("Default")).tag("")
                ForEach(effortLevels, id: \.self) { l in Text(Format.effort(l)).tag(l) }
            }
            .pickerStyle(.inline)
        } label: {
            ControlLabel(icon: "gauge.with.dots.needle.50percent",
                         text: config.effort.isEmpty ? tr("Default") : Format.effort(config.effort), showText: showText)
        }
        .plainMenu()
        .help(ShortcutStore.shared.label(.lowerEffort, .raiseEffort).map { tr("Effort (\($0) to step)") } ?? "Effort")
    }

    private var effectiveMode: String {
        config.permissionMode.isEmpty ? (scoped?.defaultPermissionMode ?? "default") : config.permissionMode
    }

    private func stepEffort(_ d: Int) {
        let steps = [""] + effortLevels
        let i = steps.firstIndex(of: config.effort) ?? 0
        config.effort = steps[max(0, min(steps.count - 1, i + d))]
        hud.show(effort: config.effort)
    }

    private func stepModel(_ d: Int) {
        let models = scoped?.models ?? []
        let rows = ModelLadder.rows(models: models, current: config.model, defaultName: tr("Default"))
        let i = ModelLadder.index(of: config.model, in: rows, models: models)
        config.model = rows[max(0, min(rows.count - 1, i + d))].value
        hud.show(model: config.model)
    }

    // MARK: Setup

    private func setUp() {
        paste.onImages = { add($0) }
        paste.install()
        paste.active = true
        composingWatcher.install { composing = focused && $0 }
        parent = draft.parent
        group = draft.group ?? ""
        if let r = draft.parent, let p = store.connection(r.server)?.sessions[r.session] {
            pick(server: r.server, p.cwd)
            config.select(p.provider)
            group = p.group ?? group
        } else if let t = draft.template, let ts = store.connection(t.server)?.sessions[t.session] {
            // A group's +: the folder of its latest session; a project's: the project's.
            pick(server: t.server, draft.folder ?? ts.cwd)
        } else if let last = projects.lastTarget, store.connection(last.server) != nil {
            if let p = projects.project(last.project) { choose(p) } else { pickFolder(server: last.server, last.folder) }
        } else if let p = store.orderedConnections.lazy.compactMap({ c in self.projects.projects(on: c.id).first }).first {
            choose(p)
        } else if let latest = store.orderedConnections.lazy.compactMap({ c in
            c.sessions.values.filter { !c.isViewOnly($0) }.max { $0.updatedAt < $1.updatedAt }.map { (c.id, $0.cwd) }
        }).first {
            // Nothing started from this client yet: the folder of the latest session.
            pick(server: latest.0, latest.1)
        }
        if let n = DebugHooks.env["BINARY_PROJECT_SERVER"].flatMap(Int.init),
           store.orderedConnections.indices.contains(n) {
            let server = store.orderedConnections[n].id
            if target?.server != server {
                target = StartTarget(server: server, folder: "", project: nil)
                config = StartConfig()
            }
        }
        if DebugHooks.env["BINARY_PROJECT_PICKER"] == "1" {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { picking = true }
        }
        if let what = DebugHooks.env["BINARY_EDIT_PROJECT"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
                if what == "new" { newProject() } else if let p = project ?? projects.projects.first { editing = EditRequest(project: p, isNew: false) }
            }
        }
    }

    private func pick(server: UUID, _ path: String) {
        if let proj = projects.project(server: server, folder: path) { choose(proj) } else { pickFolder(server: server, path) }
    }

    private func choose(_ p: Project) {
        target = StartTarget(server: p.server, folder: p.folder, project: p.id)
        config = p.startConfig
    }

    private func pickFolder(server: UUID, _ path: String) {
        if let p = projects.project(server: server, folder: path) { return choose(p) }
        let t = StartTarget(server: server, folder: path, project: nil)
        target = t
        config = projects.config(for: t)
    }

    private func newProject(on server: UUID? = nil) {
        let s = server ?? target?.server ?? store.orderedConnections.first?.id ?? UUID()
        // Only the server already in the composer brings its folder along.
        let keepFolder = server == nil || server == target?.server
        var p = Project(name: keepFolder && !folder.isEmpty ? Project.defaultName(for: folder) : "",
                        server: s,
                        folder: keepFolder ? folder : "")
        p.startConfig = config
        editing = EditRequest(project: p, isNew: true)
    }

    private func add(_ new: [PendingImage]) {
        let room = ImageProcessor.maxPerMessage - images.count
        images += new.prefix(max(room, 0))
    }

    private func loadGit() async {
        guard let conn, !folder.isEmpty else { git = nil; return }
        let info = await conn.gitInfo(folder)
        guard !Task.isCancelled else { return }
        git = info
    }

    // MARK: Create

    private func create() {
        guard canSend, let conn, let target else { return }
        creating = true
        error = nil
        // Branch and worktree only mean something in a repository.
        var used = config
        if !isRepo { used.branch = nil; used.worktree = false }
        let switchBranch = used.branch.flatMap { $0 == git?.current && !used.worktree ? nil : $0 }
        let env = project?.envDictionary ?? [:]
        let sentText = buffer.text
        let req = CreateSessionRequest(
            agent: used.agent,
            cwd: target.folder,
            prompt: sentText.trimmingCharacters(in: .whitespacesAndNewlines),
            model: used.model,
            effort: used.effort,
            permissionMode: effectiveMode,
            title: "",
            parentId: parentSummary?.id,
            tag: group.isEmpty ? nil : group,
            branch: switchBranch,
            worktree: used.worktree ? true : nil,
            env: env.isEmpty ? nil : env,
            images: images.isEmpty ? nil : images.map(\.wire)
        )
        let group = group
        let sentImages = images
        Task {
            do {
                let s = try await conn.create(req)
                if !group.isEmpty { org.addGroup(conn.id, group) }
                projects.remember(target, used)
                // Keep edits made while the creation request was in flight.
                if buffer.text == sentText { buffer.replace(with: "") }
                if drafts.newSessionImages == sentImages { drafts.newSessionImages = [] }
                nav.selection = SessionRef(server: conn.id, session: s.id)
            } catch {
                self.error = error.localizedDescription
            }
            creating = false
        }
    }
}

/// A small removable label.
private struct RemovableChip: View {
    let icon: String
    let text: String
    let onRemove: () -> Void
    @Environment(\.theme) private var theme

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: icon)
            Text(text).lineLimit(1)
            Button(action: onRemove) { Image(systemName: "xmark") }
                .buttonStyle(.icon(size: 18))
        }
        .font(theme.font(.caption))
        .foregroundStyle(theme.c.textMuted)
        .padding(.leading, 9)
        .padding(.trailing, 3)
        .padding(.vertical, 2)
        .background(Capsule().fill(theme.c.surfaceAlt))
        .overlay(Capsule().strokeBorder(theme.c.border))
    }
}
