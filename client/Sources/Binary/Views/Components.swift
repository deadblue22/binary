import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// Shared building blocks of Binary's visual language: buttons, cards, chips,
// icon tiles and text-field chrome. Everything reads `@Environment(\.theme)`.

// MARK: - Buttons

enum ButtonKind {
    case primary, secondary, ghost
}

struct ThemedButtonStyle: ButtonStyle {
    var kind: ButtonKind = .secondary
    var compact = false

    func makeBody(configuration: Configuration) -> some View {
        ThemedButton(configuration: configuration, kind: kind, compact: compact)
    }
}

extension ButtonStyle where Self == ThemedButtonStyle {
    static func themed(_ kind: ButtonKind = .secondary, compact: Bool = false) -> ThemedButtonStyle {
        ThemedButtonStyle(kind: kind, compact: compact)
    }
}

private struct ThemedButton: View {
    let configuration: ButtonStyleConfiguration
    let kind: ButtonKind
    let compact: Bool
    @Environment(\.theme) private var theme
    @Environment(\.isEnabled) private var enabled
    @State private var hover = false

    var body: some View {
        let pressed = configuration.isPressed
        let shape = RoundedRectangle(cornerRadius: theme.controlRadius, style: .continuous)
        // Primary's controls sit on a darker 2pt base that disappears when pressed.
        let lift: CGFloat = theme.tactile && kind != .ghost ? (pressed ? 0 : 2) : 0
        configuration.label
            .font(theme.font(compact ? .caption : .callout).weight(.medium))
            .lineLimit(1)
            .padding(.horizontal, compact ? 9 : 14)
            .padding(.vertical, compact ? 3.5 : 6.5)
            .foregroundStyle(foreground)
            .background {
                ZStack {
                    if theme.tactile && kind != .ghost {
                        shape.fill(base)
                    }
                    shape.fill(fill).padding(.bottom, lift)
                }
            }
            .overlay {
                if kind == .secondary && !theme.tactile {
                    shape.strokeBorder(theme.c.border)
                }
            }
            .offset(y: theme.tactile && pressed ? 1 : 0)
            .shadow(color: kind == .ghost || pressed ? .clear : theme.c.shadow, radius: 1.5, y: 1)
            .opacity(enabled ? 1 : 0.45)
            .contentShape(shape)
            .onHover { hover = $0 }
            .animation(.easeOut(duration: 0.1), value: hover)
    }

    private var foreground: Color {
        switch kind {
        case .primary: return theme.c.onAccent
        case .secondary: return theme.c.text
        case .ghost: return hover ? theme.c.text : theme.c.textMuted
        }
    }

    private var fill: Color {
        let p = configuration.isPressed
        switch kind {
        case .primary: return hover || p ? theme.c.accentHover : theme.c.accent
        case .secondary: return hover || p ? theme.c.hover : theme.c.surface
        case .ghost: return hover || p ? theme.c.hover : .clear
        }
    }

    /// The darker base of a tactile button.
    private var base: Color {
        switch kind {
        case .primary: return theme.c.accent.blend(.black, 0.28)
        default: return theme.c.borderStrong
        }
    }
}

/// A borderless icon button that highlights on hover.
struct IconButtonStyle: ButtonStyle {
    var size: CGFloat = 26
    var tint: Color? = nil

    func makeBody(configuration: Configuration) -> some View {
        IconButtonBody(configuration: configuration, size: size, tint: tint)
    }
}

private struct IconButtonBody: View {
    let configuration: ButtonStyleConfiguration
    let size: CGFloat
    let tint: Color?
    @Environment(\.theme) private var theme
    @Environment(\.isEnabled) private var enabled
    @State private var hover = false

    var body: some View {
        configuration.label
            .foregroundStyle(tint ?? (hover ? theme.c.text : theme.c.textMuted))
            .frame(minWidth: size, minHeight: size)
            .background(
                RoundedRectangle(cornerRadius: theme.controlRadius - 2, style: .continuous)
                    .fill(hover || configuration.isPressed ? theme.c.hover : .clear)
            )
            .opacity(enabled ? 1 : 0.4)
            .contentShape(Rectangle())
            .onHover { hover = $0 }
    }
}

