#if os(macOS)
import AppKit
import SwiftUI

// Row layouts of NativeTranscript. A layout is everything a row draws, with
// its text already laid out by TextKit 1 at the row's width, so its height is
// known before the row is shown and drawing it costs no text layout. Layouts
// are built off the main thread (TextKit stacks may be used on any one
// thread at a time) and handed to the main thread, which only draws them.
// Nothing here touches SwiftUI views or main-thread-only AppKit state: the
// theme's fonts and colors are resolved on the main thread into NativeStyle.

/// A theme's fonts, colors and metrics for the layout workers.
final class NativeStyle: @unchecked Sendable {
    let theme: Theme
    /// Space between rows (TableTranscript's gap).
    let gap: CGFloat

    let body, callout, calloutSemibold, caption, captionMedium, small, smallSemibold: NSFont
    let mono, monoSmall, monoHeader: NSFont

    // Dynamic colors: they resolve for the view's appearance when drawn.
    let text, textMuted, textFaint, heading, userText, userBubble, userBubbleBorder: NSColor
    let code, codeHeader, border, quoteBar, quoteBackground, surface, surfaceAlt: NSColor
    let tableHeader, tableRow, tableRowAlt, link, danger, success, warning, focus, hover, running: NSColor
    /// Search highlights (SearchHighlight): a match, the selected one, and their text.
    let searchMatch, searchSelected, searchText: NSColor
    private let tints: [String: NSColor]

    /// Heights of the collapsed lines NativeLineCell draws.
    let thinkingLine, toolLine, monoToolLine: CGFloat

    @MainActor
    init(theme: Theme) {
        self.theme = theme
        // On the pixel grid (of 2x screens), so rows are too: their pictures are drawn on it.
        gap = (32 * min(theme.scale, 1.2)).rounded() / 2
        body = theme.nsText(theme.size(.body))
        callout = theme.nsText(theme.size(.callout))
        calloutSemibold = theme.nsText(theme.size(.callout), weight: .semibold)
        caption = theme.nsText(theme.size(.caption))
        captionMedium = theme.nsText(theme.size(.caption), weight: .medium)
        small = theme.nsText(theme.size(.small))
        smallSemibold = theme.nsText(theme.size(.small), weight: .semibold)
        mono = theme.nsMono(theme.size(.mono))
        monoSmall = theme.nsMono(theme.size(.monoSmall))
        monoHeader = theme.nsMono(theme.size(.small))
        let c = theme.c
        text = NSColor(c.text); textMuted = NSColor(c.textMuted); textFaint = NSColor(c.textFaint)
        heading = NSColor(c.heading); userText = NSColor(c.userText)
        userBubble = NSColor(c.userBubble); userBubbleBorder = NSColor(c.userBubbleBorder)
        code = NSColor(c.code); codeHeader = NSColor(c.codeHeader); border = NSColor(c.border)
        quoteBar = NSColor(c.quoteBar); quoteBackground = NSColor(c.quoteBackground)
        surface = NSColor(c.surface); surfaceAlt = NSColor(c.surfaceAlt)
        tableHeader = NSColor(c.tableHeader); tableRow = NSColor(c.tableRow); tableRowAlt = NSColor(c.tableRowAlt)
        link = NSColor(c.link); danger = NSColor(c.danger); success = NSColor(c.success)
        warning = NSColor(c.warning); focus = NSColor(c.focus); hover = NSColor(c.hover); running = NSColor(c.running)
        searchMatch = NSColor(Color.yellow); searchSelected = NSColor(Color.orange); searchText = NSColor(Color.black)
        var tints: [String: NSColor] = [:]
        for name in ["Bash", "BashOutput", "KillShell", "Read", "Grep", "Glob", "Write", "Edit", "MultiEdit", "NotebookEdit",
                     "WebFetch", "WebSearch", "Task", "Agent", "TodoWrite", "ExitPlanMode", "EnterPlanMode",
                     "AskUserQuestion", "ask_question"] {
            tints[name] = NSColor(ToolInfo.tint(name, theme))
        }
        self.tints = tints
        thinkingLine = NativeLine.thinking.height(theme: theme)
        toolLine = NativeLine.tool(name: "Bash", input: .null, result: nil, busy: false, cwd: nil).height(theme: theme)
        monoToolLine = NativeLine.tool(name: "Read", input: .null, result: nil, busy: false, cwd: nil).height(theme: theme)
        MarkdownAttributed.prewarm(theme)
    }

    func tint(_ tool: String) -> NSColor { tints[tool] ?? textMuted }

    /// A line of SwiftUI Text in `font`: its ascender rounded and its descender rounded up (TextKit rounds
    /// both, a point less at some sizes). Measured against Text in NativeTranscriptTests.
    func lineHeight(_ font: NSFont) -> CGFloat { NativeStyle.textLine(font) }

    nonisolated static func textLine(_ font: NSFont) -> CGFloat {
        font.ascender.rounded() + ceil(-font.descender) + max(0, font.leading)
    }

    func height(_ line: NativeLine) -> CGFloat {
        switch line {
        case .thinking: return thinkingLine
        case .tool(let name, _, _, _, _): return ToolInfo.monoSummary(name) ? monoToolLine : toolLine
        }
    }

    /// The column rows are laid out in, for a document `width` wide (TableTranscript's `inner`).
    func inner(_ width: CGFloat) -> CGFloat {
        max(min(width, theme.readingWidth) - 2 * theme.gutter, 100)
    }
}

/// What a row's layout depends on.
struct NativeRowInput {
    var row: TableRow
    /// The row's disclosure (tool card, thinking text, a long message in full).
    var open: Bool
    var busy: Bool
    var cwd: String?
    /// Width of the column.
    var width: CGFloat
    /// Changes with the width and the theme.
    var generation: Int
    var extras = NativeRowExtras()
}

/// What else a row's layout depends on, beyond the row itself.
struct NativeRowExtras: Equatable {
    /// Search matches in the row's texts.
    var search = SearchHighlight()
}

/// One drawing step of a row, in the row's content coordinates (flipped).
enum NativeOp {
    case fill(CGRect, NSColor, radius: CGFloat)
    /// A 1 pt border inside the rect.
    case stroke(CGRect, NSColor, radius: CGFloat)
    /// The user bubble: one corner tighter than the others.
    case bubble(CGRect, fill: NSColor, stroke: NSColor, radius: CGFloat, tail: CGFloat)
    case symbol(NSImage, CGRect, NSColor, rotation: CGFloat)
    /// One line of text that isn't selectable (headers, labels).
    case label(NSAttributedString, CGRect)
    /// A laid-out text, by index into `texts`.
    case text(Int)
    case clip(CGRect, radius: CGFloat)
    case unclip
    /// Drawn only while the pointer is over the row (or only while it isn't).
    indirect case hover(Bool, NativeOp)
    /// Drawn only while the pointer is over hit `Int` of the row (or only while it isn't).
    indirect case hoverHit(Int, Bool, NativeOp)
}

/// A part of a row that scrolls on its own: a wide code block, a tall output box.
struct NativeScroller {
    var frame: CGRect
    var vertical: Bool
    var text: NativeTextBox
    var contentSize: CGSize
}

/// A clickable area of a row.
struct NativeHit {
    enum Action {
        /// Opens or closes the row's disclosure.
        case setOpen(Bool)
        case copy(String)
    }
    var rect: CGRect
    var action: Action
    /// What the hit is called, for accessibility (the action's own name when nil).
    var label: String? = nil
    var tooltip: String? = nil
    /// Has ops drawn only under the pointer (.hoverHit with its index).
    var hovers = false
    /// Over a selectable text: a press selects, and a click that selected nothing runs the action.
    var overText = false
    /// Drawn over the hit for a moment after it ran (Copy's "Copied"), in the hit's coordinates.
    var feedback: [NativeOp] = []
}

extension NSAttributedString.Key {
    /// A link while the text is drawn from its layout: TextKit would draw `.link`
    /// in the default link style. It becomes `.link` again under a text view.
    static let nativeLink = NSAttributedString.Key("binary.nativeLink")
}

/// Text storage that tells only its layout managers about changes. NSTextStorage
/// also posts notifications on every change, on the thread that made it, to
/// observers anywhere in the app; one that takes them on the main queue (some
/// SwiftUI and AppKit text views in the window add such observers) made every
/// layout off the main thread wait for the main thread, which hung when the
/// main thread was waiting for those layouts. Its texts get their fonts fixed
/// (fallbacks for characters the font lacks) and paragraph styles evened out
/// before they come in, which NSTextStorage would do while processing an edit.
final class NativeTextStorage: NSTextStorage {
    private let backing = NSMutableAttributedString()

    override var string: String { backing.string }

    override func attributes(at location: Int, effectiveRange range: NSRangePointer?) -> [NSAttributedString.Key: Any] {
        backing.attributes(at: location, effectiveRange: range)
    }

    override func replaceCharacters(in range: NSRange, with str: String) {
        beginEditing()
        backing.replaceCharacters(in: range, with: str)
        edited(.editedCharacters, range: range, changeInLength: (str as NSString).length - range.length)
        endEditing()
    }

