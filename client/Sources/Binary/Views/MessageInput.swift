import SwiftUI

extension String {
    /// Whether anything but whitespace and newlines is typed. Stops at the
    /// first such character, where trimming would copy the whole draft.
    var hasVisibleText: Bool {
        unicodeScalars.contains { !CharacterSet.whitespacesAndNewlines.contains($0) }
    }
}

#if os(macOS)
import AppKit

/// A scrolling editor avoids TextField's full-string cell-size calculation on each edit.
struct MessageInput: NSViewRepresentable {
    @Binding var text: String
    @Binding var focused: Bool
    var onSubmit: () -> Void
    var label: String = ""
    @Environment(\.theme) private var theme

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = MessageScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.scrollerStyle = .overlay
        scroll.autohidesScrollers = true
        scroll.borderType = .noBorder
        // TextKit 1 on purpose, with layout only where it is needed: an edit
        // or a paste in a long draft must not lay out the whole document.
        let editor = MessageTextView(usingTextLayoutManager: false)
        editor.layoutManager?.allowsNonContiguousLayout = true
        editor.isRichText = false
        editor.allowsUndo = true
        editor.drawsBackground = false
        editor.textContainerInset = .zero
        editor.textContainer?.lineFragmentPadding = 0
        editor.isVerticallyResizable = true
        editor.isHorizontallyResizable = false
        editor.minSize = .zero
        editor.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
        editor.autoresizingMask = [.width]
        // Only the text view's own width sets the container's width.
        editor.textContainer?.containerSize = NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude)
        editor.textContainer?.widthTracksTextView = true
        editor.delegate = context.coordinator
        editor.onFocusChange = { [weak coordinator = context.coordinator] focused in
            DispatchQueue.main.async { coordinator?.parent.focused = focused }
        }
        scroll.documentView = editor
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let editor = scroll.documentView as? MessageTextView else { return }
        let font = (theme.isPrimary ? NSFont(name: "Inter", size: theme.size(.body)) : nil)
            ?? NSFont.systemFont(ofSize: theme.size(.body))
        if editor.font != font { editor.font = font; editor.invalidateHeight() }
        let color = NSColor(theme.c.text)
        if editor.textColor != color { editor.textColor = color; editor.insertionPointColor = color }
        let spacing = theme.lineSpacing * 0.6
        if editor.defaultParagraphStyle?.lineSpacing != spacing {
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineSpacing = spacing
            editor.defaultParagraphStyle = paragraph
            editor.typingAttributes[.paragraphStyle] = paragraph
            editor.invalidateHeight()
        }
        // Never replace the editor's contents while an input method owns marked text.
        // `text` is usually the very string the editor last handed out, and
        // comparing a string with itself is immediate, so passes caused by
        // anything else (a streaming turn) don't read or compare the draft.
        if !editor.hasMarkedText(), text != context.coordinator.synced {
            editor.string = text
            editor.invalidateHeight()
            context.coordinator.synced = text
            editor.undoManager?.removeAllActions()
        }
        editor.setAccessibilityLabel(label)
        if focused, editor.window?.firstResponder !== editor {
            DispatchQueue.main.async { [weak editor, weak coordinator = context.coordinator] in
                guard let editor, coordinator?.parent.focused == true else { return }
                editor.window?.makeFirstResponder(editor)
            }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView scroll: NSScrollView, context: Context) -> CGSize? {
        guard let editor = scroll.documentView as? MessageTextView else { return nil }
        let width = max(1, proposal.width ?? 600)
        return CGSize(width: width, height: editor.inputHeight(width: width))
    }

    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: MessageInput
        /// The text the editor and the binding last agreed on.
        var synced = ""
        init(_ parent: MessageInput) { self.parent = parent }
        func textDidChange(_ notification: Notification) {
            guard let editor = notification.object as? NSTextView else { return }
            // A native copy: the editor hands out a bridged NSString, and every
            // comparison SwiftUI and the observers make on a bridged string
            // normalizes it character by character. Native strings compare
            // bytes up to the first difference.
            let text = MessageTextView.nativeString(editor.textStorage?.mutableString ?? NSString())
            synced = text
            parent.text = text
        }
        func textView(_ textView: NSTextView, doCommandBy command: Selector) -> Bool {
            guard command == #selector(NSResponder.insertNewline(_:)), !textView.hasMarkedText() else { return false }
            let modifiers = NSApp.currentEvent?.modifierFlags ?? []
            if modifiers.contains(.shift) || modifiers.contains(.option) { return false }
            parent.onSubmit()
            return true
        }
    }
}

