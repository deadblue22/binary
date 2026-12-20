import XCTest
@testable import GlassCore

final class GlassTests: XCTestCase {
    func testPsTime() {
        XCTAssertEqual(CPU.parsePsTime("8474:06.78")!, (8474 * 60 + 6.78) * 1000, accuracy: 0.001)
        XCTAssertEqual(CPU.parsePsTime(" 0:00.05\n"), 50)
        XCTAssertEqual(CPU.parsePsTime("1-02:00:00.00"), (86400 + 7200) * 1000)
    }

    /// Pixel rows of a picture: text-like rows every 22 px, from content position `offset`.
    private func picture(offset: Int, height: Int = 400, width: Int = 64, blank: Range<Int>? = nil) -> Scan {
        var px = [UInt32](repeating: 0xffffffff, count: width * height)
        for y in 0..<height where blank?.contains(y) != true {
            let doc = y + offset
            guard doc % 22 < 14 else { continue }
            var seed = UInt32(truncatingIfNeeded: doc &* 2654435761) | 1
            for x in 0..<width {
                seed ^= seed << 13; seed ^= seed >> 17; seed ^= seed << 5
                if seed % 3 == 0 { px[y * width + x] = seed | 0xff }
            }
        }
        return px.withUnsafeBytes { Scan.scan(base: $0.baseAddress!, bytesPerRow: width * 4, height: height, x0: 0, x1: width, background: 0xffffffff) }
    }

    func testShift() {
        // Scrolling up: the content moves down on screen.
        let a = picture(offset: 1000), b = picture(offset: 940)
        XCTAssertEqual(Shift.estimate(from: a, to: b)?.px, 60)
        XCTAssertEqual(Shift.estimate(from: b, to: a)?.px, -60)
        XCTAssertNil(Shift.estimate(from: a, to: picture(offset: 5000)))
        XCTAssertNotEqual(a.hash, b.hash)
        XCTAssertEqual(a.hash, picture(offset: 1000).hash)
    }

    func testBlankRuns() {
        let s = picture(offset: 0, blank: 100..<200)
        XCTAssertTrue(s.blankRuns(min: 50).contains { $0.lowerBound <= 100 && $0.upperBound >= 200 })
        XCTAssertTrue(picture(offset: 0).blankRuns(min: 50).isEmpty)
    }

    /// A scroll at 3000 pt/s on a 100 Hz display, scale 1: 30 px per refresh.
    private func scroll(refreshes: Int, skip: Set<Int> = [], uncaptured: Set<Int> = [], blankAt: Set<Int> = []) -> [Captured] {
        var out: [Captured] = []
        var shown = 0, last: Scan?
        for k in 0..<refreshes {
            if !skip.contains(k) { shown = k }
            let pic = picture(offset: 100_000 - 30 * shown, blank: blankAt.contains(k) ? 150..<250 : nil)
            defer { last = pic }
            if uncaptured.contains(k) { continue }
            let changed = last.map { $0.hash != pic.hash } ?? true
            let prev = out.last(where: \.changed)
            _ = prev
            out.append(Captured(t: 10 + Double(k) * 0.01, complete: true, changed: changed,
                                shift: nil, blankRuns: pic.blankRuns(min: Glass.minRunPx)))
        }
        // Shifts between consecutive new pictures, as the tool measures them.
        var prevScan: Scan?
        var j = 0
        for k in 0..<refreshes where !uncaptured.contains(k) {
            if !skip.contains(k) { shown = k }
            let pic = picture(offset: 100_000 - 30 * shown, blank: blankAt.contains(k) ? 150..<250 : nil)
            if out[j].changed {
                if let p = prevScan { out[j].shift = Shift.estimate(from: p, to: pic) }
                prevScan = pic
            }
            j += 1
        }
        return out
    }

    private let params = Glass.Params(period: 0.01, scale: 1, heightPx: 400)
    private func segment(_ n: Int) -> SegmentSpec {
        SegmentSpec(label: "s", op: "scroll", start: 10, end: 10 + Double(n) * 0.01, stoppedAt: nil, velocity: 3000, direction: "up")
    }

    func testCleanScroll() {
        let g = Glass.analyze(scroll(refreshes: 100), segment: segment(100), params: params)
        XCTAssertEqual(g.droppedFrames, 0)
        XCTAssertEqual(g.paceErrorFrames, 0)
        XCTAssertEqual(g.uncapturedRefreshes, 0)
        XCTAssertEqual(g.blankFrames, 0)
        XCTAssertEqual(g.frames, 100)
    }

    func testDroppedAndLate() {
        // Every tenth refresh shows the previous picture again: dropped, then a double step at the right pace.
        let g = Glass.analyze(scroll(refreshes: 100, skip: Set(stride(from: 5, to: 100, by: 10))), segment: segment(100), params: params)
        XCTAssertEqual(g.droppedFrames, 10)
        XCTAssertEqual(g.paceErrorFrames, 0)
    }

    func testUncapturedCountsAsNothingNew() {
        // The capture skips refreshes without a new picture: a skipped one counts as dropped.
        let g = Glass.analyze(scroll(refreshes: 100, skip: [20, 40, 60], uncaptured: [20, 40, 60]), segment: segment(100), params: params)
        XCTAssertEqual(g.droppedFrames, 3)
        XCTAssertEqual(g.uncapturedRefreshes, 3)
        XCTAssertEqual(g.paceErrorFrames, 0)
    }

    func testBlankBandIsConfirmedByLaterContent() {
        let g = Glass.analyze(scroll(refreshes: 100, blankAt: [30, 31, 32]), segment: segment(100), params: params)
        XCTAssertEqual(g.blankFrames, 3)
        XCTAssertEqual(g.worstBlankPt ?? 0, 104, accuracy: 8) // the band and the gaps next to it
    }
}
