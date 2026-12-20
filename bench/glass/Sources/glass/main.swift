import CoreMedia
import CoreVideo
import Foundation
import GlassCore
import ScreenCaptureKit

// Watches a benchmark window from outside the app while a scenario plays and
// adds what reached the screen to the run's result (bench/SPEC.md "Glass").
//
//   glass --dir <handshake dir> --scenario <file> --result <file> [--timeout <s>] [--frames <file.csv>]
//   glass --check      exit 0 if this process may record the screen, 3 if not
//
// Waits for <dir>/window.json from the harness, captures that window's rows'
// column with ScreenCaptureKit until the app exits, then reads the result
// file the app wrote, adds a `glass` object to each segment that has a
// `span`, and writes it back. Never prompts for the screen recording
// permission: without it, it says so in <dir>/failed and in the result.
// Pictures are reduced to row hashes as they arrive; none is kept.

struct Options {
    var dir = ""
    var scenario = ""
    var result = ""
    var timeout = 900.0
    var framesCSV: String?

    init(_ args: [String]) {
        var i = 0
        func next() -> String { i += 1; return i < args.count ? args[i] : "" }
        while i < args.count {
            switch args[i] {
            case "--dir": dir = next()
            case "--scenario": scenario = next()
            case "--result": result = next()
            case "--timeout": timeout = Double(next()) ?? timeout
            case "--frames": framesCSV = next()
            default: die("unknown option \(args[i])", code: 2)
            }
            i += 1
        }
        if dir.isEmpty || result.isEmpty { die("usage: glass --dir <dir> --scenario <file> --result <file> [--timeout s] [--frames file.csv]", code: 2) }
    }
}

func log(_ s: String) { FileHandle.standardError.write(Data(("glass: " + s + "\n").utf8)) }
func die(_ s: String, code: Int32) -> Never { log(s); exit(code) }

if CommandLine.arguments.dropFirst().first == "--check" {
    // Never CGRequestScreenCaptureAccess(): that would prompt.
    if CGPreflightScreenCaptureAccess() { exit(0) }
    die("no screen recording permission for this process (not requested)", code: 3)
}
let opt = Options(Array(CommandLine.arguments.dropFirst()))
let dirURL = URL(fileURLWithPath: opt.dir)
let started = Clock.now()
let cpuStart = CPU.processMs(getpid()) ?? 0

/// Gives up: tells the harness (so it does not wait) and, once the app has
/// written its result, notes there that the glass was not measured.
func fail(_ reason: String, pid: pid_t? = nil) -> Never {
    log(reason)
    try? reason.write(to: dirURL.appendingPathComponent("failed"), atomically: true, encoding: .utf8)
    if let pid { waitForExit(pid) }
    mergeResult { r in r["glass"] = ["measured": false, "reason": reason] }
    exit(3)
}

func waitForExit(_ pid: pid_t) {
    while kill(pid, 0) == 0 || errno == EPERM {
        if Clock.now() - started > opt.timeout { log("timed out waiting for pid \(pid)"); return }
        usleep(50_000)
    }
}

/// Reads the result the app wrote, changes it and writes it back.
func mergeResult(_ change: (inout [String: Any]) -> Void) {
    // The app writes the result just before it exits.
    for _ in 0..<40 where !FileManager.default.fileExists(atPath: opt.result) { usleep(50_000) }
    guard let data = FileManager.default.contents(atPath: opt.result),
          var r = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
        log("no result at \(opt.result)")
        return
    }
    change(&r)
    if let out = try? JSONSerialization.data(withJSONObject: r, options: [.prettyPrinted, .sortedKeys]) {
        try? out.write(to: URL(fileURLWithPath: opt.result), options: .atomic)
    }
}

// MARK: Permission and window

guard CGPreflightScreenCaptureAccess() else {
    fail("no screen recording permission for this process (not requested; grant it to the terminal that runs the benchmark, or run with --no-glass)")
}