extension ButtonStyle where Self == IconButtonStyle {
    static func icon(size: CGFloat = 26, tint: Color? = nil) -> IconButtonStyle { IconButtonStyle(size: size, tint: tint) }
}

// MARK: - Cards

struct CardModifier: ViewModifier {
    var fill: Color?
    var stroke: Color?
    var radius: CGFloat?
    var shadow = true
    @Environment(\.theme) private var theme

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius ?? theme.cardRadius, style: .continuous)
        let base = content
            .background(shape.fill(fill ?? theme.c.surface))
            .clipShape(shape)
            .overlay(shape.strokeBorder(stroke ?? theme.c.border, lineWidth: 1))
        // A shadow costs an offscreen pass per card, so only add it when asked.
        if shadow {
            base.shadow(color: theme.c.shadow, radius: theme.isPrimary ? 3 : 6, y: theme.isPrimary ? 1 : 2)
        } else {
            base
        }
    }
}

extension View {
    func card(fill: Color? = nil, stroke: Color? = nil, radius: CGFloat? = nil, shadow: Bool = true) -> some View {
        modifier(CardModifier(fill: fill, stroke: stroke, radius: radius, shadow: shadow))
    }

    /// Rounded input chrome for a `.plain` text field.
    func fieldChrome(focused: Bool = false) -> some View {
        modifier(FieldChrome(focused: focused))
    }
}

struct FieldChrome: ViewModifier {
    var focused: Bool
    @Environment(\.theme) private var theme

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: theme.controlRadius, style: .continuous)
        content
            .textFieldStyle(.plain)
            .font(theme.font(.callout))
            .foregroundStyle(theme.c.text)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(shape.fill(theme.c.input))
            .overlay(shape.strokeBorder(focused ? theme.c.focus : theme.c.border, lineWidth: focused ? 1.5 : 1))
    }
}

/// A themed single-line text field with its own focus ring.
struct ThemedField: View {
    let placeholder: String
    @Binding var text: String
    @FocusState private var focused: Bool

    var body: some View {
        PlainField(placeholder: placeholder, text: $text, focus: $focused)
            .fieldChrome(focused: focused)
    }
}

extension Theme {
    /// Placeholder text, drawn fainter than what the user types.
    func placeholder(_ s: String) -> Text {
        Text(s).foregroundColor(c.textFaint.opacity(0.75))
    }
}

/// A single-line plain text field whose placeholder we draw ourselves, so it
/// takes the theme's faint color (AppKit ignores the prompt's color here).
struct PlainField: View {
    let placeholder: String
    @Binding var text: String
    var focus: FocusState<Bool>.Binding
    @Environment(\.theme) private var theme
    /// An input method is composing text the binding doesn't have yet.
    @State private var composing = false
    @State private var composingWatcher = ComposingWatcher()

    var body: some View {
        ZStack(alignment: .leading) {
            if text.isEmpty && !composing {
                theme.placeholder(placeholder)
                    .lineLimit(1)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
            TextField("", text: $text)
                .textFieldStyle(.plain)
                .focused(focus)
                .accessibilityLabel(placeholder)
        }
        .onAppear { composingWatcher.install { composing = focus.wrappedValue && $0 } }
        .onDisappear { composingWatcher.remove() }
        .onChange(of: text) { _, _ in composing = focus.wrappedValue && ComposingWatcher.composing() }
        .onChange(of: focus.wrappedValue) { _, f in if !f { composing = false } }
    }
}

#if os(macOS)
extension View {
    /// ⇧↩ inserts a new line in a multi-line field while it has focus, like
    /// ⌥↩; plain ↩ still submits.
    func shiftReturnNewline(when focused: Bool) -> some View {
        modifier(ShiftReturnNewline(focused: focused))
    }
}

private struct ShiftReturnNewline: ViewModifier {
    let focused: Bool
    @State private var keys = NewlineKeys()

    func body(content: Content) -> some View {
        content
            .onAppear { keys.install() }
            .onDisappear { keys.remove() }
            .onChange(of: focused, initial: true) { _, f in keys.active = f }
    }
}

/// Makes ⇧↩ insert a new line. The key goes on to the field as it is, and
/// the "insert newline" command it turns into is taken before the field
/// submits on it: the input method has to see the key itself, or after a line
/// ending in Chinese it keeps that line as context and puts a space before
/// what is typed next. While an input method is composing, ↩ confirms the
/// candidate.
final class NewlineKeys {
    var active = false
    private var monitor: Any?
    private let proxy = FieldDelegateProxy()