    override func setAttributes(_ attrs: [NSAttributedString.Key: Any]?, range: NSRange) {
        beginEditing()
        backing.setAttributes(attrs, range: range)
        edited(.editedAttributes, range: range, changeInLength: 0)
        endEditing()
    }

    override func processEditing() {
        for manager in layoutManagers {
            manager.processEditing(for: self, edited: editedMask, range: editedRange, changeInLength: changeInLength,
                                   invalidatedRange: editedRange)
        }
    }

    /// `text` as NSTextStorage's processing would make it: fonts that have its characters, and one
    /// paragraph style per paragraph (a streaming message laid out afresh must match the one grown in place).
    static func fixed(_ text: NSAttributedString) -> NSAttributedString {
        let m = NSMutableAttributedString(attributedString: text)
        m.fixAttributes(in: NSRange(location: 0, length: m.length))
        return m
    }
}

/// Text laid out once by TextKit 1, drawn from its glyphs. A click turns it
/// into a text view on the same storage, for selection.
final class NativeTextBox: @unchecked Sendable {
    let storage: NSTextStorage
    let layoutManager: NSLayoutManager
    let container: NSTextContainer
    /// Where the text sits in its view's content. A streaming message's layout
    /// moves and grows the texts of the one on screen from another thread.
    var frame: CGRect {
        get { lock.lock(); defer { lock.unlock() }; return _frame }
        set { lock.lock(); _frame = newValue; lock.unlock() }
    }
    private var _frame: CGRect = .zero
    let linkColor: NSColor?
    /// Held while the text stack is used after the layout is made: drawn
    /// (on any thread), changed, or handed to a text view.
    let lock = NSLock()
    /// A text view shows the text (and uses its stack on the main thread); not drawn from the layout then.
    private var live = false
    /// Changes whenever the text changes: names what a picture of it shows. Read on the main
    /// thread while a streaming layout may change it on another.
    var serial: Int {
        lock.lock()
        defer { lock.unlock() }
        return _serial
    }
    private var _serial = NativeSerial.next()

    /// Lays out `text` wrapped at `width`, or on unwrapped lines when nil.
    init(_ text: NSAttributedString, width: CGFloat?, maxLines: Int = 0, linkColor: NSColor? = nil) {
        let storage = NativeTextStorage()
        storage.setAttributedString(NativeTextStorage.fixed(text))
        self.storage = storage
        layoutManager = NSLayoutManager()
        layoutManager.backgroundLayoutEnabled = false
        layoutManager.allowsNonContiguousLayout = false
        storage.addLayoutManager(layoutManager)
        container = NSTextContainer(size: NSSize(width: width ?? 1_000_000, height: CGFloat.greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        if maxLines > 0 {
            container.maximumNumberOfLines = maxLines
            container.lineBreakMode = .byTruncatingTail
        }
        layoutManager.addTextContainer(container)
        self.linkColor = linkColor
        _frame.size = measure(width)
    }

    private func measure(_ width: CGFloat?) -> CGSize {
        layoutManager.ensureLayout(for: container)
        let used = layoutManager.usedRect(for: container)
        return CGSize(width: width ?? ceil(used.width), height: ceil(used.height))
    }

    /// Before a text view takes the text (waits for a drawing in progress), and after it is gone.
    func setLive(_ on: Bool) {
        lock.lock()
        live = on
        lock.unlock()
    }

    /// Makes the links real for a text view put over the text (only colors change, not the layout).
    @MainActor
    func activateLinks() {
        lock.lock()
        defer { lock.unlock() }
        let all = NSRange(location: 0, length: storage.length)
        var links: [(Any, NSRange)] = []
        storage.enumerateAttribute(.nativeLink, in: all) { v, range, _ in if let v { links.append((v, range)) } }
        guard !links.isEmpty else { return }
        storage.beginEditing()
        for (v, range) in links { storage.addAttribute(.link, value: v, range: range) }
        storage.endEditing()
    }

    /// Back to drawing from the layout, after the text view is gone.
    @MainActor
    func deactivateLinks() {
        lock.lock()
        defer { lock.unlock() }
        let all = NSRange(location: 0, length: storage.length)
        var found = false
        storage.enumerateAttribute(.link, in: all) { v, _, stop in if v != nil { found = true; stop.pointee = true } }
        guard found else { return }
        storage.beginEditing()
        storage.removeAttribute(.link, range: all)
        storage.endEditing()
    }

    /// The link at a point of the content (the coordinates `frame` is in), if any.
    func link(at point: CGPoint) -> Any? {
        lock.lock()
        defer { lock.unlock() }
        guard linkColor != nil, storage.length > 0 else { return nil }
        let p = CGPoint(x: point.x - _frame.minX, y: point.y - _frame.minY)
        var fraction: CGFloat = 0
        let glyph = layoutManager.glyphIndex(for: p, in: container, fractionOfDistanceThroughGlyph: &fraction)
        guard glyph < layoutManager.numberOfGlyphs,
              layoutManager.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: container).insetBy(dx: -1, dy: -1).contains(p)
        else { return nil }
        let char = layoutManager.characterIndexForGlyph(at: glyph)
        guard char < storage.length else { return nil }
        return storage.attribute(.nativeLink, at: char, effectiveRange: nil)
    }

    /// The links in the text: where each is drawn (content coordinates), its text and target.
    func links() -> [(rect: CGRect, title: String, target: Any)] {
        lock.lock()
        defer { lock.unlock() }
        guard linkColor != nil else { return [] }
        var out: [(CGRect, String, Any)] = []
        storage.enumerateAttribute(.nativeLink, in: NSRange(location: 0, length: storage.length)) { v, range, _ in
            guard let v else { return }
            let glyphs = layoutManager.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            let r = layoutManager.boundingRect(forGlyphRange: glyphs, in: container).offsetBy(dx: _frame.minX, dy: _frame.minY)
            out.append((r, (storage.string as NSString).substring(with: range), v))
        }
        return out
    }

    /// The text, for accessibility.
    var string: String {
        lock.lock()
        defer { lock.unlock() }
        return storage.string
    }

    /// Width of the longest line.
    var usedWidth: CGFloat { ceil(layoutManager.usedRect(for: container).width) }

    /// Replaces the text from where it first differs, so only that part is
    /// laid out again (a streaming message grows at its end). Returns the y
    /// below which the text changed.
    func update(_ text: NSAttributedString) -> CGFloat {
        lock.lock()
        defer { lock.unlock() }
        // A text view uses the text on the main thread without the lock: the transcript lays a
        // streaming message out there once one is over it (see Coordinator.streamLater).
        assert(!live || Thread.isMainThread, "a text with a text view over it changed off the main thread")
        let old = storage.string as NSString
        let new = text.string as NSString
        var p = 0
        let n = min(old.length, new.length)
        while p < n, old.character(at: p) == new.character(at: p) { p += 1 }
        // Attributes before that can change too: a paragraph that was last gets spacing after it.
        var start = p
        if p > 0 {
            storage.enumerateAttributes(in: NSRange(location: 0, length: p)) { attrs, range, stop in
                var effective = NSRange()
                let other = text.attributes(at: range.location, longestEffectiveRange: &effective,
                                            in: NSRange(location: 0, length: p))
                if NSRange(location: range.location, length: min(NSMaxRange(range), p) - range.location) != effective
                    || !NativeTextBox.same(attrs, other) {
                    start = range.location
                    stop.pointee = true
                }
            }
        }
        if start == old.length, start == new.length { return _frame.height }
        let firstGlyph = start < old.length ? layoutManager.glyphIndexForCharacter(at: start) : nil
        let y0 = firstGlyph.map { layoutManager.lineFragmentRect(forGlyphAt: $0, effectiveRange: nil).minY } ?? _frame.height
        _serial = NativeSerial.next()
        storage.beginEditing()
        storage.replaceCharacters(in: NSRange(location: start, length: old.length - start),
                                  with: NativeTextStorage.fixed(text.attributedSubstring(from: NSRange(location: start, length: new.length - start))))
        storage.endEditing()
        let width = _frame.width
        _frame.size = measure(container.size.width >= 1_000_000 ? nil : width)
        return min(y0, _frame.height)
    }

    /// Attributes compared by value; colors by identity, since equal dynamic colors are separate objects.
    private static func same(_ a: [NSAttributedString.Key: Any], _ b: [NSAttributedString.Key: Any]) -> Bool {
        guard a.count == b.count else { return false }
        for (k, v) in a {
            guard let w = b[k] else { return false }
            if let x = v as? NSColor, let y = w as? NSColor {
                if x !== y, !x.isEqual(y), x.colorNameComponentsMatch(y) == false { return false }
                continue
            }
            if !(v as AnyObject).isEqual(w) { return false }
        }
        return true
    }

    /// Draws the part of the text in `dirty` (content coordinates) into the
    /// current graphics context, on any thread. False when a text view has the text.
    @discardableResult
    func draw(_ dirty: CGRect) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !live else { return false }
        let frame = _frame
        let local = dirty.offsetBy(dx: -frame.minX, dy: -frame.minY)
        guard local.maxX > 0, local.minX < frame.width + 4, local.maxY > 0, local.minY < frame.height + 4 else { return true }
        let glyphs = layoutManager.glyphRange(forBoundingRect: local, in: container)
        guard glyphs.length > 0 else { return true }
        layoutManager.drawBackground(forGlyphRange: glyphs, at: frame.origin)
        layoutManager.drawGlyphs(forGlyphRange: glyphs, at: frame.origin)
        return true
    }
}

