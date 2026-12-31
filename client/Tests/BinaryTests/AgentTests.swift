import XCTest
@testable import BinaryShared

final class AgentTests: XCTestCase {
    func testProjectSettingsStayWithTheirAgentAcrossSaveAndRestore() throws {
        let old = #"{"server":"35A1C06C-8C63-4694-8CAE-9750018D9882","folder":"/repo","model":"opus","permissionMode":"acceptEdits"}"#
        var project = try JSONDecoder().decode(Project.self, from: Data(old.utf8))
        var config = project.startConfig
        XCTAssertEqual(config.provider, .claude)
        config.select(.codex)
        XCTAssertEqual(config.permissionMode, "")
        XCTAssertEqual(config.model, "")
        config.model = "gpt"
        config.permissionMode = "read-only"
        config.effort = "high"
        config.select(.agy)
        XCTAssertEqual(config.effort, "")
        config.model = "gemini"
        config.permissionMode = "plan"
        project.startConfig = config
        let bytes = try JSONEncoder().encode(project)
        let copy = try JSONDecoder().decode(Project.self, from: bytes)
        XCTAssertEqual(copy.model, "opus")
        XCTAssertEqual(copy.permissionMode, "acceptEdits")
        var reopened = copy.startConfig
        XCTAssertEqual(reopened.provider, .agy)
        XCTAssertEqual(reopened.model, "gemini")
        reopened.select(.codex)
        XCTAssertEqual(reopened.effort, "high")
        XCTAssertEqual(reopened.permissionMode, "read-only")
        reopened.select(.claude)
        XCTAssertNil(reopened.agent)
        XCTAssertEqual(reopened.model, "opus")
    }

    func testOnlyAdvertisedAgentsCanStartAndCapabilitiesAreScoped() throws {
        let data = #"{"name":"Mac","hostname":"mac","os":"mac","arch":"arm64","version":"0","claudePath":"claude","claudeVersion":"2","home":"/home","models":[],"effortLevels":["max"],"permissionModes":["default"],"defaultPermissionMode":"default"}"#
        var info = try JSONDecoder().decode(ServerInfo.self, from: Data(data.utf8))
        XCTAssertTrue(info.canStart(.claude))
        XCTAssertFalse(info.canStart(.codex))
        XCTAssertFalse(info.canStart(.agy))
        let models = [ModelInfo(value: "gpt", displayName: "GPT", supportedEffortLevels: ["high"])]
        info.agents = [AgentInfo(id: "codex", status: "ready", models: models, effortLevels: ["low", "high"], permissionModes: ["read-only"], canFork: true)]
        XCTAssertTrue(info.canStart(.codex))
        XCTAssertEqual(info.scoped(.codex).levels("gpt"), ["high"])
        XCTAssertEqual(info.scoped(.codex).permissionModes, ["read-only"])
        XCTAssertEqual(info.scoped(.claude).levels(nil), ["max"])
        XCTAssertEqual(info.scoped(.agy, AgentOptions(effortLevels: ["medium"])).levels(nil), ["medium"])
        info.agents?[0].status = "login"
        XCTAssertFalse(info.canStart(.codex))
    }

    private func session(_ agent: String?) -> SessionSummary {
        SessionSummary(agent: agent, id: (agent.map { $0 + "-" } ?? "") + "native", title: "Review", cwd: "/repo", project: "",
                       createdAt: Date(), updatedAt: Date(), state: "idle", live: false, permissionMode: "default",
                       pending: 0, messages: 0, managed: false)
    }

    func testHandoffLabelDistinguishesHistoryFromInterruptedTurns() {
        var s = session("codex")
        s.requiresHandoff = true
        s.agentSource = "cli"
        XCTAssertEqual(s.statusText, tr("External history"))
        s.agentSource = "Binary"
        XCTAssertEqual(s.statusText, tr("Interrupted session"))
        s.requiresHandoff = false
        XCTAssertEqual(s.statusText, SessionState.idle.label)
    }

