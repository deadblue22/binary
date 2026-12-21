import Observation
import SwiftUI

/// A key with its modifiers. Saved as text, e.g. "opt cmd up" or "cmd [".
struct KeyChord: Hashable {
    /// One lowercase character, or "left", "right", "up", "down".
    var key: String
    var modifiers: EventModifiers

    static let arrows = ["left": "←", "right": "→", "up": "↑", "down": "↓"]
    /// In the order macOS shows them.
    private static let names: [(name: String, symbol: String, flag: EventModifiers)] = [
        ("ctrl", "⌃", .control), ("opt", "⌥", .option), ("shift", "⇧", .shift), ("cmd", "⌘", .command),
    ]

    init(_ key: String, _ modifiers: EventModifiers = .command) {
        self.key = key
        self.modifiers = modifiers
    }

    init?(text: String) {
        var parts = text.split(separator: " ").map(String.init)
        guard let key = parts.popLast(), key.count == 1 || Self.arrows[key] != nil else { return nil }
        var modifiers: EventModifiers = []
        for p in parts {
            guard let m = Self.names.first(where: { $0.name == p }) else { return nil }
            modifiers.insert(m.flag)
        }
        self.init(key, modifiers)
    }

    static func == (a: KeyChord, b: KeyChord) -> Bool { a.text == b.text }
    func hash(into hasher: inout Hasher) { hasher.combine(text) }

    var text: String {
        (Self.names.filter { modifiers.contains($0.flag) }.map(\.name) + [key]).joined(separator: " ")
    }

    /// As menus show it: "⌥⌘↑".
    var label: String {
        Self.names.filter { modifiers.contains($0.flag) }.map(\.symbol).joined() + (Self.arrows[key] ?? key.uppercased())
    }

    /// ⌘ and an arrow alone: what macOS uses to move the cursor in text.
    var isCommandArrow: Bool { Self.arrows[key] != nil && modifiers == .command }

    var shortcut: KeyboardShortcut {
        let k: KeyEquivalent
        switch key {
        case "left": k = .leftArrow
        case "right": k = .rightArrow
        case "up": k = .upArrow
        case "down": k = .downArrow
        default: k = KeyEquivalent(Character(key))
        }
        return KeyboardShortcut(k, modifiers: modifiers)
    }

    /// Taken by macOS's standard menus or by Binary's fixed shortcuts
    /// (the project picker's ⌘S, ⌘E and ⌥⌘0…9).
    static let reserved: Set<KeyChord> = {
        var out = Set("qwhm,cvxza`se".map { KeyChord(String($0)) })
        out.formUnion("0123456789hw".map { KeyChord(String($0), [.command, .option]) })
        out.insert(KeyChord("z", [.command, .shift]))
        out.insert(KeyChord("f", [.command, .control]))
        return out
    }()
}

/// Everything whose shortcut can be changed in Settings. The raw value is
/// what shortcuts.json stores.
enum ShortcutAction: String, CaseIterable, Identifiable {
    case newSession, find, searchSessions, previousSession, nextSession, interrupt
    case lowerEffort, raiseEffort, previousModel, nextModel
    case toggleSidebar, sessionInfo, biggerText, smallerText, defaultTextSize
    case previousMatch, nextMatch, refreshSubagent
    #if os(macOS)
    case performanceHUD
    #endif

    var id: String { rawValue }

    var defaults: [KeyChord] {
        switch self {
        case .newSession: return [KeyChord("n")]
        case .find: return [KeyChord("f")]
        case .searchSessions: return [KeyChord("k")]
        case .previousSession: return [KeyChord("up", [.command, .option])]
        case .nextSession: return [KeyChord("down", [.command, .option])]
        case .interrupt: return [KeyChord(".")]
        case .lowerEffort: return [KeyChord("["), KeyChord("left")]
        case .raiseEffort: return [KeyChord("]"), KeyChord("right")]
        case .previousModel: return [KeyChord("up")]
        case .nextModel: return [KeyChord("down")]
        case .toggleSidebar: return [KeyChord("b")]
        case .sessionInfo: return [KeyChord("i", [.command, .option])]
        case .biggerText: return [KeyChord("+")]
        case .smallerText: return [KeyChord("-")]
        case .defaultTextSize: return [KeyChord("0")]
        case .previousMatch: return [KeyChord("g", [.command, .shift])]
        case .nextMatch: return [KeyChord("g")]
        case .refreshSubagent: return [KeyChord("r")]
        #if os(macOS)
        case .performanceHUD: return [KeyChord("p", [.command, .option])]
        #endif
        }
    }

    /// A second key needs a second menu item, so only effort and model,
    /// which have room for one in the Session menu, can have two.
    var maxKeys: Int {
        switch self {
        case .lowerEffort, .raiseEffort, .previousModel, .nextModel: return 2
        default: return 1
        }
    }

