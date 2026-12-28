import SwiftUI

struct TurnList: View {
    let controller: SessionController
    @Environment(Navigation.self) private var nav
    @Environment(\.dismiss) private var dismiss
    @Environment(\.theme) private var theme
    @State private var bookmarks: Set<String>
    @State private var savedOnly = false

    private static func key(_ ref: SessionRef) -> String {
        "turns.bookmarks.\(ref.server.uuidString).\(ref.session)"
    }

    init(controller: SessionController) {
        self.controller = controller
        _bookmarks = State(initialValue: Set(UserDefaults.standard.stringArray(forKey: Self.key(controller.ref)) ?? []))
    }

    var body: some View {
        let turns = ConversationTurn.collect(controller.items)
        let shown = savedOnly ? turns.filter { bookmarks.contains($0.id) } : turns
        NavigationStack {
            List {
                ForEach(shown.reversed()) { turn in
                    HStack(alignment: .top, spacing: 6) {
                        Button {
                            dismiss()
                            nav.open(controller.ref, at: turn.id)
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(turn.prompt).font(theme.font(.callout).weight(.semibold)).lineLimit(2)
                                if !turn.answer.isEmpty {
                                    Text(turn.answer).font(theme.font(.caption)).foregroundStyle(theme.c.textMuted).lineLimit(2)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .multilineTextAlignment(.leading)
                            .contentShape(Rectangle())
                        }
                        let saved = bookmarks.contains(turn.id)
                        Button {
                            if saved { bookmarks.remove(turn.id) } else { bookmarks.insert(turn.id) }
                            UserDefaults.standard.set(Array(bookmarks), forKey: Self.key(controller.ref))
                        } label: {
                            Image(systemName: saved ? "bookmark.fill" : "bookmark")
                                .foregroundStyle(saved ? theme.c.focus : theme.c.textMuted)
                                .frame(width: 44, height: 44).contentShape(Rectangle())
                        }
                        .accessibilityLabel(saved ? tr("Remove bookmark") : tr("Bookmark"))
                    }
                    .buttonStyle(.plain)
                }
                if shown.isEmpty { Text(tr("No matches")).foregroundStyle(theme.c.textMuted) }
                if controller.hasMore {
                    Button(tr("Load earlier messages")) { Task { await controller.loadOlder() } }
                        .disabled(controller.loadingOlder)
                }
            }
            .listStyle(.plain)
            .listRowBackground(theme.c.background)
            .scrollContentBackground(.hidden)
            .background(theme.c.background)
            .foregroundStyle(theme.c.text)
            .navigationTitle(tr("Conversation turns"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { savedOnly.toggle() } label: {
                        Label(tr("Bookmarks"), systemImage: savedOnly ? "bookmark.fill" : "bookmark")
                    }
                }
                ToolbarItem(placement: .confirmationAction) { Button(tr("Done")) { dismiss() } }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}
