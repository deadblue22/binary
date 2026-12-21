import Foundation

struct GitHubIssueDetails: Decodable, Sendable {
    enum Status: Int { case open, draft, merged, closed }
    private enum State: String, Decodable { case open, closed }
    private struct PullRequest: Decodable, Sendable {
        let mergedAt: String?
        enum CodingKeys: String, CodingKey { case mergedAt = "merged_at" }
    }

    struct Author: Decodable, Sendable { let login: String }
    struct Branch: Decodable, Sendable { let ref: String }

    enum CodingKeys: String, CodingKey {
        case title, state, draft, user, body, head, base
        case mergedAt = "merged_at"
        case updatedAt = "updated_at"
        case pullRequest = "pull_request"
    }

    let user: Author?
    let head: Branch?
    let base: Branch?
    let body: String?
    private let mergedAt: String?
    let title: String
    let updatedAt: Date
    private let state: State
    private let draft: Bool?
    private let pullRequest: PullRequest?

    var kind: String { pullRequest != nil || head != nil ? "PR" : "Issue" }
    var status: Status {
        if mergedAt != nil || pullRequest?.mergedAt != nil { return .merged }
        if state == .closed { return .closed }
        if draft == true { return .draft }
        return .open
    }
}

struct GitHubIssueAPI {
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 15
        config.httpMaximumConnectionsPerHost = 4
        return URLSession(configuration: config)
    }()

    private static func details(for ref: GitHubReference, server: APIClient?) async -> GitHubIssueDetails? {
        func read(pull: Bool) async -> GitHubIssueDetails? {
            guard !Task.isCancelled else { return nil }
            if let server, let details: GitHubIssueDetails = try? await server.get("/github/issue", query: [
                "repository": ref.repository, "number": ref.number, "kind": pull ? "PR" : "Issue"
            ]) { return details }
            guard !Task.isCancelled else { return nil }
            let url = URL(string: "https://api.github.com/repos")!
                .appendingPathComponent(ref.repository)
                .appendingPathComponent(pull ? "pulls" : "issues")
                .appendingPathComponent(ref.number)
            var request = URLRequest(url: url)
            request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
            do {
                let (data, response) = try await session.data(for: request)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
                let decoder = JSONDecoder()
                decoder.dateDecodingStrategy = .iso8601
                return try decoder.decode(GitHubIssueDetails.self, from: data)
            } catch { return nil }
        }
        if ref.kind == "PR", let pull = await read(pull: true) { return pull }
        let issue = await read(pull: false)
        // An untyped owner/repo#number can turn out to be a pull request.
        if ref.kind != "PR", issue?.kind == "PR", issue?.user != nil {
            return await read(pull: true) ?? issue
        }
        return issue
    }

    static func load(_ refs: [GitHubReference], server: APIClient?,
                     receive: @MainActor (String, GitHubIssueDetails?) -> Void) async {
        guard !refs.isEmpty else { return }
        await withTaskGroup(of: (String, GitHubIssueDetails?).self) { group in
            var remaining = refs.makeIterator()
            func enqueueNext() {
                if let ref = remaining.next() {
                    group.addTask { (ref.id, await details(for: ref, server: server)) }
                }
            }
            for _ in 0..<min(4, refs.count) { enqueueNext() }
            for await (id, details) in group {
                guard !Task.isCancelled else { return }
                await receive(id, details)
                enqueueNext()
            }
        }
    }
}
