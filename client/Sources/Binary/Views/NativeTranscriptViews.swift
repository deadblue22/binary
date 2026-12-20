#if os(macOS)
import AppKit

// Views of NativeTranscript. A row is one view without a backing store of its
// own: its layout (shapes, labels and the glyphs TextKit laid out off the main
// thread) shows as tiles drawn off the main thread (NativeTranscriptRaster).
// Only what must be a view is one: scrolling parts (wide code, tall output),
// spinners, and a text view put over a text where it is clicked, for selection.

/// Shows a layout's shapes and text as tiles drawn off the main thread (see
/// NativeRaster); a click on text turns it into a text view.
class NativeBoxView: NSView, NativeTileClient, NSViewToolTipOwner {
    private(set) var ops: [NativeOp] = []
    private(set) var texts: [NativeTextBox] = []
    private(set) var hits: [NativeHit] = []
    /// Where the layout's content starts in the view.
    private(set) var origin: CGPoint = .zero
    var onHit: (NativeHit.Action) -> Void = { _ in }
    /// Called before a text view takes one of the texts (they may be changing on another thread).
    var beforeLive: () -> Void = {}
    /// Called when a text view comes over a text (it may take the selection).
    var onLive: () -> Void = {}
    var linkRouter: NSTextViewDelegate?
    weak var raster: NativeRaster?
    /// Names what the content shows (0: nothing); tiles are cached by it.
    private(set) var source = 0
    private(set) var contentSize: CGSize = .zero
    private(set) var grid = NativeTileGrid(.zero)
    /// Where the view's origin is in the document (for the pixel grid); rows are the document's subviews.
    var placeInDocument: CGPoint?
    /// Strips of this height: short for content that changes often (streaming), so a change redraws little.
    private var strip = NativeTileGrid.tall
    /// Tiles in view may arrive a frame late; until then the last ones stay (a streaming message).
    var lagging = false
    private var hovers = false
    private var hitHovers = false
    /// Text views put over texts that were clicked, by text index.
    private var live: [Int: NSTextView] = [:]
    /// Nonzero while there are text views: tiles leave their texts out.
    private var liveToken = 0
    private var pressed: NativeHit?
    /// Below the subviews' layers: the tiles, in content coordinates.
    private let host = CALayer()
    private var tiles: [Int: (layer: CALayer, key: NativeTileKey?)] = [:]
    /// The parts of the view last asked to be shown and to be in view (view coordinates).
    private var want: CGRect = .null
    private var visible: CGRect = .null
    private static let still: [String: CAAction] = [
        "contents": NSNull(), "bounds": NSNull(), "position": NSNull(), "hidden": NSNull(), "frame": NSNull(),
        "sublayers": NSNull(), "onOrderIn": NSNull(), "onOrderOut": NSNull(),
    ]
    /// The pointer is over the view (rows that draw a hover state).
    var hover = false {
        didSet { if hover != oldValue, hovers { refreshTiles() } }
    }
    /// The hit under the pointer (-1: none), for hits drawn differently under it (buttons).
    var hoverHit = -1 {
        didSet { if hoverHit != oldValue, hitHovers { refreshTiles() } }
    }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layerContentsRedrawPolicy = .never
        host.anchorPoint = .zero
        host.zPosition = -1
        host.actions = Self.still
        layer?.addSublayer(host)
    }

    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }
    override var isOpaque: Bool { false }
    override var wantsUpdateLayer: Bool { true }
    override func updateLayer() {}

    func show(ops: [NativeOp], texts: [NativeTextBox], hits: [NativeHit], origin: CGPoint, source: Int, size: CGSize,
              strip: CGFloat = NativeTileGrid.tall) {
        dropLive()
        self.ops = ops
        self.texts = texts
        self.hits = hits
        lagging = false
        setContent(source: source, size: size, origin: origin, strip: strip)
    }

    /// The same texts, grown (streaming): their text views stay.
    func showKeepingLive(ops: [NativeOp], texts: [NativeTextBox], hits: [NativeHit], origin: CGPoint, source: Int, size: CGSize,
                         strip: CGFloat = NativeTileGrid.tall) {
        self.ops = ops
        self.texts = texts
        self.hits = hits
        lagging = true
        setContent(source: source, size: size, origin: origin, strip: strip)
        for (i, tv) in live where i < texts.count {
            tv.frame = texts[i].frame.offsetBy(dx: origin.x, dy: origin.y)
        }
    }

    private func setContent(source: Int, size: CGSize, origin: CGPoint, strip: CGFloat) {
        axChildren = nil
        self.source = source
        self.origin = origin
        hovers = ops.contains { if case .hover = $0 { return true } else { return false } }
        hitHovers = ops.contains { if case .hoverHit = $0 { return true } else { return false } }
        updateToolTips()
        if size != contentSize || strip != self.strip {
            contentSize = size
            self.strip = strip
            grid = NativeTileGrid(size, phase: grid.phase, strip: strip)
        }
        // Plain layers animate their changes unless told not to: theirs are off (`still`), so no transaction is needed.
        host.frame = CGRect(origin: origin, size: grid.size)
    }

    /// Shows nothing until shown again.
    func clearContent() {
        dropLive()
        source = 0
        ops = []
        texts = []
        hits = []
        want = .null
        visible = .null
        for (_, t) in tiles { t.layer.removeFromSuperlayer() }
        tiles.removeAll()
    }

    var hasLiveText: Bool { !live.isEmpty }

    /// A text view here has a selection or the keyboard: the row must not be recycled while it does.
    var holdsSelection: Bool {
        live.values.contains { $0.selectedRange().length > 0 || window?.firstResponder === $0 }
    }

    private var picture: NativePicture {
        NativePicture(ops: ops, texts: texts, hover: hover, hoverHit: hoverHit, skip: Set(live.keys))
    }

    private func key(_ i: Int) -> NativeTileKey? {
        guard let raster, source != 0 else { return nil }
        return NativeTileKey(source: source, tile: i, hover: hovers && hover, hit: hitHovers ? hoverHit : -1, live: liveToken,
                             look: raster.look.id, phase: grid.phaseKey(scale: raster.look.scale))
    }

    /// Shows the tiles that meet `want`; those that meet `visible` are drawn
    /// now if they aren't drawn yet, the others off the main thread (view coordinates).
    func refreshTiles(want: CGRect, visible: CGRect) {
        self.want = want
        self.visible = visible
        refreshTiles()
    }

    func refreshTiles() {
        guard let raster, source != 0, !grid.isEmpty else {
            for (_, t) in tiles { t.layer.removeFromSuperlayer() }
            tiles.removeAll()
            return
        }
        let base = placeInDocument ?? frame.origin
        let phase = NativeTileGrid.phase(CGPoint(x: base.x + origin.x, y: base.y + origin.y), scale: raster.look.scale)
        if phase != grid.phase { grid = NativeTileGrid(contentSize, phase: phase, strip: strip) }
        let shift = CGPoint(x: -origin.x, y: -origin.y)
        let wanted = grid.tiles(in: want.offsetBy(dx: shift.x, dy: shift.y))
        let seen = visible.isNull ? CGRect.null : visible.offsetBy(dx: shift.x, dy: shift.y)
        if tiles.count > wanted.count || tiles.keys.contains(where: { !wanted.contains($0) }) {
            for (i, t) in tiles where !wanted.contains(i) {
                t.layer.removeFromSuperlayer()
                tiles[i] = nil
            }
        }
        var p: NativePicture?
        for i in wanted {
            guard let key = key(i) else { continue }
            if tiles[i]?.key == key { continue }
            let rect = grid.rect(i)
            var surface = raster.cached(key)
            // In view and not drawn: drawn now (with the others of this pass, see NativeRaster.batch).
            var now = false
            if surface == nil, rect.intersects(seen), !lagging {
                if p == nil { p = picture }
                now = true
                surface = raster.drawNow(key, p!, rect: rect, for: self)
            }
            let layer = tiles[i]?.layer ?? makeTile()
            if layer.frame != rect { layer.frame = rect }
            if let surface {
                layer.contents = surface
                tiles[i] = (layer, key)
            } else {
                if p == nil { p = picture }
                if !now { raster.request(key, p!, rect: rect, for: self) }
                // A tile of other content would show the wrong thing; one of this content (hover), or of
                // the last version of a streaming message, can stay until then.
                let keep = lagging || tiles[i]?.key?.source == source
                if !keep { layer.contents = nil }
                tiles[i] = (layer, keep ? tiles[i]?.key : nil)
            }
        }
    }

    private func makeTile() -> CALayer {
        let l = CALayer()
        l.anchorPoint = .zero
        l.actions = Self.still
        l.contentsScale = raster?.look.scale ?? 2
        host.addSublayer(l)
        return l
    }

    func tileArrived(_ key: NativeTileKey, _ surface: IOSurface) {
        guard key.source == source, let t = tiles[key.tile], t.key != key, self.key(key.tile) == key else { return }
        t.layer.contents = surface
        tiles[key.tile] = (t.layer, key)
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        for (_, t) in tiles { t.layer.contentsScale = window?.backingScaleFactor ?? 2 }
    }

    func dropLive() {
        guard !live.isEmpty else { return }
        for (i, tv) in live {
            tv.removeFromSuperview()
            if i < texts.count, texts[i].container.textView === tv {
                texts[i].container.textView = nil
                texts[i].deactivateLinks()
            }
            if i < texts.count { texts[i].setLive(false) }
        }
        live.removeAll()
        axChildren = nil
        liveToken = 0
        refreshTiles()
    }

    /// Draws everything synchronously (for cacheDisplay; the screen shows the tiles).
    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current else { return }
        ctx.saveGraphicsState()
        let shift = NSAffineTransform()
        shift.translateX(by: origin.x, yBy: origin.y)
        shift.concat()
        NativePainter.paint(picture, dirty: dirtyRect.offsetBy(dx: -origin.x, dy: -origin.y), scale: window?.backingScaleFactor ?? 2)
        ctx.restoreGraphicsState()
    }

    // MARK: Pointer

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    /// A link pressed and not yet released: the text it is in and the link.
    private var pressedLink: (text: Int, link: Any)?

    private func local(_ event: NSEvent) -> CGPoint {
        let p = convert(event.locationInWindow, from: nil)
        return CGPoint(x: p.x - origin.x, y: p.y - origin.y)
    }

    /// The hit at a point of the content: buttons over text before the text itself.
    func hitIndex(at local: CGPoint) -> Int? {
        hits.firstIndex { $0.rect.contains(local) && !$0.overText }
    }

    override func mouseDown(with event: NSEvent) {
        let local = local(event)
        if let i = hitIndex(at: local) {
            pressed = hits[i]
            return
        }
        if let i = texts.firstIndex(where: { $0.frame.contains(local) }) {
            // A link opens on the first click, without turning the text into a text view first.
            if live[i] == nil, let link = texts[i].link(at: local) {
                pressedLink = (i, link)
                return
            }
            let tv = live[i] ?? makeLive(i)
            if window?.firstResponder !== tv { window?.makeFirstResponder(tv) }
            // Tracks the press until the button is released.
            tv.mouseDown(with: event)
            // A click that selected nothing on a text that is also a button (a long system line): the button's.
            if let hit = hits.first(where: { $0.overText && $0.rect.contains(local) }), tv.selectedRange().length == 0 {
                onHit(hit.action)
            }
            return
        }
        super.mouseDown(with: event)
    }

    // A text's context menu (Copy, Look Up, …) is its text view's, as in a text view.
    override func rightMouseDown(with event: NSEvent) {
        let local = local(event)
        guard hitIndex(at: local) == nil, let i = texts.firstIndex(where: { $0.frame.contains(local) }) else {
            return super.rightMouseDown(with: event)
        }
        let tv = live[i] ?? makeLive(i)
        tv.rightMouseDown(with: event)
    }

    override func mouseUp(with event: NSEvent) {
        defer {
            pressed = nil
            pressedLink = nil
        }
        let local = local(event)
        if let pressedLink {
            if pressedLink.text < texts.count, let link = texts[pressedLink.text].link(at: local) {
                Self.open(link, router: linkRouter)
            }
            return
        }
        guard let pressed else { return super.mouseUp(with: event) }
        if pressed.rect.contains(local) {
            onHit(pressed.action)
            if !pressed.feedback.isEmpty { showFeedback(pressed) }
        }
    }

    /// Opens a link as a text view would: files in Binary's preview, the rest in the browser (FlowText.LinkRouter).
    static func open(_ link: Any, router: NSTextViewDelegate?) {
        guard let url = (link as? URL) ?? (link as? String).flatMap({ URL(string: $0) }) else { return }
        if let handler = (router as? FlowText.LinkRouter)?.handler {
            handler.open(url)
        } else {
            NSWorkspace.shared.open(url)
        }
    }

    /// The cursor over this view's content at `point` (in this view).
    func cursor(at point: CGPoint) -> NSCursor {
        let local = CGPoint(x: point.x - origin.x, y: point.y - origin.y)
        if hitIndex(at: local) != nil { return .arrow }
        if let i = texts.firstIndex(where: { $0.frame.contains(local) }) {
            return texts[i].link(at: local) != nil ? .pointingHand : .iBeam
        }
        return .arrow
    }

    // MARK: Feedback and tooltips

    private var feedbackLayer: CALayer?
    private var feedbackWork: DispatchWorkItem?

    /// Shows a hit's feedback ("Copied") over it for a moment.
    private func showFeedback(_ hit: NativeHit) {
        feedbackWork?.cancel()
        feedbackLayer?.removeFromSuperlayer()
        guard let raster else { return }
        let look = raster.look
        let rect = hit.rect.offsetBy(dx: origin.x, dy: origin.y)
        let picture = NativePicture(ops: hit.feedback.map { $0 }, texts: [])
        // Its ops may reach a little past the hit (a wider "Copied"): drawn with room on the left.
        let area = CGRect(x: -40, y: 0, width: hit.rect.width + 40, height: hit.rect.height)
        guard let drawn = NativePainter.render(picture, rect: area, look: look) else { return }
        let l = CALayer()
        l.actions = Self.still
        l.contentsScale = look.scale
        l.contents = drawn.surface
        l.frame = CGRect(x: rect.minX - 40, y: rect.minY, width: area.width, height: area.height)
        layer?.addSublayer(l)
        feedbackLayer = l
        let work = DispatchWorkItem { [weak self, weak l] in
            l?.removeFromSuperlayer()
            if self?.feedbackLayer === l { self?.feedbackLayer = nil }
        }
        feedbackWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: work)
    }

    private var hasToolTips = false

    private func updateToolTips() {
        let any = hits.contains { $0.tooltip != nil }
        guard any || hasToolTips else { return }
        removeAllToolTips()
        hasToolTips = any
        for hit in hits where hit.tooltip != nil {
            addToolTip(hit.rect.offsetBy(dx: origin.x, dy: origin.y), owner: self, userData: nil)
        }
    }

    // MARK: Accessibility

    /// The row's parts for VoiceOver: its texts (or the text views over them), its labels, its buttons.
    private var axChildren: [Any]?

    override func isAccessibilityElement() -> Bool { false }

    override func accessibilityChildren() -> [Any]? {
        if let axChildren { return Self.inOrder(axChildren + extraAccessibilityChildren()) }
        var items: [(y: CGFloat, x: CGFloat, element: Any)] = []
        func add(_ rect: CGRect, _ element: Any) { items.append((rect.minY, rect.minX, element)) }
        for (i, box) in texts.enumerated() {
            let rect = box.frame.offsetBy(dx: origin.x, dy: origin.y)
            if let tv = live[i] { add(rect, tv); continue }
            let text = NativeAXElement(view: self, rect: rect, role: .staticText, label: nil, value: box.string)
            // Its links, each a link VoiceOver can follow.
            text.setAccessibilityChildren(box.links().map { link in
                let e = NativeAXButton(view: self, rect: link.rect.offsetBy(dx: origin.x, dy: origin.y), role: .link, label: link.title, value: nil)
                e.setAccessibilityParent(text)
                e.press = { [weak self] in NativeBoxView.open(link.target, router: self?.linkRouter) }
                return e
            })
            add(rect, text)
        }
        func labels(_ op: NativeOp, resting: Bool) {
            switch op {
            case .label(let text, let r) where resting && !text.string.trimmingCharacters(in: .whitespaces).isEmpty:
                let rect = r.offsetBy(dx: origin.x, dy: origin.y)
                // Labels on a button are its title.
                guard !hits.contains(where: { !$0.overText && $0.rect.offsetBy(dx: origin.x, dy: origin.y).contains(CGPoint(x: rect.midX, y: rect.midY)) })
                else { return }
                add(rect, NativeAXElement(view: self, rect: rect, role: .staticText, label: nil, value: text.string))
            case .hover(let on, let inner): labels(inner, resting: resting && !on)
            case .hoverHit(_, let on, let inner): labels(inner, resting: resting && !on)
            default: break
            }
        }
        for op in ops { labels(op, resting: true) }
        for hit in hits where !hit.overText {
            let rect = hit.rect.offsetBy(dx: origin.x, dy: origin.y)
            let button = NativeAXButton(view: self, rect: rect, role: .button, label: hit.label ?? Self.name(hit.action), value: nil)
            button.press = { [weak self] in self?.onHit(hit.action) }
            if case .setOpen(let open) = hit.action { button.expanded = !open }
            add(rect, button)
        }
        axChildren = items.map(\.element)
        return Self.inOrder(items.map(\.element) + extraAccessibilityChildren())
    }

    /// Top to bottom, then left to right, as they are on screen.
    private static func inOrder(_ elements: [Any]) -> [Any] {
        let framed = elements.map { e -> (CGRect, Any) in
            let f = (e as? NSView).map { NSAccessibility.screenRect(fromView: $0, rect: $0.bounds) } ?? (e as? NSAccessibilityElement)?.accessibilityFrame() ?? .zero
            return (f, e)
        }
        // Screen coordinates go up.
        return framed.sorted { abs($0.0.maxY - $1.0.maxY) > 2 ? $0.0.maxY > $1.0.maxY : $0.0.minX < $1.0.minX }.map(\.1)
    }

    /// Views of the row VoiceOver reads besides its own parts (scrolling boxes, images).
    func extraAccessibilityChildren() -> [Any] {
        subviews.filter { !$0.isHidden && !($0 is NSTextView) && !($0 is NSProgressIndicator) }.flatMap { v -> [Any] in
            // A scrolling box's texts are the row's.
            (v as? NativeScrollBox)?.content.accessibilityChildren() ?? (v as? NativeImageStrip)?.accessibilityChildren() ?? [v]
        }
    }

    private static func name(_ action: NativeHit.Action) -> String {
        switch action {
        case .setOpen(let open): return open ? tr("Show all") : tr("Collapse")
        case .copy: return tr("Copy")
        }
    }

    func view(_ view: NSView, stringForToolTip tag: NSView.ToolTipTag, point: NSPoint, userData data: UnsafeMutableRawPointer?) -> String {
        let local = CGPoint(x: point.x - origin.x, y: point.y - origin.y)
        return hits.first { $0.rect.contains(local) && $0.tooltip != nil }?.tooltip ?? ""
    }

    /// A text view on the text's own storage and layout, over where it is drawn.
    private func makeLive(_ i: Int) -> NSTextView {
        beforeLive()
        let box = texts[i]
        if let old = box.container.textView { old.removeFromSuperview() }
        // Waits for a drawing of the text in progress; tiles leave it out from now on.
        box.setLive(true)
        box.activateLinks()
        let tv = NativeTextView(frame: box.frame.offsetBy(dx: origin.x, dy: origin.y), textContainer: box.container)
        tv.isEditable = false
        tv.isSelectable = true
        tv.drawsBackground = false
        tv.textContainerInset = .zero
        tv.isVerticallyResizable = false
        tv.isHorizontallyResizable = false
        tv.linkTextAttributes = [.foregroundColor: box.linkColor ?? NSColor.linkColor, .cursor: NSCursor.pointingHand]
        tv.delegate = linkRouter
        addSubview(tv)
        live[i] = tv
        axChildren = nil
        liveToken = NativeSerial.next()
        onLive()
        refreshTiles()
        return tv
    }
}

