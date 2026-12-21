import SwiftUI

/// The text of a message box, bound to its text field, with what views watch
/// kept separately: whether anything is typed, whether it can be sent and the
/// slash command being typed. These are assigned only when they change, so
/// an ordinary keystroke redraws nothing that shows them.
@MainActor
@Observable
final class ComposerBuffer {
    /// Nothing is typed, not even a space.
    private(set) var isEmpty = true
    /// Something besides whitespace and newlines is typed.
    private(set) var hasVisibleText = false
    /// The command name while the box holds just "/name"
    /// (`SlashSuggestions.query`).
    private(set) var slashQuery: String?

    private var plain = ""
    @ObservationIgnored private var save: ((String) -> Void)?
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var unsaved = false

    /// How long after the last change the draft is saved.
    static let saveDelay: UInt64 = 500_000_000

    /// The whole text: a copy, so read it only when it is needed.
    var text: String {
        return plain
    }

    /// Puts `new` in the box, as sending, Edit or a slash command does.
    func replace(with new: String) {
        plain = new
        changed()
    }

    /// Saves the draft with `save` a moment after each change, and right
    /// away on `flush()` and at quit.
    func track(in drafts: ComposerDrafts = .shared, save: @escaping (String) -> Void) {
        self.save = save
        drafts.track(self)
    }

    /// Saves now if there are changes not saved yet.
    func flush() {
        saveTask?.cancel()
        saveTask = nil
        guard unsaved, let save else { return }
        unsaved = false
        save(text)
    }

    /// The text changed: typing in the box, or `replace`.
    func changed() {
        refresh()
        guard save != nil else { return }
        unsaved = true
        saveTask?.cancel()
        saveTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: Self.saveDelay)
            if !Task.isCancelled { self?.flush() }
        }
    }

    /// Recomputes what views watch, reading only the start of the text, and
    /// assigns only what changed so that nothing is redrawn needlessly.
    private func refresh() {
        let s = plain as NSString
        let empty = s.length == 0
        let visible = s.rangeOfCharacter(from: CharacterSet.whitespacesAndNewlines.inverted).location != NSNotFound
        var query: String?
        if !empty, s.character(at: 0) == 0x2F, // "/"
           s.rangeOfCharacter(from: .whitespacesAndNewlines).location == NSNotFound {
            // A single word: short, so the full check is cheap.
            query = SlashSuggestions.query(s as String)
        }
        if isEmpty != empty { isEmpty = empty }
        if hasVisibleText != visible { hasVisibleText = visible }
        if slashQuery != query { slashQuery = query }
    }

    /// Shared by the TextKit renderer and Return. Offsets count UTF-16 code
    /// units so a marker after emoji or Chinese text lands on the right glyphs.
    nonisolated static func listItem(in text: String, at start: String.Index) -> (marker: NSRange, empty: Bool, continuation: String)? {
        let line = text[start...]
        guard let match = line.prefixMatch(of: #/([ \t]*)([-*+]|[0-9]{1,3}[.)])([ \t]+)(?:\[[ xX]\]([ \t]+))?/#) else { return nil }

        var fence: Substring?
        for m in text[..<start].matches(of: #/(?m)^[ \t]*(```|~~~)/#) {
            if fence == nil { fence = m.1 }
            else if m.1 == fence { fence = nil }
        }
        guard fence == nil else { return nil }

        let (_, indent, marker, space, taskSpace) = match.output
        var next = String(marker)
        if let number = Int(marker.dropLast()), let separator = marker.last {
            next = String(format: "%0*d", marker.count - 1, number + 1) + String(separator)
        }
        let task = taskSpace.map { "[ ]" + $0 } ?? ""
        return (NSRange(marker.startIndex..<marker.endIndex, in: text), match.range.upperBound == text.endIndex, "\(indent)\(next)\(space)\(task)")
    }

    /// The native editor may still show the unmodified Return after the binding writes.
    @ObservationIgnored var applyListEdit: ((String, String) -> Void)?

    /// For the text field.
    var binding: Binding<String> {
        Binding(get: { self.plain }, set: { value in
            var result = value
            // Only a single Return at the end of the draft, never a multiline paste.
            if value.utf8.last == 10, value.dropLast() == self.plain[...] {
                let start = self.plain.lastIndex(where: \.isNewline).map { self.plain.index(after: $0) } ?? self.plain.startIndex
                if let item = Self.listItem(in: self.plain, at: start) {
                    result = item.empty ? String(self.plain[..<start]) : value + item.continuation
                }
            }
            self.replace(with: result)
            if value != result { self.applyListEdit?(value, result) }
        })
    }
}
