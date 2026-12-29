import XCTest
@testable import BinaryShared

final class MarkdownParserTests: XCTestCase {
    func testFencedCommandsInterruptOrderedList() {
        let lines = [
            "1. 确认", "2. 执行", "   保留 `行内代码`。", "   ```bash",
            "   echo one \\", "     --first", "", "   echo two \\", "     --second", "   ```",
            "3. 检查 `结果`"
        ]
        for newline in ["\n", "\r\n"] {
            XCTAssertEqual(MarkdownParser.parse(lines.joined(separator: newline)), [
                .list([MDListItem(indent: 0, marker: "1.", text: "确认"),
                       MDListItem(indent: 0, marker: "2.", text: "执行\n保留 `行内代码`。")]),
                .code(lang: "bash", text: "echo one \\\n  --first\n\necho two \\\n  --second"),
                .list([MDListItem(indent: 0, marker: "3.", text: "检查 `结果`")])
            ])
        }
    }

    func testOpenAndTildeFencesKeepTheirContentsLiteral() {
        XCTAssertEqual(MarkdownParser.parse("- a\n  ```\n  b"), [
            .list([MDListItem(indent: 0, marker: "•", text: "a")]),
            .code(lang: "", text: "b")
        ])
        XCTAssertEqual(MarkdownParser.parse("- [x] a\n\t~~~md\n\t- b\n\t~~~\n- c"), [
            .list([MDListItem(indent: 0, marker: "•", text: "a", checked: true)]),
            .code(lang: "md", text: "- b"),
            .list([MDListItem(indent: 0, marker: "•", text: "c")])
        ])
    }

    func testBrowserCompletionTitle() {
        let marker = #"::browser-complete{title="Checked \"result\" <img>"}"#
        XCTAssertEqual(MarkdownParser.parse("before\r\n" + marker + "\r\nafter"), [
            .paragraph("before"), .browser("Checked \"result\" <img>"), .paragraph("after")
        ])
        XCTAssertEqual(MarkdownParser.parse("~~~\n" + marker + "\n~~~"), [.code(lang: "", text: marker)])
        for text in ["example " + marker, String(marker.dropLast()), #"::browser-complete{title=""}"#,
                     #"::browser-complete{title="a" extra="b"}"#] {
            XCTAssertEqual(MarkdownParser.parse(text), [.paragraph(text)])
        }
    }

    func testCodexToolResult() {
        let raw = #"{"content":[{"type":"text","text":"one\ntwo"},{"type":"text","text":"three"}],"structuredContent":null,"_meta":{"codex/computerUseChrome":true}}"#
        XCTAssertEqual(Format.toolResult(raw), "one\ntwo\nthree")
        for original in [String(raw.dropLast()), raw.replacingOccurrences(of: "codex/", with: "other/"),
                         raw.replacingOccurrences(of: "null", with: "{}"),
                         raw.replacingOccurrences(of: #""type":"text""#, with: #""type":"image""#)] {
            XCTAssertEqual(Format.toolResult(original), original)
        }
    }
}
