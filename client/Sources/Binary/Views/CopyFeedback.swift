import SwiftUI
import UIKit

/// Each button owns its feedback. Menus share a notice on the navigation stack
/// because their buttons are already gone when the action runs.
@MainActor @Observable
final class CopyFeedback {
    private(set) var succeeded: Bool?
    private var reset: Task<Void, Never>?

    var message: String? { succeeded.map { $0 ? tr("Copied") : tr("Copy failed") } }
    var symbol: String? { succeeded.map { $0 ? "checkmark" : "exclamationmark.triangle" } }
    func tint(_ theme: Theme) -> Color? { succeeded.map { $0 ? theme.c.success : theme.c.danger } }

    func copy(_ text: String) { write { $0.string = text } }
    func copy(_ image: UIImage) { write { $0.image = image } }

    private func write(_ action: (UIPasteboard) -> Void) {
        let board = UIPasteboard.general
        let before = board.changeCount
        action(board)
        // The setters return void. Check for a write without reading the user's clipboard.
        let ok = board.changeCount != before
        succeeded = ok
        UIAccessibility.post(notification: .announcement, argument: message)
        reset?.cancel()
        reset = Task { [weak self] in
            try? await Task.sleep(for: .seconds(ok ? 1.2 : 2.4))
            guard !Task.isCancelled else { return }
            self?.succeeded = nil
        }
    }
}

struct CopyIconButton: View {
    let text: String
    let help: String
    @Environment(\.theme) private var theme
    @State private var feedback = CopyFeedback()

    var body: some View {
        Button { feedback.copy(text) } label: {
            Image(systemName: feedback.symbol ?? "doc.on.doc")
        }
        .buttonStyle(.icon(size: 20, tint: feedback.tint(theme)))
        .accessibilityLabel(feedback.message ?? help)
        .help(help)
    }
}

struct CopyNotice: View {
    let feedback: CopyFeedback
    @Environment(\.theme) private var theme

    var body: some View {
        if let message = feedback.message, let symbol = feedback.symbol {
            Label(message, systemImage: symbol)
                .font(theme.font(.callout))
                .foregroundStyle(theme.c.text)
                .padding(.horizontal, 14).padding(.vertical, 8)
                .background(.regularMaterial, in: Capsule())
                .shadow(color: .black.opacity(0.12), radius: 6, y: 2)
                .padding(.top, 8)
                .allowsHitTesting(false)
        }
    }
}
