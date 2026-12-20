#if os(macOS)
import AppKit
import IOSurface

// Pictures of NativeTranscript's rows, drawn off the main thread. A row's
// content is cut into tiles; each tile is drawn into an IOSurface on a worker
// thread and handed to a plain layer as its contents, so the main thread
// neither draws nor allocates backing stores: it only picks the tiles a row
// needs. Tiles of the rows ahead of the scrolling are drawn before those rows
// come into view; a tile that is in view and not drawn yet is drawn on the
// main thread right away, so nothing shows blank. Tiles are kept in a cache
// by what they show (a layout's serial), so a row that only moved, or comes
// back into view, is not drawn again.

/// What a box draws, captured so it can be drawn on any thread.
struct NativePicture: @unchecked Sendable {
    var ops: [NativeOp] = []
    var texts: [NativeTextBox] = []
    var hover = false
    /// The hit under the pointer (-1: none), for ops drawn only under it.
    var hoverHit = -1
    /// Texts left out: a text view over them shows them.
    var skip: Set<Int> = []

    /// Some ops draw only with or without the pointer over the row.
    var hovers: Bool { ops.contains { if case .hover = $0 { return true } else { return false } } }

    /// Some ops draw only with the pointer over one of the hits.
    var hitHovers: Bool { ops.contains { if case .hoverHit = $0 { return true } else { return false } } }
}

