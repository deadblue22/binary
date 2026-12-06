import XCTest
import AppKit
@testable import Binary

@MainActor
final class ComposerBufferTests: XCTestCase {
    func testFlagsFollowTheText() {
        let b = ComposerBuffer()
        let cases: [(String, empty: Bool, visible: Bool, query: String?)] = [
            ("", true, false, nil),
            (" \n\t", false, false, nil),
            ("/", false, true, ""),
            ("/mc", false, true, "mc"),
            ("/mcp args", false, true, nil),
            ("\n/mcp", false, true, nil),
            ("hello /mcp", false, true, nil),
            ("中文", false, true, nil),
        ]
        for c in cases {
            b.replace(with: c.0)
            XCTAssertEqual(b.isEmpty, c.empty, c.0.debugDescription)
            XCTAssertEqual(b.hasVisibleText, c.visible, c.0.debugDescription)
            XCTAssertEqual(b.slashQuery, c.query, c.0.debugDescription)
            XCTAssertEqual(b.slashQuery, SlashSuggestions.query(c.0), c.0.debugDescription)
            XCTAssertEqual(b.text, c.0)
        }
    }

    func testTextSurvivesTheEditorComingAndGoing() {
        let b = ComposerBuffer()
        b.replace(with: "draft")
        let editor = MessageTextView(usingTextLayoutManager: false)
        b.attach(editor)
        XCTAssertEqual(editor.string, "draft")
        editor.insertText("!", replacementRange: NSRange(location: 5, length: 0))
        b.changed()
        XCTAssertEqual(b.text, "draft!")
        b.replace(with: "/help")
        XCTAssertEqual(editor.string, "/help")
        XCTAssertEqual(b.slashQuery, "help")
        b.detach(editor)
        XCTAssertEqual(b.text, "/help")
        XCTAssertEqual(b.slashQuery, "help")
    }

    func testDraftIsSavedAfterAPauseAndOnFlush() async throws {
        let drafts = ComposerDrafts(fileURL: FileManager.default.temporaryDirectory.appendingPathComponent("unused-\(UUID().uuidString).json"))
        let b = ComposerBuffer()
        b.replace(with: "loaded")
        var saved: [String] = []
        b.track(in: drafts) { saved.append($0) }
        b.flush()
        XCTAssertEqual(saved, [], "Loading a draft is not a change to save")
        b.replace(with: "a")
        b.replace(with: "ab")
        XCTAssertEqual(saved, [])
        try await Task.sleep(nanoseconds: ComposerBuffer.saveDelay + 300_000_000)
        XCTAssertEqual(saved, ["ab"], "Saved once, after the last change")
        b.replace(with: "abc")
        b.flush()
        XCTAssertEqual(saved, ["ab", "abc"])
        b.flush()
        XCTAssertEqual(saved, ["ab", "abc"], "Nothing new to save")
    }

    func testQuittingSavesTextNotSavedYet() {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: url) }
        let drafts = ComposerDrafts(fileURL: url)
        let b = ComposerBuffer()
        b.track(in: drafts) { drafts.setText($0, for: nil) }
        b.replace(with: "typed just before quitting")
        drafts.save()
        XCTAssertEqual(ComposerDrafts(fileURL: url).text(for: nil), "typed just before quitting")
        b.flush()
    }
}
