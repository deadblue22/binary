import Foundation

/// One callback of the capture stream.
public struct Captured {
    /// When the picture was shown, on `Clock` (seconds).
    public var t: Double
    /// The window server had a new picture of the window (ScreenCaptureKit's
    /// `complete`); false for `idle`, which repeats the last one.
    public var complete: Bool
    /// The picture differs from the previous one in the rows' column.
    public var changed: Bool
    /// Vertical shift from the previous changed picture, if the rows could be matched.
    public var shift: Shift?
    /// Pixel rows of the column that are all background, in runs of at least `Glass.minRunPx`.
    public var blankRuns: [Range<Int>]

    public init(t: Double, complete: Bool, changed: Bool, shift: Shift?, blankRuns: [Range<Int>]) {
        self.t = t; self.complete = complete; self.changed = changed; self.shift = shift; self.blankRuns = blankRuns
    }
}

/// A measured segment as the harness timed it.
public struct SegmentSpec {
    public var label: String
    public var op: String
    public var start: Double
    public var end: Double
    /// A scroll that reached the end of the content and stopped here.
    public var stoppedAt: Double?
    /// Scroll only: pt/s, and +1 when the content moves down on screen (scrolling up).
    public var velocity: Double?
    public var sign: Double

    public init(label: String, op: String, start: Double, end: Double, stoppedAt: Double?, velocity: Double?, direction: String?) {
        self.label = label; self.op = op; self.start = start; self.end = end; self.stoppedAt = stoppedAt
        self.velocity = velocity
        sign = direction == "up" ? 1 : -1
    }
}

public struct Intervals: Codable, Equatable {
    public var p50: Double
    public var p95: Double
    public var p99: Double
    public var max: Double
}

/// The `glass` object of a segment (SPEC "Glass").
public struct GlassSegment: Codable, Equatable {
    /// Refreshes of the display between the segment's start and end.
    public var refreshes: Int
    /// Distinct pictures of the rows' column shown in the segment.
    public var frames: Int
    /// Between consecutive distinct pictures.
    public var frameIntervalMs: Intervals
    /// Refreshes the capture reported on (a new picture or none) per refresh of the segment.
    public var coverage: Double
    /// Refreshes the capture did not report on at all (they are counted as showing nothing new).
    public var uncapturedRefreshes: Int
    // Scroll segments only (nil otherwise), from the first picture that moved to the last.
    /// Refreshes without a new picture between the first and the last new picture of the motion.
    public var droppedFrames: Int?
    /// Pictures that moved by more than the tolerance away from velocity × time since the previous one.
    public var paceErrorFrames: Int?
    public var worstPaceErrorPt: Double?
    /// Pictures whose movement could not be measured (too few distinctive rows in common).
    public var unmatchedFrames: Int?
    /// Pictures with a band of background at least `minBandPt` tall where later pictures show content.
    public var blankFrames: Int?
    public var worstBlankPt: Double?
}

public enum Glass {
    /// Shortest run of background rows kept per picture, in pixels.
    public static let minRunPx = 4
    /// Shortest band that counts as blank, in points.
    public static let minBandPt = 24.0
    /// How long after a picture its blank band is looked for with content.
    public static let confirmWithin = 1.0

    public struct Params {
        public var period: Double
        public var scale: Double
        public var heightPx: Int
        public init(period: Double, scale: Double, heightPx: Int) {
            self.period = period; self.scale = scale; self.heightPx = heightPx
        }
    }

    public static func percentile(_ v: [Double], _ p: Double) -> Double {
        guard !v.isEmpty else { return 0 }
        let s = v.sorted()
        let rank = Int((p / 100 * Double(s.count)).rounded(.up))
        return s[min(max(rank, 1), s.count) - 1]
    }

    static func r1(_ v: Double) -> Double { (v * 10).rounded() / 10 }
    static func r3(_ v: Double) -> Double { (v * 1000).rounded() / 1000 }

    /// Refreshes between two callbacks that the capture did not report on.
    static func missed(_ dt: Double, period: Double) -> Int { max(0, Int((dt / period).rounded()) - 1) }

    /// One entry per refresh: the capture can call back twice for one
    /// refresh (seen with some apps' windows); such callbacks are merged, a
    /// new picture in either making the refresh's picture new.
    public static func perRefresh(_ frames: [Captured], period: Double) -> [Captured] {
        var out: [Captured] = []
        out.reserveCapacity(frames.count)
        for f in frames {
            guard let last = out.last, f.t - last.t < period / 2 else { out.append(f); continue }
            var merged = last
            if f.changed {
                merged.changed = true
                merged.complete = true
                merged.blankRuns = f.blankRuns
                if let a = f.shift { merged.shift = last.changed ? last.shift.map { Shift(px: $0.px + a.px, agreement: min($0.agreement, a.agreement), votes: min($0.votes, a.votes)) } : a }
            }
            out[out.count - 1] = merged
        }
        return out
    }

