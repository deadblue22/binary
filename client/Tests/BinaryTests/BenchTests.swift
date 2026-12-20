#if os(macOS)
import XCTest
@testable import Binary

final class BenchMathTests: XCTestCase {
    func testNearestRankPercentiles() {
        let v = (1...100).map(Double.init).shuffled()
        XCTAssertEqual(BenchMath.percentile(v, 50), 50)
        XCTAssertEqual(BenchMath.percentile(v, 95), 95)
        XCTAssertEqual(BenchMath.percentile(v, 99), 99)
        XCTAssertEqual(BenchMath.percentile(v, 100), 100)
        XCTAssertEqual(BenchMath.percentile([7], 99), 7)
        XCTAssertEqual(BenchMath.percentile([], 50), 0)
        XCTAssertEqual(BenchMath.percentile([1, 2, 3, 4], 50), 2)
        XCTAssertEqual(BenchMath.intervals([10, 30, 20]), .init(p50: 20, p95: 30, p99: 30, max: 30))
    }

    func testDroppedFrames() {
        let p = 10.0
        // On time, one missed refresh, two missed (rounded), and a double callback.
        XCTAssertEqual(BenchMath.droppedFrames([10, 10.4], period: p), 0)
        XCTAssertEqual(BenchMath.droppedFrames([20], period: p), 1)
        XCTAssertEqual(BenchMath.droppedFrames([26], period: p), 2)
        XCTAssertEqual(BenchMath.droppedFrames([14, 16], period: p), 1)
        XCTAssertEqual(BenchMath.droppedFrames([2], period: p), 0)
    }

    func testHitchTime() {
        let p = 10.0
        // Only intervals over 1.5 periods count, by what they exceed one period.
        XCTAssertEqual(BenchMath.hitchMsPerS([10, 15, 16, 40], period: p, durationMs: 2000), (6 + 30) / 2, accuracy: 1e-9)
        XCTAssertEqual(BenchMath.hitchMsPerS([10, 10], period: p, durationMs: 1000), 0)
        XCTAssertEqual(BenchMath.hitchMsPerS([40], period: p, durationMs: 0), 0)
    }

    func testPacing() {
        XCTAssertTrue(BenchMath.pacingOK([10, 10, 10.9, 25], period: 10))
        XCTAssertFalse(BenchMath.pacingOK([12, 12, 12], period: 10))
        XCTAssertFalse(BenchMath.pacingOK([], period: 10))
    }

    func testSettleTime() {
        // Height before the click, then two changes, then steady.
        let frames: [(time: Double, height: Double?)] = [(0.9, 23), (1.01, 23), (1.02, 300), (1.03, nil), (1.04, 481), (1.05, 481)]
        XCTAssertEqual(BenchMath.settleTime(click: 1.0, frames: frames)!, 0.04, accuracy: 1e-9)
        XCTAssertNil(BenchMath.settleTime(click: 1.0, frames: [(0.9, 23), (1.01, 23)]))
    }
}

