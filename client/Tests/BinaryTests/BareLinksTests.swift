import XCTest
@testable import BinaryShared

final class BareLinksTests: XCTestCase {
    private func found(_ s: String) -> [[String]] {
        BareLinks.find(in: s).map { [String(s[$0.range]), $0.url.absoluteString] }
    }

    func testAddressesInPlainText() {
        let s = "查看`http://localhost:3000/x`，见https://a.example/中文。www.example.com！"
        XCTAssertEqual(found(s), [
            ["http://localhost:3000/x", "http://localhost:3000/x"],
            ["https://a.example/中文", "https://a.example/%E4%B8%AD%E6%96%87"],
            ["www.example.com", "https://www.example.com"],
        ])
    }

    func testKeepsBalancedParenthesesAndQueries() {
        XCTAssertEqual(found("see (https://a.example/a_(b)?x=1&y=2#top).").map(\.first), ["https://a.example/a_(b)?x=1&y=2#top"])
        XCTAssertEqual(found("（www.example.com）").map(\.first), ["www.example.com"])
    }

    func testNotFilesOrOtherSchemes() {
        XCTAssertTrue(found("main.py src/a.ts //host javascript:alert(1) user@www.example.com https:// www.").isEmpty)
    }

    func testAnAddressAtTheCutIsLeftAlone() {
        let cut = BareLinks.linked("first https://a.example/one then https://a.example/tw", cutOff: true)
        XCTAssertEqual(cut.runs.compactMap(\.link).map(\.absoluteString), ["https://a.example/one"])
        let whole = BareLinks.linked("first https://a.example/one then https://a.example/two")
        XCTAssertEqual(whole.runs.compactMap(\.link).count, 2)
    }

    func testTrimsWhatTheMarkdownParserTookIn() throws {
        let opts = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var a = try AttributedString(markdown: "见https://a.example/raw?a=1&b=2。好的 and [label。](https://b.example)", options: opts)
        BareLinks.trim(&a)
        let links = a.runs.compactMap { run in run.link.map { [String(a[run.range].characters), $0.absoluteString] } }
        XCTAssertEqual(links, [["https://a.example/raw?a=1&b=2", "https://a.example/raw?a=1&b=2"], ["label。", "https://b.example"]])
        XCTAssertEqual(String(a.characters), "见https://a.example/raw?a=1&b=2。好的 and label。")
    }
}