    func install() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.active, Self.isShiftReturn(event),
                  let editor = event.window?.firstResponder as? NSTextView, !editor.hasMarkedText(),
                  let field = editor.delegate, field !== self.proxy else { return event }
            // Only while this key is handled: the field expects to be the
            // editor's delegate.
            self.proxy.inner = field
            editor.delegate = self.proxy
            DispatchQueue.main.async {
                if editor.delegate === self.proxy { editor.delegate = field }
            }
            return event
        }
    }

    func remove() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }

    deinit { remove() }

    static func isShiftReturn(_ event: NSEvent) -> Bool {
        // 36: Return, 76: keypad Enter.
        let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask).subtracting([.capsLock, .numericPad, .function])
        return (event.keyCode == 36 || event.keyCode == 76) && mods == .shift
    }
}

/// Stands in for the text field as its field editor's delegate: "insert
/// newline" from ⇧↩ inserts one, everything else goes to the field.
private final class FieldDelegateProxy: NSObject, NSTextViewDelegate {
    weak var inner: NSTextViewDelegate?

    override func responds(to selector: Selector!) -> Bool {
        super.responds(to: selector) || inner?.responds(to: selector) == true
    }

    override func forwardingTarget(for selector: Selector!) -> Any? { inner }

    func textView(_ textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        if selector == #selector(NSResponder.insertNewline(_:)),
           let event = NSApp.currentEvent, event.type == .keyDown, NewlineKeys.isShiftReturn(event) {
            // Back to the field first, so it hears about the change.
            textView.delegate = inner
            textView.insertNewlineIgnoringFieldEditor(nil)
            return true
        }
        return inner?.textView?(textView, doCommandBy: selector) ?? false
    }
}
#else
extension View {
    /// iOS: Return already inserts a new line in a multi-line field.
    func shiftReturnNewline(when focused: Bool) -> some View { self }
}
#endif

// MARK: - Layout

extension View {
    /// Lays the view out at exactly the space it is offered. Content that
    /// can't shrink further is clipped here instead of making the split view
    /// (and the whole window) wider than the screen.
    func fillAvailable() -> some View {
        GeometryReader { g in
            self.frame(width: g.size.width, height: g.size.height)
        }
    }
}

/// A text field followed by buttons on one line; when that doesn't fit, the
/// field goes above the buttons, and then the buttons stack.
struct FieldAndButtons<Field: View, Buttons: View>: View {
    var fieldMinWidth: CGFloat = 180
    @ViewBuilder let field: () -> Field
    @ViewBuilder let buttons: () -> Buttons

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                field().frame(minWidth: fieldMinWidth)
                buttons()
            }
            VStack(alignment: .leading, spacing: 8) {
                field()
                HStack(spacing: 8) { buttons() }
            }
            VStack(alignment: .leading, spacing: 8) {
                field()
                VStack(alignment: .leading, spacing: 6) { buttons() }
            }
        }
    }
}

// MARK: - Small pieces

/// Small capsule label.
struct Chip: View {
    let text: String
    var icon: String? = nil
    var tint: Color? = nil
    @Environment(\.theme) private var theme

    var body: some View {
        HStack(spacing: 4) {
            if let icon { Image(systemName: icon).imageScale(.small) }
            Text(text).lineLimit(1)
        }
        .font(theme.font(.caption).weight(.medium))
        .foregroundStyle(tint ?? theme.c.textMuted)
        .padding(.horizontal, 7)
        .padding(.vertical, 2)
        .background(Capsule().fill((tint ?? theme.c.textFaint).opacity(0.14)))
    }
}

/// A count badge, e.g. pending approvals.
struct CountBadge: View {
    let count: Int
    var tint: Color? = nil
    @Environment(\.theme) private var theme

