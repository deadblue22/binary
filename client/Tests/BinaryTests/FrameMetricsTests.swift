import FrameMetrics
import XCTest

/// The arithmetic of the performance overlay's rolling one-second window.
final class FrameMetricsTests: XCTestCase {
    private let period = 1.0 / 120

    /// Frames on these refreshes of a 120 Hz display.
    private func feed(_ w: inout FrameWindow, _ refreshes: ClosedRange<Int>) {
        for k in refreshes { w.frame(at: Double(k) * period) }
    }

    /// The time of refresh `k`: readings are taken on a frame.
    private func at(_ k: Int) -> Double { Double(k) * period }

    func testDroppedMatchesTheBenchmark() {
        let p = 10.0
        XCTAssertEqual(FrameMath.droppedFrames([10, 10.4], period: p), 0)
        XCTAssertEqual(FrameMath.droppedFrames([20], period: p), 1)
        XCTAssertEqual(FrameMath.droppedFrames([26], period: p), 2)
        XCTAssertEqual(FrameMath.droppedFrames([14, 16], period: p), 1)
        XCTAssertEqual(FrameMath.droppedFrames([2], period: p), 0)
    }

    func testEveryRefreshInTheLastSecond() {
        var w = FrameWindow()
        w.begin(at: 0, mainCPU: 0)
        feed(&w, 0...360)
        let r = w.reading(at: at(360), mainCPU: 0, period: period)
        XCTAssertEqual(r.frames, 120)
        XCTAssertEqual(r.dropped, 0)
        XCTAssertEqual(r.longestMs, 1000 * period, accuracy: 0.01)
    }

    /// A display a hair faster than its nominal rate still reads its rate, not one more.
    func testTheFrameOnTheFarEdgeBelongsToTheSecondBefore() {
        var w = FrameWindow()
        let actual = period * 0.9999
        for k in 0...360 { w.frame(at: Double(k) * actual) }
        XCTAssertEqual(w.reading(at: 360 * actual, mainCPU: 0, period: period).frames, 120)
    }

    func testALongFrameIsTheLongestAndCountsItsDroppedRefreshes() {
        var w = FrameWindow()
        // 120 Hz, then a 25 ms frame (three refreshes, two dropped), then 120 Hz again.
        feed(&w, 0...180)
        feed(&w, 183...288)
        let r = w.reading(at: at(288), mainCPU: 0, period: period)
        XCTAssertEqual(r.longestMs, 25, accuracy: 0.01)
        XCTAssertEqual(r.dropped, 2)
        XCTAssertEqual(r.frames, 118)
        // A second later the long frame is out of the window.
        feed(&w, 289...408)
        let later = w.reading(at: at(408), mainCPU: 0, period: period)
        XCTAssertEqual(later.dropped, 0)
        XCTAssertEqual(later.frames, 120)
        XCTAssertEqual(later.longestMs, 1000 * period, accuracy: 0.01)
    }

    /// A stall that began before the window still counts: its interval ends in it.
    func testAnIntervalThatStartedBeforeTheWindowCounts() {
        var w = FrameWindow()
        w.frame(at: 0)
        w.frame(at: 1.2)
        let r = w.reading(at: 1.5, mainCPU: 0, period: period)
        XCTAssertEqual(r.frames, 1)
        XCTAssertEqual(r.longestMs, 1200, accuracy: 0.01)
        XCTAssertEqual(r.dropped, 143)
    }

    func testNoFramesReadsZero() {
        var w = FrameWindow()
        let r = w.reading(at: 5, mainCPU: 0, period: period)
        XCTAssertEqual(r, FrameWindow.Reading(frames: 0, longestMs: 0, dropped: 0, busy: 0))
    }

    func testBusyShareOfTheLastSecond() {
        var w = FrameWindow()
        w.begin(at: 10, mainCPU: 100)
        // 0.2 s of CPU in the first half second, then 0.4 s in each half second after.
        XCTAssertEqual(w.reading(at: 10.5, mainCPU: 100.2, period: period).busy, 0.4, accuracy: 1e-9)
        XCTAssertEqual(w.reading(at: 11.0, mainCPU: 100.6, period: period).busy, 0.6, accuracy: 1e-9)
        // From here on only the last second counts: 0.4 + 0.4 over 1 s.
        XCTAssertEqual(w.reading(at: 11.5, mainCPU: 101.0, period: period).busy, 0.8, accuracy: 1e-9)
        // Readings come on frames, a little late: still the sample of a second ago.
        XCTAssertEqual(w.reading(at: 12.008, mainCPU: 101.1, period: period).busy, 0.5 / 1.008, accuracy: 1e-9)
    }

    func testBusyIsClampedToTheWindow() {
        var w = FrameWindow()
        w.begin(at: 0, mainCPU: 0)
        XCTAssertEqual(w.reading(at: 1, mainCPU: 1.2, period: period).busy, 1)
        XCTAssertEqual(w.reading(at: 2, mainCPU: 1.1, period: period).busy, 0)
    }
}