    @MainActor
    func testFoldedProjectDoesNotCountImportedOrInterruptedHistoryAsRunning() {
        let server = UUID()
        func node(_ s: SessionSummary) -> SidebarNode {
            SidebarNode(session: s, ref: SessionRef(server: server, session: s.id))
        }
        var history = session("codex")
        history.requiresHandoff = true
        history.state = "external" // cached by the first multi-agent build
        history.updatedAt = .distantPast
        XCTAssertEqual(history.shownState, .idle)
        XCTAssertFalse(SidebarBuilder.isRecent(history, pinned: false, cutoff: Date()))
        var interrupted = session("agy")
        interrupted.requiresHandoff = true
        interrupted.agentSource = "Binary"
        var project = ProjectGroup(server: server, folder: "/repo", name: "repo",
                                   nodes: [node(history), node(interrupted)], collapsed: true)
        XCTAssertEqual(project.busy, 0)

        var local = session("codex")
        local.id = "codex-active"
        local.state = "running"
        local.live = true
        project.nodes[0].children = [node(local)]
        XCTAssertEqual(project.busy, 1)
        var terminal = session(nil)
        terminal.state = "external"
        terminal.external = ExternalHold(busy: true, holder: "terminal")
        project.nodes.append(node(terminal))
        XCTAssertEqual(project.busy, 2)
        terminal.external?.busy = false
        XCTAssertEqual(node(terminal).busy, 0)
    }

    @MainActor
    func testConcurrentTurnsKeepTheirOrderThroughPausesAndApprovals() {
        let conn = ServerConnection(config: ServerConfig(name: "A", url: "http://localhost", token: "test"))
        let org = SessionOrganizer(fileURL: nil)
        let now = Date()
        var first = session("codex"), second = session("agy")
        func update(_ s: inout SessionSummary, _ secondsAgo: Double, _ state: String = "running") {
            s.state = state
            s.live = true
            s.updatedAt = now.addingTimeInterval(-secondsAgo)
            conn.upsert(s)
        }
        func rows() -> [String] { shownIDs(SidebarBuilder.build(conn, org: org, query: "")) }
        update(&first, 360)
        update(&second, 300)
        let initial = [second.id, first.id]
        XCTAssertEqual(rows(), initial)
        update(&first, 220, "waiting")
        XCTAssertEqual(rows(), initial)
        update(&second, 120)
        update(&first, 50)
        XCTAssertEqual(rows(), initial)
        update(&second, 15)
        update(&first, 5)
        XCTAssertEqual(rows(), initial)
        conn.replaceSessions([first, second])
        XCTAssertEqual(rows(), initial)
        XCTAssertEqual(shownIDs(SidebarBuilder.build(conn, org: org, query: "Review", activity: [.running])), initial)
        update(&first, 3, "idle")
        XCTAssertEqual(rows(), [first.id, second.id])
        update(&first, 2)
        update(&second, 0)
        XCTAssertEqual(rows(), [first.id, second.id])
        conn.replaceSessions([first])
        conn.replaceSessions([first, second])
        XCTAssertEqual(rows(), [second.id, first.id])
    }

    func testStartingAnOldSessionUsesTheNewTurnTimestamp() {
        let now = Date()
        var order = SidebarRecency()
        var s = session(nil)
        s.state = "starting"
        s.updatedAt = now.addingTimeInterval(-86400)
        order.update(s, now: now)
        s.state = "running"
        s.updatedAt = now
        order.update(s, now: now)
        XCTAssertEqual(order.date(for: s, now: now), now)
    }

    @MainActor
    func testConcurrentTurnsWithMatchingIDsOnDifferentServers() {
        let a = ServerConnection(config: ServerConfig(name: "A", url: "http://localhost", token: "test"))
        let b = ServerConnection(config: ServerConfig(name: "B", url: "http://localhost", token: "test"))
        let org = SessionOrganizer(fileURL: nil)
        var s = session(nil)
        s.tag = "Tasks"
        s.state = "running"
        s.live = true
        s.updatedAt = Date().addingTimeInterval(-180)
        a.upsert(s)
        s.updatedAt.addTimeInterval(60)
        b.upsert(s)
        func sections() -> [SidebarSection] { [a, b].map { SidebarBuilder.build($0, org: org, query: "") } }
        func group() -> [UUID]? { SidebarBuilder.merge(sections(), org: org)?.groups.first?.items.map(\.id.server) }
        XCTAssertEqual(group(), [b.id, a.id])
        s.updatedAt = Date()
        a.upsert(s)
        XCTAssertEqual(group(), [b.id, a.id])
        org.activityView = true
        XCTAssertEqual(SidebarBuilder.timeline(sections()).map(\.id.server), [b.id, a.id])
    }