    var body: some View {
        Text("\(count)")
            .font(theme.font(.small).weight(.semibold).monospacedDigit())
            .foregroundStyle(tint == nil ? theme.c.textMuted : Color.white)
            .padding(.horizontal, 5)
            .frame(minWidth: 18, minHeight: 16)
            .background(Capsule().fill(tint ?? theme.c.hover))
    }
}

/// An SF Symbol on a tinted rounded square.
struct IconTile: View {
    let icon: String
    var tint: Color
    var size: CGFloat = 22
    @Environment(\.theme) private var theme

    var body: some View {
        Image(systemName: icon)
            .font(.system(size: size * 0.55, weight: .medium))
            .foregroundStyle(tint)
            .frame(width: size, height: size)
            .background(RoundedRectangle(cornerRadius: size * 0.28, style: .continuous).fill(tint.opacity(0.13)))
    }
}

/// A rotating disclosure chevron.
struct Chevron: View {
    let expanded: Bool
    var color: Color? = nil
    @Environment(\.theme) private var theme

    var body: some View {
        Image(systemName: "chevron.right")
            .font(.system(size: max(9, theme.size(.small) - 1), weight: .semibold))
            .foregroundStyle(color ?? theme.c.textFaint)
            .rotationEffect(.degrees(expanded ? 90 : 0))
            .animation(.easeOut(duration: 0.15), value: expanded)
    }
}

extension Color {
    func blend(_ other: Color, _ f: CGFloat) -> Color {
        #if os(macOS)
        Color(nsColor: NSColor(name: nil) { appearance in
            var a = NSColor.clear, b = NSColor.clear
            appearance.performAsCurrentDrawingAppearance {
                a = NSColor(self).usingColorSpace(.sRGB) ?? .gray
                b = NSColor(other).usingColorSpace(.sRGB) ?? .gray
            }
            return a.blended(withFraction: f, of: b) ?? a
        })
        #else
        Color(uiColor: UIColor { traits in
            var x: (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0), y = x
            UIColor(self).resolvedColor(with: traits).getRed(&x.0, green: &x.1, blue: &x.2, alpha: &x.3)
            UIColor(other).resolvedColor(with: traits).getRed(&y.0, green: &y.1, blue: &y.2, alpha: &y.3)
            return UIColor(red: x.0 + (y.0 - x.0) * f, green: x.1 + (y.1 - x.1) * f,
                           blue: x.2 + (y.2 - x.2) * f, alpha: x.3 + (y.3 - x.3) * f)
        })
        #endif
    }
}

// MARK: - Scrollers

#if os(macOS)
extension View {
    /// Put inside a ScrollView's content: makes that scroll view use slim,
    /// auto-hiding overlay scrollers even when macOS would show the wide
    /// legacy ones (a mouse is attached or "Show scroll bars: Always").
    func slimScrollers() -> some View {
        modifier(SlimScrollersModifier())
    }
}

private struct SlimScrollersModifier: ViewModifier {
    func body(content: Content) -> some View {
        content.background(SlimScrollers())
    }
}

private struct SlimScrollers: NSViewRepresentable {
    func makeNSView(context: Context) -> ScrollerFixView { ScrollerFixView() }
    func updateNSView(_ view: ScrollerFixView, context: Context) { view.apply() }
}

final class ScrollerFixView: NSView {
    private var observer: NSObjectProtocol?

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        apply()
        if observer == nil {
            // AppKit resets the style when the system preference changes.
            observer = NotificationCenter.default.addObserver(
                forName: NSScroller.preferredScrollerStyleDidChangeNotification, object: nil, queue: .main
            ) { [weak self] _ in
                DispatchQueue.main.async { self?.apply() }
            }
        }
    }

    func apply() {
        guard let scroll = enclosingScrollView else { return }
        scroll.autohidesScrollers = true
        guard scroll.scrollerStyle != .overlay else { return }
        scroll.scrollerStyle = .overlay
        // SwiftUI sized the content for the wide scroller and only measures
        // again when the scroll view's size changes, so nudge it.
        DispatchQueue.main.async { [weak scroll] in
            guard let scroll else { return }
            let size = scroll.frame.size
            scroll.setFrameSize(NSSize(width: size.width - 1, height: size.height))
            scroll.setFrameSize(size)
        }
    }

    deinit {
        if let observer { NotificationCenter.default.removeObserver(observer) }
    }
}

