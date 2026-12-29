import SwiftUI

/// Block-level Markdown renderer: headings, paragraphs, lists, quotes, code
/// fences, tables and rules. Inline styling uses Foundation's Markdown parser.
struct MarkdownView: View {
    let text: String
    var role: TextRole = .body
    /// The text is still being written: it changes many times a second, so
    /// its renderings aren't kept (see `MarkdownCache`).
    var streaming = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.theme) private var theme

    var body: some View {
        let segments = Perf.time("md.segments") { MarkdownCache.shared.segments(for: text, theme: theme, role: role, streaming: streaming) }
        VStack(alignment: .leading, spacing: theme.size(role) * 0.75) {
            ForEach(Array(segments.enumerated()), id: \.offset) { _, seg in
                Group {
                    switch seg {
                    case .flow(let attributed):
                        // One selectable run for consecutive paragraphs, headings and lists.
                        FlowText(text: attributed, linkColor: PlatformColor(theme.c.link), streaming: streaming && !reduceMotion)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    case .block(let block):
                        MarkdownBlockView(block: block, role: role)
                    }
                }
                .transition(.opacity)
            }
        }
        .animation(streaming && !reduceMotion ? .easeOut(duration: 0.16) : nil, value: segments.count)
        .tint(theme.c.link)
    }
}

/// Parsed and styled messages, so a row built again (scrolled back into
/// view, a list rebuilt) isn't parsed again. Bounded by the size of the
/// texts kept, not their number: a few long answers weigh as much as
/// hundreds of short ones.
@MainActor
final class MarkdownCache {
    static let shared = MarkdownCache()
    /// UTF-8 bytes of text each cache keeps renderings for.
    nonisolated static let budget = 1_500_000

    private struct Store<Value> {
        var values: [String: Value] = [:]
        /// Least recently added first.
        var order: [String] = []
        var bytes = 0

        mutating func add(_ key: String, _ value: Value, bytes cost: Int) {
            guard cost < MarkdownCache.budget / 8, values.updateValue(value, forKey: key) == nil else { return }
            order.append(key)
            bytes += cost
            var drop = 0
            while bytes > MarkdownCache.budget, drop < order.count - 1 {
                values[order[drop]] = nil
                bytes -= order[drop].utf8.count
                drop += 1
            }
            if drop > 0 { order.removeFirst(drop) }
        }
    }

    private var blockCache = Store<[MDBlock]>()
    private var segmentCache = Store<[MDSegment]>()
    private var inlineCache: [String: AttributedString] = [:]
    /// The streaming message as last drawn. Every update of it is a new
    /// text; kept like the others, a long answer left hundreds of copies of
    /// itself behind (hundreds of megabytes).
    private var live: (key: String, segments: [MDSegment])?

    /// Blocks grouped into selectable text runs, styled for the theme.
    func segments(for text: String, theme: Theme, role: TextRole, streaming: Bool = false) -> [MDSegment] {
        let key = "\(theme.style.rawValue)|\(theme.size.rawValue)|\(role)|" + text
        if let s = segmentCache.values[key] { return s }
        if let live, live.key == key {
            // The finished message: kept from here on.
            if !streaming { segmentCache.add(key, live.segments, bytes: key.utf8.count) }
            return live.segments
        }
        if streaming {
            let s = MarkdownAttributed.segments(MarkdownParser.parse(text), theme: theme, role: role)
            live = (key, s)
            return s
        }
        let s = MarkdownAttributed.segments(blocks(for: text), theme: theme, role: role)
        segmentCache.add(key, s, bytes: key.utf8.count)
        return s
    }

    /// Inline Markdown with code spans styled for the theme.
    func inline(_ s: String, theme: Theme, size: CGFloat) -> AttributedString {
        let key = "\(theme.style.rawValue)|\(size)|" + s
        if let a = inlineCache[key] { return a }
        let a = MarkdownParser.styled(s, theme: theme, size: size)
        if inlineCache.count > 3000 { inlineCache.removeAll(keepingCapacity: true) }
        if s.utf8.count < 20_000 { inlineCache[key] = a }
        return a
    }

    func blocks(for text: String) -> [MDBlock] {
        if let b = blockCache.values[text] { return b }
        let b = MarkdownParser.parse(text)
        blockCache.add(text, b, bytes: text.utf8.count)
        return b
    }
}

extension MarkdownParser {
    static func inline(_ s: String) -> AttributedString {
        let opts = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var parsed = (try? AttributedString(markdown: s, options: opts)) ?? AttributedString(s)
        BareLinks.trim(&parsed)
        return parsed
    }

    static func styled(_ s: String, theme: Theme, size: CGFloat) -> AttributedString {
        var a = inline(s)
        for run in a.runs {
            if theme.isPrimary, run.link != nil { a[run.range].underlineStyle = .single }
            guard let intent = run.inlinePresentationIntent, intent.contains(.code) else { continue }
            let codeFont: Font = theme.mono(size - 1)
            let fg: Color = run.link != nil && theme.isPrimary ? theme.c.link : theme.c.inlineCode
            let bg: Color = theme.c.inlineCodeBackground
            a[run.range].font = codeFont
            a[run.range].foregroundColor = fg
            a[run.range].backgroundColor = bg
        }
        return a
    }
}

