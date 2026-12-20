import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Paragraphs, headings and lists of one message are drawn as a single
// read-only text view (NSTextView / UITextView), so a selection can run
// across them (separate SwiftUI Text views each keep their own selection).
// Code blocks, quotes and tables stay separate views.

/// One piece of a rendered message: a run of flowing text, or a block view.
enum MDSegment {
    case flow(NSAttributedString)
    case block(MDBlock)
}

extension Theme {
    func nsText(_ size: CGFloat, weight: PlatformFont.Weight = .regular) -> PlatformFont {
        if isPrimary, Fonts.inter {
            #if os(macOS)
            let d = NSFontDescriptor(fontAttributes: [.family: "Inter"])
                .addingAttributes([.traits: [NSFontDescriptor.TraitKey.weight: weight]])
            if let f = NSFont(descriptor: d, size: size) { return f }
            #else
            let d = UIFontDescriptor(fontAttributes: [.family: "Inter"])
                .addingAttributes([.traits: [UIFontDescriptor.TraitKey.weight: weight]])
            return UIFont(descriptor: d, size: size)
            #endif
        }
        return .systemFont(ofSize: size, weight: weight)
    }

    func nsMono(_ size: CGFloat) -> PlatformFont {
        if isPrimary, let name = Fonts.cascadia, let f = PlatformFont(name: name, size: size) { return f }
        return .monospacedSystemFont(ofSize: size, weight: .regular)
    }
}

enum MarkdownAttributed {
    static func isFlow(_ b: MDBlock) -> Bool {
        switch b {
        case .paragraph, .heading, .list: return true
        default: return false
        }
    }

    /// Groups blocks into flow runs and standalone blocks.
    static func segments(_ blocks: [MDBlock], theme: Theme, role: TextRole) -> [MDSegment] {
        var out: [MDSegment] = []
        var run: [MDBlock] = []
        func flush() {
            if !run.isEmpty { out.append(.flow(build(run, theme: theme, role: role))) }
            run = []
        }
        for b in blocks {
            if isFlow(b) { run.append(b) } else { flush(); out.append(.block(b)) }
        }
        flush()
        return out
    }

    static func build(_ blocks: [MDBlock], theme: Theme, role: TextRole) -> NSAttributedString {
        let size = theme.size(role)
        let out = NSMutableAttributedString()
        let text = PlatformColor(theme.c.text)
        let gap = size * 0.75
        for (bi, block) in blocks.enumerated() {
            let last = bi == blocks.count - 1
            switch block {
            case .paragraph(let s):
                let p = paragraphStyle(theme, after: last ? 0 : gap)
                out.append(inline(s, theme: theme, size: size, color: text, paragraph: p))
                if !last { out.append(newline(p)) }
            case .heading(let level, let s):
                let r: TextRole = level == 1 ? .h1 : level == 2 ? .h2 : level == 3 ? .h3 : .h4
                let hs = theme.size(r)
                let p = paragraphStyle(theme, before: bi == 0 ? 0 : (level <= 2 ? size * 0.6 : size * 0.3), after: last ? 0 : size * 0.45)
                out.append(inline(s, theme: theme, size: hs, color: PlatformColor(theme.c.heading), paragraph: p,
                                  weight: theme.isPrimary ? .semibold : .bold))
                if !last { out.append(newline(p)) }
            case .list(let items):
                for (ii, item) in items.enumerated() {
                    let lastItem = ii == items.count - 1
                    let indent = CGFloat(item.indent) * 20 + 2
                    let markerWidth: CGFloat = item.marker.count > 1 || item.checked != nil ? size * 1.5 : size * 1.1
                    let p = paragraphStyle(theme, after: lastItem ? (last ? 0 : gap) : size * 0.4)
                    p.firstLineHeadIndent = indent
                    p.headIndent = indent + markerWidth
                    p.tabStops = [NSTextTab(textAlignment: .left, location: indent + markerWidth, options: [:])]
                    let marker: String
                    if let checked = item.checked { marker = checked ? "☑" : "☐" } else { marker = item.marker }
                    out.append(NSAttributedString(string: marker + "\t", attributes: [
                        .font: theme.nsText(size, weight: .semibold),
                        .foregroundColor: PlatformColor(item.checked == true ? theme.c.success : theme.c.listMarker),
                        .paragraphStyle: p,
                    ]))
                    let body = inline(item.text, theme: theme, size: size, color: text, paragraph: p)
                    if item.checked == true {
                        let m = NSMutableAttributedString(attributedString: body)
                        m.addAttribute(.strikethroughStyle, value: NSUnderlineStyle.single.rawValue, range: NSRange(location: 0, length: m.length))
                        m.addAttribute(.foregroundColor, value: PlatformColor(theme.c.textMuted), range: NSRange(location: 0, length: m.length))
                        out.append(m)
                    } else {
                        out.append(body)
                    }
                    if !(last && lastItem) { out.append(newline(p)) }
                }
            default:
                break
            }
        }
        return out
    }

