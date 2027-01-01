import XCTest
@testable import BinaryShared

@MainActor
final class SessionStreamsTests: XCTestCase {
    // Feed the wire events directly, without opening a real connection.
    private func connection() -> ServerConnection {
        ServerConnection(config: ServerConfig(name: "Test", url: "", token: ""))
    }

    private func session(_ id: String, _ state: String = "running", age: Int = 0) -> SessionSummary {
        SessionSummary(id: id, title: id, cwd: "", project: "", createdAt: .distantPast,
                       updatedAt: Date(timeIntervalSince1970: Double(100 - age)),
                       state: state, live: true, permissionMode: "default", pending: 0, messages: 1, managed: true)
    }

    private func json<T: Encodable>(_ value: T) throws -> String {
        String(decoding: try WireDate.encoder().encode(value), as: UTF8.self)
    }

    func testFollowsOnlyLiveTurnsQueuesAndNonAmbientTasks() async {
        for state in ["starting", "running", "waiting"] {
            XCTAssertTrue(session("busy", state).needsLiveTranscript)
        }
        var s = session("idle", "idle")
        XCTAssertFalse(s.needsLiveTranscript)
        s.tasks = [BackgroundTask(id: "a", type: "shell", description: "watch", ambient: true)]
        XCTAssertFalse(s.needsLiveTranscript)
        s.tasks?[0].ambient = nil
        XCTAssertTrue(s.needsLiveTranscript)
        s.tasks = []
        s.queued = [QueuedMessage(id: "queued")]
        XCTAssertTrue(s.needsLiveTranscript)
        s.live = false
        XCTAssertFalse(s.needsLiveTranscript)
        s.live = true
        s.requiresHandoff = true
        XCTAssertFalse(s.needsLiveTranscript)
    }

