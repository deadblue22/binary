import Foundation

/// The status a session title leads with, by the `[status]subject`
/// convention many project instructions ask Claude to keep (e.g.
/// `[waiting on review]PR 1271`, `[已完成]PR 1271`). Only a bracket at the very
/// start counts; `[` … `]` and the full-width `【` … `】` are both accepted.
struct TitleStatus: Equatable, Sendable {
    /// The text inside the brackets, trimmed.
    let status: String
    /// The title after the brackets, trimmed.
    let subject: String

    init?(_ title: String) {
        let t = title.trimmingCharacters(in: .whitespaces)
        guard let open = t.first, let close = Self.pairs[open],
              let end = t.dropFirst().firstIndex(of: close) else { return nil }
        let status = t[t.index(after: t.startIndex)..<end].trimmingCharacters(in: .whitespaces)
        guard !status.isEmpty, status.count <= Self.maxLength else { return nil }
        self.status = status
        subject = t[t.index(after: end)...].trimmingCharacters(in: .whitespaces)
    }

    private static let pairs: [Character: Character] = ["[": "]", "【": "】"]
    /// Longer brackets are more likely part of the subject (a pasted log line).
    /// Real statuses can run long (several issue numbers and dates), and the
    /// chip truncates them anyway, so the cap only rules out the extreme.
    private static let maxLength = 80

    /// Statuses that mean nothing is left to do. Matched against the whole
    /// status or its first word, case-insensitively, so `done`, `Done ✅` and
    /// `已完成` count but `not done` and `done? need check` don't.
    private static let doneWords: Set<String> = [
        "done", "完成", "已完成", "完了", "finished", "complete", "completed",
        "merged", "已合并", "closed", "已关闭", "shipped", "resolved", "已解决",
        "fixed", "已修复", "landed", "deployed", "已部署", "cancelled", "canceled", "已取消",
        "abandoned", "放弃", "已放弃", "wontfix", "won't fix", "stopped", "停止", "已停止",
    ]

    /// The work is finished, so the session needs nothing more from anyone.
    var isDone: Bool {
        let s = status.lowercased()
        if Self.doneWords.contains(s) { return true }
        let first = s.split(whereSeparator: { $0.isWhitespace || "·,:;，：；、|/✅✔︎".contains($0) }).first.map(String.init) ?? s
        if s.hasSuffix("?") || s.hasSuffix("？") { return false }
        return Self.doneWords.contains(first)
    }

    /// The title carries a status that isn't done: someone still has to
    /// follow it up (review, CI, the user, a blocker).
    var isOpen: Bool { !isDone }

    /// Whether a title marks its session as still open.
    static func isOpen(_ title: String) -> Bool { TitleStatus(title)?.isOpen ?? false }
}
