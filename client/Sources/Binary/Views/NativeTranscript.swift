#if os(macOS)
import AppKit
import SwiftUI

// A transcript without SwiftUI in its rows (BINARY_TRANSCRIPT=native). The
// document is one flipped view that places row views itself, from a prefix
// sum of row heights: no table machinery, only the rows in view exist, and
// it can move the visible area in the same pass that changes heights above
// it. Every row's height is known before the row is shown: layouts (text
// laid out by TextKit at the row's width) are made off the main thread for
// all loaded rows, nearest to the view first, and a row that comes into view
// before its layout is ready is laid out right then, before it is drawn.
// Collapsed tool and thinking lines have a fixed height; they are drawn like
// the other rows, looking as NativeLineCell does in the table transcript.

struct NativeTranscript: NSViewRepresentable {
    static let enabled = ProcessInfo.processInfo.environment["BINARY_TRANSCRIPT"] == "native"

    let rows: [TableRow]
    /// Images of the outgoing messages (not shown by this transcript yet).
    let outgoingImages: [UUID: [PlatformImage]]
    let busy: Bool
    let cwd: String?
    let marks: TableMarks
    let expansion: ExpansionStore
    let model: TableTranscriptModel
    /// The reader is within a screen of the top.
    let onNearTop: () -> Void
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
        let coordinator = context.coordinator
        coordinator.attach(scroll, doc: doc, model: model)
        coordinator.update(self)
        DispatchQueue.main.async { coordinator.scrollToEnd() }
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.update(self)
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
        private let links = FlowText.LinkRouter()
        private var observers: [NSObjectProtocol] = []
        private var nearTop = false

        /// A row with the space around it.
        struct Slot {
            var row: TableRow
            var top: CGFloat = 0
            var bottom: CGFloat = 0
            /// The disclosure the row is laid out with.
            var open = false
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
        /// Rows sent to the layout workers, with the generation they were sent for.
        private var queued: [String: Int] = [:]
        private let worker = NativeLayoutWorker()
        private var tiling = false
        /// Pictures of the rows, drawn off the main thread.
        private let raster = NativeRaster()
        /// Where the visible area was at the last placing, and which way it went.
        private var lastTop: CGFloat = 0
        private var direction: CGFloat = 0
        private static let debug = ProcessInfo.processInfo.environment["NATIVE_DEBUG"] == "1"
        private var debugAt = 0.0
        /// Rows within this distance of the visible area are laid out and placed.
        private let overscan: CGFloat = 120

        func attach(_ scroll: NSScrollView, doc: NativeDocumentView, model: TableTranscriptModel) {
            self.scroll = scroll
            self.doc = doc
            self.model = model
            doc.coordinator = self
            model.coordinator = self
            TranscriptProbes.current = self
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

        deinit {
            observers.forEach(NotificationCenter.default.removeObserver)
            worker.cancel()
        }

        func update(_ view: NativeTranscript) {
            guard let scroll else { return }
            onNearTop = view.onNearTop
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
            }
            if docWidth == 0 {
                docWidth = scroll.contentView.bounds.width
                inner = style!.inner(docWidth)
            }
            let tools = busy != view.busy || cwd != view.cwd
            busy = view.busy
            cwd = view.cwd
            let restyle = marks != view.marks
            marks = view.marks
            setRows(view.rows, invalidate: invalidate, tools: tools || restyle)
            // All rows fit: nothing to scroll toward the top, so fetch the earlier ones now.
            if case .loading? = slots.first?.row, offsets.last! <= scroll.contentView.bounds.height + 1 {
                DispatchQueue.main.async { [onNearTop] in onNearTop() }
            }
        }

        // MARK: Rows

        private func isOpen(_ row: TableRow) -> Bool {
            if case .item(let item) = row, case .tool = item.kind { return expansion.open[item.id] ?? DebugHooks.expandTools }
            return expansion.open[row.id] ?? false
        }

        /// The collapsed line a row is, if it is one.
        private func line(_ row: TableRow, open: Bool) -> NativeLine? {
            guard !open, let item = row.item else { return nil }
            switch item.kind {
            case .tool(let use, let result):
                return .tool(name: use.name ?? tr("Tool"), input: use.input ?? .object([:]), result: result, busy: busy, cwd: cwd)
            case .thinking:
                return .thinking
            default:
                return nil
            }
        }