private extension NSColor {
    /// Dynamic colors made from the same SwiftUI color compare unequal; treat
    /// them as the same when they resolve to the same components in both appearances.
    func colorNameComponentsMatch(_ other: NSColor) -> Bool {
        var same = true
        for name in [NSAppearance.Name.aqua, .darkAqua] {
            guard let appearance = NSAppearance(named: name) else { continue }
            appearance.performAsCurrentDrawingAppearance {
                let a = self.usingColorSpace(.sRGB), b = other.usingColorSpace(.sRGB)
                if a != b { same = false }
            }
        }
        return same
    }
}

/// Everything a row draws, laid out for one width.
final class NativeRowLayout: @unchecked Sendable {
    let input: NativeRowInput
    /// Names what the layout draws, for its pictures.
    let serial = NativeSerial.next()
    /// Height of the content, without the gaps around the row.
    var height: CGFloat = 0
    var ops: [NativeOp] = []
    var texts: [NativeTextBox] = []
    var scrollers: [NativeScroller] = []
    var spinners: [CGRect] = []
    var hits: [NativeHit] = []
    /// Where a click opens or closes the row, in content coordinates.
    var toggle: CGPoint?
    /// Draws differently under the pointer (collapsed lines).
    var hovers = false
    /// Measured from its SwiftUI view (NativeHosted): nothing to draw.
    var hosted = false
    /// A user message's images: the strip they sit in (content coordinates) and their height.
    var images: (rect: CGRect, height: CGFloat)?
    /// A streaming message's parts, updated in place by the next chunk.
    var markdown: NativeMarkdownParts?
    /// After a streaming update: only the drawing below this y changed.
    var dirtyFrom: CGFloat?

    init(input: NativeRowInput) { self.input = input }
}

/// The pieces of a Markdown message, kept so a longer version of the same
/// text reuses them.
final class NativeMarkdownParts: @unchecked Sendable {
    enum Part {
        case flow([MDBlock], NativeTextBox)
        case code(lang: String, NativeTextBox)
        case other(MDBlock)
    }
    /// Where a part's drawing is in the layout's arrays, and its top.
    struct Span {
        var top: CGFloat
        var height: CGFloat
        var ops: Range<Int>
        var texts: Range<Int>
        var scrollers: Range<Int>
        var hits: Range<Int>
    }
    var parts: [Part] = []
    var spans: [Span] = []
    /// The layout's drawing, for the next version to take unchanged blocks from.
    var ops: [NativeOp] = []
    var texts: [NativeTextBox] = []
    var scrollers: [NativeScroller] = []
    var hits: [NativeHit] = []
}

/// Numbers that name contents, unique in the process.
enum NativeSerial {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var last = 0

    static func next() -> Int {
        lock.lock()
        defer { lock.unlock() }
        last += 1
        return last
    }
}

/// SF Symbols, made once per name, size and weight; tinted copies once per color.
enum NativeSymbols {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var plain: [String: NSImage] = [:]
    nonisolated(unsafe) private static var tinted: [String: CGImage] = [:]

    static func image(_ name: String, size: CGFloat, weight: NSFont.Weight = .regular) -> NSImage? {
        let key = "\(name) \(size) \(weight.rawValue)"
        lock.lock(); defer { lock.unlock() }
        if let image = plain[key] { return image }
        guard let image = NSImage(systemSymbolName: name, accessibilityDescription: nil)?
            .withSymbolConfiguration(.init(pointSize: size, weight: weight)) else { return nil }
        plain[key] = image
        return image
    }

    /// The symbol in `color`, rendered once per appearance and scale into a
    /// bitmap: drawing a symbol image renders its vector glyph each time.
    /// Any thread; the color resolves for the thread's drawing appearance.
    static func tint(_ image: NSImage, _ color: NSColor, scale: CGFloat) -> NSImage {
        tintedBitmap(image, color, scale: scale).map { NSImage(cgImage: $0, size: image.size) } ?? image
    }

    /// The tinted symbol as a bitmap, which any number of threads may draw at once (an NSImage
    /// caches representations as it is drawn).
    static func tintedBitmap(_ image: NSImage, _ color: NSColor, scale: CGFloat) -> CGImage? {
        // Keyed by the color it resolves to: equal colors are often separate objects.
        let cgColor = color.cgColor
        let c = cgColor.components ?? []
        let key = "\(ObjectIdentifier(image).hashValue) \(c) \(scale)"
        lock.lock(); defer { lock.unlock() }
        if let t = tinted[key] { return t }
        let size = image.size
        let w = Int(ceil(size.width * scale)), h = Int(ceil(size.height * scale))
        guard w > 0, h > 0, let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                                space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        ctx.scaleBy(x: scale, y: scale)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
        image.draw(in: CGRect(origin: .zero, size: size))
        NSGraphicsContext.restoreGraphicsState()
        ctx.setBlendMode(.sourceAtop)
        ctx.setFillColor(cgColor)
        ctx.fill(CGRect(origin: .zero, size: size))
        guard let cg = ctx.makeImage() else { return nil }
        tinted[key] = cg
        return cg
    }
}

// MARK: - Layout

enum NativeLayout {
    /// Lays a row out; `previous`, a streaming row's last layout, lends its unchanged parts.
    static func make(_ input: NativeRowInput, style: NativeStyle, previous: NativeRowLayout? = nil) -> NativeRowLayout {
        var b = NativeBuilder(style: style)
        b.search = input.extras.search
        let w = input.width
        var parts: NativeMarkdownParts?
        switch input.row {
        case .loading:
            b.spinners.append(CGRect(x: (w - 16) / 2, y: 0, width: 16, height: 16))
            b.y = 16
        case .empty:
            if let image = NativeSymbols.image("bubble.left.and.bubble.right", size: 28) {
                let s = image.size
                b.ops.append(.symbol(image, CGRect(x: (w - s.width) / 2, y: 60, width: s.width, height: s.height), style.textFaint, rotation: 0))
                b.y = 60 + s.height + 8
            }
            let size = b.labelSize(tr("No messages yet"), style.callout)
            b.label(tr("No messages yet"), style.callout, style.textFaint, at: CGPoint(x: (w - size.width) / 2, y: b.y), width: size.width)
            b.y += size.height
        case .item(let item):
            b.item(item, input)
        case .outgoing(_, let text, let sent):
            b.y = b.user(text, images: 0, status: sent ? tr("Sent") : tr("Sending…"), open: input.open, x: 0, y: 0, width: w)
        case .partial(let p):
            switch p.type {
            case "text":
                let (h, md, dirty) = b.markdown(p.text ?? "", role: .body, x: 0, y: 0, width: w, reuse: previous?.markdown)
                b.y = h
                parts = md
                b.dirtyFrom = dirty
            case "thinking":
                b.y = b.activity(tr("Thinking…"), waiting: false, x: 0, y: 0, width: w)
                if let t = p.text?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
                    b.y += 6
                    let box = b.box(String(t.suffix(600)), font: style.callout, color: style.textFaint, width: w - 12, maxLines: 6)
                    b.place(box, x: 12, y: b.y)
                    b.y += box.frame.height
                }
            default:
                let text = tr("Preparing \(p.name ?? tr("tool call"))") + (p.size > 0 ? tr(" (\(p.size) bytes)") : "…")
                b.y = b.activity(text, waiting: false, x: 0, y: 0, width: w)
            }
        case .activity(let text, let waiting):
            b.y = b.activity(text, waiting: waiting, x: 0, y: 0, width: w)
        }
        let out = NativeRowLayout(input: input)
        out.height = ceil(b.y)
        out.ops = b.ops
        out.texts = b.texts
        out.scrollers = b.scrollers
        out.spinners = b.spinners
        out.hits = b.hits
        out.toggle = b.toggle
        out.hovers = b.hovers
        out.images = b.images
        out.markdown = parts
        if let parts {
            parts.ops = b.ops
            parts.texts = b.texts
            parts.scrollers = b.scrollers
            parts.hits = b.hits
        }
        out.dirtyFrom = b.dirtyFrom
        return out
    }

    /// A rough height for a row not laid out yet (TableTranscript's estimate).
    static func estimate(_ row: TableRow) -> CGFloat {
        switch row {
        case .item(let item):
            switch item.kind {
            case .assistant(let text): return 24 + CGFloat(text.count / 90) * 22
            case .user(let text, _): return 50 + CGFloat(min(text.count, 1600) / 80) * 22
            case .tool: return 280
            case .thinking: return 120
            default: return 32
            }
        case .empty: return 140
        default: return 30
        }
    }
}