/// Whether the focused text field has input-method text being composed. A
/// SwiftUI binding only sees text once it is committed, so a placeholder keyed
/// on the binding stays visible over composing text without this.
@MainActor
final class ComposingWatcher {
    private var monitor: Any?
    private var observer: NSObjectProtocol?

    func install(_ update: @escaping (Bool) -> Void) {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            // After the key is handled, the marked text reflects it.
            DispatchQueue.main.async { update(Self.composing(in: event.window)) }
            return event
        }
        // Dictation sets marked text without any key press; the field's
        // storage still changes, so watch that too.
        observer = NotificationCenter.default.addObserver(
            forName: NSTextStorage.didProcessEditingNotification, object: nil, queue: .main
        ) { note in
            MainActor.assumeIsolated {
                guard let view = NSApp.keyWindow?.firstResponder as? NSTextView,
                      note.object as? NSTextStorage === view.textStorage else { return }
                DispatchQueue.main.async { update(view.hasMarkedText()) }
            }
        }
    }

    static func composing(in window: NSWindow? = nil) -> Bool {
        ((window ?? NSApp.keyWindow)?.firstResponder as? NSTextView)?.hasMarkedText() ?? false
    }

    func remove() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        if let observer { NotificationCenter.default.removeObserver(observer) }
        monitor = nil
        observer = nil
    }
}
#else
extension View {
    /// iOS scroll indicators are slim and auto-hiding already.
    func slimScrollers() -> some View { self }
}

/// iOS: a text field's binding already holds the text being composed, so
/// there is nothing to watch.
@MainActor
final class ComposingWatcher {
    func install(_ update: @escaping (Bool) -> Void) {}
    static func composing() -> Bool { false }
    func remove() {}
}
#endif

// MARK: - Screen popover

#if os(macOS)
/// A popover AppKit shows from a view, on the side we choose. SwiftUI's
/// `.popover` leaves the side to AppKit, which measures against the whole
/// screen: from the composer bar, right above a Dock that isn't hidden, it
/// overlapped the button and ran off the bottom whatever `arrowEdge` said.
@MainActor
final class ScreenPopover: NSObject, NSPopoverDelegate {
    /// Every copy of the view it opens from that is in a window.
    fileprivate let anchors = NSHashTable<NSView>.weakObjects()
    private var popover: NSPopover?
    private var onClose: (() -> Void)?

    /// The copy of the view on screen. A bar laid out by ViewThatFits holds
    /// two, both in the window, and changing the server rebuilds them in
    /// either order: the one the click landed in is the one shown.
    private var view: NSView? {
        let shown = anchors.allObjects.filter {
            $0.window != nil && !$0.isHiddenOrHasHiddenAncestor && !$0.visibleRect.isEmpty
        }
        if let event = NSApp.currentEvent, event.type == .leftMouseDown || event.type == .leftMouseUp,
           let hit = shown.first(where: {
               $0.window == event.window && $0.bounds.contains($0.convert(event.locationInWindow, from: nil))
           }) {
            return hit
        }
        return shown.first ?? anchors.allObjects.first { $0.window != nil }
    }

    /// Points between `view` and the top and bottom of the screen's
    /// visible frame, which leaves out the menu bar and the Dock.
    private func space(around view: NSView) -> (above: CGFloat, below: CGFloat)? {
        guard let window = view.window, let screen = window.screen else { return nil }
        let rect = window.convertToScreen(view.convert(view.bounds, to: nil))
        let visible = screen.visibleFrame
        return (visible.maxY - rect.maxY, rect.minY - visible.minY)
    }

    /// Opens below the view when `tallest` fits there, else on the roomier
    /// side; `content` gets the height it must stay within on that side.
    func show<Content: View>(tallest: CGFloat, onClose: @escaping () -> Void,
                             content: (CGFloat) -> Content) {
        guard popover == nil else { return }
        guard let view, let room = space(around: view) else { onClose(); return }
        let arrow: CGFloat = 24
        let below = room.below >= tallest + arrow || room.below >= room.above
        let host = NSHostingController(rootView: content((below ? room.below : room.above) - arrow))
        host.sizingOptions = .preferredContentSize
        let p = NSPopover()
        p.behavior = .transient
        p.contentViewController = host
        p.delegate = self
        popover = p
        self.onClose = onClose
        // The edge is in the view's own coordinates; this one isn't flipped.
        p.show(relativeTo: view.bounds, of: view, preferredEdge: below ? .minY : .maxY)
        // Key from the start, so its search field takes typing and its
        // shortcuts and the first click on a row reach it, not the window under it.
        host.view.window?.makeKey()
    }

