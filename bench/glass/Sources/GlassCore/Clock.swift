import Darwin
import Foundation

/// The clock every part of the benchmark stamps times with: the host's
/// monotonic clock in seconds (`mach_absolute_time`, which is
/// CLOCK_UPTIME_RAW, CACurrentMediaTime and CVDisplayLink host time).
/// ScreenCaptureKit's frame display times are on it too.
public enum Clock {
    private static let unit: Double = {
        var tb = mach_timebase_info_data_t()
        mach_timebase_info(&tb)
        return Double(tb.numer) / Double(tb.denom) / 1e9
    }()

    public static func now() -> Double { Double(mach_absolute_time()) * unit }
    public static func seconds(machTicks: UInt64) -> Double { Double(machTicks) * unit }
}

/// CPU time of processes, in milliseconds.
public enum CPU {
    /// User + system time of all threads of a process of the same user, or
    /// nil (another user's process, such as WindowServer, is refused).
    /// `proc_pid_rusage` reports mach ticks on Apple silicon.
    public static func processMs(_ pid: pid_t) -> Double? {
        var info = rusage_info_v4()
        let r = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(pid, RUSAGE_INFO_V4, $0) }
        }
        guard r == 0 else { return nil }
        return Clock.seconds(machTicks: info.ri_user_time + info.ri_system_time) * 1000
    }

    /// The WindowServer's pid.
    public static func windowServerPid() -> pid_t? {
        let n = proc_listallpids(nil, 0)
        guard n > 0 else { return nil }
        var pids = [pid_t](repeating: 0, count: Int(n) + 64)
        let count = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
        for pid in pids.prefix(Int(max(count, 0))) where pid > 0 {
            // proc_name is refused for another user's process; its path is not.
            var path = [CChar](repeating: 0, count: 4096)
            if proc_pidpath(pid, &path, UInt32(path.count)) > 0, String(cString: path).hasSuffix("/WindowServer") { return pid }
        }
        return nil
    }

    /// CPU time of another user's process (the WindowServer runs as its own
    /// user): `proc_pid_rusage` and `proc_pidinfo` are refused without
    /// privileges, so this asks `ps` (setuid root), which prints it to 10 ms.
    public static func viaPs(_ pid: pid_t) -> Double? {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/ps")
        p.arguments = ["-o", "time=", "-p", String(pid)]
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return nil }
        let data = out.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        return parsePsTime(String(decoding: data, as: UTF8.self))
    }

    /// "[[dd-]hh:]mm:ss.cc" to milliseconds.
    public static func parsePsTime(_ s: String) -> Double? {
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
