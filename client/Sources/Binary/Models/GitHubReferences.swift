import Foundation

/// GitHub shares one number sequence between issues and pull requests in a repository.
struct GitHubReference: Codable, Sendable, Identifiable, Equatable {
    let repository: String
    let number: String
    let kind: String?

    var id: String { repository.lowercased() + "#" + number }
    var label: String { [kind, "#" + number].compactMap { $0 }.joined(separator: " ") }
    var url: URL {
        URL(string: "https://github.com")!
            .appendingPathComponent(repository)
            .appendingPathComponent(kind == "PR" ? "pull" : "issues")
            .appendingPathComponent(number)
    }
}

struct GitHubReferences: Codable, Sendable {
    private var byID: [String: GitHubReference] = [:]
    private var order: [String] = []

    var values: [GitHubReference] { order.compactMap { byID[$0] } }

    init() {}

    init(from decoder: Decoder) throws {
        for reference in try [GitHubReference](from: decoder) { add(reference) }
    }

    func encode(to encoder: Encoder) throws {
        try values.encode(to: encoder)
    }

    mutating func merge(_ other: GitHubReferences) {
        for reference in other.values { add(reference) }
    }

    private mutating func add(_ reference: GitHubReference) {
        if let existing = byID[reference.id] {
            guard existing.kind == nil, reference.kind != nil else { return }
        } else {
            order.append(reference.id)
        }
        byID[reference.id] = reference
    }

    // Consume a Markdown link's label along with its destination so [PR #12](…/pull/12)
    // contributes only the qualified reference. Stop before fragments and subpages.
    private static let link = #"(?:(?:\[[^\[\]\n]*\]\()?(?<![a-z0-9./@_-])(?:https?://)?github\.com/([a-z0-9-]+/[a-z0-9_.-]+)/(issues|pull)/([1-9][0-9]*)(?![a-z0-9_]))"#
    private static let short = #"(?<![a-z0-9_./#-])(?:(pull[ \t]+request|pr|issue)[ \t]*)?([a-z0-9-]+/[a-z0-9_.-]+)#([1-9][0-9]*)(?![a-z0-9_])"#
    private static let links = try! NSRegularExpression(pattern: link, options: .caseInsensitive)
    private static let mentions = try! NSRegularExpression(pattern: link + "|" + short, options: .caseInsensitive)

    private mutating func scan(_ text: String, linksOnly: Bool) {
        if linksOnly && !text.localizedCaseInsensitiveContains("github.com/") { return }
        let source = text as NSString
        let pattern = linksOnly ? Self.links : Self.mentions
        for match in pattern.matches(in: text, range: NSRange(location: 0, length: source.length)) {
            func group(_ index: Int) -> String? {
                let range = match.range(at: index)
                return range.location == NSNotFound ? nil : source.substring(with: range)
            }
            if let repo = group(1), let number = group(3) {
                add(GitHubReference(repository: repo, number: number, kind: group(2)?.lowercased() == "pull" ? "PR" : "Issue"))
            } else if let repo = group(5), let number = group(6) {
                let kind = group(4).map { $0.lowercased() == "issue" ? "Issue" : "PR" }
                add(GitHubReference(repository: repo, number: number, kind: kind))
            }
        }
    }

    private mutating func scanToolInput(_ value: JSONValue) {
        switch value {
        case .string(let text): scan(text, linksOnly: true)
        case .object(let fields):
            for field in fields.sorted(by: { $0.key < $1.key }) { scanToolInput(field.value) }
        case .array(let array):
            for item in array { scanToolInput(item) }
        default: break
        }
    }

    mutating func append(_ entries: some Sequence<Entry>) {
        for entry in entries where entry.kind == "user" || entry.kind == "assistant" {
            for block in entry.blocks ?? [] {
                switch block.type {
                case "text", "tool_result": scan(block.text ?? "", linksOnly: block.type == "tool_result")
                case "tool_use": if let input = block.input { scanToolInput(input) }
                default: break
                }
            }
        }
    }
}

/// References preceding a saved transcript window. A cursor means the earlier prefix is still unscanned.
struct GitHubReferenceHistory: Codable, Sendable {
    var before: String?
    var references = GitHubReferences()

    func scan(generation: String, pageBefore: (String) async throws -> EntriesPage,
              didRead: (Self) -> Void) async throws {
        var history = self
        while let cursor = history.before {
            try Task.checkCancellation()
            let page = try await pageBefore(cursor)
            try Task.checkCancellation()
            guard page.gen == nil || page.gen == generation else { throw CancellationError() }
            history.references.append(page.entries)
            let next = page.entries.first?.uuid
            history.before = page.hasMore == true && next != cursor ? next : nil
            didRead(history)
        }
    }
}

extension GitHubReference {
    static let previewCount = 5

    /// Rank the whole list so expanding preserves the preview.
    static func visible(_ rows: [Self], expanded: Bool, details: (Self) -> GitHubIssueDetails?) -> [Self] {
        let ranked = rows.map { ($0, details($0)) }.sorted { lhs, rhs in
            let a = lhs.1?.status.rawValue ?? Int.max, b = rhs.1?.status.rawValue ?? Int.max
            if a != b { return a < b }
            let left = lhs.1?.updatedAt ?? .distantPast, right = rhs.1?.updatedAt ?? .distantPast
            if left != right { return left > right }
            let x = lhs.0.repository.lowercased(), y = rhs.0.repository.lowercased()
            if x != y { return x < y }
            return (Int(lhs.0.number) ?? 0) > (Int(rhs.0.number) ?? 0)
        }
        return ranked.prefix(expanded ? ranked.count : previewCount).map { $0.0 }
    }
}
