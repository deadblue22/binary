#if os(macOS)
import AppKit

/// A row as the transcript shows it now, for the rendering benchmark (bench/SPEC.md).
struct ProbeRow {
    var id: String
    /// The space the list gives the row, in the scroll view's document coordinates.
    var frame: CGRect
    /// The height the row's content needs at this width, with the gaps around it.
    var contentHeight: CGFloat
    /// False when nothing is drawn for the row yet.
    var hasView: Bool
    /// A collapsed tool line.
    var isCollapsedTool: Bool
    /// Where a click opens (collapsed line) or closes (opened card's header) the row, in document coordinates; nil for rows that don't toggle.
    var toggle: CGPoint?
}

/// What the benchmark reads from a transcript implementation.
@MainActor
protocol TranscriptProbe: AnyObject {
    var probeScrollView: NSScrollView? { get }
    /// The rows in the visible area. `exact` measures each row's content now; otherwise the heights the implementation last measured.
    func probeVisibleRows(exact: Bool) -> [ProbeRow]
}

@MainActor
enum TranscriptProbes {
    /// The transcript on screen.
    static weak var current: TranscriptProbe?
}
#endif
