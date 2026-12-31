import XCTest
@testable import BinaryShared

final class MobileParityTests: XCTestCase {
    @MainActor
    func testSessionNotificationCountsFollowTheInboxOnEachServer() {
        let a = ServerConnection(config: ServerConfig(name: "A", url: "http://localhost", token: "test"))
        let b = ServerConnection(config: ServerConfig(name: "B", url: "http://localhost", token: "test"))
        let notices = ["one", "one", "two"].map {
            AgentNotification(at: 1, id: UUID().uuidString, session: $0, title: "Review", message: "Ready", priority: nil)
        }
        a.replaceInbox(notices)
        b.replaceInbox([notices[0]])
        XCTAssertEqual(a.unreadBySession, ["one": 2, "two": 1])
        a.replaceInbox(Array(notices.dropFirst()))
        XCTAssertEqual(a.unreadBySession, ["one": 1, "two": 1])
        a.replaceInbox([])
        XCTAssertTrue(a.unreadBySession.isEmpty)
        XCTAssertEqual(b.unreadBySession, ["one": 1])
    }

    func testFastRequiresBothServerAndModelSupport() throws {
        let fast = ModelInfo(value: "m", displayName: "M", supportsFastMode: true, isDefault: true)
        var info = ServerInfo(name: "", hostname: "", os: "", arch: "", version: "", claudePath: "",
                              claudeVersion: "", home: "", models: [fast], effortLevels: [], permissionModes: [],
                              defaultPermissionMode: "default")
        XCTAssertFalse(info.supportsFast("m"))
        info.fastMode = true
        XCTAssertTrue(info.supportsFast(nil))
        XCTAssertTrue(info.supportsFast("default"))
        XCTAssertTrue(info.supportsFast("m"))
        XCTAssertFalse(info.supportsFast("custom"))
        XCTAssertFalse(info.scoped(.agy).supportsFast("m"))
        let encoded = try JSONEncoder().encode(SettingsUpdate(fastMode: false))
        XCTAssertEqual(try JSONDecoder().decode([String: Bool].self, from: encoded), ["fastMode": false])
    }

    func testTurnNavigationAndAgentFooter() {
        let hint = "Run /swarm board (default shortcut alt+s) to open the live board."
        let entries = [
            Entry(seq: 1, uuid: "a", kind: "user", blocks: [Block(type: "text", text: hint)]),
            Entry(seq: 2, uuid: "b", kind: "assistant", blocks: [
                Block(type: "text", text: "progress"), Block(type: "thinking", text: "busy"),
                Block(type: "text", text: "done\n\n" + hint), Block(type: "text", text: hint)
            ]),
            Entry(seq: 3, uuid: "c", kind: "user", blocks: [Block(type: "image", image: "k")])
        ]
        let turns = ConversationTurn.collect(TranscriptBuilder.items(from: entries, agy: true))
        XCTAssertEqual(turns.map(\.id), ["a", "c"])
        XCTAssertEqual(turns.first?.prompt, hint)
        XCTAssertEqual(turns.first?.answer, "done")
        XCTAssertEqual(ConversationTurn.collect(TranscriptBuilder.items(from: entries)).first?.answer, hint)
        XCTAssertEqual(TranscriptBuilder.withoutBoardHint("quote " + hint), "quote " + hint)
        XCTAssertEqual(TranscriptBuilder.withoutBoardHint("done\r\n\r\n" + hint), "done")
    }

    @MainActor
    func testArchivedServerFoldsWithStatusFilterButSearchStillShowsMatches() {
        let conn = ServerConnection(config: ServerConfig(name: "A", url: "http://localhost", token: "test"))
        let org = SessionOrganizer(fileURL: nil)
        let ref = SessionRef(server: conn.id, session: "s")
        conn.upsert(SessionSummary(id: ref.session, title: "Saved", cwd: "", project: "", createdAt: Date(), updatedAt: Date(),
                                   state: "idle", live: false, permissionMode: "default", pending: 0, messages: 1, managed: true))
        org.setArchived([ref], true)
        org.filter = .archived
        org.setServerCollapsed(conn.id, true)
        let archived = SidebarBuilder.build(conn, org: org, query: "", activity: [.idle])
        XCTAssertEqual(SidebarBuilder.place(of: ref, sections: [archived], merged: nil)?.area, .server(foldable: true))
        XCTAssertEqual(SidebarBuilder.visibleOrder([archived], org: org), [])
        let search = SidebarBuilder.build(conn, org: org, query: "saved")
        XCTAssertEqual(SidebarBuilder.visibleOrder([search], org: org), [ref])
        XCTAssertTrue(org.isServerCollapsed(conn.id))
        org.setServerCollapsed(conn.id, false)
        XCTAssertEqual(SidebarBuilder.visibleOrder([archived], org: org), [ref])
    }

