#if os(macOS)
import Foundation

// The files of the rendering benchmark (bench/SPEC.md): scenario, fixture and
// result, and the arithmetic of the per-segment numbers.

struct BenchScenario: Decodable {
    struct Size: Decodable {
        var width: Double
        var height: Double
    }

    struct History: Decodable {
        var all: Bool?
        var initialRows: Int?
        var pageRows: Int?
        var pageDelayMs: Double?
    }

    struct Step: Decodable {
        var op: String
        var label: String?
        var ms: Double?
        var direction: String?
        var velocity: Double?
        var durationMs: Double?
        var count: Int?
        var intervalMs: Double?
        var close: Bool?
        var dw: Double?
        var settleMs: Double?
        var chars: Int?
        var charsPerSecond: Double?
        var chunkMs: Double?
    }

    var spec: Int
    var name: String
    var fixture: String
    var viewport: Size
    var history: History
    var steps: [Step]

    static let ops: Set<String> = ["wait", "scroll", "toggle", "resize", "stream", "toBottom"]

    /// What the runner can't play, or nil.
    func problem() -> String? {
        if spec != 1 { return "scenario spec \(spec), expected 1" }
        for (i, s) in steps.enumerated() {
            guard Self.ops.contains(s.op) else { return "step \(i): unknown op \(s.op)" }
            let missing: String? = switch s.op {
            case "wait": s.ms == nil ? "ms" : nil
            case "scroll": s.direction == nil ? "direction" : s.velocity == nil ? "velocity" : s.durationMs == nil ? "durationMs" : nil
            case "toggle": s.count == nil ? "count" : s.intervalMs == nil ? "intervalMs" : nil
            case "resize": s.dw == nil ? "dw" : nil
            case "stream": s.chars == nil ? "chars" : s.charsPerSecond == nil ? "charsPerSecond" : s.chunkMs == nil ? "chunkMs" : nil
            default: nil
            }
            if let missing { return "step \(i) (\(s.op)): missing \(missing)" }
        }
        if history.all != true, history.initialRows == nil { return "history needs initialRows or all" }
        return nil
    }
}

/// A fixture as the transcript shows it.
struct BenchFixture {
    var name: String
    var items: [TranscriptItem]
    var stream: String

    private struct File: Decodable {
        var spec: Int
        var name: String
        var rows: [Row]
        var stream: String
    }

    private struct Row: Decodable {
        struct Result: Decodable {
            var text: String
            var isError: Bool?
        }
        var id: String
        var kind: String
        var text: String?
        var name: String?
        var input: JSONValue?
        var result: Result?
        var subtype: String?
        var durationMs: Double?
        var costUsd: Double?
    }

    struct Invalid: Error, CustomStringConvertible {
        var description: String
    }

    static func decode(_ data: Data) throws -> BenchFixture {
        let file = try JSONDecoder().decode(File.self, from: data)
        guard file.spec == 1 else { throw Invalid(description: "fixture spec \(file.spec), expected 1") }
        var items: [TranscriptItem] = []
        items.reserveCapacity(file.rows.count)
        for (i, row) in file.rows.enumerated() {
            items.append(try item(row, seq: i))
        }
        return BenchFixture(name: file.name, items: items, stream: file.stream)
    }

    /// The row as the client builds it from a session's entries (TranscriptBuilder).
    private static func item(_ row: Row, seq: Int) throws -> TranscriptItem {
        let kind: TranscriptItem.Kind
        switch row.kind {
        case "user":
            kind = .user(text: row.text ?? "", images: [])
        case "assistant":
            kind = .assistant(text: row.text ?? "")
        case "thinking":
            kind = .thinking(text: row.text ?? "")
        case "tool":
            let use = Block(type: "tool_use", id: row.id, name: row.name, input: row.input ?? .object([:]))
            let result = row.result.map { Block(type: "tool_result", text: $0.text, toolUseId: row.id, isError: $0.isError ?? false) }
            kind = .tool(use: use, result: result)
        case "system":
            kind = .system(subtype: row.subtype ?? "", text: row.text ?? "", isError: false, event: nil)
        case "result":
            kind = .result(Entry(seq: Int64(seq), uuid: row.id, kind: "result",
                                 costUsd: row.costUsd, durationMs: row.durationMs.map { Int64($0) }))
        default:
            throw Invalid(description: "row \(row.id): unknown kind \(row.kind)")
        }
        return TranscriptItem(id: row.id, kind: kind)
    }
}

/// The result file of one run (SPEC "Result").
struct BenchResult: Encodable {
    struct Env: Encodable {
        var os: String
        var machine: String
        var refreshHz: Double
        var scale: Double
        var display: String
    }

    struct Fixture: Encodable {
        var name: String
        var sha256: String
    }