    @MainActor
    func testRunningFilterAndTimelineAcrossServers() throws {
        let a = ServerConnection(config: ServerConfig(name: "A", url: "http://localhost", token: "test"))
        let b = ServerConnection(config: ServerConfig(name: "B", url: "http://localhost", token: "test"))
        let org = SessionOrganizer(fileURL: nil)
        var active = session("codex")
        active.state = "running"
        active.live = true
        active.updatedAt = .distantPast
        a.upsert(active)
        active.updatedAt = .distantFuture
        b.upsert(active)
        var terminal = session(nil)
        terminal.state = "external"
        terminal.external = ExternalHold(busy: true, holder: "terminal")
        a.upsert(terminal)
        var history = session("agy")
        history.state = "external"
        history.requiresHandoff = true
        a.upsert(history)
        org.activityView = true
        let first = SidebarBuilder.build(a, org: org, query: "", activity: [.running])
        XCTAssertEqual(first.activityCounts[.running], 2)
        XCTAssertEqual(first.activityCounts[.history], 1)
        let second = SidebarBuilder.build(b, org: org, query: "Review", agent: .codex, activity: [.running])
        let rows = SidebarBuilder.timeline([first, second])
        XCTAssertEqual(rows.map(\.id.server), [b.id, a.id, a.id])
        XCTAssertEqual(rows.map(\.id.session), [active.id, terminal.id, active.id])
        active.state = "idle"
        b.upsert(active)
        XCTAssertEqual(SidebarBuilder.build(b, org: org, query: "", activity: [.running]).flat?.count, 0)
        org.activityView = false
        XCTAssertEqual(shownIDs(SidebarBuilder.build(a, org: org, query: "", activity: [.running])).sorted(),
                       [active.id, terminal.id].sorted())
        XCTAssertNil(SidebarBuilder.build(a, org: org, query: "", activity: [.running]).flat)
    }

    @MainActor
    func testIdleProcessFilterSeparatesGreenRingFromBackgroundWork() {
        let conn = ServerConnection(config: ServerConfig(name: "A", url: "http://localhost", token: "test"))
        let org = SessionOrganizer(fileURL: nil)
        var live = session("codex")
        live.live = true
        var background = session(nil)
        background.live = true
        background.tasks = [BackgroundTask(id: "1", type: "shell", description: "build")]
        for item in [live, background, session("agy")] { conn.upsert(item) }
        let filtered = SidebarBuilder.build(conn, org: org, query: "", activity: [.liveIdle])
        XCTAssertEqual(shownIDs(filtered), [live.id])
        let both = SidebarBuilder.build(conn, org: org, query: "", activity: [.liveIdle, .background])
        XCTAssertEqual(shownIDs(both).sorted(), [live.id, background.id].sorted())
        XCTAssertEqual(filtered.activityCounts, [.liveIdle: 1, .idle: 1, .background: 1])
        live.state = "running"
        conn.upsert(live)
        XCTAssertEqual(shownIDs(SidebarBuilder.build(conn, org: org, query: "", activity: [.liveIdle])), [])
    }