let infoURL = dirURL.appendingPathComponent("window.json")
var info: WindowInfo?
while info == nil {
    if let data = FileManager.default.contents(atPath: infoURL.path) { info = try? JSONDecoder().decode(WindowInfo.self, from: data) }
    if info == nil {
        if Clock.now() - started > 120 { fail("the harness never announced its window") }
        usleep(20_000)
    }
}
let window = info!

func findWindow(_ window: WindowInfo) async -> SCWindow? {
    for _ in 0..<20 {
        if let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
           let w = content.windows.first(where: { $0.windowID == window.windowId }) {
            return w
        }
        try? await Task.sleep(nanoseconds: 100_000_000)
    }
    return nil
}

guard let scWindow = await findWindow(window) else { fail("window \(window.windowId) of pid \(window.pid) not found", pid: window.pid) }
guard scWindow.owningApplication?.processID == window.pid else {
    fail("window \(window.windowId) belongs to pid \(scWindow.owningApplication?.processID ?? -1), not \(window.pid)", pid: window.pid)
}

// The display under the window's center, and its refresh rate.
var displayID: CGDirectDisplayID = 0
var displayCount: UInt32 = 0
let center = CGPoint(x: scWindow.frame.midX, y: scWindow.frame.midY)
CGGetDisplaysWithPoint(center, 1, &displayID, &displayCount)
let modeHz = CGDisplayCopyDisplayMode(displayID)?.refreshRate ?? 0
let refreshHz = window.refreshHz ?? (modeHz > 0 ? modeHz : 60)
let period = 1 / refreshHz

// The window's display, filtered to that one window: the stream gets a
// callback per refresh of the display, on its vsync, with a new picture or
// "idle", so a refresh that showed nothing new can be told from one the
// capture missed. (A desktop-independent window filter, GLASS_FILTER=window,
// samples the window on its own clock instead: its frames are not on the
// refresh grid and repeat or skip pictures that were on screen.) Only the
// benchmark's window is drawn into the stream, and only its rows' column is kept.
let windowFilter = ProcessInfo.processInfo.environment["GLASS_FILTER"] == "window"
let shareable = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
guard let scDisplay = shareable?.displays.first(where: { $0.displayID == displayID }) else {
    fail("no display under window \(window.windowId)", pid: window.pid)
}
let filter = windowFilter ? SCContentFilter(desktopIndependentWindow: scWindow) : SCContentFilter(display: scDisplay, including: [scWindow])
let scale = Double(filter.pointPixelScale)

// The rows' column (at most 820 pt, centered), clear of an overlay scroll bar at the right edge.
let content = window.content
var columnWidth = min(820, content.width)
if content.width - columnWidth < 32 { columnWidth -= 16 }
let columnX = content.x + (content.width - columnWidth) / 2
// Whole pixels, an even number wide.
let source = CGRect(x: (columnX * scale).rounded(.down) / scale, y: content.y,
                    width: (columnWidth * scale / 2).rounded(.down) * 2 / scale, height: content.height)
let widthPx = Int((source.width * scale).rounded())
let heightPx = Int((source.height * scale).rounded())

let config = SCStreamConfiguration()
config.sourceRect = windowFilter ? source : source.offsetBy(dx: scWindow.frame.minX - scDisplay.frame.minX, dy: scWindow.frame.minY - scDisplay.frame.minY)
config.width = widthPx
config.height = heightPx
config.scalesToFit = false
config.pixelFormat = kCVPixelFormatType_32BGRA
config.showsCursor = false
config.capturesAudio = false
config.ignoreShadowsSingleWindow = true
// Every refresh (half a period, so that jitter does not merge two; the
// default is 1/60 s).
config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale((refreshHz * 2).rounded()))
config.queueDepth = 8

// MARK: Capture

