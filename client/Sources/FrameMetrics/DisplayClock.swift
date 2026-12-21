#if os(macOS)
import CoreVideo
import Foundation

/// The refreshes of one display, delivered on the main thread.
///
/// AppKit delivers CADisplayLink callbacks (NSView's and NSScreen's alike) on
/// the process's update cycle, which in a run follows the main display: on a
/// 100 Hz main display, the link of a window on the 120 Hz built-in panel
/// fired every 10 ms while reporting 120 Hz timestamps, so every fifth
/// interval read two periods though the main thread was idle. A CVDisplayLink
/// runs on the display's own vsync; each refresh is handed to the main thread,
/// at most one at a time, so a main thread still busy at the next refresh
/// still shows as a long interval.
public final class DisplayClock: @unchecked Sendable {
    /// `now` is the refresh being shown and `target` the next one, in
    /// `mach_absolute_time` seconds; `period` is the display's, in seconds.
    public typealias Tick = @MainActor (_ now: Double, _ target: Double, _ period: Double) -> Void
    private var link: CVDisplayLink?
    private let lock = NSLock()
    private var pending = false
    private var latest = (now: 0.0, target: 0.0, period: 0.0)

    public init?(display: CGDirectDisplayID, tick: @escaping Tick) {
        guard CVDisplayLinkCreateWithCGDisplay(display, &link) == kCVReturnSuccess, let link else { return nil }
        var tb = mach_timebase_info_data_t()
        mach_timebase_info(&tb)
        let unit = Double(tb.numer) / Double(tb.denom) / 1e9
        CVDisplayLinkSetOutputHandler(link) { [weak self] _, now, out, _, _ in
            guard let self else { return kCVReturnSuccess }
            let period = Double(now.pointee.videoRefreshPeriod) / Double(max(now.pointee.videoTimeScale, 1))
            self.lock.lock()
            // The refresh being shown and the next one, on the display's grid
            // (the callback's own "now" wanders by a millisecond or two).
            let target = Double(out.pointee.hostTime) * unit
            self.latest = (target - period, target, period)
            let post = !self.pending
            self.pending = true
            self.lock.unlock()
            guard post else { return kCVReturnSuccess }
            DispatchQueue.main.async {
                self.lock.lock()
                let v = self.latest
                self.pending = false
                self.lock.unlock()
                MainActor.assumeIsolated { tick(v.now, v.target, v.period) }
            }
            return kCVReturnSuccess
        }
        CVDisplayLinkStart(link)
    }

    /// Call before letting go of the clock: the link runs until stopped.
    public func stop() {
        if let link { CVDisplayLinkStop(link) }
    }
}
#endif
