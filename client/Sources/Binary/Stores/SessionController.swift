import Foundation
import Observation

/// One rendered row of the transcript.
struct TranscriptItem: Identifiable, Hashable {
    enum Kind: Hashable {
        /// `images` holds each image's server key (nil when the server gave none).
        case user(text: String, images: [String?])
        case assistant(text: String)
        case thinking(text: String)
        case tool(use: Block, result: Block?)
        case system(subtype: String, text: String, isError: Bool, event: String?, outputTaskId: String? = nil)
        case result(Entry)
    }
    var id: String
    var kind: Kind
    var time: String?
}

/// A message shown in the transcript from the moment it is sent, until the
/// server's copy of it arrives.
struct OutgoingMessage: Identifiable {
    let id = UUID()
    let text: String
    let images: [PlatformImage]
    /// The server took it; it shows up once Claude Code writes it down.
    var sent = false
    /// User rows already shown when it was sent: its copy is a row not among these.
    var before: Set<String>

    init(text: String, images: [PlatformImage], fileNames: [String], before: Set<String> = []) {
        // Documents appear above the text, as in the server's copy.
        self.text = (fileNames.map { "📎 \($0)" } + [text.trimmingCharacters(in: .whitespacesAndNewlines)])
            .filter { !$0.isEmpty }.joined(separator: "\n\n")
        self.images = images
        self.before = before
    }
}

/// Live view of one session: transcript, streaming text, pending permission
/// requests, plus the actions a client can take on it.
@MainActor
@Observable
final class SessionController {
    let conn: ServerConnection
    let id: String

    private(set) var summary: SessionSummary?
    var agentInfo: ServerInfo? { conn.info?.scoped(summary?.provider ?? .claude, summary?.agentOptions) }
    var canFork: Bool {
        guard let summary, !summary.status.isBusy, !forking,
              conn.info?.canStart(summary.provider) != false, !conn.isViewOnly(summary) else { return false }
        return conn.info?.agent(summary.provider)?.canFork ?? (summary.provider == .claude)
    }

    private(set) var forking = false

    func openFork(_ nav: Navigation) async {
        guard canFork else { return }
        forking = true
        defer { forking = false }
        if let copy = await fork("") {
            nav.selection = SessionRef(server: conn.id, session: copy.id)
        }
    }
    private(set) var entries: [Entry] = []
    private(set) var items: [TranscriptItem] = []
    private(set) var hasMore = false
    private var rawPartial: Partial?
    private(set) var partial: Partial? {
        get {
            guard summary?.provider == .agy, var p = rawPartial, p.type == "text", let text = p.text else { return rawPartial }
            p.text = TranscriptBuilder.withoutBoardHint(text)
            return p
        }
        set { rawPartial = newValue }
    }
    private(set) var permissions: [PermissionRequest] = []
    private(set) var outgoing: [OutgoingMessage] = []
    private(set) var loaded = false
    /// A load error also ends the spinner, but doesn't count as viewing a conversation.
    var hasTranscript: Bool { loaded && (gen != nil || refreshing) }
    private(set) var connected = false
    private(set) var loadingOlder = false
    /// Showing the saved copy while the server's answer is on its way.
    private(set) var refreshing = false
    var notice: String?

    private var gen: String?
    private(set) var references = GitHubReferences()
    private(set) var referenceHistory: GitHubReferenceHistory?
    var needsReferenceHistory: Bool { hasMore && (referenceHistory == nil || referenceHistory?.before != nil) }
    private(set) var referenceHistoryFailed = false
    /// Identifies the history preceding the current snapshot, even across server switches.
    var referenceHistoryKey: String {
        "\(conn.id)|\(id)|\(gen ?? "")|\(entries.first?.uuid ?? "")|\(connected)"
    }

    private var lastSeq: Int64 = 0
    /// The saved copy shown before the server answered: its generation, and
    /// whether all its seqs belong to that generation.
    private var cachedGen: String?
    private var cachedSeqsMatch = false
    /// False while the oldest entries came from a saved copy of an older
    /// generation: their seq means nothing to the server, so page by uuid.
    private var olderBySeq = true
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var hidden = false