/// Blocks drawn on their own: code, quotes, tables and rules. Paragraphs,
/// headings and lists go through FlowText.
struct MarkdownBlockView: View {
    let block: MDBlock
    var role: TextRole = .body
    @Environment(\.theme) private var theme

    private var size: CGFloat { theme.size(role) }

    private func inline(_ s: String) -> AttributedString {
        MarkdownCache.shared.inline(s, theme: theme, size: size)
    }

    var body: some View {
        switch block {
        case .code(let lang, let code):
            CodeBlockView(lang: lang, code: code)
        case .browser(let title):
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Image(systemName: "globe")
                SearchText(title).textSelection(.enabled)
            }
            .font(theme.font(.callout))
            .foregroundStyle(theme.c.textMuted)
        case .quote(let s):
            SearchText(inline(s))
                .font(theme.font(role))
                .lineSpacing(theme.lineSpacing)
                .foregroundStyle(theme.c.textMuted)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.leading, 16)
                .padding(.trailing, 12)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: theme.controlRadius - 2, style: .continuous).fill(theme.c.quoteBackground))
                .overlay(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 1.5).fill(theme.c.quoteBar).frame(width: 3)
                }
        case .table(let rows):
            MarkdownTable(rows: rows, role: role)
        case .rule:
            Rectangle()
                .fill(theme.c.border)
                .frame(height: 1)
                .padding(.vertical, size * 0.4)
        case .paragraph, .heading, .list:
            EmptyView()
        }
    }
}

struct MarkdownTable: View {
    let rows: [[String]]
    var role: TextRole = .body
    @Environment(\.theme) private var theme

    private var columns: Int { rows.map(\.count).max() ?? 0 }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.controlRadius, style: .continuous)
        // Fixed height: the cells fill their row, and the transcript stretches
        // short conversations to the window height, which rows would soak up.
        ViewThatFits(in: .horizontal) {
            grid.fixedSize(horizontal: true, vertical: true)
            grid.fixedSize(horizontal: false, vertical: true)
        }
        .clipShape(shape)
        .overlay(shape.strokeBorder(theme.c.border))
    }

    private var grid: some View {
        let size = theme.size(role == .body ? .callout : role)
        return Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { ri, row in
                GridRow {
                    ForEach(0..<columns, id: \.self) { ci in
                        SearchText(MarkdownCache.shared.inline(ci < row.count ? row[ci] : "", theme: theme, size: size))
                            .font(theme.text(size).weight(ri == 0 ? .semibold : .regular))
                            .foregroundStyle(ri == 0 ? theme.c.heading : theme.c.text)
                            .lineSpacing(theme.lineSpacing * 0.5)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                            .background(ri == 0 ? theme.c.tableHeader : (ri % 2 == 0 ? theme.c.tableRowAlt : theme.c.tableRow))
                            .overlay(alignment: .leading) {
                                if ci > 0 { Rectangle().fill(theme.c.border.opacity(0.6)).frame(width: 1) }
                            }
                    }
                }
                if ri < rows.count - 1 {
                    Rectangle()
                        .fill(theme.c.border.opacity(ri == 0 ? 1 : 0.6))
                        .frame(height: 1)
                        .gridCellUnsizedAxes(.horizontal)
                }
            }
        }
    }
}

struct CodeBlockView: View {
    let lang: String
    let code: String
    @Environment(\.theme) private var theme
    @State private var feedback = CopyFeedback()

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.controlRadius, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "chevron.left.forwardslash.chevron.right")
                    .font(.system(size: theme.size(.small)))
                Text(lang.isEmpty ? "code" : lang)
                    .font(theme.mono(theme.size(.small)))
                Spacer()
                Button { feedback.copy(code) } label: {
                    Label(feedback.message ?? tr("Copy"), systemImage: feedback.symbol ?? "doc.on.doc")
                        .font(theme.font(.small))
                        .labelStyle(.titleAndIcon)
                        .padding(.horizontal, 6)
                }
                .buttonStyle(.icon(size: 20, tint: feedback.tint(theme)))
                .help(tr("Copy code"))
            }
            .foregroundStyle(theme.c.textFaint)
            .padding(.leading, 12)
            .padding(.trailing, 6)
            .padding(.vertical, 4)
            .background(theme.c.codeHeader)
            Rectangle().fill(theme.c.border.opacity(0.7)).frame(height: 1)
            ScrollView(.horizontal) {
                SearchText(code)
                    .font(theme.font(.mono))
                    .lineSpacing(theme.monoLineSpacing)
                    .foregroundStyle(theme.c.text)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 11)
                    .slimScrollers()
            }
        }
        .background(theme.c.code)
        .clipShape(shape)
        .overlay(shape.strokeBorder(theme.c.border))
    }
}