/// A part of a drawn row for accessibility: a text, a label or a button, where it is drawn.
class NativeAXElement: NSAccessibilityElement {
    private weak var view: NSView?
    private let rect: CGRect

    init(view: NSView, rect: CGRect, role: NSAccessibility.Role, label: String?, value: String?) {
        self.view = view
        self.rect = rect
        super.init()
        setAccessibilityRole(role)
        setAccessibilityParent(view)
        if let label { setAccessibilityLabel(label) }
        if let value { setAccessibilityValue(value) }
    }

    override func accessibilityFrame() -> NSRect {
        guard let view, view.window != nil else { return .zero }
        return NSAccessibility.screenRect(fromView: view, rect: rect)
    }
}

/// A button or link of a drawn row.
final class NativeAXButton: NativeAXElement {
    var press: (() -> Void)?
    /// A disclosure: whether what it opens is open.
    var expanded: Bool?

    override func accessibilityPerformPress() -> Bool {
        guard let press else { return false }
        press()
        return true
    }

    override func isAccessibilityExpanded() -> Bool { expanded ?? false }
}

/// A row without a view (out of view): VoiceOver can reach it, and the transcript scrolls to it when it does.
final class NativeAXRowProxy: NSAccessibilityElement {
    private weak var doc: NSView?
    let rect: CGRect
    private let reveal: () -> Void