    init(conn: ServerConnection, id: String) {
        self.conn = conn
        self.id = id
        self.summary = conn.sessions[id]
    }

    var ref: SessionRef { SessionRef(server: conn.id, session: id) }

    func show(firstMessage: OutgoingMessage?) {
        hidden = false
        if let latest = conn.sessions[id] { summary = latest }
        // The global stream can announce a new turn before the create
        // request returns. Its first user row may already be here.
        if let firstMessage { outgoing.append(firstMessage) }
        if loaded { rebuild(stored: refreshing) }
    }

    func hide() {
        // Release paged history, keeping the visible tail for the pop animation.
        if trimToCache() { rebuild(stored: true) }
        hidden = true
    }

    private func trimToCache() -> Bool {
        guard entries.count > LocalCache.memoryEntries, let transcript = currentTranscript else { return false }
        let tail = transcript.keepingLast(LocalCache.memoryEntries)
        entries = tail.entries
        referenceHistory = tail.referenceHistory
        hasMore = true
        return true
    }

    func start() {
        guard task == nil, let api = conn.api else { return }
        // A copy still in memory goes into the first frame: no Loading… in
        // between, and the transcript isn't built twice.
        if entries.isEmpty, let t = LocalCache.shared.memoryTranscript(server: conn.id, session: id) {
            show(saved: t)
        }
        task = Task { [weak self] in
            await self?.showSaved()
            var delay: UInt64 = 1
            while !Task.isCancelled {
                guard let self else { return }
                // A snapshot of the rows the transcript renders, gzipped. With a
                // saved copy, name a few of its entries: the server answers with
                // only what came after them (a delta) when it still has one.
                var query = ["tail": String(TranscriptWindow.initial), "compress": "gzip"]
                if let gen = self.gen {
                    query["gen"] = gen
                    query["since"] = String(self.lastSeq)
                } else if !self.anchors.isEmpty {
                    query["after"] = self.anchors.joined(separator: ",")
                }
                do {
                    for try await data in api.events("/sessions/\(self.id)/events", query: query) {
                        try Task.checkCancellation()
                        self.connected = true
                        delay = 1
                        await self.handle(data)
                    }
                } catch is CancellationError {
                    return
                } catch {
                    if Task.isCancelled { return }
                    if self.summary?.agent != nil, !self.loaded, error is APIError {
                        self.loaded = true
                        self.notice = tr("Could not load history. Check the agent on this server.")
                    }
                    if let e = error as? APIError, e.status == 404 {
                        self.notice = tr("Session not found")
                        self.task = nil
                        return
                    }
                }
                // Stopped, not dropped: a controller kept to be reopened
                // shouldn't come back showing a lost connection.
                if Task.isCancelled { return }
                self.connected = false
                try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
                delay = min(delay * 2, 10)
            }
        }
    }

    func stop() {
        task?.cancel()
        task = nil
        save(flush: true)
    }

    // MARK: - Saved copy

    /// Shows the transcript as last seen, before the network answers.
    private func showSaved() async {
        guard entries.isEmpty, let t = await LocalCache.shared.transcript(server: conn.id, session: id) else { return }
        guard entries.isEmpty, !Task.isCancelled else { return }
        show(saved: t)
    }

    private func show(saved t: CachedTranscript) {
        entries = t.entries
        hasMore = t.hasMore
        referenceHistory = t.referenceHistory
        cachedGen = t.gen
        cachedSeqsMatch = t.seqsMatchGen == true
        olderBySeq = false
        refreshing = true
        rebuild(stored: true)
        loaded = true
    }

    /// Newest user/assistant entries, newest first: entries that stay in the
    /// server's log (live-only result rows vanish when it reloads one).
    private var anchors: [String] {
        Array(entries.reversed().lazy.filter { $0.kind == "user" || $0.kind == "assistant" }.prefix(5).map(\.uuid))
    }