        private func input(_ s: Slot) -> NativeRowInput {
            NativeRowInput(row: s.row, open: s.open, busy: busy, cwd: cwd, width: inner, generation: generation)
        }

        private func nextVersion() -> Int {
            versions += 1
            return versions
        }

        /// Takes the new rows: usually a few changed at the end (new content,
        /// a streaming message) or many added at the start (earlier history).
        private func setRows(_ list: [TableRow], invalidate: Bool, tools: Bool) {
            guard let style else { return }
            let old = slots
            var head = 0
            while head < min(old.count, list.count), old[head].row == list[head] { head += 1 }
            var tail = 0
            while tail < min(old.count, list.count) - head, old[old.count - 1 - tail].row == list[list.count - 1 - tail] { tail += 1 }
            let same = head == old.count && head == list.count
            if same && !invalidate && !tools { return }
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
                    var s = Slot(row: row)
                    s.open = isOpen(row)
                    s.line = line(row, open: s.open)
                    s.version = nextVersion()
                    let before = previous[row.id]
                    if let before, before.row == row, before.open == s.open, before.layout?.input.generation == generation {
                        s.layout = before.layout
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
                if invalidate || tools {
                    for i in next.indices {
                        if invalidate {
                            next[i].layout = nil
                        } else if tools, case .item(let item)? = Optional(next[i].row), case .tool = item.kind {
                            next[i].line = line(next[i].row, open: next[i].open)
                            next[i].layout = nil
                        }
                        if let line = next[i].line { next[i].content = style.height(line) }
                        next[i].version = nextVersion()
                    }
                }
                assignGaps(&next, style: style)
                let idsChanged = old.count != next.count || head + tail < old.count
                    || zip(old[head..<(old.count - tail)], next[head..<(next.count - tail)]).contains { $0.row.id != $1.row.id }
                slots = next
                if idsChanged || index.count != slots.count {
                    index = Dictionary(uniqueKeysWithValues: slots.enumerated().map { ($1.row.id, $0) })
                }
                recomputeOffsets(from: 0)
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
                DispatchQueue.main.async { MainActor.assumeIsolated { self?.streamDone(layout) } }
                streamGroup.leave()
            }
        }

