import XCTest
@testable import BinaryShared

@MainActor
final class ComposerBufferTests: XCTestCase {
    func testListStyleCoversOnlyTheMarkerAfterWhitespace() {
        for (line, marker) in [("1. ", "1."), ("- ", "-"), ("  9. 正文", "9."), ("009) item", "009)"), ("\t* [ ] ", "*")] {
            let prefix = "计划 📌\n"
            let text = prefix + line
            let start = text.index(text.startIndex, offsetBy: prefix.count)
            let item = ComposerBuffer.listItem(in: text, at: start)
            XCTAssertEqual(item?.marker, (text as NSString).range(of: marker))
        }
        for text in ["1.", "-", "文字 - ", "1.2 ", "~~~\n- ", "```md\n1. code"] {
            let start = text.lastIndex(of: "\n").map { text.index(after: $0) } ?? text.startIndex
            XCTAssertNil(ComposerBuffer.listItem(in: text, at: start))
        }
    }

    func testReturnContinuesAndEndsLists() {
        let b = ComposerBuffer()
        var correction: String?
        b.applyListEdit = { _, updated in correction = updated }
        for (typed, expected) in [
            ("1. 第一项", "1. 第一项\n2. "),
            ("计划\n  9. 复核", "计划\n  9. 复核\n  10. "),
            ("009) step", "009) step\n010) "),
            ("- item", "- item\n- "),
            ("\t* item", "\t* item\n\t* "),
            ("  +  [x] done", "  +  [x] done\n  +  [ ] "),
            ("1. A\n2. ", "1. A\n"),
            ("  - [ ] ", ""),
            ("1.2", "1.2\n"),
            ("```md\n- example", "```md\n- example\n"),
            ("~~~\n```\n1. example", "~~~\n```\n1. example\n"),
            ("```\n- code\n```\n- item", "```\n- code\n```\n- item\n- "),
        ] {
            correction = nil
            b.replace(with: typed)
            b.binding.wrappedValue = typed + "\n"
            XCTAssertEqual(correction, expected == typed + "\n" ? nil : expected)
            XCTAssertEqual(b.text, expected)
            XCTAssertEqual(b.isEmpty, expected.isEmpty)
        }
        b.replace(with: "- one")
        b.binding.wrappedValue = "- one\n- two\n"
        XCTAssertEqual(b.text, "- one\n- two\n")
    }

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