/// Collects a row's drawing while laying it out, top to bottom.
struct NativeBuilder {
    let style: NativeStyle
    var y: CGFloat = 0
    var ops: [NativeOp] = []
    var texts: [NativeTextBox] = []
    var scrollers: [NativeScroller] = []
    var spinners: [CGRect] = []
    var hits: [NativeHit] = []
    var toggle: CGPoint?
    var dirtyFrom: CGFloat?
    var hovers = false
    var images: (rect: CGRect, height: CGFloat)?
    /// Where SwiftUI shows SearchText, matches of the query are marked (SearchHighlight).
    var search = SearchHighlight()

    init(style: NativeStyle) { self.style = style }

    private var theme: Theme { style.theme }

    // MARK: Pieces

    /// Lines as SwiftUI Text lays them out, `line` points each (NativeStyle.textLine) when given.
    static func paragraph(lineSpacing: CGFloat, breaks: NSLineBreakMode = .byWordWrapping, line: CGFloat? = nil) -> NSParagraphStyle {
        let p = NSMutableParagraphStyle()
        p.lineSpacing = lineSpacing
        p.lineBreakMode = breaks
        if let line {
            p.minimumLineHeight = line
            p.maximumLineHeight = line
        }
        return p
    }

    func attributed(_ s: String, font: NSFont, color: NSColor, lineSpacing: CGFloat = 0) -> NSAttributedString {
        NSAttributedString(string: s, attributes: [
            .font: font, .foregroundColor: color, .paragraphStyle: Self.paragraph(lineSpacing: lineSpacing, line: style.lineHeight(font)),
        ])
    }

    /// Plain text laid out at `width`; `search` where SwiftUI has SearchText.
    func box(_ s: String, font: NSFont, color: NSColor, lineSpacing: CGFloat = 0, width: CGFloat?, maxLines: Int = 0,
             search: Bool = false) -> NativeTextBox {
        let a = attributed(s, font: font, color: color, lineSpacing: lineSpacing)
        return NativeTextBox(search ? highlighted(a) : a, width: width, maxLines: maxLines)
    }

    /// The text with the search query's matches marked, as SearchHighlight marks them.
    func highlighted(_ s: NSAttributedString) -> NSAttributedString {
        guard !search.query.isEmpty else { return s }
        let ranges = TranscriptSearch.ranges(in: s.string, query: search.query)
        guard !ranges.isEmpty else { return s }
        let m = NSMutableAttributedString(attributedString: s)
        let background = search.selected ? style.searchSelected : style.searchMatch
        for r in ranges { m.addAttributes([.backgroundColor: background, .foregroundColor: style.searchText], range: r) }
        return m
    }

    /// Shows a text box at a point of the row.
    mutating func place(_ box: NativeTextBox, x: CGFloat, y: CGFloat) {
        box.frame.origin = CGPoint(x: x, y: y)
        ops.append(.text(texts.count))
        texts.append(box)
    }

    func attributedLabel(_ s: String, _ font: NSFont, _ color: NSColor) -> NSAttributedString {
        NSAttributedString(string: s, attributes: [
            .font: font, .foregroundColor: color, .paragraphStyle: Self.paragraph(lineSpacing: 0, breaks: .byTruncatingTail),
        ])
    }

    func labelSize(_ s: String, _ font: NSFont) -> CGSize {
        let w = (s as NSString).size(withAttributes: [.font: font]).width
        return CGSize(width: ceil(w), height: style.lineHeight(font))
    }

    /// One line of text, cut to `width`.
    @discardableResult
    mutating func label(_ s: String, _ font: NSFont, _ color: NSColor, at p: CGPoint, width: CGFloat,
                        truncation: NSLineBreakMode = .byTruncatingTail, search: Bool = false) -> CGSize {
        var a: NSAttributedString = NSAttributedString(string: s, attributes: [
            .font: font, .foregroundColor: color, .paragraphStyle: Self.paragraph(lineSpacing: 0, breaks: truncation),
        ])
        if search { a = highlighted(a) }
        let h = style.lineHeight(font)
        ops.append(.label(a, CGRect(x: p.x, y: p.y, width: max(0, width), height: h)))
        return CGSize(width: width, height: h)
    }

    /// A symbol centered on `center`; returns its size.
    @discardableResult
    mutating func symbol(_ name: String, size: CGFloat, weight: NSFont.Weight = .regular, color: NSColor,
                         center: CGPoint, rotation: CGFloat = 0) -> CGSize {
        guard let image = NativeSymbols.image(name, size: size, weight: weight) else { return .zero }
        let s = image.size
        ops.append(.symbol(image, CGRect(x: center.x - s.width / 2, y: center.y - s.height / 2, width: s.width, height: s.height),
                           color, rotation: rotation))
        return s
    }

    func symbolSize(_ name: String, size: CGFloat, weight: NSFont.Weight = .regular) -> CGSize {
        NativeSymbols.image(name, size: size, weight: weight)?.size ?? .zero
    }

    // MARK: Items

    mutating func item(_ item: TranscriptItem, _ input: NativeRowInput) {
        let w = input.width
        if !input.open {
            switch item.kind {
            case .tool(let use, let result) where use.name != "TodoWrite":
                y = line(.tool(name: use.name ?? tr("Tool"), input: use.input ?? .object([:]), result: result,
                               busy: input.busy, cwd: input.cwd), width: w)
                return
            case .thinking:
                y = line(.thinking, width: w)
                return
            default:
                break
            }
        }
        switch item.kind {
        case .user(let text, let images):
            y = user(text, images: images.count, status: Format.clock(item.time), open: input.open, x: 0, y: 0, width: w)
        case .assistant(let text):
            y = markdown(text, role: .body, x: 0, y: 0, width: w, reuse: nil).0
        case .thinking(let text):
            y = thinking(text, x: 0, width: w)
        case .tool(let use, let result):
            y = toolCard(use, result, open: input.open, busy: input.busy, cwd: input.cwd, x: 0, y: 0, width: w)
        case .system(let subtype, let text, let isError, _, _):
            y = system(subtype: subtype, text: text, isError: isError, open: input.open, width: w)
        case .result(let entry):
            y = result(entry, width: w)
        }
    }

    /// A collapsed tool call or thinking block, drawn as NativeLineCell draws it.
    mutating func line(_ line: NativeLine, width: CGFloat) -> CGFloat {
        let h = style.height(line)
        let rect = CGRect(x: 0, y: 0, width: width, height: h)
        let mid = h / 2
        let size = theme.size(.caption)
        let chevronSize = max(9, theme.size(.small) - 1)
        let chevron = symbolSize("chevron.right", size: chevronSize, weight: .semibold)
        hovers = true
        switch line {
        case .tool(let name, let input, let result, let busy, let cwd):
            ops.append(.hover(true, .fill(rect, style.hover.withAlphaComponent(0.6), radius: 6)))
            symbol(ToolInfo.icon(name), size: size - 1, color: style.tint(name).withAlphaComponent(0.8), center: CGPoint(x: 6 + 7, y: mid))
            var right = width - 6
            let chevronOps = ops.count
            symbol("chevron.right", size: chevronSize, weight: .semibold, color: style.textMuted,
                   center: CGPoint(x: right - chevron.width / 2, y: mid))
            ops[chevronOps] = .hover(true, ops[chevronOps])
            right -= chevron.width + 6
            if let result {
                let error = result.isError == true
                let icon = error ? "xmark.circle.fill" : "checkmark.circle.fill"
                let s = symbolSize(icon, size: size - 1)
                symbol(icon, size: size - 1, color: error ? style.danger : style.success.withAlphaComponent(0.85),
                       center: CGPoint(x: right - s.width / 2, y: mid))
                right -= max(s.width, 12) + 10
            } else if busy {
                spinners.append(CGRect(x: right - 12, y: mid - 6, width: 12, height: 12))
                right -= 12 + 10
            } else {
                let s = symbolSize("circle.dashed", size: size - 1)
                symbol("circle.dashed", size: size - 1, color: style.textFaint, center: CGPoint(x: right - s.width / 2, y: mid))
                right -= max(s.width, 12) + 10
            }
            // Long commands are cut in the middle anyway; laying out all of one costs more.
            var summary = ToolInfo.summary(name, input, cwd: cwd).replacingOccurrences(of: "\n", with: " ")
            if summary.count > 400 { summary = summary.prefix(200) + "…" + summary.suffix(200) }
            let summaryFont = ToolInfo.monoSummary(name) ? theme.nsMono(size - 0.5) : style.caption
            let middle = Self.paragraph(lineSpacing: 0, breaks: .byTruncatingMiddle)
            func text(_ summaryColor: NSColor) -> NSAttributedString {
                let t = NSMutableAttributedString(string: ToolInfo.title(name) + "  ", attributes: [
                    .font: style.captionMedium, .foregroundColor: style.textMuted, .paragraphStyle: middle,
                ])
                t.append(NSAttributedString(string: summary, attributes: [
                    .font: summaryFont, .foregroundColor: summaryColor, .paragraphStyle: middle,
                ]))
                return t
            }
            let resting = highlighted(text(style.textFaint))
            let lineH = max(style.lineHeight(style.captionMedium), style.lineHeight(summaryFont))
            let w = min(ceil(resting.size().width) + 1, max(0, right - 26))
            let r = CGRect(x: 26, y: (mid - lineH / 2).rounded(), width: w, height: lineH)
            ops.append(.hover(false, .label(resting, r)))
            ops.append(.hover(true, .label(highlighted(text(style.textMuted)), r)))
            hits.append(NativeHit(rect: rect, action: .setOpen(true), label: ToolInfo.title(name) + " " + summary))
            toggle = CGPoint(x: width / 2, y: mid)
        case .thinking:
            symbol("sparkle", size: size, color: style.textFaint, center: CGPoint(x: 6 + 7, y: mid))
            let title = labelSize(tr("Thinking"), style.caption)
            label(tr("Thinking"), style.caption, style.textFaint, at: CGPoint(x: 26, y: (mid - title.height / 2).rounded()), width: title.width + 1)
            let cx = 26 + title.width + 6
            symbol("chevron.right", size: chevronSize, weight: .semibold, color: style.textFaint,
                   center: CGPoint(x: cx + chevron.width / 2, y: mid))
            hits.append(NativeHit(rect: CGRect(x: 0, y: 0, width: cx + chevron.width + 6, height: h), action: .setOpen(true), label: tr("Thinking")))
            toggle = CGPoint(x: 13, y: mid)
        }
        return h
    }

