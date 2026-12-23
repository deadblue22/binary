import Foundation

/// A row as the transcript draws it: one entry's row, or a run of commands
/// folded into a single line.
struct TranscriptLine: Identifiable, Equatable {
    /// The row's id; for a run, `TranscriptFold.runID` of its first row.
    var id: String
    /// One row, or the rows of the run.
    var items: [TranscriptItem]
    /// Commands in a run (renaming the chat joins a run without counting).
    var commands = 0

    var isRun: Bool { commands > 0 }
    /// A run that also renamed the chat.
    var renamed: Bool { isRun && items.count > commands }
}

/// Folds runs of shell commands that succeeded into one line ("Ran 5
/// commands"): a turn that works through a dozen of them reads as its text
/// again. The rows themselves stay as they are, shown when the run is opened.
enum TranscriptFold {
    private enum Member { case command, rename }

    /// A command that finished without an error, or the chat being renamed.
    /// A call still running or failed keeps its own row, also between two runs.
    private static func member(_ item: TranscriptItem) -> Member? {
        guard case .tool(let use, let result?) = item.kind, result.isError != true, let name = use.name else { return nil }
        if name == "Bash" || name == "run_command" { return .command }
        // MCP tools are named mcp__<server>__<tool>.
        if name == "set_thread_title" || name.hasSuffix("__set_thread_title") { return .rename }
        return nil
    }

    static func runID(_ first: String) -> String { "run:" + first }

    /// Where a run's open state is kept, per row: a run that grows (rows
    /// arriving, an older page joining it) is open if any of its rows is.
    static func openKey(_ row: String) -> String { "run-open:" + row }

    static func lines(_ rows: ArraySlice<TranscriptItem>) -> [TranscriptLine] {
        var out: [TranscriptLine] = []
        out.reserveCapacity(rows.count)
        var i = rows.startIndex
        while i < rows.endIndex {
            guard member(rows[i]) != nil else {
                out.append(TranscriptLine(id: rows[i].id, items: [rows[i]]))
                i += 1
                continue
            }
            var end = i
            var commands = 0
            while end < rows.endIndex, let m = member(rows[end]) {
                if m == .command { commands += 1 }
                end += 1
            }
            if commands >= 2 {
                out.append(TranscriptLine(id: runID(rows[i].id), items: Array(rows[i..<end]), commands: commands))
            } else {
                for row in rows[i..<end] { out.append(TranscriptLine(id: row.id, items: [row])) }
            }
            i = end
        }
        return out
    }
}
