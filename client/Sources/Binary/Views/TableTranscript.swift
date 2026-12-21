#if os(macOS)
import AppKit
import SwiftUI

// The Mac transcript is an NSTableView. Rows are views the table reuses as
// they scroll by, so scrolling moves layers without running SwiftUI, and rows
// come into view one at a time. A SwiftUI stack of the whole transcript had
// to build or drop dozens of rows at once (a stalled frame each time), and
// every row hosted in SwiftUI still costs work on each scrolled frame, so the
// collapsed tool and thinking lines that fill tool-heavy sessions are drawn
// with AppKit; everything else is the SwiftUI row it always was. A SwiftUI
// row's height is measured before the row comes into view (settleRows), so
// no row is shown at a guessed height and nothing on screen moves when it
// is measured.

/// A row of the table: a transcript item, or one of the rows around them.
enum TableRow: Hashable {
    /// Earlier rows load on their own as the reader nears the top.
    case loading
    case empty
    case item(TranscriptItem)
    /// A message sent from here that the transcript doesn't show yet.
    case outgoing(id: UUID, text: String, sent: Bool)
    case partial(Partial)
    case activity(text: String, waiting: Bool)

    var id: String {
        switch self {
        case .loading: return "loading"
        case .empty: return "empty"
        case .item(let item): return item.id
        case .outgoing(let id, _, _): return "outgoing:" + id.uuidString
        case .partial: return "partial"
        case .activity: return "activity"
        }
    }

    var item: TranscriptItem? {
        if case .item(let item) = self { return item }
        return nil
    }
}

/// Search matches and the row marked after a jump.
struct TableMarks: Equatable {
    var query = ""
    var matches: Set<String> = []
    var selected: String?
    var flash: String?

    func search(_ id: String) -> SearchHighlight {
        SearchHighlight(query: matches.contains(id) ? query : "", selected: selected == id)
    }

    func marked(_ id: String) -> Bool { flash == id || selected == id }
}

/// What the model asks of the transcript list showing it (TableTranscript or NativeTranscript).
@MainActor
protocol TranscriptScrolling: AnyObject {
    func scrollToEnd()
    func reveal(_ uuid: String) -> Bool
}

/// What the transcript view asks of the table, and whether it shows the end.
@MainActor
@Observable
final class TableTranscriptModel {
    /// The end of the transcript is in view, so new content keeps it there.
    var atBottom = true
    @ObservationIgnored weak var coordinator: TranscriptScrolling?

    func scrollToBottom() {
        atBottom = true
        coordinator?.scrollToEnd()
    }

    /// Centers the first row of entry `uuid`; false if it isn't loaded.
    func reveal(_ uuid: String) -> Bool {
        coordinator?.reveal(uuid) ?? false
    }
}

struct TableTranscript: NSViewRepresentable {
    let rows: [TableRow]
    /// Images of the outgoing messages, by message.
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
        let table = TranscriptTableView()
        table.headerView = nil
        table.style = .plain
        table.intercellSpacing = .zero
        table.selectionHighlightStyle = .none
        table.backgroundColor = .clear
        table.gridStyleMask = []
        table.usesAutomaticRowHeights = false
        table.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        let column = NSTableColumn(identifier: .init("row"))
        column.resizingMask = .autoresizingMask
        table.addTableColumn(column)

        let scroll = TranscriptScrollView()
        scroll.documentView = table
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.drawsBackground = false
        scroll.automaticallyAdjustsContentInsets = false

