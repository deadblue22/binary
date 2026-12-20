import Foundation

/// One captured picture of the rows' column, reduced to what the analysis
/// needs: a hash per pixel row, and which pixel rows are all background.
public struct Scan {
    public var rowHashes: [UInt64]
    /// Pixel rows whose every pixel is exactly the background color.
    public var blank: [Bool]
    public var hash: UInt64

    public init(rowHashes: [UInt64], blank: [Bool]) {
        self.rowHashes = rowHashes
        self.blank = blank
        var h: UInt64 = 0xcbf29ce484222325
        for r in rowHashes { h = (h ^ r) &* 0x100000001b3 }
        hash = h
    }

    /// Runs of blank pixel rows at least `min` rows long, as half-open ranges.
    public func blankRuns(min: Int) -> [Range<Int>] {
        var out: [Range<Int>] = []
        var start: Int?
        for y in 0...blank.count {
            let b = y < blank.count && blank[y]
            if b, start == nil { start = y }
            if !b, let s = start {
                if y - s >= min { out.append(s..<y) }
                start = nil
            }
        }
        return out
    }

    /// Scans 32-bit pixels (any byte order: only equality matters).
    /// `x0..<x1` are the column's pixel columns. With `previous`, only the
    /// pixel rows in `rows` are read and the others are taken from it (the
    /// capture says which parts of the picture changed).
    /// Eight pixels at a time in two 4-lane accumulators (32-bit lanes,
    /// which NEON multiplies natively): under 1 ms for 1640 × 1800 pixels in
    /// memory, 2–4 ms on a captured surface.
    public static func scan(base: UnsafeRawPointer, bytesPerRow: Int, height: Int, x0: Int, x1: Int, background: UInt32,
                            rows: [Range<Int>]? = nil, previous: Scan? = nil) -> Scan {
        var hashes: [UInt64], blank: [Bool], todo: [Range<Int>]
        if let previous, let rows, previous.rowHashes.count == height {
            hashes = previous.rowHashes
            blank = previous.blank
            todo = rows.map { max(0, $0.lowerBound)..<min(height, $0.upperBound) }.filter { !$0.isEmpty }
        } else {
            hashes = [UInt64](repeating: 0, count: height)
            blank = [Bool](repeating: false, count: height)
            todo = [0..<height]
        }
        let bg = SIMD4<UInt32>(repeating: background)
        let k1 = SIMD4<UInt32>(0x9e3779b1, 0x85ebca77, 0xc2b2ae3d, 0x27d4eb2f)
        let k2 = SIMD4<UInt32>(0x165667b1, 0xd3a2646c, 0xfd7046c5, 0xb55a4f09)
        let blocks = (x1 - x0) / 8
        let rest = x0 + blocks * 8
        for range in todo {
            for y in range {
                let rowStart = base + y * bytesPerRow
                var a = SIMD4<UInt32>(repeating: 0x811c9dc5), b = SIMD4<UInt32>(repeating: 0x01000193)
                var diff = SIMD4<UInt32>(repeating: 0)
                var p = rowStart + x0 * 4
                for _ in 0..<blocks {
                    let v = p.loadUnaligned(as: SIMD4<UInt32>.self)
                    let w = (p + 16).loadUnaligned(as: SIMD4<UInt32>.self)
                    diff |= (v ^ bg) | (w ^ bg)
                    a = (a ^ v) &* k1
                    b = (b ^ w) &* k2
                    a ^= a &>> 15
                    b ^= b &>> 13
                    p += 32
                }
                let px = rowStart.assumingMemoryBound(to: UInt32.self)
                var tail: UInt32 = 0, tailDiff: UInt32 = 0
                for x in rest..<x1 { tail = (tail ^ px[x]) &* 0x9e3779b1; tailDiff |= px[x] ^ background }
                var h: UInt64 = 0xcbf29ce484222325
                for i in 0..<4 { h = (h ^ UInt64(a[i])) &* 0x100000001b3; h = (h ^ UInt64(b[i])) &* 0x100000001b3 }
                hashes[y] = (h ^ UInt64(tail)) &* 0x100000001b3
                blank[y] = diff == .zero && tailDiff == 0
            }
        }
        return Scan(rowHashes: hashes, blank: blank)
    }

    /// The most common pixel value in a sample of the column: the background.
    public static func background(base: UnsafeRawPointer, bytesPerRow: Int, height: Int, x0: Int, x1: Int) -> UInt32 {
        var counts: [UInt32: Int] = [:]
        for y in stride(from: 0, to: height, by: 3) {
            let row = (base + y * bytesPerRow).assumingMemoryBound(to: UInt32.self)
            for x in stride(from: x0, to: x1, by: 5) { counts[row[x], default: 0] += 1 }
        }
        return counts.max { $0.value < $1.value }?.key ?? 0
    }
}

/// The vertical shift between two pictures, in pixel rows: row `y` of the
/// newer is row `y - shift` of the older (positive: the content moved down).
public struct Shift {
    public var px: Int
    /// The share of the newer picture's distinctive rows that agree.
    public var agreement: Double
    public var votes: Int

    /// Rows that are not blank and occur once in a picture are matched by
    /// their hash; the most common offset of the matches wins.
    public static func estimate(from old: Scan, to new: Scan, minVotes: Int = 12) -> Shift? {
        var seen: [UInt64: Int32] = [:]
        seen.reserveCapacity(old.rowHashes.count)
        for (y, h) in old.rowHashes.enumerated() where !old.blank[y] {
            if seen[h] != nil { seen[h] = -1 } else { seen[h] = Int32(y) }
        }
        var newCount: [UInt64: Int] = [:]
        for (y, h) in new.rowHashes.enumerated() where !new.blank[y] { newCount[h, default: 0] += 1 }
        var votes: [Int: Int] = [:]
        var candidates = 0
        for (y, h) in new.rowHashes.enumerated() where !new.blank[y] && newCount[h] == 1 {
            candidates += 1
            if let yo = seen[h], yo >= 0 { votes[y - Int(yo), default: 0] += 1 }
        }
        guard let best = votes.max(by: { $0.value < $1.value || ($0.value == $1.value && abs($0.key) > abs($1.key)) }),
              best.value >= minVotes else { return nil }
        return Shift(px: best.key, agreement: Double(best.value) / Double(max(candidates, 1)), votes: best.value)
    }
}
