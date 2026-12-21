import AppKit
import SwiftUI
import XCTest
@testable import Binary

@MainActor
final class ShortcutsTests: XCTestCase {
    private var file: URL!

    override func setUp() async throws {
        file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".json")
    }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: file) }

    private func labels(_ s: ShortcutStore) -> [String: String] {
        Dictionary(uniqueKeysWithValues: ShortcutAction.allCases.map { ($0.rawValue, s.keys($0).map(\.label).joined(separator: " ")) })
    }

    /// The defaults are what people already use: changing one is a decision.
    func testDefaults() {
        XCTAssertEqual(labels(ShortcutStore(fileURL: file)), [
            "newSession": "⌘N", "find": "⌘F", "searchSessions": "⌘K", "previousSession": "⌥⌘↑", "nextSession": "⌥⌘↓",
            "interrupt": "⌘.", "lowerEffort": "⌘[ ⌘←", "raiseEffort": "⌘] ⌘→", "previousModel": "⌘↑", "nextModel": "⌘↓",
            "toggleSidebar": "⌘B", "sessionInfo": "⌥⌘I", "biggerText": "⌘+", "smallerText": "⌘-", "defaultTextSize": "⌘0",
            "previousMatch": "⇧⌘G", "nextMatch": "⌘G", "refreshSubagent": "⌘R", "performanceHUD": "⌥⌘P",
        ])
        let all = ShortcutAction.allCases.flatMap(\.defaults)
        XCTAssertEqual(Set(all).count, all.count)
        XCTAssertTrue(KeyChord.reserved.isDisjoint(with: all))
        XCTAssertTrue(ShortcutAction.allCases.allSatisfy { $0.defaults.count <= $0.maxKeys })
    }

    func testCommandArrowsOffKeepsBracketsAndSurvivesReopening() {
        let s = ShortcutStore(fileURL: file)
        let before = labels(s)
        XCTAssertTrue(s.commandArrows)
        s.commandArrows = false
        let reopened = ShortcutStore(fileURL: file)
        XCTAssertFalse(reopened.commandArrows)
        XCTAssertEqual(reopened.keys(.lowerEffort).map(\.label), ["⌘["])
        XCTAssertEqual(reopened.keys(.raiseEffort).map(\.label), ["⌘]"])
        XCTAssertEqual(reopened.keys(.previousModel), [])
        XCTAssertEqual(reopened.keys(.nextModel), [])
        XCTAssertEqual(reopened.keys(.previousSession).map(\.label), ["⌥⌘↑"])
        reopened.commandArrows = true
        XCTAssertTrue(reopened.overrides.isEmpty)
        XCTAssertEqual(labels(reopened), before)
    }

    func testAssignTakesTheKeyAndResetWaitsForIt() {
        let s = ShortcutStore(fileURL: file)
        s.assign(KeyChord("k"), to: .nextModel, at: 0)
        XCTAssertEqual(s.keys(.nextModel).map(\.label), ["⌘K"])
        XCTAssertEqual(s.keys(.searchSessions), [])
        XCTAssertEqual(s.help("Search", .searchSessions), "Search")
        XCTAssertEqual(s.reset(.searchSessions)?.owner, .nextModel)
        XCTAssertNil(s.reset(.nextModel))
        XCTAssertNil(s.reset(.searchSessions))
        XCTAssertTrue(s.overrides.isEmpty)
    }

    func testAssignWithinOneAction() {
        let s = ShortcutStore(fileURL: file)
        s.assign(KeyChord("left"), to: .lowerEffort, at: 0)
        XCTAssertEqual(s.keys(.lowerEffort).map(\.label), ["⌘←"])
        s.assign(KeyChord("j"), to: .lowerEffort, at: 1)
        XCTAssertEqual(s.keys(.lowerEffort).map(\.label), ["⌘←", "⌘J"])
    }

    func testChordText() {
        for c in ShortcutAction.allCases.flatMap(\.defaults) { XCTAssertEqual(KeyChord(text: c.text), c) }
        XCTAssertNil(KeyChord(text: ""))
        XCTAssertNil(KeyChord(text: "hyper x"))
    }

    func testRecordedKeys() throws {
        func press(_ chars: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags) throws -> String? {
            let e = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: 0,
                                                   context: nil, characters: chars, charactersIgnoringModifiers: chars, isARepeat: false, keyCode: code))
            return KeyChord(event: e)?.label
        }
        XCTAssertEqual(try press("\u{F702}", 123, [.command, .numericPad, .function]), "⌘←")
        XCTAssertEqual(try press("\u{F700}", 126, [.command, .option, .numericPad, .function]), "⌥⌘↑")
        XCTAssertNil(try press("j", 38, []))
        XCTAssertNil(try press("\r", 36, .command))
        XCTAssertNil(try press("\u{7F}", 51, .command))
    }
}