        let coordinator = context.coordinator
        coordinator.attach(table, model: model)
        coordinator.update(self)
        DispatchQueue.main.async { coordinator.scrollToEnd() }
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.update(self)
    }

    // Fills what it is offered; asking AppKit for a fitting size walked every row.
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? 400, height: proposal.height ?? 400)
    }

    @MainActor
    final class Coordinator: NSObject, NSTableViewDataSource, NSTableViewDelegate, TranscriptScrolling {
        private weak var table: NSTableView?
        private weak var model: TableTranscriptModel?
        private var rows: [Shown] = []
        private var images: [UUID: [PlatformImage]] = [:]
        private var busy = false
        private var cwd: String?
        private var marks = TableMarks()
        private var environment = EnvironmentValues()
        /// Bumped with each update, whose environment rows built after it get.
        private var environmentVersion = 0
        private var expansion = ExpansionStore()
        private var onNearTop: () -> Void = {}
        private var theme: Theme?
        private var width: CGFloat = 0
        /// Measured heights of SwiftUI rows, with what they were measured for.
        private var heights: [String: (key: MeasureKey, height: CGFloat)] = [:]
        /// Rows whose measured height differs from what the table has.
        private var pending = IndexSet()
        /// Disclosure state the rows were last laid out with.
        private var shownOpen: [String: Bool] = [:]
        /// A disclosure changed since expansionChanged last ran.
        private var expansionDirty = false
        private var observers: [NSObjectProtocol] = []
        private var nearTop = false
        /// SwiftUI rows by the row they show: those in view, and the latest
        /// others for when they come back (see HostedRowCell).
        private var cells: [String: HostedRowCell] = [:]
        private var uses = 0
        /// Rows coming into view are being measured; moving the view to keep
        /// its place comes back here.
        private var settling = false
        /// A SwiftUI row laid out off screen to measure heights for the benchmark.
        private lazy var sizer = HostedRowCell()
        /// Measures rows ahead of the view when the main thread would wait.
        private var idleObserver: CFRunLoopObserver?
        private var idleWork = false
        /// Which way the reader last scrolled (negative: up, toward older rows).
        private var heading: CGFloat = -1
        /// The rows on screen in the last frame.
        private var drawn: Set<String> = []
        private var lastY: CGFloat = 0

        /// SwiftUI rows kept beyond those in view: rows measured ahead, and
        /// rows scrolled away for when they come back. Each keeps its layers'
        /// bitmaps, so not many.
        private static let spareCells = 32
        /// Rows this far beyond the visible area have their heights before they come into view.
        private static let overscan: CGFloat = 160

        /// A row with the space around it, as laid out.
        struct Shown: Hashable {
            var row: TableRow
            var top: CGFloat
            var bottom: CGFloat
        }

        /// What a SwiftUI row's height depends on.
        struct MeasureKey: Equatable {
            var shown: Shown
            var width: CGFloat
            var busy: Bool
            var query: String
            var open: Bool
        }

        /// What a SwiftUI row's content is built from.
        struct CellKey: Hashable {
            var shown: Shown
            var width: CGFloat
            var inner: CGFloat
            var busy: Bool
            var cwd: String?
            var query: String
            var selected: Bool
            var marked: Bool
            var images: [ObjectIdentifier]
            var environment: Int
        }

        func attach(_ table: NSTableView, model: TableTranscriptModel) {
            self.table = table
            self.model = model
            model.coordinator = self
            TranscriptProbes.current = self
            if DebugHooks.scrollTop { model.atBottom = false }
            table.dataSource = self
            table.delegate = self
            (table as? TranscriptTableView)?.onWindow = { [weak self] in self?.settleRows() }
            guard let clip = table.enclosingScrollView?.contentView else { return }
            clip.postsBoundsChangedNotifications = true
            clip.postsFrameChangedNotifications = true
            observers = [
                // Delivered as the clip view moves, before the table lays out:
                // rows coming into view are measured in the same pass.
                NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification, object: clip, queue: nil) { [weak self] _ in
                    MainActor.assumeIsolated { self?.scrolled() }
                },
                // A shorter or taller view (the composer, an approval card) keeps the end in view.
                NotificationCenter.default.addObserver(forName: NSView.frameDidChangeNotification, object: clip, queue: nil) { [weak self] _ in
                    MainActor.assumeIsolated {
                        guard let self else { return }
                        if self.model?.atBottom == true { self.scrollToEnd() }
                        self.settleRows()
                    }
                },
            ]
        }

        deinit {
            observers.forEach(NotificationCenter.default.removeObserver)
            if let idleObserver { CFRunLoopObserverInvalidate(idleObserver) }
        }

        func update(_ view: TableTranscript) {
            guard let table else { return }
            environment = view.environment
            environmentVersion += 1
            onNearTop = view.onNearTop
            images = view.outgoingImages
            if expansion !== view.expansion {
                expansion = view.expansion
                watchExpansion()
            }
            let restyle = theme != environment.theme
            theme = environment.theme
            let busyChanged = busy != view.busy
            let cwdChanged = cwd != view.cwd
            let oldMarks = marks
            busy = view.busy
            cwd = view.cwd
            marks = view.marks

            let next = layout(view.rows)
            if restyle {
                heights.removeAll()
                cells = cells.filter { $0.value.window != nil }
                lineHeights.removeAll()
                keepingPlace {
                    rows = next
                    table.reloadData()
                    askHeights(0..<rows.count)
                }
                settleRows()
                return
            }
            var changed = next != rows ? apply(next) : IndexSet()
            // Rows in view whose look depends on what else changed.
            if busyChanged || cwdChanged || oldMarks != marks {
                let visible = table.rows(in: table.visibleRect)
                for i in visible.location..<min(NSMaxRange(visible), rows.count) {
                    let id = rows[i].row.id
                    if cwdChanged || (busyChanged && dependsOnBusy(rows[i].row))
                        || oldMarks.search(id).query != marks.search(id).query || oldMarks.search(id).selected != marks.search(id).selected
                        || oldMarks.marked(id) != marks.marked(id) {
                        changed.insert(i)
                    }
                }
            }
            refresh(changed)
            settleRows()
            // All rows fit: nothing to scroll toward the top, so fetch the earlier ones now.
            if rows.first?.row == .loading, let clip = table.enclosingScrollView?.contentView,
               table.frame.height <= clip.bounds.height + 1 {
                DispatchQueue.main.async { [onNearTop] in onNearTop() }
            }
        }

        // MARK: Updates

        private func layout(_ list: [TableRow]) -> [Shown] {
            let gap = 16 * min(environment.theme.scale, 1.2)
            var out: [Shown] = []
            out.reserveCapacity(list.count)
            for (i, row) in list.enumerated() {
                let top: CGFloat
                if i == 0 {
                    top = 22
                } else if row == .loading {
                    top = 0
                } else if let a = list[i - 1].item, let b = row.item, isQuiet(a), isQuiet(b) {
                    // Collapsed tool calls and thinking sit close together.
                    top = 2
                } else {
                    top = gap
                }
                out.append(Shown(row: row, top: top, bottom: i == list.count - 1 ? 23 : 0))
            }
            return out
        }

        /// Takes the new rows: usually a few changed at the end (new content, a
        /// streaming message) or many added at the start (earlier history).
        /// Returns the rows that are the same rows with new content, which
        /// keep their place in the table and are updated where they are.
        private func apply(_ next: [Shown]) -> IndexSet {
            guard let table else { return [] }
            let old = rows
            var head = 0
            while head < min(old.count, next.count), old[head] == next[head] { head += 1 }
            var tail = 0
            while tail < min(old.count, next.count) - head, old[old.count - 1 - tail] == next[next.count - 1 - tail] { tail += 1 }
            let was = head..<(old.count - tail)
            let now = head..<(next.count - tail)
            if was.count == now.count, zip(old[was], next[now]).allSatisfy({ $0.row.id == $1.row.id }) {
                rows = next
                return IndexSet(integersIn: now)
            }
            let kept = Set(next[now].map(\.row.id))
            for s in old[was] where !kept.contains(s.row.id) {
                cells[s.row.id] = nil
                shownOpen[s.row.id] = nil
            }
            // New rows get their heights as they come near the view (settleRows,
            // before the table lays them out).
            keepingPlace {
                rows = next
                table.beginUpdates()
                table.removeRows(at: IndexSet(integersIn: was), withAnimation: [])
                table.insertRows(at: IndexSet(integersIn: now), withAnimation: [])
                table.endUpdates()
                askHeights(now)
            }
            return []
        }

        /// Shows new content of rows that have a view: SwiftUI rows take it in
        /// place, AppKit lines (and rows that change kind) get a new view.
        private func refresh(_ indexes: IndexSet) {
            guard let table, !indexes.isEmpty else { return }
            var reload = IndexSet()
            for i in indexes where i < rows.count {
                guard let view = table.view(atColumn: 0, row: i, makeIfNecessary: false) else { continue }
                let shown = rows[i]
                if lineKind(shown) == nil, view is HostedRowCell, cells[shown.row.id] === view {
                    _ = cell(for: shown)
                } else {
                    reload.insert(i)
                }
            }
            for i in reload { measureNow(i) }
            guard !reload.isEmpty else { return }
            keepingPlace {
                noteHeights(reload)
                table.reloadData(forRowIndexes: reload, columnIndexes: [0])
            }
        }

        /// Runs a change to the rows, then shows the end if it was in view, or
        /// else keeps the rows in view where they were. `changing` are rows
        /// whose height changes, which can't hold the place.
        private func keepingPlace(changing: IndexSet = [], _ change: () -> Void) {
            guard let table, let clip = table.enclosingScrollView?.contentView else { return change() }
            if model?.atBottom != false {
                change()
                scrollToEnd()
                return
            }
            var anchor: (id: String, offset: CGFloat)?
            let visible = table.rows(in: clip.bounds)
            if visible.length > 0, visible.location < rows.count {
                // The first row in view that is on screen already and keeps
                // its height; else the first one on screen (it grows or shrinks
                // at its bottom). Rows coming into view were not drawn yet, so
                // they may move.
                var first: Int?
                var changed: Int?
                for i in visible.location..<min(NSMaxRange(visible), rows.count) where drawn.contains(rows[i].row.id) {
                    if !changing.contains(i) {
                        first = i
                        break
                    }
                    if changed == nil { changed = i }
                }
                let i = first ?? changed ?? visible.location
                anchor = (rows[i].row.id, table.rect(ofRow: i).minY - clip.bounds.minY)
            }
            change()
            if let anchor, let i = rows.firstIndex(where: { $0.row.id == anchor.id }) {
                let y = table.rect(ofRow: i).minY - anchor.offset
                if y != clip.bounds.minY { scroll(toY: y) }
            }
        }

        /// The table guesses the heights of rows it has not asked for yet
        /// from those it has (after taking more than a few hundred rows at
        /// once, or being told all of them changed), and corrects the guess as
        /// it asks: rows would move on their own while scrolling. Asking for
        /// each row's rect makes it ask for each height now.
        private func askHeights(_ range: Range<Int>) {
            guard let table else { return }
            for i in range where i < table.numberOfRows { _ = table.rect(ofRow: i) }
        }

        private func noteHeights(_ rows: IndexSet) {
            guard !rows.isEmpty else { return }
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0
                table?.noteHeightOfRows(withIndexesChanged: rows)
            }
        }

        /// Rows opened or closed change kind and height.
        private func watchExpansion() {
            withObservationTracking { _ = expansion.open } onChange: { [weak self] in
                // Called before the change is made, on the main thread. Taken
                // up by the next update or measuring of rows (SwiftUI updates
                // the table for it too: a row that changed kind must not be
                // measured into a view of the other kind), or else still in
                // this turn of the run loop, before anything is drawn: a card
                // closed from its header is drawn closed in a row of its
                // closed height.
                MainActor.assumeIsolated { self?.expansionDirty = true }
                RunLoop.main.perform(inModes: [.common]) {
                    MainActor.assumeIsolated {
                        guard let self else { return }
                        self.expansionChanged()
                        self.watchExpansion()
                    }
                }
                CFRunLoopWakeUp(CFRunLoopGetMain())
            }
        }

        private func expansionChanged() {
            guard let table else { return }
            expansionDirty = false
            var changed = IndexSet()
            for (i, shown) in rows.enumerated() {
                guard let item = shown.row.item, let was = shownOpen[item.id] else { continue }
                if was != isOpen(item) { changed.insert(i) }
            }
            guard !changed.isEmpty else { return }
            for i in changed { measureNow(i) }
            keepingPlace {
                noteHeights(changed)
                table.reloadData(forRowIndexes: changed, columnIndexes: [0])
            }
            settleRows()
        }

        // MARK: Scrolling

        func scrollToEnd() {
            if DebugHooks.scrollTop { return }
            guard let table, let clip = table.enclosingScrollView?.contentView else { return }
            scroll(toY: max(0, table.frame.height - clip.bounds.height))
        }

        private func scroll(toY y: CGFloat) {
            guard let scroll = table?.enclosingScrollView else { return }
            (scroll as? TranscriptScrollView)?.stopGliding()
            scroll.contentView.scroll(to: NSPoint(x: 0, y: y))
            scroll.reflectScrolledClipView(scroll.contentView)
        }

        func reveal(_ uuid: String) -> Bool {
            guard let i = rows.firstIndex(where: { $0.row.item.map { $0.id == uuid || $0.id.hasPrefix(uuid + "-") } ?? false }) else {
                return false
            }
            model?.atBottom = false
            center(i)
            // Rows around it settle their heights once drawn.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in self?.center(i) }
            return true
        }

        private func center(_ row: Int) {
            guard let table, let clip = table.enclosingScrollView?.contentView, row < table.numberOfRows else { return }
            let r = table.rect(ofRow: row)
            scroll(toY: min(max(0, r.midY - clip.bounds.height / 2), max(0, table.frame.height - clip.bounds.height)))
        }

        private func scrolled() {
            guard let table, let clip = table.enclosingScrollView?.contentView else { return }
            let bottom = clip.bounds.maxY >= table.frame.height - 40
            if model?.atBottom != bottom { model?.atBottom = bottom }
            if !settling, clip.bounds.minY != lastY { heading = clip.bounds.minY - lastY }
            lastY = clip.bounds.minY
            settleRows()
            let near = clip.bounds.minY < clip.bounds.height
            guard near != nearTop || near else { return }
            nearTop = near
            // Not while following the end, and not from within the layout pass that moved it.
            if near, !bottom { DispatchQueue.main.async { [onNearTop] in onNearTop() } }
        }

        // MARK: Heights

        /// Gives the rows in view and near it their heights before the table
        /// shows them, keeping the rows on screen in place.
        private func settleRows() {
            // Not before the table is in the window at its width: rows measured
            // at another width are measured again.
            guard !settling, let table, table.window != nil, let clip = table.enclosingScrollView?.contentView,
                  clip.bounds.width > 0, !rows.isEmpty else { return }
            // Rows opened or closed get their new kind first (and then come back here).
            if expansionDirty { return expansionChanged() }
            settling = true
            defer { settling = false }
            // Rows that shrink bring more rows into the area: measure until none change.
            for _ in 0..<16 {
                let area = table.rows(in: clip.bounds.insetBy(dx: 0, dy: -Self.overscan))
                guard area.length > 0 else { return }
                let changed = measure(area.location..<min(NSMaxRange(area), rows.count))
                guard !changed.isEmpty else { break }
                keepingPlace(changing: changed) { noteHeights(changed) }
            }
            scheduleIdle()
        }

        /// Measures the rows beyond those near the view, in small steps while
        /// the main thread has nothing else to do, so that scrolling to them
        /// finds their views built and their heights known. Also notes which
        /// rows the frame just committed shows (keepingPlace).
        private func scheduleIdle() {
            idleWork = true
            guard idleObserver == nil else { return }
            // After Core Animation's commit (2000000): the frame is out.
            let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, true, 3_000_000) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.measureAhead() }
            }
            CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
            idleObserver = observer
        }

        /// Rows this many screens beyond the view, the way the reader scrolls, are measured ahead.
        private static let ahead: CGFloat = 1.5

        private func measureAhead() {
            guard let table, let clip = table.enclosingScrollView?.contentView else { return }
            let onScreen = table.rows(in: clip.bounds)
            drawn = Set(rows[min(onScreen.location, rows.count)..<min(NSMaxRange(onScreen), rows.count)].map(\.row.id))
            guard idleWork, !settling, !rows.isEmpty, table.window != nil else { return }
            idleWork = false
            let start = CACurrentMediaTime()
            let view = clip.bounds
            let near = table.rows(in: view.insetBy(dx: 0, dy: -Self.overscan))
            let up = (heading < 0 ? Self.ahead : 0.5) * view.height
            let down = (heading < 0 ? 0.5 : Self.ahead) * view.height
            let above = table.rows(in: NSRect(x: 0, y: max(0, view.minY - up), width: 1, height: up))
            let below = table.rows(in: NSRect(x: 0, y: view.maxY, width: 1, height: down))
            // Nearest first, the way the reader is going first.
            func span(_ from: Int, _ to: Int) -> [Int] { from < to ? Array(from..<to) : [] }
            let before = span(above.location, min(near.location, NSMaxRange(above))).reversed()
            let after = span(max(NSMaxRange(near), below.location), min(NSMaxRange(below), rows.count))
            var changed = IndexSet()
            for i in heading < 0 ? before + after : after + before where i < rows.count && lineKind(rows[i]) == nil {
                guard heights[rows[i].row.id]?.key != measureKey(rows[i]) else { continue }
                // A frame is due every few milliseconds: leave the rest for the next turn.
                if CACurrentMediaTime() - start > 0.002 {
                    idleWork = true
                    break
                }
                changed.formUnion(measure(i..<(i + 1)))
            }
            if !changed.isEmpty {
                settling = true
                keepingPlace(changing: changed) { noteHeights(changed) }
                settling = false
            }
            // The rest in a later turn, leaving room for frames between.
            if idleWork {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.008) { CFRunLoopWakeUp(CFRunLoopGetMain()) }
            }
        }

        /// Measures the SwiftUI rows in `range` that have no height for what
        /// they show now; returns those whose height is not what the table has
        /// (also rows measured before but not told to the table yet).
        private func measure(_ range: Range<Int>) -> IndexSet {
            guard let table else { return [] }
            var changed = IndexSet()
            for i in range where lineKind(rows[i]) == nil {
                let shown = rows[i]
                let key = measureKey(shown)
                var h = heights[shown.row.id]?.height
                if heights[shown.row.id]?.key != key {
                    h = measure(cell(for: shown))
                    heights[shown.row.id] = (key, h!)
                }
                if let h, abs(h - table.rect(ofRow: i).height) > 0.5 { changed.insert(i) }
            }
            return changed
        }

        /// Measures a row right away (one opening or closing), so the table
        /// has its height before it is drawn.
        private func measureNow(_ row: Int) {
            let shown = rows[row]
            guard lineKind(shown) == nil else { return }
            heights[shown.row.id] = (measureKey(shown), measure(cell(for: shown)))
        }

        private func measure(_ cell: HostedRowCell) -> CGFloat {
            let w = table?.bounds.width ?? 600
            let h = fit(cell)
            cell.contentHeight = h
            // Laid out at its width from the start, not at the zero width of a new cell.
            if cell.window == nil, cell.frame.size != NSSize(width: w, height: h) { cell.setFrameSize(NSSize(width: w, height: h)) }
            return h
        }

        /// The height of a row's content at the table's width.
        private func fit(_ cell: HostedRowCell) -> CGFloat {
            ceil(cell.host.sizeThatFits(in: CGSize(width: table?.bounds.width ?? 600, height: .greatestFiniteMagnitude)).height)
        }

        private func flushHeights() {
            guard !pending.isEmpty else { return }
            let changed = pending.filteredIndexSet { $0 < rows.count }
            pending = []
            // Rows above the view growing would push it down: keep it in place.
            keepingPlace(changing: changed) { noteHeights(changed) }
        }

        private func estimate(_ shown: Shown) -> CGFloat {
            let base = shown.top + shown.bottom
            switch shown.row {
            case .item(let item):
                switch item.kind {
                case .assistant(let text): return base + 24 + CGFloat(text.count / 90) * 22
                case .user(let text, let images): return base + 50 + CGFloat(min(text.count, 1600) / 80) * 22 + (images.isEmpty ? 0 : 160)
                case .tool: return base + 280
                case .thinking: return base + 120
                default: return base + 32
                }
            case .empty: return base + 140
            default: return base + 30
            }
        }

        // MARK: Rows

        func numberOfRows(in tableView: NSTableView) -> Int { rows.count }

        func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat {
            let shown = rows[row]
            if let mono = lineKind(shown) {
                return shown.top + shown.bottom + lineHeight(mono: mono)
            }
            // A row whose content changed keeps its last height until it is
            // measured again: a streaming row's guessed height made everything
            // above it jump by a few points on each update.
            return heights[shown.row.id]?.height ?? estimate(shown)
        }

        func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
            let shown = rows[row]
            if let item = shown.row.item { shownOpen[item.id] = isOpen(item) }
            if let line = nativeLine(shown) {
                let cell = (tableView.makeView(withIdentifier: NativeLineCell.reuse, owner: nil) as? NativeLineCell) ?? NativeLineCell()
                cell.configure(line, height: lineHeight(mono: lineKind(shown) ?? false), shown: shown, theme: environment.theme,
                               inner: inner, marks: marks) { [weak self] in
                    guard let self, let id = shown.row.item?.id else { return }
                    self.expansion.open[id] = true
                }
                return cell
            }
            let cell = cell(for: shown)
            let key = measureKey(shown)
            if heights[shown.row.id]?.key != key {
                // Rows are measured before they come into view (settleRows);
                // one the table asks for first is fixed a moment later.
                let h = measure(cell)
                heights[shown.row.id] = (key, h)
                if abs(h - tableView.rect(ofRow: row).height) > 0.5 {
                    pending.insert(row)
                    // Not from within the table's own layout.
                    DispatchQueue.main.async { [weak self] in self?.flushHeights() }
                }
            } else {
                cell.contentHeight = heights[shown.row.id]?.height
            }
            return cell
        }

        func tableViewColumnDidResize(_ notification: Notification) {
            guard let table, abs(table.bounds.width - width) > 0.5 else { return }
            width = table.bounds.width
            guard table.window != nil else { return }
            // Rows in view and near it are measured at the new width now; the
            // others keep their height until they come near.
            // (Noting every row would make the table guess heights again, see askHeights.)
            settling = true
            let area = table.rows(in: table.visibleRect.insetBy(dx: 0, dy: -Self.overscan))
            let changed = measure(area.location..<min(NSMaxRange(area), rows.count))
            settling = false
            keepingPlace(changing: changed) {
                noteHeights(changed)
                let visible = table.rows(in: table.visibleRect)
                var lines = IndexSet()
                for i in visible.location..<min(NSMaxRange(visible), rows.count) where lineKind(rows[i]) != nil { lines.insert(i) }
                if !lines.isEmpty { table.reloadData(forRowIndexes: lines, columnIndexes: [0]) }
            }
            settleRows()
        }

        private var inner: CGFloat {
            let theme = environment.theme
            let w = table?.bounds.width ?? 600
            return max(min(w, theme.readingWidth) - 2 * theme.gutter, 100)
        }

        private func isOpen(_ item: TranscriptItem) -> Bool {
            if case .tool = item.kind { return expansion.open[item.id] ?? DebugHooks.expandTools }
            return expansion.open[item.id] ?? false
        }

        /// A tool call still running shows a spinner while the session is busy.
        private func dependsOnBusy(_ row: TableRow) -> Bool {
            if case .item(let item) = row, case .tool(_, nil) = item.kind { return true }
            return false
        }

        /// Whether the row is a collapsed line (nativeLine), and if so whether
        /// its summary is monospaced, which sets its height; without building the line.
        private func lineKind(_ shown: Shown) -> Bool? {
            guard let item = shown.row.item, !isOpen(item) else { return nil }
            switch item.kind {
            case .tool(let use, _):
                let name = use.name ?? tr("Tool")
                return name == "TodoWrite" ? nil : ToolInfo.monoSummary(name)
            case .thinking:
                return false
            default:
                return nil
            }
        }

        /// Heights of collapsed lines, by whether the summary is monospaced (NativeLine.height).
        private var lineHeights: [Bool: CGFloat] = [:]

        private func lineHeight(mono: Bool) -> CGFloat {
            if let h = lineHeights[mono] { return h }
            let h = NativeLine.tool(name: mono ? "Read" : "Bash", input: .object([:]), result: nil, busy: false, cwd: nil)
                .height(theme: environment.theme)
            lineHeights[mono] = h
            return h
        }

        private func nativeLine(_ shown: Shown) -> NativeLine? {
            guard let item = shown.row.item, !isOpen(item) else { return nil }
            switch item.kind {
            case .tool(let use, let result):
                let name = use.name ?? tr("Tool")
                guard name != "TodoWrite" else { return nil }
                return .tool(name: name, input: use.input ?? .object([:]), result: result, busy: busy, cwd: cwd)
            case .thinking:
                return .thinking
            default:
                return nil
            }
        }

        private func content(_ shown: Shown) -> TableRowContent {
            let id = shown.row.id
            var images: [PlatformImage] = []
            if case .outgoing(let message, _, _) = shown.row { images = self.images[message] ?? [] }
            return TableRowContent(row: shown.row, images: images, busy: busy, cwd: cwd,
                                   width: table?.bounds.width ?? 600, inner: inner,
                                   top: shown.top, bottom: shown.bottom,
                                   search: marks.search(id), marked: marks.marked(id),
                                   expansion: RowExpansion(store: expansion, row: id), environment: environment)
        }

        private func measureKey(_ shown: Shown) -> MeasureKey {
            MeasureKey(shown: shown, width: table?.bounds.width ?? 0, busy: dependsOnBusy(shown.row) && busy,
                       query: marks.search(shown.row.id).query, open: shown.row.item.map(isOpen) ?? false)
        }

        /// The SwiftUI row showing `shown`, with its content up to date: the
        /// one it had if it is still around, else the longest unused one not in
        /// view (whose content is then built anew, see TableRowContent), or a new one.
        private func cell(for shown: Shown) -> HostedRowCell {
            let id = shown.row.id
            uses += 1
            let cell: HostedRowCell
            if let c = cells[id] {
                cell = c
            } else {
                var spare: HostedRowCell?
                if cells.count > Self.spareCells {
                    for c in cells.values where c.window == nil && (spare.map { c.lastUse < $0.lastUse } ?? true) { spare = c }
                }
                if let spare, let old = spare.rowID { cells[old] = nil }
                cell = spare ?? HostedRowCell()
                cell.rowID = id
                cell.key = nil
                cell.contentHeight = nil
                cells[id] = cell
            }
            cell.lastUse = uses
            let s = marks.search(id)
            var images: [ObjectIdentifier] = []
            if case .outgoing(let message, _, _) = shown.row { images = (self.images[message] ?? []).map(ObjectIdentifier.init) }
            let key = CellKey(shown: shown, width: table?.bounds.width ?? 600, inner: inner, busy: dependsOnBusy(shown.row) && busy,
                              cwd: cwd, query: s.query, selected: s.selected, marked: marks.marked(id), images: images,
                              environment: environmentVersion)
            if cell.key != AnyHashable(key) {
                cell.host.rootView = content(shown)
                cell.key = key
            }
            return cell
        }
    }
}

