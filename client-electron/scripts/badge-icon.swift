// The Electron port's app icon: the native app's (client/Resources/AppIcon.icns)
// with its tile tinted teal and an orbit badge in the lower right corner, so the
// two apps can be told apart in the Dock and the app switcher.
//   swift scripts/badge-icon.swift <AppIcon.icns> <out.iconset>
// then: iconutil -c icns <out.iconset> -o AppIcon.icns

import AppKit

let args = CommandLine.arguments
guard args.count == 3, let source = NSImage(contentsOfFile: args[1]) else {
    FileHandle.standardError.write("usage: badge-icon.swift <AppIcon.icns> <out.iconset>\n".data(using: .utf8)!)
    exit(2)
}
let out = URL(fileURLWithPath: args[2])
try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

let teal = NSColor(srgbRed: 0.16, green: 0.55, blue: 0.62, alpha: 1)

func render(_ px: Int) -> Data {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
                               hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    rep.size = NSSize(width: px, height: px)
    NSGraphicsContext.saveGraphicsState()
    let ctx = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.current = ctx
    ctx.imageInterpolation = .high
    let s = CGFloat(px)
    let full = NSRect(x: 0, y: 0, width: s, height: s)
    source.draw(in: full, from: .zero, operation: .copy, fraction: 1)
    // Tint: the tile's hue becomes teal where it is opaque, its lightness kept.
    let cg = ctx.cgContext
    cg.saveGState()
    // The source's own alpha is the mask (not the bitmap being drawn: taking its image detaches it from this context).
    var rect = full
    if let mask = source.cgImage(forProposedRect: &rect, context: ctx, hints: nil) {
        cg.clip(to: full, mask: mask)
    }
    cg.setBlendMode(.color)
    cg.setFillColor(teal.withAlphaComponent(0.85).cgColor)
    cg.fill(full)
    cg.restoreGState()
    // The badge: a white-rimmed teal disc with three orbits, lower right on the tile.
    let r = s * 0.155
    let c = NSPoint(x: s * 0.765, y: s * 0.235)
    NSColor.white.setFill()
    NSBezierPath(ovalIn: NSRect(x: c.x - r - s * 0.022, y: c.y - r - s * 0.022, width: 2 * (r + s * 0.022), height: 2 * (r + s * 0.022))).fill()
    teal.setFill()
    NSBezierPath(ovalIn: NSRect(x: c.x - r, y: c.y - r, width: 2 * r, height: 2 * r)).fill()
    NSColor.white.setStroke()
    for angle in [0.0, 60.0, 120.0] {
        let orbit = NSBezierPath(ovalIn: NSRect(x: -r * 0.78, y: -r * 0.3, width: r * 1.56, height: r * 0.6))
        var t = AffineTransform(translationByX: c.x, byY: c.y)
        t.rotate(byDegrees: angle)
        orbit.transform(using: t)
        orbit.lineWidth = max(1, s * 0.014)
        orbit.stroke()
    }
    NSColor.white.setFill()
    let d = r * 0.2
    NSBezierPath(ovalIn: NSRect(x: c.x - d / 2, y: c.y - d / 2, width: d, height: d)).fill()
    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let name = scale == 1 ? "icon_\(size)x\(size).png" : "icon_\(size)x\(size)@2x.png"
        try! render(size * scale).write(to: out.appendingPathComponent(name))
    }
}