    /// UserMessageView: images, then a bubble on the right, with the time or sending state below.
    mutating func user(_ raw: String, images: Int, status: String?, open: Bool, x: CGFloat, y y0: CGFloat, width: CGFloat) -> CGFloat {
        var cy = y0 + 4
        // The column right of the 48 pt spacer; its parts are 6 pt apart.
        var first = true
        func next() { if !first { cy += 6 }; first = false }
        if images > 0 {
            next()
            let h: CGFloat = images == 1 ? 240 : 150
            self.images = (CGRect(x: x + 48, y: cy, width: max(0, width - 48), height: h), h)
            cy += h
        }
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let long = text.count > 1600
        if !text.isEmpty {
            next()
            let shown = long && !open ? String(text.prefix(1600)) + "…" : text
            let maxText = width - 48 - 8 - 30
            let box = box(shown, font: style.body, color: style.userText, lineSpacing: theme.lineSpacing * 0.8, width: maxText,
                          search: true)
            var contentW = min(box.usedWidth, maxText)
            var contentH = box.frame.height
            let button = long ? labelSize(open ? tr("Collapse") : tr("Show all"),
                                          theme.nsText(theme.size(.caption), weight: .medium)) : .zero
            if long {
                contentW = max(contentW, button.width + 18)
                contentH += 8 + button.height + 7
            }
            let bw = contentW + 30, bh = contentH + 22
            let bx = x + width - bw
            let r = theme.bubbleRadius
            ops.append(.bubble(CGRect(x: bx, y: cy, width: bw, height: bh), fill: style.userBubble, stroke: style.userBubbleBorder,
                               radius: r, tail: theme.isPrimary ? r : 5))
            box.frame.size.width = contentW
            place(box, x: bx + 15, y: cy + 11)
            if long {
                // A ghost button (ThemedButtonStyle): a fill and darker text under the pointer.
                let by = cy + 11 + box.frame.height + 8
                let font = theme.nsText(theme.size(.caption), weight: .medium)
                let title = open ? tr("Collapse") : tr("Show all")
                let rect = CGRect(x: bx + 15, y: by, width: button.width + 18, height: button.height + 7)
                let index = hits.count
                ops.append(.hoverHit(index, true, .fill(rect, style.hover, radius: theme.controlRadius)))
                ops.append(.hoverHit(index, false, .label(attributedLabel(title, font, style.textMuted), CGRect(
                    x: bx + 15 + 9, y: by + 3.5, width: button.width, height: button.height))))
                ops.append(.hoverHit(index, true, .label(attributedLabel(title, font, style.text), CGRect(
                    x: bx + 15 + 9, y: by + 3.5, width: button.width, height: button.height))))
                hits.append(NativeHit(rect: rect, action: .setOpen(!open), label: title, hovers: true))
            }
            cy += bh
        }
        if let status {
            next()
            let size = labelSize(status, style.small)
            label(status, style.small, style.textFaint, at: CGPoint(x: x + width - 6 - size.width, y: cy), width: size.width)
            cy += size.height
        }
        return cy - y0
    }

    /// Opened thinking (collapsed ones are NativeLineCell): its line, then the text beside a bar.
    mutating func thinking(_ text: String, x: CGFloat, width: CGFloat) -> CGFloat {
        let line = style.thinkingLine
        let size = theme.size(.caption)
        let mid = line / 2
        symbol("sparkle", size: size, color: style.textFaint, center: CGPoint(x: x + 6 + 7, y: mid))
        let title = labelSize(tr("Thinking"), style.caption)
        label(tr("Thinking"), style.caption, style.textFaint, at: CGPoint(x: x + 26, y: mid - title.height / 2), width: title.width)
        let chevron = symbolSize("chevron.right", size: max(9, theme.size(.small) - 1), weight: .semibold)
        symbol("chevron.right", size: max(9, theme.size(.small) - 1), weight: .semibold, color: style.textFaint,
               center: CGPoint(x: x + 26 + title.width + 6 + chevron.width / 2, y: mid), rotation: 90)
        let headerWidth = 26 + title.width + 6 + chevron.width + 6
        hits.append(NativeHit(rect: CGRect(x: x, y: 0, width: headerWidth, height: line), action: .setOpen(false), label: tr("Thinking")))
        toggle = CGPoint(x: x + 13, y: mid)
        var cy = line + 8
        let box = box(text.trimmingCharacters(in: .whitespacesAndNewlines), font: style.callout, color: style.textMuted,
                      lineSpacing: theme.lineSpacing * 0.8, width: width - 12, search: true)
        ops.append(.fill(CGRect(x: x, y: cy, width: 2, height: box.frame.height), style.quoteBar, radius: 1))
        place(box, x: x + 12, y: cy)
        cy += box.frame.height
        return cy
    }

    /// SystemRow's plain form: an icon and the text in a capsule, at most four lines until clicked.
    mutating func system(subtype: String, text: String, isError: Bool, open: Bool, width: CGFloat) -> CGFloat {
        let icon: String
        switch subtype {
        case "compact_boundary": icon = "arrow.down.right.and.arrow.up.left"
        case "interrupted": icon = "stop.circle"
        case "local_command": icon = "terminal"
        case "api_error": icon = "exclamationmark.triangle"
        default: icon = "info.circle"
        }
        let color = isError ? style.danger : style.textMuted
        let iconSize = symbolSize(icon, size: theme.size(.caption))
        let box = box(text, font: style.caption, color: color, width: width - 20 - iconSize.width - 6, maxLines: open ? 0 : 4,
                      search: true)
        let lineH = style.lineHeight(style.caption)
        let textW = box.usedWidth
        let h = max(box.frame.height, lineH) + 10
        let w = min(width, 10 + iconSize.width + 6 + textW + 10)
        let x0 = subtype == "local_command" ? 0 : (width - w) / 2
        ops.append(.fill(CGRect(x: x0, y: 0, width: w, height: h),
                         isError ? style.danger.withAlphaComponent(0.1) : style.surfaceAlt.withAlphaComponent(0.8), radius: min(w, h) / 2))
        symbol(icon, size: theme.size(.caption), color: color, center: CGPoint(x: x0 + 10 + iconSize.width / 2, y: 5 + lineH / 2))
        box.frame.size.width = textW
        place(box, x: x0 + 10 + iconSize.width + 6, y: 5)
        hits.append(NativeHit(rect: box.frame, action: .setOpen(!open), overText: true))
        return h
    }

    /// ResultRow: "Turn finished" between two rules, or an error.
    mutating func result(_ entry: Entry, width: CGFloat) -> CGFloat {
        if entry.isError == true, let t = entry.text, !t.isEmpty {
            let icon = symbolSize("xmark.octagon", size: theme.size(.caption))
            let box = box(t, font: style.caption, color: style.danger, width: width - icon.width - 6, search: true)
            symbol("xmark.octagon", size: theme.size(.caption), color: style.danger,
                   center: CGPoint(x: icon.width / 2, y: style.lineHeight(style.caption) / 2))
            place(box, x: icon.width + 6, y: 0)
            return box.frame.height
        }
        let parts = [Format.duration(entry.durationMs), Format.cost(entry.costUsd).map { tr("total ") + $0 }].compactMap { $0 }
        guard !parts.isEmpty else { return 0 }
        let text = tr("Turn finished · ") + parts.joined(separator: " · ")
        let size = labelSize(text, style.small)
        let icon = symbolSize("checkmark.seal", size: theme.size(.small))
        let h = max(size.height, icon.height)
        let mid = h / 2
        let contentW = icon.width + 5 + size.width
        let ruleW = max(0, (width - contentW - 16) / 2)
        ops.append(.fill(CGRect(x: 0, y: (mid - 0.5).rounded(), width: ruleW, height: 1), style.border, radius: 0))
        ops.append(.fill(CGRect(x: width - ruleW, y: (mid - 0.5).rounded(), width: ruleW, height: 1), style.border, radius: 0))
        let cx = ruleW + 8
        symbol("checkmark.seal", size: theme.size(.small), color: style.textFaint, center: CGPoint(x: cx + icon.width / 2, y: mid))
        label(text, style.small, style.textFaint, at: CGPoint(x: cx + icon.width + 5, y: mid - size.height / 2), width: size.width)
        return h
    }