// MARK: - Benchmark probe

/// The rows in view as the table lays them out, for the rendering benchmark
/// (bench/SPEC.md). Reads only what the table has; nothing here is laid out.
extension TableTranscript.Coordinator: TranscriptProbe {
    var probeScrollView: NSScrollView? { table?.enclosingScrollView }

    func probeVisibleRows(exact: Bool) -> [ProbeRow] {
        guard let table, let clip = table.enclosingScrollView?.contentView else { return [] }
        let visible = table.rows(in: clip.bounds)
        guard visible.length > 0 else { return [] }
        // A card's header is clicked on its icon: its text takes a click as
        // the start of a selection. A line's icon is an image view that keeps
        // the click; its middle opens it.
        let icon = (table.bounds.width - inner) / 2
        var out: [ProbeRow] = []
        out.reserveCapacity(visible.length)
        for i in visible.location..<min(NSMaxRange(visible), rows.count) {
            let shown = rows[i]
            // The row as drawn; the table's own rect is ahead of it until the table lays out again.
            let frame = table.rowView(atRow: i, makeIfNecessary: false)?.frame ?? table.rect(ofRow: i)
            let view = table.view(atColumn: 0, row: i, makeIfNecessary: false)
            var row = ProbeRow(id: shown.row.id, frame: frame, contentHeight: 0, hasView: view != nil,
                               isCollapsedTool: false, toggle: nil)
            if let line = nativeLine(shown) {
                let h = lineHeight(mono: lineKind(shown) ?? false)
                row.contentHeight = shown.top + shown.bottom + h
                if case .tool = line {
                    row.isCollapsedTool = true
                    row.toggle = CGPoint(x: frame.midX, y: frame.minY + shown.top + h / 2)
                }
            } else {
                if exact {
                    if let cell = view as? HostedRowCell {
                        row.contentHeight = fit(cell)
                    } else {
                        sizer.host.rootView = content(shown)
                        row.contentHeight = fit(sizer)
                    }
                } else {
                    // Rows are measured before the table shows them (settleRows).
                    row.contentHeight = heights[shown.row.id]?.height ?? frame.height
                }
                // An opened card closes from its header (ToolCallView): 36 pt tall, its icon 10 pt in.
                if case .tool(let use, _) = shown.row.item?.kind, use.name != "TodoWrite" {
                    row.toggle = CGPoint(x: icon + 21, y: frame.minY + shown.top + 18)
                }
            }
            out.append(row)
        }
        return out
    }
}