    func close() { popover?.performClose(nil) }

    func popoverDidClose(_ notification: Notification) {
        popover = nil
        let done = onClose
        onClose = nil
        done?()
    }
}

extension View {
    /// Makes this view the one `popover` opens from.
    func popoverAnchor(_ popover: ScreenPopover) -> some View {
        background(PopoverAnchorView(popover: popover))
    }
}

private struct PopoverAnchorView: NSViewRepresentable {
    let popover: ScreenPopover
    func makeNSView(context: Context) -> AnchorNSView { AnchorNSView(popover: popover) }
    func updateNSView(_ view: AnchorNSView, context: Context) {}
}

final class AnchorNSView: NSView {
    private let popover: ScreenPopover

    init(popover: ScreenPopover) {
        self.popover = popover
        super.init(frame: .zero)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil { popover.anchors.add(self) } else { popover.anchors.remove(self) }
    }
}
#endif

/// The `[status]` a title leads with, as a chip before the rest of it: tinted
/// while still open, quiet once done, so rows waiting on something stand out.
/// Marks a done session that changed since the user last looked at it, at
/// the row's end. In the accent color: the red status dot means an error.
struct UnseenDot: View {
    var lit = false
    @Environment(\.theme) private var theme

    var body: some View {
        Circle().fill(lit ? theme.c.selectionText : theme.c.accent)
            .frame(width: 6, height: 6)
            .help(tr("Changed since you last looked"))
            .accessibilityLabel(tr("Changed since you last looked"))
    }
}

/// While this view shows session `id` with the app in front, tells its
/// server the user has seen it: on opening it and after each change.
struct MarksSeen: ViewModifier {
    let conn: ServerConnection
    let id: String
    #if os(macOS)
    @State private var appActive = NSApplication.shared.isActive
    private var active: Bool { appActive }
    #else
    @Environment(\.scenePhase) private var phase
    private var active: Bool { phase == .active }
    #endif

    private struct Key: Equatable {
        var id: String
        var updatedAt: Date?
        var seenAt: Date?
        var active: Bool
    }

    func body(content: Content) -> some View {
        let s = conn.sessions[id]
        content
            .task(id: Key(id: id, updatedAt: s?.updatedAt, seenAt: s?.seenAt, active: active)) {
                guard active, conn.sessions[id]?.isUnseen == true else { return }
                // Settles first: a running turn changes it every few seconds.
                try? await Task.sleep(for: .seconds(1.5))
                guard !Task.isCancelled else { return }
                await conn.markSeen(id)
            }
            #if os(macOS)
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in appActive = true }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in appActive = false }
            #endif
    }
}

extension View {
    func marksSeen(_ conn: ServerConnection, _ id: String) -> some View {
        modifier(MarksSeen(conn: conn, id: id))
    }
}

struct StatusChip: View {
    let status: TitleStatus
    var lit = false
    @Environment(\.theme) private var theme

    var body: some View {
        let tint = status.isDone ? theme.c.textFaint : theme.c.statusChip
        // Short enough that the subject still shows; the tooltip has it all.
        Text(status.status.count > 18 ? String(status.status.prefix(17)) + "…" : status.status)
            .font(theme.font(.small).weight(.medium))
            .foregroundStyle(lit ? theme.c.selectionText : tint)
            .lineLimit(1)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(RoundedRectangle(cornerRadius: theme.chipRadius, style: .continuous)
                .fill(lit ? theme.c.selectionText.opacity(0.18) : tint.opacity(status.isDone ? 0.10 : theme.isPrimary ? 0.15 : 0.16)))
            .fixedSize()
            .help(status.isDone ? tr("Status: \(status.status)") : tr("Open status: \(status.status). Show → Follow-up lists every session like this."))
    }
}
