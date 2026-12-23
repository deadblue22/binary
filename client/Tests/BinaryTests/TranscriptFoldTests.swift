import XCTest
@testable import BinaryShared

final class TranscriptFoldTests: XCTestCase {
    private func tool(_ id: String, _ name: String, result: Bool? = false) -> TranscriptItem {
        let res = result.map { Block(type: "tool_result", text: "out", isError: $0) }
        return TranscriptItem(id: id, kind: .tool(use: Block(type: "tool_use", name: name), result: res))
    }

    private func text(_ id: String) -> TranscriptItem { TranscriptItem(id: id, kind: .assistant(text: "text")) }

    private func fold(_ rows: [TranscriptItem]) -> [String] {
        TranscriptFold.lines(rows[...]).map { $0.isRun ? "\($0.id)x\($0.commands)[\($0.items.count)]" : $0.id }
    }

    func testFoldsRunsOfSucceededCommands() {
        let rows = [text("a"), tool("b", "Bash"), tool("c", "run_command"), tool("d", "Bash"), text("e"), tool("f", "Bash")]
        XCTAssertEqual(fold(rows), ["a", "run:bx3[3]", "e", "f"])
    }

    /// A call still running or failed keeps its own row and ends the run.
    func testPendingAndFailedCallsStayVisible() {
        let rows = [tool("a", "Bash"), tool("b", "Bash"), tool("c", "Bash", result: nil), tool("d", "Bash"),
                    tool("e", "Bash", result: true), tool("f", "Bash"), tool("g", "Read"), tool("h", "Bash")]
        XCTAssertEqual(fold(rows), ["run:ax2[2]", "c", "d", "e", "f", "g", "h"])
    }

    /// Renaming the chat joins a run without counting as a command.
    func testRenameJoinsWithoutCounting() {
        let rows = [tool("a", "Bash"), tool("b", "mcp__codex_app__set_thread_title"), tool("c", "Bash")]
        let lines = TranscriptFold.lines(rows[...])
        XCTAssertEqual(lines.map(\.id), ["run:a"])
        XCTAssertEqual(lines[0].commands, 2)
        XCTAssertTrue(lines[0].renamed)
        XCTAssertEqual(fold([tool("a", "Bash"), tool("b", "set_thread_title")]), ["a", "b"])
    }

    func testASliceKeepsItsRows() {
        let rows = [tool("a", "Bash"), tool("b", "Bash"), tool("c", "Bash"), text("d")]
        XCTAssertEqual(fold(Array(rows[1...])), ["run:bx2[2]", "d"])
        XCTAssertEqual(TranscriptFold.lines(rows[1...]).flatMap(\.items).map(\.id), ["b", "c", "d"])
    }
}
