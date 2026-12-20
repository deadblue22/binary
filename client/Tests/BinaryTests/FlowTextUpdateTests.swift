import XCTest
import AppKit
@testable import Binary

final class FlowTextUpdateTests: XCTestCase {
    private func text(_ s: String, color: NSColor = .black) -> NSAttributedString {
        NSAttributedString(string: s, attributes: [.font: NSFont.systemFont(ofSize: 13), .foregroundColor: color])
    }

    @MainActor
    func testAppendingKeepsTheSelection() {
        let view = NSTextView()
        let storage = view.textStorage!
        storage.setAttributedString(text("Hello world"))
        view.setSelectedRange(NSRange(location: 0, length: 5))

        FlowText.update(storage, to: text("Hello world, and more"))
        XCTAssertEqual(storage.string, "Hello world, and more")
        XCTAssertEqual(view.selectedRange(), NSRange(location: 0, length: 5))

        // A change after the selection leaves it too.
        FlowText.update(storage, to: text("Hello there"))
        XCTAssertEqual(storage.string, "Hello there")
        XCTAssertEqual(view.selectedRange(), NSRange(location: 0, length: 5))
    }

    @MainActor
    func testRestylesTheUnchangedPart() {
        let storage = NSTextStorage(attributedString: text("abc def"))
        let styled = NSMutableAttributedString(attributedString: text("abc def ghi"))
        styled.addAttribute(.backgroundColor, value: NSColor.yellow, range: NSRange(location: 4, length: 3))
        FlowText.update(storage, to: styled)
        XCTAssertTrue(storage.isEqual(to: styled))

        FlowText.update(storage, to: text("abc def ghi"))
        XCTAssertTrue(storage.isEqual(to: text("abc def ghi")))
    }

    @MainActor
    func testDoesNotSplitSurrogatePairs() {
        let storage = NSTextStorage(attributedString: text("a😀"))
        FlowText.update(storage, to: text("a😃"))
        XCTAssertEqual(storage.string, "a😃")
    }
}
