import SwiftUI

/// The text of a message box.
///
/// On a Mac the text view holds the text, and views watch only what they
/// show: whether anything is typed, whether it can be sent, the slash command
/// being typed, and the box's height. None of these changes on an ordinary
/// keystroke in a long draft, so typing rebuilds no views, and the full text
/// is copied out only to send it or save the draft.
/// (iOS: a text field needs a string binding, so the text is kept here.)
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
    /// The text's height in the box, up to twelve lines (Mac).
    private(set) var height: CGFloat = 0

    /// The text while no text view holds it: on iOS always, on a Mac until
    /// the box appears and after it goes.
    private var plain = ""
    /// The Mac text view holding the text (a `MessageTextView`).
    @ObservationIgnored private weak var editorObject: AnyObject?
    @ObservationIgnored private var save: ((String) -> Void)?
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var unsaved = false

    /// How long after the last change the draft is saved.
    static let saveDelay: UInt64 = 500_000_000

    /// The whole text: a copy, so read it only when it is needed.
    var text: String {
        #if os(macOS)
        if let storage = editor?.textStorage { return MessageTextView.nativeString(storage.mutableString) }
        #endif
        return plain
    }

    /// Puts `new` in the box, as sending, Edit or a slash command does.
    func replace(with new: String) {
        #if os(macOS)
        if let editor {
            // An input method's unfinished text would otherwise stay behind.
            if editor.hasMarkedText() { editor.unmarkText() }
            editor.string = new
            editor.invalidateHeight()
            editor.undoManager?.removeAllActions()
            changed()
            return
        }
        #endif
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
        var s = plain as NSString
        #if os(macOS)
        if let storage = editor?.textStorage { s = storage.mutableString }
        #endif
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
        #if os(macOS)
        if let editor, let width = editor.textContainer?.size.width, width > 0 {
            let h = editor.inputHeight(width: width)
            if height != h { height = h }
        }
        #endif
    }

    #if os(macOS)
    private var editor: MessageTextView? { editorObject as? MessageTextView }

    /// The box's text view now holds the text.
    func attach(_ editor: MessageTextView) {
        editorObject = editor
        if !plain.isEmpty {
            editor.string = plain
            editor.invalidateHeight()
            plain = ""
        }
        // The flags already match the text; the height needs a laid-out
        // view, and this runs inside a view update.
        DispatchQueue.main.async { [weak self] in self?.refresh() }
    }

    /// The box's text view is going away: keep its text here.
    func detach(_ editor: MessageTextView) {
        guard editorObject === editor else { return }
        plain = MessageTextView.nativeString(editor.textStorage?.mutableString ?? NSString())
        editorObject = nil
    }
    #else
    /// For the text field.
    var binding: Binding<String> {
        Binding(get: { self.plain }, set: { self.plain = $0; self.changed() })
    }
    #endif
}