    init(doc: NSView, rect: CGRect, text: String, reveal: @escaping () -> Void) {
        self.doc = doc
        self.rect = rect
        self.reveal = reveal
        super.init()
        setAccessibilityRole(.group)
        setAccessibilityParent(doc)
        setAccessibilityLabel(text)
    }

    override func accessibilityFrame() -> NSRect {
        guard let doc, doc.window != nil else { return .zero }
        return NSAccessibility.screenRect(fromView: doc, rect: rect)
    }

    override func setAccessibilityFocused(_ focused: Bool) {
        super.setAccessibilityFocused(focused)
        if focused { reveal() }
    }

    override func accessibilityPerformAction(_ action: NSAccessibility.Action) {
        if action.rawValue == "AXScrollToVisible" { reveal() } else { super.accessibilityPerformAction(action) }
    }
}

/// A text view put over a drawn text. The transcript scrolls when the wheel is over it.
final class NativeTextView: NSTextView {
    override func scrollWheel(with event: NSEvent) { nextResponder?.scrollWheel(with: event) }
}

/// A part of a row that scrolls on its own: a clipped view that moves its
/// content on wheel and trackpad events, with an overlay scroller and the
/// system's rubber band at its ends. Not an NSScrollView: AppKit checks
/// every scroll view in the window on each step of the transcript's
/// scrolling (for the titlebar separator), so each one costs on every frame.
final class NativeScrollBox: NSView {
    let content = NativeBoxView()
    private var vertical = false
    /// Where the content is scrolled to; past the ends while rubber-banding.
    private var offset: CGFloat = 0
    private let scroller = NativeBoxScroller(frame: .zero)
    private var fade: DispatchWorkItem?
    /// Who takes the trackpad gesture in progress: decided by its first move.
    private enum Latch { case undecided, box, transcript, spent }
    private var latch = Latch.undecided
    /// The gesture's movement past an end, before the rubber band's resistance.
    private var stretch: CGFloat = 0
    /// The start of a gesture not decided yet: the transcript gets it first if the gesture is its.
    private var began: NSEvent?

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.masksToBounds = true
        addSubview(content)
        scroller.alphaValue = 0
        scroller.onMove = { [weak self] value, page in self?.scrollerMoved(value, page: page) }
        scroller.onHover = { [weak self] in self?.flashScroller() }
        addSubview(scroller)
    }

    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    override func isAccessibilityElement() -> Bool { false }

    override func accessibilityChildren() -> [Any]? { content.accessibilityChildren() }

    func show(_ s: NativeScroller, linkRouter: NSTextViewDelegate?, raster: NativeRaster?) {
        let reshown = vertical != s.vertical || frame.size != s.frame.size || content.frame.size != s.contentSize
        vertical = s.vertical
        frame = s.frame
        content.linkRouter = linkRouter
        content.raster = raster
        if content.source != s.text.serial || content.texts.first !== s.text {
            content.show(ops: [.text(0)], texts: [s.text], hits: [], origin: .zero, source: s.text.serial, size: s.contentSize)
        }
        if reshown {
            offset = 0
            stretch = 0
            latch = .undecided
            content.layer?.removeAllAnimations()
            content.frame = CGRect(origin: .zero, size: s.contentSize)
            scroller.alphaValue = 0
        } else {
            offset = min(max(offset, 0), range)
            place()
        }
        let width: CGFloat = 15
        scroller.vertical = vertical
        scroller.frame = vertical ? CGRect(x: bounds.width - width, y: 0, width: width, height: bounds.height)
            : CGRect(x: 0, y: bounds.height - width, width: bounds.width, height: width)
        updateScroller()
    }

    /// The part of the content in the box (content coordinates), within the content.
    private var shownPart: CGRect {
        let o = min(max(offset, 0), range)
        return CGRect(origin: vertical ? CGPoint(x: 0, y: o) : CGPoint(x: o, y: 0), size: bounds.size)
    }

    /// Shows the content's tiles for the part of the row asked for (`want`, `visible` in the box's superview).
    func refreshTiles(want: CGRect, visible: CGRect) {
        let w = shownPart
        let toContent = { (r: CGRect) -> CGRect in
            r.isNull ? .null : r.offsetBy(dx: -self.frame.minX + w.minX, dy: -self.frame.minY + w.minY).intersection(w)
        }
        let page = vertical ? CGSize(width: 0, height: bounds.height) : CGSize(width: bounds.width, height: 0)
        let wanted = toContent(want)
        if let row = superview {
            content.placeInDocument = CGPoint(x: row.frame.minX + frame.minX + content.frame.minX, y: row.frame.minY + frame.minY + content.frame.minY)
        }
        content.refreshTiles(want: wanted.isNull ? .null : wanted.insetBy(dx: -page.width, dy: -page.height), visible: toContent(visible))
    }

    private var range: CGFloat {
        vertical ? max(0, content.frame.height - bounds.height) : max(0, content.frame.width - bounds.width)
    }

    private var length: CGFloat { vertical ? bounds.height : bounds.width }

    /// Moves the content to `offset` and draws the tiles that came into view.
    private func place() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        content.frame.origin = vertical ? CGPoint(x: 0, y: -offset) : CGPoint(x: -offset, y: 0)
        CATransaction.commit()
        content.refreshTiles(want: shownPart.insetBy(dx: vertical ? 0 : -bounds.width, dy: vertical ? -bounds.height : 0), visible: shownPart)
        updateScroller()
    }

    private func updateScroller() {
        let total = vertical ? content.frame.height : content.frame.width
        let over = offset < 0 ? -offset : max(0, offset - range)
        scroller.set(proportion: max(0, min(1, (length - over) / max(total, 1))),
                     value: range > 0 ? (offset < 0 ? 0 : offset > range ? 1 : offset / range) : 0)
    }

    /// The overlay scroller shows while scrolling and fades a moment after, as a scroll view's does.
    private func flashScroller() {
        fade?.cancel()
        scroller.alphaValue = 1
        let work = DispatchWorkItem { [weak self] in
            guard let self, !self.scroller.tracking else { return }
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.3
                self.scroller.animator().alphaValue = 0
            }
        }
        fade = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.9, execute: work)
    }

    private func scrollerMoved(_ value: CGFloat, page: Int) {
        switch page {
        case -1: offset = max(0, offset - length)
        case 1: offset = min(range, offset + length)
        default: offset = value * range
        }
        stretch = 0
        content.layer?.removeAllAnimations()
        place()
        flashScroller()
    }

    /// How far content dragged `x` past an end shows: less and less (AppKit's rubber band).
    static func rubberBand(_ x: CGFloat, dimension: CGFloat) -> CGFloat {
        guard dimension > 0 else { return 0 }
        let k: CGFloat = 0.55
        return (1 - 1 / (abs(x) * k / dimension + 1)) * dimension * (x < 0 ? -1 : 1)
    }

    override func scrollWheel(with event: NSEvent) {
        let along = vertical ? event.scrollingDeltaY : event.scrollingDeltaX
        let across = vertical ? event.scrollingDeltaX : event.scrollingDeltaY
        let gesture = event.hasPreciseScrollingDeltas && !(event.phase.isEmpty && event.momentumPhase.isEmpty)
        guard gesture else {
            // A mouse wheel: line by line, stopping at the ends; past them, and across, the transcript scrolls.
            let next = min(max(offset - along * 24, 0), range)
            guard abs(along) >= abs(across), next != offset else { return nextResponder?.scrollWheel(with: event) ?? () }
            offset = next
            place()
            flashScroller()
            return
        }
        if event.phase.contains(.began) || event.phase.contains(.mayBegin) {
            latch = .undecided
            stretch = 0
            began = event
            content.layer?.removeAllAnimations()
        }
        if latch == .undecided {
            guard along != 0 || across != 0 else {
                if began !== event { nextResponder?.scrollWheel(with: event) }
                return
            }
            // A gesture that starts across the box, or toward an end it is at, is the transcript's.
            let canMove = along < 0 ? offset < range : offset > 0
            latch = abs(along) >= abs(across) && canMove && range > 0 ? .box : .transcript
            if latch == .transcript, let began, began !== event { nextResponder?.scrollWheel(with: began) }
            began = nil
        }
        let ended = event.momentumPhase.contains(.ended) || event.momentumPhase.contains(.cancelled)
            || ((event.phase.contains(.ended) || event.phase.contains(.cancelled)) && event.momentumPhase.isEmpty)
        guard latch == .box else {
            // The rest of a gesture that bounced back is dropped, not handed to the transcript.
            if latch == .transcript { nextResponder?.scrollWheel(with: event) }
            if ended { latch = .undecided }
            return
        }
        // Inside the ends the content follows; past them it resists.
        let raw = (offset < 0 ? stretch : offset > range ? range + stretch : offset) - along
        if raw < 0 {
            stretch = raw
            offset = Self.rubberBand(raw, dimension: length)
        } else if raw > range {
            stretch = raw - range
            offset = range + Self.rubberBand(raw - range, dimension: length)
        } else {
            stretch = 0
            offset = raw
        }
        place()
        flashScroller()
        if ended { latch = .undecided }
        // Momentum past an end turns back at once, as a scroll view's does.
        if ended || (!event.momentumPhase.isEmpty && (offset < 0 || offset > range)) { settle() }
    }

    /// Springs back from past an end.
    private func settle() {
        guard offset < 0 || offset > range, let layer = content.layer else { return }
        let from = layer.position
        offset = min(max(offset, 0), range)
        stretch = 0
        if latch == .box { latch = .spent }
        place()
        let back = CASpringAnimation(keyPath: "position")
        back.fromValue = NSValue(point: from)
        back.toValue = NSValue(point: layer.position)
        back.damping = 30
        back.stiffness = 300
        back.mass = 1
        back.duration = back.settlingDuration
        layer.add(back, forKey: "bounce")
    }
}

