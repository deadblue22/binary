#if os(macOS)
import AppKit
import SwiftUI

// The Mac transcript: no SwiftUI in its rows. The
// document is one flipped view that places row views itself, from a prefix
// sum of row heights: no table machinery, only the rows in view exist, and
// it can move the visible area in the same pass that changes heights above
// it. Every row's height is known before the row is shown: layouts (text
// laid out by TextKit at the row's width) are made off the main thread for
// all loaded rows, nearest to the view first, and a row that comes into view
// before its layout is ready is laid out right then, before it is drawn.
// Collapsed tool and thinking lines have a fixed height; they are drawn like
// the other rows, looking as NativeLineCell does in the table transcript.
// Rows are drawn into tiles off the main thread, ahead of the scrolling (see
// NativeTranscriptRaster.swift); a streaming message is laid out off it too.

// The table transcript (TableTranscript, SwiftUI rows) stays as a way back:
// BINARY_TRANSCRIPT=table, or `defaults write dev.binary.client transcript table`.

struct NativeTranscript: View {
    /// The defaults key that picks the transcript ("table" or "native").
    static let defaultsKey = "transcript"

    /// Which transcript to show: this one unless the environment or the defaults ask for the table.
    static func choose(environment: String?, defaults: String?) -> Bool {
        if let environment, !environment.isEmpty { return environment != "table" }
        return defaults != "table"
    }

    static let enabled = choose(environment: ProcessInfo.processInfo.environment["BINARY_TRANSCRIPT"],
                                defaults: UserDefaults.standard.string(forKey: defaultsKey))

    /// The rows, without what the tail adds.
    let rows: [TableRow]
    /// The empty-transcript row and the row at the end (streaming, activity), read under
    /// observation by the transcript itself, so its SwiftUI parent isn't rebuilt for each chunk.
    let tail: () -> NativeTail
    /// Images of the outgoing messages, by message.
    let outgoingImages: [UUID: [PlatformImage]]
    let busy: Bool
    let cwd: String?
    let marks: TableMarks
    let expansion: ExpansionStore
    let model: TableTranscriptModel
    /// The reader is within a screen of the top.
    let onNearTop: () -> Void
    @State private var viewing: ViewedImage?

    /// An image of a message, opened larger (RemoteImageThumb's sheet).
    struct ViewedImage: Identifiable {
        let id = UUID()
        let image: NSImage
        let key: String?
    }

    var body: some View {
        NativeTranscriptList(rows: rows, tail: tail, outgoingImages: outgoingImages, busy: busy, cwd: cwd, marks: marks, expansion: expansion,
                             model: model, onNearTop: onNearTop, onViewImage: { viewing = ViewedImage(image: $0, key: $1) })
            .sheet(item: $viewing) { v in ImageViewer(image: v.image, key: v.key) }
    }
}

/// What the end of the transcript shows.
struct NativeTail: Equatable {
    /// "No messages yet" (after the loading row).
    var empty = false
    /// A streaming message or the activity line.
    var row: TableRow?
}

struct NativeTranscriptList: NSViewRepresentable {
    let rows: [TableRow]
    let tail: () -> NativeTail
    let outgoingImages: [UUID: [PlatformImage]]
    let busy: Bool
    let cwd: String?
    let marks: TableMarks
    let expansion: ExpansionStore
    let model: TableTranscriptModel
    let onNearTop: () -> Void
    let onViewImage: (NSImage, String?) -> Void
    @Environment(\.self) private var environment

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> NSScrollView {
        let doc = NativeDocumentView()
        let scroll = TranscriptScrollView()
        scroll.documentView = doc
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.drawsBackground = false
        scroll.automaticallyAdjustsContentInsets = false
        // A wheel notch moves as far as it did over the table (its line was 24 pt);
        // a plain document view's default line is 10 pt.
        scroll.verticalLineScroll = 24
        let coordinator = context.coordinator
        coordinator.attach(scroll, doc: doc, model: model)
        coordinator.update(self)
        if !DebugHooks.scrollTop { DispatchQueue.main.async { coordinator.scrollToEnd() } }
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.update(self)
    }

