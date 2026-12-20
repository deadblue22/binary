import Foundation

/// How a stack's harness and the glass tool find each other (SPEC "Glass").
/// The runner sets BENCH_GLASS=<dir>. Once the window is on screen the
/// harness writes `<dir>/window.json`; the tool starts capturing it and
/// writes `<dir>/ready` (or `<dir>/failed` with the reason); the harness
/// waits for one of the two, at most 10 s, before its first step.
public struct WindowInfo: Codable {
    public struct Rect: Codable {
        public var x: Double
        public var y: Double
        public var width: Double
        public var height: Double
        public init(x: Double, y: Double, width: Double, height: Double) {
            self.x = x; self.y = y; self.width = width; self.height = height
        }
    }

    /// The process that owns the window.
    public var pid: Int32
    /// CGWindowID.
    public var windowId: UInt32
    /// The transcript's visible area in points, from the window's top left corner (title bar included).
    public var content: Rect
    public var scale: Double?
    public var refreshHz: Double?

    public init(pid: Int32, windowId: UInt32, content: Rect, scale: Double?, refreshHz: Double?) {
        self.pid = pid; self.windowId = windowId; self.content = content; self.scale = scale; self.refreshHz = refreshHz
    }
}

public enum Handshake {
    public static var dir: String? { ProcessInfo.processInfo.environment["BENCH_GLASS"] }

    public static func announce(_ info: WindowInfo, in dir: String) {
        let enc = JSONEncoder()
        guard let data = try? enc.encode(info) else { return }
        let tmp = URL(fileURLWithPath: dir).appendingPathComponent("window.json.tmp")
        try? data.write(to: tmp)
        _ = rename(tmp.path, URL(fileURLWithPath: dir).appendingPathComponent("window.json").path)
    }

    /// "ready", "failed: <reason>", or nil while the tool has not answered.
    public static func answer(in dir: String) -> String? {
        let base = URL(fileURLWithPath: dir)
        if FileManager.default.fileExists(atPath: base.appendingPathComponent("ready").path) { return "ready" }
        if let why = try? String(contentsOf: base.appendingPathComponent("failed"), encoding: .utf8) { return "failed: " + why }
        return nil
    }
}