/// Glides a mouse wheel's steps instead of jumping by them; trackpads and
/// other precise devices scroll as the system does.
final class TranscriptScrollView: NSScrollView {
    /// With the glide on, steps are this many times AppKit's.
    static let stepScale: CGFloat = 2.5
    /// The appearance setting (AppearanceStore.wheelGlide): off, a wheel step
    /// is AppKit's length, still eased rather than jumped. Read per event, so
    /// a change applies at once.
    static var wheelGlide = true
    /// Where the glide in progress ends.
    private var target: NSPoint?
    private var glide = 0
    private var monitor: Any?

    // A horizontal scroller inside a row (code block, image strip) takes the
    // wheel and drops its vertical turns. Those go to the transcript instead.
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
        guard window != nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] event in
            guard let self, event.window === self.window,
                  abs(event.scrollingDeltaY) >= abs(event.scrollingDeltaX),
                  let hit = self.window?.contentView?.hitTest(event.locationInWindow),
                  hit !== self, hit.isDescendant(of: self),
                  let inner = hit.enclosingScrollView, inner !== self,
                  (inner.documentView?.frame.height ?? 0) <= inner.contentView.bounds.height + 1 else { return event }
            self.scrollWheel(with: event)
            return nil
        }
    }

    deinit { if let monitor { NSEvent.removeMonitor(monitor) } }

    /// Whether an event is eased here: a plain mouse wheel's vertical step.
    /// AppKit jumps a whole step in one frame, which reads as a low frame rate.
    /// Trackpads and other precise devices are left to the system.
    nonisolated static func eases(precise: Bool, phased: Bool, deltaY: CGFloat) -> Bool {
        !precise && !phased && deltaY != 0
    }

    /// How far a step goes, in AppKit's steps: longer with the glide on.
    nonisolated static func stepFactor(glide: Bool) -> CGFloat { glide ? stepScale : 1 }

    /// How long a step eases: as Chromium's own wheel animation with the glide off.
    nonisolated static func stepDuration(glide: Bool) -> Double { glide ? 0.2 : 0.15 }

    override func scrollWheel(with event: NSEvent) {
        guard Self.eases(precise: event.hasPreciseScrollingDeltas,
                         phased: !event.phase.isEmpty || !event.momentumPhase.isEmpty,
                         deltaY: event.scrollingDeltaY),
              let doc = documentView else {
            stopGliding()
            return super.scrollWheel(with: event)
        }
        let clip = contentView
        // The wheel's lines (accelerated by the system) times a line height,
        // from where the glide is heading. With the glide on, AppKit's own line
        // (24 pt) is lengthened: it moved a long transcript too little per step.
        let glideOn = Self.wheelGlide
        let step = event.scrollingDeltaY * max(verticalLineScroll, 1) * Self.stepFactor(glide: glideOn)
        var to = target ?? clip.bounds.origin
        to.y += doc.isFlipped ? -step : step
        to.y = min(max(to.y, 0), max(0, doc.frame.height - clip.bounds.height))
        guard to != clip.bounds.origin else { return }
        target = to
        glide += 1
        let current = glide
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = Self.stepDuration(glide: glideOn)
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            clip.animator().setBoundsOrigin(to)
        } completionHandler: { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.glide == current else { return }
                self.target = nil
                self.reflectScrolledClipView(clip)
            }
        }
    }

    /// Ends a glide where it is, for a scroll that sets the position directly.
    func stopGliding() {
        guard target != nil else { return }
        target = nil
        glide += 1
        let clip = contentView
        let here = clip.bounds.origin
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0
            clip.animator().setBoundsOrigin(here)
        }
    }
}

