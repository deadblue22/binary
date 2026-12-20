#if os(macOS)
import AppKit
import CryptoKit
import QuartzCore
import SwiftUI

/// Bench mode: plays a scenario of the rendering benchmark (bench/SPEC.md)
/// on the real transcript, fed from a fixture, and writes the result file.
///   BINARY_BENCH_SCENARIO=<file.json>  the scenario (turns bench mode on)
///   BINARY_BENCH_FIXTURE=<file.json>   the fixture it names
///   BINARY_BENCH_OUT=<file.json>       where the result goes
///   BINARY_BENCH_AUDIT=0               skip the per-frame row checks (to measure their cost)
///   BINARY_BENCH_REV=<sha>             the revision written to the result
///   BENCH_DISPLAY=main|internal|<n>    the screen for the window: the menu bar's (default), the
///                                      built-in panel, or the n-th of NSScreen.screens
///   BINARY_BENCH_FIXTURE_SHA256=<hex>  the run doesn't count unless the fixture has this hash
///   BENCH_PLACE=left|right             the window's corner of the screen (default top left)
///   BENCH_CLOCK=cvdisplaylink|cadisplaylink  what clocks the frames (default cvdisplaylink, see DisplayClock)
///   BINARY_BENCH_FRAMES=<file.csv>     write one line per frame: timing, main-thread CPU, check cost
///   BENCH_GLASS=<dir>                  take part in the glass handshake (SPEC "Glass"): announce the
///                                      window in <dir>/window.json once the transcript is open, and wait
///                                      for <dir>/ready or <dir>/failed (at most 10 s) before the first step
/// Bench mode connects to no server and leaves the user's settings alone; it
/// exits 0 when the run counts and 1 when it doesn't (the reason is in the result).
struct BenchConfig {
    var scenario: String
    var fixture: String
    var out: String
    var audit: Bool
    var rev: String
    var display: String
    var fixtureSHA: String?

    static func fromEnvironment() -> BenchConfig? {
        let env = ProcessInfo.processInfo.environment
        guard let scenario = env["BINARY_BENCH_SCENARIO"] else { return nil }
        return BenchConfig(scenario: scenario, fixture: env["BINARY_BENCH_FIXTURE"] ?? "",
                           out: env["BINARY_BENCH_OUT"] ?? "bench-result.json",
                           audit: env["BINARY_BENCH_AUDIT"] != "0",
                           rev: env["BINARY_BENCH_REV"] ?? "unknown",
                           display: env["BENCH_DISPLAY"] ?? "main",
                           fixtureSHA: env["BINARY_BENCH_FIXTURE_SHA256"])
    }
}

/// The refreshes of the bench window's display, delivered on the main thread.
///
/// AppKit delivers CADisplayLink callbacks (NSView's and NSScreen's alike) on
/// the process's update cycle, which in a run follows the main display: on a
/// 100 Hz main display, the link of a window on the 120 Hz built-in panel
/// fired every 10 ms while reporting 120 Hz timestamps, so every fifth
/// interval read two periods though the main thread was idle. A CVDisplayLink
/// runs on the display's own vsync; each refresh is handed to the main thread,
/// at most one at a time, so a main thread still busy at the next refresh
/// still shows as a long interval.
final class DisplayClock: @unchecked Sendable {
    typealias Tick = @MainActor (_ now: Double, _ target: Double, _ period: Double) -> Void
    private var link: CVDisplayLink?
    private let lock = NSLock()
    private var pending = false
    private var latest = (now: 0.0, target: 0.0, period: 0.0)

    init?(display: CGDirectDisplayID, tick: @escaping Tick) {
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

    func stop() {
        if let link { CVDisplayLinkStop(link) }
    }
}

enum BenchApp {
    static func run(_ config: BenchConfig) -> Never {
        // Anything that would still write the client's settings writes to a
        // scratch folder instead (checked at the end), and debug hooks that
        // change how the transcript looks are off.
        let scratch = FileManager.default.temporaryDirectory.appendingPathComponent("binary-bench-\(getpid())")
        setenv("BINARY_CLIENT_DIR", scratch.path, 1)
        for key in ["BINARY_SCROLL_TOP", "BINARY_EXPAND_TOOLS", "BINARY_SCROLL_BENCH", "BINARY_SNAPSHOT"] { unsetenv(key) }
        let app = NSApplication.shared
        // No Dock icon and never the active app: the run must not take the keyboard.
        app.setActivationPolicy(.accessory)
        let runner = MainActor.assumeIsolated { BenchRunner(config: config, scratch: scratch) }
        app.delegate = runner
        app.run()
        exit(0)
    }
}

/// The transcript the benchmark measures: TranscriptView as a session shows
/// it, with the default theme.
private struct BenchTranscript: View {
    let source: BenchSource
    @State private var nav = Navigation()

