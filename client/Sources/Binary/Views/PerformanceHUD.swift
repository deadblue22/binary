#if os(macOS)
import AppKit
import FrameMetrics
import SwiftUI

/// The performance overlay (View > Show Performance): how the last second
/// went, refreshed twice a second, in the top right corner of the
/// conversation. A frame is a refresh of the window's display handed to the
/// main thread (the benchmark's DisplayClock), counted whether or not
/// anything on screen changed: the overlay shows whether the main thread
/// could have delivered every frame, which is what the benchmark measures.
@MainActor
@Observable
final class PerformanceSampler {
    struct Reading: Equatable {
        var frames: Int
        var refreshHz: Int
        var periodMs: Double
        var longestMs: Double
        var dropped: Int
        /// Share of the second the main thread was busy, 0...1.
        var busy: Double
        var memoryMb: Double?

        enum Level { case normal, warning, danger }

        var fps: String { "\(frames) / \(refreshHz)" }
        var frame: String { String(format: "%.1f ms · %d dropped", longestMs, dropped) }
        var main: String { "\(Int((busy * 100).rounded()))%" }
        var memory: String { memoryMb.map { "\(Int($0.rounded())) MB" } ?? "–" }
        /// Danger past four periods, warning with any frame dropped.
        var frameLevel: Level { longestMs > 4 * periodMs ? .danger : dropped > 0 ? .warning : .normal }

        init(_ r: FrameWindow.Reading, period: Double, memoryMb: Double?) {
            frames = r.frames
            refreshHz = Int((1 / period).rounded())
            periodMs = period * 1000
            longestMs = r.longestMs
            dropped = r.dropped
            busy = r.busy
            self.memoryMb = memoryMb
        }
    }

    static let interval = 0.5
    /// Handed every reading; the benchmark's BINARY_BENCH_HUD logs them.
    static var onReading: ((Reading) -> Void)?

    private(set) var reading: Reading?

    @ObservationIgnored private var clock: DisplayClock?
    @ObservationIgnored private var display: CGDirectDisplayID?
    /// Bumped with each clock, so a refresh still on its way from the last one is dropped.
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var frames = FrameWindow()
    @ObservationIgnored private var next = 0.0
    @ObservationIgnored private weak var window: NSWindow?
    @ObservationIgnored private var screenObserver: NSObjectProtocol?

    /// Starts counting the refreshes of the window's display (nil stops).
    func attach(to window: NSWindow?) {
        if window === self.window, clock != nil { return }
        detach()
        guard let window else { return }
        self.window = window
        screenObserver = NotificationCenter.default.addObserver(forName: NSWindow.didChangeScreenNotification, object: window,
                                                                queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.follow() }
        }
        follow()
    }

    func detach() {
        if let screenObserver { NotificationCenter.default.removeObserver(screenObserver) }
        screenObserver = nil
        clock?.stop()
        clock = nil
        display = nil
        window = nil
        generation += 1
    }

    /// The clock of the display the window is on, made anew when it moves to another.
    private func follow() {
        let id = window?.screen.flatMap(Self.displayID) ?? CGMainDisplayID()
        if id == display, clock != nil { return }
        clock?.stop()
        generation += 1
        let gen = generation
        display = id
        frames = FrameWindow()
        next = 0
        clock = DisplayClock(display: id) { [weak self] now, _, period in self?.tick(now: now, period: period, generation: gen) }
    }

    /// Per frame: a timestamp; twice a second, the arithmetic and a reading.
    private func tick(now: Double, period: Double, generation gen: Int) {
        guard gen == generation else { return }
        frames.frame(at: now)
        if next == 0 {
            frames.begin(at: now, mainCPU: ProcessMetrics.threadCPU())
            // The first reading once there is a whole second to read.
            next = now + frames.span
            return
        }
        guard now >= next else { return }
        next += Self.interval
        if next <= now { next = now + Self.interval }
        let r = Reading(frames.reading(at: now, mainCPU: ProcessMetrics.threadCPU(), period: period),
                        period: period, memoryMb: ProcessMetrics.footprintMb())
        reading = r
        Self.onReading?(r)
    }

    private static func displayID(_ screen: NSScreen) -> CGDirectDisplayID? {
        (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
    }
}

/// The overlay's panel. Its own view, so a reading redraws it and nothing
/// under it; it ignores the mouse.
struct PerformanceHUD: View {
    @Environment(\.theme) private var theme
    @State private var sampler = PerformanceSampler()

    var body: some View {
        let r = sampler.reading
        let shape = RoundedRectangle(cornerRadius: theme.controlRadius, style: .continuous)
        Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 2) {
            row("FPS", r?.fps)
            row("Frame", r?.frame, color: frameColor(r))
            row("Main", r?.main)
            row("Memory", r?.memory)
        }
        .font(theme.font(.caption).monospacedDigit())
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(theme.c.surface.opacity(0.85), in: shape)
        .overlay(shape.strokeBorder(theme.c.border, lineWidth: 1))
        .background(WindowReader(sampler: sampler))
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func row(_ label: String, _ value: String?, color: Color? = nil) -> some View {
        GridRow {
            Text(verbatim: label)
            // The widest value the Frame line usually takes: the panel keeps its width as the numbers change.
            ZStack(alignment: .trailing) {
                Text(verbatim: "00.0 ms · 00 dropped").hidden()
                Text(verbatim: value ?? "–")
            }
            .gridColumnAlignment(.trailing)
        }
        .foregroundStyle(color ?? theme.c.textMuted)
    }

    private func frameColor(_ r: PerformanceSampler.Reading?) -> Color {
        switch r?.frameLevel {
        case .danger: return theme.c.danger
        case .warning: return theme.c.warning
        default: return theme.c.textMuted
        }
    }
}

/// Hands the sampler the window the overlay is in, and lets go when it leaves.
private struct WindowReader: NSViewRepresentable {
    let sampler: PerformanceSampler

    func makeNSView(context: Context) -> ReaderView {
        let v = ReaderView()
        v.sampler = sampler
        return v
    }

    func updateNSView(_ v: ReaderView, context: Context) {}

    static func dismantleNSView(_ v: ReaderView, coordinator: ()) {
        v.sampler?.detach()
    }

    final class ReaderView: NSView {
        weak var sampler: PerformanceSampler?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            sampler?.attach(to: window)
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}

private struct PerformanceHUDKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    /// Whether the performance overlay is on (AppearanceStore.performanceHUD).
    var performanceHUD: Bool {
        get { self[PerformanceHUDKey.self] }
        set { self[PerformanceHUDKey.self] = newValue }
    }
}

/// The overlay in the top right corner of this view, while it is on.
private struct PerformanceHUDCorner: View {
    @Environment(\.performanceHUD) private var on

    var body: some View {
        if on {
            PerformanceHUD()
                .padding(.top, 10)
                .padding(.trailing, 10)
        }
    }
}

extension View {
    /// The performance overlay in this view's top right corner, inset 10 pt, while it is on.
    func performanceHUDCorner() -> some View {
        overlay(alignment: .topTrailing) { PerformanceHUDCorner() }
    }
}
#endif
