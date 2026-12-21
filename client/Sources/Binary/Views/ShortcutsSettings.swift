import AppKit
import SwiftUI

/// Settings ▸ Shortcuts: one switch for the ⌘+arrow shortcuts, and every
/// shortcut that can be changed.
struct ShortcutsSettings: View {
    @Environment(\.theme) private var theme
    @State private var store = ShortcutStore.shared
    @State private var recorder = ShortcutRecorder()
    @State private var message: Message?

    /// Shown under an action's row.
    private struct Message {
        var action: ShortcutAction
        var text: String
        /// Set when the key belongs to another action: Replace takes it.
        var pending: (chord: KeyChord, index: Int)?
    }

    private var groups: [(title: String, actions: [ShortcutAction])] {
        [(tr("Session"), [.newSession, .find, .searchSessions, .previousSession, .nextSession, .interrupt]),
         (tr("Effort and Model"), [.lowerEffort, .raiseEffort, .previousModel, .nextModel]),
         (tr("View"), [.toggleSidebar, .sessionInfo, .biggerText, .smallerText, .defaultTextSize, .performanceHUD]),
         (tr("Conversation"), [.previousMatch, .nextMatch, .refreshSubagent])]
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    arrowSwitch
                    ForEach(groups, id: \.title) { g in
                        VStack(alignment: .leading, spacing: 8) {
                            Text(g.title)
                                .font(theme.font(.headline))
                                .foregroundStyle(theme.c.heading)
                            VStack(spacing: 0) {
                                ForEach(g.actions) { a in
                                    if a != g.actions.first { Divider() }
                                    row(a)
                                }
                            }
                            .card(fill: theme.c.surface)
                        }
                    }
                }
                .padding(24)
                .frame(maxWidth: .infinity, alignment: .leading)
                .slimScrollers()
            }
            Divider()
            HStack {
                Text(store.overrides.isEmpty ? tr("All shortcuts are at their defaults") : tr("Changed: \(store.overrides.count)"))
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.textMuted)
                Spacer()
                Button(tr("Restore Defaults")) {
                    stop()
                    store.resetAll()
                }
                .disabled(store.overrides.isEmpty)
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 10)
        }
        .background(theme.c.background)
        .onDisappear { stop() }
    }

    private var arrowSwitch: some View {
        Toggle(isOn: Binding(get: { store.commandArrows }, set: { stop(); store.commandArrows = $0 })) {
            VStack(alignment: .leading, spacing: 3) {
                Text(tr("Use ⌘+arrows as shortcuts"))
                    .foregroundStyle(theme.c.text)
                Text(tr("By default ⌘← / ⌘→ step the effort and ⌘↑ / ⌘↓ the model. When off, they move the cursor in text fields, as elsewhere on macOS. Other shortcuts don't change."))
                    .font(theme.font(.caption))
                    .foregroundStyle(theme.c.textMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .toggleStyle(.checkbox)
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(fill: theme.c.surface)
    }

    private func row(_ action: ShortcutAction) -> some View {
        let keys = store.keys(action)
        let recording = recorder.slot?.action == action ? recorder.slot?.index : nil
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(action.title).foregroundStyle(theme.c.text)
                Spacer()
                if keys.isEmpty && recording == nil {
                    Text(tr("Off")).font(theme.font(.caption)).foregroundStyle(theme.c.textMuted)
                }
                ForEach(Array(keys.enumerated()), id: \.element) { i, k in
                    keyButton(recording == i ? nil : k.label) { record(action, i) }
                        .accessibilityLabel(tr("Change \(k.label) for \(action.title)"))
                    icon("xmark", tr("Remove \(k.label)")) {
                        stop()
                        store.remove(k, from: action)
                    }
                }
                if recording == keys.count {
                    keyButton(nil) { stop() }
                } else if keys.count < action.maxKeys {
                    icon("plus", tr("Add a shortcut")) { record(action, keys.count) }
                }
                if store.overrides[action] != nil {
                    icon("arrow.counterclockwise", tr("Restore the default")) {
                        stop()
                        if let taken = store.reset(action) {
                            message = Message(action: action, text: tr("\(taken.chord.label) is now used by “\(taken.owner.title)”. Change that first."))
                        }
                    }
                }
            }
            if let m = message, m.action == action {
                HStack(spacing: 8) {
                    Text(m.text).foregroundStyle(theme.c.warning)
                    if let p = m.pending {
                        Button(tr("Replace")) {
                            store.assign(p.chord, to: action, at: p.index)
                            message = nil
                        }
                        Button(tr("Cancel")) { message = nil }
                    }
                }
                .font(theme.font(.caption))
                .controlSize(.small)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
    }

    /// nil while it waits for the new key.
    private func keyButton(_ label: String?, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label ?? tr("Press keys…"))
                .padding(.horizontal, 8)
                .padding(.vertical, 2)
                .frame(minWidth: 34)
                .background(RoundedRectangle(cornerRadius: theme.controlRadius, style: .continuous).fill(theme.c.surfaceAlt))
                .overlay(RoundedRectangle(cornerRadius: theme.controlRadius, style: .continuous)
                    .strokeBorder(label == nil ? theme.c.focus : theme.c.borderStrong, lineWidth: label == nil ? 2 : 1))
                .foregroundStyle(theme.c.text)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func icon(_ name: String, _ help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: name)
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(theme.c.textMuted)
                .frame(width: 18, height: 18)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(help)
        .accessibilityLabel(help)
    }

    private func stop() {
        recorder.stop()
        message = nil
    }

    private func record(_ action: ShortcutAction, _ index: Int) {
        message = nil
        recorder.start(action, index) { chord in
            guard let chord, !KeyChord.reserved.contains(chord) else {
                message = Message(action: action, text: chord.map { tr("\($0.label) is reserved.") }
                    ?? tr("Use ⌘ or ⌃ with a letter, number, symbol or arrow."))
                return
            }
            if let owner = store.owner(of: chord), owner != action {
                message = Message(action: action, text: tr("\(chord.label) is used by “\(owner.title)”."), pending: (chord, index))
                return
            }
            store.assign(chord, to: action, at: index)
            if chord.isCommandArrow {
                message = Message(action: action, text: tr("\(chord.label) no longer moves the cursor in text fields."))
            }
        }
    }
}

/// Takes the next key press before the menus see it, so a key already in use
/// can be recorded.
@MainActor
@Observable
final class ShortcutRecorder {
    private(set) var slot: (action: ShortcutAction, index: Int)?
    @ObservationIgnored private var monitor: Any?

    /// `done` gets nil for a key that can't be a shortcut. Esc cancels, and so
    /// does typing in another window.
    func start(_ action: ShortcutAction, _ index: Int, done: @escaping (KeyChord?) -> Void) {
        stop()
        slot = (action, index)
        let window = NSApp.keyWindow
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self else { return event }
            self.stop()
            if let window, event.window !== window { return event }
            if event.keyCode != 53 { done(KeyChord(event: event)) }
            return nil
        }
    }

    func stop() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        slot = nil
    }
}

extension KeyChord {
    /// nil without ⌘ or ⌃, and for keys that aren't a character or an arrow.
    init?(event: NSEvent) {
        let flags = event.modifierFlags
        var modifiers: EventModifiers = []
        if flags.contains(.command) { modifiers.insert(.command) }
        if flags.contains(.control) { modifiers.insert(.control) }
        if flags.contains(.option) { modifiers.insert(.option) }
        if flags.contains(.shift) { modifiers.insert(.shift) }
        guard flags.contains(.command) || flags.contains(.control) else { return nil }
        if let arrow = [123: "left", 124: "right", 125: "down", 126: "up"][Int(event.keyCode)] {
            self.init(arrow, modifiers)
            return
        }
        // With only ⌘ applied: the plain key, in Latin letters on layouts that
        // type another script.
        guard let key = event.characters(byApplyingModifiers: .command)?.lowercased(), key.count == 1,
              let c = key.unicodeScalars.first, c.value > 0x20, c.value != 0x7F, !(0xE000...0xF8FF).contains(c.value) else { return nil }
        // ⌘= is what ⌘+ is pressed as.
        if key == "=" && modifiers.subtracting(.shift) == .command {
            self.init("+")
        } else {
            self.init(key, modifiers)
        }
    }
}