    @MainActor
    func testActivityPeriodsUseLocalMidnightAndSkipEmptyRanges() throws {
        let conn = ServerConnection(config: ServerConfig(name: "A", url: "http://localhost", token: "test"))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
        let now = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 3, day: 9, hour: 1)))
        let today = calendar.startOfDay(for: now)
        let rows = try [0, -1, -2, -6, -7, -29, -30].map { offset -> PlacedNode in
            var s = session(nil)
            s.id = String(offset)
            s.updatedAt = try XCTUnwrap(calendar.date(byAdding: .day, value: offset, to: today))
            let node = SidebarNode(session: s, ref: SessionRef(server: conn.id, session: s.id))
            return PlacedNode(node: node, conn: conn)
        }
        let periods = ActivityPeriod.split(rows, now: now, calendar: calendar)
        XCTAssertEqual(periods.map(\.id), [.today, .yesterday, .week, .month, .older])
        XCTAssertEqual(periods.map { $0.items.count }, [1, 1, 2, 2, 1])
        XCTAssertEqual(ActivityPeriod.split([rows[0], rows[6]], now: now, calendar: calendar).map(\.id), [.today, .older])
        let mixed = ActivityPeriod.split([rows[2], rows[0], rows[3]], now: now, calendar: calendar)
        XCTAssertEqual(mixed.map(\.id), [.today, .week])
        XCTAssertEqual(mixed.last?.items.map(\.id), [rows[2].id, rows[3].id])
    }

    func testTerminalUsesNativeSessionID() {
        XCTAssertEqual(session(nil).resumeCommand, "cd /repo && claude --resume native")
        XCTAssertEqual(session("codex").resumeCommand, "cd /repo && codex resume native")
        XCTAssertEqual(session("agy").resumeCommand, "cd /repo && agy --resume native")
        XCTAssertEqual(ProjectGroup.folder(of: "/repo/.binary/worktrees/feature"), "/repo")
    }

    @MainActor
    func testSearchStaysWithinSelectedAgent() {
        let conn = ServerConnection(config: ServerConfig(name: "Mac", url: "http://localhost", token: "test"))
        for s in [session(nil), session("codex"), session("agy")] { conn.upsert(s) }
        let org = SessionOrganizer(fileURL: nil)
        var pending = session("agy")
        pending.pending = 1
        conn.upsert(pending)
        XCTAssertEqual(shownIDs(SidebarBuilder.build(conn, org: org, query: "", activity: [.waiting])), [pending.id])
        XCTAssertEqual(SidebarBuilder.build(conn, org: org, query: "Review").flat?.count, 3)
        let matches = SidebarBuilder.build(conn, org: org, query: "Review", agent: .codex)
        XCTAssertEqual(matches.flat?.map(\.session.id), ["codex-native"])
    }

    @MainActor
    func testHideExternalHistoryFiltersSidebarAndCounts() {
        let conn = ServerConnection(config: ServerConfig(name: "Mac", url: "http://localhost", token: "test"))
        let regular = session(nil)
        var externalHistory = session("agy")
        externalHistory.id = "ext-history"
        externalHistory.requiresHandoff = true
        externalHistory.agentSource = "CLI"
        var interrupted = session("codex")
        interrupted.id = "binary-interrupted"
        interrupted.requiresHandoff = true
        interrupted.agentSource = "Binary"
        for s in [regular, externalHistory, interrupted] { conn.upsert(s) }

        XCTAssertFalse(regular.isExternalHistory)
        XCTAssertTrue(externalHistory.isExternalHistory)
        XCTAssertFalse(interrupted.isExternalHistory)

        let org = SessionOrganizer(fileURL: nil)
        let shownAll = SidebarBuilder.build(conn, org: org, query: "")
        XCTAssertEqual(shownIDs(shownAll).sorted(), [regular.id, externalHistory.id, interrupted.id].sorted())
        XCTAssertEqual(shownAll.activityCounts[.history], 1)

        org.hideExternalHistory = true
        let filtered = SidebarBuilder.build(conn, org: org, query: "")
        XCTAssertEqual(shownIDs(filtered).sorted(), [regular.id, interrupted.id].sorted())
        XCTAssertNil(filtered.activityCounts[.history])
        XCTAssertNil(filtered.agentCounts[.agy])

        org.activityView = true
        let timelineSection = SidebarBuilder.build(conn, org: org, query: "")
        XCTAssertEqual(SidebarBuilder.timeline([timelineSection]).map(\.id.session).sorted(), [regular.id, interrupted.id].sorted())
    }

    /// Every session row a section lists, flat or grouped.
    @MainActor
    private func shownIDs(_ s: SidebarSection) -> [String] {
        func walk(_ n: SidebarNode) -> [String] { [n.session.id] + n.children.flatMap(walk) }
        let nodes = (s.flat ?? []) + s.pinned + s.groups.flatMap(\.nodes) + s.ungrouped
            + s.projects.flatMap(\.nodes) + s.otherProjects.flatMap(\.nodes)
        return nodes.flatMap(walk)
    }
}
