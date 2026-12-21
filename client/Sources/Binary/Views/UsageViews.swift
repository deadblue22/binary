import SwiftUI

/// A thin progress bar for a percentage; warning color from `warnAt`.
struct UsageBar: View {
    let percent: Double
    var warnAt: Double = 80
    var height: CGFloat = 5
    @Environment(\.theme) private var theme

    var body: some View {
        GeometryReader { g in
            ZStack(alignment: .leading) {
                Capsule().fill(theme.c.border)
                Capsule().fill(percent >= warnAt ? theme.c.warning : theme.c.focus)
                    .frame(width: max(height, g.size.width * min(max(percent, 0), 100) / 100))
            }
        }
        .frame(height: height)
        .accessibilityElement()
        .accessibilityValue("\(Int(percent.rounded()))%")
    }
}

/// "Week ▓▓▓░░ 60%" for one plan window.
struct PlanWindowRow: View {
    let label: String
    let window: PlanUsage.Window
    var showReset = false
    /// Whose account the window belongs to, drawn before the label.
    var agent: AgentKind? = nil
    @Environment(\.theme) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                if let agent { AgentIcon(kind: agent, size: 12).frame(width: 14) }
                Text(label)
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.textMuted)
                    .frame(width: 48, alignment: .leading)
                UsageBar(percent: window.percent)
                // Room for "100%" at any text size, so the bars line up and nothing wraps.
                Text("100%")
                    .font(theme.font(.caption).monospacedDigit())
                    .lineLimit(1)
                    .fixedSize()
                    .hidden()
                    .overlay(alignment: .trailing) {
                        Text("\(Int(window.percent.rounded()))%")
                            .font(theme.font(.caption).monospacedDigit())
                            .foregroundStyle(window.percent >= 80 ? theme.c.warning : theme.c.text)
                            .lineLimit(1)
                            .fixedSize()
                    }
            }
            if showReset, let r = Format.planReset(window) {
                Text(r)
                    .font(theme.font(.small))
                    .foregroundStyle(theme.c.textFaint)
                    .padding(.leading, agent == nil ? 56 : 78)
            }
        }
        .help(Format.planWindow(window))
    }
}
