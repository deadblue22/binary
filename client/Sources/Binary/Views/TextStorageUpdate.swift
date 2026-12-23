#if os(iOS)
import UIKit
#else
import AppKit
#endif

extension NSTextStorage {
    /// Makes the storage show `text`, replacing only the part that changed
    /// and restyling the rest where its attributes differ. A streaming
    /// message grows at its end many times a second: replacing all of it laid
    /// the whole message out again each time, and dropped a selection in it.
    func update(to text: NSAttributedString) {
        let old = string as NSString
        let new = text.string as NSString
        let shared = min(old.length, new.length)
        var same = 0
        while same < shared, old.character(at: same) == new.character(at: same) { same += 1 }
        // Not between the halves of a surrogate pair.
        if same > 0, same < shared, UTF16.isLeadSurrogate(new.character(at: same - 1)) { same -= 1 }
        beginEditing()
        if same < old.length || same < new.length {
            replaceCharacters(in: NSRange(location: same, length: old.length - same),
                              with: text.attributedSubstring(from: NSRange(location: same, length: new.length - same)))
        }
        text.enumerateAttributes(in: NSRange(location: 0, length: same)) { attrs, range, _ in
            var effective = NSRange()
            let current = attributes(at: range.location, longestEffectiveRange: &effective, in: range)
            if NSEqualRanges(effective, range), (current as NSDictionary).isEqual(to: attrs) { return }
            setAttributes(attrs, range: range)
        }
        endEditing()
    }
}
