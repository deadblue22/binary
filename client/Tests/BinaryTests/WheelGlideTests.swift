import AppKit
import XCTest
@testable import Binary

@MainActor
final class WheelGlideTests: XCTestCase {
    private var file: URL!

    override func setUp() async throws {
        file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".json")
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: file)
        TranscriptScrollView.wheelGlide = true
    }

    private func stored() throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    }

    func testOnByDefault() {
        TranscriptScrollView.wheelGlide = false
        XCTAssertTrue(AppearanceStore(fileURL: file).wheelGlide)
        XCTAssertTrue(TranscriptScrollView.wheelGlide)
    }

    /// Off survives reopening, sits next to the other keys, and reaches the scroll view at once.
    func testRoundTrip() throws {
        let s = AppearanceStore(fileURL: file)
        s.fontSize = .large
        s.wheelGlide = false
        XCTAssertFalse(TranscriptScrollView.wheelGlide)
        XCTAssertEqual(try stored()["wheelGlide"] as? Bool, false)
        XCTAssertEqual(try stored()["fontSize"] as? String, "large")
        let reopened = AppearanceStore(fileURL: file)
        XCTAssertFalse(reopened.wheelGlide)
        XCTAssertEqual(reopened.fontSize, .large)
        reopened.wheelGlide = true
        XCTAssertTrue(TranscriptScrollView.wheelGlide)
        XCTAssertTrue(AppearanceStore(fileURL: file).wheelGlide)
    }

    /// A file written before the setting (or by a client without it) reads as on, keeping its other keys.
    func testFileWithoutKey() throws {
        try Data(#"{"fontSize":"small","inspector":false,"language":"en","mode":"dark","style":"primary"}"#.utf8).write(to: file)
        TranscriptScrollView.wheelGlide = false
        let s = AppearanceStore(fileURL: file)
        XCTAssertTrue(s.wheelGlide)
        XCTAssertTrue(TranscriptScrollView.wheelGlide)
        XCTAssertEqual(s.fontSize, .small)
        XCTAssertFalse(s.showInspector)
        XCTAssertEqual(s.mode, .dark)
        XCTAssertEqual(s.style, .primary)
    }

    func testDecision() {
        // A plain mouse wheel glides only with the setting on.
        XCTAssertTrue(TranscriptScrollView.glides(enabled: true, precise: false, phased: false, deltaY: 1))
        XCTAssertTrue(TranscriptScrollView.glides(enabled: true, precise: false, phased: false, deltaY: -3))
        XCTAssertFalse(TranscriptScrollView.glides(enabled: false, precise: false, phased: false, deltaY: 1))
        // Trackpads, phased (gesture or momentum) and sideways-only events never do.
        XCTAssertFalse(TranscriptScrollView.glides(enabled: true, precise: true, phased: false, deltaY: 1))
        XCTAssertFalse(TranscriptScrollView.glides(enabled: true, precise: false, phased: true, deltaY: 1))
        XCTAssertFalse(TranscriptScrollView.glides(enabled: true, precise: false, phased: false, deltaY: 0))
    }
}
