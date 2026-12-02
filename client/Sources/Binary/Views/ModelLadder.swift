import Foundation

/// The models the step shortcuts walk: only the newest of each family, the
/// most capable first (Fable, Opus, Sonnet, Haiku), Default last.
enum ModelLadder {
    struct Row: Equatable {
        var value: String      // "" for Default
        var name: String
        var power: Int?        // 4 for Fable down to 1 for Haiku; nil for Default / unknown
    }

    static let families = ["fable", "opus", "sonnet", "haiku"]

    private static func power(of s: String) -> Int? {
        let s = s.lowercased()
        return families.firstIndex { s.contains($0) }.map { families.count - $0 }
    }

    /// 5.5 from claude-opus-5-5; a trailing date (20251001) doesn't count.
    private static func version(_ s: String) -> [Int] {
        Array(s.split { !$0.isNumber }.compactMap { Int($0) }.prefix { $0 < 100 })
    }

    static func rows(models: [ModelInfo], current: String, defaultName: String) -> [Row] {
        var best: [Int: ModelInfo] = [:]
        for m in models where m.value != "default" {
            guard let p = power(of: m.resolvedModel ?? m.value) else { continue }
            if let b = best[p] {
                let vm = version(m.resolvedModel ?? m.value), vb = version(b.resolvedModel ?? b.value)
                if vb.lexicographicallyPrecedes(vm) || (vm == vb && b.value.hasPrefix("claude-") && !m.value.hasPrefix("claude-")) {
                    best[p] = m
                }
            } else {
                best[p] = m
            }
        }
        var rows = best.keys.sorted(by: >).map { Row(value: best[$0]!.value, name: best[$0]!.displayName, power: $0) }
        let cur = current == "default" ? "" : current
        let resolvedCurrent = models.first { $0.value == cur }?.resolvedModel
        let isLatest = rows.contains { r in
            r.value == cur || (resolvedCurrent != nil && models.first { $0.value == r.value }?.resolvedModel == resolvedCurrent)
        }
        if !cur.isEmpty, !isLatest {
            // An older or custom model sits in its family's place.
            let p = power(of: resolvedCurrent ?? cur)
            let name = models.first { $0.value == cur }?.displayName ?? cur
            let at = p.flatMap { p in rows.firstIndex { ($0.power ?? 0) < p } } ?? rows.count
            rows.insert(Row(value: cur, name: name, power: p), at: at)
        }
        rows.append(Row(value: "", name: defaultName, power: nil))
        return rows
    }

    /// The row the current setting lands on: the exact value, else the row for
    /// the same resolved model (an alias of the newest one).
    static func index(of current: String, in rows: [Row], models: [ModelInfo]) -> Int {
        let cur = current == "default" ? "" : current
        if let i = rows.firstIndex(where: { $0.value == cur }) { return i }
        let resolved = models.first { $0.value == cur }?.resolvedModel
        if let resolved, let i = rows.firstIndex(where: { r in models.first { $0.value == r.value }?.resolvedModel == resolved }) { return i }
        return rows.count - 1
    }
}
