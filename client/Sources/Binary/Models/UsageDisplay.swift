import Foundation

extension PlanUsage {
    struct Arc {
        let window: Window
        let start: Double
        let sweep: Double
    }

    /// Clockwise from 12 o'clock. Leave 10° for the round caps at each join.
    var arcs: [Arc] {
        let five = window("five_hour"), week = window("seven_day")
        if let five, let week {
            return [Arc(window: five, start: -50, sweep: 100), Arc(window: week, start: 70, sweep: 220)]
        }
        guard let single = week ?? five ?? windows.first else { return [] }
        return [Arc(window: single, start: 0, sweep: 360)]
    }

    struct Group {
        let title: String
        let windows: [Window]
    }

    /// Binaryd reports the Gemini pool as the primary windows. Claude and GPT share 3p.
    func groups(for agent: AgentKind) -> [Group] {
        if agent == .agy {
            let week = ["seven_day", "3p-weekly"]
            let five = ["five_hour", "3p-5h"]
            let known = Set(week + five)
            return [
                Group(title: tr("Week"), windows: week.compactMap(window)),
                Group(title: tr("5 hours"), windows: five.compactMap(window)),
                Group(title: tr("Other limits"), windows: windows.filter { !known.contains($0.kind) }),
            ].filter { !$0.windows.isEmpty }
        }
        let ordered = windows.filter { $0.kind == "seven_day" } + windows.filter { $0.kind != "seven_day" }
        return [Group(title: tr("Limit"), windows: ordered)]
    }
}

extension PlanUsage.Window {
    func label(for agent: AgentKind) -> String {
        switch (agent, kind) {
        case (.agy, "seven_day"), (.agy, "five_hour"): return "Gemini"
        case (.agy, "3p-weekly"), (.agy, "3p-5h"): return "Claude & GPT"
        default: return Format.planWindowName(kind)
        }
    }

    func resetIn(now: Date) -> String {
        guard let resetsAt, let date = WireDate.parse(resetsAt), date > now else { return "—" }
        let minutes = Int(date.timeIntervalSince(now) / 60)
        let hours = minutes / 60
        if minutes == 0 { return tr("<1m") }
        if hours == 0 { return tr("\(minutes)m") }
        if hours < 24 {
            return minutes % 60 == 0 ? tr("\(hours)h") : tr("\(hours)h \(minutes % 60)m")
        }
        return hours % 24 == 0 ? tr("\(hours / 24)d") : tr("\(hours / 24)d \(hours % 24)h")
    }
}