    func testListEventsFillAndReclaimSlotsWithoutChurningOrDuplicatingTheOpenStream() async throws {
        let conn = connection()
        defer { conn.stop() }
        let sessions = (0..<10).map { session("s\($0)", age: $0) }
        let pool = conn.streams
        conn.handle(Data(#"{"type":"sessions","sessions":\#(try json(Array(sessions.reversed())))}"#.utf8))
        let initial = pool.background
        XCTAssertEqual(initial.map(\.id), sessions.prefix(8).map(\.id))
        let first = try XCTUnwrap(initial.first)
        var newest = sessions[9]
        newest.updatedAt = Date()
        conn.handle(Data(#"{"type":"session","session":\#(try json(newest))}"#.utf8))
        XCTAssertTrue(initial.elementsEqual(pool.background, by: { $0 === $1 }))

        let open = pool.open(first.id)
        XCTAssertTrue(open === first)
        XCTAssertTrue(open === pool.open(first.id))
        XCTAssertEqual(pool.background.map(\.id), sessions[1...8].map(\.id))
        conn.handle(Data(#"{"type":"session","session":\#(try json(session("s1", "idle")))}"#.utf8))
        XCTAssertEqual(pool.background.map(\.id), sessions[2...9].map(\.id))
        pool.close(open)
        XCTAssertEqual(pool.background.count, 8)
        XCTAssertTrue(pool.background.contains { $0 === open })
        let idle = pool.open("closed")
        pool.close(idle)
        XCTAssertFalse(pool.background.contains { $0 === idle })
        conn.handle(Data(#"{"type":"removed","id":"s0"}"#.utf8))
        XCTAssertFalse(pool.background.contains { $0 === open })
        conn.handle(Data(#"{"type":"sessions","sessions":[]}"#.utf8))
        XCTAssertTrue(pool.background.isEmpty)
    }

    func testIdleGraceIsCancelledByReactivationAndHandoffStopsImmediately() async throws {
        let conn = connection()
        let pool = SessionStreams(conn: conn, grace: .zero)
        defer { pool.stop() }
        var s = session("one")
        conn.replaceSessions([s])
        pool.replace(conn.sessions)
        let active = try XCTUnwrap(pool.background.first)
        pool.update(session("one", "idle"))
        let cancelled = try XCTUnwrap(pool.expiry[s.id])
        pool.update(s)
        await cancelled.value
        XCTAssertTrue(cancelled.isCancelled)
        XCTAssertTrue(pool.background.first === active)
        pool.update(session("one", "idle"))
        XCTAssertTrue(pool.background.first === active)
        let elapsed = try XCTUnwrap(pool.expiry[s.id])
        await elapsed.value
        XCTAssertTrue(pool.background.isEmpty)
        pool.update(s)
        XCTAssertEqual(pool.background.count, 1)
        s.requiresHandoff = true
        pool.update(s)
        XCTAssertTrue(pool.background.isEmpty)
    }

    func testUnopenedConversationKeepsEntriesPartialAndApprovalsWithoutReading() async throws {
        let conn = connection()
        defer { conn.stop() }
        var s = session("live")
        s.seenAt = Date(timeIntervalSince1970: 1)
        let summary = try json(s)
        conn.handle(Data(#"{"type":"session","session":\#(summary)}"#.utf8))
        conn.replaceInbox([AgentNotification(at: 1, id: "note", session: s.id, title: "", message: "", priority: nil)])
        let c = try XCTUnwrap(conn.streams.background.first)
        let row = Entry(seq: 1, uuid: "user", kind: "user", blocks: [Block(type: "text", text: "hello")])
        await c.handle(Data(#"{"type":"snapshot","gen":"g","session":\#(summary),"hasMore":false,"entries":[\#(try json(row))],"permissions":[]}"#.utf8))
        await c.handle(Data(#"{"type":"entries","gen":"g","entries":[{"seq":2,"uuid":"reply","kind":"assistant","blocks":[{"type":"text","text":"hi"}]}]}"#.utf8))
        await c.handle(Data(#"{"type":"partial","partial":{"messageId":"p","index":0,"type":"text","text":"working","size":7}}"#.utf8))
        await c.handle(Data(#"{"type":"permission","permission":{"id":"request","toolName":"test","input":{},"createdAt":"2026-01-01T00:00:00Z"}}"#.utf8))
        XCTAssertEqual(LocalCache.shared.memoryTranscript(server: conn.id, session: s.id)?.lastSeq, 2)
        XCTAssertTrue(c.items.isEmpty)
        XCTAssertEqual(conn.sessions[s.id]?.isUnseen, true)
        XCTAssertEqual(conn.unreadBySession, ["live": 1])
        let message = OutgoingMessage(text: "hello", images: [], fileNames: [])
        let open = conn.streams.open(s.id, firstMessage: message)
        XCTAssertTrue(open === c)
        XCTAssertEqual(open.items.map(\.id), ["user", "reply-0"])
        XCTAssertTrue(open.outgoing.isEmpty)
        XCTAssertEqual(open.partial?.text, "working")
        XCTAssertEqual(open.permissions.map(\.id), ["request"])
        conn.streams.close(open)
        await c.handle(Data(#"{"type":"permission_resolved","id":"request"}"#.utf8))
        await c.handle(Data(#"{"type":"partial","partial":null}"#.utf8))
        let reopened = conn.streams.open(s.id)
        XCTAssertTrue(reopened === c)
        XCTAssertNil(reopened.partial)
        XCTAssertTrue(reopened.permissions.isEmpty)
    }

    func testHiddenStreamBoundsHistoryAndKeepsPagination() async throws {
        let conn = connection()
        defer { conn.stop() }
        let s = session("long")
        let summary = try json(s)
        conn.handle(Data(#"{"type":"session","session":\#(summary)}"#.utf8))
        let c = try XCTUnwrap(conn.streams.background.first)
        await c.handle(Data(#"{"type":"snapshot","gen":"g","session":\#(summary),"entries":[],"hasMore":false,"permissions":[]}"#.utf8))
        let entries = (1...(LocalCache.memoryEntries + 3)).map { Entry(seq: Int64($0), uuid: String($0), kind: "assistant") }
        await c.handle(Data(#"{"type":"entries","gen":"g","entries":\#(try json(entries))}"#.utf8))
        XCTAssertEqual(c.entries.count, LocalCache.memoryEntries)
        XCTAssertEqual(c.entries.first?.seq, 4)
        XCTAssertTrue(c.hasMore)
        XCTAssertEqual(conn.streams.open(s.id).entries.last, entries.last)
        conn.stop()
        XCTAssertTrue(conn.streams.background.isEmpty)
    }
}