    private static func paragraphStyle(_ theme: Theme, before: CGFloat = 0, after: CGFloat) -> NSMutableParagraphStyle {
        let p = NSMutableParagraphStyle()
        p.lineSpacing = theme.lineSpacing
        p.paragraphSpacingBefore = before
        p.paragraphSpacing = after
        return p
    }

    private static func newline(_ p: NSParagraphStyle) -> NSAttributedString {
        NSAttributedString(string: "\n", attributes: [.paragraphStyle: p])
    }

    private struct InlineKey: Hashable {
        var text: String
        var style: ThemeStyle
        var size: CGFloat
        var weight: CGFloat
        var color: PlatformColor
        var paragraph: NSParagraphStyle
    }

    private static let inlineLock = NSLock()
    nonisolated(unsafe) private static var inlineCache: [InlineKey: NSAttributedString] = [:]

    /// Inline Markdown (bold, italic, code, links, strikethrough) as text attributes.
    /// Remembered: a streaming message builds all of its paragraphs again for
    /// each chunk, and parsing them was most of the work.
    static func inline(_ s: String, theme: Theme, size: CGFloat, color: PlatformColor, paragraph: NSParagraphStyle,
                       weight: PlatformFont.Weight = .regular) -> NSAttributedString {
        guard s.utf8.count < 20_000 else { return makeInline(s, theme: theme, size: size, color: color, paragraph: paragraph, weight: weight) }
        let key = InlineKey(text: s, style: theme.style, size: size, weight: weight.rawValue, color: color, paragraph: paragraph)
        inlineLock.lock()
        let cached = inlineCache[key]
        inlineLock.unlock()
        if let cached { return cached }
        let made = makeInline(s, theme: theme, size: size, color: color, paragraph: paragraph, weight: weight)
        inlineLock.lock()
        if inlineCache.count > 4000 { inlineCache.removeAll(keepingCapacity: true) }
        // Its own copy of the style: the caller's may change after.
        inlineCache[InlineKey(text: s, style: theme.style, size: size, weight: weight.rawValue, color: color,
                              paragraph: paragraph.copy() as! NSParagraphStyle)] = made
        inlineLock.unlock()
        return made
    }

    private static func makeInline(_ s: String, theme: Theme, size: CGFloat, color: PlatformColor, paragraph: NSParagraphStyle,
                                   weight: PlatformFont.Weight) -> NSAttributedString {
        let parsed = MarkdownParser.inline(s)
        let out = NSMutableAttributedString()
        let base = theme.nsText(size, weight: weight)
        for run in parsed.runs {
            let piece = String(parsed[run.range].characters)
            var font = base
            var attrs: [NSAttributedString.Key: Any] = [.foregroundColor: color, .paragraphStyle: paragraph]
            if let intent = run.inlinePresentationIntent {
                if intent.contains(.code) {
                    font = theme.nsMono(size - 1)
                    attrs[.foregroundColor] = PlatformColor(theme.c.inlineCode)
                    attrs[.backgroundColor] = PlatformColor(theme.c.inlineCodeBackground)
                } else {
                    font = styled(font, bold: intent.contains(.stronglyEmphasized), italic: intent.contains(.emphasized))
                }
                if intent.contains(.strikethrough) { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            }
            if let url = run.link {
                attrs[.link] = url
            }
            attrs[.font] = font
            out.append(NSAttributedString(string: piece, attributes: attrs))
        }
        return out
    }

    #if os(macOS)
    private static let styledLock = NSLock()
    nonisolated(unsafe) private static var styledFonts: [String: NSFont] = [:]
    #endif

    /// The font with bold and / or italic added.
    private static func styled(_ font: PlatformFont, bold: Bool, italic: Bool) -> PlatformFont {
        #if os(macOS)
        guard bold || italic else { return font }
        // Remembered: messages are also built off the main thread (NativeTranscript),
        // where NSFontManager isn't safe to use; NativeStyle builds the common ones first.
        let key = "\(font.fontName) \(font.pointSize) \(bold) \(italic)"
        styledLock.lock()
        defer { styledLock.unlock() }
        if let f = styledFonts[key] { return f }
        let fm = NSFontManager.shared
        var f = font
        if bold { f = fm.convert(f, toHaveTrait: .boldFontMask) }
        if italic { f = fm.convert(f, toHaveTrait: .italicFontMask) }
        styledFonts[key] = f
        return f
        #else
        guard bold || italic else { return font }
        var traits = font.fontDescriptor.symbolicTraits
        if bold { traits.insert(.traitBold) }
        if italic { traits.insert(.traitItalic) }
        guard let d = font.fontDescriptor.withSymbolicTraits(traits) else { return font }
        return UIFont(descriptor: d, size: font.pointSize)
        #endif
    }
}

#if os(macOS)

/// Selectable, non-editable rich text sized to its content.
struct FlowText: NSViewRepresentable {
    let text: NSAttributedString
    let linkColor: NSColor
    @Environment(\.fileLinkHandler) private var links
    @Environment(\.searchHighlight) private var highlight

