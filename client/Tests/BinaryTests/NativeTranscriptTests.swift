import AppKit
import SwiftUI
import XCTest
@testable import Binary

@MainActor
final class NativeTranscriptTests: XCTestCase {
    private let theme = Theme(style: .binary, size: .medium, lang: .en)

    private func layout(_ row: Binary.TableRow, open: Bool = false, search: SearchHighlight = SearchHighlight(), width: CGFloat = 600) -> NativeRowLayout {
        let style = NativeStyle(theme: theme)
        var input = NativeRowInput(row: row, open: open, busy: false, cwd: "/repo", width: width, generation: 0)
        input.extras.search = search
        return NativeLayout.make(input, style: style)
    }

    private func item(_ kind: TranscriptItem.Kind, id: String = "a") -> Binary.TableRow {
        .item(TranscriptItem(id: id, kind: kind))
    }

    func testTheTableTranscriptIsTheWayBack() {
        XCTAssertTrue(NativeTranscript.choose(environment: nil, defaults: nil))
        XCTAssertTrue(NativeTranscript.choose(environment: "native", defaults: "table"))
        XCTAssertFalse(NativeTranscript.choose(environment: "table", defaults: nil))
        XCTAssertFalse(NativeTranscript.choose(environment: nil, defaults: "table"))
        XCTAssertFalse(NativeTranscript.choose(environment: "", defaults: "table"))
    }

    /// Off the main thread, a text's storage must not post notifications that main-queue observers wait for.
    func testTextStoragePostsNoNotificationsAndKeepsLayingOut() {
        var posted = 0
        let center = NotificationCenter.default
        let tokens = [NSTextStorage.willProcessEditingNotification, NSTextStorage.didProcessEditingNotification].map {
            center.addObserver(forName: $0, object: nil, queue: nil) { _ in posted += 1 }
        }
        defer { tokens.forEach(center.removeObserver) }
        let font = NSFont.systemFont(ofSize: 13)
        let box = NativeTextBox(NSAttributedString(string: "one line", attributes: [.font: font]), width: 200)
        let short = box.frame.height
        _ = box.update(NSAttributedString(string: "one line\nand a second\nand a third", attributes: [.font: font]))
        XCTAssertGreaterThan(box.frame.height, short * 2)
        _ = box.update(NSAttributedString(string: "one line", attributes: [.font: font]))
        XCTAssertEqual(box.frame.height, short)
        XCTAssertEqual(posted, 0)
    }

    func testFallbackFontsForCharactersTheFontLacks() {
        let font = NSFont(name: "Menlo", size: 12)!
        let box = NativeTextBox(NSAttributedString(string: "abc 修复滚动", attributes: [.font: font]), width: nil)
        let used = box.storage.attribute(.font, at: 5, effectiveRange: nil) as? NSFont
        XCTAssertNotEqual(used?.fontName, font.fontName)
    }

    func testSearchMatchesAreMarkedInTheTexts() {
        let row = item(.user(text: "find the needle, the NEEDLE", images: []))
        let plain = layout(row)
        XCTAssertNil(plain.texts[0].storage.attribute(.backgroundColor, at: 9, effectiveRange: nil))
        let found = layout(row, search: SearchHighlight(query: "needle", selected: false))
        let ranges = TranscriptSearch.ranges(in: found.texts[0].storage.string, query: "needle")
        XCTAssertEqual(ranges.count, 2)
        for r in ranges {
            XCTAssertNotNil(found.texts[0].storage.attribute(.backgroundColor, at: r.location, effectiveRange: nil))
        }
        // The selected match has its own color.
        let selected = layout(row, search: SearchHighlight(query: "needle", selected: true))
        let a = found.texts[0].storage.attribute(.backgroundColor, at: ranges[0].location, effectiveRange: nil) as? NSColor
        let b = selected.texts[0].storage.attribute(.backgroundColor, at: ranges[0].location, effectiveRange: nil) as? NSColor
        XCTAssertNotEqual(a, b)
    }

    func testLinksAreFoundWhereTheyAreDrawn() {
        let l = layout(item(.assistant(text: "See [the docs](https://example.com/docs) for more.")))
        let box = l.texts[0]
        let text = box.storage.string as NSString
        let range = text.range(of: "the docs")
        let glyphs = box.layoutManager.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
        let rect = box.layoutManager.boundingRect(forGlyphRange: glyphs, in: box.container)
        let inside = CGPoint(x: box.frame.minX + rect.midX, y: box.frame.minY + rect.midY)
        XCTAssertEqual((box.link(at: inside) as? URL)?.absoluteString, "https://example.com/docs")
        XCTAssertNil(box.link(at: CGPoint(x: box.frame.minX + 2, y: box.frame.minY + rect.midY)))
    }