    /// ActivityRow: a spinner (or a raised hand) and a line in a capsule.
    mutating func activity(_ text: String, waiting: Bool, x: CGFloat, y y0: CGFloat, width: CGFloat) -> CGFloat {
        let lineH = style.lineHeight(style.callout)
        let h = max(16, lineH) + 12
        let mid = y0 + h / 2
        let size = labelSize(text, style.callout)
        let textW = min(size.width, width - 12 - 16 - 8 - 12)
        let w = 12 + 16 + 8 + textW + 12
        ops.append(.fill(CGRect(x: x, y: y0, width: w, height: h), style.surfaceAlt, radius: h / 2))
        if waiting {
            symbol("hand.raised.fill", size: theme.size(.body), color: style.warning, center: CGPoint(x: x + 12 + 8, y: mid))
        } else {
            spinners.append(CGRect(x: x + 12, y: mid - 8, width: 16, height: 16))
        }
        label(text, style.callout, style.textMuted, at: CGPoint(x: x + 36, y: mid - lineH / 2), width: textW, search: true)
        return h
    }

    // MARK: Markdown

    /// MarkdownView: flowing text runs and blocks, stacked. With `reuse`
    /// (the same message, shorter), unchanged parts keep their layout and the
    /// last text run is extended in place. Returns the height, the parts and
    /// the y below which the drawing changed.
    mutating func markdown(_ text: String, role: TextRole, x: CGFloat, y y0: CGFloat, width: CGFloat,
                           reuse: NativeMarkdownParts?) -> (CGFloat, NativeMarkdownParts, CGFloat?) {
        let blocks = MarkdownParser.parse(text)
        // Group as MarkdownAttributed.segments does: runs of flowing blocks, and blocks on their own.
        var groups: [[MDBlock]] = []
        var run: [MDBlock] = []
        for b in blocks {
            if MarkdownAttributed.isFlow(b) { run.append(b) } else {
                if !run.isEmpty { groups.append(run); run = [] }
                groups.append([b])
            }
        }
        if !run.isEmpty { groups.append(run) }

        let old = reuse?.parts ?? []
        let parts = NativeMarkdownParts()
        var dirty: CGFloat?
        let spacing = theme.size(role) * 0.75
        var cy = y0
        for (i, group) in groups.enumerated() {
            if i > 0 { cy += spacing }
            let top = cy
            let marks = (ops.count, texts.count, scrollers.count, hits.count)
            defer {
                parts.spans.append(NativeMarkdownParts.Span(top: top, height: cy - top, ops: marks.0..<ops.count, texts: marks.1..<texts.count,
                                                            scrollers: marks.2..<scrollers.count, hits: marks.3..<hits.count))
            }
            let previous = i < old.count ? old[i] : nil
            var changed = true
            if MarkdownAttributed.isFlow(group[0]) {
                let box: NativeTextBox
                if case .flow(let blocks, let b)? = previous {
                    box = b
                    if blocks != group {
                        // Changed from its first changed line down, not from its top.
                        let y = box.update(highlighted(linked(MarkdownAttributed.build(group, theme: theme, role: role))))
                        dirty = min(dirty ?? .infinity, top + y)
                    }
                    changed = false
                } else {
                    box = NativeTextBox(highlighted(linked(MarkdownAttributed.build(group, theme: theme, role: role))), width: width,
                                        linkColor: style.link)
                }
                parts.parts.append(.flow(group, box))
                place(box, x: x, y: cy)
                cy += box.frame.height
            } else if case .code(let lang, let code) = group[0] {
                var box: NativeTextBox?
                if case .code(let oldLang, let b)? = previous, oldLang == lang {
                    let y = b.update(codeText(code))
                    if y < b.frame.height || b.storage.length != (code as NSString).length { dirty = min(dirty ?? .infinity, top + 29 + 11 + y) }
                    changed = false
                    box = b
                }
                let b = box ?? NativeTextBox(codeText(code), width: nil)
                parts.parts.append(.code(lang: lang, b))
                cy += codeBlock(lang: lang, code: code, box: b, x: x, y: cy, width: width)
            } else {
                if case .other(let b)? = previous, b == group[0] { changed = false }
                parts.parts.append(.other(group[0]))
                if !changed, let reuse, i < reuse.spans.count, reuse.spans[i].top == cy {
                    // The same block at the same place (tables are costly to lay out): its drawing as it was.
                    let span = reuse.spans[i]
                    let shift = texts.count - span.texts.lowerBound
                    for op in reuse.ops[span.ops] {
                        if case .text(let t) = op { ops.append(.text(t + shift)) } else { ops.append(op) }
                    }
                    texts += reuse.texts[span.texts]
                    scrollers += reuse.scrollers[span.scrollers]
                    hits += reuse.hits[span.hits]
                    cy += span.height
                } else {
                    cy += block(group[0], role: role, x: x, y: cy, width: width)
                }
            }
            if changed, reuse != nil { dirty = min(dirty ?? .infinity, top) }
        }
        if old.count > groups.count { dirty = min(dirty ?? .infinity, cy) }
        return (cy - y0, parts, reuse == nil ? nil : dirty)
    }

    /// Links in the link color: drawn without a text view, which would add it.
    private func linked(_ s: NSAttributedString) -> NSAttributedString {
        var hasLink = false
        s.enumerateAttribute(.link, in: NSRange(location: 0, length: s.length)) { v, _, stop in
            if v != nil { hasLink = true; stop.pointee = true }
        }
        guard hasLink else { return s }
        let m = NSMutableAttributedString(attributedString: s)
        s.enumerateAttribute(.link, in: NSRange(location: 0, length: s.length)) { v, range, _ in
            guard let v else { return }
            m.removeAttribute(.link, range: range)
            m.addAttributes([.nativeLink: v, .foregroundColor: style.link], range: range)
        }
        return m
    }

    private func codeText(_ code: String) -> NSAttributedString {
        highlighted(attributed(code, font: style.mono, color: style.text, lineSpacing: theme.monoLineSpacing))
    }

    /// CodeBlockView: a header with the language and Copy, the code below, scrolling sideways when wide.
    mutating func codeBlock(lang: String, code: String, box: NativeTextBox, x: CGFloat, y y0: CGFloat, width: CGFloat) -> CGFloat {
        let header: CGFloat = 28
        let codeH = box.frame.height + 22
        let total = header + 1 + codeH
        let rect = CGRect(x: x, y: y0, width: width, height: total)
        let radius = theme.controlRadius
        ops.append(.clip(rect, radius: radius))
        ops.append(.fill(rect, style.code, radius: 0))
        ops.append(.fill(CGRect(x: x, y: y0, width: width, height: header), style.codeHeader, radius: 0))
        ops.append(.fill(CGRect(x: x, y: y0 + header, width: width, height: 1), style.border.withAlphaComponent(0.7), radius: 0))
        let mid = y0 + header / 2
        let small = theme.size(.small)
        let icon = symbol("chevron.left.forwardslash.chevron.right", size: small, color: style.textFaint, center: CGPoint(x: x + 12 + 7, y: mid))
        let name = lang.isEmpty ? "code" : lang
        let nameSize = labelSize(name, style.monoHeader)
        label(name, style.monoHeader, style.textFaint, at: CGPoint(x: x + 12 + max(icon.width, 14) + 6, y: mid - nameSize.height / 2),
              width: nameSize.width)
        // An icon button (IconButtonStyle): muted, darker with a fill under the pointer; "Copied" for a moment after.
        let copy = labelSize(tr("Copy"), style.small)
        let copyIcon = symbolSize("doc.on.doc", size: small)
        let buttonW = 6 + copyIcon.width + 4 + copy.width + 6
        let bx = x + width - 6 - buttonW
        let index = hits.count
        let buttonRect = CGRect(x: bx, y: mid - 10, width: buttonW, height: 20)
        ops.append(.hoverHit(index, true, .fill(buttonRect, style.hover, radius: theme.controlRadius - 2)))
        for (on, color) in [(false, style.textMuted), (true, style.text)] {
            let mark = ops.count
            symbol("doc.on.doc", size: small, color: color, center: CGPoint(x: bx + 6 + copyIcon.width / 2, y: mid))
            label(tr("Copy"), style.small, color, at: CGPoint(x: bx + 6 + copyIcon.width + 4, y: mid - copy.height / 2), width: copy.width)
            for k in mark..<ops.count { ops[k] = .hoverHit(index, on, ops[k]) }
        }
        var feedback = NativeBuilder(style: style)
        let copied = labelSize(tr("Copied"), style.small)
        let check = feedback.symbolSize("checkmark", size: small)
        let fw = 6 + check.width + 4 + copied.width + 6
        let fx = buttonW - fw
        feedback.ops.append(.fill(CGRect(x: min(0, fx) - 2, y: 0, width: max(buttonW, fw) + 2, height: 20), style.codeHeader, radius: 0))
        feedback.symbol("checkmark", size: small, color: style.success, center: CGPoint(x: fx + 6 + check.width / 2, y: 10))
        feedback.label(tr("Copied"), style.small, style.success, at: CGPoint(x: fx + 6 + check.width + 4, y: 10 - copied.height / 2),
                       width: copied.width)
        hits.append(NativeHit(rect: buttonRect, action: .copy(code), label: tr("Copy code"), tooltip: tr("Copy code"),
                              hovers: true, feedback: feedback.ops))
        ops.append(.unclip)
        ops.append(.stroke(rect, style.border, radius: radius))
        let area = CGRect(x: x + 1, y: y0 + header + 1, width: width - 2, height: codeH)
        let contentW = box.frame.width + 28
        if contentW > area.width {
            box.frame.origin = CGPoint(x: 13, y: 11)
            scrollers.append(NativeScroller(frame: area, vertical: false, text: box, contentSize: CGSize(width: contentW - 2, height: codeH)))
        } else {
            place(box, x: x + 14, y: y0 + header + 1 + 11)
        }
        return total
    }

