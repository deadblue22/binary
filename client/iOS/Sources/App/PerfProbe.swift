import UIKit

/// BINARY_PERF=1: one line a second on stdout with the frames the display
/// link delivered, the longest gap between two of them, the time lost to
/// gaps of more than two frames, the main thread's CPU share and the app's
/// memory, then what `Perf.time` measured in that second.
///   BINARY_PERF_SCROLL=<s>   that long after launch, scroll the largest
///                            scroll view up for 4 s and back down for 4 s
/// Read it with `xcrun simctl launch --console-pty <device> <bundle id>`.
@MainActor
final class PerfProbe: NSObject {
    static let shared = PerfProbe()

    private var link: CADisplayLink?
    private var last: CFTimeInterval = 0
    private var windowStart: CFTimeInterval = 0
    private var frames = 0
    private var worst: CFTimeInterval = 0
    private var lost: CFTimeInterval = 0
    private var cpuStart: UInt64 = 0
    private var scroll: (view: UIScrollView, until: CFTimeInterval, velocity: CGFloat)?

    func start() {
        guard Perf.enabled, link == nil else { return }
        let l = CADisplayLink(target: self, selector: #selector(tick(_:)))
        l.add(to: .main, forMode: .common)
        link = l
        if let delay = Double(DebugHooks.env["BINARY_PERF_SCROLL"] ?? "") {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { self.beginScroll(velocity: -2400) }
        }
    }

    private func beginScroll(velocity: CGFloat) {
        guard let window = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first,
              let view = Self.largestScrollView(in: window) else {
            Perf.mark("scroll: no scroll view")
            return
        }
        Perf.mark("scroll \(velocity < 0 ? "up" : "down") start, content \(Int(view.contentSize.height))")
        scroll = (view, CACurrentMediaTime() + 4, velocity)
    }

    private static func largestScrollView(in view: UIView) -> UIScrollView? {
        var best: UIScrollView?
        func walk(_ v: UIView) {
            if let s = v as? UIScrollView, s.window != nil, s.bounds.height > (best?.bounds.height ?? 200),
               s.contentSize.height > s.bounds.height {
                best = s
            }
            v.subviews.forEach(walk)
        }
        walk(view)
        return best
    }

    @objc private func tick(_ l: CADisplayLink) {
        let now = l.timestamp
        if last == 0 {
            last = now
            windowStart = now
            cpuStart = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            return
        }
        let gap = now - last
        last = now
        frames += 1
        worst = max(worst, gap)
        let frame = l.duration > 0 ? l.duration : 1.0 / 60
        if gap > frame * 2.5 { lost += gap - frame }

        if let s = scroll {
            if CACurrentMediaTime() >= s.until {
                scroll = nil
                Perf.mark("scroll end, offset \(Int(s.view.contentOffset.y)), content \(Int(s.view.contentSize.height))")
                if s.velocity < 0 { beginScroll(velocity: -s.velocity) }
            } else {
                var o = s.view.contentOffset
                let top = -s.view.adjustedContentInset.top
                let bottom = max(top, s.view.contentSize.height - s.view.bounds.height + s.view.adjustedContentInset.bottom)
                o.y = min(bottom, max(top, o.y + s.velocity * CGFloat(gap)))
                s.view.contentOffset = o
            }
        }

        let elapsed = now - windowStart
        guard elapsed >= 1 else { return }
        let cpu = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
        let share = Double(cpu - cpuStart) / 1e9 / elapsed * 100
        var line = String(format: "PERF %.3f frames=%d worst=%.0fms lost=%.0fms main=%.0f%% mem=%.0fMB",
                          ProcessInfo.processInfo.systemUptime, frames, worst * 1000, lost * 1000, share, Self.footprint())
        for (name, t) in Perf.drain().sorted(by: { $0.key < $1.key }) {
            line += String(format: " %@=%d/%.1fms", name, t.count, t.seconds * 1000)
        }
        Perf.log(line)
        windowStart = now
        cpuStart = cpu
        frames = 0
        worst = 0
        lost = 0
    }

    /// The app's memory footprint in megabytes, as Xcode's gauge shows it.
    private static func footprint() -> Double {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
        let r = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return r == KERN_SUCCESS ? Double(info.phys_footprint) / 1_048_576 : 0
    }
}