        private func streamDone(_ layout: NativeRowLayout) {
            streamBusy = false
            let next = streamNext
            streamNext = nil
            let id = layout.input.row.id
            guard layout.input.generation == generation, let i = index[id], i < slots.count, slots[i].row.id == id,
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
        private func assignGaps(_ list: inout [Slot], style: NativeStyle) {
            for i in list.indices {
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
            if offsets.count != slots.count + 1 {
                offsets = [CGFloat](repeating: 0, count: slots.count + 1)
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
            guard !tiling, let scroll, let style else { return }
            tiling = true
            defer { tiling = false }
            let clip = scroll.contentView
            for _ in 0..<32 {
                let visible = clip.bounds
                let range = rows(from: visible.minY - overscan, to: visible.maxY + overscan)
                let missing = range.filter { slots[$0].layout == nil }
                guard let first = missing.first else { break }
                // On all cores while the main thread waits: the rows are needed for this frame.
                let inputs = missing.map { input(slots[$0]) }
                var made = [NativeRowLayout?](repeating: nil, count: inputs.count)
                made.withUnsafeMutableBufferPointer { buffer in
                    nonisolated(unsafe) let base = buffer.baseAddress!
                    DispatchQueue.concurrentPerform(iterations: inputs.count) { k in
                        base[k] = NativeLayout.make(inputs[k], style: style)
                    }
                }
                keepingPlace {
                    for (k, i) in missing.enumerated() {
                        let layout = made[k]!
                        slots[i].layout = layout
                        slots[i].content = slots[i].line.map(style.height) ?? layout.height
                        slots[i].version = nextVersion()
                    }
                    recomputeOffsets(from: first)
                    resizeDocument()
                }
            }
            place()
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
            for (id, entry) in shown {
                if let i = index[id], range.contains(i) { continue }
                recycle(entry.view)
                shown[id] = nil
            }
            let width = doc.bounds.width
            for i in range {
                let s = slots[i]
                let id = s.row.id
                let frame = CGRect(x: 0, y: offsets[i], width: width, height: s.height)
                let current = shown[id]
                guard let layout = s.layout else { continue }
                let v = (current?.view as? NativeRowView) ?? dequeueRow(doc)
                if v.frame != frame { v.frame = frame }
                if current?.version != s.version || current?.view !== v {
                    v.rowID = id
                    v.show(layout, origin: CGPoint(x: (width - inner) / 2, y: s.top), linkRouter: links)
                    v.onHit = { [weak self] action in self?.perform(action, row: id) }
                    v.beforeLive = { [weak self] in self?.waitForStreaming() }
                }
                let y = offsets[i]
                v.refreshTiles(want: CGRect(x: 0, y: wantTop - y, width: width, height: wantBottom - wantTop),
                               visible: CGRect(x: 0, y: visible.minY - y, width: width, height: visible.height))
                shown[id] = (v, s.version)
            }
            // Rows ahead that have no view yet.
            for i in rows(from: wantTop, to: wantBottom) where !range.contains(i) {
                guard let layout = slots[i].layout else { continue }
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
            doc.updateHover()
            if Self.debug {
                let t = CACurrentMediaTime()
                if t - debugAt > 0.25 {
                    debugAt = t
                    FileHandle.standardError.write(Data(String(format: "native %.2f top %.0f here %d ahead %d inherited %d requested %d\n", t, visible.minY,
                                                               raster.drawnHere, raster.drawnAhead, raster.inherited, raster.requested).utf8))
                }
            }
        }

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
            }
        }

        // MARK: Layout off the main thread

        /// Sends the rows without a layout to the workers, nearest to the view first.
        private func schedule() {
            guard let style, let scroll else { return }
            let center = row(at: scroll.contentView.bounds.midY)
            var jobs: [(distance: Int, id: String, input: NativeRowInput)] = []
            for (i, s) in slots.enumerated() where s.layout == nil && queued[s.row.id] != generation {
                jobs.append((abs(i - center), s.row.id, input(s)))
                queued[s.row.id] = generation
            }
            guard !jobs.isEmpty else { return }
            jobs.sort { $0.distance < $1.distance }
            worker.run(jobs.map { ($0.id, $0.input) }, style: style) { [weak self] results in self?.deliver(results) }
        }

        private func deliver(_ results: [(String, NativeRowLayout)]) {
            var first = Int.max
            for (id, layout) in results {
                if queued[id] == layout.input.generation { queued[id] = nil }
                guard layout.input.generation == generation, let i = index[id], i < slots.count else { continue }
                let s = slots[i]
                guard s.row.id == id, s.layout == nil, s.open == layout.input.open, s.row == layout.input.row else { continue }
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

        /// Rows opened or closed change kind and height.
        private func watchExpansion() {
            withObservationTracking { _ = expansion.open } onChange: { [weak self] in
                DispatchQueue.main.async {
                    guard let self else { return }
                    self.expansionChanged()
                    self.watchExpansion()
                }
            }
        }

        private func expansionChanged() {
            guard let style else { return }
            var changed: [Int] = []
            for (i, s) in slots.enumerated() where isOpen(s.row) != s.open { changed.append(i) }
            guard let first = changed.first else { return }
            keepingPlace {
                for i in changed {
                    slots[i].open.toggle()
                    slots[i].line = line(slots[i].row, open: slots[i].open)
                    slots[i].version = nextVersion()
                    // Laid out now, so the row opens or closes at its height.
                    let layout = NativeLayout.make(input(slots[i]), style: style)
                    slots[i].layout = layout
                    slots[i].content = slots[i].line.map(style.height) ?? layout.height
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
                  let scroll, let doc else { return false }
            pendingBottom = nil
            model?.atBottom = false
            let clip = scroll.contentView
            let mid = offsets[i] + slots[i].height / 2
            moveTo(y: min(max(0, mid - clip.bounds.height / 2), max(0, doc.frame.height - clip.bounds.height)))
            return true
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
                    content = s.line.map { style.height($0) } ?? NativeLayout.make(input(s), style: style).height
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