enum NativePainter {
    /// Draws `p` into the current graphics context, whose coordinates are the
    /// content's (flipped), leaving out what is outside `dirty`. Any thread.
    /// False when a text could not be drawn because a text view took it.
    @discardableResult
    static func paint(_ p: NativePicture, dirty: CGRect, scale: CGFloat) -> Bool {
        guard let ctx = NSGraphicsContext.current else { return true }
        var complete = true
        var clips = 0
        func run(_ op: NativeOp) {
            switch op {
            case .fill(let r, let color, let radius):
                guard r.intersects(dirty) || clips > 0 else { return }
                color.setFill()
                if radius > 0 { NSBezierPath(roundedRect: r, xRadius: radius, yRadius: radius).fill() } else { r.fill(using: .sourceOver) }
            case .stroke(let r, let color, let radius):
                guard r.intersects(dirty) else { return }
                color.setStroke()
                let inset = r.insetBy(dx: 0.5, dy: 0.5)
                let path = NSBezierPath(roundedRect: inset, xRadius: max(0, radius - 0.5), yRadius: max(0, radius - 0.5))
                path.lineWidth = 1
                path.stroke()
            case .bubble(let r, let fill, let stroke, let radius, let tail):
                guard r.intersects(dirty) else { return }
                fill.setFill()
                bubble(r, radius: radius, tail: tail).fill()
                stroke.setStroke()
                let path = bubble(r.insetBy(dx: 0.5, dy: 0.5), radius: radius - 0.5, tail: tail - 0.5)
                path.lineWidth = 1
                path.stroke()
            case .symbol(let image, let r, let color, let rotation):
                guard r.intersects(dirty) else { return }
                let tinted = NativeSymbols.tint(image, color, scale: scale)
                if rotation != 0 {
                    ctx.saveGraphicsState()
                    let t = NSAffineTransform()
                    t.translateX(by: r.midX, yBy: r.midY)
                    t.rotate(byDegrees: rotation)
                    t.translateX(by: -r.midX, yBy: -r.midY)
                    t.concat()
                    tinted.draw(in: r, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
                    ctx.restoreGraphicsState()
                } else {
                    tinted.draw(in: r, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
                }
            case .label(let s, let r):
                guard r.intersects(dirty) else { return }
                s.draw(with: r, options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
            case .text(let i):
                guard !p.skip.contains(i) else { return }
                if !p.texts[i].draw(dirty) { complete = false }
            case .clip(let r, let radius):
                ctx.saveGraphicsState()
                clips += 1
                NSBezierPath(roundedRect: r, xRadius: radius, yRadius: radius).addClip()
            case .unclip:
                if clips > 0 { ctx.restoreGraphicsState(); clips -= 1 }
            case .hover(let on, let op):
                if on == p.hover { run(op) }
            case .hoverHit(let i, let on, let op):
                if (p.hoverHit == i) == on { run(op) }
            }
        }
        for op in p.ops { run(op) }
        while clips > 0 { ctx.restoreGraphicsState(); clips -= 1 }
        return complete
    }

    /// A rounded rect whose bottom trailing corner has radius `tail`.
    private static func bubble(_ r: CGRect, radius: CGFloat, tail: CGFloat) -> NSBezierPath {
        let p = NSBezierPath()
        let rad = min(radius, r.height / 2, r.width / 2)
        let t = min(tail, rad)
        // Flipped: minY is the top.
        p.move(to: CGPoint(x: r.minX + rad, y: r.minY))
        p.line(to: CGPoint(x: r.maxX - rad, y: r.minY))
        p.appendArc(withCenter: CGPoint(x: r.maxX - rad, y: r.minY + rad), radius: rad, startAngle: 270, endAngle: 0)
        p.line(to: CGPoint(x: r.maxX, y: r.maxY - t))
        p.appendArc(withCenter: CGPoint(x: r.maxX - t, y: r.maxY - t), radius: t, startAngle: 0, endAngle: 90)
        p.line(to: CGPoint(x: r.minX + rad, y: r.maxY))
        p.appendArc(withCenter: CGPoint(x: r.minX + rad, y: r.maxY - rad), radius: rad, startAngle: 90, endAngle: 180)
        p.line(to: CGPoint(x: r.minX, y: r.minY + rad))
        p.appendArc(withCenter: CGPoint(x: r.minX + rad, y: r.minY + rad), radius: rad, startAngle: 180, endAngle: 270)
        p.close()
        return p
    }

    /// Draws the part `rect` (content coordinates) of a picture into a new
    /// surface, `scale` pixels per point. Any thread.
    static func render(_ p: NativePicture, rect: CGRect, look: NativeLook) -> (surface: IOSurface, complete: Bool)? {
        let w = Int((rect.width * look.scale).rounded(.up)), h = Int((rect.height * look.scale).rounded(.up))
        guard w > 0, h > 0, w <= 16384, h <= 16384 else { return nil }
        let bytesPerRow = (w * 4 + 63) & ~63
        guard let surface = IOSurface(properties: [
            .width: w, .height: h, .bytesPerElement: 4, .bytesPerRow: bytesPerRow, .allocSize: bytesPerRow * h,
            .pixelFormat: 0x4247_5241, // 'BGRA'
        ]) else { return nil }
        surface.lock(options: [], seed: nil)
        defer { surface.unlock(options: [], seed: nil) }
        guard let ctx = CGContext(data: surface.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: surface.bytesPerRow,
                                  space: look.space,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
        else { return nil }
        ctx.clear(CGRect(x: 0, y: 0, width: w, height: h))
        ctx.translateBy(x: 0, y: CGFloat(h))
        ctx.scaleBy(x: look.scale, y: -look.scale)
        ctx.translateBy(x: -rect.minX, y: -rect.minY)
        var complete = true
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: true)
        look.appearance.performAsCurrentDrawingAppearance {
            complete = paint(p, dirty: rect, scale: look.scale)
        }
        NSGraphicsContext.restoreGraphicsState()
        ctx.flush()
        // Not tagged with the color space: Core Animation reads a surface's attachments on every commit
        // that hands it over, and the window's space, which the tile is drawn in, is what it shows anyway.
        return (surface, complete)
    }
}

/// How pictures are drawn: appearance, pixels per point, color space.
struct NativeLook: @unchecked Sendable {
    var id: Int
    var appearance: NSAppearance
    var scale: CGFloat
    var space: CGColorSpace
}

/// Cuts a content of some size into tiles: whole-width strips (two columns
/// or more when very wide), with a little room around the content. Tiles
/// start on the pixel grid of the document: `phase` is how far the content's
/// origin is past it, so the content is drawn where a view would draw it.
struct NativeTileGrid {
    static let pad: CGFloat = 2
    /// The height of a strip, unless asked for another.
    static let tall: CGFloat = 512
    let strip: CGFloat
    let size: CGSize
    let phase: CGPoint
    /// Room before the content: the pad and the phase.
    let lead: CGPoint
    let tileWidth: CGFloat
    let columns: Int
    let rows: Int

    init(_ size: CGSize, phase: CGPoint = .zero, strip: CGFloat = tall) {
        self.size = CGSize(width: ceil(size.width), height: ceil(size.height))
        self.strip = strip
        self.phase = phase
        lead = CGPoint(x: Self.pad + phase.x, y: Self.pad + phase.y)
        let w = self.size.width + lead.x + Self.pad
        tileWidth = w <= 2048 ? w : 1024
        columns = max(1, Int(ceil(w / tileWidth)))
        rows = max(1, Int(ceil((self.size.height + lead.y + Self.pad) / strip)))
    }

    /// How far a point is past the pixel grid, in points.
    static func phase(_ p: CGPoint, scale: CGFloat) -> CGPoint {
        func f(_ v: CGFloat) -> CGFloat {
            let px = v * scale
            let d = px - px.rounded(.down)
            return d < 0.01 || d > 0.99 ? 0 : d / scale
        }
        return CGPoint(x: f(p.x), y: f(p.y))
    }

    /// The phase as a number, for tile keys.
    func phaseKey(scale: CGFloat) -> Int {
        Int((phase.x * scale * 64).rounded()) * 1000 + Int((phase.y * scale * 64).rounded())
    }

    var isEmpty: Bool { size.width <= 0 || size.height <= 0 }

    func rect(_ i: Int) -> CGRect {
        let c = i % columns, r = i / columns
        let x = -lead.x + CGFloat(c) * tileWidth, y = -lead.y + CGFloat(r) * strip
        return CGRect(x: x, y: y, width: min(tileWidth, size.width + Self.pad - x), height: min(strip, size.height + Self.pad - y))
    }

    /// The tiles that meet `r` (content coordinates).
    func tiles(in r: CGRect) -> [Int] {
        guard !isEmpty, !r.isNull, !r.isEmpty else { return [] }
        let all = CGRect(x: -lead.x, y: -lead.y, width: size.width + lead.x + Self.pad, height: size.height + lead.y + Self.pad)
        let a = r.intersection(all)
        guard !a.isNull, !a.isEmpty else { return [] }
        let c0 = max(0, Int((a.minX + lead.x) / tileWidth)), c1 = min(columns - 1, Int((a.maxX + lead.x - 0.001) / tileWidth))
        let r0 = max(0, Int((a.minY + lead.y) / strip)), r1 = min(rows - 1, Int((a.maxY + lead.y - 0.001) / strip))
        guard c0 <= c1, r0 <= r1 else { return [] }
        var out: [Int] = []
        for r in r0...r1 { for c in c0...c1 { out.append(r * columns + c) } }
        return out
    }
}

struct NativeTileKey: Hashable {
    /// What is drawn: a layout's or a text's serial.
    var source: Int
    var tile: Int
    var hover: Bool
    /// The hit under the pointer, for contents that draw one differently (-1: none or not drawn).
    var hit = -1
    /// Nonzero while texts are left out for text views over them.
    var live: Int
    var look: Int
    var phase: Int
}

/// Receives tiles drawn off the main thread.
@MainActor
protocol NativeTileClient: AnyObject {
    func tileArrived(_ key: NativeTileKey, _ surface: IOSurface)
}

/// The tile cache and the workers that fill it.
@MainActor
final class NativeRaster {
    private final class Entry {
        let surface: IOSurface
        let bytes: Int
        var used: Int
        init(_ surface: IOSurface, used: Int) {
            self.surface = surface
            bytes = surface.allocationSize
            self.used = used
        }
    }

    private var cache: [NativeTileKey: Entry] = [:]
    private var bytes = 0
    /// Tiles beyond this are dropped, least recently used first.
    private let budget = 96 << 20
    private var clock = 0
    private var inflight: Set<NativeTileKey> = []
    private var waiting: [NativeTileKey: [Weak]] = [:]
    private let queue = NativeRasterQueue()
    private(set) var look: NativeLook
    private var looks = 0

    private struct Weak { weak var client: NativeTileClient? }

    init() {
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        look = NativeLook(id: 0, appearance: NSAppearance(named: .aqua)!, scale: 2, space: space)
        queue.deliver = { [weak self] results in self?.receive(results) }
    }

    /// Takes the appearance, scale and color space of the view the rows are in.
    /// True when it changed (every tile is out of date).
    @discardableResult
    func setLook(of view: NSView) -> Bool {
        let appearance = view.effectiveAppearance
        let scale = view.window?.backingScaleFactor ?? 2
        let space = view.window?.colorSpace?.cgColorSpace ?? CGColorSpace(name: CGColorSpace.sRGB)!
        guard look.id == 0 || appearance.name != look.appearance.name || scale != look.scale || space != look.space else { return false }
        looks += 1
        look = NativeLook(id: looks, appearance: appearance, scale: scale, space: space)
        cache.removeAll()
        bytes = 0
        return true
    }

    func cached(_ key: NativeTileKey) -> IOSurface? {
        guard let e = cache[key] else { return nil }
        clock += 1
        e.used = clock
        return e.surface
    }

    /// Draws a tile on the main thread, for a tile in view that isn't drawn yet. In a
    /// batch, nil: the tile is drawn at its end, with the others, and `client` gets it.
    func drawNow(_ key: NativeTileKey, _ picture: NativePicture, rect: CGRect, for client: NativeTileClient?) -> IOSurface? {
        if batching > 0 {
            if !urgent.contains(where: { $0.key == key }) { urgent.append((key, picture, rect, Weak(client: client))) }
            return nil
        }
        guard let (surface, complete) = NativePainter.render(picture, rect: rect, look: look) else { return nil }
        if complete { store(key, surface) }
        return surface
    }

    private var batching = 0
    private var urgent: [(key: NativeTileKey, picture: NativePicture, rect: CGRect, client: Weak)] = []

    /// Runs `body` (placing rows), then draws the tiles in view it found missing, on all
    /// cores at once while the main thread waits: before the frame, as drawing them one by one was.
    func batch(_ body: () -> Void) {
        batching += 1
        body()
        batching -= 1
        guard batching == 0, !urgent.isEmpty else { return }
        let jobs = urgent
        urgent.removeAll()
        let look = self.look
        var out = [(surface: IOSurface, complete: Bool)?](repeating: nil, count: jobs.count)
        out.withUnsafeMutableBufferPointer { buffer in
            let base = buffer.baseAddress!
            nonisolated(unsafe) let pointer = base
            DispatchQueue.concurrentPerform(iterations: jobs.count) { i in
                pointer[i] = autoreleasepool { NativePainter.render(jobs[i].picture, rect: jobs[i].rect, look: look) }
            }
        }
        for (job, result) in zip(jobs, out) {
            guard let result else { continue }
            if result.complete { store(job.key, result.surface) }
            job.client.client?.tileArrived(job.key, result.surface)
        }
    }

    /// Asks for a tile to be drawn off the main thread; `client` gets it when it is.
    func request(_ key: NativeTileKey, _ picture: NativePicture, rect: CGRect, for client: NativeTileClient?) {
        if let client {
            var list = waiting[key] ?? []
            if !list.contains(where: { $0.client === client }) { list.append(Weak(client: client)) }
            waiting[key] = list
        }
        if inflight.contains(key) {
            queue.touch(key)
            return
        }
        inflight.insert(key)
        queue.submit(NativeRasterQueue.Job(key: key, picture: picture, rect: rect, look: look))
    }

    /// The tiles of a picture that meet `want` (content coordinates), drawn ahead if they aren't.
    func prefetch(source: Int, _ picture: NativePicture, size: CGSize, at place: CGPoint, strip: CGFloat = NativeTileGrid.tall,
                  want: CGRect) {
        let grid = NativeTileGrid(size, phase: NativeTileGrid.phase(place, scale: look.scale), strip: strip)
        let phase = grid.phaseKey(scale: look.scale)
        for i in grid.tiles(in: want) {
            let key = NativeTileKey(source: source, tile: i, hover: false, live: 0, look: look.id, phase: phase)
            if cached(key) == nil { request(key, picture, rect: grid.rect(i), for: nil) }
        }
    }

    /// A streaming row's new layout keeps the tiles of the last one that are above where it changed.
    func inherit(from old: Int, to new: Int, grid: NativeTileGrid, above y: CGFloat) {
        let phase = grid.phaseKey(scale: look.scale)
        for i in 0..<(grid.rows * grid.columns) where grid.rect(i).maxY <= y {
            for hover in [false, true] {
                let from = NativeTileKey(source: old, tile: i, hover: hover, live: 0, look: look.id, phase: phase)
                if let e = cache[from] {
                    cache[NativeTileKey(source: new, tile: i, hover: hover, live: 0, look: look.id, phase: phase)] = e
                    bytes += e.bytes
                }
            }
        }
    }

    /// Marks the start of a frame: tiles asked for long ago and not since are dropped.
    func tick() { queue.tick() }

    private func store(_ key: NativeTileKey, _ surface: IOSurface) {
        clock += 1
        if let old = cache[key] { bytes -= old.bytes }
        let e = Entry(surface, used: clock)
        cache[key] = e
        bytes += e.bytes
        if bytes > budget { evict() }
    }

    private func evict() {
        // Entries can share a surface (inherited); counted once per entry, which only evicts sooner.
        let sorted = cache.sorted { $0.value.used < $1.value.used }
        var dropped: [Entry] = []
        for (key, e) in sorted {
            guard bytes > budget * 7 / 8 else { break }
            cache[key] = nil
            bytes -= e.bytes
            dropped.append(e)
        }
        // Freeing a surface is a call into the kernel; many at once stalled a frame.
        Self.release.async { _ = dropped.count }
    }

    private static let release = DispatchQueue(label: "binary.native-transcript.release", qos: .utility)

    private func receive(_ results: [NativeRasterQueue.Result]) {
        for r in results {
            inflight.remove(r.key)
            let clients = waiting.removeValue(forKey: r.key) ?? []
            guard let surface = r.surface, r.key.look == look.id else { continue }
            if r.complete { store(r.key, surface) }
            for c in clients { c.client?.tileArrived(r.key, surface) }
        }
    }
}

/// Draws tiles on a few worker threads, the most recently asked for first.
final class NativeRasterQueue: @unchecked Sendable {
    struct Job {
        var key: NativeTileKey
        var picture: NativePicture
        var rect: CGRect
        var look: NativeLook
        var stamp = 0
    }

    struct Result {
        var key: NativeTileKey
        var surface: IOSurface?
        var complete: Bool
    }

    private let lock = NSLock()
    private var pending: [NativeTileKey: Job] = [:]
    private var done: [Result] = []
    private var posted = false
    private var running = 0
    private var frame = 0
    private let threads = max(2, min(4, ProcessInfo.processInfo.activeProcessorCount / 3))
    /// Jobs not asked for again within this many frames are dropped.
    private let patience = 20
    var deliver: @MainActor ([Result]) -> Void = { _ in }

    func tick() {
        lock.lock()
        frame += 1
        lock.unlock()
    }

    func touch(_ key: NativeTileKey) {
        lock.lock()
        pending[key]?.stamp = frame
        lock.unlock()
    }

    func submit(_ job: Job) {
        lock.lock()
        var job = job
        job.stamp = frame
        pending[job.key] = job
        let start = running < threads
        if start { running += 1 }
        lock.unlock()
        if start {
            DispatchQueue.global(qos: .userInitiated).async { self.work() }
        }
    }

    private func work() {
        while true {
            lock.lock()
            var dropped: [Result] = []
            for (key, job) in pending where job.stamp < frame - patience {
                pending[key] = nil
                dropped.append(Result(key: key, surface: nil, complete: false))
            }
            let next = pending.values.max { $0.stamp < $1.stamp }
            if let next { pending[next.key] = nil } else { running -= 1 }
            lock.unlock()
            if !dropped.isEmpty { post(dropped) }
            guard let job = next else { return }
            let out = autoreleasepool { NativePainter.render(job.picture, rect: job.rect, look: job.look) }
            post([Result(key: job.key, surface: out?.surface, complete: out?.complete ?? false)])
        }
    }

    private func post(_ results: [Result]) {
        lock.lock()
        done += results
        let schedule = !posted
        posted = true
        lock.unlock()
        guard schedule else { return }
        DispatchQueue.main.async {
            self.lock.lock()
            let list = self.done
            self.done.removeAll()
            self.posted = false
            self.lock.unlock()
            MainActor.assumeIsolated { self.deliver(list) }
        }
    }
}
#endif