/// The overlay scroller of a NativeScrollBox, drawn as macOS draws one: a thin knob that
/// widens under the pointer. Dragging the knob scrolls; a click beside it pages.
final class NativeBoxScroller: NSView {
    var vertical = true
    var onMove: (_ value: CGFloat, _ page: Int) -> Void = { _, _ in }
    var onHover: () -> Void = {}
    private(set) var tracking = false
    private var proportion: CGFloat = 1
    private var value: CGFloat = 0
    private var hovered = false
    private let knob = CALayer()

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        knob.actions = ["position": NSNull(), "bounds": NSNull(), "frame": NSNull()]
        layer?.addSublayer(knob)
    }

    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    func set(proportion: CGFloat, value: CGFloat) {
        self.proportion = proportion
        self.value = value
        needsLayout = true
        layoutKnob()
    }

    private var knobRect: CGRect {
        let length = vertical ? bounds.height : bounds.width
        let size = max(18, length * proportion) - 4
        let pos = 2 + (length - 4 - size) * value
        let thick: CGFloat = hovered || tracking ? 9 : 6
        return vertical ? CGRect(x: bounds.width - thick - 3, y: pos, width: thick, height: size)
            : CGRect(x: pos, y: bounds.height - thick - 3, width: size, height: thick)
    }

    private func layoutKnob() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let r = knobRect
        knob.frame = r
        knob.cornerRadius = min(r.width, r.height) / 2
        effectiveAppearance.performAsCurrentDrawingAppearance {
            knob.backgroundColor = NSColor.labelColor.withAlphaComponent(0.45).cgColor
        }
        CATransaction.commit()
    }

    override func layout() {
        super.layout()
        layoutKnob()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        layoutKnob()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self, userInfo: nil))
    }

    override func mouseEntered(with event: NSEvent) {
        hovered = true
        layoutKnob()
        onHover()
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
        layoutKnob()
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        let r = knobRect.insetBy(dx: -3, dy: -3)
        guard r.contains(p) else {
            // Beside the knob: a page toward the click.
            let before = vertical ? p.y < r.minY : p.x < r.minX
            onMove(value, before ? -1 : 1)
            return
        }
        tracking = true
        defer {
            tracking = false
            layoutKnob()
        }
        let start = vertical ? p.y : p.x
        let startValue = value
        let length = vertical ? bounds.height : bounds.width
        let travel = max(1, length - 4 - (max(18, length * proportion) - 4))
        while let e = window?.nextEvent(matching: [.leftMouseDragged, .leftMouseUp]), e.type == .leftMouseDragged {
            let q = convert(e.locationInWindow, from: nil)
            let v = min(max(startValue + ((vertical ? q.y : q.x) - start) / travel, 0), 1)
            onMove(v, 0)
        }
    }
}