    func testTodoWriteIsACardWithItsListWhenClosed() {
        let todos: JSONValue = .object(["todos": .array([
            .object(["content": .string("Write tests"), "status": .string("completed"), "activeForm": .string("Writing tests")]),
            .object(["content": .string("Ship"), "status": .string("in_progress"), "activeForm": .string("Shipping")]),
        ])])
        let use = Block(type: "tool_use", name: "TodoWrite", input: todos)
        let closed = layout(item(.tool(use: use, result: nil)))
        XCTAssertTrue(closed.texts.map { $0.storage.string }.contains("Shipping"))
        XCTAssertTrue(closed.texts.map { $0.storage.string }.contains("Write tests"))
        // Its header opens it.
        XCTAssertTrue(closed.hits.contains { if case .setOpen(true) = $0.action { return true } else { return false } })
    }

    func testLongSystemLinesOpenFromTheirText() {
        let text = Array(repeating: "a long line of output", count: 40).joined(separator: " ")
        let closed = layout(item(.system(subtype: "local_command", text: text, isError: false, event: nil)))
        let open = layout(item(.system(subtype: "local_command", text: text, isError: false, event: nil)), open: true)
        XCTAssertGreaterThan(open.height, closed.height)
        XCTAssertTrue(closed.hits.contains { $0.overText })
    }

    func testUserImagesKeepTheirStripsHeight() {
        let one = layout(item(.user(text: "look", images: ["k1"])))
        let two = layout(item(.user(text: "look", images: ["k1", "k2"])))
        let none = layout(item(.user(text: "look", images: [])))
        XCTAssertEqual(one.images?.height, 240)
        XCTAssertEqual(two.images?.height, 150)
        XCTAssertNil(none.images)
        XCTAssertEqual(one.height - none.height, 240 + 6)
    }

    func testRareRowsAreSwiftUIRows() {
        let note = item(.system(subtype: "task_notification", text: "Done\n\nBody", isError: false, event: nil))
        XCTAssertTrue(NativeHosted.hosts(note, open: false))
        let task = item(.tool(use: Block(type: "tool_use", name: "Task", input: .object([:])), result: nil))
        XCTAssertFalse(NativeHosted.hosts(task, open: false))
        XCTAssertTrue(NativeHosted.hosts(task, open: true))
        let bash = item(.tool(use: Block(type: "tool_use", name: "Bash", input: .object([:])), result: nil))
        XCTAssertFalse(NativeHosted.hosts(bash, open: true))
        XCTAssertFalse(NativeHosted.hosts(item(.system(subtype: "interrupted", text: "x", isError: false, event: nil)), open: false))
    }

    /// Measured against SwiftUI's Grid in MarkdownTable: a table that fits keeps its natural columns; one that
    /// doesn't gets equal ones (each cell fills what it is offered), however narrow a column's content.
    func testTableColumnsAsMarkdownTableSizesThem() {
        XCTAssertEqual(NativeBuilder.columnWidths(natural: [80, 60, 100], width: 600), [80, 60, 100])
        XCTAssertEqual(NativeBuilder.columnWidths(natural: [400, 60, 300, 50], width: 720), [180, 180, 180, 180])
    }

    /// Texts SwiftUI shows as Text (bubbles, tool output, quotes) are as tall as SwiftUI makes them, in both styles and every size.
    func testTextIsAsTallAsSwiftUIText() {
        for size in [FontSizeLevel.small, .medium, .large, .xlarge] {
            for style in [ThemeStyle.binary, .primary] {
                let theme = Theme(style: style, size: size, lang: .en)
                let native = NativeStyle(theme: theme)
                for (role, spacing) in [(TextRole.body, theme.lineSpacing * 0.8), (.callout, theme.lineSpacing * 0.8), (.caption, 0),
                                        (.small, 0), (.monoSmall, theme.monoLineSpacing)] {
                    let font = role == .monoSmall ? native.monoSmall : theme.nsText(theme.size(role))
                    for n in [1, 3, 10] {
                        let text = Array(repeating: "Line of text", count: n).joined(separator: "\n")
                        let host = NSHostingView(rootView: Text(text).font(theme.font(role)).lineSpacing(spacing)
                            .fixedSize(horizontal: false, vertical: true).frame(width: 500, alignment: .leading))
                        let box = NativeBuilder(style: native).box(text, font: font, color: .black, lineSpacing: spacing, width: 500)
                        XCTAssertEqual(box.frame.height, host.fittingSize.height, "\(style) \(size) \(role) \(n) lines")
                    }
                }
            }
        }
    }
}