    static func dismantleNSView(_ scroll: NSScrollView, coordinator: Coordinator) {
        coordinator.tearDown()
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? 400, height: proposal.height ?? 400)
    }

    @MainActor
    final class Coordinator: NSObject, TranscriptProbe, TranscriptScrolling {
        private weak var scroll: NSScrollView?
        private weak var doc: NativeDocumentView?
        private weak var model: TableTranscriptModel?
        private var style: NativeStyle?
        private var busy = false
        private var cwd: String?
        private var marks = TableMarks()
        private var expansion = ExpansionStore()
        private var onNearTop: () -> Void = {}
        private var onViewImage: (NSImage, String?) -> Void = { _, _ in }
        private var outgoingImages: [UUID: [PlatformImage]] = [:]
        private var environment = EnvironmentValues()
        /// Bumped when what SwiftUI rows are built from in the environment changes (theme, subagents).
        private var environmentVersion = 0
        private var hasOpener = false
        private let links = FlowText.LinkRouter()
        private var observers: [NSObjectProtocol] = []
        private var nearTop = false
        private var torn = false

        /// A row with the space around it.
        struct Slot {
            var row: TableRow
            var top: CGFloat = 0
            var bottom: CGFloat = 0
            /// The disclosure the row is laid out with.
            var open = false
            /// Search matches the row is laid out with.
            var extras = NativeRowExtras()
            /// Marked as the selected match or a jump's target.
            var marked = false
            /// Shown by its SwiftUI view (TableRowContent), measured on the main thread.
            var hosted = false
            /// Collapsed tool calls and thinking: a line of fixed height.
            var line: NativeLine?
            /// Laid out for the current width and disclosure.
            var layout: NativeRowLayout?
            /// The content height the row is placed with: its layout's, or a guess until it has one.
            var content: CGFloat = 0
            /// Changes whenever what the row shows changes.
            var version = 0
            var height: CGFloat { top + content + bottom }
        }

        private var slots: [Slot] = []
        private var index: [String: Int] = [:]
        /// offsets[i] is the top of row i; the last is the height of all rows.
        private var offsets: [CGFloat] = [0]
        /// Bumped when every layout is out of date (width, theme).
        private var generation = 0
        private var versions = 0
        private var docWidth: CGFloat = 0
        private var inner: CGFloat = 0
        /// Rows with a view, and the version the view shows.
        private var shown: [String: (view: NSView, version: Int)] = [:]
        private var freeRows: [NativeRowView] = []
        private var freeHosted: [HostedRowCell] = []
        /// Lays SwiftUI rows out off screen to measure them.
        private lazy var sizer = HostedRowCell()
        /// Rows sent to the layout workers, with the generation they were sent for.
        private var queued: [String: Int] = [:]
        private let worker = NativeLayoutWorker()
        private var tiling = false
        /// Pictures of the rows, drawn off the main thread.
        private let raster = NativeRaster()
        /// Where the visible area was at the last placing, and which way it went.
        private var lastTop: CGFloat = 0
        private var direction: CGFloat = 0
        /// Rows within this distance of the visible area are laid out and placed.
        private let overscan: CGFloat = 120
        /// The row whose text holds the selection: kept when it scrolls out of view.
        private var pinned: String?

        func attach(_ scroll: NSScrollView, doc: NativeDocumentView, model: TableTranscriptModel) {
            self.scroll = scroll
            self.doc = doc
            self.model = model
            doc.coordinator = self
            model.coordinator = self
            TranscriptProbes.current = self
            if DebugHooks.scrollTop { model.atBottom = false }
            let clip = scroll.contentView
            clip.postsBoundsChangedNotifications = true
            clip.postsFrameChangedNotifications = true
            observers = [
                // Delivered as the clip view moves, before anything is drawn: rows
                // coming into view are laid out and placed in the same pass.
                NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification, object: clip, queue: nil) { [weak self] _ in
                    MainActor.assumeIsolated { self?.scrolled() }
                },
                NotificationCenter.default.addObserver(forName: NSView.frameDidChangeNotification, object: clip, queue: nil) { [weak self] _ in
                    MainActor.assumeIsolated { self?.resized() }
                },
            ]
        }

        /// The view is gone: no more work, and nothing that arrives later is taken.
        func tearDown() {
            torn = true
            observers.forEach(NotificationCenter.default.removeObserver)
            observers = []
            worker.cancel()
            if let idleObserver { CFRunLoopObserverInvalidate(idleObserver) }
            idleObserver = nil
            if TranscriptProbes.current === self { TranscriptProbes.current = nil }
        }

        deinit {
            observers.forEach(NotificationCenter.default.removeObserver)
            worker.cancel()
            if let idleObserver { CFRunLoopObserverInvalidate(idleObserver) }
        }

        func update(_ view: NativeTranscriptList) {
            guard let scroll, !torn else { return }
            onNearTop = view.onNearTop
            onViewImage = view.onViewImage
            environment = view.environment
            links.handler = view.environment.fileLinkHandler
            if expansion !== view.expansion {
                expansion = view.expansion
                watchExpansion()
            }
            let theme = view.environment.theme
            var invalidate = false
            if style?.theme != theme {
                style = NativeStyle(theme: theme)
                invalidate = true
                environmentVersion += 1
                // Layouts in flight were made with the old theme: they must not be taken.
                generation += 1
                if docWidth > 0 { inner = style!.inner(docWidth) }
            }
            // A Task card shows its subagent's button once the subagents are known.
            let opener = view.environment.subagentOpener != nil
            var agents = false
            if opener != hasOpener {
                hasOpener = opener
                environmentVersion += 1
                agents = true
            }
            if docWidth == 0 {
                docWidth = scroll.contentView.bounds.width
                inner = style!.inner(docWidth)
            }
            let tools = busy != view.busy || cwd != view.cwd
            busy = view.busy
            cwd = view.cwd
            let oldMarks = marks
            marks = view.marks
            let images = outgoingImages.mapValues { $0.map(ObjectIdentifier.init) } != view.outgoingImages.mapValues { $0.map(ObjectIdentifier.init) }
            outgoingImages = view.outgoingImages
            base = view.rows
            tailSource = view.tail
            tail = watchTail()
            setRows(composed(), invalidate: invalidate, tools: tools, agents: agents, images: images)
            if oldMarks != marks { marksChanged(from: oldMarks) }
            // All rows fit: nothing to scroll toward the top, so fetch the earlier ones now.
            if case .loading? = slots.first?.row, offsets.last! <= scroll.contentView.bounds.height + 1 {
                DispatchQueue.main.async { [onNearTop] in onNearTop() }
            }
        }

        // MARK: Tail

        /// The rows SwiftUI gives, and what the end shows (NativeTail), which comes on its own.
        private var base: [TableRow] = []
        private var tailSource: () -> NativeTail = { NativeTail() }
        private var tail = NativeTail()
        private var tailWatch = 0

        private func composed() -> [TableRow] {
            var rows = base
            if tail.empty { rows.insert(.empty, at: rows.first == .loading ? 1 : 0) }
            if let row = tail.row { rows.append(row) }
            return rows
        }

        /// Reads the tail, and takes it again when what it read changes (a chunk streamed in),
        /// before anything is drawn.
        private func watchTail() -> NativeTail {
            tailWatch += 1
            let mine = tailWatch
            return withObservationTracking(tailSource) { [weak self] in
                RunLoop.main.perform(inModes: [.common]) {
                    MainActor.assumeIsolated {
                        guard let self, !self.torn, self.tailWatch == mine else { return }
                        self.tailChanged()
                    }
                }
                CFRunLoopWakeUp(CFRunLoopGetMain())
            }
        }

        private func tailChanged() {
            let next = watchTail()
            guard next != tail else { return }
            let sameStart = next.empty == tail.empty
            tail = next
            // Only the end changed: the rows above aren't compared.
            setRows(composed(), invalidate: false, tools: false, agents: false, images: false, known: sameStart ? base.count : 0)
        }

        // MARK: Rows

        private func isOpen(_ row: TableRow) -> Bool {
            guard case .item(let item) = row else { return expansion.open[row.id] ?? false }
            switch item.kind {
            case .tool:
                return expansion.open[item.id] ?? DebugHooks.expandTools
            case .system(let subtype, _, _, _, _) where ["task_notification", "app_event", "binary_restart"].contains(subtype):
                // TaskNotificationRow's default.
                return expansion.open[item.id] ?? DebugHooks.expandTools
            default:
                return expansion.open[item.id] ?? false
            }
        }

        /// The collapsed line a row is, if it is one.
        private func line(_ row: TableRow, open: Bool) -> NativeLine? {
            guard !open, let item = row.item else { return nil }
            switch item.kind {
            case .tool(let use, let result):
                let name = use.name ?? tr("Tool")
                // A TodoWrite is a card with its list, open or not.
                guard name != "TodoWrite" else { return nil }
                return .tool(name: name, input: use.input ?? .object([:]), result: result, busy: busy, cwd: cwd)
            case .thinking:
                return .thinking
            default:
                return nil
            }
        }

        /// Rows that are rare on screen are their SwiftUI views (see NativeHosted).
        private func isHosted(_ row: TableRow, open: Bool) -> Bool {
            if case .outgoing(let id, _, _) = row { return !(outgoingImages[id]?.isEmpty ?? true) }
            return NativeHosted.hosts(row, open: open)
        }

        private func makeSlot(_ row: TableRow) -> Slot {
            var s = Slot(row: row)
            s.open = isOpen(row)
            s.line = line(row, open: s.open)
            s.hosted = isHosted(row, open: s.open)
            s.extras.search = marks.search(row.id)
            s.marked = marks.marked(row.id)
            s.version = nextVersion()
            return s
        }

        private func input(_ s: Slot) -> NativeRowInput {
            NativeRowInput(row: s.row, open: s.open, busy: busy, cwd: cwd, width: inner, generation: generation, extras: s.extras)
        }

        /// Whether a layout is still the one for a row.
        private func current(_ layout: NativeRowLayout, for s: Slot) -> Bool {
            let i = layout.input
            return i.generation == generation && i.row == s.row && i.open == s.open && i.extras == s.extras && layout.hosted == s.hosted
        }

        /// A row's layout, now, on the main thread: SwiftUI rows are measured, the others laid out.
        private func makeLayout(_ s: Slot, style: NativeStyle) -> NativeRowLayout {
            s.hosted ? measureHosted(s) : NativeLayout.make(input(s), style: style)
        }

        /// Lays out the rows at `indexes` that have no layout: on all cores while the main thread waits.
        private func layOut(_ indexes: [Int], style: NativeStyle) {
            let native = indexes.filter { !slots[$0].hosted }
            let inputs = native.map { input(slots[$0]) }
            var made = [NativeRowLayout?](repeating: nil, count: inputs.count)
            made.withUnsafeMutableBufferPointer { buffer in
                nonisolated(unsafe) let base = buffer.baseAddress!
                DispatchQueue.concurrentPerform(iterations: inputs.count) { k in
                    base[k] = NativeLayout.make(inputs[k], style: style)
                }
            }
            for (k, i) in native.enumerated() { take(made[k]!, at: i, style: style) }
            for i in indexes where slots[i].hosted { take(measureHosted(slots[i]), at: i, style: style) }
        }

        private func take(_ layout: NativeRowLayout, at i: Int, style: NativeStyle) {
            slots[i].layout = layout
            slots[i].content = slots[i].line.map(style.height) ?? layout.height
            slots[i].version = nextVersion()
        }

        private func nextVersion() -> Int {
            versions += 1
            return versions
        }

        /// Takes the new rows: usually a few changed at the end (new content,
        /// a streaming message) or many added at the start (earlier history).
        /// `known`: this many rows at the start are the same as before.
        private func setRows(_ list: [TableRow], invalidate: Bool, tools: Bool, agents: Bool, images: Bool, known: Int = 0) {
            guard let style else { return }
            let old = slots
            var head = min(known, old.count, list.count)
            while head < min(old.count, list.count), old[head].row == list[head] { head += 1 }
            var tail = 0
            while tail < min(old.count, list.count) - head, old[old.count - 1 - tail].row == list[list.count - 1 - tail] { tail += 1 }
            let same = head == old.count && head == list.count
            if same && !invalidate && !tools && !agents && !images { return }
            // Rows near the visible area, as placed now: a streaming row is laid out right away only there.
            var near = Set<String>()
            if let scroll, !old.isEmpty {
                let visible = scroll.contentView.bounds
                for i in rows(from: visible.minY - overscan, to: visible.maxY + overscan) { near.insert(old[i].row.id) }
            }
            let follow = following
            var stream: (row: TableRow, previous: NativeRowLayout)?

            keepingPlace {
                var next: [Slot] = []
                next.reserveCapacity(list.count)
                next += old[0..<head]
                var previous: [String: Slot] = [:]
                for s in old[head..<(old.count - tail)] { previous[s.row.id] = s }
                for row in list[head..<(list.count - tail)] {
                    var s = makeSlot(row)
                    let before = previous[row.id]
                    if let before, let layout = before.layout, current(layout, for: s) {
                        s.layout = layout
                        s.content = before.content
                    } else if let line = s.line {
                        s.content = style.height(line)
                    } else if case .partial = row, let before, let last = before.layout, last.input.generation == generation,
                              !hasLiveText(row.id) {
                        // Streaming: laid out off the main thread from what the last chunk laid out; the row
                        // shows that until then (see streamLater).
                        s.layout = last
                        s.content = before.content
                        stream = (row, last)
                    } else if case .partial = row, follow || near.contains(row.id) || before == nil {
                        // Streaming with a text view over the message (it uses the texts on the main
                        // thread), or new: lay out now, reusing what the last chunk laid out. Out of
                        // view, the layout workers do it (below), and the row keeps its height until then.
                        let layout = NativeLayout.make(input(s), style: style,
                                                       previous: before?.layout?.input.generation == generation ? before?.layout : nil)
                        s.layout = layout
                        s.content = layout.height
                    } else {
                        s.content = before?.content ?? NativeLayout.estimate(row)
                    }
                    next.append(s)
                }
                next += old[(old.count - tail)..<old.count]
                if invalidate || tools || agents || images {
                    for i in next.indices {
                        let row = next[i].row
                        if invalidate {
                            next[i].layout = nil
                        } else if tools, case .item(let item) = row, case .tool = item.kind {
                            next[i].line = line(row, open: next[i].open)
                            next[i].layout = nil
                        } else if agents, next[i].hosted, case .item(let item) = row, case .tool = item.kind {
                            next[i].layout = nil
                        } else if images, case .outgoing = row {
                            next[i].hosted = isHosted(row, open: next[i].open)
                            next[i].layout = nil
                        } else {
                            continue
                        }
                        if let line = next[i].line { next[i].content = style.height(line) }
                        next[i].version = nextVersion()
                    }
                }
                // Gaps depend on the row before; the rows before the changed ones keep theirs and their places.
                let from = invalidate || tools || agents || images ? 0 : max(0, head - 1)
                assignGaps(&next, from: from, style: style)
                let idsChanged = old.count != next.count || head + tail < old.count
                    || zip(old[head..<(old.count - tail)], next[head..<(next.count - tail)]).contains { $0.row.id != $1.row.id }
                slots = next
                if idsChanged || index.count != slots.count {
                    index = Dictionary(uniqueKeysWithValues: slots.enumerated().map { ($1.row.id, $0) })
                }
                recomputeOffsets(from: from)
                resizeDocument()
            }
            if invalidate {
                worker.cancel()
                queued.removeAll()
            }
            if let stream, !invalidate { streamLater(stream.row, previous: stream.previous) }
            schedule()
            tile()
        }

        /// Rows whose search matches or mark changed: matches lay the row out again; a mark shows on the row as it is.
        private func marksChanged(from old: TableMarks) {
            var ids = old.matches.union(marks.matches)
            for id in [old.selected, old.flash, marks.selected, marks.flash] { if let id { ids.insert(id) } }
            var relaid = false
            for id in ids {
                guard let i = index[id], i < slots.count else { continue }
                let search = marks.search(id)
                if slots[i].extras.search != search {
                    slots[i].extras.search = search
                    slots[i].layout = nil
                    slots[i].version = nextVersion()
                    queued[id] = nil
                    relaid = true
                }
                let marked = marks.marked(id)
                if slots[i].marked != marked {
                    slots[i].marked = marked
                    if slots[i].hosted {
                        slots[i].version = nextVersion()
                    } else if let v = shown[id]?.view as? NativeRowView, let style {
                        v.setMarked(marked, content: contentRect(i), color: style.focus, animated: true)
                    }
                }
            }
            if relaid { schedule() }
            tile()
        }

        /// Where a row's content is in its view (the column, between the gaps).
        private func contentRect(_ i: Int) -> CGRect {
            let width = doc?.bounds.width ?? docWidth
            return CGRect(x: (width - inner) / 2, y: slots[i].top, width: inner, height: slots[i].content)
        }

        // MARK: SwiftUI rows

        /// The SwiftUI view of a hosted row, as TableTranscript builds it.
        private func hostedContent(_ s: Slot) -> TableRowContent {
            var images: [PlatformImage] = []
            if case .outgoing(let message, _, _) = s.row { images = outgoingImages[message] ?? [] }
            return TableRowContent(row: s.row, images: images, busy: busy, cwd: cwd, width: docWidth, inner: inner, top: s.top,
                                   bottom: s.bottom, search: s.extras.search, marked: s.marked,
                                   expansion: RowExpansion(store: expansion, row: s.row.id), environment: environment)
        }

        /// What a hosted row's view is built from: it is built again only when this changes.
        private struct HostedKey: Hashable {
            var row: TableRow
            var open: Bool
            var top, bottom, width, inner: CGFloat
            var busy: Bool
            var cwd: String?
            var search: String
            var selected: Bool
            var marked: Bool
            var images: [ObjectIdentifier]
            var environment: Int
        }

        private func hostedKey(_ s: Slot) -> HostedKey {
            var images: [ObjectIdentifier] = []
            if case .outgoing(let message, _, _) = s.row { images = (outgoingImages[message] ?? []).map(ObjectIdentifier.init) }
            return HostedKey(row: s.row, open: s.open, top: s.top, bottom: s.bottom, width: docWidth, inner: inner, busy: busy, cwd: cwd,
                             search: s.extras.search.query, selected: s.extras.search.selected, marked: s.marked, images: images,
                             environment: environmentVersion)
        }

        /// A hosted row's height at the document's width, from its view laid out off screen.
        private func measureHosted(_ s: Slot) -> NativeRowLayout {
            sizer.host.rootView = hostedContent(s)
            let h = ceil(sizer.host.sizeThatFits(in: CGSize(width: docWidth, height: .greatestFiniteMagnitude)).height)
            let out = NativeRowLayout(input: input(s))
            out.hosted = true
            out.height = max(0, h - s.top - s.bottom)
            return out
        }

        private func dequeueHosted(_ doc: NSView) -> HostedRowCell {
            if let c = freeHosted.popLast() {
                c.isHidden = false
                return c
            }
            let c = HostedRowCell()
            doc.addSubview(c)
            return c
        }

        // Hosted rows ahead of the scrolling are measured while the main thread
        // would wait, so none is measured in the frame it comes into view.
        private var idleObserver: CFRunLoopObserver?

        private func scheduleIdle() {
            guard idleObserver == nil, !torn else { return }
            // After Core Animation's commit (2000000): the frame is out.
            let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, true, 3_000_000) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.measureAhead() }
            }
            CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
            idleObserver = observer
        }

        /// Measures hosted rows within two screens of the view, nearest first, a few milliseconds at a time.
        private func measureAhead() {
            guard let scroll, let style, !tiling, !slots.isEmpty else { return }
            let visible = scroll.contentView.bounds
            let range = rows(from: visible.minY - 2 * visible.height, to: visible.maxY + 2 * visible.height)
            let center = row(at: visible.midY)
            let todo = range.filter { slots[$0].hosted && slots[$0].layout == nil }.sorted { abs($0 - center) < abs($1 - center) }
            guard !todo.isEmpty else { return }
            let start = CACurrentMediaTime()
            var done: [Int] = []
            for i in todo {
                if CACurrentMediaTime() - start > 0.003 { break }
                take(measureHosted(slots[i]), at: i, style: style)
                done.append(i)
            }
            keepingPlace {
                recomputeOffsets(from: done.min()!)
                resizeDocument()
            }
            tile()
            // The rest in a later turn, leaving room for frames between.
            if done.count < todo.count {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.008) { CFRunLoopWakeUp(CFRunLoopGetMain()) }
            }
        }

        // MARK: Streaming off the main thread

        private let streamQueue = DispatchQueue(label: "binary.native-transcript.stream", qos: .userInitiated)
        /// Held while a streaming layout is made: it changes the texts of the layout on screen.
        private let streamGroup = DispatchGroup()
        private var streamBusy = false
        /// The newest streaming row, waiting for the layout in progress.
        private var streamNext: (row: TableRow, previous: NativeRowLayout)?

        private func hasLiveText(_ id: String) -> Bool {
            (shown[id]?.view as? NativeRowView)?.hasLiveText ?? false
        }

        /// Lays a streaming row out on a background thread, growing the last layout's
        /// texts in place; one at a time, the newest row next.
        private func streamLater(_ row: TableRow, previous: NativeRowLayout) {
            if streamBusy {
                streamNext = (row, streamNext?.previous ?? previous)
                return
            }
            guard let style else { return }
            streamBusy = true
            let input = NativeRowInput(row: row, open: false, busy: busy, cwd: cwd, width: inner, generation: generation)
            streamGroup.enter()
            streamQueue.async { [weak self, streamGroup] in
                let layout = NativeLayout.make(input, style: style, previous: previous)
                streamGroup.leave()
                DispatchQueue.main.async { MainActor.assumeIsolated { self?.streamDone(layout) } }
            }
        }

        private func streamDone(_ layout: NativeRowLayout) {
            streamBusy = false
            let next = streamNext
            streamNext = nil
            let id = layout.input.row.id
            guard !torn, layout.input.generation == generation, let i = index[id], i < slots.count, slots[i].row.id == id,
                  case .partial = slots[i].row else { return }
            keepingPlace {
                slots[i].layout = layout
                slots[i].content = layout.height
                slots[i].version = nextVersion()
                recomputeOffsets(from: i)
                resizeDocument()
            }
            tile()
            if let next, slots[i].row == next.row, next.row != layout.input.row {
                if hasLiveText(id) {
                    // A text view came over the message meanwhile: on the main thread from now on.
                    guard let style else { return }
                    keepingPlace {
                        let l = NativeLayout.make(input(slots[i]), style: style, previous: layout)
                        slots[i].layout = l
                        slots[i].content = l.height
                        slots[i].version = nextVersion()
                        recomputeOffsets(from: i)
                        resizeDocument()
                    }
                    tile()
                } else {
                    streamLater(next.row, previous: layout)
                }
            }
        }

        /// Before a text view takes a text of a row: waits for a streaming layout changing it.
        fileprivate func waitForStreaming() {
            streamGroup.wait()
        }

        /// Space above and below each row, as the table transcript has it.
        private func assignGaps(_ list: inout [Slot], from: Int, style: NativeStyle) {
            for i in min(from, list.count)..<list.count {
                let row = list[i].row
                let top: CGFloat
                if i == 0 {
                    top = 22
                } else if case .loading = row {
                    top = 0
                } else if let a = list[i - 1].row.item, let b = row.item, isQuiet(a), isQuiet(b) {
                    top = 2
                } else {
                    top = style.gap
                }
                let bottom: CGFloat = i == list.count - 1 ? 23 : 0
                if list[i].top != top || list[i].bottom != bottom {
                    list[i].top = top
                    list[i].bottom = bottom
                    list[i].version = nextVersion()
                }
            }
        }

        private func recomputeOffsets(from start: Int) {
            // Rows before `start` are where they were: their tops stay.
            if offsets.count < slots.count + 1 {
                offsets += [CGFloat](repeating: 0, count: slots.count + 1 - offsets.count)
            } else if offsets.count > slots.count + 1 {
                offsets.removeLast(offsets.count - slots.count - 1)
            }
            let from = min(start, slots.count)
            var y = offsets[from]
            for i in from..<slots.count {
                offsets[i] = y
                y += slots[i].height
            }
            offsets[slots.count] = y
        }

        private func resizeDocument() {
            guard let scroll, let doc else { return }
            let clip = scroll.contentView
            let size = NSSize(width: clip.bounds.width, height: max(offsets.last ?? 0, clip.bounds.height))
            if doc.frame.size != size { doc.setFrameSize(size) }
        }

        /// The first row whose bottom is below `y`.
        private func row(at y: CGFloat) -> Int {
            var lo = 0, hi = slots.count
            while lo < hi {
                let mid = (lo + hi) / 2
                if offsets[mid + 1] <= y { lo = mid + 1 } else { hi = mid }
            }
            return lo
        }

        private func rows(from minY: CGFloat, to maxY: CGFloat) -> Range<Int> {
            let a = row(at: minY)
            var b = a
            while b < slots.count, offsets[b] < maxY { b += 1 }
            return a..<b
        }

        // MARK: Place

        /// The end is in view and new content keeps it there.
        private var following: Bool {
            guard let scroll, let doc, pendingBottom ?? (model?.atBottom != false) else { return false }
            return scroll.contentView.bounds.maxY >= doc.frame.height - 2
        }

        /// Runs a change to row heights, then shows the end if it was in view,
        /// or else keeps the rows in view where they were.
        private func keepingPlace(_ change: () -> Void) {
            guard let scroll else { return change() }
            if following || slots.isEmpty {
                change()
                scrollToEnd()
                return
            }
            let clip = scroll.contentView
            let anchor = anchorRow(clip.bounds)
            change()
            if let anchor, let i = index[anchor.id], i < slots.count, slots[i].row.id == anchor.id {
                let y = offsets[i] - anchor.offset
                if abs(y - clip.bounds.minY) > 0.001 { moveTo(y: y) }
            }
        }

        /// The first row in view that is on screen already; rows being laid
        /// out as they come into view were not drawn yet, so they may move.
        private func anchorRow(_ visible: CGRect) -> (id: String, offset: CGFloat)? {
            guard !slots.isEmpty else { return nil }
            let first = min(row(at: visible.minY), slots.count - 1)
            var i = first
            while i < slots.count, offsets[i] < visible.maxY {
                let s = slots[i]
                if shown[s.row.id]?.version == s.version, s.layout != nil {
                    return (s.row.id, offsets[i] - visible.minY)
                }
                i += 1
            }
            return (slots[first].row.id, offsets[first] - visible.minY)
        }

        /// Lays out the rows coming into view that have no layout yet, then
        /// places a view for each row in view.
        private func tile() {
            guard !tiling, !torn, let scroll, let style else { return }
            tiling = true
            defer { tiling = false }
            let clip = scroll.contentView
            for _ in 0..<32 {
                let visible = clip.bounds
                let range = rows(from: visible.minY - overscan, to: visible.maxY + overscan)
                let missing = range.filter { slots[$0].layout == nil }
                guard let first = missing.first else { break }
                // On all cores while the main thread waits: the rows are needed for this frame.
                keepingPlace {
                    layOut(missing, style: style)
                    recomputeOffsets(from: first)
                    resizeDocument()
                }
            }
            place()
            // (By index: a closure over the slots copies each one, which cost a fling more than drawing.)
            if idleObserver == nil {
                let visible = clip.bounds
                for i in rows(from: visible.minY - 2 * visible.height, to: visible.maxY + 2 * visible.height)
                where slots[i].hosted && slots[i].layout == nil {
                    scheduleIdle()
                    break
                }
            }
        }

        /// Shows the rows again with tiles for the current appearance and scale.
        func redraw() {
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.tile()
                // Marks are layer colors, resolved for an appearance.
                for (id, entry) in self.shown {
                    guard let v = entry.view as? NativeRowView, v.marked, let i = self.index[id], let style = self.style else { continue }
                    v.setMarked(true, content: self.contentRect(i), color: style.focus, animated: false)
                }
            }
        }

        private func place() {
            raster.batch { placeRows() }
        }

        private func placeRows() {
            guard let scroll, let doc, let style else { return }
            let visible = scroll.contentView.bounds
            let range = rows(from: visible.minY - overscan, to: visible.maxY + overscan)
            raster.setLook(of: doc)
            raster.tick()
            if abs(visible.minY - lastTop) > 0.5 { direction = visible.minY < lastTop ? -1 : 1 }
            let speed = abs(visible.minY - lastTop)
            lastTop = visible.minY
            // Tiles are drawn ahead of the scrolling: a screen or more that way, a little the other.
            let ahead = max(visible.height, speed * 10)
            let behind = visible.height / 4
            let wantTop = visible.minY - overscan - (direction < 0 ? ahead : behind)
            let wantBottom = visible.maxY + overscan + (direction > 0 ? ahead : behind)
            let width = doc.bounds.width
            for (id, entry) in shown {
                if let i = index[id], range.contains(i) { continue }
                // A row whose text holds the selection stays, out of view, while it is the same.
                if id == pinned, let v = entry.view as? NativeRowView, v.holdsSelection, let i = index[id], slots[i].version == entry.version {
                    let frame = CGRect(x: 0, y: offsets[i], width: width, height: slots[i].height)
                    if v.frame != frame { v.frame = frame }
                    continue
                }
                if id == pinned { pinned = nil }
                recycle(entry.view)
                shown[id] = nil
            }
            for i in range {
                let s = slots[i]
                let id = s.row.id
                let frame = CGRect(x: 0, y: offsets[i], width: width, height: s.height)
                let current = shown[id]
                guard let layout = s.layout else { continue }
                if layout.hosted {
                    let cell = (current?.view as? HostedRowCell) ?? dequeueHosted(doc)
                    if cell.frame != frame { cell.frame = frame }
                    if current?.version != s.version || current?.view !== cell {
                        let key = AnyHashable(hostedKey(s))
                        if cell.key != key {
                            cell.host.rootView = hostedContent(s)
                            cell.key = key
                        }
                        cell.rowID = id
                        cell.contentHeight = s.height
                    }
                    shown[id] = (cell, s.version)
                    continue
                }
                let v = (current?.view as? NativeRowView) ?? dequeueRow(doc)
                if v.frame != frame { v.frame = frame }
                if current?.version != s.version || current?.view !== v {
                    v.rowID = id
                    // Before showing: its scrolling parts take these from it.
                    v.onHit = { [weak self] action in self?.perform(action, row: id) }
                    v.beforeLive = { [weak self] in self?.waitForStreaming() }
                    v.onLive = { [weak self] in self?.pinned = id }
                    v.show(layout, origin: CGPoint(x: (width - inner) / 2, y: s.top), linkRouter: links)
                    v.setMarked(s.marked, content: contentRect(i), color: style.focus, animated: false)
                    if layout.images != nil, case .item(let item) = s.row, case .user(_, let keys) = item.kind {
                        v.showImages(keys.map { .remote($0) }, style: style, load: { [weak self] key in await self?.loadImage(key) },
                                     open: { [weak self] image, key in self?.onViewImage(image, key) })
                    }
                }
                let y = offsets[i]
                v.refreshTiles(want: CGRect(x: 0, y: wantTop - y, width: width, height: wantBottom - wantTop),
                               visible: CGRect(x: 0, y: visible.minY - y, width: width, height: visible.height))
                shown[id] = (v, s.version)
            }
            // Rows ahead that have no view yet.
            for i in rows(from: wantTop, to: wantBottom) where !range.contains(i) {
                guard let layout = slots[i].layout, !layout.hosted else { continue }
                let top = offsets[i] + slots[i].top
                let want = CGRect(x: -NativeTileGrid.pad, y: wantTop - top, width: inner + 2 * NativeTileGrid.pad, height: wantBottom - wantTop)
                let place = CGPoint(x: (width - inner) / 2, y: top)
                raster.prefetch(source: layout.serial, NativePicture(ops: layout.ops, texts: layout.texts),
                                size: NativeRowView.size(layout), at: place, strip: NativeRowView.strip(layout), want: want)
                for sc in layout.scrollers {
                    let part = CGRect(origin: .zero, size: sc.frame.size)
                    guard want.intersects(sc.frame) else { continue }
                    raster.prefetch(source: sc.text.serial, NativePicture(ops: [.text(0)], texts: [sc.text]), size: sc.contentSize,
                                    at: CGPoint(x: place.x + sc.frame.minX, y: place.y + sc.frame.minY), want: part)
                }
            }
            // Rows sliding under a resting pointer don't light up one after another while scrolling
            // (each would be drawn again); the one under it does once scrolling stops.
            if speed > 0.5 {
                doc.clearHover()
                hoverWork?.cancel()
                let work = DispatchWorkItem { [weak doc] in doc?.updateHover() }
                hoverWork = work
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.12, execute: work)
            } else {
                doc.updateHover()
            }
        }

        private var hoverWork: DispatchWorkItem?

        private func dequeueRow(_ doc: NSView) -> NativeRowView {
            if let v = freeRows.popLast() {
                v.isHidden = false
                return v
            }
            let v = NativeRowView()
            v.raster = raster
            doc.addSubview(v)
            return v
        }

        /// Hides a row view for reuse; it stays in the document.
        private func recycle(_ view: NSView) {
            view.isHidden = true
            if let v = view as? NativeRowView {
                v.recycle()
                freeRows.append(v)
            } else if let c = view as? HostedRowCell {
                // A few are kept for the next ones; each holds its views' layers.
                if freeHosted.count < 6 {
                    freeHosted.append(c)
                } else {
                    c.removeFromSuperview()
                }
            }
        }

        // MARK: Images

        private var images: [String: NSImage] = [:]
        private var imageOrder: [String] = []

        /// An image of the transcript, loaded once while the transcript is open.
        private func loadImage(_ key: String) async -> NSImage? {
            if let image = images[key] { return image }
            guard let source = environment.imageSource, let image = await source.load(key) else { return nil }
            if images[key] == nil {
                images[key] = image
                imageOrder.append(key)
                if imageOrder.count > 48 { images[imageOrder.removeFirst()] = nil }
            }
            return image
        }

        // MARK: Layout off the main thread

        /// Sends the rows without a layout to the workers, nearest to the view first.
        private func schedule() {
            guard let style, let scroll, !torn else { return }
            let center = row(at: scroll.contentView.bounds.midY)
            var jobs: [(distance: Int, id: String, input: NativeRowInput)] = []
            for i in slots.indices where slots[i].layout == nil && !slots[i].hosted && queued[slots[i].row.id] != generation {
                jobs.append((abs(i - center), slots[i].row.id, input(slots[i])))
                queued[slots[i].row.id] = generation
            }
            guard !jobs.isEmpty else { return }
            jobs.sort { $0.distance < $1.distance }
            worker.run(jobs.map { ($0.id, $0.input) }, style: style) { [weak self] results in self?.deliver(results) }
        }

        private func deliver(_ results: [(String, NativeRowLayout)]) {
            guard !torn else { return }
            var first = Int.max
            var stale = false
            for (id, layout) in results {
                if queued[id] == layout.input.generation { queued[id] = nil }
                guard layout.input.generation == generation, let i = index[id], i < slots.count else { continue }
                let s = slots[i]
                guard s.row.id == id, s.layout == nil else { continue }
                guard current(layout, for: s) else {
                    // The row changed while it was laid out: again, for what it is now.
                    stale = true
                    continue
                }
                slots[i].layout = layout
                slots[i].version = nextVersion()
                if s.line == nil, s.content != layout.height {
                    slots[i].content = layout.height
                    first = min(first, i)
                }
            }
            if first < Int.max {
                keepingPlace {
                    recomputeOffsets(from: first)
                    resizeDocument()
                }
            }
            if stale { schedule() }
            tile()
        }

        // MARK: Disclosure

        private func setOpen(_ id: String, _ open: Bool) {
            expansion.open[id] = open
            expansionChanged()
        }

        private func perform(_ action: NativeHit.Action, row id: String) {
            switch action {
            case .setOpen(let open):
                setOpen(id, open)
            case .copy(let text):
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(text, forType: .string)
            }
        }

        /// Rows opened or closed change kind and height. Taken up before
        /// anything is drawn: a SwiftUI row updates itself in the same turn.
        private func watchExpansion() {
            withObservationTracking { _ = expansion.open } onChange: { [weak self] in
                RunLoop.main.perform(inModes: [.common]) {
                    MainActor.assumeIsolated {
                        guard let self, !self.torn else { return }
                        self.expansionChanged()
                        self.watchExpansion()
                    }
                }
                CFRunLoopWakeUp(CFRunLoopGetMain())
            }
        }

        private func expansionChanged() {
            guard let style else { return }
            var changed: [Int] = []
            for i in slots.indices where isOpen(slots[i].row) != slots[i].open { changed.append(i) }
            guard let first = changed.first else { return }
            keepingPlace {
                for i in changed {
                    slots[i].open.toggle()
                    slots[i].line = line(slots[i].row, open: slots[i].open)
                    slots[i].hosted = isHosted(slots[i].row, open: slots[i].open)
                    // Laid out now, so the row opens or closes at its height.
                    take(makeLayout(slots[i], style: style), at: i, style: style)
                }
                recomputeOffsets(from: first)
                resizeDocument()
            }
            tile()
        }

        // MARK: Scrolling

        private func resized() {
            guard let scroll, let style else { return }
            let width = scroll.contentView.bounds.width
            guard abs(width - docWidth) > 0.5 else {
                if following { scrollToEnd() }
                return
            }
            docWidth = width
            let column = style.inner(width)
            keepingPlace {
                if abs(column - inner) > 0.25 {
                    inner = column
                    generation += 1
                    worker.cancel()
                    queued.removeAll()
                    // Rows keep their last height until laid out again; those in view are, right away.
                    for i in slots.indices { slots[i].layout = nil }
                } else {
                    // SwiftUI rows fill the document's width: measured again.
                    for i in slots.indices where slots[i].hosted { slots[i].layout = nil }
                }
                for i in slots.indices { slots[i].version = nextVersion() }
                resizeDocument()
            }
            schedule()
            tile()
        }

        private func scrolled() {
            guard let scroll, let doc else { return }
            let clip = scroll.contentView
            let bottom = clip.bounds.maxY >= doc.frame.height - 40
            noteBottom(bottom)
            tile()
            let near = clip.bounds.minY < clip.bounds.height
            guard near != nearTop || near else { return }
            nearTop = near
            if near, !bottom { DispatchQueue.main.async { [onNearTop] in onNearTop() } }
        }

        /// Whether the end is in view, as scrolling last found it, until it is written to the model.
        private var pendingBottom: Bool?
        /// When scrolling last moved, and whether a check for it to rest is due.
        private var lastScroll = 0.0
        private var bottomCheck = false

        /// Tells the model whether the end is in view once scrolling rests: the transcript's
        /// SwiftUI parent rebuilds its rows when that changes, which took a frame or more.
        private func noteBottom(_ bottom: Bool) {
            guard model?.atBottom != bottom else {
                pendingBottom = nil
                return
            }
            pendingBottom = bottom
            lastScroll = CACurrentMediaTime()
            if !bottomCheck {
                bottomCheck = true
                writeBottomWhenResting()
            }
        }

        /// One timer while scrolling goes on, not one per step.
        private func writeBottomWhenResting() {
            let rest = 0.15
            let wait = lastScroll + rest - CACurrentMediaTime()
            DispatchQueue.main.asyncAfter(deadline: .now() + max(wait, 0.01)) { [weak self] in
                guard let self else { return }
                guard let bottom = self.pendingBottom else {
                    self.bottomCheck = false
                    return
                }
                if CACurrentMediaTime() - self.lastScroll < rest - 0.005 { return self.writeBottomWhenResting() }
                self.bottomCheck = false
                self.pendingBottom = nil
                if self.model?.atBottom != bottom { self.model?.atBottom = bottom }
            }
        }

        func scrollToEnd() {
            // BINARY_SCROLL_TOP: transcripts stay at the top, as the table's do.
            if DebugHooks.scrollTop && model?.atBottom == false { return }
            guard let scroll, let doc else { return }
            moveTo(y: max(0, doc.frame.height - scroll.contentView.bounds.height))
        }

        private func moveTo(y: CGFloat) {
            guard let scroll else { return }
            (scroll as? TranscriptScrollView)?.stopGliding()
            scroll.contentView.scroll(to: NSPoint(x: 0, y: y))
            scroll.reflectScrolledClipView(scroll.contentView)
        }

        func reveal(_ uuid: String) -> Bool {
            guard let i = slots.firstIndex(where: { $0.row.item.map { $0.id == uuid || $0.id.hasPrefix(uuid + "-") } ?? false }),
                  scroll != nil else { return false }
            pendingBottom = nil
            model?.atBottom = false
            center(slots[i].row.id)
            // Rows that come into view are laid out as they do; center it again once they are.
            let id = slots[i].row.id
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in self?.center(id) }
            return true
        }

        /// Centers a row, its height and those of the rows around it laid out first so it lands where it should.
        private func center(_ id: String) {
            guard let scroll, let doc, let style, let i = index[id], i < slots.count else { return }
            let clip = scroll.contentView
            var lo = i, hi = i
            var above: CGFloat = 0, below: CGFloat = 0
            while lo > 0, above < clip.bounds.height { lo -= 1; above += slots[lo].height }
            while hi < slots.count - 1, below < clip.bounds.height { hi += 1; below += slots[hi].height }
            let missing = (lo...hi).filter { slots[$0].layout == nil }
            if let first = missing.first {
                layOut(missing, style: style)
                recomputeOffsets(from: first)
                resizeDocument()
            }
            let mid = offsets[i] + slots[i].height / 2
            moveTo(y: min(max(0, mid - clip.bounds.height / 2), max(0, doc.frame.height - clip.bounds.height)))
        }

        // MARK: Accessibility

        /// Rows within three screens of the view, for VoiceOver: their views, or stand-ins that scroll to them.
        func accessibilityRows() -> [Any] {
            guard let scroll, let doc else { return [] }
            let visible = scroll.contentView.bounds
            let width = doc.bounds.width
            var out: [Any] = []
            for i in rows(from: visible.minY - 3 * visible.height, to: visible.maxY + 3 * visible.height) {
                let s = slots[i]
                if let v = shown[s.row.id]?.view, !v.isHidden {
                    // A SwiftUI row's own view (its cell, a table cell, is nothing outside a table).
                    out.append((v as? HostedRowCell)?.host.view ?? v)
                    continue
                }
                let id = s.row.id
                let rect = CGRect(x: (width - inner) / 2, y: offsets[i] + s.top, width: inner, height: s.content)
                // Kept while the row is the same: VoiceOver holds on to the elements it was given.
                if let p = proxies[id], p.version == s.version, p.element.rect == rect {
                    out.append(p.element)
                    continue
                }
                let proxy = NativeAXRowProxy(doc: doc, rect: rect, text: Self.accessibilityText(s)) { [weak self] in self?.show(id) }
                proxies[id] = (s.version, proxy)
                out.append(proxy)
            }
            // Stand-ins of rows far away are let go.
            if proxies.count > 400 {
                let near = Set(out.compactMap { ($0 as? NativeAXRowProxy).map(ObjectIdentifier.init) })
                proxies = proxies.filter { near.contains(ObjectIdentifier($0.value.element)) }
            }
            return out
        }

        private var proxies: [String: (version: Int, element: NativeAXRowProxy)] = [:]

        /// What a row says, for its stand-in.
        private static func accessibilityText(_ s: Slot) -> String {
            if let l = s.layout, !l.texts.isEmpty { return String(l.texts.map(\.string).joined(separator: "\n").prefix(400)) }
            if let label = s.layout?.hits.first?.label { return label }
            switch s.row {
            case .item(let item):
                switch item.kind {
                case .user(let t, _), .assistant(let t): return String(t.prefix(400))
                case .tool(let use, _): return ToolInfo.title(use.name ?? tr("Tool"))
                case .thinking: return tr("Thinking")
                case .system(_, let t, _, _, _): return String(t.prefix(400))
                case .result: return tr("Turn finished")
                }
            default: return ""
            }
        }

        /// Scrolls a row into view if it isn't.
        private func show(_ id: String) {
            guard let scroll, let i = index[id], i < slots.count else { return }
            let visible = scroll.contentView.bounds
            guard offsets[i] < visible.minY || offsets[i + 1] > visible.maxY else { return }
            pendingBottom = nil
            model?.atBottom = false
            center(id)
        }

        // MARK: Probe

        var probeScrollView: NSScrollView? { scroll }

        func probeVisibleRows(exact: Bool) -> [ProbeRow] {
            guard let scroll, let style, let doc else { return [] }
            let visible = scroll.contentView.bounds
            let width = doc.bounds.width
            let x = (width - inner) / 2
            return rows(from: visible.minY, to: visible.maxY).map { i in
                let s = slots[i]
                var content = s.content
                if exact {
                    content = s.line.map { style.height($0) } ?? makeLayout(s, style: style).height
                }
                var toggle: CGPoint?
                var tool = false
                if let line = s.line {
                    let mid = offsets[i] + s.top + style.height(line) / 2
                    if case .tool = line {
                        tool = true
                        toggle = CGPoint(x: width / 2, y: mid)
                    } else {
                        toggle = CGPoint(x: x + 13, y: mid)
                    }
                } else if s.hosted, case .item(let item)? = Optional(s.row), case .tool = item.kind {
                    // An opened card closes from its header (ToolCallView): 36 pt tall, its icon 10 pt in.
                    toggle = CGPoint(x: x + 21, y: offsets[i] + s.top + 18)
                } else if let t = s.layout?.toggle {
                    toggle = CGPoint(x: x + t.x, y: offsets[i] + s.top + t.y)
                }
                return ProbeRow(id: s.row.id, frame: CGRect(x: 0, y: offsets[i], width: width, height: s.height),
                                contentHeight: s.top + content + s.bottom, hasView: shown[s.row.id]?.version == s.version,
                                isCollapsedTool: tool, toggle: toggle)
            }
        }
    }
}

