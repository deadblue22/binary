import AppKit
import GlassCore
import Metal
import MetalKit
import QuartzCore

// A window with known defects, to check what `glass` reports. It plays the
// `wait` and `scroll` steps of a scenario over synthetic rows the way the
// benchmark harnesses do (offset set once per refresh, following the clock)
// and writes a result with the UI thread's view of each segment.
//
//   glass-test --scenario <file> --out <file> [--display main|internal|<n>]
//              [--drop <n>]        skip the offset update on every n-th refresh of a scroll
//              [--freeze <ms>]     block the main thread this long once a second while scrolling
//              [--blank <pt>]      cover a band this tall with background for 6 refreshes once a second while scrolling
//              [--velocity <pt/s>] override the scroll steps' velocity
//              [--reference]       scroll with a Core Animation animation the render server plays,
//                                  with the main thread idle: every refresh shows a new picture
//                                  whatever the app does, so what `glass` misses is the capture's loss
//              [--metal]           draw the rows with Metal into a CAMetalLayer instead, and record
//                                  when each drawable reached the glass (presented handler): the
//                                  compositor's own account to check `glass` against
//
// With BENCH_GLASS set it takes part in the glass handshake like a stack's harness.

struct Options {
    var scenario = ""
    var out = ""
    var display = "main"
    var drop = 0
    var freezeMs = 0.0
    var blankPt = 0.0
    var velocity: Double?
    var reference = false
    var metal = false

    init(_ args: [String]) {
        var i = 0
        func next() -> String { i += 1; return i < args.count ? args[i] : "" }
        while i < args.count {
            switch args[i] {
            case "--scenario": scenario = next()
            case "--out": out = next()
            case "--display": display = next()
            case "--drop": drop = Int(next()) ?? 0
            case "--freeze": freezeMs = Double(next()) ?? 0
            case "--blank": blankPt = Double(next()) ?? 0
            case "--velocity": velocity = Double(next())
            case "--reference": reference = true
            case "--metal": metal = true
            default: FileHandle.standardError.write(Data("unknown option \(args[i])\n".utf8)); exit(2)
            }
            i += 1
        }
        if scenario.isEmpty || out.isEmpty {
            FileHandle.standardError.write(Data("usage: glass-test --scenario <file> --out <file> [--drop n] [--freeze ms] [--blank pt]\n".utf8))
            exit(2)
        }
    }
}

struct Step: Decodable {
    var op: String
    var label: String?
    var ms: Double?
    var direction: String?
    var velocity: Double?
    var durationMs: Double?
}

struct Scenario: Decodable {
    var name: String
    var viewport: Size
    var steps: [Step]
    struct Size: Decodable { var width: Double; var height: Double }
}

/// Rows of grey "words" 22 pt apart, every twelfth row left empty: text-like
/// pictures whose pixel rows are distinctive, with natural gaps.
final class Rows: NSView {
    override var isFlipped: Bool { true }
    static let rowHeight: CGFloat = 22

    override func draw(_ dirty: NSRect) {
        NSColor.white.setFill()
        dirty.fill()
        let column = min(bounds.width, 820)
        let x0 = (bounds.width - column) / 2
        let first = max(0, Int(dirty.minY / Self.rowHeight))
        let last = Int(dirty.maxY / Self.rowHeight)
        for i in first...last where i % 12 != 11 {
            var seed = UInt64(i) &* 0x9e3779b97f4a7c15 | 1
            func rand(_ n: Int) -> Int {
                seed ^= seed << 13; seed ^= seed >> 7; seed ^= seed << 17
                return Int(seed % UInt64(n))
            }
            var x = x0 + CGFloat(rand(40))
            let shade = CGFloat(rand(40)) / 100
            NSColor(white: shade, alpha: 1).setFill()
            while x < x0 + column - 80 {
                let w = CGFloat(10 + rand(70))
                NSRect(x: x, y: CGFloat(i) * Self.rowHeight + 5, width: w, height: CGFloat(8 + rand(6))).fill()
                x += w + 7
            }
        }
    }
}

/// Rows blitted from a tile into a CAMetalLayer, with each drawable's
/// presented time as Core Animation reports it (0: never shown).
final class MetalRows: @unchecked Sendable {
    let layer = CAMetalLayer()
    let queue: MTLCommandQueue
    let tile: MTLTexture
    let periodPx: Int
    private let lock = NSLock()
    private var log: [(target: Double, presented: Double)] = []

