import SwiftUI
#if os(iOS)
import UIKit
#endif

// On iPhone and iPad a tap outside the text being edited puts the keyboard
// away, as in Messages. SwiftUI has no such behavior of its own, and a tap
// gesture on the transcript wouldn't see taps on its text (each message is a
// UITextView that takes them), so a recognizer on the window watches every
// tap without taking it: links, buttons and selection still get theirs.
//
// The message box and what belongs to it (the controls under it, the slash
// command list over it) mark themselves with `.keepsKeyboard(while:)`, so
// sending, attaching or picking a command leaves the keyboard up.

extension View {
    /// While `active`, taps inside this view don't put the keyboard away.
    /// Does nothing on macOS.
    func keepsKeyboard(while active: Bool = true) -> some View {
        #if os(iOS)
        modifier(KeepsKeyboard(active: active))
        #else
        self
        #endif
    }
}

#if os(iOS)
private struct KeepsKeyboard: ViewModifier {
    let active: Bool
    @State private var id = UUID()
    @State private var frame: CGRect?

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGRect.self, of: { $0.frame(in: .global) }) { f in
                frame = f
                publish()
            }
            .onChange(of: active) { _, _ in publish() }
            .onDisappear { KeyboardDismisser.shared.keep[id] = nil }
    }

    private func publish() {
        KeyboardDismisser.shared.keep[id] = active ? frame : nil
    }
}

/// Watches taps in every window the app shows and ends editing when one
/// lands outside the text being edited and outside the regions kept.
@MainActor
final class KeyboardDismisser: NSObject, UIGestureRecognizerDelegate {
    static let shared = KeyboardDismisser()
    /// Regions, in window coordinates, where a tap keeps the keyboard.
    var keep: [UUID: CGRect] = [:]
    /// The on-screen keyboard is showing. Only then does a tap end editing:
    /// otherwise it would also drop a selection in the transcript (whose
    /// text view is first responder then) as its Copy menu is tapped, or
    /// take focus back from a box a tap had just focused.
    private var keyboardUp = false
    private var observers: [NSObjectProtocol] = []

    /// Covers the windows there are now and any that become key later
    /// (another scene on iPad, a window created after launch).
    func start() {
        guard observers.isEmpty else { return }
        let center = NotificationCenter.default
        observers = [
            center.addObserver(forName: UIWindow.didBecomeKeyNotification, object: nil, queue: .main) { note in
                MainActor.assumeIsolated {
                    if let w = note.object as? UIWindow { KeyboardDismisser.shared.attach(w) }
                }
            },
            center.addObserver(forName: UIResponder.keyboardWillShowNotification, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { KeyboardDismisser.shared.keyboardUp = true }
            },
            center.addObserver(forName: UIResponder.keyboardWillHideNotification, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { KeyboardDismisser.shared.keyboardUp = false }
            },
        ]
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            scene.windows.forEach(attach)
        }
    }

    private func attach(_ window: UIWindow) {
        // The app's own windows, not the ones the system adds above them
        // for the keyboard and edit menus.
        guard window.windowLevel == .normal,
              !(window.gestureRecognizers ?? []).contains(where: { $0.delegate === self }) else { return }
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped(_:)))
        tap.cancelsTouchesInView = false
        tap.delaysTouchesBegan = false
        tap.delaysTouchesEnded = false
        tap.delegate = self
        window.addGestureRecognizer(tap)
    }

    @objc private func tapped(_ tap: UITapGestureRecognizer) {
        guard tap.state == .ended, let window = tap.view as? UIWindow else { return }
        let point = tap.location(in: window)
        guard !keep.values.contains(where: { $0.contains(point) }) else { return }
        window.endEditing(true)
    }

    func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool { keyboardUp }

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard keyboardUp else { return false }
        var view = touch.view
        while let v = view {
            // On a text field or text view being edited: the tap moves the caret.
            if v is UITextField || (v as? UITextView)?.isEditable == true { return false }
            // In an alert: its text field belongs to it, so leave it be.
            if v.next is UIAlertController { return false }
            view = v.superview
        }
        return true
    }

    /// Never in the way of the gestures the views have.
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        true
    }
}
#endif