    private var currentTranscript: CachedTranscript? {
        guard let generation = gen ?? cachedGen, !entries.isEmpty else { return nil }
        return CachedTranscript(gen: generation, lastSeq: lastSeq, hasMore: hasMore, entries: entries,
                                seqsMatchGen: olderBySeq, referenceHistory: referenceHistory)
    }

    private func save(flush: Bool = false) {
        guard gen != nil, let transcript = currentTranscript else { return }
        LocalCache.shared.store(server: conn.id, session: id, transcript, flush: flush)
    }

    // MARK: - Events

    func handle(_ data: Data) async {
        let dec = WireDate.decoder
        guard let env = try? dec.decode(EventEnvelope.self, from: data) else { return }
        switch env.type {
        case "snapshot":
            if notice == tr("Could not load history. Check the agent on this server.") { notice = nil }
            // Snapshots can be large; decode off the main actor.
            let decoded = await Task.detached { try? WireDate.decoder.decode(SnapshotEvent.self, from: data) }.value
            guard let ev = decoded, !Task.isCancelled else { return }
            if ev.hasMore, let saved = currentTranscript, saved.gen == ev.gen,
               let first = ev.entries.first, let start = entries.firstIndex(where: { $0.uuid == first.uuid }) {
                referenceHistory = saved.history(before: start)
            } else {
                referenceHistory = nil
            }
            gen = ev.gen
            entries = ev.entries
            lastSeq = ev.entries.last?.seq ?? 0
            hasMore = ev.hasMore
            olderBySeq = true
            partial = ev.partial
            permissions = ev.permissions
            setSummary(ev.session)
            rebuild()
            loaded = true
            refreshing = false
            save()
        case "delta":
            // The saved copy up to the anchor is still right; anything after
            // it (live-only rows) is replaced by what the server sent.
            let decoded = await Task.detached { try? WireDate.decoder.decode(DeltaEvent.self, from: data) }.value
            guard let ev = decoded, !Task.isCancelled else { return }
            let before = entries
            if let i = entries.lastIndex(where: { $0.uuid == ev.anchor }) {
                if (gen ?? cachedGen) != ev.gen { referenceHistory = nil }
                // The server may have recovered history before a cached compaction summary.
                if entries.first?.subtype == "compact_summary", ev.anchorSeq > Int64(i + 1) { hasMore = true }
                entries = Array(entries[...i]) + ev.entries
                // Seqs of the kept entries still hold if the log is the same generation.
                olderBySeq = cachedSeqsMatch && cachedGen == ev.gen
            } else {
                referenceHistory = nil
                entries = ev.entries
                hasMore = true
                olderBySeq = true
            }
            gen = ev.gen
            lastSeq = ev.entries.last?.seq ?? ev.anchorSeq
            partial = ev.partial
            permissions = ev.permissions
            setSummary(ev.session)
            // Usually the saved copy was already up to date.
            if entries != before { rebuild() }
            loaded = true
            refreshing = false
            save()
        case "entries":
            guard let ev = try? dec.decode(EntriesEvent.self, from: data) else { return }
            if ev.gen != gen { return }
            let fresh = ev.entries.filter { $0.seq > lastSeq }
            guard !fresh.isEmpty else { return }
            entries.append(contentsOf: fresh)
            lastSeq = fresh.last!.seq
            rebuild(appending: fresh)
            save()
        case "partial":
            guard let ev = try? dec.decode(PartialEvent.self, from: data) else { return }
            partial = ev.partial
        case "session":
            guard let ev = try? dec.decode(SessionEvent.self, from: data) else { return }
            setSummary(ev.session)
        case "permission":
            guard let ev = try? dec.decode(PermissionEvent.self, from: data) else { return }
            if !permissions.contains(where: { $0.id == ev.permission.id }) {
                permissions.append(ev.permission)
            }
        case "permissions":
            guard let ev = try? dec.decode(PermissionsEvent.self, from: data) else { return }
            permissions = ev.permissions
        case "permission_resolved":
            guard let ev = try? dec.decode(PermissionResolvedEvent.self, from: data) else { return }
            permissions.removeAll { $0.id == ev.id }
        case "notice":
            guard let ev = try? dec.decode(NoticeEvent.self, from: data) else { return }
            notice = ev.text
        default:
            break
        }
    }