    @MainActor
    func testPinnedSessionLeavesAVisibleEmptyGroup() {
        let conn = ServerConnection(config: ServerConfig(name: "A", url: "http://localhost", token: "test"))
        let org = SessionOrganizer(fileURL: nil)
        var s = SessionSummary(id: "s", title: "Test", cwd: "", project: "", createdAt: Date(), updatedAt: Date(),
                               state: "idle", live: false, permissionMode: "default", pending: 0, messages: 1, managed: false)
        s.tag = "Pending"
        conn.upsert(s)
        org.setPinned([SessionRef(server: conn.id, session: s.id)], true)
        let section = SidebarBuilder.build(conn, org: org, query: "")
        XCTAssertEqual(section.pinned.count, 1)
        XCTAssertEqual(section.groups.first?.name, "Pending")
        XCTAssertEqual(section.groups.first?.nodes.count, 0)
        XCTAssertEqual(SidebarBuilder.merge([section], org: org)?.groups.first?.name, "Pending")
        XCTAssertTrue(SidebarBuilder.build(conn, org: org, query: "", activity: [.running]).groups.isEmpty)
    }

    @MainActor
    func testOtherAppFilterPersistsAcrossLayoutChangesAndRelaunch() {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("sidebar.json")
        let ref = SessionRef(server: UUID(), session: "active")
        let org = SessionOrganizer(fileURL: file)
        org.hideRunningElsewhere = true
        XCTAssertTrue(SessionOrganizer(fileURL: file).hideRunningElsewhere)
        org.setPinned([ref], true)
        let reopened = SessionOrganizer(fileURL: file)
        XCTAssertTrue(reopened.hideRunningElsewhere)
        XCTAssertFalse(reopened.hideExternalHistory)
        XCTAssertTrue(reopened.isPinned(ref))
        reopened.hideExternalHistory = true
        reopened.hideRunningElsewhere = false
        let final = SessionOrganizer(fileURL: file)
        XCTAssertFalse(final.hideRunningElsewhere)
        XCTAssertTrue(final.hideExternalHistory)
    }

    @MainActor
    func testOtherAppFilterSurvivesIncompatibleSidebarLayout() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appendingPathComponent("sidebar.json")
        let suite = UUID().uuidString
        let preferences = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { preferences.removePersistentDomain(forName: suite) }
        func reopen() -> SessionOrganizer {
            SessionOrganizer(fileURL: file, preferences: preferences)
        }

        // Migrate a pre-existing choice even if the surrounding layout can't load.
        try Data(#"{"hideRunningElsewhere":true,"sort":"unknown"}"#.utf8).write(to: file)
        XCTAssertTrue(reopen().hideRunningElsewhere)
        try FileManager.default.removeItem(at: file)
        XCTAssertTrue(reopen().hideRunningElsewhere)

        // Restoring an old layout must not revert either direction of the toggle.
        reopen().hideRunningElsewhere = false
        try Data(#"{"hideRunningElsewhere":true}"#.utf8).write(to: file)
        XCTAssertFalse(reopen().hideRunningElsewhere)
        reopen().hideRunningElsewhere = true
        try Data(#"{"hideRunningElsewhere":false}"#.utf8).write(to: file)
        XCTAssertTrue(reopen().hideRunningElsewhere)
    }

    func testOtherAppFilterKeepsActionableSessions() {
        var s = SessionSummary(id: "s", title: "Test", cwd: "", project: "", createdAt: Date(), updatedAt: Date(),
                               state: "external", live: false, permissionMode: "default", pending: 0, messages: 1, managed: false)
        XCTAssertTrue(s.fromOtherApp)
        s.pending = 1
        XCTAssertFalse(s.fromOtherApp)
        s.pending = 0
        s.state = "idle"
        XCTAssertFalse(s.fromOtherApp)
        s.agentSource = "External"
        XCTAssertTrue(s.fromOtherApp)
        s.requiresHandoff = true
        XCTAssertFalse(s.fromOtherApp)
    }

    func testSwarmStateAndBoardWarning() throws {
        let worker = SubagentInfo(id: "a", title: "Swarm Worker (ops)", swarmState: "waiting")
        XCTAssertEqual(worker.shortTitle, "ops")
        XCTAssertEqual(worker.swarmLabel, tr("Waiting for messages"))
        var swarm = SwarmStatus(running: 1, waiting: 2, idle: 3, stopped: 4, boardSeq: 6, waitSince: 7)
        XCTAssertNotNil(swarm.warning)
        swarm.waitSince = 6
        XCTAssertNil(swarm.warning)
    }

    func testReferencesWithMissingDetailsUseNumericOrder() {
        let rows = ["7", "20", "101"].map { GitHubReference(repository: "org/repo", number: $0, kind: nil) }
        XCTAssertEqual(GitHubReference.visible(rows, expanded: false) { _ in nil }.map(\.number), ["101", "20", "7"])
    }
}
