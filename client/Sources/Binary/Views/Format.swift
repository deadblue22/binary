import SwiftUI

enum Format {
    /// Codex MCP may wrap a plain-text result in a JSON envelope.
    static func toolResult(_ raw: String) -> String {
        guard raw.first(where: { !$0.isWhitespace }) == "{", raw.contains("\"codex/"),
              let result = try? JSONDecoder().decode(JSONValue.self, from: Data(raw.utf8)),
              result["_meta"]?.object?.keys.contains(where: { $0.hasPrefix("codex/") }) == true,
              result["structuredContent"] == nil || result["structuredContent"] == .null,
              let parts = result["content"]?.array, !parts.isEmpty,
              parts.allSatisfy({ $0["type"]?.string == "text" && $0["text"]?.string != nil })
        else { return raw }
        let text = parts.compactMap { $0["text"]?.string }.joined(separator: "\n")
        return text.allSatisfy(\.isWhitespace) ? raw : text
    }

    /// How long after an update a time still reads "just now".
    static let justNow: TimeInterval = 45

    /// "5 min ago"; `short` drops the "ago" ("5 min") for tight rows.
    static func relative(_ date: Date, short: Bool = false) -> String {
        guard date.timeIntervalSince1970 > 946_684_800 else { return "" }
        let s = Date().timeIntervalSince(date)
        if s < justNow { return tr("just now") }
        if s < 3600 {
            let n = max(1, Int(s / 60))
            return short ? tr("\(n) min") : tr("\(n) min ago")
        }
        if s < 86400 { return short ? tr("\(Int(s / 3600)) h") : tr("\(Int(s / 3600)) h ago") }
        if s < 86400 * 7 { return short ? tr("\(Int(s / 86400)) d") : tr("\(Int(s / 86400)) d ago") }
        return date.formatted(Date.FormatStyle().month().day().locale(locale))
    }

    /// "in 12 min", "in 3 h 5 min", "in 2 d 4 h".
    static func relativeFuture(_ date: Date) -> String {
        let s = date.timeIntervalSinceNow
        if s < 60 { return tr("in under a minute") }
        if s < 3600 { return tr("in \(Int(s / 60)) min") }
        if s < 86400 { return tr("in \(Int(s / 3600)) h \(Int(s.truncatingRemainder(dividingBy: 3600) / 60)) min") }
        return tr("in \(Int(s / 86400)) d \(Int(s.truncatingRemainder(dividingBy: 86400) / 3600)) h")
    }

    /// Locale for dates, following the UI language.
    static var locale: Locale { Locale(identifier: L10n.lang == .zh ? "zh_CN" : "en_US") }

    /// "14:05" for today, "Oct 18, 14:05" otherwise.
    static func clock(_ wire: String?) -> String? {
        guard let wire, let d = WireDate.parse(wire) else { return nil }
        if Calendar.current.isDateInToday(d) { return d.formatted(Date.FormatStyle().hour().minute().locale(locale)) }
        return d.formatted(Date.FormatStyle().month().day().hour().minute().locale(locale))
    }

    static func cost(_ usd: Double?) -> String? {
        guard let usd, usd > 0 else { return nil }
        return usd < 0.01 ? String(format: "$%.4f", usd) : String(format: "$%.2f", usd)
    }

    /// 84k, 1.2M.
    static func tokens(_ n: Int) -> String {
        n >= 1_000_000 ? String(format: "%.1fM", Double(n) / 1_000_000) : n >= 1000 ? "\(n / 1000)k" : "\(n)"
    }

    /// "42% · 84k / 200k"
    static func context(_ c: ContextUsage) -> String {
        "\(Int(c.percent.rounded()))% · \(tokens(c.tokens)) / \(tokens(c.max))"
    }

    /// "resets 10/26 14:05 · in 1 d 20 h" or "resets 01:39 · in 3 h 12 min".
    static func planReset(_ w: PlanUsage.Window) -> String? {
        guard let r = w.resetsAt, let d = ISO8601DateFormatter.withFraction.date(from: r) ?? ISO8601DateFormatter().date(from: r) else { return nil }
        let when = d.timeIntervalSinceNow < 86_400
            ? d.formatted(Date.FormatStyle().hour().minute().locale(locale))
            : d.formatted(Date.FormatStyle().month(.defaultDigits).day().hour().minute().locale(locale))
        return tr("resets \(when)") + countdown(to: d)
    }

    static func planWindowName(_ kind: String) -> String {
        switch kind {
        case "five_hour": return tr("5 hours")
        case "seven_day": return tr("Week")
        case "seven_day_opus": return tr("Week · Opus")
        case "seven_day_sonnet": return tr("Week · Sonnet")
        case "seven_day_oauth_apps": return tr("Week · apps")
        default: return kind
        }
    }