    private func setSummary(_ s: SessionSummary) {
        summary = s
        // Offscreen snapshots can arrive after a newer global list update.
        if !hidden { conn.upsert(s) }
    }

    private func rebuild(appending fresh: [Entry]? = nil, stored: Bool = false) {
        if hidden {
            _ = trimToCache()
            // Keep partials, permissions and entries current without rendering
            // rows for every hidden session. Pending local echoes still settle.
            if outgoing.isEmpty { return }
        }
        if let fresh {
            references.append(fresh)
        } else {
            references = GitHubReferences()
            references.append(entries)
        }
        items = Perf.time("items") { TranscriptBuilder.items(from: entries, agy: summary?.provider == .agy) }
        settleOutgoing(stored: stored, live: fresh != nil)
    }

    /// Only live rows may be reworded echoes. History can be replayed with new IDs.
    private func settleOutgoing(stored: Bool = false, live: Bool = true) {
        guard !outgoing.isEmpty else { return }
        for item in items {
            guard case .user(let text, _) = item.kind else { continue }
            let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
            let fresh = outgoing.indices.filter { !outgoing[$0].before.contains(item.id) }
            guard !fresh.isEmpty else { continue }
            if !live {
                for i in fresh { outgoing[i].before.insert(item.id) }
            }
            if stored { continue }
            if let i = fresh.first(where: { outgoing[$0].text == t }) ?? fresh.first(where: { live && outgoing[$0].sent }) {
                outgoing.remove(at: i)
                for i in outgoing.indices { outgoing[i].before.insert(item.id) }
                if outgoing.isEmpty { return }
            }
        }
    }

    // MARK: - Actions

    func loadEarlierReferences() async {
        referenceHistoryFailed = false
        guard needsReferenceHistory, connected, let gen, let first = entries.first?.uuid,
              let api = conn.api else { return }
        let key = referenceHistoryKey
        let history = referenceHistory ?? GitHubReferenceHistory(before: first)
        do {
            let path = "/sessions/\(id)/entries"
            try await history.scan(generation: gen) { cursor in
                guard self.referenceHistoryKey == key else { throw CancellationError() }
                return try await api.get(path, query: ["beforeUuid": cursor, "limit": "300"])
            } didRead: { page in
                if self.referenceHistoryKey == key { referenceHistory = page }
            }
            save()
        } catch is CancellationError {
            return
        } catch {
            if !Task.isCancelled { referenceHistoryFailed = true }
        }
    }

    func loadOlder() async {
        guard hasMore, !loadingOlder, let first = entries.first, let api = conn.api else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        do {
            // Entries from a saved copy of an older generation are found by uuid.
            let query = olderBySeq ? ["before": String(first.seq), "limit": "300"] : ["beforeUuid": first.uuid, "limit": "300"]
            let page: EntriesPage = try await api.get("/sessions/\(id)/entries", query: query)
            guard !hidden, first.uuid == entries.first?.uuid else { return }
            if let g = page.gen, g != gen { return }
            entries.insert(contentsOf: page.entries, at: 0)
            // An unknown uuid gives nothing: the server no longer has those.
            hasMore = page.entries.isEmpty ? false : (page.hasMore ?? false)
            olderBySeq = true
            rebuild(stored: true)
            save()
        } catch {
            notice = error.localizedDescription
        }
    }

    enum SendResult: Equatable {
        case sent
        /// Held by the server until the other program's turn ends.
        case queued(String)
        case failed
    }

    /// Shows the message in the transcript right away (`previews` are its
    /// images, `fileNames` its documents), marked sent once the server has it.
    func send(_ text: String, images: [WireImage] = [], previews: [PlatformImage] = [], fileNames: [String] = [], steer: Bool = false) async -> SendResult {
        let before = Set(items.compactMap { if case .user = $0.kind { $0.id } else { nil } })
        let msg = OutgoingMessage(text: text, images: previews, fileNames: fileNames, before: before)
        outgoing.append(msg)
        let result = await post(text, images: images, steer: steer)
        if result == .sent {
            if let i = outgoing.firstIndex(where: { $0.id == msg.id }) { outgoing[i].sent = true }
            settleOutgoing()
        } else {
            // Queued messages show in the queue; failed ones go back to the box.
            outgoing.removeAll { $0.id == msg.id }
        }
        return result
    }

