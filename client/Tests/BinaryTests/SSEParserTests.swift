import XCTest
@testable import BinaryShared

final class SSEParserTests: XCTestCase {
    private func payloads(_ stream: String) -> [String] {
        var parser = SSEParser()
        return Array(stream.utf8).compactMap { parser.feed($0) }.map { String(decoding: $0, as: UTF8.self) }
    }

    func testDataLines() {
        XCTAssertEqual(payloads(": ping\n\ndata: {\"a\":1}\n\ndata:{\"b\":2}\r\n\r\nevent: x\ndata: last"), ["{\"a\":1}", "{\"b\":2}"])
    }

    /// JSON leaves these separators unescaped inside strings; they don't end a line.
    func testUnicodeLineSeparatorsStayInThePayload() throws {
        let text = "one\u{2028}two\u{2029}three\u{85}four"
        let json = String(decoding: try JSONEncoder().encode(["text": text]), as: UTF8.self)
        XCTAssertTrue(json.contains("\u{2028}"))
        let got = payloads("data: \(json)\n\n")
        XCTAssertEqual(got.count, 1)
        let decoded = try JSONDecoder().decode([String: String].self, from: Data(got[0].utf8))
        XCTAssertEqual(decoded["text"], text)
    }
}
