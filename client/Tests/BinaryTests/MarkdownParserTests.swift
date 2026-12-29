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
}