final class BenchFixtureTests: XCTestCase {
    func testDecodesEveryKind() throws {
        let json = """
        {"spec":1,"name":"t","stream":"# Hi","rows":[
          {"id":"r0","kind":"user","text":"hello"},
          {"id":"r1","kind":"thinking","text":"hmm"},
          {"id":"r2","kind":"assistant","text":"**bold**"},
          {"id":"r3","kind":"tool","name":"Bash","input":{"command":"ls"},"result":{"text":"a","isError":true}},
          {"id":"r4","kind":"tool","name":"Read","input":{"file_path":"/x"},"result":null},
          {"id":"r5","kind":"system","subtype":"interrupted","text":"Interrupted"},
          {"id":"r6","kind":"result","durationMs":81234,"costUsd":0.42}
        ]}
        """
        let f = try BenchFixture.decode(Data(json.utf8))
        XCTAssertEqual(f.name, "t")
        XCTAssertEqual(f.stream, "# Hi")
        XCTAssertEqual(f.items.map(\.id), ["r0", "r1", "r2", "r3", "r4", "r5", "r6"])
        XCTAssertEqual(f.items[0].kind, .user(text: "hello", images: []))
        XCTAssertEqual(f.items[1].kind, .thinking(text: "hmm"))
        XCTAssertEqual(f.items[2].kind, .assistant(text: "**bold**"))
        guard case .tool(let use, let result) = f.items[3].kind else { return XCTFail() }
        XCTAssertEqual(use.name, "Bash")
        XCTAssertEqual(use.input?["command"]?.string, "ls")
        XCTAssertEqual(result?.text, "a")
        XCTAssertEqual(result?.isError, true)
        guard case .tool(_, let running) = f.items[4].kind else { return XCTFail() }
        XCTAssertNil(running)
        XCTAssertEqual(f.items[5].kind, .system(subtype: "interrupted", text: "Interrupted", isError: false, event: nil))
        guard case .result(let e) = f.items[6].kind else { return XCTFail() }
        XCTAssertEqual(e.durationMs, 81234)
        XCTAssertEqual(e.costUsd, 0.42)
    }

    func testRejectsUnknownKind() {
        let json = #"{"spec":1,"name":"t","stream":"","rows":[{"id":"r0","kind":"image"}]}"#
        XCTAssertThrowsError(try BenchFixture.decode(Data(json.utf8)))
    }

    func testScenarioChecks() throws {
        let ok = #"{"spec":1,"name":"s","fixture":"f","viewport":{"width":1,"height":1},"history":{"all":true},"steps":[{"op":"wait","ms":1}]}"#
        XCTAssertNil(try JSONDecoder().decode(BenchScenario.self, from: Data(ok.utf8)).problem())
        let bad = #"{"spec":1,"name":"s","fixture":"f","viewport":{"width":1,"height":1},"history":{"all":true},"steps":[{"op":"scroll","direction":"up"}]}"#
        XCTAssertNotNil(try JSONDecoder().decode(BenchScenario.self, from: Data(bad.utf8)).problem())
    }

    @MainActor
    func testSourcePagesOlderRows() async throws {
        let items = (0..<10).map { TranscriptItem(id: "r\($0)", kind: .assistant(text: "\($0)")) }
        let source = BenchSource(fixture: BenchFixture(name: "t", items: items, stream: "abcdef"),
                                 history: .init(all: nil, initialRows: 3, pageRows: 4, pageDelayMs: 0))
        XCTAssertEqual(source.items.map(\.id), ["r7", "r8", "r9"])
        XCTAssertTrue(source.hasMore)
        await source.loadOlder()
        XCTAssertEqual(source.items.first?.id, "r3")
        await source.loadOlder()
        XCTAssertEqual(source.items.count, 10)
        XCTAssertFalse(source.hasMore)
        source.stream(upTo: 4)
        XCTAssertEqual(source.partial?.text, "abcd")
        XCTAssertEqual(source.partial?.type, "text")
        source.stream(upTo: 99)
        XCTAssertEqual(source.partial?.text, "abcdef")
    }
}

final class BenchCPUTests: XCTestCase {
    func testPsTime() {
        XCTAssertEqual(BenchCPU.parsePsTime(" 0:00.05\n"), 50)
        XCTAssertEqual(BenchCPU.parsePsTime("8474:06.78")!, (8474 * 60 + 6.78) * 1000, accuracy: 0.001)
        XCTAssertEqual(BenchCPU.parsePsTime("1-02:00:00.00"), (86400 + 7200) * 1000)
        XCTAssertNil(BenchCPU.parsePsTime(""))
    }

    func testAppTimeGrows() {
        let a = BenchCPU.appMs()
        var x = 0.0
        for i in 0..<3_000_000 { x += sqrt(Double(i)) }
        XCTAssertGreaterThan(x, 0)
        XCTAssertGreaterThan(BenchCPU.appMs(), a)
    }
}
#endif
