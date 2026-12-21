import SwiftUI

/// Over a transcript shown from the local cache until the server answers.
struct SavedCopyHint: View {
    let offline: Bool
    @Environment(\.theme) private var theme

    var body: some View {
        HStack(spacing: 6) {
            if offline {
                Image(systemName: "wifi.slash")
            } else {
                ProgressView().controlSize(.mini)
            }
            Text(offline ? tr("Offline · saved copy") : tr("Updating…"))
        }
        .font(theme.font(.small))
        .foregroundStyle(theme.c.textMuted)
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .background(Capsule().fill(theme.c.surface))
        .overlay(Capsule().strokeBorder(theme.c.border))
        .shadow(color: theme.c.shadow, radius: 3, y: 1)
        .allowsHitTesting(false)
    }
}

/// Replaces the composer for view-only sessions (run over SSH, or their
/// folder is gone).
struct ViewOnlyBar: View {
    let session: SessionSummary
    @Environment(\.theme) private var theme

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "eye")
                .font(.system(size: theme.size(.body)))
                .foregroundStyle(theme.c.textMuted)
                .padding(.top, 1)
            VStack(alignment: .leading, spacing: 3) {
                Text(session.sshHost.map { tr("View only · ran over SSH on \($0)") }
                     ?? tr("View only · folder no longer exists"))
                    .font(theme.font(.callout).weight(.semibold))
                    .foregroundStyle(theme.c.text)
                Text(session.sshHost.map { host in
                        tr("It runs on \(host) through Claude desktop's SSH environment, so Binary can show it but can't send to it. Continue it in Claude desktop, or add \(host)'s binaryd as a server.")
                     } ?? tr("Its folder \(Format.path(session.cwd, cwd: nil)) no longer exists (for example, a removed worktree), so it can't be resumed here."))
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.textMuted)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .card(fill: theme.c.surfaceAlt, shadow: false)
        .padding(.horizontal, theme.gutter)
        .padding(.top, 6)
        .padding(.bottom, 14)
        .frame(maxWidth: theme.readingWidth)
        .frame(maxWidth: .infinity)
        .background(theme.c.background)
    }
}

struct NoticeBar: View {
    let text: String
    let dismiss: () -> Void
    @Environment(\.theme) private var theme

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(theme.c.warning)
            Text(text)
                .font(theme.font(.callout))
                .foregroundStyle(theme.c.text)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(action: dismiss) { Image(systemName: "xmark") }
                .buttonStyle(.icon(size: 20))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(theme.c.warning.opacity(0.12))
        .overlay(alignment: .top) { Rectangle().fill(theme.c.warning.opacity(0.3)).frame(height: 1) }
    }
}

struct LoadingView: View {
    @Environment(\.theme) private var theme

    var body: some View {
        VStack(spacing: 10) {
            ProgressView().controlSize(.small)
            Text(tr("Loading…"))
                .font(theme.font(.callout))
                .foregroundStyle(theme.c.textMuted)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.c.background)
    }
}