    public static func analyze(_ captured: [Captured], segment s: SegmentSpec, params p: Params) -> GlassSegment {
        let period = p.period
        let frames = perRefresh(captured, period: period)
        let scroll = s.op == "scroll" && (s.velocity ?? 0) > 0
        let moveEnd = min(s.end, s.stoppedAt ?? s.end)
        // What the last callbacks of the segment asked for is shown a few
        // refreshes later; what the segment's first refreshes show is the
        // step before it.
        let tail = 4 * period
        let inWindow = frames.filter { $0.t >= s.start && $0.t <= s.end + tail }
        let changed = inWindow.filter(\.changed)
        let inSpan = frames.filter { $0.t >= s.start && $0.t <= s.end }
        let refreshes = Int(((s.end - s.start) / period).rounded())
        var uncaptured = 0
        for i in inSpan.indices.dropFirst() { uncaptured += missed(inSpan[i].t - inSpan[i - 1].t, period: period) }

        var intervals: [Double] = []
        for i in changed.indices.dropFirst() { intervals.append((changed[i].t - changed[i - 1].t) * 1000) }
        var out = GlassSegment(
            refreshes: refreshes, frames: changed.count,
            frameIntervalMs: Intervals(p50: r1(percentile(intervals, 50)), p95: r1(percentile(intervals, 95)),
                                       p99: r1(percentile(intervals, 99)), max: r1(intervals.max() ?? 0)),
            coverage: r3(Double(inSpan.count) / Double(max(refreshes, 1))), uncapturedRefreshes: uncaptured)
        guard scroll, let v = s.velocity else { return out }

        // Motion: from the first picture that moved to the last one before the scroll stopped.
        let moving = changed.filter { $0.t <= moveEnd + tail }
        guard !moving.isEmpty else {
            out.droppedFrames = refreshes
            return out
        }
        // Every refresh between two new pictures showed nothing new, whether
        // the capture reported on it (idle) or skipped it: the capture skips
        // refreshes without a new picture, not new pictures (checked against
        // Core Animation's presented times, validate.mjs).
        var dropped = 0
        for i in moving.indices.dropFirst() { dropped += missed(moving[i].t - moving[i - 1].t, period: period) }
        out.droppedFrames = dropped
        var paceErrors = 0, worstPace = 0.0, unmatched = 0
        let tolerance = max(2, 0.3 * v * period)
        for i in moving.indices.dropFirst() {
            let dt = moving[i].t - moving[i - 1].t
            guard let shift = moving[i].shift else { unmatched += 1; continue }
            let expected = s.sign * v * dt
            let err = abs(Double(shift.px) / p.scale - expected)
            if err > tolerance { paceErrors += 1; worstPace = max(worstPace, err) }
        }
        out.paceErrorFrames = paceErrors
        out.worstPaceErrorPt = r1(worstPace)
        out.unmatchedFrames = unmatched

        // Blank bands: background where a later picture of the same place in
        // the content shows something. Places follow the measured shifts (or
        // the velocity where a picture could not be matched).
        var offset = [Double](repeating: 0, count: moving.count)
        for i in moving.indices.dropFirst() {
            let dt = moving[i].t - moving[i - 1].t
            offset[i] = offset[i - 1] + (moving[i].shift.map { Double($0.px) } ?? s.sign * v * dt * p.scale)
        }
        let minBand = Int((minBandPt * p.scale).rounded())
        var blankFrames = 0, worstBlank = 0.0
        for i in moving.indices {
            var worst = 0
            for run in moving[i].blankRuns where run.count >= minBand {
                if confirmed(run, at: i, frames: moving, offset: offset, heightPx: p.heightPx) { worst = max(worst, run.count) }
            }
            if worst > 0 { blankFrames += 1; worstBlank = max(worstBlank, Double(worst) / p.scale) }
        }
        out.blankFrames = blankFrames
        out.worstBlankPt = r1(worstBlank)
        return out
    }

    /// A later picture shows content in at least half of the band, with at least half of it in view.
    static func confirmed(_ run: Range<Int>, at i: Int, frames: [Captured], offset: [Double], heightPx: Int) -> Bool {
        let t = frames[i].t
        var j = i + 1
        while j < frames.count, frames[j].t <= t + confirmWithin {
            let d = Int((offset[j] - offset[i]).rounded())
            let lo = max(0, run.lowerBound + d), hi = min(heightPx, run.upperBound + d)
            if hi - lo >= run.count / 2 {
                var blank = 0
                for b in frames[j].blankRuns {
                    let a = max(lo, b.lowerBound), z = min(hi, b.upperBound)
                    if z > a { blank += z - a }
                }
                if (hi - lo) - blank >= run.count / 2 { return true }
            }
            j += 1
        }
        return false
    }
}