final class Collector: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let lock = NSLock()
    var frames: [Captured] = []
    var background: UInt32?
    var last: Scan?
    var lastChanged: Scan?
    var processMs: [Double] = []
    var badBuffers = 0
    var stopError: String?
    var stopAt: Double?
    var csv: [String] = []

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let a = attachments.first,
              let raw = a[.status] as? Int, let status = SCFrameStatus(rawValue: raw) else { return }
        let t0 = Clock.now()
        let ticks = (a[.displayTime] as? UInt64) ?? 0
        let t = ticks > 0 ? Clock.seconds(machTicks: ticks) : t0
        switch status {
        case .idle:
            record(Captured(t: t, complete: false, changed: false, shift: nil, blankRuns: last?.blankRuns(min: Glass.minRunPx) ?? []), t0: t0)
        case .complete:
            guard let pb = CMSampleBufferGetImageBuffer(sb) else { badBuffers += 1; return }
            CVPixelBufferLockBaseAddress(pb, .readOnly)
            defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
            guard let base = CVPixelBufferGetBaseAddress(pb) else { badBuffers += 1; return }
            let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb), bpr = CVPixelBufferGetBytesPerRow(pb)
            let x1 = w & ~1
            // Calibrated on the first picture, the rows at rest before any step.
            let bg = background ?? Scan.background(base: base, bytesPerRow: bpr, height: h, x0: 0, x1: x1)
            background = bg
            // Only the pixel rows the capture says changed are read (all of
            // them when it does not say); validate.mjs checks the result
            // against Core Animation's presented times.
            let dirty = (a[.dirtyRects] as? [NSDictionary])?.compactMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }
            let rows = dirty.map { rects in rects.filter { $0.width > 0 && $0.height > 0 }.map { Int($0.minY.rounded(.down))..<Int($0.maxY.rounded(.up)) } }
            let scan = Scan.scan(base: base, bytesPerRow: bpr, height: h, x0: 0, x1: x1, background: bg, rows: rows, previous: last)
            let changed = last.map { $0.hash != scan.hash } ?? true
            var shift: Shift?
            if changed, let prev = lastChanged { shift = Shift.estimate(from: prev, to: scan) }
            last = scan
            if changed { lastChanged = scan }
            record(Captured(t: t, complete: true, changed: changed, shift: shift, blankRuns: scan.blankRuns(min: Glass.minRunPx)), t0: t0)
        default:
            // blank, suspended, started, stopped: no picture of the window.
            record(Captured(t: t, complete: false, changed: false, shift: nil, blankRuns: []), t0: t0)
        }
    }

    private func record(_ c: Captured, t0: Double) {
        let ms = (Clock.now() - t0) * 1000
        lock.lock()
        frames.append(c)
        if c.complete { processMs.append(ms) }
        lock.unlock()
        if opt.framesCSV != nil {
            let longest = c.blankRuns.map(\.count).max() ?? 0
            lock.lock()
            defer { lock.unlock() }
            csv.append(String(format: "%.6f,%d,%d,%@,%@,%d", c.t, c.complete ? 1 : 0, c.changed ? 1 : 0,
                              c.shift.map { String($0.px) } ?? "", c.shift.map { String(format: "%.2f", $0.agreement) } ?? "", longest))
        }
    }

    func snapshot() -> (frames: [Captured], processMs: [Double], stopError: String?, stopAt: Double?, csv: [String]) {
        lock.lock()
        defer { lock.unlock() }
        return (frames, processMs, stopError, stopAt, csv)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        lock.lock()
        // The window going away with the app is the normal end; the
        // segments after this moment are reported as not captured.
        stopError = "\(error)"
        stopAt = Clock.now()
        lock.unlock()
    }
}

let collector = Collector()
let stream = SCStream(filter: filter, configuration: config, delegate: collector)
// At utility QoS the capture skipped more refreshes: the queue must keep up.
let queue = DispatchQueue(label: "glass.frames", qos: .userInitiated)
do {
    try stream.addStreamOutput(collector, type: .screen, sampleHandlerQueue: queue)
} catch {
    fail("cannot capture window \(window.windowId): \(error)", pid: window.pid)
}
// (The plain call resolves to the overload with an optional completion handler.)
let startError: Error? = await withCheckedContinuation { c in stream.startCapture { c.resume(returning: $0) } }
if let startError { fail("cannot capture window \(window.windowId): \(startError)", pid: window.pid) }
let captureStart = Clock.now()
log(String(format: "capturing window %u of pid %d: %.0fx%.0f pt at %.0f,%.0f, %dx%d px, %.0f Hz",
           window.windowId, window.pid, source.width, source.height, source.minX, source.minY, widthPx, heightPx, refreshHz))
