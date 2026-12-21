import SwiftUI

/// Paint the marker in the vertical TextField's native text view. Changing
/// rendering attributes leaves the Markdown, typing attributes and IME intact.
struct ComposerListMarkers: UIViewRepresentable {
    let buffer: ComposerBuffer
    let color: Color

    func makeUIView(context: Context) -> Anchor { Anchor() }

    func updateUIView(_ view: Anchor, context: Context) {
        view.color = UIColor(color)
        buffer.applyListEdit = { [weak view, weak buffer] typed, corrected in
            // TextField can ignore a correction made during its own binding
            // write. Apply only the changed suffix after the native edit.
            DispatchQueue.main.async {
                guard let field = view?.editor, field.text == typed, buffer?.text == corrected,
                      field.markedTextRange == nil, field.isFirstResponder else { return }
                let offset = min(typed.utf16.count, corrected.utf16.count)
                guard let start = field.position(from: field.beginningOfDocument, offset: offset),
                      let suffix = field.textRange(from: start, to: field.endOfDocument) else { return }
                field.replace(suffix, withText: (corrected as NSString).substring(from: offset))
            }
        }
    }

    final class Anchor: UIView {
        weak var editor: UITextView?
        var color = UIColor.systemBlue {
            didSet { if color != oldValue { refresh() } }
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            guard editor == nil, let window, !bounds.isEmpty else { return }
            // Find only the editor directly over this background, without
            // depending on the names or depth of SwiftUI's container views.
            let point = convert(CGPoint(x: bounds.midX, y: bounds.midY), to: window)
            var hit = window.hitTest(point, with: nil)
            while let view = hit, !(view is UITextView) { hit = view.superview }
            guard let field = hit as? UITextView, field.isEditable, let layout = field.textLayoutManager else { return }
            editor = field
            let original = layout.renderingAttributesValidator
            layout.renderingAttributesValidator = { [weak self] manager, fragment in
                // Deleting the separator turns a highlighted marker back into plain text.
                manager.removeRenderingAttribute(.foregroundColor, for: fragment.rangeInElement)
                original?(manager, fragment)
                guard let self, let document = manager.textContentManager,
                      let paragraph = fragment.textElement as? NSTextParagraph,
                      let location = paragraph.elementRange?.location,
                      let text = (document as? NSTextContentStorage)?.textStorage?.string else { return }
                let origin = document.offset(from: document.documentRange.location, to: location)
                guard origin >= 0, origin < text.utf16.count else { return }
                let line = String.Index(utf16Offset: origin, in: text)
                guard let marker = ComposerBuffer.listItem(in: text, at: line)?.marker,
                      let from = document.location(location, offsetBy: marker.location - origin),
                      let to = document.location(from, offsetBy: marker.length),
                      let range = NSTextRange(location: from, end: to) else { return }
                manager.addRenderingAttribute(.foregroundColor, value: self.color, for: range)
            }
            refresh()
        }

        private func refresh() {
            guard let layout = editor?.textLayoutManager, let document = layout.textContentManager else { return }
            layout.invalidateRenderingAttributes(for: document.documentRange)
            layout.invalidateLayout(for: document.documentRange)
        }
    }
}
