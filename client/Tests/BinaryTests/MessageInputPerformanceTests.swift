import XCTest
import SwiftUI
import AppKit
@testable import Binary

/// Long drafts in the macOS composer: per-keystroke cost, paste cost, resize
/// and re-render cost (timings are printed as `PERF …` lines for comparison
/// between builds), plus checks that the caret and scroll position stay put.
@MainActor
final class MessageInputPerformanceTests: XCTestCase {
    @MainActor @Observable final class Model {
        let buffer = ComposerBuffer()
        var text: String { buffer.text }
        var tick = 0
        var focused = true
    }

    /// Laid out like the composer: the editor shares an HStack with a button,
    /// so SwiftUI probes it with several widths.
    struct Harness: View {
        @Bindable var model: Model
        var body: some View {
            HStack(alignment: .bottom, spacing: 8) {
                MessageInput(buffer: model.buffer, focused: $model.focused, onSubmit: {})
                Text("\(model.tick)").frame(width: 28)
            }
            .padding(8)
        }
    }

    private var window: NSWindow!
    private var host: NSHostingView<Harness>!
    private var model: Model!
    private var editor: MessageTextView!

    override func setUp() async throws {
        NSApplication.shared.setActivationPolicy(.accessory)
        model = Model()
        host = NSHostingView(rootView: Harness(model: model))
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 700),
                          styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.contentView = host
        window.orderFront(nil)
        settle()
        func find(_ view: NSView) -> MessageTextView? {
            if let editor = view as? MessageTextView { return editor }
            return view.subviews.compactMap(find).first
        }
        editor = find(host)
        XCTAssertNotNil(editor)
        window.makeFirstResponder(editor)
    }

    override func tearDown() async throws {
        window.orderOut(nil)
        window = nil
        host = nil
        editor = nil
        model = nil
    }

    /// Lets SwiftUI apply pending state, then lays out and draws, as one frame would.
    private func settle() {
        RunLoop.main.run(mode: .default, before: Date())
        host.layoutSubtreeIfNeeded()
        window.displayIfNeeded()
    }

    /// Source-like lines of varied length, about 60 characters on average.
    static func draft(lines: Int) -> String {
        var out = ""
        out.reserveCapacity(lines * 64)
        for i in 0..<lines {
            let pad = String(repeating: "x", count: (i * 37) % 70)
            out += "let value\(i) = compute(\(i), \"\(pad)\") // 第\(i)行\n"
        }
        return out
    }

    private func load(_ text: String) {
        model.buffer.replace(with: text)
        settle()
        XCTAssertEqual((editor.string as NSString).length, (text as NSString).length)
    }

    /// The caret's rectangle in the editor's coordinates.
    private func caretRect() -> NSRect {
        let layout = editor.layoutManager!
        let container = editor.textContainer!
        let sel = editor.selectedRange()
        let glyphs = layout.glyphRange(forCharacterRange: NSRange(location: max(sel.location - 1, 0), length: 1),
                                       actualCharacterRange: nil)
        var rect = layout.boundingRect(forGlyphRange: glyphs, in: container)
        rect.origin.x += editor.textContainerOrigin.x
        rect.origin.y += editor.textContainerOrigin.y
        return rect
    }

    private func caretVisible() -> Bool {
        editor.visibleRect.insetBy(dx: -1, dy: -1).intersects(caretRect())
    }

    private func ms(_ seconds: TimeInterval) -> String { String(format: "%.2f", seconds * 1000) }

    /// Types `count` characters at `location`, one frame per key; returns ms per key (p50, p95, max).
    private func type(_ count: Int, at location: Int, label: String) {
        editor.setSelectedRange(NSRange(location: location, length: 0))
        editor.scrollRangeToVisible(editor.selectedRange())
        settle()
        var times: [TimeInterval] = []
        var hidden = 0
        for _ in 0..<count {
            let start = Date()
            editor.insertText("a", replacementRange: NSRange(location: NSNotFound, length: 0))
            settle()
            times.append(Date().timeIntervalSince(start))
            if !caretVisible() { hidden += 1 }
        }
        times.sort()
        print("PERF type \(label): p50 \(ms(times[times.count / 2])) ms, p95 \(ms(times[times.count * 95 / 100])) ms, max \(ms(times.last!)) ms")
        XCTAssertEqual(hidden, 0, "\(label): the caret left the visible area after \(hidden) of \(count) keystrokes")
    }

    func testTypingInLongDraft() {
        let text = Self.draft(lines: 5_000)
        load(text)
        let length = (text as NSString).length
        type(60, at: 0, label: "5k lines, start")
        type(60, at: length / 2, label: "5k lines, middle")
        type(60, at: (editor.string as NSString).length, label: "5k lines, end")
        XCTAssertEqual((model.text as NSString).length, length + 180)
    }

    func testTypingInHugeDraft() {
        let text = Self.draft(lines: 20_000)
        load(text)
        type(20, at: 0, label: "20k lines, start")
        type(20, at: (editor.string as NSString).length, label: "20k lines, end")
    }

    func testPasteLongDraft() {
        for lines in [5_000, 20_000] {
            load("")
            let pasteboard = NSPasteboard.withUniqueName()
            defer { pasteboard.releaseGlobally() }
            let text = Self.draft(lines: lines)
            pasteboard.setString(text, forType: .string)
            let start = Date()
            XCTAssertTrue(editor.readSelection(from: pasteboard, type: .string))
            editor.scrollRangeToVisible(editor.selectedRange())
            settle()
            print("PERF paste \(lines) lines into empty box: \(ms(Date().timeIntervalSince(start))) ms")
            XCTAssertEqual((model.text as NSString).length, (text as NSString).length)
            XCTAssertTrue(caretVisible(), "After a paste the caret must be visible")
        }
    }

    /// Passes that change other state (a streaming turn) must cost little and move nothing.
    func testRerenderWithoutTypingKeepsPosition() {
        let text = Self.draft(lines: 5_000)
        load(text)
        editor.setSelectedRange(NSRange(location: (text as NSString).length / 2, length: 0))
        editor.scrollRangeToVisible(editor.selectedRange())
        settle()
        let origin = editor.visibleRect.origin
        let start = Date()
        for _ in 0..<100 {
            model.tick += 1
            settle()
        }
        print("PERF re-render 5k lines without typing: \(ms(Date().timeIntervalSince(start) / 100)) ms per pass")
        XCTAssertEqual(editor.visibleRect.origin.y, origin.y, accuracy: 0.5, "Re-rendering must not scroll the box")
        XCTAssertTrue(caretVisible())
    }

    func testResizeKeepsCaretVisible() {
        let text = Self.draft(lines: 5_000)
        load(text)
        editor.setSelectedRange(NSRange(location: (text as NSString).length / 2, length: 0))
        editor.scrollRangeToVisible(editor.selectedRange())
        settle()
        let start = Date()
        var hidden = 0
        for step in 0..<20 {
            let width: CGFloat = step % 2 == 0 ? 1_400 : 900
            window.setContentSize(NSSize(width: width, height: 700))
            settle()
            editor.insertText("b", replacementRange: NSRange(location: NSNotFound, length: 0))
            settle()
            if !caretVisible() { hidden += 1 }
        }
        print("PERF resize + type 5k lines: \(ms(Date().timeIntervalSince(start) / 20)) ms per step")
        XCTAssertEqual(hidden, 0, "The caret left the visible area after \(hidden) of 20 resizes")
    }

    /// Typing at the end of a draft that is growing toward the 12-line cap keeps the caret in view.
    func testGrowingBoxKeepsCaretVisible() {
        load("")
        let scroll = editor.enclosingScrollView!
        let oneLine = scroll.frame.height
        var hidden = 0
        var heights: [CGFloat] = []
        for _ in 0..<20 {
            editor.insertText("line\n", replacementRange: NSRange(location: NSNotFound, length: 0))
            settle()
            if !caretVisible() { hidden += 1 }
            heights.append(scroll.frame.height)
        }
        XCTAssertEqual(hidden, 0, "The caret left the visible area after \(hidden) of 20 new lines")
        XCTAssertGreaterThan(heights[3], oneLine, "The box must grow as lines are typed")
        XCTAssertEqual(heights[19], heights[15], "The box stops growing at twelve lines")
        XCTAssertGreaterThan(heights[19], heights[3])
    }
}
