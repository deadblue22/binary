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
