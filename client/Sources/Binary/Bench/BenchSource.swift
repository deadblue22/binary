#if os(macOS)
import Foundation
import Observation

/// A transcript fed from a benchmark fixture instead of a server: the last
/// rows first, older pages on request after a delay, and a streaming
/// assistant row at the end (SPEC "history", `stream`).
@MainActor
@Observable
final class BenchSource: TranscriptSource {
    private(set) var items: [TranscriptItem]
    private(set) var hasMore: Bool
    private(set) var loadingOlder = false
    private(set) var partial: Partial?
    let transcriptBusy = false
    let activityText: String? = nil
    let waitingForApproval = false
    /// Where the fixture's tool paths live, so they show relative as in a real session.
    let cwd: String? = "/work/repo"

    @ObservationIgnored private let all: [TranscriptItem]
    @ObservationIgnored private let pageRows: Int
    @ObservationIgnored private let pageDelay: Double
    @ObservationIgnored private let stream: [Character]
    /// Characters of `stream` shown so far.
    @ObservationIgnored private(set) var streamed = 0
    /// Pages loaded, for the log.
    @ObservationIgnored private(set) var pages = 0

    init(fixture: BenchFixture, history: BenchScenario.History) {
        all = fixture.items
        stream = Array(fixture.stream)
        let shown = history.all == true ? fixture.items : Array(fixture.items.suffix(history.initialRows ?? fixture.items.count))
        items = shown
        pageRows = max(history.pageRows ?? 300, 1)
        pageDelay = (history.pageDelayMs ?? 0) / 1000
        hasMore = shown.count < fixture.items.count
    }

    func loadOlder() async {
        guard hasMore, !loadingOlder else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        if pageDelay > 0 { try? await Task.sleep(nanoseconds: UInt64(pageDelay * 1_000_000_000)) }
        let end = all.count - items.count
        let start = max(0, end - pageRows)
        items.insert(contentsOf: all[start..<end], at: 0)
        hasMore = start > 0
        pages += 1
    }

    /// Shows the stream up to `count` characters as the streaming row.
    func stream(upTo count: Int) {
        let n = min(count, stream.count)
        guard n != streamed || partial == nil else { return }
        streamed = n
        partial = Partial(messageId: "bench-stream", index: 0, type: "text", text: String(stream[0..<n]), size: 0)
    }

    var streamLength: Int { stream.count }
}
#endif