final class MessageTextView: NSTextView {
    var onFocusChange: ((Bool) -> Void)?

    override func becomeFirstResponder() -> Bool {
        let accepted = super.becomeFirstResponder()
        if accepted { onFocusChange?(true) }
        return accepted
    }

    override func resignFirstResponder() -> Bool {
        let accepted = super.resignFirstResponder()
        if accepted { onFocusChange?(false) }
        return accepted
    }

    /// Changes with each edit of the text and each change of font or
    /// spacing; keys the height cache.
    private var generation = 0
    private var cached: (width: CGFloat, generation: Int, height: CGFloat)?

    func invalidateHeight() { generation += 1 }

    /// A native Swift copy of `string`, made in bulk: copying the UTF-16 units
    /// out and decoding them is many times faster than walking a bridged string.
    static func nativeString(_ string: NSString) -> String {
        let length = string.length
        guard length > 0 else { return "" }
        return withUnsafeTemporaryAllocation(of: unichar.self, capacity: length) { buffer in
            string.getCharacters(buffer.baseAddress!, range: NSRange(location: 0, length: length))
            return String(decoding: buffer, as: UTF16.self)
        }
    }

    override func didChangeText() {
        // Typing, pasting, undo and marked text all pass through here.
        invalidateHeight()
        super.didChangeText()
    }

    /// Drafts up to this many characters may be measured at a width other than
    /// the editor's own; longer ones fill twelve lines at any usable width.
    static let scratchLimit = 4_096

    /// The box height for `width`: the text's height, from one line up to
    /// twelve. Lays out at most the first twelve lines and never changes the
    /// editor's container, so SwiftUI probing other widths re-wraps nothing.
    func inputHeight(width: CGFloat) -> CGFloat {
        guard let font else { return 20 }
        if let c = cached, c.generation == generation, abs(c.width - width) < 0.5 { return c.height }
        let spacing = defaultParagraphStyle?.lineSpacing ?? 0
        let line = ceil((layoutManager ?? NSLayoutManager()).defaultLineHeight(for: font) + spacing)
        let maximum = line * 12
        let used: CGFloat
        if let layout = layoutManager, let container = textContainer, let storage = textStorage,
           abs(container.size.width - width) < 0.5 || storage.length > Self.scratchLimit {
            used = Self.height(layout: layout, container: container, storage: storage, width: width, maximum: maximum)
        } else {
            // A short draft at another width: measure a copy.
            let storage = NSTextStorage(attributedString: textStorage ?? NSTextStorage())
            let layout = NSLayoutManager()
            let container = NSTextContainer(size: NSSize(width: width, height: .greatestFiniteMagnitude))
            container.lineFragmentPadding = textContainer?.lineFragmentPadding ?? 0
            layout.addTextContainer(container)
            storage.addLayoutManager(layout)
            used = Self.height(layout: layout, container: container, storage: storage, width: width, maximum: maximum)
        }
        let height = min(maximum, max(line, ceil(used)))
        cached = (width, generation, height)
        return height
    }

    /// The laid-out height of the text, or `maximum` as soon as the text
    /// is known to go past it.
    private static func height(layout: NSLayoutManager, container: NSTextContainer, storage: NSTextStorage,
                               width: CGFloat, maximum: CGFloat) -> CGFloat {
        let glyphs = layout.glyphRange(forBoundingRect: NSRect(x: 0, y: 0, width: max(width, 1), height: maximum + 1),
                                       in: container)
        let chars = layout.characterRange(forGlyphRange: glyphs, actualGlyphRange: nil)
        if NSMaxRange(chars) < storage.length { return maximum }
        // All of it fits in twelve lines, so laying all of it out is cheap.
        layout.ensureLayout(for: container)
        return max(layout.usedRect(for: container).maxY, layout.extraLineFragmentRect.maxY)
    }
}

/// Keeps the caret in view when the box grows taller around it.
final class MessageScrollView: NSScrollView {
    override func setFrameSize(_ newSize: NSSize) {
        let grew = newSize.height > frame.height + 0.5
        super.setFrameSize(newSize)
        guard grew, let editor = documentView as? NSTextView, editor.window?.firstResponder === editor else { return }
        DispatchQueue.main.async { [weak editor] in
            guard let editor else { return }
            editor.scrollRangeToVisible(editor.selectedRange())
        }
    }
}
#endif