final class TranscriptTableView: NSTableView {
    /// Rows are measured once the table is in a window at its width.
    var onWindow: () -> Void = {}

    // Keys go to the composer; rows aren't selected.
    override var acceptsFirstResponder: Bool { false }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil { onWindow() }
    }
}

/// A cell that knows which row it shows.
class TranscriptCell: NSTableCellView {
    var rowID: String?
}

// MARK: - SwiftUI rows

/// A transcript row hosted in SwiftUI, at the width the table gives it.
struct TableRowContent: View {
    var row: TableRow
    var images: [PlatformImage]
    var busy: Bool
    var cwd: String?
    var width: CGFloat
    var inner: CGFloat
    var top: CGFloat
    var bottom: CGFloat
    var search: SearchHighlight
    var marked: Bool
    var expansion: RowExpansion
    var environment: EnvironmentValues

    var body: some View {
        let theme = environment.theme
        rowBody(theme)
            // A cell taken over by another row, or a row whose text changed,
            // builds its views anew. Replacing a message's text in place resets
            // its text view's selection, whose accessibility notice reads the
            // cell back while it is being updated: a cycle SwiftUI reports at
            // length, freezing the app. A cell is kept for the row it shows
            // (Coordinator.cell(for:)), so a row scrolled back into view keeps
            // its views; a streaming message only appends (see identity).
            .id(identity)
            .environment(\.searchHighlight, search)
            .environment(\.rowExpansion, expansion)
            .background {
                if marked {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(theme.c.focus.opacity(0.14))
                        .padding(-6)
                }
            }
            .frame(width: inner, alignment: .leading)
            .padding(.top, top)
            .padding(.bottom, bottom)
            .frame(width: width)
            .environment(\.self, environment)
    }