/// One row: its layout drawn, with the views it needs.
final class NativeRowView: NativeBoxView {
    private(set) var layout: NativeRowLayout?
    private var scrollers: [NativeScrollBox] = []
    private var spinners: [NSProgressIndicator] = []
    var rowID: String?

    static func size(_ layout: NativeRowLayout) -> CGSize { CGSize(width: layout.input.width, height: layout.height) }

    /// Streaming messages change at their end many times a second: short strips, so each change redraws little.
    static func strip(_ layout: NativeRowLayout) -> CGFloat {
        if case .partial = layout.input.row { return 128 }
        return NativeTileGrid.tall
    }

    func show(_ layout: NativeRowLayout, origin: CGPoint, linkRouter: NSTextViewDelegate?) {
        let same = layout === self.layout
        let grew = self.layout?.markdown != nil && layout.markdown != nil && self.layout?.input.row.id == layout.input.row.id
        self.linkRouter = linkRouter
        if same, origin == self.origin { return }
        if grew, origin == self.origin, let previous = self.layout {
            // Without a place where it changed, nothing it draws did (the text grew by spaces).
            // A code block that became too wide to wrap moved into a scroller: its place drew differently.
            let from = previous.scrollers.count != layout.scrollers.count ? 0 : layout.dirtyFrom ?? previous.height
            // A streaming message: the same texts, longer. Tiles above what changed are kept.
            if Self.size(previous).width == Self.size(layout).width {
                raster?.inherit(from: previous.serial, to: layout.serial, grid: grid, above: from)
            }
            self.layout = layout
            showKeepingLive(ops: layout.ops, texts: layout.texts, hits: layout.hits, origin: origin, source: layout.serial, size: Self.size(layout),
                            strip: Self.strip(layout))
            if previous.scrollers.count != layout.scrollers.count || !layout.scrollers.isEmpty { placeParts(layout, origin: origin) }
            return
        }
        self.layout = layout
        show(ops: layout.ops, texts: layout.texts, hits: layout.hits, origin: origin, source: layout.serial, size: Self.size(layout),
             strip: Self.strip(layout))
        placeParts(layout, origin: origin)
        if layout.images == nil, let imageStrip, !imageStrip.isHidden {
            imageStrip.clear()
            imageStrip.isHidden = true
        }
    }

