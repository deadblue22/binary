#if os(macOS)
import AppKit

// Views of NativeTranscript. A row is one view without a backing store of its
// own: its layout (shapes, labels and the glyphs TextKit laid out off the main
// thread) shows as tiles drawn off the main thread (NativeTranscriptRaster).
// Only what must be a view is one: scrolling parts (wide code, tall output),
// spinners, and a text view put over a text where it is clicked, for selection.

/// Shows a layout's shapes and text as tiles drawn off the main thread (see
/// NativeRaster); a click on text turns it into a text view.
class NativeBoxView: NSView, NativeTileClient {
    private(set) var ops: [NativeOp] = []
    private(set) var texts: [NativeTextBox] = []
    private(set) var hits: [NativeHit] = []
    /// Where the layout's content starts in the view.
    private(set) var origin: CGPoint = .zero
    var onHit: (NativeHit.Action) -> Void = { _ in }
    /// Called before a text view takes one of the texts (they may be changing on another thread).
    var beforeLive: () -> Void = {}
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
        self.source = source
        self.origin = origin
        hovers = ops.contains { if case .hover = $0 { return true } else { return false } }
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

    private var picture: NativePicture {
        NativePicture(ops: ops, texts: texts, hover: hover, skip: Set(live.keys))
    }

    private func key(_ i: Int) -> NativeTileKey? {
        guard let raster, source != 0 else { return nil }
        return NativeTileKey(source: source, tile: i, hover: hovers && hover, live: liveToken, look: raster.look.id,
                             phase: grid.phaseKey(scale: raster.look.scale))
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

    override func mouseDown(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        let local = CGPoint(x: p.x - origin.x, y: p.y - origin.y)
        if let hit = hits.first(where: { $0.rect.contains(local) }) {
            pressed = hit
            return
        }
        if let i = texts.firstIndex(where: { $0.frame.contains(local) }), live[i] == nil {
            let tv = makeLive(i)
            window?.makeFirstResponder(tv)
            tv.mouseDown(with: event)
            return
        }
        super.mouseDown(with: event)
    }

    override func mouseUp(with event: NSEvent) {
        defer { pressed = nil }
        guard let pressed else { return super.mouseUp(with: event) }
        let p = convert(event.locationInWindow, from: nil)
        if pressed.rect.contains(CGPoint(x: p.x - origin.x, y: p.y - origin.y)) { onHit(pressed.action) }
    }

    /// The cursor over this view's content at `point` (in this view).
    func cursor(at point: CGPoint) -> NSCursor {
        let local = CGPoint(x: point.x - origin.x, y: point.y - origin.y)
        if hits.contains(where: { $0.rect.contains(local) }) { return .arrow }
        if texts.contains(where: { $0.frame.contains(local) }) { return .iBeam }
        return .arrow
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
        liveToken = NativeSerial.next()
        refreshTiles()
        return tv
    }
}

/// A text view put over a drawn text. The transcript scrolls when the wheel is over it.
final class NativeTextView: NSTextView {
    override func scrollWheel(with event: NSEvent) { nextResponder?.scrollWheel(with: event) }
}

/// A part of a row that scrolls on its own: a clipped view that moves its
/// content on wheel and trackpad events. Not an NSScrollView: AppKit checks
/// every scroll view in the window on each step of the transcript's
/// scrolling (for the titlebar separator), so each one costs on every frame.
final class NativeScrollBox: NSView {
    let content = NativeBoxView()
    private var vertical = false
    private var offset: CGFloat = 0
    private let bar = CALayer()
    private var fade: DispatchWorkItem?

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.masksToBounds = true
        addSubview(content)
        bar.backgroundColor = NSColor.secondaryLabelColor.withAlphaComponent(0.5).cgColor
        bar.cornerRadius = 2.5
        bar.opacity = 0
        layer?.addSublayer(bar)
    }

    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    func show(_ s: NativeScroller, linkRouter: NSTextViewDelegate?, raster: NativeRaster?) {
        vertical = s.vertical
        frame = s.frame
        offset = 0
        content.frame = CGRect(origin: .zero, size: s.contentSize)
        content.linkRouter = linkRouter
        content.raster = raster
        if content.source != s.text.serial || content.texts.first !== s.text {
            content.show(ops: [.text(0)], texts: [s.text], hits: [], origin: .zero, source: s.text.serial, size: s.contentSize)
        }
        bar.opacity = 0
    }