    /// "60% · resets 10/26 · in 1 d 20 h" from a usage window.
    static func planWindow(_ w: PlanUsage.Window) -> String {
        let pct = "\(Int(w.percent.rounded()))%"
        guard let r = w.resetsAt, let d = ISO8601DateFormatter.withFraction.date(from: r) ?? ISO8601DateFormatter().date(from: r) else { return pct }
        // Short enough to keep the percentage in view: a time within a day, else a date.
        let when = d.timeIntervalSinceNow < 86_400
            ? d.formatted(Date.FormatStyle().hour().minute().locale(locale))
            : d.formatted(Date.FormatStyle().month(.defaultDigits).day().locale(locale))
        return pct + " · " + tr("resets \(when)") + countdown(to: d)
    }

    /// " · in 3 h 12 min", or nothing once the time has passed (the usage is stale).
    private static func countdown(to d: Date) -> String {
        d.timeIntervalSinceNow > 0 ? " · " + relativeFuture(d) : ""
    }

    static func duration(_ ms: Int64?) -> String? {
        guard let ms, ms > 0 else { return nil }
        let s = Double(ms) / 1000
        if s < 60 { return String(format: "%.1fs", s) }
        return "\(Int(s) / 60)m\(Int(s) % 60)s"
    }

    /// Shortens a path under the session cwd or the home directory.
    static func path(_ p: String, cwd: String?) -> String {
        if let cwd, !cwd.isEmpty, p.hasPrefix(cwd + "/") {
            return String(p.dropFirst(cwd.count + 1))
        }
        let home = NSHomeDirectory()
        if p.hasPrefix(home + "/") { return "~/" + p.dropFirst(home.count + 1) }
        return p
    }

    /// Human label for a model value, using the server's model list.
    static func model(_ value: String?, info: ServerInfo?) -> String {
        guard let value, !value.isEmpty else { return tr("Default") }
        if value == "default" { return tr("Default") }
        if let m = info?.models.first(where: { $0.value == value }) { return m.displayName }
        if let m = info?.models.first(where: { $0.resolvedModel == value && $0.value != "default" }) { return m.displayName }
        return value.replacingOccurrences(of: "claude-", with: "")
    }

    static let effortNames: [String: String] = [
        "low": "Low", "medium": "Medium", "high": "High", "xhigh": "XHigh", "max": "Max",
        "ultra": "Ultra", "persistent": "Persistent",
    ]

    static func effort(_ value: String?) -> String {
        guard let value, !value.isEmpty else { return tr("Default") }
        return effortNames[value] ?? value
    }

    /// A model or effort setting for display. For Default it says what that
    /// came to on the last turn when known: note "Default", value "Medium".
    struct Setting {
        var note: String?
        var value: String
        var text: String { note.map { "\($0) · \(value)" } ?? value }
    }

    static func effortSetting(_ effort: String?, applied: String?) -> Setting {
        if let effort, !effort.isEmpty { return Setting(value: self.effort(effort)) }
        if let applied, !applied.isEmpty { return Setting(note: tr("Default"), value: self.effort(applied)) }
        return Setting(value: tr("Default"))
    }

    static func modelSetting(_ model: String?, last: String?, info: ServerInfo?) -> Setting {
        if let model, !model.isEmpty, model != "default" { return Setting(value: self.model(model, info: info)) }
        if let last, !last.isEmpty { return Setting(note: tr("Default"), value: self.model(last, info: info)) }
        return Setting(value: tr("Default"))
    }

    static let modeKeys = ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"]

    static func modeName(_ value: String) -> String? {
        switch value {
        case "default": return tr("Ask every time")
        case "on-request": return tr("Ask for approval")
        case "auto-review": return tr("Approve for me")
        case "full-access": return tr("Full access")
        case "turbo": return "Turbo"
        case "untrusted": return tr("Strict approval")
        case "read-only": return tr("Read only")
        case "accept-edits", "acceptEdits": return tr("Accept edits")
        case "plan": return tr("Plan mode")
        case "auto": return tr("Auto-approve (classifier)")
        case "dontAsk": return tr("Don't ask (deny unless allowed)")
        case "bypassPermissions": return tr("Bypass permissions")
        default: return nil
        }
    }

    static func unrestricted(_ mode: String) -> Bool {
        ["bypassPermissions", "full-access", "turbo"].contains(mode)
    }

    static func mode(_ value: String?, agent: AgentKind? = nil) -> String {
        if agent == .agy && value == "default" { return tr("Request Review") }
        if agent == .agy && value == "auto" { return "Auto" }
        guard let value, !value.isEmpty else { return tr("Default") }
        return modeName(value) ?? value
    }
}

extension SessionState {
    func color(_ theme: Theme) -> Color {
        switch self {
        case .idle: return theme.c.textFaint
        case .starting, .running: return theme.c.running
        case .waiting: return theme.c.warning
        case .error: return theme.c.danger
        case .external: return theme.c.external
        }
    }
}

extension ISO8601DateFormatter {
    static let withFraction: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
}