    private var identity: Int {
        var h = Hasher()
        if case .partial(let p) = row {
            // A streaming message keeps its views: its text views take each
            // chunk by appending (FlowText), which leaves a selection alone.
            h.combine("partial")
            h.combine(p.messageId)
            h.combine(p.index)
            h.combine(p.type)
        } else {
            h.combine(row)
        }
        h.combine(search.query)
        h.combine(search.selected)
        return h.finalize()
    }

    @ViewBuilder
    private func rowBody(_ theme: Theme) -> some View {
        switch row {
        case .loading:
            ProgressView().controlSize(.small)
                .frame(maxWidth: .infinity)
        case .empty:
            VStack(spacing: 8) {
                Image(systemName: "bubble.left.and.bubble.right")
                    .font(.system(size: 28))
                Text(tr("No messages yet"))
            }
            .font(theme.font(.callout))
            .foregroundStyle(theme.c.textFaint)
            .frame(maxWidth: .infinity)
            .padding(.top, 60)
        case .item(let item):
            TranscriptRow(item: item, busy: busy, cwd: cwd)
                .equatable()
        case .outgoing(_, let text, let sent):
            UserMessageView(text: text, localImages: images, status: sent ? tr("Sent") : tr("Sending…"))
        case .partial(let p):
            PartialView(partial: p)
        case .activity(let text, let waiting):
            ActivityRow(text: text, waiting: waiting)
        }
    }
}

