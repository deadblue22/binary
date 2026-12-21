/// Frame counting as bench/SPEC.md "Measurements" defines it.
public enum FrameMath {
    /// Sum over intervals of `round(interval / period) - 1`. An interval
    /// shorter than half a period (two callbacks for one refresh) counts 0,
    /// not -1.
    public static func droppedFrames(_ intervals: [Double], period: Double) -> Int {
        intervals.reduce(0) { $0 + max(0, Int((($1 / period)).rounded()) - 1) }
    }
}

/// The last second of frames and main-thread time, for the performance
/// overlay. Each frame adds a timestamp; a reading, taken a few times a
/// second, drops what fell out of the window and does the arithmetic.
public struct FrameWindow {
    public struct Reading: Equatable {
        /// Frames delivered in the window.
        public var frames: Int
        /// The longest interval ending in the window, ms (0 before there are two frames).
        public var longestMs: Double
        /// `FrameMath.droppedFrames` of the intervals ending in the window.
        public var dropped: Int
        /// Share of the window the main thread was busy, 0...1.
        public var busy: Double

        public init(frames: Int, longestMs: Double, dropped: Int, busy: Double) {
            self.frames = frames
            self.longestMs = longestMs
            self.dropped = dropped
            self.busy = busy
        }
    }

    /// Seconds.
    public let span: Double
    /// Frame times, oldest first; the first may lie before the window, as the
    /// start of the window's first interval.
    private var times: [Double] = []
    /// (time, main-thread CPU) at each reading, oldest first.
    private var cpu: [(time: Double, cpu: Double)] = []

    public init(span: Double = 1) { self.span = span }

    /// Where the busy share starts counting from until a second has passed:
    /// the main thread's CPU time (seconds) at `time`.
    public mutating func begin(at time: Double, mainCPU: Double) {
        cpu = [(time, mainCPU)]
    }

    /// A frame shown at `time` (seconds, any clock that only goes forward).
    public mutating func frame(at time: Double) {
        times.append(time)
    }

    /// The window ending at `now`, normally the time of the latest frame.
    /// `mainCPU` is the main thread's CPU time (seconds) at `now`; `period`
    /// is the display's refresh period, seconds.
    public mutating func reading(at now: Double, mainCPU: Double, period: Double) -> Reading {
        let start = now - span
        // Readings are taken on a frame: the frame a whole window back, on
        // the window's far edge, belongs to the window before (a display's
        // period is a hair off its nominal rate, so the edge is half a period in).
        let edge = start + period / 2
        // Keep the last frame at or before the edge: the first interval begins there.
        if let first = times.firstIndex(where: { $0 > edge }) {
            if first > 1 { times.removeFirst(first - 1) }
        } else if times.count > 1 {
            times.removeFirst(times.count - 1)
        }
        var frames = 0
        var longest = 0.0
        var intervals: [Double] = []
        intervals.reserveCapacity(times.count)
        for (i, t) in times.enumerated() where t > edge {
            frames += 1
            if i > 0 {
                let ms = (t - times[i - 1]) * 1000
                intervals.append(ms)
                longest = max(longest, ms)
            }
        }

        // Busy: CPU time since the last sample at or before the start (the
        // oldest one until there is such a sample), over the time between.
        // Readings come on frames, a frame or so off their schedule: a tenth
        // of the window of slack keeps the one taken a window ago.
        cpu.append((now, mainCPU))
        if let last = cpu.lastIndex(where: { $0.time <= start + span / 10 }), last > 0 { cpu.removeFirst(last) }
        var busy = 0.0
        if let from = cpu.first, now > from.time {
            busy = min(1, max(0, (mainCPU - from.cpu) / (now - from.time)))
        }
        return Reading(frames: frames, longestMs: longest,
                       dropped: FrameMath.droppedFrames(intervals, period: period * 1000), busy: busy)
    }
}