    init?(size: NSSize, scale: CGFloat, image: CGImage, periodPx: Int) {
        guard let device = MTLCreateSystemDefaultDevice(), let queue = device.makeCommandQueue(),
              let tile = try? MTKTextureLoader(device: device).newTexture(cgImage: image, options: [.SRGB: false]) else { return nil }
        self.queue = queue
        self.tile = tile
        self.periodPx = periodPx
        layer.device = device
        layer.pixelFormat = .bgra8Unorm
        layer.framebufferOnly = false
        layer.contentsScale = scale
        layer.drawableSize = CGSize(width: size.width * scale, height: size.height * scale)
        layer.isOpaque = true
    }

    func draw(offsetPx: Int, target: Double) {
        guard let d = layer.nextDrawable(), let cb = queue.makeCommandBuffer(), let blit = cb.makeBlitCommandEncoder() else {
            lock.lock(); log.append((target, 0)); lock.unlock()
            return
        }
        let w = min(d.texture.width, tile.width), h = min(d.texture.height, tile.height - periodPx)
        let y0 = ((offsetPx % periodPx) + periodPx) % periodPx
        blit.copy(from: tile, sourceSlice: 0, sourceLevel: 0, sourceOrigin: MTLOrigin(x: 0, y: y0, z: 0),
                  sourceSize: MTLSize(width: w, height: h, depth: 1), to: d.texture, destinationSlice: 0,
                  destinationLevel: 0, destinationOrigin: MTLOrigin(x: 0, y: 0, z: 0))
        blit.endEncoding()
        d.addPresentedHandler { [weak self] dd in
            guard let self else { return }
            self.lock.lock(); self.log.append((target, dd.presentedTime)); self.lock.unlock()
        }
        cb.present(d)
        cb.commit()
    }

    var presented: [(target: Double, presented: Double)] { lock.lock(); defer { lock.unlock() }; return log }
}

@MainActor
final class Runner: NSObject, NSApplicationDelegate {
    let opt: Options
    let scenario: Scenario
    var window: NSWindow!
    var scroll: NSScrollView!
    var band: NSView!
    var refLayer: CALayer?
    var metal: MetalRows?
    static let tilePeriod: CGFloat = 1584 // 72 rows

    /// Two periods of rows, for an animation that loops without a seam.
    static func tile(width: CGFloat, scale: CGFloat) -> CGImage {
        let rows = Rows(frame: NSRect(x: 0, y: 0, width: width, height: tilePeriod))
        let rep = rows.bitmapImageRepForCachingDisplay(in: rows.bounds)!
        rep.size = rows.bounds.size
        rows.cacheDisplay(in: rows.bounds, to: rep)
        let one = rep.cgImage!
        let ctx = CGContext(data: nil, width: one.width, height: one.height * 2, bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue)!
        ctx.draw(one, in: CGRect(x: 0, y: 0, width: one.width, height: one.height))
        ctx.draw(one, in: CGRect(x: 0, y: one.height, width: one.width, height: one.height))
        _ = scale
        return ctx.makeImage()!
    }
    var link: CVDisplayLink?
    var period = 1.0 / 60
    var refreshHz = 60.0
    var scale = 2.0
    var displayName = ""

    var stepIndex = 0
    var stepStart = 0.0
    var stepEnd = 0.0
    var position: CGFloat = 0
    var lastTarget = 0.0
    var refreshInStep = 0
    var lastFreeze = 0.0
    var blankUntil = 0
    var nextBlank = 0.0
    var started = false
    var announcedAt: Double?
    var lastNow: Double?

    struct Seg {
        var label: String
        var start: Double
        var end = 0.0
        var intervals: [Double] = []
        var dropsAsked = 0
        /// Target times of the refreshes a defect was put on.
        var defects: [Double] = []
    }
    var segments: [Seg] = []
    var current: Int?

    init(_ opt: Options) {
        self.opt = opt
        do {
            scenario = try JSONDecoder().decode(Scenario.self, from: Data(contentsOf: URL(fileURLWithPath: opt.scenario)))
        } catch {
            FileHandle.standardError.write(Data("cannot read \(opt.scenario): \(error)\n".utf8))
            exit(2)
        }
    }

