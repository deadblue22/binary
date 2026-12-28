import Foundation

/// A prompt and the last nonempty answer before the next prompt.
struct ConversationTurn: Identifiable {
    let id: String
    let prompt: String
    var answer: String = ""

    static func collect(_ items: [TranscriptItem]) -> [ConversationTurn] {
        var turns: [ConversationTurn] = []
        for item in items {
            switch item.kind {
            case .user(let text, let images):
                let prompt = String(text.prefix(220)).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !prompt.isEmpty || !images.isEmpty else { continue }
                turns.append(Self(id: item.id, prompt: prompt.isEmpty ? tr("Image") : prompt))
            case .assistant(let text) where !turns.isEmpty:
                let answer = String(text.prefix(320)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !answer.isEmpty { turns[turns.count - 1].answer = answer }
            default: break
            }
        }
        return turns
    }
}
