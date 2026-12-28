import XCTest
@testable import BinaryShared

final class MobileParityTests: XCTestCase {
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