    /// MarkdownBlockView: quotes, tables and rules.
    mutating func block(_ block: MDBlock, role: TextRole, x: CGFloat, y y0: CGFloat, width: CGFloat) -> CGFloat {
        let size = theme.size(role)
        switch block {
        case .quote(let s):
            let a = MarkdownAttributed.inline(s, theme: theme, size: size, color: style.textMuted,
                                              paragraph: Self.paragraph(lineSpacing: theme.lineSpacing, line: style.lineHeight(theme.nsText(size))))
            let box = NativeTextBox(highlighted(linked(a)), width: width - 28, linkColor: style.link)
            let h = box.frame.height + 18
            ops.append(.fill(CGRect(x: x, y: y0, width: width, height: h), style.quoteBackground, radius: theme.controlRadius - 2))
            ops.append(.fill(CGRect(x: x, y: y0, width: 3, height: h), style.quoteBar, radius: 1.5))
            place(box, x: x + 16, y: y0 + 9)
            return h
        case .table(let rows):
            return table(rows, role: role, x: x, y: y0, width: width)
        case .rule:
            ops.append(.fill(CGRect(x: x, y: y0 + size * 0.4, width: width, height: 1), style.border, radius: 0))
            return 1 + 2 * size * 0.4
        case .code(let lang, let code):
            return codeBlock(lang: lang, code: code, box: NativeTextBox(codeText(code), width: nil), x: x, y: y0, width: width)
        case .paragraph, .heading, .list:
            return 0
        }
    }

    /// MarkdownTable's columns: their natural widths when they all fit (its first, fixed-size
    /// grid); else its second grid's, whose cells all fill what they are offered: equal shares.
    static func columnWidths(natural: [CGFloat], width: CGFloat) -> [CGFloat] {
        guard natural.reduce(0, +) > width, !natural.isEmpty else { return natural }
        return natural.map { _ in width / CGFloat(natural.count) }
    }

    /// MarkdownTable: columns at their natural widths when they fit, else shrunk and wrapped.
    mutating func table(_ rows: [[String]], role: TextRole, x: CGFloat, y y0: CGFloat, width: CGFloat) -> CGFloat {
        let columns = rows.map(\.count).max() ?? 0
        guard columns > 0 else { return 0 }
        let size = theme.size(role == .body ? .callout : role)
        let p = Self.paragraph(lineSpacing: theme.lineSpacing * 0.5, line: style.lineHeight(theme.nsText(size)))
        let cells: [[NSAttributedString]] = rows.enumerated().map { ri, row in
            (0..<columns).map { ci in
                highlighted(linked(MarkdownAttributed.inline(ci < row.count ? row[ci] : "", theme: theme, size: size,
                                                             color: ri == 0 ? style.heading : style.text, paragraph: p,
                                                             weight: ri == 0 ? .semibold : .regular)))
            }
        }
        var natural = [CGFloat](repeating: 0, count: columns)
        for row in cells {
            for (ci, cell) in row.enumerated() {
                natural[ci] = max(natural[ci], ceil(cell.boundingRect(with: CGSize(width: 100_000, height: 100_000),
                                                                      options: [.usesLineFragmentOrigin]).width) + 24)
            }
        }
        let widths = NativeBuilder.columnWidths(natural: natural, width: width)
        let tableW = min(widths.reduce(0, +), width)
        let mark = ops.count
        var cy = y0
        var rowRects: [CGRect] = []
        for (ri, row) in cells.enumerated() {
            var boxes: [NativeTextBox] = []
            var h: CGFloat = 0
            for (ci, cell) in row.enumerated() {
                let box = NativeTextBox(cell, width: max(1, widths[ci] - 24), linkColor: style.link)
                boxes.append(box)
                h = max(h, box.frame.height)
            }
            let rowH = h + 14
            rowRects.append(CGRect(x: x, y: cy, width: tableW, height: rowH))
            var cx = x
            for (ci, box) in boxes.enumerated() {
                place(box, x: cx + 12, y: cy + 7)
                if ci > 0 { ops.append(.fill(CGRect(x: cx, y: cy, width: 1, height: rowH), style.border.withAlphaComponent(0.6), radius: 0)) }
                cx += widths[ci]
            }
            cy += rowH
            if ri < cells.count - 1 {
                ops.append(.fill(CGRect(x: x, y: cy, width: tableW, height: 1), style.border.withAlphaComponent(ri == 0 ? 1 : 0.6), radius: 0))
                cy += 1
            }
        }
        let rect = CGRect(x: x, y: y0, width: tableW, height: cy - y0)
        var backgrounds: [NativeOp] = [.clip(rect, radius: theme.controlRadius)]
        for (ri, r) in rowRects.enumerated() {
            backgrounds.append(.fill(r, ri == 0 ? style.tableHeader : (ri % 2 == 0 ? style.tableRowAlt : style.tableRow), radius: 0))
        }
        ops.insert(contentsOf: backgrounds, at: mark)
        ops.append(.unclip)
        ops.append(.stroke(rect, style.border, radius: theme.controlRadius))
        return cy - y0
    }

    // MARK: Tool cards

    /// ToolCallView as a card: opened, or a TodoWrite (always a card, its list showing while closed).
    mutating func toolCard(_ use: Block, _ result: Block?, open: Bool, busy: Bool, cwd: String?, x: CGFloat, y y0: CGFloat,
                           width: CGFloat) -> CGFloat {
        let name = use.name ?? tr("Tool")
        let input = use.input ?? .object([:])
        let error = result?.isError == true
        let mark = ops.count
        // Header: [tile] title summary … status chevron
        let tile = 22 * min(theme.scale, 1.25)
        let lineH = style.lineHeight(style.calloutSemibold)
        let headerH = max(tile, lineH) + 14
        let mid = y0 + headerH / 2
        let tint = style.tint(name)
        if !open {
            // A closed card's header highlights under the pointer, as a line does.
            hovers = true
            ops.append(.hover(true, .fill(CGRect(x: x, y: y0, width: width, height: headerH), style.hover.withAlphaComponent(0.6), radius: 6)))
        }
        ops.append(.fill(CGRect(x: x + 10, y: mid - tile / 2, width: tile, height: tile), tint.withAlphaComponent(0.13), radius: tile * 0.28))
        symbol(ToolInfo.icon(name), size: tile * 0.55, weight: .medium, color: tint, center: CGPoint(x: x + 10 + tile / 2, y: mid))
        var cx = x + 10 + tile + 9
        let title = ToolInfo.title(name)
        let titleSize = labelSize(title, style.calloutSemibold)
        label(title, style.calloutSemibold, style.text, at: CGPoint(x: cx, y: mid - titleSize.height / 2), width: titleSize.width, search: true)
        cx += titleSize.width + 9
        var right = x + width - 10
        let chevron = symbolSize("chevron.right", size: max(9, theme.size(.small) - 1), weight: .semibold)
        symbol("chevron.right", size: max(9, theme.size(.small) - 1), weight: .semibold, color: style.textFaint,
               center: CGPoint(x: right - chevron.width / 2, y: mid), rotation: open ? 90 : 0)
        right -= chevron.width + 9
        let statusSize = theme.size(.body)
        if let result {
            let icon = result.isError == true ? "xmark.circle.fill" : "checkmark.circle.fill"
            let color = result.isError == true ? style.danger : style.success.withAlphaComponent(0.85)
            let s = symbol(icon, size: statusSize, color: color, center: CGPoint(x: right - symbolSize(icon, size: statusSize).width / 2, y: mid))
            right -= s.width + 22
        } else if busy {
            spinners.append(CGRect(x: right - 12, y: mid - 6, width: 12, height: 12))
            right -= 12 + 22
        } else {
            let s = symbol("circle.dashed", size: statusSize, color: style.textFaint,
                           center: CGPoint(x: right - symbolSize("circle.dashed", size: statusSize).width / 2, y: mid))
            right -= s.width + 22
        }
        var summary = ToolInfo.summary(name, input, cwd: cwd).replacingOccurrences(of: "\n", with: " ")
        if summary.count > 400 { summary = summary.prefix(200) + "…" + summary.suffix(200) }
        let summaryFont = ToolInfo.monoSummary(name) ? theme.nsMono(theme.size(.callout) - 0.5) : style.callout
        let available = max(0, right - cx)
        let summaryW = min(labelSize(summary, summaryFont).width, available)
        label(summary, summaryFont, style.textMuted, at: CGPoint(x: cx, y: mid - style.lineHeight(summaryFont) / 2), width: summaryW,
              truncation: .byTruncatingMiddle, search: true)
        hits.append(NativeHit(rect: CGRect(x: x, y: y0, width: width, height: headerH), action: .setOpen(!open),
                              label: title + " " + summary))
        toggle = CGPoint(x: x + width / 2, y: mid)
        var cy = y0 + headerH
        ops.append(.fill(CGRect(x: x, y: cy, width: width, height: 1), style.border, radius: 0))
        cy += 1
        if open {
            let bodyTop = cy
            let bodyMark = ops.count
            cy += 12
            cy += toolInput(name, input, cwd: cwd, x: x + 12, y: cy, width: width - 24)
            if let result {
                cy += 8
                cy += detailLabel(error ? tr("Error") : tr("Result"), tint: error ? style.danger : nil, x: x + 12, y: cy, width: width - 24)
                cy += 5
                let text = (result.text ?? "") + (result.truncated == true ? tr("\n… (truncated)") : "")
                cy += monoBox(text, maxHeight: 320, tint: error ? style.danger : nil, x: x + 12, y: cy, width: width - 24)
            }
            cy += 12
            ops.insert(.fill(CGRect(x: x, y: bodyTop, width: width, height: cy - bodyTop), style.surfaceAlt.withAlphaComponent(0.55), radius: 0),
                       at: bodyMark)
        } else {
            cy += 12
            cy += todoList(input, x: x + 12, y: cy, width: width - 24)
            cy += 12
        }
        let card = CGRect(x: x, y: y0, width: width, height: cy - y0)
        ops.insert(contentsOf: [.clip(card, radius: theme.cardRadius), .fill(card, style.surface, radius: 0)], at: mark)
        ops.append(.unclip)
        ops.append(.stroke(card, error ? style.danger.withAlphaComponent(0.45) : style.border, radius: theme.cardRadius))
        return cy - y0
    }

