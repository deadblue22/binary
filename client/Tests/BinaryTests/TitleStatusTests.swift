import XCTest
@testable import BinaryShared

final class TitleStatusTests: XCTestCase {
    func testParsesLeadingBracketOnly() {
        let s = TitleStatus("[等apply]meclaw-apps PR 1271")
        XCTAssertEqual(s?.status, "等apply")
        XCTAssertEqual(s?.subject, "meclaw-apps PR 1271")
        XCTAssertEqual(TitleStatus("【等 review】 PR 9")?.status, "等 review")
        XCTAssertNil(TitleStatus("Fix [bug] in parser"))
        XCTAssertNil(TitleStatus("[] empty"))
        XCTAssertNil(TitleStatus("[unclosed status"))
        XCTAssertNil(TitleStatus("[" + String(repeating: "x", count: 81) + "] long"))
        let long = TitleStatus("[R-438 已关，12-07 核 #4891/#4893 自动关单，#2227 12-08]mesh issue 推进")
        XCTAssertEqual(long?.status, "R-438 已关，12-07 核 #4891/#4893 自动关单，#2227 12-08")
        XCTAssertEqual(long?.subject, "mesh issue 推进")
        XCTAssertEqual(long?.isOpen, true)
    }

    func testDoneStatusesAreNotOpen() {
        for t in ["[已完成]PR 1", "[done] PR 2", "[Done ✅] PR 3", "[Done: PR 21 merged]PR 4", "[已完成，7 个全关]PR 5", "[stopped]PR 6", "[Stopped]PR 7", "[已停止]PR 8"] {
            XCTAssertFalse(TitleStatus.isOpen(t), t)
        }
    }

    func testOtherStatusesAreOpen() {
        for t in ["[NFSv3 锁不通，v4.0 可行]PR 1", "[waiting on CI]PR 2", "[not done]x", "[done?]x", "[review]x", "[merged]x", "[已合并 #28, 待 make update]x", "[finished]x", "[已答复]x"] {
            XCTAssertTrue(TitleStatus.isOpen(t), t)
        }
        XCTAssertFalse(TitleStatus.isOpen("Plain title"))
    }

    @MainActor
    func testOpenStatusKeepsAnOldSessionInRecent() {
        let old = Date().addingTimeInterval(-10 * 86400)
        func session(_ title: String) -> SessionSummary {
            SessionSummary(id: title, title: title, cwd: "/a", project: "", createdAt: old, updatedAt: old, state: "idle",
                           live: false, permissionMode: "default", pending: 0, messages: 1, managed: false)
        }
        let cutoff = Date().addingTimeInterval(-SidebarBuilder.recentWindow)
        XCTAssertTrue(SidebarBuilder.isRecent(session("[等review]PR 1"), pinned: false, cutoff: cutoff))
        XCTAssertFalse(SidebarBuilder.isRecent(session("[已完成]PR 1"), pinned: false, cutoff: cutoff))
        XCTAssertFalse(SidebarBuilder.isRecent(session("Old chat"), pinned: false, cutoff: cutoff))
        XCTAssertTrue(SidebarBuilder.isRecent(session("Old chat"), pinned: true, cutoff: cutoff))
    }

    @MainActor
    func testFollowUpLeavesOutDoneTitles() {
        func session(_ title: String) -> SessionSummary {
            SessionSummary(id: title, title: title, cwd: "/a", project: "", createdAt: Date(), updatedAt: Date(), state: "idle",
                           live: false, permissionMode: "default", pending: 0, messages: 1, managed: false)
        }
        XCTAssertTrue(SidebarBuilder.isDone(session("[已完成]PR 1")))
        XCTAssertTrue(SidebarBuilder.isDone(session("[Stopped] PR 1")))
        XCTAssertFalse(SidebarBuilder.isDone(session("[等review]PR 1")))
        XCTAssertFalse(SidebarBuilder.isDone(session("Plain chat")))
    }
}