    func makeCoordinator() -> LinkRouter { LinkRouter() }

    /// Links to files open in Binary's preview; web links go to the browser.
    final class LinkRouter: NSObject, NSTextViewDelegate {
        var handler: FileLinkHandler?
        /// The text last given to the view. The view's own copy can't be
        /// compared: it gains attributes (fonts for CJK text, say), so it never
        /// equals the source, and setting it again on every update reset the
        /// selection, whose accessibility notice read the row back mid-update.
        var applied: NSAttributedString?
        func textView(_ textView: NSTextView, clickedOnLink link: Any, at charIndex: Int) -> Bool {
            let url = (link as? URL) ?? (link as? String).flatMap { URL(string: $0) }
            guard let url, let handler else { return false }
            handler.open(url)
            return true
        }
    }

    func makeNSView(context: Context) -> FlowTextView {
        let storage = NSTextStorage()
        let layout = NSLayoutManager()
        storage.addLayoutManager(layout)
        let container = NSTextContainer(size: NSSize(width: 600, height: CGFloat.greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        container.widthTracksTextView = true
        layout.addTextContainer(container)
        let tv = FlowTextView(frame: .zero, textContainer: container)
        tv.isEditable = false
        tv.isSelectable = true
        tv.drawsBackground = false
        tv.isRichText = true
        tv.textContainerInset = .zero
        tv.isVerticallyResizable = false
        tv.isHorizontallyResizable = false
        tv.setContentHuggingPriority(.defaultLow, for: .horizontal)
        tv.linkTextAttributes = [.foregroundColor: linkColor, .cursor: NSCursor.pointingHand]
        let shown = highlight.apply(text)
        storage.setAttributedString(shown)
        context.coordinator.applied = shown
        context.coordinator.handler = links
        tv.delegate = context.coordinator
        return tv
    }

    func updateNSView(_ tv: FlowTextView, context: Context) {
        context.coordinator.handler = links
        let text = highlight.apply(text)
        if let storage = tv.textStorage, context.coordinator.applied?.isEqual(to: text) != true {
            Self.update(storage, to: text)
            context.coordinator.applied = text
        }
        // Setting these lays the text out again, even when they are the same.
        if tv.linkTextAttributes?[.foregroundColor] as? NSColor != linkColor {
            tv.linkTextAttributes = [.foregroundColor: linkColor, .cursor: NSCursor.pointingHand]
        }
    }

    /// Makes `storage` show `text`. Only the part that changed is replaced
    /// and the rest restyled where it differs: the styling alone (search
    /// highlights moving from match to match), or text added at the end (a
    /// streaming message). A selection before the change is kept, so no
    /// accessibility notice reads the row back mid-update, which froze the app.
    static func update(_ storage: NSTextStorage, to text: NSAttributedString) {
        let old = storage.string as NSString
        let new = text.string as NSString
        let shared = min(old.length, new.length)
        var same = 0
        while same < shared, old.character(at: same) == new.character(at: same) { same += 1 }
        // Not between the halves of a surrogate pair.
        if same > 0, same < shared, UTF16.isLeadSurrogate(new.character(at: same - 1)) { same -= 1 }
        storage.beginEditing()
        if same < old.length || same < new.length {
            storage.replaceCharacters(in: NSRange(location: same, length: old.length - same),
                                      with: text.attributedSubstring(from: NSRange(location: same, length: new.length - same)))
        }
        text.enumerateAttributes(in: NSRange(location: 0, length: same)) { attrs, range, _ in
            var effective = NSRange()
            let current = storage.attributes(at: range.location, effectiveRange: &effective)
            if NSLocationInRange(NSMaxRange(range) - 1, effective), (current as NSDictionary).isEqual(to: attrs) { return }
            storage.setAttributes(attrs, range: range)
        }
        storage.endEditing()
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView tv: FlowTextView, context: Context) -> CGSize? {
        guard let layout = tv.layoutManager, let container = tv.textContainer else { return nil }
        var width = proposal.width ?? 10_000
        if !width.isFinite { width = 10_000 }
        container.size = NSSize(width: width, height: CGFloat.greatestFiniteMagnitude)
        layout.ensureLayout(for: container)
        let used = layout.usedRect(for: container)
        return CGSize(width: proposal.width == nil ? ceil(used.width) : width, height: ceil(used.height))
    }
}

final class FlowTextView: NSTextView {
    private var leaving = false

    // The height SwiftUI measured can be stale when the final width differs from
    // the last width measured at (the container keeps the measured width), which
    // clipped the last lines. Lay out at the real width, and ask for another
    // measure when the content no longer fits.
    override func layout() {
        super.layout()
        guard !leaving, bounds.width > 0, let layout = layoutManager, let container = textContainer else { return }
        if abs(container.size.width - bounds.width) > 0.5 {
            container.size = NSSize(width: bounds.width, height: CGFloat.greatestFiniteMagnitude)
        }
        layout.ensureLayout(for: container)
        let needed = ceil(layout.usedRect(for: container).height)
        if abs(needed - bounds.height) > 0.5 { invalidateIntrinsicContentSize() }
    }

    // Let the transcript scroll when the wheel is over the text.
    override func scrollWheel(with event: NSEvent) { nextResponder?.scrollWheel(with: event) }

    private var selecting = false

    override func mouseDown(with event: NSEvent) {
        // Tracks the drag until the button is released.
        selecting = true
        defer { selecting = false }
        super.mouseDown(with: event)
    }

    // A text view resized (its row laid out at another width or height)
    // scrolls its selection into view, which here moves the whole transcript
    // under the reader. Only a drag selecting text, or the keyboard moving
    // the selection, may scroll it.
    override func scrollToVisible(_ rect: NSRect) -> Bool {
        guard selecting || (window?.firstResponder === self && NSApp.currentEvent?.type == .keyDown) else { return false }
        return super.scrollToVisible(rect)
    }

    // Moving in or out of the window asks for a redraw, which lays out all of
    // the text first; out of the window there is nothing to draw. Rows built
    // and dropped while scrolling paid for that each time.
    override func setNeedsDisplay(_ rect: NSRect, avoidAdditionalLayout flag: Bool) {
        if window == nil || leaving { return }
        super.setNeedsDisplay(rect, avoidAdditionalLayout: flag)
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        leaving = newWindow == nil
        super.viewWillMove(toWindow: newWindow)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        leaving = false
    }
}
#else
/// Selectable, non-editable rich text sized to its content.
struct FlowText: UIViewRepresentable {
    let text: NSAttributedString
    let linkColor: UIColor
    @Environment(\.fileLinkHandler) private var links
    @Environment(\.searchHighlight) private var highlight

    func makeCoordinator() -> LinkRouter { LinkRouter() }

    /// Links to files open in Binary's preview; web links go to the browser.
    final class LinkRouter: NSObject, UITextViewDelegate {
        var handler: FileLinkHandler?
        /// The text last given to the view (its own copy gains attributes).
        var applied: NSAttributedString?
        func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
            guard case .link(let url) = textItem.content, let handler else { return defaultAction }
            return UIAction { _ in handler.open(url) }
        }
    }

    func makeUIView(context: Context) -> UITextView {
        let tv = UITextView()
        tv.isEditable = false
        tv.isSelectable = true
        tv.isScrollEnabled = false
        tv.backgroundColor = .clear
        tv.textContainerInset = .zero
        tv.textContainer.lineFragmentPadding = 0
        tv.setContentHuggingPriority(.defaultLow, for: .horizontal)
        tv.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        tv.linkTextAttributes = [.foregroundColor: linkColor]
        let shown = highlight.apply(text)
        tv.attributedText = shown
        context.coordinator.applied = shown
        context.coordinator.handler = links
        tv.delegate = context.coordinator
        return tv
    }

    func updateUIView(_ tv: UITextView, context: Context) {
        context.coordinator.handler = links
        let text = highlight.apply(text)
        if context.coordinator.applied?.isEqual(to: text) != true {
            tv.attributedText = text
            context.coordinator.applied = text
        }
        tv.linkTextAttributes = [.foregroundColor: linkColor]
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView tv: UITextView, context: Context) -> CGSize? {
        var width = proposal.width ?? 10_000
        if !width.isFinite { width = 10_000 }
        let used = tv.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        return CGSize(width: proposal.width == nil ? ceil(used.width) : width, height: ceil(used.height))
    }
}
#endif