    var body: some View {
        let theme = Theme(style: .binary, size: .medium, lang: .en)
        TranscriptView(source: source)
            .environment(nav)
            .environment(\.theme, theme)
            .tint(theme.c.focus)
            .font(theme.font(.body))
    }
}

/// The app is never active during a run, so AppKit takes every click as the
/// one that would bring the window forward ("first mouse"), which SwiftUI's
/// rows decline: a click on an opened card's header would only activate the
/// window. A user clicks in the active app, so the rows take the click here
/// as they would there. Bench mode only; nothing is drawn differently.
@MainActor
private enum FirstMouse {
    static func accept() {
        let block: @convention(block) (AnyObject, NSEvent?) -> Bool = { _, _ in true }
        class_replaceMethod(type(of: HostedRowCell().host.view), #selector(NSView.acceptsFirstMouse(for:)),
                            imp_implementationWithBlock(block), "B@:@")
    }
}

@MainActor
final class BenchRunner: NSObject, NSApplicationDelegate {
    private let config: BenchConfig
    private let scratch: URL
    private var scenario: BenchScenario!
    private var source: BenchSource!
    private var window: NSWindow!
    private var link: CADisplayLink?
    private var clock: DisplayClock?
    private var observer: CFRunLoopObserver?
    private var activity: NSObjectProtocol?
    private var fixtureInfo = BenchResult.Fixture(name: "", sha256: "")
    private var problems: [String] = []
    private var notes: [String: String] = [:]
    private var displayName = ""
    private var scrolledIntoView = 0
    private var period = 1.0 / 60
    private var refreshHz = 60.0
    private var scale = 2.0

    // Opening
    private var loadStart = 0.0
    private var openMs: Double?
    private var openDeadline = 0.0

    // Frames
    private var lastTimestamp: Double?
    /// The frame whose callback ran last; its rows are checked before the next one.
    private var current: FrameInfo?
    /// The rows as last laid out, not yet assigned to a frame.
    private var pending: Audit?
    /// The rows of the last checked frame.
    private var shown: Audit?
    /// Offset changes asked for since the last checked layout.
    private var asked: CGFloat = 0
    private var auditCPU = 0.0
    private var nextCoverCheck = 0.0

    // Steps
    private var stepIndex = 0
    private var step: Running?
    private var segments: [Segment] = []
    private var idleIntervals: [Double] = []
    private var idleStart: Double?
    private var settleChecks: [(segment: Int, at: Double)] = []
    private var finishing: Double?

    // Glass handshake
    private let glassDir = ProcessInfo.processInfo.environment["BENCH_GLASS"]
    private var glassAnnounced: Double?
    private var glassAnswered = false

    init(config: BenchConfig, scratch: URL) {
        self.config = config
        self.scratch = scratch
    }

    // MARK: Start

