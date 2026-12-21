import Foundation
import Observation

/// A file a message links to, opened in Binary instead of handed to the system
/// (relative paths mean nothing to Finder, and the file may be on another machine).
struct FilePreviewRequest: Identifiable, Equatable {
    let server: UUID
    let session: String
    /// As written in the message: absolute, ~/…, or relative to the session's folder.
    let path: String
    var id: String { "\(server.uuidString)|\(session)|\(path)" }
}

/// A background task whose output is open.
struct TaskOutputRequest: Identifiable {
    var session: SessionRef
    var task: String
    var title: String
    var id: String { task }
}

struct NewSessionDraft: Equatable {
    var serial: Int
    var parent: SessionRef?
    var group: String?
    var template: SessionRef?
    /// A project's +: start in this folder on `template`'s server instead.
    var folder: String?
}

/// One create request owns its first message and any edits made while waiting
/// for a session id. Opening another new session uses a separate draft.
@MainActor
@Observable
final class SessionStart {
    let draft: NewSessionDraft
    let target: StartTarget
    let config: StartConfig
    let group: String
    let parent: SessionRef?
    let text: String
    let images: [PendingImage]
    let message: OutgoingMessage
    let next = ComposerBuffer()
    var nextImages: [PendingImage] = []

    init(draft: NewSessionDraft, target: StartTarget, config: StartConfig, group: String,
         parent: SessionRef?, text: String, images: [PendingImage]) {
        self.draft = draft
        self.target = target
        self.config = config
        self.group = group
        self.parent = parent
        self.text = text
        self.images = images
        message = OutgoingMessage(text: text, images: images.compactMap(\.thumbnail), fileNames: images.compactMap(\.name))
    }

    func restore(in drafts: ComposerDrafts) {
        drafts.newSessionText = [text, next.text].filter { !$0.isEmpty }.joined(separator: "\n")
        drafts.newSessionImages = images + nextImages
    }
}

struct TranscriptJump: Equatable {
    var ref: SessionRef
    /// The entry to show (rows of one entry share it as their id or id prefix).
    var uuid: String
    var serial: Int
}

@MainActor
@Observable
final class Navigation {
    var selection: SessionRef?
    /// A new session being set up in the detail column; it becomes a real
    /// session when its first message is sent.
    var draft: NewSessionDraft?
    @ObservationIgnored private var draftSerial = 0
    @ObservationIgnored private var firstMessage: (SessionRef, OutgoingMessage)?
    @ObservationIgnored var failedStarts: [(SessionStart, String)] = []

    func created(_ start: SessionStart, id: String, drafts: ComposerDrafts) {
        let ref = SessionRef(server: start.target.server, session: id)
        if !start.next.isEmpty { drafts.setText(start.next.text, for: ref) }
        if !start.nextImages.isEmpty { drafts.setImages(start.nextImages, for: ref) }
        guard draft == start.draft, selection == nil else { return }
        var message = start.message
        message.sent = true
        firstMessage = (ref, message)
        selection = ref
    }

    func takeFirstMessage(for ref: SessionRef) -> OutgoingMessage? {
        defer { firstMessage = nil }
        return firstMessage?.0 == ref ? firstMessage?.1 : nil
    }

    /// A file a message links to, shown in the preview sheet.
    var filePreview: FilePreviewRequest?
    var taskOutput: TaskOutputRequest?
    /// iOS: the open session's info sheet (the macOS info panel is a column).
    var showingInfo = false

    /// Opens a blank session: in `group`, starting from `template`'s folder
    /// (a group's +) or from `folder` on its server (a project's +), or as a
    /// child of `parent`.
    func newSession(parent: SessionRef? = nil, group: String? = nil, template: SessionRef? = nil, folder: String? = nil) {
        draftSerial += 1
        draft = NewSessionDraft(serial: draftSerial, parent: parent?.sessionOnly, group: group, template: template, folder: folder)
        selection = nil
    }

    func newChildSession(of parent: SessionRef) { newSession(parent: parent) }
    /// Sidebar rows in display order, kept current by the sidebar. Not
    /// observed: nothing draws from it.
    @ObservationIgnored var visibleOrder: [SessionRef] = []
    /// A transcript row to scroll to, picked from a search match; the
    /// session's transcript takes it once it shows that session.
    var jump: TranscriptJump?

    /// Opens a session at one of its messages.
    func open(_ ref: SessionRef, at uuid: String) {
        jump = TranscriptJump(ref: ref, uuid: uuid, serial: (jump?.serial ?? 0) + 1)
        selection = ref
    }
    /// Set by the sidebar; scrolls a row into view without a state change
    /// (a state round-trip here cost a second full sidebar update per click).
    @ObservationIgnored var scrollHandler: ((SessionRef) -> Void)?

    func scroll(to ref: SessionRef) { scrollHandler?(ref) }
    /// A selection made on a sidebar row (a click, an arrow key): the row is
    /// in view already, so the sidebar doesn't look for it and scroll to it.
    @ObservationIgnored var pickedInSidebar: SessionRef?

    /// Selects a row the sidebar shows.
    func pick(_ ref: SessionRef) {
        if ref != selection { pickedInSidebar = ref }
        selection = ref
    }

    /// ⌘[ / ⌘]: bumped for the open session's composer to act on (nothing
    /// happens while no message box is shown).
    struct EffortStep: Equatable {
        var delta = 0
        var serial = 0
    }
    var effortStep = EffortStep()

    func stepEffort(_ d: Int) {
        effortStep = EffortStep(delta: d, serial: effortStep.serial + 1)
    }

    /// ⌘↑ / ⌘↓: same idea for the model.
    var modelStep = EffortStep()

    func stepModel(_ d: Int) {
        modelStep = EffortStep(delta: d, serial: modelStep.serial + 1)
    }

    /// Moves the selection up or down the sidebar.
    func step(_ d: Int) {
        guard !visibleOrder.isEmpty else { return }
        let i = selection.flatMap { visibleOrder.firstIndex(of: $0) } ?? (d > 0 ? -1 : visibleOrder.count)
        let next = visibleOrder[max(0, min(visibleOrder.count - 1, i + d))]
        pick(next)
        scroll(to: next)
    }
}
