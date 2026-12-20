#if os(macOS)
import AppKit

// Views of NativeTranscript. A row is one layer-backed view that draws its
// layout once when it is shown: shapes, labels and the glyphs TextKit laid out
// off the main thread. Only what must be a view is one: scrolling parts (wide
// code, tall output), spinners, and a text view put over a text where it is
// clicked, for selection.

/// Draws a layout's shapes and text; a click on text turns it into a text view.
class NativeBoxView: NSView {
    private(set) var ops: [NativeOp] = []
    private(set) var texts: [NativeTextBox] = []
    private(set) var hits: [NativeHit] = []
    /// Where the layout's content starts in the view.
    private(set) var origin: CGPoint = .zero
    var onHit: (NativeHit.Action) -> Void = { _ in }
    var linkRouter: NSTextViewDelegate?
    /// Text views put over texts that were clicked, by text index.
    private var live: [Int: NSTextView] = [:]
    private var pressed: NativeHit?
    /// The pointer is over the view (rows that draw a hover state).
    var hover = false {
        didSet { if hover != oldValue { needsDisplay = true } }
    }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
        // Drawing is recorded here and rasterized on Core Animation's threads.
        layer?.drawsAsynchronously = true
    }

    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }
    override var isOpaque: Bool { false }

    func show(ops: [NativeOp], texts: [NativeTextBox], hits: [NativeHit], origin: CGPoint) {
        dropLive()
        self.ops = ops
        self.texts = texts
        self.hits = hits
        self.origin = origin
        needsDisplay = true
    }

    /// The same texts, grown (streaming): their text views stay, and the caller redraws what changed.
    func showKeepingLive(ops: [NativeOp], texts: [NativeTextBox], hits: [NativeHit], origin: CGPoint) {
        self.ops = ops
        self.texts = texts
        self.hits = hits
        self.origin = origin
        refreshLive()
    }

    private func refreshLive() {
        for (i, tv) in live where i < texts.count {
            tv.frame = texts[i].frame.offsetBy(dx: origin.x, dy: origin.y)
        }
    }

    func dropLive() {
        for (i, tv) in live {
            tv.removeFromSuperview()
            if i < texts.count, texts[i].container.textView === tv {
                texts[i].container.textView = nil
                texts[i].deactivateLinks()
            }
        }
        live.removeAll()
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current else { return }
        ctx.saveGraphicsState()
        let shift = NSAffineTransform()
        shift.translateX(by: origin.x, yBy: origin.y)
        shift.concat()
        let dirty = dirtyRect.offsetBy(dx: -origin.x, dy: -origin.y)
        let scale = window?.backingScaleFactor ?? 2
        var clips = 0
        func run(_ op: NativeOp) {
            switch op {
            case .fill(let r, let color, let radius):
                guard r.intersects(dirty) || clips > 0 else { return }
                color.setFill()
                if radius > 0 { NSBezierPath(roundedRect: r, xRadius: radius, yRadius: radius).fill() } else { r.fill(using: .sourceOver) }
            case .stroke(let r, let color, let radius):
                guard r.intersects(dirty) else { return }
                color.setStroke()
                let inset = r.insetBy(dx: 0.5, dy: 0.5)
                let path = NSBezierPath(roundedRect: inset, xRadius: max(0, radius - 0.5), yRadius: max(0, radius - 0.5))
                path.lineWidth = 1
                path.stroke()
            case .bubble(let r, let fill, let stroke, let radius, let tail):
                guard r.intersects(dirty) else { return }
                fill.setFill()
                Self.bubble(r, radius: radius, tail: tail).fill()
                stroke.setStroke()
                let path = Self.bubble(r.insetBy(dx: 0.5, dy: 0.5), radius: radius - 0.5, tail: tail - 0.5)
                path.lineWidth = 1
                path.stroke()
            case .symbol(let image, let r, let color, let rotation):
                guard r.intersects(dirty) else { return }
                let tinted = NativeSymbols.tint(image, color, scale: scale)
                if rotation != 0 {
                    ctx.saveGraphicsState()
                    let t = NSAffineTransform()
                    t.translateX(by: r.midX, yBy: r.midY)
                    t.rotate(byDegrees: rotation)
                    t.translateX(by: -r.midX, yBy: -r.midY)
                    t.concat()
                    tinted.draw(in: r, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
                    ctx.restoreGraphicsState()
                } else {
                    tinted.draw(in: r, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
                }
            case .label(let s, let r):
                guard r.intersects(dirty) else { return }
                s.draw(with: r, options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
            case .text(let i):
                guard live[i] == nil, texts[i].frame.intersects(dirty) else { return }
                texts[i].draw(dirty)
            case .clip(let r, let radius):
                ctx.saveGraphicsState()
                clips += 1
                NSBezierPath(roundedRect: r, xRadius: radius, yRadius: radius).addClip()
            case .unclip:
                if clips > 0 { ctx.restoreGraphicsState(); clips -= 1 }
            case .hover(let on, let op):
                if on == hover { run(op) }
            }
        }
        for op in ops { run(op) }
        while clips > 0 { ctx.restoreGraphicsState(); clips -= 1 }
        ctx.restoreGraphicsState()
    }

    /// A rounded rect whose bottom trailing corner has radius `tail`.
    private static func bubble(_ r: CGRect, radius: CGFloat, tail: CGFloat) -> NSBezierPath {
        let p = NSBezierPath()
        let rad = min(radius, r.height / 2, r.width / 2)
        let t = min(tail, rad)
        // Flipped: minY is the top.
        p.move(to: CGPoint(x: r.minX + rad, y: r.minY))
        p.line(to: CGPoint(x: r.maxX - rad, y: r.minY))
        p.appendArc(withCenter: CGPoint(x: r.maxX - rad, y: r.minY + rad), radius: rad, startAngle: 270, endAngle: 0)
        p.line(to: CGPoint(x: r.maxX, y: r.maxY - t))
        p.appendArc(withCenter: CGPoint(x: r.maxX - t, y: r.maxY - t), radius: t, startAngle: 0, endAngle: 90)
        p.line(to: CGPoint(x: r.minX + rad, y: r.maxY))
        p.appendArc(withCenter: CGPoint(x: r.minX + rad, y: r.maxY - rad), radius: rad, startAngle: 90, endAngle: 180)
        p.line(to: CGPoint(x: r.minX, y: r.minY + rad))
        p.appendArc(withCenter: CGPoint(x: r.minX + rad, y: r.minY + rad), radius: rad, startAngle: 180, endAngle: 270)
        p.close()
        return p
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
        let box = texts[i]
        if let old = box.container.textView { old.removeFromSuperview() }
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
        setNeedsDisplay(tv.frame)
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

    func show(_ s: NativeScroller, linkRouter: NSTextViewDelegate?) {
        vertical = s.vertical
        frame = s.frame
        offset = 0
        content.frame = CGRect(origin: .zero, size: s.contentSize)
        content.linkRouter = linkRouter
        content.show(ops: [.text(0)], texts: [s.text], hits: [], origin: .zero)
        bar.opacity = 0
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

    func show(_ layout: NativeRowLayout, origin: CGPoint, linkRouter: NSTextViewDelegate?) {
        let same = layout === self.layout
        let grew = self.layout?.markdown != nil && layout.markdown != nil && self.layout?.input.row.id == layout.input.row.id
        self.linkRouter = linkRouter
        if same, origin == self.origin { return }
        if grew, origin == self.origin, let from = layout.dirtyFrom {
            // A streaming message: the same texts, longer. Redraw what changed only.
            let previous = self.layout
            self.layout = layout
            showKeepingLive(ops: layout.ops, texts: layout.texts, hits: layout.hits, origin: origin)
            let y = origin.y + from
            setNeedsDisplay(CGRect(x: 0, y: y, width: bounds.width, height: max(0, bounds.height - y)))
            if previous?.scrollers.count != layout.scrollers.count || !layout.scrollers.isEmpty { placeParts(layout, origin: origin) }
            return
        }
        self.layout = layout
        show(ops: layout.ops, texts: layout.texts, hits: layout.hits, origin: origin)
        placeParts(layout, origin: origin)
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
            scrollers[i].show(shifted, linkRouter: linkRouter)
            scrollers[i].content.onHit = onHit
        }
        for box in scrollers.dropFirst(layout.scrollers.count) where !box.isHidden {
            box.content.dropLive()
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
        dropLive()
        hover = false
        for box in scrollers where !box.isHidden { box.content.dropLive() }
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