FileManager.default.createFile(atPath: dirURL.appendingPathComponent("ready").path, contents: Data())

waitForExit(window.pid)
_ = await withCheckedContinuation { c in stream.stopCapture { c.resume(returning: $0) } }
let captureEnd = Clock.now()
let cpuMs = (CPU.processMs(getpid()) ?? 0) - cpuStart

// MARK: Analysis

let (frames, processMs, stopError, stopAt, csvLines) = collector.snapshot()
let captured = min(captureEnd, stopAt ?? captureEnd)
if let csv = opt.framesCSV {
    try? (["t,complete,changed,shift_px,agreement,longest_blank_px"] + csvLines).joined(separator: "\n").write(toFile: csv, atomically: true, encoding: .utf8)
}

struct ScenarioFile: Decodable {
    struct Step: Decodable { var op: String; var label: String?; var velocity: Double?; var direction: String? }
    var steps: [Step]
}
let steps = (try? JSONDecoder().decode(ScenarioFile.self, from: Data(contentsOf: URL(fileURLWithPath: opt.scenario))))?.steps ?? []

let params = Glass.Params(period: period, scale: scale, heightPx: heightPx)
let enc = JSONEncoder()
var firstStart = Double.infinity
var summary: [String] = []
mergeResult { r in
    var segments = r["segments"] as? [[String: Any]] ?? []
    for i in segments.indices {
        guard let label = segments[i]["label"] as? String, let span = segments[i]["span"] as? [String: Any],
              let start = span["start"] as? Double, let end = span["end"] as? Double else { continue }
        firstStart = min(firstStart, start)
        let step = steps.first { $0.label == label }
        let spec = SegmentSpec(label: label, op: step?.op ?? "", start: start, end: end, stoppedAt: span["stoppedAt"] as? Double,
                               velocity: step?.velocity, direction: step?.direction)
        guard start >= captureStart, end <= captured else {
            segments[i]["glass"] = ["measured": false, "reason": "segment not inside the capture"]
            continue
        }
        let g = Glass.analyze(frames, segment: spec, params: params)
        if let data = try? enc.encode(g), let obj = try? JSONSerialization.jsonObject(with: data) { segments[i]["glass"] = obj }
        summary.append("\(label): \(g.frames) pictures / \(g.refreshes) refreshes, dropped \(g.droppedFrames.map(String.init) ?? "-"), uncaptured \(g.uncapturedRefreshes), pace errors \(g.paceErrorFrames.map(String.init) ?? "-"), blank \(g.blankFrames.map(String.init) ?? "-")")
    }
    r["segments"] = segments
    let rest = frames.filter { $0.complete && $0.t < firstStart }
    let restBlank = rest.flatMap(\.blankRuns).map(\.count).max() ?? 0
    let seconds = max(captureEnd - captureStart, 0.001)
    var g: [String: Any] = [
        "measured": true,
        "api": windowFilter ? "ScreenCaptureKit SCStream, desktop-independent window filter (comparison only)" : "ScreenCaptureKit SCStream of the window's display with only the window, rows' column only",
        "refreshHz": refreshHz,
        "scale": scale,
        "columnPt": ["x": source.minX - content.x, "width": source.width, "height": source.height],
        "background": collector.background.map { String(format: "%08x", $0) } ?? "",
        "restLongestBlankPt": Double(restBlank) / scale,
        "callbacks": frames.count,
        "pictures": frames.filter(\.complete).count,
        "callbacksPerRefresh": (Double(frames.count) / (seconds * refreshHz) * 1000).rounded() / 1000,
        "toolCpuMs": cpuMs.rounded(),
        "toolCpuMsPerS": (cpuMs / seconds).rounded(),
        "scanMs": ["p50": (Glass.percentile(processMs, 50) * 100).rounded() / 100, "max": ((processMs.max() ?? 0) * 100).rounded() / 100],
    ]
    if let stopError { g["captureStopped"] = stopError }
    r["glass"] = g
}
for line in summary { log(line) }
exit(0)
