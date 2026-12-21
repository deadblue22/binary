import XCTest
@testable import BinaryShared

final class ComposerDraftsTests: XCTestCase {
    @MainActor
    func testPendingStartKeepsEditsAndOnlyOpensItsOwnSession() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let drafts = ComposerDrafts(fileURL: directory.appendingPathComponent("drafts.json"))
        let nav = Navigation()
        let server = UUID()
        let target = StartTarget(server: server, folder: "/test")
        let file = PendingImage(data: Data(), mediaType: "text/plain", thumbnail: nil, name: "test.txt")
        let image = PendingImage(data: Data(), mediaType: "image/png", thumbnail: PlatformImage())
        nav.newSession()
        let start = SessionStart(draft: try XCTUnwrap(nav.draft), target: target, config: StartConfig(),
                                 group: "", parent: nil, text: "first", images: [file])
        start.next.replace(with: "follow-up")
        start.nextImages = [image]
        nav.created(start, id: "first", drafts: drafts)
        let ref = SessionRef(server: server, session: "first")
        XCTAssertEqual(nav.selection, ref)
        let message = try XCTUnwrap(nav.takeFirstMessage(for: ref))
        XCTAssertEqual(message.text, "📎 test.txt\n\nfirst")
        XCTAssertTrue(message.sent)
        XCTAssertNil(nav.takeFirstMessage(for: ref))
        XCTAssertEqual(drafts.text(for: ref), "follow-up")
        XCTAssertEqual(drafts.images(for: ref), [image])

        // Back, then a fresh draft with the same settings, before a slow reply.
        nav.draft = nil
        nav.newSession()
        drafts.newSessionText = "separate"
        nav.created(start, id: "background", drafts: drafts)
        XCTAssertNil(nav.selection)
        XCTAssertEqual(drafts.newSessionText, "separate")
        XCTAssertEqual(drafts.text(for: SessionRef(server: server, session: "background")), "follow-up")

        // A failed request recovers both the original input and the later edits.
        start.restore(in: drafts)
        XCTAssertEqual(drafts.newSessionText, "first\nfollow-up")
        XCTAssertEqual(drafts.newSessionImages, [file, image])
    }

    @MainActor
    func testNewSessionDraftSurvivesReopeningAndStaysSeparateFromSessions() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("drafts.json")
        let drafts = ComposerDrafts(fileURL: file)
        let ref = SessionRef(server: UUID(), session: "existing")
        drafts.setText("Existing draft", for: ref)
        drafts.newSessionText = "\n  未发送内容\n"
        let image = PendingImage(data: Data(), mediaType: "image/png", thumbnail: PlatformImage())
        drafts.newSessionImages = [image]
        XCTAssertEqual(drafts.newSessionImages, [image])
        drafts.save()

        let reopened = ComposerDrafts(fileURL: file)
        XCTAssertEqual(reopened.newSessionText, "\n  未发送内容\n")
        XCTAssertEqual(reopened.text(for: ref), "Existing draft")
        XCTAssertTrue(reopened.newSessionImages.isEmpty)
        reopened.newSessionText = "\n "
        XCTAssertEqual(reopened.newSessionText, "\n ")
        reopened.newSessionText = ""
        reopened.save()
        XCTAssertEqual(ComposerDrafts(fileURL: file).newSessionText, "")
        XCTAssertEqual(ComposerDrafts(fileURL: file).text(for: ref), "Existing draft")
    }
}
