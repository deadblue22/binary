import XCTest
@testable import Binary

@MainActor
final class PerformanceHUDTests: XCTestCase {
    private var file: URL!

    override func setUp() async throws {
        file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".json")
    }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: file) }

    private func stored() throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    }

    func testOffByDefault() {
        XCTAssertFalse(AppearanceStore(fileURL: file).performanceHUD)
    }

    /// On survives reopening, as `performanceHUD` next to the other keys.
    func testRoundTrip() throws {
        let s = AppearanceStore(fileURL: file)
        s.fontSize = .large
        s.performanceHUD = true
        XCTAssertEqual(try stored()["performanceHUD"] as? Bool, true)
        XCTAssertEqual(try stored()["fontSize"] as? String, "large")
        let reopened = AppearanceStore(fileURL: file)
        XCTAssertTrue(reopened.performanceHUD)
        XCTAssertEqual(reopened.fontSize, .large)
        reopened.performanceHUD = false
        XCTAssertEqual(try stored()["performanceHUD"] as? Bool, false)
        XCTAssertFalse(AppearanceStore(fileURL: file).performanceHUD)
    }

    /// A file without the key reads as off and keeps its other values.
    func testFileWithoutKey() throws {
        try Data(#"{"fontSize":"small","inspector":false,"language":"en","mode":"dark","style":"primary","wheelGlide":false}"#.utf8).write(to: file)
        let s = AppearanceStore(fileURL: file)
        XCTAssertFalse(s.performanceHUD)
        s.performanceHUD = true
        let saved = try stored()
        XCTAssertEqual(saved["fontSize"] as? String, "small")
        XCTAssertEqual(saved["inspector"] as? Bool, false)
        XCTAssertEqual(saved["mode"] as? String, "dark")
        XCTAssertEqual(saved["style"] as? String, "primary")
        XCTAssertEqual(saved["wheelGlide"] as? Bool, false)
        XCTAssertEqual(saved["performanceHUD"] as? Bool, true)
    }

    func testShortcutInTheViewGroup() {
        XCTAssertEqual(ShortcutAction.performanceHUD.defaults.map(\.label), ["⌥⌘P"])
        XCTAssertEqual(ShortcutAction.performanceHUD.title, "Show Performance")
        XCTAssertEqual(ShortcutStore(fileURL: file).owner(of: KeyChord("p", [.command, .option])), .performanceHUD)
    }
}