    override var hasLiveText: Bool { super.hasLiveText || scrollers.contains { !$0.isHidden && $0.content.hasLiveText } }

    // A row is a group VoiceOver steps into, as a SwiftUI row is.
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }

    override var holdsSelection: Bool { super.holdsSelection || scrollers.contains { !$0.isHidden && $0.content.holdsSelection } }

    // MARK: Mark

    /// The search match or jump target mark behind the content (TableRowContent's focus background).
    private lazy var markLayer: CALayer = {
        let l = CALayer()
        l.cornerRadius = 8
        l.cornerCurve = .continuous
        l.zPosition = -2
        l.opacity = 0
        layer?.addSublayer(l)
        return l
    }()
    private(set) var marked = false

    /// Shows or hides the mark around `content` (view coordinates); fades as SwiftUI's does when `animated`.
    func setMarked(_ on: Bool, content: CGRect, color: NSColor, animated: Bool) {
        guard on || marked else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        markLayer.frame = content.insetBy(dx: -6, dy: -6)
        effectiveAppearance.performAsCurrentDrawingAppearance {
            markLayer.backgroundColor = color.withAlphaComponent(0.14).cgColor
        }
        CATransaction.commit()
        guard on != marked else { return }
        marked = on
        if animated {
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = markLayer.presentation()?.opacity ?? markLayer.opacity
            fade.toValue = on ? 1 : 0
            fade.duration = on ? 0.2 : 0.6
            fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
            markLayer.add(fade, forKey: "fade")
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        markLayer.opacity = on ? 1 : 0
        CATransaction.commit()
    }

    // MARK: Images

    private var imageStrip: NativeImageStrip?

    /// A user message's images, in the strip its layout keeps for them.
    func showImages(_ slots: [NativeImageStrip.Slot], style: NativeStyle, load: @escaping (String) async -> NSImage?,
                    open: @escaping (NSImage, String?) -> Void) {
        guard let layout, let strip = layout.images else { return }
        let view = imageStrip ?? {
            let v = NativeImageStrip(frame: .zero)
            addSubview(v)
            imageStrip = v
            return v
        }()
        view.isHidden = false
        view.frame = strip.rect.offsetBy(dx: origin.x, dy: origin.y)
        view.show(slots, height: strip.height, style: style, load: load, open: open)
    }

    override func refreshTiles(want: CGRect, visible: CGRect) {
        super.refreshTiles(want: want, visible: visible)
        for box in scrollers where !box.isHidden { box.refreshTiles(want: want, visible: visible) }
    }

    private func placeParts(_ layout: NativeRowLayout, origin: CGPoint) {
        for (i, s) in layout.scrollers.enumerated() {
            if i == scrollers.count {
                let box = NativeScrollBox(frame: .zero)
                scrollers.append(box)
                addSubview(box)
            }
            var shifted = s
            shifted.frame = s.frame.offsetBy(dx: origin.x, dy: origin.y)
            scrollers[i].isHidden = false
            scrollers[i].show(shifted, linkRouter: linkRouter, raster: raster)
            scrollers[i].content.onHit = onHit
            scrollers[i].content.beforeLive = beforeLive
            scrollers[i].content.onLive = onLive
        }
        for box in scrollers.dropFirst(layout.scrollers.count) where !box.isHidden {
            box.content.clearContent()
            box.isHidden = true
        }
        for (i, r) in layout.spinners.enumerated() {
            if i == spinners.count {
                let s = NSProgressIndicator()
                s.style = .spinning
                s.isDisplayedWhenStopped = false
                spinners.append(s)
                addSubview(s)
            }
            spinners[i].controlSize = r.width < 14 ? .mini : .small
            spinners[i].frame = r.offsetBy(dx: origin.x, dy: origin.y)
            spinners[i].startAnimation(nil)
        }
        for s in spinners.dropFirst(layout.spinners.count) { s.stopAnimation(nil) }
    }

    /// Before the view shows another row.
    func recycle() {
        hover = false
        hoverHit = -1
        setMarked(false, content: .zero, color: .clear, animated: false)
        imageStrip?.clear()
        imageStrip?.isHidden = true
        clearContent()
        for box in scrollers where !box.isHidden { box.content.clearContent() }
        for s in spinners { s.stopAnimation(nil) }
        layout = nil
        rowID = nil
    }
}