/// A SwiftUI row. The coordinator keeps one per row it shows (not the
/// table's reuse queue), so a row scrolled back into view is the same views.
final class HostedRowCell: TranscriptCell {
    let host = NSHostingController(rootView: TableRowContent(
        row: .loading, images: [], busy: false, cwd: nil, width: 0, inner: 0, top: 0, bottom: 0,
        search: SearchHighlight(), marked: false,
        expansion: RowExpansion(store: ExpansionStore(), row: ""), environment: EnvironmentValues()))
    /// What the content was last built from.
    var key: AnyHashable?
    /// The content's own height, as last measured.
    var contentHeight: CGFloat? {
        didSet { if contentHeight != oldValue { place() } }
    }
    /// When the coordinator last asked for this cell, to drop the longest unused first.
    var lastUse = 0

    init() {
        super.init(frame: .zero)
        // Sized by the coordinator alone: no constraints, no size reports while scrolling.
        host.sizingOptions = []
        host.view.translatesAutoresizingMaskIntoConstraints = true
        addSubview(host.view)
        // A row the table has at another height for a moment cuts its content
        // off or leaves space below it; it never draws over its neighbors.
        clipsToBounds = true
    }

    required init?(coder: NSCoder) { fatalError() }

    override func resizeSubviews(withOldSize oldSize: NSSize) {
        place()
    }

    /// The content at its own height, from the top of the row.
    private func place() {
        let h = contentHeight ?? bounds.height
        let frame = NSRect(x: 0, y: isFlipped ? 0 : bounds.height - h, width: bounds.width, height: h)
        if host.view.frame != frame { host.view.frame = frame }
    }
}

// MARK: - AppKit lines

/// A collapsed tool call or thinking block, drawn with AppKit.
enum NativeLine {
    case tool(name: String, input: JSONValue, result: Block?, busy: Bool, cwd: String?)
    case thinking

    /// Vertical inset of a collapsed line, as in ToolCallView.
    static let inset: CGFloat = 3

    @MainActor
    func height(theme: Theme) -> CGFloat {
        let size = theme.size(.caption)
        var fonts = [theme.nsText(size, weight: .medium)]
        if case .tool(let name, _, _, _, _) = self, ToolInfo.monoSummary(name) { fonts.append(theme.nsMono(size - 0.5)) }
        let line = fonts.map { NativeLineCell.metrics.defaultLineHeight(for: $0) }.max() ?? 14
        return ceil(max(line, size + 2)) + 2 * Self.inset
    }
}

final class NativeLineCell: TranscriptCell {
    static let reuse = NSUserInterfaceItemIdentifier("line")
    @MainActor static let metrics = NSLayoutManager()

    private let icon = NSImageView()
    private let label = NSTextField(labelWithString: "")
    private let status = NSImageView()
    private let spinner = NSProgressIndicator()
    private let chevron = NSImageView()
    private let hoverLayer = CALayer()
    private let markLayer = CALayer()
    private var line: NativeLine = .thinking
    private var top: CGFloat = 0
    private var inner: CGFloat = 0
    private var lineHeight: CGFloat = 0
    private var hover = false
    private var hoverColor = NSColor.clear
    private var hoverTextColor = NSColor.clear
    private var restingToolText: NSAttributedString?
    private var onOpen: () -> Void = {}