    private func post(_ text: String, images: [WireImage], steer: Bool) async -> SendResult {
        do {
            struct B: Encodable { var text: String; var images: [WireImage]?; var steer: Bool }
            // 202 with `queued` when another program is mid-turn; older
            // servers send right away.
            struct R: Decodable { var queued: String? }
            let r: R = try await conn.requireAPI().send("POST", "/sessions/\(id)/messages",
                                                        body: B(text: text, images: images.isEmpty ? nil : images, steer: steer))
            return r.queued.map(SendResult.queued) ?? .sent
        } catch let e as APIError where e.status == 409 || e.message.localizedCaseInsensitiveContains("does not exist") || e.message.contains("ENOENT") {
            // 409: the server says this session can only be viewed here (SSH / missing folder).
            if summary?.agent == nil { conn.markFolderMissing(id) }
            notice = e.message
            return .failed
        } catch {
            notice = error.localizedDescription
            return .failed
        }
    }

    /// Takes a queued message back. False when it was already sent (404).
    func cancelQueued(_ qid: String) async -> Bool {
        do {
            try await conn.requireAPI().delete("/sessions/\(id)/queue/\(qid)")
            return true
        } catch let e as APIError where e.status == 404 {
            notice = tr("That message was already sent.")
            return false
        } catch {
            notice = error.localizedDescription
            return false
        }
    }

    /// Forks the session (POST /sessions/{id}/fork) and sends the message to
    /// the fork, leaving the original to the program that holds it. Returns
    /// the fork, already sent to.
    func fork(_ text: String, images: [WireImage] = []) async -> SessionSummary? {
        struct B: Encodable { var text: String?; var images: [WireImage]? }
        do {
            let s: SessionSummary = try await conn.requireAPI().send("POST", "/sessions/\(id)/fork",
                                                                    body: B(text: text.isEmpty ? nil : text, images: images.isEmpty ? nil : images))
            conn.upsert(s)
            return s
        } catch let e as APIError where e.status == 404 || e.status == 405 {
            notice = tr("This server can't fork sessions yet (it needs a newer binaryd).")
            return nil
        } catch {
            notice = error.localizedDescription
            return nil
        }
    }

    func interrupt() async {
        do {
            let _: OK = try await conn.requireAPI().post("/sessions/\(id)/interrupt")
        } catch {
            notice = error.localizedDescription
        }
    }

    /// Ends the turn another program is running here and makes this client the
    /// holder (POST /sessions/{id}/takeover), so sending no longer queues.
    func takeover() async {
        do {
            setSummary(try await conn.takeover(id))
            notice = summary?.agent == nil ? tr("Took over this session from the other program.") : tr("Ready to continue here.")
        } catch let e as APIError where e.status == 404 || e.status == 405 {
            notice = tr("This server can't take over sessions yet (it needs a newer binaryd).")
        } catch {
            notice = error.localizedDescription
        }
    }

    func stopProcess() async {
        do {
            try await conn.stop(id)
        } catch {
            notice = error.localizedDescription
        }
    }

    func update(_ u: SettingsUpdate) async {
        do {
            let r: UpdateResponse = try await conn.requireAPI().send("PATCH", "/sessions/\(id)", body: u)
            setSummary(r.session)
            if let w = r.warnings, !w.isEmpty {
                notice = w.joined(separator: "\n")
            } else if let requested = u.fastMode, r.session.fastMode != requested {
                notice = tr("Fast mode was not applied. Try again after the current process finishes.")
            }
        } catch {
            notice = error.localizedDescription
        }
    }

    // MARK: Effort

    /// A level picked but not sent yet (slider drag, ⌘[ / ⌘]); "" is Default.
    private(set) var effortDraft: String?
    @ObservationIgnored private var effortSend: Task<Void, Never>?