/// A user message's images (UserMessageView): thumbnails side by side, scrolling sideways when
/// they don't fit; a click on one opens it larger. Drawn on the main thread: few rows have images.
final class NativeImageStrip: NSView, NSViewToolTipOwner {
    enum Slot {
        /// An image of the transcript, loaded by key (nil: not available).
        case remote(String?)
        /// An image of a message being sent.
        case local(NSImage)
    }

    private var slots: [Slot] = []
    private var images: [NSImage?] = []
    private var failed: [Bool] = []
    private var height: CGFloat = 0
    private var style: NativeStyle?
    private var offset: CGFloat = 0
    private var loading: [Task<Void, Never>] = []
    private var open: (NSImage, String?) -> Void = { _, _ in }
    private var pressed: Int?

    override var isFlipped: Bool { true }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.masksToBounds = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
    }

    required init?(coder: NSCoder) { fatalError() }

    func show(_ slots: [Slot], height: CGFloat, style: NativeStyle, load: @escaping (String) async -> NSImage?,
              open: @escaping (NSImage, String?) -> Void) {
        let same = self.slots.count == slots.count && zip(self.slots, slots).allSatisfy { a, b in
            switch (a, b) {
            case (.remote(let x), .remote(let y)): return x == y
            case (.local(let x), .local(let y)): return x === y
            default: return false
            }
        }
        self.open = open
        self.style = style
        self.height = height
        guard !same else { return }
        clear()
        self.slots = slots
        images = slots.map { if case .local(let image) = $0 { return image } else { return nil } }
        failed = slots.map { if case .remote(nil) = $0 { return true } else { return false } }
        for (i, slot) in slots.enumerated() {
            guard case .remote(let key?) = slot else { continue }
            loading.append(Task { @MainActor [weak self] in
                let image = await load(key)
                guard let self, !Task.isCancelled, i < self.images.count else { return }
                self.images[i] = image
                self.failed[i] = image == nil
                self.changed()
            })
        }
        changed()
    }

    func clear() {
        loading.forEach { $0.cancel() }
        loading = []
        slots = []
        images = []
        failed = []
        offset = 0
        axChildren = nil
        removeAllToolTips()
        needsDisplay = true
    }

    private func changed() {
        axChildren = nil
        offset = min(offset, max(0, contentWidth - bounds.width))
        removeAllToolTips()
        for (i, r) in rects().enumerated() where images[i] != nil {
            if case .remote = slots[i] { addToolTip(r.offsetBy(dx: -offset, dy: 0), owner: self, userData: nil) }
        }
        needsDisplay = true
    }

    /// Each thumbnail's box, 8 pt apart: as tall as the strip and as wide as the image at that
    /// height, at most 1.6 times the height (RemoteImageThumb's frame); a placeholder is smaller and centered.
    private func rects() -> [CGRect] {
        var x: CGFloat = 0
        return images.map { image in
            var size = CGSize(width: 120, height: min(height, 90))
            if let image, image.size.width > 0, image.size.height > 0 {
                size = CGSize(width: min(height * 1.6, (height * image.size.width / image.size.height).rounded()), height: height)
            }
            defer { x += size.width + 8 }
            return CGRect(x: x, y: ((height - size.height) / 2).rounded(), width: size.width, height: size.height)
        }
    }

    private var contentWidth: CGFloat { (rects().last?.maxX ?? 0) }

    override func draw(_ dirtyRect: NSRect) {
        guard let style else { return }
        for (i, r) in rects().enumerated() {
            let rect = r.offsetBy(dx: -offset, dy: 0)
            guard rect.intersects(dirtyRect) else { continue }
            let shape = NSBezierPath(roundedRect: rect, xRadius: 10, yRadius: 10)
            if let image = images[i] {
                // Fitted into its box, centered.
                let k = min(rect.width / image.size.width, rect.height / image.size.height)
                let fit = CGSize(width: image.size.width * k, height: image.size.height * k)
                NSGraphicsContext.saveGraphicsState()
                shape.addClip()
                image.draw(in: CGRect(x: rect.midX - fit.width / 2, y: rect.midY - fit.height / 2, width: fit.width, height: fit.height),
                           from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
                NSGraphicsContext.restoreGraphicsState()
                style.border.setStroke()
                let border = NSBezierPath(roundedRect: rect.insetBy(dx: 0.5, dy: 0.5), xRadius: 9.5, yRadius: 9.5)
                border.lineWidth = 1
                border.stroke()
            } else {
                style.surfaceAlt.setFill()
                shape.fill()
                let failed = self.failed[i]
                let symbol = NativeSymbols.image(failed ? "photo.badge.exclamationmark" : "photo", size: 20)
                let text = failed ? NSAttributedString(string: tr("Image unavailable"), attributes: [
                    .font: style.small, .foregroundColor: style.textFaint]) : nil
                let iconSize = symbol?.size ?? .zero
                let textSize = text?.size() ?? .zero
                let total = iconSize.height + (text == nil ? 0 : 6 + textSize.height)
                var y = rect.midY - total / 2
                if let symbol {
                    let tinted = NativeSymbols.tint(symbol, style.textFaint, scale: window?.backingScaleFactor ?? 2)
                    tinted.draw(in: CGRect(x: rect.midX - iconSize.width / 2, y: y, width: iconSize.width, height: iconSize.height),
                                from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
                    y += iconSize.height + 6
                }
                text?.draw(at: CGPoint(x: rect.midX - textSize.width / 2, y: y))
            }
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    // Sideways turns scroll the strip when it is wider than its room; the rest scroll the transcript.
    override func scrollWheel(with event: NSEvent) {
        let range = max(0, contentWidth - bounds.width)
        guard range > 0, abs(event.scrollingDeltaX) > abs(event.scrollingDeltaY) else {
            return nextResponder?.scrollWheel(with: event) ?? ()
        }
        let next = min(max(offset - event.scrollingDeltaX * (event.hasPreciseScrollingDeltas ? 1 : 24), 0), range)
        guard next != offset else { return }
        offset = next
        changed()
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private func index(at event: NSEvent) -> Int? {
        let p = convert(event.locationInWindow, from: nil)
        return rects().firstIndex { $0.offsetBy(dx: -offset, dy: 0).contains(p) }
    }

    override func mouseDown(with event: NSEvent) { pressed = index(at: event) }

    override func mouseUp(with event: NSEvent) {
        defer { pressed = nil }
        // Only images of the transcript open larger (RemoteImageThumb).
        guard let i = index(at: event), i == pressed, let image = images[i], case .remote(let key) = slots[i] else { return }
        open(image, key)
    }

    func view(_ view: NSView, stringForToolTip tag: NSView.ToolTipTag, point: NSPoint, userData data: UnsafeMutableRawPointer?) -> String {
        tr("Click to enlarge")
    }

    // MARK: Accessibility

    override func isAccessibilityElement() -> Bool { false }

    private var axChildren: [Any]?

    /// The images, as RemoteImageThumb's: an image that opens larger, or a placeholder.
    override func accessibilityChildren() -> [Any]? {
        if let axChildren { return axChildren }
        let out: [Any] = rects().enumerated().map { i, r in
            let loaded = images[i] != nil
            let e = NativeAXButton(view: self, rect: r.offsetBy(dx: -offset, dy: 0), role: loaded ? .image : .staticText,
                                   label: loaded ? nil : (failed[i] ? tr("Image unavailable") : nil), value: nil)
            if loaded, case .remote(let key) = slots[i], let image = images[i] {
                e.setAccessibilityHelp(tr("Click to enlarge"))
                e.press = { [weak self] in self?.open(image, key) }
            }
            return e
        }
        axChildren = out
        return out
    }
}

/// The transcript's document: rows placed by the coordinator.
final class NativeDocumentView: NSView {
    weak var coordinator: NativeTranscriptList.Coordinator?

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layerContentsRedrawPolicy = .never
    }

    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }
    override var isOpaque: Bool { false }

    // Tiles are drawn for an appearance and a scale: new ones for the rows in view.
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        coordinator?.redraw()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        coordinator?.redraw()
    }

    // Keys go to the composer.
    override var acceptsFirstResponder: Bool { false }

    // MARK: Accessibility

    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .list }
    override func accessibilityLabel() -> String? { tr("Conversation") }

    /// The rows near the view, top to bottom: those with a view, and stand-ins for the others.
    override func accessibilityChildren() -> [Any]? {
        coordinator?.accessibilityRows() ?? subviews.filter { !$0.isHidden }.sorted { $0.frame.minY < $1.frame.minY }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        // Hover shows in a window in the background too, as SwiftUI's onHover does.
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.cursorUpdate, .mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                                       owner: self, userInfo: nil))
    }

    override func cursorUpdate(with event: NSEvent) { updateCursor(event) }
    override func mouseMoved(with event: NSEvent) {
        updateCursor(event)
        updateHover()
    }
    override func mouseEntered(with event: NSEvent) { updateHover() }
    override func mouseExited(with event: NSEvent) { setHovered(nil, hit: -1) }

    private weak var hovered: NativeRowView?

    /// Highlights the row and the button under the pointer; also after scrolling moved rows under it.
    func updateHover() {
        guard let window, window.isVisible else { return setHovered(nil, hit: -1) }
        let p = convert(window.mouseLocationOutsideOfEventStream, from: nil)
        guard visibleRect.contains(p) else { return setHovered(nil, hit: -1) }
        guard let row = subviews.first(where: { !$0.isHidden && $0.frame.contains(p) }) as? NativeRowView else {
            return setHovered(nil, hit: -1)
        }
        let q = row.convert(p, from: self)
        setHovered(row, hit: row.hitIndex(at: CGPoint(x: q.x - row.origin.x, y: q.y - row.origin.y)) ?? -1)
    }

    func clearHover() { setHovered(nil, hit: -1) }

    private func setHovered(_ row: NativeRowView?, hit: Int) {
        if row !== hovered {
            hovered?.hover = false
            hovered?.hoverHit = -1
        }
        row?.hover = true
        row?.hoverHit = hit
        hovered = row
    }

    /// The I-beam over text, from the row under the pointer; one tracking area for all rows.
    private func updateCursor(_ event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        guard let hit = hitTest(convert(p, to: superview)) else { return NSCursor.arrow.set() }
        // SwiftUI rows set their own.
        if sequence(first: hit, next: { $0.superview }).contains(where: { $0 is HostedRowCell }) { return }
        if let row = hit as? NativeBoxView {
            row.cursor(at: row.convert(p, from: self)).set()
        } else if hit is NSTextView {
            return
        } else {
            NSCursor.arrow.set()
        }
    }
}
#endif