    init() {
        super.init(frame: .zero)
        identifier = Self.reuse
        wantsLayer = true
        layer?.addSublayer(markLayer)
        layer?.addSublayer(hoverLayer)
        markLayer.cornerRadius = 8
        markLayer.cornerCurve = .continuous
        hoverLayer.cornerRadius = 6
        label.lineBreakMode = .byTruncatingMiddle
        label.usesSingleLineMode = true
        label.maximumNumberOfLines = 1
        label.isSelectable = false
        icon.imageScaling = .scaleNone
        status.imageScaling = .scaleNone
        chevron.imageScaling = .scaleNone
        spinner.style = .spinning
        spinner.controlSize = .mini
        spinner.isDisplayedWhenStopped = false
        [icon, label, status, spinner, chevron].forEach(addSubview)
        // Follows the visible part of the line by itself: not added again each
        // time the table moves the line.
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
                                       owner: self, userInfo: nil))
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
    }

    required init?(coder: NSCoder) { fatalError() }

    /// `height` is the line's (NativeLine.height), which the coordinator keeps.
    func configure(_ line: NativeLine, height: CGFloat, shown: TableTranscript.Coordinator.Shown, theme: Theme, inner: CGFloat,
                   marks: TableMarks, onOpen: @escaping () -> Void) {
        let id = shown.row.id
        rowID = id
        self.line = line
        self.top = shown.top
        self.inner = inner
        self.onOpen = onOpen
        lineHeight = height - 2 * NativeLine.inset
        hoverColor = NSColor(theme.c.hover)
        hoverTextColor = NSColor(theme.c.textMuted)
        let size = theme.size(.caption)

        switch line {
        case .tool(let name, let input, let result, let busy, let cwd):
            symbols[0] = (NativeSymbols.image(ToolInfo.icon(name), size: size - 1), NSColor(ToolInfo.tint(name, theme)).withAlphaComponent(0.8))
            let text = NSMutableAttributedString(string: ToolInfo.title(name) + "  ", attributes: [
                .font: theme.nsText(size, weight: .medium), .foregroundColor: NSColor(theme.c.textMuted),
            ])
            // Long commands are cut in the middle anyway; laying out all of one costs more.
            var summary = ToolInfo.summary(name, input, cwd: cwd).replacingOccurrences(of: "\n", with: " ")
            if summary.count > 400 { summary = summary.prefix(200) + "…" + summary.suffix(200) }
            text.append(NSAttributedString(string: summary, attributes: [
                .font: ToolInfo.monoSummary(name) ? theme.nsMono(size - 0.5) : theme.nsText(size),
                .foregroundColor: NSColor(theme.c.textFaint),
            ]))
            text.addAttribute(.paragraphStyle, value: Self.middle, range: NSRange(location: 0, length: text.length))
            label.attributedStringValue = marks.search(id).apply(text)
            restingToolText = label.attributedStringValue
            status.isHidden = false
            spinner.stopAnimation(nil)
            if let result {
                let error = result.isError == true
                symbols[1] = (NativeSymbols.image(error ? "xmark.circle.fill" : "checkmark.circle.fill", size: size - 1),
                              error ? NSColor(theme.c.danger) : NSColor(theme.c.success).withAlphaComponent(0.85))
            } else if busy {
                status.isHidden = true
                symbols[1] = (nil, .clear)
                spinner.startAnimation(nil)
            } else {
                symbols[1] = (NativeSymbols.image("circle.dashed", size: size - 1), NSColor(theme.c.textFaint))
            }
            setAccessibilityLabel(ToolInfo.title(name) + " " + summary)
        case .thinking:
            restingToolText = nil
            symbols[0] = (NativeSymbols.image("sparkle", size: size), NSColor(theme.c.textFaint))
            label.attributedStringValue = NSAttributedString(string: tr("Thinking"), attributes: [
                .font: theme.nsText(size), .foregroundColor: NSColor(theme.c.textFaint),
            ])
            status.isHidden = true
            symbols[1] = (nil, .clear)
            spinner.stopAnimation(nil)
            setAccessibilityLabel(tr("Thinking"))
        }
        symbols[2] = (NativeSymbols.image("chevron.right", size: max(9, theme.size(.small) - 1), weight: .semibold),
                      isTool ? hoverTextColor : NSColor(theme.c.textFaint))
        applySymbols()
        markLayer.backgroundColor = marks.marked(id) ? NSColor(theme.c.focus).withAlphaComponent(0.14).cgColor : nil
        hover = false
        updateHover()
        needsLayout = true
    }

    /// Attributed text keeps its own line breaking: cut in the middle.
    private static let middle: NSParagraphStyle = {
        let p = NSMutableParagraphStyle()
        p.lineBreakMode = .byTruncatingMiddle
        return p
    }()

    /// Icon, status and chevron, with their colors.
    private var symbols: [(image: NSImage?, color: NSColor)] = Array(repeating: (nil, .clear), count: 3)

    /// Symbols as bitmaps tinted once per color, appearance and scale: an
    /// image view tinting a symbol rendered it again each time it was shown.
    private func applySymbols() {
        let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
        effectiveAppearance.performAsCurrentDrawingAppearance {
            for (view, symbol) in zip([icon, status, chevron], symbols) {
                view.image = symbol.image.map { NativeSymbols.tint($0, symbol.color, scale: scale) }
            }
        }
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        applySymbols()
    }

    private var isTool: Bool {
        if case .tool = line { return true }
        return false
    }

    /// The line itself, below the gap above it.
    private var lineRect: NSRect {
        let h = lineHeight + 2 * NativeLine.inset
        return NSRect(x: (bounds.width - inner) / 2, y: isFlipped ? top : bounds.height - top - h, width: inner, height: h)
    }

    override func layout() {
        super.layout()
        let rect = lineRect
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        hoverLayer.frame = rect
        markLayer.frame = rect.insetBy(dx: -6, dy: -6)
        CATransaction.commit()

        func place(_ view: NSView, x: CGFloat, size: NSSize) {
            view.frame = NSRect(x: x, y: rect.midY - size.height / 2, width: size.width, height: size.height)
        }
        var x = rect.minX + 6
        let iconSize = icon.image?.size ?? .zero
        place(icon, x: x + (14 - iconSize.width) / 2, size: iconSize)
        x += 14 + 6
        let chevronSize = chevron.image?.size ?? .zero
        let labelSize = label.intrinsicContentSize
        if isTool {
            // [icon] title summary … [status] [chevron], as the SwiftUI line.
            var right = rect.maxX - 6
            place(chevron, x: right - chevronSize.width, size: chevronSize)
            right -= chevronSize.width + 6
            let statusSize = status.image?.size ?? NSSize(width: 12, height: 12)
            place(status, x: right - statusSize.width, size: statusSize)
            place(spinner, x: right - 12, size: NSSize(width: 12, height: 12))
            right -= max(statusSize.width, 12) + 10
            place(label, x: x, size: NSSize(width: max(0, min(labelSize.width, right - x)), height: labelSize.height))
        } else {
            place(label, x: x, size: labelSize)
            place(chevron, x: label.frame.maxX + 6, size: chevronSize)
        }
    }

    // MARK: Pointer

    // The parts are drawn, not controls: a click anywhere is the line's (an
    // image view kept a click on the icon to itself).
    override func hitTest(_ point: NSPoint) -> NSView? {
        frame.contains(point) ? self : nil
    }

    override func mouseEntered(with event: NSEvent) {
        hover = true
        if let restingToolText {
            let text = NSMutableAttributedString(attributedString: restingToolText)
            let range = NSRange(location: 0, length: text.length)
            restingToolText.enumerateAttribute(.backgroundColor, in: range) { background, run, _ in
                if background == nil { text.addAttribute(.foregroundColor, value: hoverTextColor, range: run) }
            }
            label.attributedStringValue = text
        }
        updateHover()
    }

    override func mouseExited(with event: NSEvent) {
        hover = false
        if let restingToolText { label.attributedStringValue = restingToolText }
        updateHover()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applySymbols()
        updateHover()
    }

    private func updateHover() {
        // Tool lines show their chevron and a highlight on hover; thinking always shows its chevron.
        chevron.isHidden = isTool && !hover
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        // Layer colors are static once converted to CGColor. Pointer events do
        // not run in the view's drawing appearance.
        effectiveAppearance.performAsCurrentDrawingAppearance {
            hoverLayer.backgroundColor = isTool && hover ? hoverColor.cgColor.copy(alpha: 0.6) : nil
        }
        CATransaction.commit()
    }

    // A click in a window in the background opens the line too.
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {}

    override func mouseUp(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        let rect = lineRect
        let hit = isTool ? rect.contains(p) : (p.y >= rect.minY && p.y <= rect.maxY && p.x <= chevron.frame.maxX + 6)
        if hit { onOpen() }
    }

    override func accessibilityPerformPress() -> Bool {
        onOpen()
        return true
    }
}
#endif