    /// DetailLabel: small uppercase semibold text.
    mutating func detailLabel(_ text: String, tint: NSColor?, x: CGFloat, y: CGFloat, width: CGFloat) -> CGFloat {
        let l = text.uppercased()
        let s = labelSize(l, style.smallSemibold)
        label(l, style.smallSemibold, tint ?? style.textFaint, at: CGPoint(x: x, y: y), width: min(s.width, width), search: true)
        return s.height
    }

    /// ToolInputView, for the tools drawn here (Task, Agent, ExitPlanMode and questions are SwiftUI rows, see NativeHosted).
    mutating func toolInput(_ name: String, _ input: JSONValue, cwd: String?, x: CGFloat, y y0: CGFloat, width: CGFloat) -> CGFloat {
        var cy = y0
        switch name {
        case "Bash":
            cy += monoBox("$ " + (input["command"]?.string ?? ""), maxHeight: 200, tint: nil, x: x, y: cy, width: width)
        case "Edit":
            path(input, cwd: cwd, x: x, y: &cy, width: width)
            cy += 4
            diff(input["old_string"]?.string ?? "", input["new_string"]?.string ?? "", x: x, y: &cy, width: width)
        case "MultiEdit":
            path(input, cwd: cwd, x: x, y: &cy, width: width)
            for e in input["edits"]?.array ?? [] {
                cy += 4
                diff(e["old_string"]?.string ?? "", e["new_string"]?.string ?? "", x: x, y: &cy, width: width)
            }
        case "Write":
            path(input, cwd: cwd, x: x, y: &cy, width: width)
            cy += 4
            cy += monoBox(input["content"]?.string ?? "", maxHeight: 240, tint: style.success, x: x, y: cy, width: width)
        case "Read":
            path(input, cwd: cwd, x: x, y: &cy, width: width)
        case "TodoWrite":
            cy += todoList(input, x: x, y: cy, width: width)
        default:
            cy += monoBox(input.pretty, maxHeight: 200, tint: nil, x: x, y: cy, width: width)
        }
        return cy - y0
    }

    /// TodoList: a status mark and the item, one under the other.
    mutating func todoList(_ input: JSONValue, x: CGFloat, y y0: CGFloat, width: CGFloat) -> CGFloat {
        var cy = y0
        let size = theme.size(.callout)
        let lineH = style.lineHeight(style.callout)
        for (i, t) in (input["todos"]?.array ?? []).enumerated() {
            if i > 0 { cy += 6 }
            let status = t["status"]?.string ?? "pending"
            let icon = status == "completed" ? "checkmark.circle.fill" : status == "in_progress" ? "circle.inset.filled" : "circle"
            let color = status == "completed" ? style.success : status == "in_progress" ? style.running : style.textFaint
            let iconSize = symbolSize(icon, size: size)
            symbol(icon, size: size, color: color, center: CGPoint(x: x + iconSize.width / 2, y: cy + lineH / 2))
            let text = status == "in_progress" ? (t["activeForm"]?.string ?? t["content"]?.string ?? "") : (t["content"]?.string ?? "")
            var attrs: [NSAttributedString.Key: Any] = [
                .paragraphStyle: Self.paragraph(lineSpacing: 0, line: lineH),
                .font: status == "in_progress" ? theme.nsText(size, weight: .medium) : style.callout,
                .foregroundColor: status == "completed" ? style.textMuted : style.text,
            ]
            if status == "completed" {
                attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                attrs[.strikethroughColor] = style.textFaint
            }
            let box = NativeTextBox(highlighted(NSAttributedString(string: text, attributes: attrs)), width: max(1, width - iconSize.width - 8))
            place(box, x: x + iconSize.width + 8, y: cy)
            cy += max(lineH, box.frame.height)
        }
        return cy - y0
    }

    /// The file a tool works on, with an icon.
    private mutating func path(_ input: JSONValue, cwd: String?, x: CGFloat, y cy: inout CGFloat, width: CGFloat) {
        let font = theme.nsMono(theme.size(.caption))
        let icon = symbolSize("doc", size: theme.size(.caption))
        let lineH = style.lineHeight(font)
        symbol("doc", size: theme.size(.caption), color: style.textMuted, center: CGPoint(x: x + icon.width / 2, y: cy + lineH / 2))
        let box = box(input["file_path"]?.string.map { Format.path($0, cwd: cwd) } ?? "", font: font, color: style.textMuted,
                      width: width - icon.width - 6, search: true)
        place(box, x: x + icon.width + 6, y: cy)
        cy += max(lineH, box.frame.height)
    }

    /// DiffView: the old text over the new.
    private mutating func diff(_ old: String, _ new: String, x: CGFloat, y cy: inout CGFloat, width: CGFloat) {
        func prefixed(_ s: String, _ p: String) -> String {
            s.split(separator: "\n", omittingEmptySubsequences: false).map { p + $0 }.joined(separator: "\n")
        }
        if !old.isEmpty {
            cy += monoBox(prefixed(old, "- "), maxHeight: 180, tint: style.danger, x: x, y: cy, width: width)
            cy += 3
        }
        cy += monoBox(prefixed(new, "+ "), maxHeight: 180, tint: style.success, x: x, y: cy, width: width)
    }

    /// MonoBox: wrapped monospaced text in a box, scrolling when taller than `maxHeight`.
    mutating func monoBox(_ text: String, maxHeight: CGFloat, tint: NSColor?, x: CGFloat, y y0: CGFloat, width: CGFloat) -> CGFloat {
        let box = box(text.isEmpty ? " " : text, font: style.monoSmall, color: style.text, lineSpacing: theme.monoLineSpacing,
                      width: width - 20, search: true)
        let contentH = box.frame.height + 16
        let h = min(contentH, maxHeight * theme.scale)
        let rect = CGRect(x: x, y: y0, width: width, height: h)
        let radius = theme.controlRadius - 2
        ops.append(.fill(rect, tint?.withAlphaComponent(0.10) ?? style.code, radius: radius))
        ops.append(.stroke(rect, tint?.withAlphaComponent(0.25) ?? style.border.withAlphaComponent(0.7), radius: radius))
        if contentH > h {
            // The scroller sits inside the border; the text keeps its place within the box.
            box.frame.origin = CGPoint(x: 9, y: 7)
            scrollers.append(NativeScroller(frame: rect.insetBy(dx: 1, dy: 1), vertical: true, text: box,
                                            contentSize: CGSize(width: width - 2, height: contentH - 2)))
        } else {
            place(box, x: x + 10, y: y0 + 8)
        }
        return h
    }
}

extension MarkdownAttributed {
    /// Builds the fonts a message can use once on the main thread, so
    /// building messages off it finds them made.
    @MainActor
    static func prewarm(_ theme: Theme) {
        let sample = "# a *b* **c** ***d***\n\n## a *b* **c**\n\n### a *b* **c**\n\n#### a *b* **c**\n\n"
            + "a *b* **c** ***d*** `e`\n\n- a *b* **c**\n1. a *b* **c**"
        for role in [TextRole.body, .callout] {
            _ = segments(MarkdownParser.parse(sample), theme: theme, role: role)
        }
    }
}
#endif