    /// The level to show: the draft while one is pending.
    var effort: String { effortDraft ?? summary?.effort ?? "" }

    var effortLevels: [String] { agentInfo?.levels(summary?.model ?? summary?.lastModel) ?? [] }

    /// What Default came to on the last turn, while the level is Default.
    var appliedEffort: String? { effort.isEmpty ? summary?.appliedEffort : nil }

    /// Shows `level` without sending it (while the slider is dragged).
    func previewEffort(_ level: String) {
        effortSend?.cancel()
        effortSend = nil
        effortDraft = level
    }

    /// Sends `level` after `delay` seconds, so stepping through levels
    /// quickly ends in a single PATCH.
    func setEffort(_ level: String, after delay: Double = 0.3) {
        previewEffort(level)
        // Holds the controller, so a quick switch to another session still
        // sends the level.
        effortSend = Task {
            if delay > 0 { try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) }
            guard !Task.isCancelled else { return }
            // Past the pause the request goes out whatever comes next.
            self.effortSend = nil
            if level != (self.summary?.effort ?? "") {
                await self.update(SettingsUpdate(effort: level))
            }
            if self.effortSend == nil, self.effortDraft == level { self.effortDraft = nil }
        }
    }

    /// One level down or up, clamped at the ends. From Default it steps from
    /// what Default came to; when that isn't known (or the model lacks the
    /// level), up goes to high and down to medium. Returns the level now shown.
    @discardableResult
    func stepEffort(_ d: Int) -> String? {
        let levels = effortLevels
        guard !levels.isEmpty else { return nil }
        let next: String
        if let i = levels.firstIndex(of: effort) ?? appliedEffort.flatMap({ levels.firstIndex(of: $0) }) {
            next = levels[max(0, min(levels.count - 1, i + d))]
        } else {
            let mid = levels.count / 2
            next = levels.first { $0 == (d > 0 ? "high" : "medium") } ?? levels[d > 0 ? mid : max(0, mid - 1)]
        }
        if next != effort { setEffort(next) }
        return next
    }

    /// A model stepped to but not sent yet; "" is Default.
    private(set) var modelDraft: String?
    @ObservationIgnored private var modelSend: Task<Void, Never>?

    /// One model up (more capable) or down the ladder, clamped at the ends.
    /// Repeated presses end in a single update, sent once the HUD has closed
    /// (it stays 1.3 s after the last press, see StepHUD).
    @discardableResult
    func stepModel(_ d: Int, after delay: Double = 1.35) -> String? {
        let info = agentInfo
        let cur = modelDraft ?? summary?.model ?? ""
        let rows = ModelLadder.rows(models: info?.models ?? [], current: cur,
                                    defaultName: Format.modelSetting(nil, last: summary?.lastModel, info: info).text)
        guard !rows.isEmpty else { return nil }
        let i = ModelLadder.index(of: cur, in: rows, models: info?.models ?? [])
        let next = rows[max(0, min(rows.count - 1, i + d))].value
        modelDraft = next
        modelSend?.cancel()
        // Holds the controller, so a quick switch to another session still sends it.
        modelSend = Task {
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self.modelSend = nil
            let now = self.summary?.model ?? ""
            if next != (now == "default" ? "" : now) { await self.update(SettingsUpdate(model: next)) }
            if self.modelSend == nil, self.modelDraft == next { self.modelDraft = nil }
        }
        return next
    }

    func respond(_ req: PermissionRequest, _ d: PermissionDecision) async {
        do {
            let _: OK = try await conn.requireAPI().send("POST", "/sessions/\(id)/permissions/\(req.id)", body: d)
            permissions.removeAll { $0.id == req.id }
        } catch let e as APIError where e.status == 409 {
            // Another client answered it first: nothing went wrong here.
            permissions.removeAll { $0.id == req.id }
        } catch {
            notice = error.localizedDescription
        }
    }
}

