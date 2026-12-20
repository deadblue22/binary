#if os(macOS)
import AppKit

/// CPU time beyond the main thread, for the rendering benchmark
/// (bench/SPEC.md `appCpuMs`, `windowServerCpuMs`).
enum BenchCPU {
    private static let tick: Double = {
        var tb = mach_timebase_info_data_t()
        mach_timebase_info(&tb)
        return Double(tb.numer) / Double(tb.denom) / 1e6
    }()

    /// User + system time of every thread of this process, ms.
    /// (`proc_pid_rusage` counts in mach ticks on Apple silicon.)
    static func appMs() -> Double {
        var info = rusage_info_v4()
        let r = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(getpid(), RUSAGE_INFO_V4, $0) }
        }
        return r == 0 ? Double(info.ri_user_time + info.ri_system_time) * tick : 0
    }

    static let windowServerPid: pid_t? = {
        let n = proc_listallpids(nil, 0)
        guard n > 0 else { return nil }
        var pids = [pid_t](repeating: 0, count: Int(n) + 64)
        let count = Int(proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size)))
        for pid in pids.prefix(max(count, 0)) where pid > 0 {
            // proc_name is refused for another user's process; its path is not.
            var path = [CChar](repeating: 0, count: 4096)
            if proc_pidpath(pid, &path, UInt32(path.count)) > 0, String(cString: path).hasSuffix("/WindowServer") { return pid }
        }
        return nil
    }()

    /// The WindowServer's CPU time, ms, handed to `done` on the main thread
    /// (nil if it cannot be read). It runs as another user, whose
    /// `proc_pid_rusage` is refused without privileges, so this asks `ps`
    /// (setuid root, 10 ms resolution), off the main thread.
    static func windowServerMs(_ done: @escaping @MainActor (Double?) -> Void) {
        guard let pid = windowServerPid else { return DispatchQueue.main.async { done(nil) } }
        DispatchQueue.global(qos: .userInitiated).async {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/bin/ps")
            p.arguments = ["-o", "time=", "-p", String(pid)]
            let out = Pipe()
            p.standardOutput = out
            p.standardError = FileHandle.nullDevice
            var ms: Double?
            if (try? p.run()) != nil {
                let data = out.fileHandleForReading.readDataToEndOfFile()
                p.waitUntilExit()
                ms = parsePsTime(String(decoding: data, as: UTF8.self))
            }
            DispatchQueue.main.async { MainActor.assumeIsolated { done(ms) } }
        }
    }

    /// "[[dd-]hh:]mm:ss.cc" to ms.
    static func parsePsTime(_ s: String) -> Double? {
        var text = s.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        var days = 0.0
        if let dash = text.firstIndex(of: "-") {
            days = Double(text[..<dash]) ?? 0
            text = String(text[text.index(after: dash)...])
        }
        var total = 0.0
        for part in text.split(separator: ":") {
            guard let v = Double(part) else { return nil }
            total = total * 60 + v
        }
        return (days * 86400 + total) * 1000
    }
}
#endif
