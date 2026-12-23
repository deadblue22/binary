import XCTest
@testable import BinaryShared

final class TextStorageUpdateTests: XCTestCase {
    private func text(_ s: String, color: PlatformColor = .black) -> NSAttributedString {
        NSAttributedString(string: s, attributes: [.font: PlatformFont.systemFont(ofSize: 13), .foregroundColor: color])
    }

    /// Records what an update edited, as a layout manager would see it.
    private final class Edits: NSObject, NSTextStorageDelegate {
        var ranges: [NSRange] = []
        func textStorage(_ storage: NSTextStorage, didProcessEditing mask: NSTextStorageEditActions, range: NSRange, changeInLength delta: Int) {
            ranges.append(range)
        }
    }

    func testAppendingEditsOnlyTheEnd() {
        let storage = NSTextStorage(attributedString: text("Hello world"))
        let edits = Edits()
        storage.delegate = edits
        storage.update(to: text("Hello world, and more"))
        XCTAssertEqual(storage.string, "Hello world, and more")
        XCTAssertEqual(edits.ranges, [NSRange(location: 11, length: 10)])
    }

    func testReplacesFromTheFirstDifference() {
        let storage = NSTextStorage(attributedString: text("Hello world"))
        storage.update(to: text("Hello there"))
        XCTAssertTrue(storage.isEqual(to: text("Hello there")))
        storage.update(to: text("Hell"))
        XCTAssertTrue(storage.isEqual(to: text("Hell")))
        storage.update(to: text(""))
        XCTAssertEqual(storage.length, 0)
    }

    func testRestylesTheUnchangedPart() {
        let storage = NSTextStorage(attributedString: text("abc def"))
        let styled = NSMutableAttributedString(attributedString: text("abc def ghi"))
        styled.addAttribute(.backgroundColor, value: PlatformColor.yellow, range: NSRange(location: 4, length: 3))
        storage.update(to: styled)
        XCTAssertTrue(storage.isEqual(to: styled))

        storage.update(to: text("abc def ghi"))
        XCTAssertTrue(storage.isEqual(to: text("abc def ghi")))
    }

    func testSameTextEditsNothing() {
        let storage = NSTextStorage(attributedString: text("unchanged"))
        let edits = Edits()
        storage.delegate = edits
        storage.update(to: text("unchanged"))
        XCTAssertTrue(edits.ranges.isEmpty)
    }

    func testDoesNotSplitSurrogatePairs() {
        let storage = NSTextStorage(attributedString: text("a😀"))
        storage.update(to: text("a😃"))
        XCTAssertEqual(storage.string, "a😃")
    }
}
