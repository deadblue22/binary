import Foundation

/// How many of a transcript's latest rows are rendered.
enum TranscriptWindow {
    static let initial = 60
    static let step = 150

    /// Rows rendered when a transcript opens: the latest ones until they fill
    /// about two tall screens, at most `initial`. Heights are guessed low, so
    /// the rows do fill the view (else earlier ones would load right away);
    /// sessions with long messages then open with far fewer rows to build.
    static func opening(_ items: [TranscriptItem]) -> Int {
        var height: CGFloat = 0
        for (n, item) in items.reversed().prefix(initial).enumerated() {
            height += guessedHeight(item)
            if height > 2600 { return n + 1 }
        }
        return initial
    }

    private static func guessedHeight(_ item: TranscriptItem) -> CGFloat {
        // Lines of 110 characters, 20 pt each: low for the reading width.
        func lines(_ s: Substring) -> CGFloat {
            CGFloat(s.split(separator: "\n", omittingEmptySubsequences: false).reduce(0) { $0 + 1 + $1.count / 110 })
        }
        switch item.kind {
        case .user(let text, let images):
            // Long messages show their first 1600 characters until expanded.
            return 36 + 20 * lines(text.prefix(1600)) + (images.isEmpty ? 0 : 60)
        case .assistant(let text):
            return 16 + 20 * lines(text[...])
        default:
            // A collapsed tool call or thinking block, a status line.
            return 22
        }
    }
}