    struct Intervals: Encodable, Equatable {
        var p50: Double
        var p95: Double
        var p99: Double
        var max: Double
    }

    struct Clicks: Encodable, Equatable {
        var p50: Double
        var max: Double
    }

    /// When a segment ran, in seconds of the host's monotonic clock
    /// (mach_absolute_time, CACurrentMediaTime), for tools outside the app.
    struct Span: Encodable, Equatable {
        var start: Double
        var end: Double
        /// A scroll that reached the end of the content and stopped there.
        var stoppedAt: Double?
    }

    struct Segment: Encodable {
        var label: String
        var span: Span
        var durationMs: Double
        var frames: Int
        var frameIntervalMs: Intervals
        var droppedFrames: Int
        var hitchMsPerS: Double
        var mainBusyMs: Double
        /// CPU of every thread of the app's process, the harness's checks left out.
        var appCpuMs: Double?
        /// CPU of the WindowServer (everything on screen, not only this app).
        var windowServerCpuMs: Double?
        var rowsEntered: Int
        var overlapFrames: Int
        var worstOverlapPt: Double
        var blankFrames: Int
        var worstBlankPt: Double
        var jumpFrames: Int
        var worstJumpPt: Double
        var settledBad: Int
        var clickToSettledMs: Clicks?
        var extra: SegmentExtra
    }

    /// Not in SPEC: how the harness measured a segment.
    struct SegmentExtra: Encodable {
        /// Main-thread CPU of the harness's own row checks (left out of mainBusyMs).
        var auditMs: Double
        /// Rows whose measured height the table had wrong at the settle check (exact vs cached).
        var cacheMismatchRows: Int
        /// Intervals over 1.5 periods while the main thread used less than half of
        /// the interval (waiting on the clock or the window server) ...
        var longIntervalsIdle: Int
        /// ... and while it used at least half (the app's own work).
        var longIntervalsBusy: Int
        /// toggle: targets scrolled into view before their click.
        var toggleScrolledIntoView: Int?
    }

    var spec = 1
    var stack = "binary-macos"
    var variant: String
    var rev: String
    var valid: Bool
    var reason: String?
    var input: String
    var env: Env
    var scenario: String
    var fixture: Fixture
    var openMs: Double?
    var memoryMb: Double?
    var segments: [Segment]
    /// Not in SPEC: how the run was measured, for reading the numbers.
    var extra: [String: String]
}

/// The arithmetic of SPEC "Measurements".
enum BenchMath {
    /// Nearest-rank percentile (`p` in 0...100) of unsorted values; 0 when empty.
    static func percentile(_ values: [Double], _ p: Double) -> Double {
        guard !values.isEmpty else { return 0 }
        let sorted = values.sorted()
        let rank = Int((p / 100 * Double(sorted.count)).rounded(.up))
        return sorted[min(max(rank, 1), sorted.count) - 1]
    }

    static func median(_ values: [Double]) -> Double { percentile(values, 50) }

    static func intervals(_ values: [Double]) -> BenchResult.Intervals {
        BenchResult.Intervals(p50: percentile(values, 50), p95: percentile(values, 95),
                              p99: percentile(values, 99), max: values.max() ?? 0)
    }

    /// Sum over intervals of `round(interval / period) - 1`. An interval
    /// shorter than half a period (two callbacks for one refresh) counts 0,
    /// not -1.
    static func droppedFrames(_ intervals: [Double], period: Double) -> Int {
        intervals.reduce(0) { $0 + max(0, Int((($1 / period)).rounded()) - 1) }
    }

    /// Time past one period of intervals longer than 1.5 periods, per second of `durationMs`.
    static func hitchMsPerS(_ intervals: [Double], period: Double, durationMs: Double) -> Double {
        guard durationMs > 0 else { return 0 }
        let hitch = intervals.filter { $0 > 1.5 * period }.reduce(0) { $0 + ($1 - period) }
        return hitch / (durationMs / 1000)
    }

    /// The first idle second's median interval is within 10% of the period.
    static func pacingOK(_ intervals: [Double], period: Double) -> Bool {
        guard !intervals.isEmpty else { return false }
        return abs(median(intervals) - period) <= 0.1 * period
    }

    /// Time from a click to the first frame after which the row's height no
    /// longer changes. `frames` are (display time, height) from the frame
    /// before the click on; nil if the height never changed.
    static func settleTime(click: Double, frames: [(time: Double, height: Double?)]) -> Double? {
        var last: Double?
        var lastChange: Double?
        for f in frames {
            if let h = f.height {
                if let prev = last, abs(h - prev) > 0.5, f.time >= click { lastChange = f.time }
                last = h
            }
        }
        return lastChange.map { $0 - click }
    }

    static func round1(_ v: Double) -> Double { (v * 10).rounded() / 10 }
}
#endif