/// Groups entries into display rows; tool results attach to their call.
enum TranscriptBuilder {
    static func withoutBoardHint(_ text: String) -> String {
        let hint = "Run /swarm board (default shortcut alt+s) to open the live board."
        guard text.contains(hint) else { return text }
        let end = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if end == hint { return "" }
        guard end.hasSuffix("\n\n" + hint) || end.hasSuffix("\r\n\r\n" + hint),
              let range = text.range(of: hint, options: .backwards) else { return text }
        return String(text[..<range.lowerBound].dropLast(2))
    }

    static func items(from entries: [Entry], agy: Bool = false) -> [TranscriptItem] {
        var out: [TranscriptItem] = []
        var toolIndex: [String: Int] = [:]
        for e in entries {
            let blocks = e.blocks ?? []
            switch e.kind {
            case "user":
                var texts: [String] = []
                var images: [String?] = []
                for (i, b) in blocks.enumerated() {
                    switch b.type {
                    case "tool_result":
                        if let tid = b.toolUseId, let idx = toolIndex[tid], case .tool(let use, _) = out[idx].kind {
                            out[idx].kind = .tool(use: use, result: b)
                        } else {
                            out.append(TranscriptItem(id: "\(e.uuid)-\(i)", kind: .tool(use: Block(type: "tool_use", name: tr("Tool result")), result: b), time: e.time))
                        }
                    case "image":
                        images.append(b.image)
                    default:
                        if let t = b.text { texts.append(t) }
                    }
                }
                if !texts.isEmpty || !images.isEmpty {
                    out.append(TranscriptItem(id: e.uuid, kind: .user(text: texts.joined(separator: "\n\n"), images: images), time: e.time))
                }
            case "assistant":
                for (i, b) in blocks.enumerated() {
                    let id = "\(e.uuid)-\(i)"
                    switch b.type {
                    case "text":
                        let text = agy ? withoutBoardHint(b.text ?? "") : b.text ?? ""
                        if !agy || !text.isEmpty { out.append(TranscriptItem(id: id, kind: .assistant(text: text), time: e.time)) }
                    case "thinking":
                        out.append(TranscriptItem(id: id, kind: .thinking(text: b.text ?? ""), time: e.time))
                    case "tool_use":
                        if let tid = b.id { toolIndex[tid] = out.count }
                        out.append(TranscriptItem(id: id, kind: .tool(use: b, result: nil), time: e.time))
                    case "tool_result":
                        if let tid = b.toolUseId, let idx = toolIndex[tid], case .tool(let use, _) = out[idx].kind {
                            out[idx].kind = .tool(use: use, result: b)
                        }
                    default:
                        break
                    }
                }
            case "system":
                out.append(TranscriptItem(id: e.uuid, kind: .system(subtype: e.subtype ?? "", text: e.text ?? "", isError: e.isError ?? false, event: e.event, outputTaskId: e.outputTaskId), time: e.time))
            case "result":
                out.append(TranscriptItem(id: e.uuid, kind: .result(e), time: e.time))
            default:
                break
            }
        }
        return out
    }

}

/// What TranscriptView needs from a live session or a read-only subagent.
@MainActor
protocol TranscriptSource: AnyObject, Observable {
    var items: [TranscriptItem] { get }
    var hasMore: Bool { get }
    var loadingOlder: Bool { get }
    var partial: Partial? { get }
    /// Tool calls without a result show a spinner while this is true.
    var transcriptBusy: Bool { get }
    /// Shown at the bottom while busy and nothing is streaming.
    var activityText: String? { get }
    var waitingForApproval: Bool { get }
    var cwd: String? { get }
    /// Messages sent from here that the transcript doesn't show yet.
    var outgoing: [OutgoingMessage] { get }
    func loadOlder() async
}

extension TranscriptSource {
    var outgoing: [OutgoingMessage] { [] }
}

extension SessionController: TranscriptSource {
    var transcriptBusy: Bool { summary?.status.isBusy == true }
    var activityText: String? {
        guard let s = summary, s.status.isBusy else { return nil }
        return s.activity ?? s.status.label
    }
    var waitingForApproval: Bool { summary?.status == .waiting }
    var cwd: String? { summary?.cwd }
}