/// Rows the transcript shows with their SwiftUI views (TableRowContent) rather
/// than drawing them: rare on screen, with controls of their own. They are
/// measured on the main thread ahead of the view and built as they come near it.
enum NativeHosted {
    static func hosts(_ row: TableRow, open: Bool) -> Bool {
        guard case .item(let item) = row else { return false }
        switch item.kind {
        case .system(let subtype, _, _, _, _):
            // Task notifications ("View output"), desktop app events, restarts, compaction summaries.
            return ["task_notification", "app_event", "binary_restart", "compact_summary"].contains(subtype)
        case .tool(let use, _):
            // Opened cards with a subagent button, a plan or questions.
            return open && ["Task", "Agent", "ExitPlanMode", "AskUserQuestion", "ask_question"].contains(use.name ?? "")
        default:
            return false
        }
    }
}

/// Makes row layouts on background threads, in batches spread over the cores.
final class NativeLayoutWorker: @unchecked Sendable {
    private let queue = DispatchQueue(label: "binary.native-transcript.layout", qos: .userInitiated)
    private let lock = NSLock()
    private var epoch = 0

    /// Drops the work sent so far.
    func cancel() {
        lock.lock()
        epoch += 1
        lock.unlock()
    }

    private var current: Int {
        lock.lock()
        defer { lock.unlock() }
        return epoch
    }

    func run(_ jobs: [(String, NativeRowInput)], style: NativeStyle,
             deliver: @escaping @MainActor ([(String, NativeRowLayout)]) -> Void) {
        let mine = current
        queue.async {
            var start = 0
            // Small batches first, so the rows nearest to the view arrive soon.
            var batch = 8
            while start < jobs.count {
                guard self.current == mine else { return }
                let end = min(start + batch, jobs.count)
                var out = [NativeRowLayout?](repeating: nil, count: end - start)
                out.withUnsafeMutableBufferPointer { buffer in
                    let base = buffer.baseAddress!
                    DispatchQueue.concurrentPerform(iterations: end - start) { k in
                        base[k] = NativeLayout.make(jobs[start + k].1, style: style)
                    }
                }
                var results: [(String, NativeRowLayout)] = []
                results.reserveCapacity(out.count)
                for (k, layout) in out.enumerated() { if let layout { results.append((jobs[start + k].0, layout)) } }
                DispatchQueue.main.async { MainActor.assumeIsolated { deliver(results) } }
                start = end
                batch = min(batch * 2, 128)
            }
        }
    }
}
#endif