    func applicationDidFinishLaunching(_ notification: Notification) {
        // A user scrolling has the app in front, where it isn't napped; the
        // run is in the background, so ask for the same treatment.
        if ProcessInfo.processInfo.environment["BINARY_BENCH_NAP"] != "1" {
            activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical], reason: "rendering benchmark")
        }
        do {
            scenario = try JSONDecoder().decode(BenchScenario.self, from: Data(contentsOf: URL(fileURLWithPath: config.scenario)))
        } catch {
            return fail("cannot read scenario \(config.scenario): \(error)")
        }
        if let problem = scenario.problem() { return fail(problem) }
        log("scenario \(scenario.name), fixture \(config.fixture), audit \(config.audit ? "on" : "off")")
        loadStart = CACurrentMediaTime()
        let path = config.fixture
        Task {
            let loaded = await Task.detached { () -> Result<(BenchFixture, String), Error> in
                Result {
                    let data = try Data(contentsOf: URL(fileURLWithPath: path))
                    let sha = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
                    return (try BenchFixture.decode(data), sha)
                }
            }.value
            switch loaded {
            case .success(let (fixture, sha)): self.show(fixture, sha: sha)
            case .failure(let error): self.fail("cannot read fixture \(path): \(error)")
            }
        }
    }

    private func show(_ fixture: BenchFixture, sha: String) {
        fixtureInfo = BenchResult.Fixture(name: fixture.name, sha256: sha)
        if fixture.name != scenario.fixture { problems.append("fixture is \(fixture.name), scenario wants \(scenario.fixture)") }
        if let want = config.fixtureSHA, want.lowercased() != sha { problems.append("fixture sha256 \(sha) is not \(want)") }
        log("fixture \(fixture.items.count) rows decoded in \(ms(CACurrentMediaTime() - loadStart)) ms")
        source = BenchSource(fixture: fixture, history: scenario.history)

        guard let screen = Self.screen(config.display) else { return fail("no display \(config.display)") }
        displayName = screen.localizedName
        refreshHz = Double(screen.maximumFramesPerSecond)
        period = 1 / refreshHz
        scale = Double(screen.backingScaleFactor)

        let size = NSSize(width: scenario.viewport.width, height: scenario.viewport.height)
        FirstMouse.accept()
        window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .miniaturizable, .resizable],
                          backing: .buffered, defer: false, screen: screen)
        window.isReleasedWhenClosed = false
        window.title = "Binary bench · \(scenario.name)"
        window.tabbingMode = .disallowed
        // Above other apps' windows, which the user may bring forward during the run.
        window.level = .floating
        let host = NSHostingView(rootView: BenchTranscript(source: source))
        // The window keeps the viewport's size, whatever SwiftUI would like.
        host.sizingOptions = []
        window.contentView = host
        window.setContentSize(size)
        // Top left of the screen, below the menu bar; other runs usually sit in the middle.
        // BENCH_PLACE=right: top right, out of the way of another run at the top left.
        let visible = screen.visibleFrame
        let right = ProcessInfo.processInfo.environment["BENCH_PLACE"] == "right"
        window.setFrameTopLeftPoint(NSPoint(x: right ? visible.maxX - 8 - window.frame.width : visible.minX + 8, y: visible.maxY - 8))
        if window.frame.height > visible.height { problems.append("viewport does not fit on the screen") }
        window.orderFrontRegardless()

        let id = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
        if ProcessInfo.processInfo.environment["BENCH_CLOCK"] != "cadisplaylink", let id,
           let clock = DisplayClock(display: id, tick: { [weak self] in self?.frame(now: $0, target: $1, duration: $2) }) {
            self.clock = clock
            notes["clock"] = "CVDisplayLink of the window's display"
        } else {
            let link = host.displayLink(target: self, selector: #selector(tick(_:)))
            let hz = Float(refreshHz)
            link.preferredFrameRateRange = CAFrameRateRange(minimum: hz, maximum: hz, preferred: hz)
            link.add(to: .main, forMode: .common)
            self.link = link
            notes["clock"] = "NSView.displayLink"
        }
        openDeadline = CACurrentMediaTime() + 20
        addObserver()
        if ProcessInfo.processInfo.environment["BINARY_BENCH_DUMP_RUNLOOP"] == "1" {
            log(String(describing: CFRunLoopGetMain()!))
        }
    }

    /// Reads the rows once the run loop iteration's changes are committed:
    /// what was sent is what the next frame shows. AppKit lays out and draws
    /// from Core Animation's commit (the display cycle's, or Core Animation's
    /// run loop observer at order 2000000), so this observer comes right after.
    private func addObserver() {
        let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, true, 2_000_001) { [weak self] _, _ in
            MainActor.assumeIsolated { self?.committed() }
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
        self.observer = observer
    }

    private func committed() {
        // Without the per-frame checks, only until the transcript has opened.
        guard current != nil, config.audit || openMs == nil else { return }
        let t0 = cpu()
        pending = audit(exact: false)
        commits += 1
        auditCPU += cpu() - t0
    }

    private var commits = 0
    /// BINARY_BENCH_FRAMES=<file.csv>: one line per display callback.
    private let traceFile = ProcessInfo.processInfo.environment["BINARY_BENCH_FRAMES"]
    private var traceLines = ["t,target,duration_ms,late_ms,cpu_ms,audit_ms,commits,segment"]
    private var traceCPU = 0.0, traceAudit = 0.0, traceCommits = 0
    private let trace = ProcessInfo.processInfo.environment["BINARY_BENCH_TRACE"] == "1"
    private var frameCount = 0
    private var lastFrameCPU = 0.0
    private var lastFrameAudit = 0.0

    // MARK: Frames

    private struct FrameInfo {
        var timestamp: Double
        var target: Double
        var segment: Int?
        var expect: Expect
    }

    /// What a frame asks of the rows that stay in view.
    private enum Expect {
        /// Not checked (opening, between segments, a resize).
        case none
        /// Move as the scroll offset asked.
        case offset
        /// Follow the end: move up as the content grows.
        case followEnd
        /// Rows above this one stay put; all rows when nil.
        case above(String?)
    }

    private struct Audit {
        var rows: [ProbeRow]
        /// Offset from the top of the content, its height and the view's.
        var offset: CGFloat
        var contentHeight: CGFloat
        var viewHeight: CGFloat
        var atEnd: Bool { offset + viewHeight >= contentHeight - 1 }
        func top(_ r: ProbeRow, flipped: Bool) -> CGFloat {
            (flipped ? r.frame.minY : contentHeight - r.frame.maxY) - offset
        }
    }

    private var scrollView: NSScrollView? { TranscriptProbes.current?.probeScrollView }
    private var flipped: Bool { scrollView?.documentView?.isFlipped ?? true }

    private func audit(exact: Bool) -> Audit? {
        guard let probe = TranscriptProbes.current, let sv = probe.probeScrollView, let doc = sv.documentView else { return nil }
        let clip = sv.contentView.bounds
        let h = doc.frame.height
        let offset = doc.isFlipped ? clip.minY : h - clip.maxY
        return Audit(rows: probe.probeVisibleRows(exact: exact), offset: offset, contentHeight: h, viewHeight: clip.height)
    }

    @objc private func tick(_ link: CADisplayLink) {
        frame(now: link.timestamp, target: link.targetTimestamp, duration: link.duration)
    }

    private func frame(now: Double, target: Double, duration: Double) {
        frameCount += 1
        if let out = traceFile {
            let wall = CACurrentMediaTime(), c = cpu()
            traceLines.append(String(format: "%.6f,%.6f,%.6f,%.6f,%.3f,%.3f,%d,%d", now - loadStart, target - loadStart,
                                     duration * 1000, (wall - now) * 1000, (c - traceCPU) * 1000, (auditCPU - traceAudit) * 1000,
                                     commits - traceCommits, step?.segment ?? -1))
            traceCPU = c; traceAudit = auditCPU; traceCommits = commits
            _ = out
        }
        // The rows as the previous frame showed them.
        if let frame = current {
            check(frame)
        }
        let interval = lastTimestamp.map { (now - $0) * 1000 }
        lastTimestamp = now
        // Main-thread CPU since the last frame, the harness's checks left out.
        let cpuNow = cpu()
        let busy = (cpuNow - lastFrameCPU - (auditCPU - lastFrameAudit)) * 1000
        lastFrameCPU = cpuNow
        lastFrameAudit = auditCPU
        if let interval, let segment = step?.segment {
            segments[segment].intervals.append(interval)
            // A long interval with the main thread mostly idle is the display
            // clock's or the window server's doing; mostly busy, the app's.
            if interval > 1.5 * period * 1000 {
                if busy >= interval / 2 { segments[segment].longBusy += 1 } else { segments[segment].longIdle += 1 }
            }
        }
        if let interval, let start = idleStart, now - start <= 1.0 + period / 2 { idleIntervals.append(interval) }
        watchWindow(now)

        if openMs == nil {
            if CACurrentMediaTime() > openDeadline { return fail("the transcript did not open within 20 s") }
            current = FrameInfo(timestamp: now, target: target, segment: nil, expect: .none)
            return
        }
        if !glassReady(now) {
            current = FrameInfo(timestamp: now, target: target, segment: nil, expect: .none)
            return
        }
        runSettleChecks(now)
        if let end = finishing {
            if now >= end { finish() }
            current = FrameInfo(timestamp: now, target: target, segment: nil, expect: .none)
            return
        }
        advance(now: now, target: target)
        current = FrameInfo(timestamp: now, target: target, segment: step?.segment, expect: step?.expect ?? .none)
    }

    /// Takes the last layout as what frame `frame` showed and checks it.
    private func check(_ frame: FrameInfo) {
        let t0 = cpu()
        defer { auditCPU += cpu() - t0 }
        let fresh = pending != nil
        guard let now = pending ?? shown else { return }
        pending = nil
        let previous = shown
        shown = now

        if openMs == nil, let last = source.items.last?.id,
           let row = now.rows.last, row.id == last, row.hasView, problemsOf(row) == nil {
            openMs = (frame.target - loadStart) * 1000
            log("open in \(Int(openMs!)) ms")
        }
        defer { if fresh { asked = 0 } }
        guard let index = frame.segment else { return }
        var seg = segments[index]
        defer { segments[index] = seg }
        seg.checkedFrames += 1

        var overlap: CGFloat = 0, blank: CGFloat = 0
        for row in now.rows {
            switch problemsOf(row) {
            case .overlap(let d)?: overlap = max(overlap, d)
            case .blank(let d)?: blank = max(blank, d)
            case nil: break
            }
        }
        if overlap > 0 { seg.overlapFrames += 1; seg.worstOverlap = max(seg.worstOverlap, overlap) }
        if blank > 0 { seg.blankFrames += 1; seg.worstBlank = max(seg.worstBlank, blank) }

        // Clicked rows: their height on each frame until the next click.
        if !seg.clicks.isEmpty {
            let c = seg.clicks.count - 1
            let h = now.rows.first { $0.id == seg.clicks[c].id }
            seg.clicks[c].frames.append((frame.target, h.map { Double($0.frame.height) }))
            if let h { seg.clicks[c].collapsedAfter = h.isCollapsedTool }
        }

        guard fresh, let previous else { return }
        let before = Dictionary(previous.rows.map { ($0.id, previous.top($0, flipped: flipped)) }, uniquingKeysWith: { a, _ in a })
        seg.rowsEntered += now.rows.filter { before[$0.id] == nil }.count

        let expected: CGFloat
        var rows = now.rows
        switch frame.expect {
        case .none:
            return
        case .offset:
            expected = -asked
        case .followEnd:
            expected = previous.atEnd ? -(now.contentHeight - previous.contentHeight) : 0
        case .above(let id):
            // Only the harness moves the view here (a toggle target scrolled into view).
            expected = -asked
            if let id {
                guard let i = rows.firstIndex(where: { $0.id == id }) else { return }
                rows = Array(rows[..<i])
            }
        }
        var jump: CGFloat = 0
        var worst: (String, CGFloat)?
        for row in rows {
            guard let was = before[row.id] else { continue }
            let moved = now.top(row, flipped: flipped) - was
            if abs(moved - expected) > jump { jump = abs(moved - expected); worst = (row.id, moved) }
        }
        if jump > 2 { seg.jumpFrames += 1; seg.worstJump = max(seg.worstJump, jump) }
        if trace, jump > 2 || overlap > 0 || blank > 0 {
            log(String(format: "frame %.3f: jump %.1f (%@ moved %.1f, expected %.1f) overlap %.1f blank %.1f offset %.1f->%.1f height %.1f->%.1f",
                       frame.timestamp - loadStart, jump, worst?.0 ?? "-", worst?.1 ?? 0, expected, overlap, blank,
                       previous.offset, now.offset, previous.contentHeight, now.contentHeight))
        }
    }

    private enum RowProblem { case overlap(CGFloat), blank(CGFloat) }

    /// Content taller than its space covers its neighbors or is cut off;
    /// no content, or more than 2 pt less than its space, leaves a gap.
    private func problemsOf(_ row: ProbeRow) -> RowProblem? {
        guard row.hasView else { return row.frame.height > 0 ? .blank(row.frame.height) : nil }
        let d = row.contentHeight - row.frame.height
        if d > 0.5 { return .overlap(d) }
        if d < -2 { return .blank(-d) }
        return nil
    }

    // MARK: Steps

    private struct Segment {
        var label: String
        var op: String
        var start = 0.0
        var end: Double?
        var cpuStart = 0.0
        var cpuEnd = 0.0
        var auditStart = 0.0
        var auditEnd = 0.0
        var appStart = 0.0
        var appEnd = 0.0
        var windowServerStart: Double?
        var windowServerEnd: Double?
        var stoppedAt: Double?
        var intervals: [Double] = []
        var checkedFrames = 0
        var rowsEntered = 0
        var overlapFrames = 0
        var worstOverlap: CGFloat = 0
        var blankFrames = 0
        var worstBlank: CGFloat = 0
        var jumpFrames = 0
        var worstJump: CGFloat = 0
        var settledBad: Int?
        var cacheMismatch = 0
        var scrolledIntoView = 0
        var longIdle = 0
        var longBusy = 0
        var clicks: [Click] = []
    }

    private struct Click {
        var id: String
        var time: Double
        var opening: Bool
        var frames: [(time: Double, height: Double?)]
        var collapsedAfter: Bool?
    }

    private enum Action {
        case wait
        case scroll(Scroll)
        case toggle(Toggle)
        case resize
        case stream(base: Int)
    }

    private struct Scroll {
        var sign: CGFloat
        var velocity: Double
        /// Where the view would be without clamping, from the top of the content.
        var position: CGFloat
        var lastSet: CGFloat
        var lastTarget: Double
        var firstTarget: Double
    }

    private struct Toggle {
        var ids: [String]
        var clicks: [(id: String, opening: Bool)]
        var next = 0
        var scrolledFor: String?
    }

    private struct Running {
        var spec: BenchScenario.Step
        var start: Double
        var end: Double?
        var segment: Int?
        var action: Action
        var expect: Expect
    }

    private func advance(now: Double, target: Double) {
        while true {
            if step == nil {
                guard stepIndex < scenario.steps.count else {
                    // Room for the checks that come after the last segment.
                    let last = settleChecks.map(\.at).max() ?? now
                    finishing = max(now, last) + period
                    return
                }
                step = begin(scenario.steps[stepIndex], now: now, target: target)
                if step == nil { return }
            }
            if let end = step!.end, now >= end - period / 4 {
                endStep(now: now)
                continue
            }
            perform(now: now, target: target)
            return
        }
    }

    private func begin(_ s: BenchScenario.Step, now: Double, target: Double) -> Running? {
        var run = Running(spec: s, start: now, end: nil, segment: nil, action: .wait, expect: .none)
        if let label = s.label {
            segments.append(Segment(label: label, op: s.op, start: now, cpuStart: cpu(), auditStart: auditCPU, appStart: BenchCPU.appMs()))
            let index = segments.count - 1
            run.segment = index
            BenchCPU.windowServerMs { [weak self] in self?.segments[index].windowServerStart = $0 }
        }
        switch s.op {
        case "wait":
            run.end = now + s.ms! / 1000
            run.expect = .above(nil)
            if idleStart == nil { idleStart = now }
        case "scroll":
            guard let y = audit(exact: false)?.offset else { fail("no transcript to scroll"); return nil }
            run.end = now + s.durationMs! / 1000
            run.action = .scroll(Scroll(sign: s.direction == "up" ? -1 : 1, velocity: s.velocity!,
                                        position: y, lastSet: y, lastTarget: target, firstTarget: target))
            run.expect = .offset
        case "toggle":
            guard let a = audit(exact: false) else { fail("no transcript to click"); return nil }
            let ids = a.rows.filter { r in
                r.isCollapsedTool && r.toggle != nil && a.top(r, flipped: flipped) >= 0
                    && a.top(r, flipped: flipped) + r.frame.height <= a.viewHeight
            }.prefix(s.count!).map(\.id)
            if ids.count < s.count! { problems.append("toggle: \(ids.count) collapsed tool rows in view, \(s.count!) asked") }
            // Opened from the bottom one up: a card opening pushes the rows
            // below it down and the rows above stay put. Closed from the top
            // one down: closing a card brings the next one back into view.
            var clicks = ids.reversed().map { (id: $0, opening: true) }
            if s.close == true { clicks += ids.map { (id: $0, opening: false) } }
            run.end = now + Double(clicks.count) * s.intervalMs! / 1000
            run.action = .toggle(Toggle(ids: ids, clicks: clicks))
            run.expect = .above(nil)
        case "resize":
            resize(by: CGFloat(s.dw!))
            run.end = now + (s.settleMs ?? 0) / 1000
            run.action = .resize
        case "stream":
            let base = source.streamed
            run.end = nil
            run.action = .stream(base: base)
            run.expect = .followEnd
        case "toBottom":
            scrollToEnd()
            run.end = now
        default:
            break
        }
        return run
    }

    private func perform(now: Double, target: Double) {
        guard var run = step else { return }
        defer { step = run }
        switch run.action {
        case .wait, .resize:
            break
        case .scroll(var s):
            guard let sv = scrollView, let doc = sv.documentView else { return }
            let clip = sv.contentView.bounds
            let here = doc.isFlipped ? clip.minY : doc.frame.height - clip.maxY
            // Content that grew above (history, measured heights) moved the view
            // with it: the motion continues from where the rows are.
            s.position += here - s.lastSet
            let t = min(target, s.firstTarget + run.spec.durationMs! / 1000)
            s.position += s.sign * CGFloat(s.velocity * (t - s.lastTarget))
            s.lastTarget = t
            let maxOffset = max(0, doc.frame.height - clip.height)
            let to = min(max(s.position, 0), maxOffset)
            if to != s.position, let i = run.segment, segments[i].stoppedAt == nil { segments[i].stoppedAt = now }
            asked += to - here
            setOffset(to)
            s.lastSet = to
            run.action = .scroll(s)
        case .toggle(var t):
            let interval = run.spec.intervalMs! / 1000
            if t.next < t.clicks.count, now >= run.start + Double(t.next) * interval - period / 4 {
                let c = t.clicks[t.next]
                // A target out of view is scrolled into view first, and clicked
                // on the next frame, once the table has laid it out there.
                if t.scrolledFor != c.id, bringIntoView(c.id) {
                    t.scrolledFor = c.id
                    if let segment = run.segment { segments[segment].scrolledIntoView += 1 }
                } else {
                    t.next += 1
                    click(c.id, opening: c.opening, segment: run.segment)
                    run.expect = .above(c.id)
                }
            }
            run.action = .toggle(t)
        case .stream(let base):
            let s = run.spec
            let elapsed = (now - run.start) * 1000
            let chunks = (elapsed / s.chunkMs!).rounded(.down)
            let due = min(s.chars!, Int((s.charsPerSecond! * chunks * s.chunkMs! / 1000).rounded()))
            if base + due > source.streamed { source.stream(upTo: base + due) }
            if due >= s.chars! || source.streamed >= source.streamLength { run.end = now + period }
            // Following the end, or held in place while scrolled away.
            run.expect = .followEnd
        }
    }

    private func endStep(now: Double) {
        guard let run = step else { return }
        if let index = run.segment {
            segments[index].end = now
            segments[index].cpuEnd = cpu()
            segments[index].auditEnd = auditCPU
            segments[index].appEnd = BenchCPU.appMs()
            BenchCPU.windowServerMs { [weak self] in self?.segments[index].windowServerEnd = $0 }
            if case .toggle(let t) = run.action, t.next < t.clicks.count { problems.append("toggle: \(t.clicks.count - t.next) clicks not made") }
            // Rows still wrong 700 ms later, or when the next step that moves
            // anything starts, if that is sooner.
            var gap = 0.0
            for s in scenario.steps[(stepIndex + 1)...] {
                guard s.op == "wait" else { break }
                gap += s.ms! / 1000
            }
            if stepIndex + 1 == scenario.steps.count || scenario.steps[(stepIndex + 1)...].allSatisfy({ $0.op == "wait" }) { gap = .infinity }
            settleChecks.append((index, now + min(0.7, gap)))
        }
        step = nil
        stepIndex += 1
    }

    private func runSettleChecks(_ now: Double) {
        while let i = settleChecks.firstIndex(where: { now >= $0.at - period / 4 }) {
            let check = settleChecks.remove(at: i)
            let t0 = cpu()
            let exact = audit(exact: true)
            let cached = audit(exact: false)
            auditCPU += cpu() - t0
            guard let exact else { continue }
            segments[check.segment].settledBad = exact.rows.filter { problemsOf($0) != nil }.count
            // The per-frame checks trust the heights the table measured: count rows where that is wrong.
            if let cached {
                let was = Dictionary(cached.rows.map { ($0.id, $0.contentHeight) }, uniquingKeysWith: { a, _ in a })
                segments[check.segment].cacheMismatch = exact.rows.filter { r in
                    was[r.id].map { abs($0 - r.contentHeight) > 0.5 } ?? false
                }.count
            }
        }
    }

    // MARK: Input

    private func setOffset(_ fromTop: CGFloat) {
        guard let sv = scrollView, let doc = sv.documentView else { return }
        let clip = sv.contentView
        let y = doc.isFlipped ? fromTop : doc.frame.height - clip.bounds.height - fromTop
        clip.scroll(to: NSPoint(x: clip.bounds.minX, y: y))
        sv.reflectScrolledClipView(clip)
    }

    /// Scrolls a row's toggle point into view if it isn't; false when it is.
    private func bringIntoView(_ id: String) -> Bool {
        guard let a = audit(exact: false), let sv = scrollView, let doc = sv.documentView else { return false }
        let clip = sv.contentView.bounds
        var point: CGPoint?
        if let row = a.rows.first(where: { $0.id == id }) { point = row.toggle }
        if let p = point, clip.insetBy(dx: 0, dy: 20).contains(p) { return false }
        // Not among the visible rows: find it in the table.
        if point == nil, let table = doc as? NSTableView, let i = (0..<table.numberOfRows).first(where: { r in
            (table.view(atColumn: 0, row: r, makeIfNecessary: false) as? TranscriptCell)?.rowID == id }) {
            let rect = table.rect(ofRow: i)
            point = CGPoint(x: rect.midX, y: rect.minY + 20)
        }
        guard let p = point, doc.isFlipped else { return false }
        let here = clip.minY
        // The least scroll that shows the point with room around it.
        let to = p.y < clip.minY + 20 ? p.y - 60 : p.y - clip.height + 80
        let clamped = min(max(to, 0), max(0, doc.frame.height - clip.height))
        asked += clamped - here
        setOffset(clamped)
        return true
    }

    private func scrollToEnd() {
        guard let sv = scrollView, let doc = sv.documentView else { return }
        setOffset(max(0, doc.frame.height - sv.contentView.bounds.height))
    }

    private func resize(by dw: CGFloat) {
        var frame = window.frame
        frame.size.width += dw
        // Keeps its top left corner, as a user dragging the right edge.
        window.setFrame(frame, display: false)
    }

    /// A click on a row with real mouse events, through the event queue.
    private func click(_ id: String, opening: Bool, segment: Int?) {
        guard let row = audit(exact: false)?.rows.first(where: { $0.id == id }), let point = row.toggle,
              let sv = scrollView, let doc = sv.documentView, sv.contentView.bounds.contains(point) else {
            problems.append("toggle: row \(id) not in view to click")
            return
        }
        if trace {
            let hit = window.contentView?.superview?.hitTest(doc.convert(point, to: nil))
            log("click \(id) to \(opening ? "open" : "close") at \(point), row \(row.frame), key \(window.isKeyWindow), hit \(hit.map { String(describing: type(of: $0)) + " " + String(describing: $0.frame) + " in " + String(describing: $0.superview.map { type(of: $0) }) } ?? "-")")
        }
        // The row's height up to now, then on each frame (see check()).
        let time = CACurrentMediaTime()
        if let segment {
            segments[segment].clicks.append(Click(id: id, time: time, opening: opening,
                                                  frames: [(time - 1, Double(row.frame.height))]))
        }
        let p = doc.convert(point, to: nil)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            if let e = NSEvent.mouseEvent(with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                          windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1,
                                          pressure: type == .leftMouseDown ? 1 : 0) {
                NSApp.postEvent(e, atStart: false)
            }
        }
    }

    // MARK: Glass

    /// False until the glass tool has answered (or 10 s have passed), when BENCH_GLASS is set.
    private func glassReady(_ now: Double) -> Bool {
        guard let dir = glassDir, !glassAnswered else { return true }
        if glassAnnounced == nil {
            let frame = window.frame, content = window.contentLayoutRect
            let info: [String: Any] = [
                "pid": Int(getpid()), "windowId": window.windowNumber,
                "content": ["x": content.minX, "y": frame.height - content.maxY, "width": content.width, "height": content.height],
                "scale": scale, "refreshHz": refreshHz,
            ]
            let url = URL(fileURLWithPath: dir)
            if let data = try? JSONSerialization.data(withJSONObject: info) {
                try? data.write(to: url.appendingPathComponent("window.json.tmp"))
                rename(url.appendingPathComponent("window.json.tmp").path, url.appendingPathComponent("window.json").path)
            }
            glassAnnounced = now
            return false
        }
        let base = URL(fileURLWithPath: dir)
        let fm = FileManager.default
        if fm.fileExists(atPath: base.appendingPathComponent("ready").path) {
            glassAnswered = true
        } else if let why = try? String(contentsOf: base.appendingPathComponent("failed"), encoding: .utf8) {
            notes["glass"] = "not measured: " + why
            glassAnswered = true
        } else if now - glassAnnounced! > 10 {
            notes["glass"] = "the glass tool did not answer within 10 s"
            glassAnswered = true
        }
        return glassAnswered
    }

    // MARK: Validity

    private var seen = false

    private func watchWindow(_ now: Double) {
        guard let window, problems.allSatisfy({ !$0.hasPrefix("window") }) else { return }
        let visible = !window.isMiniaturized && window.occlusionState.contains(.visible)
        // The window server reports the window a moment after it is ordered in.
        if !seen {
            seen = visible
            if !visible, openMs != nil, now - loadStart > 5 { problems.append("window never became visible") }
            return
        }
        if !visible {
            problems.append(String(format: "window was not visible at %.1f s", now - loadStart))
            return
        }
        guard now >= nextCoverCheck else { return }
        nextCoverCheck = now + 0.25
        // Off the main thread: listing windows takes milliseconds that would count as the transcript's work.
        let id = CGWindowID(window.windowNumber)
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let other = Self.coveredBy(id) else { return }
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self, self.problems.allSatisfy({ !$0.hasPrefix("window") }) else { return }
                    self.problems.append("window was covered by \(other)")
                }
            }
        }
    }

    /// Another app's window over part of ours.
    nonisolated private static func coveredBy(_ id: CGWindowID) -> String? {
        guard let mine = (CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]])?.first,
              let mineBounds = (mine[kCGWindowBounds as String] as? NSDictionary).flatMap({ CGRect(dictionaryRepresentation: $0 as CFDictionary) }),
              let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], id) as? [[String: Any]] else { return nil }
        let me = Int(getpid())
        for w in above {
            guard (w[kCGWindowOwnerPID as String] as? Int) != me,
                  (w[kCGWindowAlpha as String] as? Double ?? 0) > 0,
                  (w[kCGWindowLayer as String] as? Int ?? 0) < 1000,
                  let b = (w[kCGWindowBounds as String] as? NSDictionary).flatMap({ CGRect(dictionaryRepresentation: $0 as CFDictionary) }),
                  b.intersects(mineBounds) else { continue }
            return (w[kCGWindowOwnerName as String] as? String ?? "?") + " (layer \(w[kCGWindowLayer as String] as? Int ?? 0))"
        }
        return nil
    }

    // MARK: Result

    private func finish() {
        link?.invalidate()
        link = nil
        clock?.stop()
        clock = nil
        if NSApp.isActive { problems.append("the app became active") }
        let idleOK = BenchMath.pacingOK(idleIntervals, period: period * 1000)
        if !idleOK {
            problems.append(String(format: "display callback throttled: first idle second's median interval %.2f ms, period %.2f ms",
                                   BenchMath.median(idleIntervals), period * 1000))
        }
        notes["idleMedianMs"] = String(format: "%.2f", BenchMath.median(idleIntervals))
        notes["commitsPerFrame"] = String(format: "%.2f", Double(commits) / Double(max(frameCount, 1)))
        write()
    }

    private func fail(_ reason: String) {
        problems.append(reason)
        write()
    }

    private func write() {
        let out = segments.map(summary)
        let valid = problems.isEmpty
        if let e = (try? FileManager.default.contentsOfDirectory(atPath: scratch.path)), !e.isEmpty {
            notes["wroteSettings"] = e.joined(separator: ", ")
        }
        try? FileManager.default.removeItem(at: scratch)
        notes["frameTime"] = "display link timestamps"
        notes["percentiles"] = "nearest rank"
        notes["memory"] = "phys_footprint of the app process, MiB"
        notes["cpu"] = "appCpuMs: proc_pid_rusage of the app process (all threads) less the checks; windowServerCpuMs: ps -o time of WindowServer (10 ms resolution)"
        notes["span"] = "CVDisplayLink times, mach_absolute_time seconds"
        notes["audit"] = config.audit ? "per frame: cached heights vs row rects; exact at settle checks" : "off"
        var result = BenchResult(variant: NativeTranscript.enabled ? "document view+appkit rows" : "table+swiftui rows", rev: config.rev, valid: valid,
                                 reason: problems.isEmpty ? nil : problems.joined(separator: "; "),
                                 input: "offset",
                                 env: BenchResult.Env(os: Self.osName, machine: Self.machine, refreshHz: refreshHz, scale: scale, display: displayName),
                                 scenario: scenario?.name ?? "", fixture: fixtureInfo,
                                 openMs: openMs.map(BenchMath.round1), memoryMb: Self.footprintMb().map(BenchMath.round1),
                                 segments: out, extra: notes)
        if NativeTranscript.enabled { result.stack = "binary-native" }
        if let file = traceFile { try? traceLines.joined(separator: "\n").write(toFile: file, atomically: true, encoding: .utf8) }
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        do {
            let url = URL(fileURLWithPath: config.out)
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try enc.encode(result).write(to: url, options: .atomic)
        } catch {
            log("cannot write \(config.out): \(error)")
            exit(2)
        }
        log(valid ? "valid run, result in \(config.out)" : "run does not count: \(problems.joined(separator: "; "))")
        if let activity { ProcessInfo.processInfo.endActivity(activity) }
        exit(valid ? 0 : 1)
    }

    private func summary(_ s: Segment) -> BenchResult.Segment {
        let duration = ((s.end ?? s.start) - s.start) * 1000
        let p = period * 1000
        let audit = (s.auditEnd - s.auditStart) * 1000
        var clicks: BenchResult.Clicks?
        if s.op == "toggle" {
            var times: [Double] = []
            for c in s.clicks {
                if let t = BenchMath.settleTime(click: c.time, frames: c.frames) { times.append(t * 1000) } else {
                    problems.append("toggle: row \(c.id) did not change height after a click")
                }
                if let after = c.collapsedAfter, after == c.opening {
                    problems.append("toggle: row \(c.id) did not \(c.opening ? "open" : "close")")
                }
            }
            clicks = BenchResult.Clicks(p50: BenchMath.round1(BenchMath.median(times)), max: BenchMath.round1(times.max() ?? 0))
        }
        let r = BenchMath.round1
        let iv = BenchMath.intervals(s.intervals)
        var windowServer: Double?
        if let a = s.windowServerStart, let b = s.windowServerEnd { windowServer = r(b - a) }
        return BenchResult.Segment(
            label: s.label, span: .init(start: s.start, end: s.end ?? s.start, stoppedAt: s.stoppedAt),
            durationMs: r(duration), frames: s.intervals.count,
            frameIntervalMs: .init(p50: r(iv.p50), p95: r(iv.p95), p99: r(iv.p99), max: r(iv.max)),
            droppedFrames: BenchMath.droppedFrames(s.intervals, period: p),
            hitchMsPerS: r(BenchMath.hitchMsPerS(s.intervals, period: p, durationMs: duration)),
            mainBusyMs: r(max(0, (s.cpuEnd - s.cpuStart) * 1000 - audit)),
            appCpuMs: s.appEnd > 0 ? r(max(0, s.appEnd - s.appStart - audit)) : nil, windowServerCpuMs: windowServer,
            rowsEntered: s.rowsEntered,
            overlapFrames: s.overlapFrames, worstOverlapPt: r(Double(s.worstOverlap)),
            blankFrames: s.blankFrames, worstBlankPt: r(Double(s.worstBlank)),
            jumpFrames: s.jumpFrames, worstJumpPt: r(Double(s.worstJump)),
            settledBad: s.settledBad ?? -1, clickToSettledMs: clicks,
            extra: .init(auditMs: r(audit), cacheMismatchRows: s.cacheMismatch,
                         longIntervalsIdle: s.longIdle, longIntervalsBusy: s.longBusy,
                         toggleScrolledIntoView: s.op == "toggle" ? s.scrolledIntoView : nil))
    }

    // MARK: Helpers

    private func cpu() -> Double { Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)) / 1e9 }
    private func ms(_ s: Double) -> Int { Int(s * 1000) }
    private func log(_ s: String) { FileHandle.standardError.write(Data(("bench: " + s + "\n").utf8)) }

    /// BENCH_DISPLAY: "main" is the menu bar's screen, "internal" the built-in panel.
    static func screen(_ name: String) -> NSScreen? {
        let screens = NSScreen.screens
        switch name {
        case "main": return screens.first
        case "internal":
            return screens.first { s in
                (s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber).map { CGDisplayIsBuiltin($0.uint32Value) != 0 } ?? false
            }
        default:
            return Int(name).flatMap { screens.indices.contains($0) ? screens[$0] : nil }
        }
    }

    static var osName: String {
        let v = ProcessInfo.processInfo.operatingSystemVersion
        return "macOS \(v.majorVersion).\(v.minorVersion)" + (v.patchVersion > 0 ? ".\(v.patchVersion)" : "")
    }

    static var machine: String {
        var size = 0
        sysctlbyname("hw.model", nil, &size, nil, 0)
        var buf = [CChar](repeating: 0, count: max(size, 1))
        sysctlbyname("hw.model", &buf, &size, nil, 0)
        return String(cString: buf)
    }

    /// Physical footprint, as Activity Monitor's Memory column.
    static func footprintMb() -> Double? {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return kr == KERN_SUCCESS ? Double(info.phys_footprint) / 1_048_576 : nil
    }
}
#endif
