import SwiftUI

/// Says only whether you can talk to the session now: working (pulse),
/// needs you (orange), idle. Pass `SessionSummary.shownState`, so a session
/// another program has open looks idle unless a turn runs there (purple).
/// Idle splits three ways: a background shell or monitor still running
/// (filled green), a process that is merely open (green ring), no process.
struct StatusDot: View {
    let state: SessionState
    let live: Bool
    /// Idle, but background tasks still run (`SessionSummary.hasBackgroundWork`).
    var background = false
    @Environment(\.theme) private var theme

    private var active: Bool { state == .running || state == .starting || state == .external }

    var body: some View {
        ZStack {
            if active {
                PulseRing(color: fill).frame(width: 8, height: 8)
            }
            Circle()
                .fill(fill)
                .frame(width: 8, height: 8)
            if state == .idle && !background {
                Circle()
                    .strokeBorder(live ? theme.c.success.opacity(0.45) : theme.c.textFaint.opacity(0.6), lineWidth: 1)
                    .frame(width: 8, height: 8)
            }
        }
        .frame(width: 14, height: 14)
        .help(helpText)
    }

    private var helpText: String {
        guard state == .idle else { return state.label }
        if background { return state.label + tr(" · background tasks running") }
        return state.label + (live ? tr(" · process running") : "")
    }

    private var fill: Color {
        if state == .idle { return background ? theme.c.success : .clear }
        return state.color(theme)
    }
}

/// The expanding ring around a running dot, run as a Core Animation layer
/// animation. A SwiftUI repeatForever animation made SwiftUI re-render the
/// whole window every frame for as long as any session ran (a third of a
/// core with a long sidebar); the render server animates a layer on its own.
private struct PulseRing: UIViewRepresentable {
    let color: Color

    func makeUIView(context: Context) -> PulseRingView { PulseRingView() }

    func updateUIView(_ view: PulseRingView, context: Context) {
        view.ring.strokeColor = UIColor(color).withAlphaComponent(0.5).cgColor
    }
}

final class PulseRingView: UIView {
    let ring = PulseRingLayer()

    override init(frame: CGRect) {
        super.init(frame: frame)
        // Taps go to the row underneath.
        isUserInteractionEnabled = false
        layer.addSublayer(ring)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        ring.fit(bounds)
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        ring.removeAllAnimations()
        guard let window else { return }
        ring.start(scale: window.screen.scale)
    }
}

/// The ring itself.
final class PulseRingLayer: CAShapeLayer {
    override init() {
        super.init()
        fillColor = nil
        lineWidth = 1.5
        opacity = 0
    }

    override init(layer: Any) { super.init(layer: layer) }

    required init?(coder: NSCoder) { fatalError() }

    func fit(_ bounds: CGRect) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        frame = bounds
        path = CGPath(ellipseIn: bounds.insetBy(dx: 0.75, dy: 0.75), transform: nil)
        CATransaction.commit()
    }

    func start(scale: CGFloat) {
        contentsScale = scale
        let grow = CABasicAnimation(keyPath: "transform.scale")
        grow.fromValue = 1
        grow.toValue = 2.1
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 1
        fade.toValue = 0
        let pulse = CAAnimationGroup()
        pulse.animations = [grow, fade]
        pulse.duration = 1.4
        pulse.timingFunction = CAMediaTimingFunction(name: .easeOut)
        pulse.repeatCount = .infinity
        add(pulse, forKey: "pulse")
    }
}

struct StatusPill: View {
    let state: SessionState
    let live: Bool
    /// The program a turn is running in, named in the pill.
    var hold: ExternalHold? = nil
    /// Idle, but background tasks still run.
    var background = false
    /// Replaces the state's own label (`SessionSummary.statusText`).
    var text: String? = nil
    @Environment(\.theme) private var theme

    private var label: String {
        if let text, state != .idle || (!live && !background) { return text }
        if state == .external, let h = hold {
            return tr("Working in \(h.shortName)")
        }
        guard state == .idle else { return state.label }
        if background { return tr("Idle · background tasks running") }
        return live ? tr("Idle · process running") : state.label
    }

    var body: some View {
        HStack(spacing: 5) {
            StatusDot(state: state, live: live, background: background)
            Text(label)
        }
        .font(theme.font(.caption).weight(.medium))
        .foregroundStyle(state == .idle ? theme.c.textMuted : state.color(theme))
        .padding(.leading, 5)
        .padding(.trailing, 9)
        .padding(.vertical, 3)
        .background(Capsule().fill((state == .idle ? theme.c.textFaint : state.color(theme)).opacity(0.13)))
    }
}

/// Monospaced, selectable, scrollable text box.
struct MonoBox: View {
    let text: String
    var maxHeight: CGFloat = 260
    var tint: Color? = nil
    @Environment(\.theme) private var theme

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.controlRadius - 2, style: .continuous)
        ScrollView(.vertical) {
            SearchText(text.isEmpty ? " " : text)
                .font(theme.font(.monoSmall))
                .lineSpacing(theme.monoLineSpacing)
                .foregroundStyle(theme.c.text)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .slimScrollers()
        }
        .frame(maxHeight: maxHeight * theme.scale)
        .fixedSize(horizontal: false, vertical: true)
        .background(shape.fill(tint?.opacity(0.10) ?? theme.c.code))
        .overlay(shape.strokeBorder(tint?.opacity(0.25) ?? theme.c.border.opacity(0.7)))
    }
}