    var title: String {
        switch self {
        case .newSession: return tr("New Session")
        case .find: return tr("Find in Conversation…")
        case .searchSessions: return tr("Search Sessions")
        case .previousSession: return tr("Previous Session")
        case .nextSession: return tr("Next Session")
        case .interrupt: return tr("Interrupt")
        case .lowerEffort: return tr("Lower Effort")
        case .raiseEffort: return tr("Raise Effort")
        case .previousModel: return tr("Previous Model")
        case .nextModel: return tr("Next Model")
        case .toggleSidebar: return tr("Toggle Sidebar")
        case .sessionInfo: return tr("Session Info")
        case .biggerText: return tr("Bigger Text")
        case .smallerText: return tr("Smaller Text")
        case .defaultTextSize: return tr("Default Text Size")
        case .previousMatch: return tr("Previous Match")
        case .nextMatch: return tr("Next Match")
        case .refreshSubagent: return tr("Refresh Subagent")
        #if os(macOS)
        case .performanceHUD: return tr("Show Performance")
        #endif
        }
    }
}

/// The keyboard shortcuts in use: the defaults, plus what was changed in
/// Settings. Only the changes are saved (shortcuts.json).
@MainActor
@Observable
final class ShortcutStore {
    static let shared = ShortcutStore()

    private(set) var overrides: [ShortcutAction: [KeyChord]] = [:]
    @ObservationIgnored private let fileURL: URL

    init(fileURL: URL = ClientFiles.url("shortcuts.json")) {
        self.fileURL = fileURL
        guard let data = try? Data(contentsOf: fileURL),
              let saved = try? JSONDecoder().decode([String: [String]].self, from: data) else { return }
        for (name, keys) in saved {
            guard let action = ShortcutAction(rawValue: name) else { continue }
            overrides[action] = Array(keys.compactMap(KeyChord.init(text:)).prefix(action.maxKeys))
        }
    }

    func keys(_ action: ShortcutAction) -> [KeyChord] { overrides[action] ?? action.defaults }

    func owner(of chord: KeyChord) -> ShortcutAction? {
        ShortcutAction.allCases.first { keys($0).contains(chord) }
    }

    /// Puts `chord` in the action's slot `index` (or a new one), taking it
    /// from any action that has it.
    func assign(_ chord: KeyChord, to action: ShortcutAction, at index: Int) {
        for other in ShortcutAction.allCases where other != action && keys(other).contains(chord) {
            set(other, keys(other).filter { $0 != chord })
        }
        var k = keys(action)
        if let old = k.firstIndex(of: chord), old != index { k.remove(at: old) }
        if k.indices.contains(index) { k[index] = chord } else if !k.contains(chord) { k.append(chord) }
        set(action, Array(k.prefix(action.maxKeys)))
        save()
    }

    func remove(_ chord: KeyChord, from action: ShortcutAction) {
        set(action, keys(action).filter { $0 != chord })
        save()
    }

    /// Back to the action's defaults, unless another action now has one of
    /// them: that one is returned and nothing changes.
    func reset(_ action: ShortcutAction) -> (chord: KeyChord, owner: ShortcutAction)? {
        for chord in action.defaults {
            if let o = owner(of: chord), o != action { return (chord, o) }
        }
        overrides[action] = nil
        save()
        return nil
    }

    func resetAll() {
        overrides = [:]
        save()
    }

    /// Whether any ⌘+arrow is a shortcut. Off leaves all four to text
    /// fields; on puts the default ones back where there's room.
    var commandArrows: Bool {
        get { ShortcutAction.allCases.contains { keys($0).contains(where: \.isCommandArrow) } }
        set {
            for action in ShortcutAction.allCases {
                if newValue {
                    let missing = action.defaults.filter { $0.isCommandArrow && owner(of: $0) == nil }
                    set(action, Array((keys(action) + missing).prefix(action.maxKeys)))
                } else {
                    set(action, keys(action).filter { !$0.isCommandArrow })
                }
            }
            save()
        }
    }

    private func set(_ action: ShortcutAction, _ keys: [KeyChord]) {
        overrides[action] = keys == action.defaults ? nil : keys
    }

    private func save() {
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        let stored = Dictionary(uniqueKeysWithValues: overrides.map { ($0.key.rawValue, $0.value.map(\.text)) })
        guard let data = try? enc.encode(stored) else { return }
        ClientFiles.write(data, to: fileURL)
    }

    // MARK: Text for tooltips

    /// The first keys of these actions, "⌘[ / ⌘]"; nil if any has none.
    func label(_ actions: ShortcutAction...) -> String? {
        let keys = actions.compactMap { self.keys($0).first?.label }
        return keys.count == actions.count ? keys.joined(separator: " / ") : nil
    }

    /// `text` with the action's key after it: "New Session (⌘N)".
    func help(_ text: String, _ action: ShortcutAction) -> String {
        label(action).map { "\(text) (\($0))" } ?? text
    }
}

extension View {
    /// The action's first key, as set in Settings.
    @MainActor
    func shortcut(_ action: ShortcutAction) -> some View {
        keyboardShortcut(ShortcutStore.shared.keys(action).first?.shortcut)
    }
}
