import Foundation

/// Development hooks driven by environment variables, read by the shared code
/// (the iOS app's own are in client/iOS/Sources/App/PhoneDebugHooks.swift):
///   BINARY_SCROLL_TOP=1            open transcripts at the top
///   BINARY_EXPAND_TOOLS=1          show tool cards expanded
///   BINARY_ATTACH=<a.png,b.jpg>    put these images in the composer
///   BINARY_SEND_TEXT=<text>        type this in the composer and send it
///   BINARY_EFFORT_PANEL=1          open the effort panel 2.5 s after launch
///   BINARY_PROJECT_PICKER=1        with BINARY_NEW_SESSION: open the project list
///   BINARY_PROJECT_SERVER=<n>      with BINARY_PROJECT_PICKER: start on the n-th server's folders
///   BINARY_EDIT_PROJECT=new|current with BINARY_NEW_SESSION: open the project editor
///   BINARY_PERF=1                  print frame and main-thread figures once a second (see `Perf`)
///   BINARY_PERF_FILE=<path>        also append them to this file
@MainActor
enum DebugHooks {
    static let env = ProcessInfo.processInfo.environment
    static let scrollTop = env["BINARY_SCROLL_TOP"] == "1"
    static let expandTools = env["BINARY_EXPAND_TOOLS"] == "1"
}

/// Main-thread time spent in named pieces of work, for BINARY_PERF runs: the
/// iOS app's PerfProbe prints and clears the totals once a second. Off (and
/// free) unless the hook is set.
@MainActor
enum Perf {
    static let enabled = DebugHooks.env["BINARY_PERF"] == "1"
    private(set) static var totals: [String: (count: Int, seconds: Double)] = [:]

    static func time<T>(_ name: String, _ work: () throws -> T) rethrows -> T {
        guard enabled else { return try work() }
        let start = DispatchTime.now().uptimeNanoseconds
        defer {
            let spent = Double(DispatchTime.now().uptimeNanoseconds - start) / 1e9
            let t = totals[name] ?? (0, 0)
            totals[name] = (t.count + 1, t.seconds + spent)
        }
        return try work()
    }

    /// Counts something that happened, without timing it.
    static func count(_ name: String) {
        guard enabled else { return }
        totals[name, default: (0, 0)].count += 1
    }

    static func mark(_ text: @autoclosure () -> String) {
        guard enabled else { return }
        log(String(format: "PERF %.3f mark %@", ProcessInfo.processInfo.systemUptime, text()))
    }

    /// To stdout, and to the file BINARY_PERF_FILE names (a UI test doesn't see the app's stdout).
    static func log(_ line: String) {
        print(line)
        guard let path = DebugHooks.env["BINARY_PERF_FILE"], let data = (line + "\n").data(using: .utf8) else { return }
        if let handle = FileHandle(forWritingAtPath: path) {
            handle.seekToEndOfFile()
            handle.write(data)
            try? handle.close()
        } else {
            try? data.write(to: URL(fileURLWithPath: path))
        }
    }

    static func drain() -> [String: (count: Int, seconds: Double)] {
        defer { totals = [:] }
        return totals
    }
}