    /// The part of the content in the box (content coordinates).
    private var shownPart: CGRect {
        CGRect(origin: vertical ? CGPoint(x: 0, y: offset) : CGPoint(x: offset, y: 0), size: bounds.size)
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

    override func scrollWheel(with event: NSEvent) {
        let along = vertical ? event.scrollingDeltaY : event.scrollingDeltaX
        let across = vertical ? event.scrollingDeltaX : event.scrollingDeltaY
        let scale: CGFloat = event.hasPreciseScrollingDeltas ? 1 : 24
        let next = min(max(offset - along * scale, 0), range)
        // Turns across the box, or past its end, scroll the transcript.
        guard abs(along) >= abs(across), next != offset else {
            return nextResponder?.scrollWheel(with: event) ?? ()
        }
        offset = next
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        content.frame.origin = vertical ? CGPoint(x: 0, y: -offset) : CGPoint(x: -offset, y: 0)
        let length = vertical ? bounds.height : bounds.width
        let total = vertical ? content.frame.height : content.frame.width
        let size = max(24, length * length / max(total, 1))
        let pos = range > 0 ? offset / range * (length - size) : 0
        bar.frame = vertical ? CGRect(x: bounds.width - 7, y: pos, width: 5, height: size)
            : CGRect(x: pos, y: bounds.height - 7, width: size, height: 5)
        bar.opacity = 1
        CATransaction.commit()
        content.refreshTiles(want: shownPart.insetBy(dx: vertical ? 0 : -bounds.width, dy: vertical ? -bounds.height : 0), visible: shownPart)
        fade?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.bar.opacity = 0 }
        fade = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8, execute: work)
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
    }

    override var hasLiveText: Bool { super.hasLiveText || scrollers.contains { !$0.isHidden && $0.content.hasLiveText } }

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
        clearContent()
        for box in scrollers where !box.isHidden { box.content.clearContent() }
        for s in spinners { s.stopAnimation(nil) }
        layout = nil
        rowID = nil
    }
}

/// The transcript's document: rows placed by the coordinator.
final class NativeDocumentView: NSView {
    weak var coordinator: NativeTranscript.Coordinator?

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

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.cursorUpdate, .mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
                                       owner: self, userInfo: nil))
    }

    override func cursorUpdate(with event: NSEvent) { updateCursor(event) }
    override func mouseMoved(with event: NSEvent) {
        updateCursor(event)
        updateHover()
    }
    override func mouseEntered(with event: NSEvent) { updateHover() }
    override func mouseExited(with event: NSEvent) { setHovered(nil) }

    private weak var hovered: NativeRowView?

    /// Highlights the row under the pointer; also after scrolling moved rows under it.
    func updateHover() {
        guard let window, window.isKeyWindow else { return setHovered(nil) }
        let p = convert(window.mouseLocationOutsideOfEventStream, from: nil)
        guard visibleRect.contains(p) else { return setHovered(nil) }
        let row = subviews.first { !$0.isHidden && $0.frame.contains(p) } as? NativeRowView
        setHovered(row?.layout?.hovers == true ? row : nil)
    }

    private func setHovered(_ row: NativeRowView?) {
        guard row !== hovered else { return }
        hovered?.hover = false
        row?.hover = true
        hovered = row
    }

    /// The I-beam over text, from the row under the pointer; one tracking area for all rows.
    private func updateCursor(_ event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        guard let hit = hitTest(convert(p, to: superview)) else { return NSCursor.arrow.set() }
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
