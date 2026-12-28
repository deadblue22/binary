import XCTest
@testable import BinaryShared

final class UsageDisplayTests: XCTestCase {
    func testPoolsAndRingUseIndependentOrder() {
        let plan = PlanUsage(available: true, windows: [
            .init(kind: "3p-5h", percent: 0), .init(kind: "five_hour", percent: 10),
            .init(kind: "3p-weekly", percent: 100), .init(kind: "seven_day", percent: 6),
            .init(kind: "future", percent: 12)
        ], at: "")
        let groups = plan.groups(for: .agy)
        XCTAssertEqual(groups.map { $0.windows.map(\.percent) }, [[6, 100], [10, 0], [12]])
        XCTAssertEqual(groups[0].windows.map { $0.label(for: .agy) }, ["Gemini", "Claude & GPT"])
        XCTAssertEqual(plan.arcs.map { $0.window.percent }, [10, 6])
        XCTAssertEqual(plan.arcs.map(\.sweep), [100, 220])
        XCTAssertEqual(plan.groups(for: .codex).first?.windows.first?.kind, "seven_day")
    }

    func testMissingPeriodsAndCompactResets() {
        let w = PlanUsage.Window(kind: "seven_day", percent: 23, resetsAt: "2026-12-31T12:01:00.000Z")
        let plan = PlanUsage(available: true, windows: [w], at: "")
        XCTAssertEqual(plan.arcs.map(\.sweep), [360])
        XCTAssertEqual(plan.groups(for: .agy).count, 1)
        let reset = WireDate.parse(w.resetsAt!)!
        XCTAssertEqual(w.resetIn(now: reset.addingTimeInterval(-86400)), "1d")
        XCTAssertEqual(w.resetIn(now: reset.addingTimeInterval(-17520)), "4h 52m")
        XCTAssertEqual(w.resetIn(now: reset.addingTimeInterval(-10)), "<1m")
        XCTAssertEqual(w.resetIn(now: reset), "—")
        XCTAssertEqual(PlanUsage.Window(kind: "five_hour", percent: 0).resetIn(now: reset), "—")
    }
}
