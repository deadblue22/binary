import Foundation

/// Web addresses written out in text, as links.
enum BareLinks {
    /// Full-width punctuation ends an address: Chinese text runs on from one
    /// without a space ("见https://a.example/x。"), and Foundation's Markdown
    /// parser took the rest of the sentence into the link.
    static let stops = Set("。，、；：！？（）【】「」『』《》〈〉“”‘’…—")

    private static let start = try! NSRegularExpression(
        pattern: #"(?<![A-Za-z0-9_@])(?:https?://|www\.)[^\s<>"`"# + String(stops) + "]+", options: .caseInsensitive)

    /// The addresses in `text`, each with where it is.
    static func find(in text: String) -> [(range: Range<String.Index>, url: URL)] {
        guard text.contains("://") || text.localizedCaseInsensitiveContains("www.") else { return [] }
        let all = NSRange(text.startIndex..., in: text)
        return start.matches(in: text, range: all).compactMap { m in
            guard let found = Range(m.range, in: text) else { return nil }
            var s = text[found]
            // Punctuation of the sentence around it, and a bracket it sits in.
            while let last = s.last {
                if ".,;:!?'\"*_~".contains(last) { s.removeLast() }
                else if last == ")", s.filter({ $0 == ")" }).count > s.filter({ $0 == "(" }).count { s.removeLast() }
                else if last == "]", s.filter({ $0 == "]" }).count > s.filter({ $0 == "[" }).count { s.removeLast() }
                else { break }
            }
            guard let url = url(String(s)) else { return nil }
            return (s.startIndex..<s.endIndex, url)
        }
    }

    /// The address as a link; nil for a scheme or a `www.` with nothing after it.
    static func url(_ address: String) -> URL? {
        let lower = address.lowercased()
        let full = lower.hasPrefix("www.") ? "https://" + address : address
        guard let rest = full.range(of: "://").map({ full[$0.upperBound...] }), rest.contains(where: { $0.isLetter || $0.isNumber }) else { return nil }
        if let u = URL(string: full), u.host != nil { return u }
        return full.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed.union(.init(charactersIn: "#%"))).flatMap(URL.init(string:))
    }

    /// Plain text with its addresses made links. With `cutOff`, the text was
    /// cut short: an address at its very end may be missing its rest, and stays text.
    static func linked(_ text: String, cutOff: Bool = false) -> AttributedString {
        var out = AttributedString(text)
        for (range, url) in find(in: text) {
            if cutOff, range.upperBound == text.endIndex { continue }
            guard let r = Range(range, in: out) else { continue }
            out[r].link = url
        }
        return out
    }

    /// Ends the links Foundation's Markdown parser made of written-out
    /// addresses where `find` would: before full-width punctuation.
    static func trim(_ text: inout AttributedString) {
        var edits: [(Range<AttributedString.Index>, URL?)] = []
        for run in text.runs {
            guard let link = run.link else { continue }
            let shown = String(text[run.range].characters)
            guard shown.contains(where: stops.contains) else { continue }
            let lower = shown.lowercased()
            guard lower.hasPrefix("http://") || lower.hasPrefix("https://") || lower.hasPrefix("www.") else { continue }
            // A written-out address, not a link whose label happens to be one.
            let target = link.absoluteString.removingPercentEncoding ?? link.absoluteString
            guard target == shown || target == "http://" + shown || target == "https://" + shown else { continue }
            guard let cut = shown.firstIndex(where: stops.contains) else { continue }
            let kept = shown.distance(from: shown.startIndex, to: cut)
            let middle = text.characters.index(run.range.lowerBound, offsetBy: kept)
            edits.append((run.range.lowerBound..<middle, url(String(shown[..<cut]))))
            edits.append((middle..<run.range.upperBound, nil))
        }
        for (range, url) in edits { text[range].link = url }
    }
}