    func applicationDidFinishLaunching(_ n: Notification) {
        let screens = NSScreen.screens
        let screen: NSScreen
        switch opt.display {
        case "main": screen = screens[0]
        case "internal": screen = screens.first { s in
            (s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber).map { CGDisplayIsBuiltin($0.uint32Value) != 0 } ?? false
        } ?? screens[0]
        default: screen = Int(opt.display).flatMap { screens.indices.contains($0) ? screens[$0] : nil } ?? screens[0]
        }
        displayName = screen.localizedName
        refreshHz = Double(screen.maximumFramesPerSecond)
        period = 1 / refreshHz
        scale = Double(screen.backingScaleFactor)
        let size = NSSize(width: scenario.viewport.width, height: scenario.viewport.height)
        window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled], backing: .buffered, defer: false, screen: screen)
        window.title = "glass-test"
        window.level = .floating
        window.isReleasedWhenClosed = false
        scroll = NSScrollView(frame: NSRect(origin: .zero, size: size))
        scroll.hasVerticalScroller = true
        let doc = Rows(frame: NSRect(x: 0, y: 0, width: size.width, height: 400_000))
        scroll.documentView = doc
        let content = NSView(frame: NSRect(origin: .zero, size: size))
        content.addSubview(scroll)
        band = NSView(frame: NSRect(x: 0, y: size.height * 0.4, width: size.width, height: max(opt.blankPt, 1)))
        band.wantsLayer = true
        band.layer?.backgroundColor = NSColor.white.cgColor
        band.isHidden = true
        content.addSubview(band)
        window.contentView = content
        if opt.reference {
            // Its own view above the rows, so AppKit keeps the layer on top.
            let host = NSView(frame: content.bounds)
            host.wantsLayer = true
            host.layer?.masksToBounds = true
            content.addSubview(host)
            let layer = CALayer()
            layer.contentsScale = screen.backingScaleFactor
            layer.contents = Self.tile(width: size.width, scale: screen.backingScaleFactor)
            layer.anchorPoint = .zero
            layer.frame = NSRect(x: 0, y: 0, width: size.width, height: 2 * Self.tilePeriod)
            layer.isHidden = true
            host.layer?.addSublayer(layer)
            refLayer = layer
        }
        if opt.metal {
            let rows = MetalRows(size: size, scale: screen.backingScaleFactor,
                                 image: Self.tile(width: size.width, scale: screen.backingScaleFactor),
                                 periodPx: Int(Self.tilePeriod * screen.backingScaleFactor))!
            let host = NSView(frame: content.bounds)
            host.layer = rows.layer
            host.wantsLayer = true
            content.addSubview(host)
            metal = rows
            // A first picture, so that the rows at rest are what the tool calibrates on.
            rows.draw(offsetPx: 0, target: 0)
        }
        window.setFrameTopLeftPoint(NSPoint(x: screen.visibleFrame.minX + 8, y: screen.visibleFrame.maxY - 8))
        window.orderFrontRegardless()
        position = 200_000
        setOffset(position)

        let id = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? CGMainDisplayID()
        CVDisplayLinkCreateWithCGDisplay(id, &link)
        let pending = Pending()
        CVDisplayLinkSetOutputHandler(link!) { _, _, out, _, _ in
            let target = Clock.seconds(machTicks: out.pointee.hostTime)
            guard pending.claim() else { return kCVReturnSuccess }
            DispatchQueue.main.async {
                pending.release()
                MainActor.assumeIsolated { self.frame(target: target) }
            }
            return kCVReturnSuccess
        }
        CVDisplayLinkStart(link!)
    }

    final class Pending: @unchecked Sendable {
        private let lock = NSLock()
        private var busy = false
        func claim() -> Bool { lock.lock(); defer { lock.unlock() }; if busy { return false }; busy = true; return true }
        func release() { lock.lock(); busy = false; lock.unlock() }
    }

    func setOffset(_ y: CGFloat) {
        let clip = scroll.contentView
        clip.scroll(to: NSPoint(x: 0, y: y))
        scroll.reflectScrolledClipView(clip)
    }

    func frame(target: Double) {
        let now = target - period
        if let last = lastNow, let c = current { segments[c].intervals.append((now - last) * 1000) }
        lastNow = now
        if !started {
            // The handshake, as a stack's harness does it.
            guard let dir = Handshake.dir else { started = true; return begin(now: now) }
            if announcedAt == nil {
                guard window.occlusionState.contains(.visible) else { return }
                let frame = window.frame, content = window.contentLayoutRect
                Handshake.announce(WindowInfo(pid: getpid(), windowId: UInt32(window.windowNumber),
                                              content: .init(x: 0, y: frame.height - content.maxY, width: content.width, height: content.height),
                                              scale: scale, refreshHz: refreshHz), in: dir)
                announcedAt = now
            }
            guard Handshake.answer(in: dir) != nil || now - announcedAt! > 10 else { return }
            started = true
            return begin(now: now)
        }
        if now >= stepEnd - period / 4 {
            if let c = current { segments[c].end = now; current = nil }
            stepIndex += 1
            begin(now: now)
            if stepIndex >= scenario.steps.count { return }
        }
        let step = scenario.steps[stepIndex]
        guard step.op == "scroll", refLayer == nil else { return }
        refreshInStep += 1
        let v = opt.velocity ?? step.velocity ?? 0
        let t = min(target, stepStart + period + (step.durationMs ?? 0) / 1000)
        position += (step.direction == "up" ? -1 : 1) * CGFloat(v * (t - lastTarget))
        lastTarget = t
        if opt.drop > 0, refreshInStep % opt.drop == 0 {
            if let c = current { segments[c].dropsAsked += 1; segments[c].defects.append(target) }
        } else if let metal {
            metal.draw(offsetPx: Int((position * CGFloat(scale)).rounded()), target: target)
        } else {
            setOffset(position)
        }
        if opt.freezeMs > 0, now - lastFreeze >= 1 {
            lastFreeze = now
            if let c = current { segments[c].defects.append(target) }
            usleep(useconds_t(opt.freezeMs * 1000))
        }
        if opt.blankPt > 0 {
            if blankUntil > 0 {
                blankUntil -= 1
                if blankUntil == 0 { band.isHidden = true }
            } else if now >= nextBlank {
                nextBlank = now + 1
                band.isHidden = false
                blankUntil = 6
                if let c = current { segments[c].defects.append(target) }
            }
        }
    }

    func begin(now: Double) {
        guard stepIndex < scenario.steps.count else { return finish() }
        let step = scenario.steps[stepIndex]
        stepStart = now
        lastTarget = now + period
        refreshInStep = 0
        lastFreeze = now
        nextBlank = now + 0.5
        stepEnd = now + (step.op == "scroll" ? (step.durationMs ?? 0) : (step.ms ?? 0)) / 1000
        if let layer = refLayer {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            layer.removeAllAnimations()
            layer.isHidden = step.op != "scroll"
            if step.op == "scroll" {
                // y grows upward here: scrolling up (toward older rows) moves the rows down the screen.
                let v = opt.velocity ?? step.velocity ?? 0
                let up = step.direction == "up"
                let a = CABasicAnimation(keyPath: "position.y")
                a.fromValue = up ? 0 : -Self.tilePeriod
                a.toValue = up ? -Self.tilePeriod : 0
                a.duration = Double(Self.tilePeriod) / v
                a.repeatCount = .greatestFiniteMagnitude
                a.timingFunction = CAMediaTimingFunction(name: .linear)
                layer.add(a, forKey: "scroll")
            }
            CATransaction.commit()
        }
        if let label = step.label {
            segments.append(Seg(label: label, start: now))
            current = segments.count - 1
        }
    }

    func finish() {
        CVDisplayLinkStop(link!)
        func pct(_ v: [Double], _ p: Double) -> Double { (Glass.percentile(v, p) * 10).rounded() / 10 }
        let log = metal?.presented ?? []
        let segs: [[String: Any]] = segments.map { s in
            var extra: [String: Any] = ["offsetUpdatesSkipped": s.dropsAsked, "defectTargets": s.defects]
            if metal != nil {
                // Drawables asked for in the segment, and when they were shown.
                let mine = log.filter { $0.target >= s.start && $0.target <= s.end }
                let shown = mine.map(\.presented).filter { $0 > 0 }.sorted()
                var gaps = 0
                for i in shown.indices.dropFirst() { gaps += max(0, Int(((shown[i] - shown[i - 1]) / period).rounded()) - 1) }
                extra["metal"] = ["drawables": mine.count, "presented": shown.count, "notPresented": mine.count - shown.count,
                                  "refreshesWithoutNewDrawable": gaps, "presentedTimes": shown]
            }
            return [
                "label": s.label,
                "durationMs": ((s.end - s.start) * 1000).rounded(),
                "frames": s.intervals.count,
                "frameIntervalMs": ["p50": pct(s.intervals, 50), "p95": pct(s.intervals, 95), "p99": pct(s.intervals, 99), "max": pct(s.intervals, 100)],
                "droppedFrames": s.intervals.reduce(0) { $0 + max(0, Int(($1 / (period * 1000)).rounded()) - 1) },
                "span": ["start": s.start, "end": s.end],
                "extra": extra,
            ]
        }
        let result: [String: Any] = [
            "spec": 1, "stack": "glass-test", "valid": true, "input": "offset", "scenario": scenario.name,
            "env": ["refreshHz": refreshHz, "scale": scale, "display": displayName],
            "segments": segs,
            "extra": ["drop": opt.drop, "freezeMs": opt.freezeMs, "blankPt": opt.blankPt],
        ]
        let data = try! JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
        try! data.write(to: URL(fileURLWithPath: opt.out))
        exit(0)
    }
}

let options = Options(Array(CommandLine.arguments.dropFirst()))
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let runner = MainActor.assumeIsolated { Runner(options) }
app.delegate = runner
app.run()
