import Foundation

enum MDBlock: Hashable {
    case paragraph(String)
    case heading(Int, String)
    case code(lang: String, text: String)
    case list([MDListItem])
    case quote(String)
    case browser(String)
    case table([[String]])
    case rule
}

struct MDListItem: Hashable {
    var indent: Int
    var marker: String
    var text: String
    var checked: Bool?
}

enum MarkdownParser {
    private static func isFence(_ trimmed: String) -> Bool {
        trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~")
    }

    static func parse(_ text: String) -> [MDBlock] {
        let lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var blocks: [MDBlock] = []
        var i = 0
        var para: [String] = []

        func flush() {
            if !para.isEmpty {
                blocks.append(.paragraph(para.joined(separator: "\n")))
                para = []
            }
        }

        while i < lines.count {
            let line = lines[i]
            let t = line.trimmingCharacters(in: .whitespaces)

            // Fenced code
            if isFence(t) {
                flush()
                let fence = String(t.prefix(3))
                let lang = String(t.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                // Strip the list prefix only. Keep whitespace belonging to the code.
                let prefix: String
                if case .list = blocks.last {
                    prefix = String(line.prefix { $0 == " " || $0 == "\t" })
                } else {
                    prefix = ""
                }
                var code: [String] = []
                i += 1
                while i < lines.count, !lines[i].trimmingCharacters(in: .whitespaces).hasPrefix(fence) {
                    let body = lines[i]
                    code.append(!prefix.isEmpty && body.hasPrefix(prefix) ? String(body.dropFirst(prefix.count)) : body)
                    i += 1
                }
                i += 1
                blocks.append(.code(lang: lang, text: code.joined(separator: "\n")))
                continue
            }
            if t.isEmpty {
                flush()
                i += 1
                continue
            }
            // A Codex activity marker occupies its own line outside code fences.
            if t.hasPrefix("::browser-complete{"),
               let match = t.wholeMatch(of: #/::browser-complete\{\s*title\s*=\s*(".*")\s*\}/#),
               let value = try? JSONDecoder().decode(String.self, from: Data(match.1.utf8)),
               !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                flush()
                blocks.append(.browser(value.trimmingCharacters(in: .whitespacesAndNewlines)))
                i += 1
                continue
            }
            if let h = heading(t) {
                flush()
                blocks.append(.heading(h.0, h.1))
                i += 1
                continue
            }
            if isRule(t) {
                flush()
                blocks.append(.rule)
                i += 1
                continue
            }
            if t.hasPrefix(">") {
                flush()
                var q: [String] = []
                while i < lines.count {
                    let l = lines[i].trimmingCharacters(in: .whitespaces)
                    guard l.hasPrefix(">") else { break }
                    q.append(String(l.dropFirst()).trimmingCharacters(in: .whitespaces))
                    i += 1
                }
                blocks.append(.quote(q.joined(separator: "\n")))
                continue
            }
            if t.hasPrefix("|"), i + 1 < lines.count, isTableSeparator(lines[i + 1]) {
                flush()
                var rows: [[String]] = [cells(t)]
                i += 2
                while i < lines.count {
                    let l = lines[i].trimmingCharacters(in: .whitespaces)
                    guard l.hasPrefix("|") else { break }
                    rows.append(cells(l))
                    i += 1
                }
                blocks.append(.table(rows))
                continue
            }
            if listItem(line) != nil {
                flush()
                var items: [MDListItem] = []
                while i < lines.count {
                    if let item = listItem(lines[i]) {
                        items.append(item)
                        i += 1
                    } else {
                        let next = lines[i].trimmingCharacters(in: .whitespaces)
                        // Let the block parser consume the entire fence, including blank lines.
                        guard !next.isEmpty, !isFence(next),
                              lines[i].hasPrefix("  ") || lines[i].hasPrefix("\t") else { break }
                        items[items.count - 1].text += "\n" + next
                        i += 1
                    }
                }
                blocks.append(.list(items))
                continue
            }
            para.append(line)
            i += 1
        }
        flush()
        return blocks
    }

    private static func heading(_ t: String) -> (Int, String)? {
        var level = 0
        for c in t {
            if c == "#" { level += 1 } else { break }
        }
        guard (1...6).contains(level) else { return nil }
        let rest = t.dropFirst(level)
        guard rest.first == " " else { return nil }
        return (level, rest.trimmingCharacters(in: .whitespaces))
    }

    private static func isRule(_ t: String) -> Bool {
        let chars = t.filter { $0 != " " }
        guard chars.count >= 3, let f = chars.first, "-*_".contains(f) else { return false }
        return chars.allSatisfy { $0 == f }
    }

    private static func isTableSeparator(_ line: String) -> Bool {
        let t = line.trimmingCharacters(in: .whitespaces)
        guard t.contains("-") else { return false }
        return t.allSatisfy { "|-: ".contains($0) }
    }

    private static func cells(_ line: String) -> [String] {
        var t = line.trimmingCharacters(in: .whitespaces)
        if t.hasPrefix("|") { t.removeFirst() }
        if t.hasSuffix("|") { t.removeLast() }
        return t.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
    }

    static func listItem(_ line: String) -> MDListItem? {
        let indent = line.prefix { $0 == " " || $0 == "\t" }.count
        let t = line.dropFirst(indent)
        var marker = ""
        var rest: Substring
        if let f = t.first, "-*+".contains(f), t.dropFirst().first == " " {
            marker = "•"
            rest = t.dropFirst(2)
        } else {
            let digits = t.prefix { $0.isNumber }
            guard !digits.isEmpty, digits.count < 4 else { return nil }
            let after = t.dropFirst(digits.count)
            guard let p = after.first, p == "." || p == ")", after.dropFirst().first == " " else { return nil }
            marker = digits + "."
            rest = after.dropFirst(2)
        }
        var checked: Bool?
        if rest.hasPrefix("[ ] ") {
            checked = false
            rest = rest.dropFirst(4)
        } else if rest.hasPrefix("[x] ") || rest.hasPrefix("[X] ") {
            checked = true
            rest = rest.dropFirst(4)
        }
        return MDListItem(indent: indent / 2, marker: marker, text: String(rest), checked: checked)
    }
}
