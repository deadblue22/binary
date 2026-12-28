import SwiftUI

// Paragraphs, headings and lists of one message are drawn as a single
// read-only text view (a UITextView), so a selection can run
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
            let d = UIFontDescriptor(fontAttributes: [.family: "Inter"])
                .addingAttributes([.traits: [UIFontDescriptor.TraitKey.weight: weight]])
            return UIFont(descriptor: d, size: size)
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
                if theme.isPrimary { attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue }
            }
            attrs[.font] = font
            out.append(NSAttributedString(string: piece, attributes: attrs))
        }
        return out
    }

    /// The font with bold and / or italic added.
    private static func styled(_ font: PlatformFont, bold: Bool, italic: Bool) -> PlatformFont {
        guard bold || italic else { return font }
        var traits = font.fontDescriptor.symbolicTraits
        if bold { traits.insert(.traitBold) }
        if italic { traits.insert(.traitItalic) }
        guard let d = font.fontDescriptor.withSymbolicTraits(traits) else { return font }
        return UIFont(descriptor: d, size: font.pointSize)
    }
}

/// Selectable, non-editable rich text sized to its content.
struct FlowText: UIViewRepresentable {
    let text: NSAttributedString
    let linkColor: UIColor
    var streaming = false
    @Environment(\.fileLinkHandler) private var links
    @Environment(\.searchHighlight) private var highlight

    func makeCoordinator() -> LinkRouter { LinkRouter() }

    /// Links to files open in Binary's preview; web links go to the browser.
    final class LinkRouter: NSObject, UITextViewDelegate {
        var handler: FileLinkHandler?
        /// What the view was last asked to show, to tell an update that
        /// changes nothing (most of them) without comparing the texts.
        var source: NSAttributedString?
        var highlight = SearchHighlight()
        var linkColor: UIColor?
        /// The text last given to the view (its own copy gains attributes).
        var applied: NSAttributedString?
        /// Sizes measured for the text shown, by proposed width: SwiftUI asks
        /// several times per layout, and each answer lays the text out.
        var sizes: [CGFloat: CGSize] = [:]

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
        Perf.time("flow.make") { tv.attributedText = shown }
        let c = context.coordinator
        c.source = text
        c.highlight = highlight
        c.linkColor = linkColor
        c.applied = shown
        c.handler = links
        tv.delegate = c
        return tv
    }

    func updateUIView(_ tv: UITextView, context: Context) {
        let c = context.coordinator
        c.handler = links
        if c.source !== text || c.highlight != highlight {
            c.source = text
            c.highlight = highlight
            let shown = highlight.apply(text)
            if c.applied?.isEqual(to: shown) != true {
                let previous = c.applied?.length ?? 0
                // Only what changed: a streaming message grows at its end.
                Perf.time("flow.set") { tv.textStorage.update(to: shown) }
                if streaming, previous > 0, shown.length > previous,
                   let start = tv.position(from: tv.beginningOfDocument, offset: previous),
                   let range = tv.textRange(from: start, to: tv.endOfDocument) {
                    // Fade only the new glyphs. Never reset the opacity of the whole answer.
                    for rect in tv.selectionRects(for: range) where !rect.rect.isEmpty {
                        let cover = CALayer()
                        cover.frame = rect.rect
                        cover.backgroundColor = UIColor(context.environment.theme.c.background).cgColor
                        tv.layer.addSublayer(cover)
                        let fade = CABasicAnimation(keyPath: "opacity")
                        fade.fromValue = 0.75
                        fade.toValue = 0
                        fade.duration = 0.18
                        CATransaction.begin()
                        CATransaction.setCompletionBlock { cover.removeFromSuperlayer() }
                        cover.opacity = 0
                        cover.add(fade, forKey: "stream")
                        CATransaction.commit()
                    }
                }
                c.applied = shown
                c.sizes = [:]
            }
        }
        // Setting these lays the text out again, even when they are the same.
        if c.linkColor != linkColor {
            c.linkColor = linkColor
            tv.linkTextAttributes = [.foregroundColor: linkColor]
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView tv: UITextView, context: Context) -> CGSize? {
        var width = proposal.width ?? 10_000
        if !width.isFinite { width = 10_000 }
        let c = context.coordinator
        let key = proposal.width == nil ? -1 : width
        if let size = c.sizes[key] { return size }
        let used = Perf.time("flow.size") { tv.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)) }
        let size = CGSize(width: proposal.width == nil ? ceil(used.width) : width, height: ceil(used.height))
        c.sizes[key] = size
        return size
    }
}
