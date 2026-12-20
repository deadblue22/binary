import SwiftUI
#if os(macOS)
import AppKit
#endif

/// Development hooks driven by environment variables, used to check the UI
/// without screen recording:
///   BINARY_SELECT=<session id>     select that session on the first server
///   BINARY_SNAPSHOT=<file.png>     render the main window to a PNG
///   BINARY_SNAPSHOT_DELAY=<sec>    wait before rendering (default 4)
///   BINARY_SNAPSHOT_QUIT=1         quit after rendering
///   BINARY_SNAPSHOT_MODE=screen    capture what is actually on screen (works with the
///                                  split view, shows views that failed to redraw)
///   BINARY_SNAPSHOT_MODE=composite like screen, but one image of the main window with
///                                  its popovers and sheets on top
///   BINARY_NEW_SESSION=1|child     open the New Session sheet (child: of the selected session)
///   BINARY_SELECT_AGENT=<agent id> with BINARY_SELECT: open that subagent
///   BINARY_SELECT_SERVER=<n>       BINARY_SELECT applies to the n-th server (0-based)
///   BINARY_WINDOW=<w>x<h>          resize the main window
///   BINARY_ACTIVATE=1              bring the app to the front after launch (for UI tests)
///   BINARY_CLICKS=<x,y|x,y|…>      after 5 s (BINARY_CLICKS_DELAY), click these points of the main
///                                  window (points from its top left), 0.5 s apart; "s:dy" scrolls
///                                  the transcript dy points toward its start instead, "w:n" turns
///                                  a mouse wheel n notches over it, "d:x,y>x2,y2" drags from one point to the other
///   BINARY_SETTINGS=1              open the settings window (rendered too)
///   BINARY_FLAT=1                  sidebar without split-view vibrancy
///   BINARY_SCROLL_TOP=1            open transcripts at the top
///   BINARY_EXPAND_TOOLS=1          show tool cards expanded
///   BINARY_SET_LANGUAGE=en|zh      switch the UI language 2 s after launch
///   BINARY_SET_ARROWS=0|0,1        turn the ⌘+arrow shortcuts off (then on again) from 2 s after launch
///   BINARY_TOGGLE_INSPECTOR=1      toggle the info panel 2.5 s after launch
///   BINARY_ATTACH=<a.png,b.jpg>    put these images in the composer
///   BINARY_SEND_TEXT=<text>        type this in the composer and press return
///   BINARY_KEYS=<steps>            after 3 s, feed the focused field steps split by "|":
///                                  ⇧↩, ↩, ⇥, ↑, ↓, ⎋, ⌘[, ⌘], ⌘←, mark:<text> (input-method candidates), or text
///   BINARY_EFFORT_PANEL=1          open the effort panel 2.5 s after launch
///   BINARY_LOAD_OLDER=1            fetch earlier messages 2.5 s after a session opens
///   BINARY_PROJECT_PICKER=1        with BINARY_NEW_SESSION: open the project list
///   BINARY_PROJECT_SERVER=<n>      with BINARY_PROJECT_PICKER: start on the n-th server's folders
///   BINARY_EDIT_PROJECT=new|current with BINARY_NEW_SESSION: open the project editor
///   BINARY_PREVIEW=<path>          with BINARY_SELECT: preview that file (relative to its folder)
///   BINARY_MOVE=<id>=<group>       move a session into a group (PATCH tag) after 2 s
///   BINARY_TIMING=1                print how long opening a session takes
///   BINARY_SCROLL_BENCH=<pages>    load that many older pages, show every row, then scroll
///                                  the transcript and print the time each step takes
///   BINARY_SCROLL_BENCH_RANGE=<pt> with BINARY_SCROLL_BENCH: scroll only that far from the end
///   BINARY_SCROLL_BENCH_STEP=<pt>  with BINARY_SCROLL_BENCH: scroll this far per tick (default 40)
///   BINARY_SWITCH_BENCH=<n>        open the first n sessions of the sidebar in turn, twice, and
///                                  print the main thread's time for each switch (with
///                                  BINARY_TIMING, also each stall over 40 ms)
///   BINARY_LOG=1                   trace sidebar reveal and redirect steps on stderr
///   BINARY_FIND=<query>            after 3 s, find this text in the open conversation (⌘F)
///   BINARY_AX_DUMP=<file>          after 6 s, write the transcript's accessibility tree (what VoiceOver
///                                  reads) to this file; BINARY_AX_PRESS=<label> presses that button first
///   BINARY_SEARCH=<query>          type a query into the sidebar search
///   BINARY_OPEN_MATCH=1            with BINARY_SEARCH: open the first message that matched
///   BINARY_BENCH_SCENARIO=<file>   run the rendering benchmark instead of the app (no servers,
///                                  no settings; see Bench/BenchRunner.swift and bench/SPEC.md)
/// A text dump of client state (servers, menus, scroll views) is written next
/// to the snapshot as <file.png>.txt.
@MainActor
enum DebugHooks {
    static let env = ProcessInfo.processInfo.environment
    static let flatLayout = env["BINARY_FLAT"] == "1"
    static let scrollTop = env["BINARY_SCROLL_TOP"] == "1"
    static let expandTools = env["BINARY_EXPAND_TOOLS"] == "1"
    static let openSettings = env["BINARY_SETTINGS"] == "1"
    static let timing = env["BINARY_TIMING"] == "1"
    static var openStarted: Date?

    static func log(_ what: @autoclosure () -> String) {
        guard env["BINARY_LOG"] == "1" else { return }
        FileHandle.standardError.write(Data("log \(what())\n".utf8))
    }

    static func err(_ s: String) { FileHandle.standardError.write(Data((s + "\n").utf8)) }

    static func mark(_ what: String) {
        guard timing, let t = openStarted else { return }
        FileHandle.standardError.write(Data("timing \(what) \(Int(Date().timeIntervalSince(t) * 1000))ms\n".utf8))
    }

    #if os(macOS)
    static func run(store: ServerStore, nav: Navigation, appearance: AppearanceStore) {
        if env["BINARY_TOGGLE_INSPECTOR"] == "1" {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { appearance.showInspector.toggle() }
        }
        if let l = env["BINARY_SET_LANGUAGE"].flatMap(AppLanguage.init(rawValue:)) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { appearance.language = l }
        }
        for (i, v) in (env["BINARY_SET_ARROWS"] ?? "").split(separator: ",").enumerated() {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2 + Double(i) * 0.5) { ShortcutStore.shared.commandArrows = v == "1" }
        }
        let index = Int(env["BINARY_SELECT_SERVER"] ?? "") ?? 0
        if let id = env["BINARY_SELECT"], store.servers.indices.contains(index) {
            let server = store.servers[index].id
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                nav.selection = SessionRef(server: server, session: id, agent: env["BINARY_SELECT_AGENT"])
            }
        }
        if let move = env["BINARY_MOVE"]?.split(separator: "=", maxSplits: 1).map(String.init), move.count == 2,
           store.servers.indices.contains(index) {
            let server = store.servers[index].id
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                Task {
                    do { try await store.connection(server)?.setGroup([move[0]], move[1]) } catch { print("move failed: \(error)") }
                }
            }
        }
        if let query = env["BINARY_FIND"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                nav.transcriptSearchRequest += 1
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { feed(query) }
            }
        }
        if let file = env["BINARY_AX_DUMP"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { axDump(to: file) }
        }
        if let keys = env["BINARY_KEYS"] {
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                for step in keys.split(separator: "|").map(String.init) {
                    feed(step)
                    try? await Task.sleep(nanoseconds: 200_000_000)
                }
            }
        }
        if let size = env["BINARY_WINDOW"]?.split(separator: "x").compactMap({ Double($0) }), size.count == 2 {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                guard let w = NSApp.windows.first(where: { $0.isVisible && $0.contentView != nil }) else { return }
                var f = w.frame
                f.origin.y += f.height - size[1]
                f.size = NSSize(width: size[0], height: size[1])
                w.setFrame(f, display: true)
            }
        }
        if let clicks = env["BINARY_CLICKS"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + (Double(env["BINARY_CLICKS_DELAY"] ?? "") ?? 5)) { click(clicks) }
        }
        if env["BINARY_ACTIVATE"] == "1" {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                NSApp.activate(ignoringOtherApps: true)
                NSApp.windows.first { $0.isVisible && $0.contentView != nil }?.makeKeyAndOrderFront(nil)
            }
        }

        if env["BINARY_NEW_SESSION"] == "1" {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { nav.newSession() }
        } else if env["BINARY_NEW_SESSION"] == "child" {
            // A child of the session picked with BINARY_SELECT.
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                if let s = nav.selection { nav.newChildSession(of: s) }
            }
        }
        if let path = env["BINARY_PREVIEW"] {
            // Preview a file of the session picked with BINARY_SELECT.
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                if let s = nav.selection { nav.filePreview = FilePreviewRequest(server: s.server, session: s.session, path: path) }
            }
        }
        if let n = Int(env["BINARY_SWITCH_BENCH"] ?? "") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { switchBench(nav: nav, count: n) }
        }
        guard let out = env["BINARY_SNAPSHOT"] else { return }
        let delay = Double(env["BINARY_SNAPSHOT_DELAY"] ?? "") ?? 4
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
            snapshot(to: out)
            try? dump(store: store, nav: nav).write(toFile: out + ".txt", atomically: true, encoding: .utf8)
            if env["BINARY_SNAPSHOT_QUIT"] == "1" {
                NSApp.terminate(nil)
                // An open popover or sheet can refuse a normal quit; this is a test run.
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) { exit(0) }
            }
        }
    }

    /// BINARY_CLICKS: mouse clicks and wheel scrolls sent through the main
    /// window as if from the user, without bringing the app to the front.
    static func click(_ steps: String) {
        guard let w = NSApp.windows.first(where: { $0.isVisible && $0.contentView != nil }) else { return err("clicks: no window") }
        var delay = 0.0
        for step in steps.split(separator: "|").map(String.init) {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                if step.hasPrefix("w:"), let notches = Int32(step.dropFirst(2)) {
                    // A mouse wheel turned by this many notches over the transcript.
                    func scrollViews(_ v: NSView) -> [NSScrollView] {
                        ((v as? NSScrollView).map { [$0] } ?? []) + v.subviews.flatMap(scrollViews)
                    }
                    guard let root = w.contentView, let sv = scrollViews(root).first(where: { $0.documentView is TranscriptTableView || $0.documentView is NativeDocumentView }),
                          let e = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: notches, wheel2: 0, wheel3: 0),
                          let ns = NSEvent(cgEvent: e) else { return }
                    let before = sv.contentView.bounds.minY
                    sv.scrollWheel(with: ns)
                    let after = sv.contentView.bounds.minY
                    var path: [Int] = []
                    for i in 1...6 {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05 * Double(i)) {
                            path.append(Int(sv.contentView.bounds.minY))
                            if i == 6 { log("wheel \(notches): \(Int(before)) -> \(Int(after)) -> \(path)") }
                        }
                    }
                    return
                }
                if step.hasPrefix("s:"), let dy = Double(step.dropFirst(2)) {
                    // The transcript (else the tallest scroll view), moved by dy toward its start.
                    func scrollViews(_ v: NSView) -> [NSScrollView] {
                        ((v as? NSScrollView).map { [$0] } ?? []) + v.subviews.flatMap(scrollViews)
                    }
                    guard let root = w.contentView else { return }
                    let all = scrollViews(root)
                    guard let sv = all.first(where: { $0.documentView is TranscriptTableView || $0.documentView is NativeDocumentView })
                            ?? all.max(by: { ($0.documentView?.frame.height ?? 0) < ($1.documentView?.frame.height ?? 0) }),
                          let doc = sv.documentView else { return }
                    var o = sv.contentView.bounds.origin
                    o.y = doc.isFlipped ? max(0, o.y - dy) : o.y + dy
                    sv.contentView.scroll(to: o)
                    sv.reflectScrolledClipView(sv.contentView)
                    log("scroll \(dy) \(type(of: doc)) to \(Int(sv.contentView.bounds.minY)) of \(Int(doc.frame.height))")
                    return
                }
                if step.hasPrefix("d:") {
                    // A drag (selecting text): down, moves, up, as the window would get them.
                    let pts = step.dropFirst(2).split(separator: ">").map { $0.split(separator: ",").compactMap { Double($0) } }
                    guard pts.count == 2, pts.allSatisfy({ $0.count == 2 }) else { return }
                    let a = NSPoint(x: pts[0][0], y: w.frame.height - pts[0][1]), b = NSPoint(x: pts[1][0], y: w.frame.height - pts[1][1])
                    func send(_ type: NSEvent.EventType, _ p: NSPoint) {
                        if let e = NSEvent.mouseEvent(with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                      windowNumber: w.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1) {
                            w.postEvent(e, atStart: false)
                        }
                    }
                    send(.leftMouseDown, a)
                    for k in 1...8 { send(.leftMouseDragged, NSPoint(x: a.x + (b.x - a.x) * CGFloat(k) / 8, y: a.y + (b.y - a.y) * CGFloat(k) / 8)) }
                    send(.leftMouseUp, b)
                    log("drag \(step)")
                    return
                }
                let xy = step.split(separator: ",").compactMap { Double($0) }
                guard xy.count == 2 else { return }
                let p = NSPoint(x: xy[0], y: w.frame.height - xy[1])
                for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                    if let e = NSEvent.mouseEvent(with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                  windowNumber: w.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1) {
                        w.sendEvent(e)
                    }
                }
                let hit = w.contentView?.superview?.hitTest(p) ?? w.contentView?.hitTest(p)
                log("click \(step) on \(hit.map { String(describing: type(of: $0)) } ?? "nothing")")
            }
            delay += 0.5
        }
    }

    /// BINARY_AX_DUMP: the transcript's accessibility tree as AppKit gives it to VoiceOver, one element a line.
    static func axDump(to file: String) {
        func scrollViews(_ v: NSView) -> [NSScrollView] {
            ((v as? NSScrollView).map { [$0] } ?? []) + v.subviews.flatMap(scrollViews)
        }
        guard let w = NSApp.windows.first(where: { $0.isVisible && $0.contentView != nil }), let root = w.contentView,
              let sv = scrollViews(root).first(where: { $0.documentView is TranscriptTableView || $0.documentView is NativeDocumentView })
        else { return err("ax: no transcript") }
        var lines: [String] = []
        var pressed = false
        func walk(_ e: Any, _ depth: Int) {
            guard depth < 40 else { return }
            // Views and elements answer the same questions; asked of each as its own kind.
            let isElement: Bool, roleValue: NSAccessibility.Role?, label: String?, rawValue: Any?, expandedValue: Bool, children: [Any]
            let press: () -> Bool
            if let v = e as? NSView {
                (isElement, roleValue, label, rawValue, expandedValue, children) =
                    (v.isAccessibilityElement(), v.accessibilityRole(), v.accessibilityLabel(), v.accessibilityValue(), v.isAccessibilityExpanded(), v.accessibilityChildren() ?? [])
                press = { v.accessibilityPerformPress() }
            } else if let x = e as? NSAccessibilityElement {
                (isElement, roleValue, label, rawValue, expandedValue, children) =
                    (x.isAccessibilityElement(), x.accessibilityRole(), x.accessibilityLabel(), x.accessibilityValue(), x.isAccessibilityExpanded(), x.accessibilityChildren() ?? [])
                press = { x.accessibilityPerformPress() }
            } else {
                return
            }
            let role = roleValue?.rawValue ?? "-"
            let value = rawValue as? String
            var text = [label, value].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " = ")
            if text.count > 120 { text = String(text.prefix(120)) + "…" }
            let button = role == NSAccessibility.Role.button.rawValue
            let expanded = expandedValue ? " (expanded)" : ""
            if isElement || !text.isEmpty {
                lines.append(String(repeating: "  ", count: depth) + "\(role) \(String(describing: type(of: e)).prefix(40)): \(text)\(expanded)")
            }
            if !pressed, button, let target = env["BINARY_AX_PRESS"], label == target {
                pressed = true
                _ = press()
                lines.append(String(repeating: "  ", count: depth) + "  pressed")
            }
            for c in children { walk(c, depth + 1) }
        }
        walk(sv, 0)
        try? lines.joined(separator: "\n").write(toFile: file, atomically: true, encoding: .utf8)
    }

    /// BINARY_SCROLL_BENCH: scrolls the tallest scroll view of the main window
    /// 40 pt (BINARY_SCROLL_BENCH_STEP) per 120 Hz tick, to the top and back (or within
    /// BINARY_SCROLL_BENCH_RANGE of the end, three times), and prints the main
    /// thread's CPU time per step: scrolling, layout and display.
    static func scrollBench() {
        func scrollViews(_ v: NSView) -> [NSScrollView] {
            ((v as? NSScrollView).map { [$0] } ?? []) + v.subviews.flatMap(scrollViews)
        }
        guard let root = NSApp.windows.first(where: { $0.isVisible && $0.contentView != nil })?.contentView,
              let sv = scrollViews(root).max(by: { ($0.documentView?.frame.height ?? 0) < ($1.documentView?.frame.height ?? 0) }),
              let doc = sv.documentView else { return err("bench: no scroll view") }
        let maxY = doc.frame.height - sv.contentView.bounds.height
        let flipped = doc.isFlipped
        let range = Double(env["BINARY_SCROLL_BENCH_RANGE"] ?? "").map { CGFloat($0) }
        let lo: CGFloat = range.map { flipped ? max(0, maxY - $0) : 0 } ?? 0
        let hi: CGFloat = range.map { flipped ? maxY : min(maxY, $0) } ?? maxY
        var laps = range == nil ? 1 : 3
        var y = flipped ? maxY : 0
        var up = true
        var work: [Double] = []
        var phases = [0.0, 0.0, 0.0, 0.0]
        func cpu() -> Double { Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)) / 1e6 }
        var views = 0
        func count(_ v: NSView) { views += 1; v.subviews.forEach(count) }
        count(doc)
        err("bench: content \(Int(doc.frame.height))pt, \(views) views")
        let step = CGFloat(Double(env["BINARY_SCROLL_BENCH_STEP"] ?? "") ?? 40)
        Timer.scheduledTimer(withTimeInterval: 1.0 / 120, repeats: true) { t in
            MainActor.assumeIsolated {
                let toward: CGFloat = flipped == up ? -step : step
                y += toward
                if y < lo || y > hi {
                    y = min(max(y, lo), hi)
                    if up {
                        up = false
                    } else {
                        laps -= 1
                        up = true
                    }
                    if laps == 0 {
                        t.invalidate()
                        let w = work.sorted()
                        err(String(format: "bench: %d steps, ms per step avg %.2f p50 %.2f p95 %.2f max %.1f, over 8 ms %d",
                                   w.count, w.reduce(0, +) / Double(w.count), w[w.count / 2], w[w.count * 95 / 100],
                                   w.last ?? 0, w.filter { $0 > 8 }.count))
                        let n = Double(w.count)
                        err(String(format: "bench: ms per step: scroll %.2f layout %.2f display %.2f commit %.2f",
                                   phases[0] / n, phases[1] / n, phases[2] / n, phases[3] / n))
                        if env["BINARY_SNAPSHOT_QUIT"] == "1" { exit(0) }
                        return
                    }
                }
                let t0 = cpu()
                sv.contentView.scroll(to: NSPoint(x: 0, y: y))
                sv.reflectScrolledClipView(sv.contentView)
                let t1 = cpu()
                sv.window?.layoutIfNeeded()
                let t2 = cpu()
                sv.window?.displayIfNeeded()
                let t3 = cpu()
                CATransaction.flush()
                work.append(cpu() - t0)
                phases[0] += t1 - t0; phases[1] += t2 - t1; phases[2] += t3 - t2; phases[3] += cpu() - t3
            }
        }
    }

    /// BINARY_SWITCH_BENCH: picks sessions one after another, 1.5 s apart,
    /// and prints per switch the main thread's CPU time for the first frame
    /// (selection, layout, display) and for the whole 1.5 s, and the longest
    /// time the main thread didn't get to a 2 ms timer. The summary covers
    /// the second pass, when the transcripts are in memory.
    static func switchBench(nav: Navigation, count: Int) {
        let refs = Array(nav.visibleOrder.prefix(count))
        guard !refs.isEmpty, let w = NSApp.windows.first(where: { $0.isVisible && $0.contentView != nil }) else {
            return err("switch: no sessions")
        }
        func cpu() -> Double { Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)) / 1e6 }
        var last = CACurrentMediaTime()
        var stall = 0.0
        let beat = Timer(timeInterval: 0.002, repeats: true) { _ in
            MainActor.assumeIsolated {
                let now = CACurrentMediaTime()
                if timing, now - last > 0.04, let t = openStarted {
                    err(String(format: "  stall %.0f ms ending at +%.0f ms", (now - last) * 1000, Date().timeIntervalSince(t) * 1000))
                }
                stall = max(stall, now - last)
                last = now
            }
        }
        RunLoop.main.add(beat, forMode: .common)
        var firsts: [Double] = [], totals: [Double] = [], stalls: [Double] = []
        var step = 0
        func next() {
            let pass = step / refs.count
            if pass == 2 {
                beat.invalidate()
                for (name, v) in [("first frame", firsts), ("1.5 s total", totals), ("longest stall", stalls)] {
                    let s = v.sorted()
                    err(String(format: "switch: %@ ms avg %.1f p50 %.1f max %.1f", name, s.reduce(0, +) / Double(s.count), s[s.count / 2], s.last ?? 0))
                }
                if env["BINARY_SNAPSHOT_QUIT"] == "1" { exit(0) }
                return
            }
            let ref = refs[step % refs.count]
            step += 1
            let t0 = cpu()
            // As a click on its sidebar row.
            nav.pick(ref)
            w.layoutIfNeeded()
            w.displayIfNeeded()
            CATransaction.flush()
            let first = cpu() - t0
            last = CACurrentMediaTime()
            stall = 0
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                let total = cpu() - t0, longest = max(stall, CACurrentMediaTime() - last) * 1000
                err(String(format: "switch: pass %d %@ first %.1f ms, total %.1f ms, stall %.1f ms", pass + 1, String(ref.session.prefix(8)), first, total, longest))
                if pass == 1 { firsts.append(first); totals.append(total); stalls.append(longest) }
                next()
            }
        }
        next()
    }

    /// One BINARY_KEYS step. Keys go through the event queue (and so through
    /// local monitors); text and candidates go straight to the field editor.
    static func feed(_ step: String) {
        // The frontmost window: a sheet when one is open.
        guard let w = NSApp.orderedWindows.first(where: \.isVisible) else { return }
        func key(_ chars: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags = []) {
            for type in [NSEvent.EventType.keyDown, .keyUp] {
                if let e = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
                                            windowNumber: w.windowNumber, context: nil, characters: chars,
                                            charactersIgnoringModifiers: chars, isARepeat: false, keyCode: code) {
                    NSApp.postEvent(e, atStart: false)
                }
            }
        }
        switch step {
        case "⇧↩": return key("\r", 36, .shift)
        case "↩": return key("\r", 36)
        case "⇥": return key("\t", 48)
        case "↑": return key("\u{F700}", 126, [.numericPad, .function])
        case "↓": return key("\u{F701}", 125, [.numericPad, .function])
        case "⎋": return key("\u{1B}", 53)
        case "⌘[": return key("[", 33, .command)
        case "⌘]": return key("]", 30, .command)
        case "⌘←": return key("\u{F702}", 123, [.command, .numericPad, .function])
        default: break
        }
        guard let editor = w.firstResponder as? NSTextView else {
            log("keys: no focused text field for \(step)")
            return
        }
        let none = NSRange(location: NSNotFound, length: 0)
        switch step {
        case let s where s.hasPrefix("mark:"):
            let t = String(s.dropFirst(5))
            editor.setMarkedText(t, selectedRange: NSRange(location: t.utf16.count, length: 0), replacementRange: none)
        default:
            editor.insertText(step, replacementRange: none)
        }
    }

    /// BINARY_SNAPSHOT_MODE=screen: capture what the window server actually
    /// shows for our own window (no forced redraw), via CGWindowListCreateImage
    /// looked up at runtime since the SDK marks it unavailable.
    static func screenImage(_ window: NSWindow) -> Data? {
        typealias Fn = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?
        guard let h = dlopen(nil, RTLD_NOW), let sym = dlsym(h, "CGWindowListCreateImage") else { return nil }
        let fn = unsafeBitCast(sym, to: Fn.self)
        guard let img = fn(.null, 1 << 3, UInt32(window.windowNumber), 1 | (1 << 3))?.takeRetainedValue() else { return nil }
        return NSBitmapImageRep(cgImage: img).representation(using: .png, properties: [:])
    }

    /// BINARY_SNAPSHOT_MODE=composite: our windows over the main window's
    /// area, in one image, via CGWindowListCreateImageFromArray.
    static func compositeImage() -> Data? {
        typealias Fn = @convention(c) (CGRect, CFArray, UInt32) -> Unmanaged<CGImage>?
        // orderedWindows leaves out popovers, so take every visible window
        // and put the main one at the back.
        let visible = NSApp.windows.filter { $0.isVisible }
        guard let main = NSApp.orderedWindows.last(where: { $0.isVisible && !$0.isSheet }) ?? visible.first,
              let h = dlopen(nil, RTLD_NOW), let sym = dlsym(h, "CGWindowListCreateImageFromArray") else { return nil }
        let fn = unsafeBitCast(sym, to: Fn.self)
        let windows = visible.filter { $0 != main } + [main]
        // Front to back; the array holds window ids, not objects.
        var ids: [UnsafeRawPointer?] = windows.map { UnsafeRawPointer(bitPattern: UInt($0.windowNumber)) }
        guard let array = CFArrayCreate(nil, &ids, ids.count, nil) else { return nil }
        // Global display coordinates have their origin at the top left.
        let screenH = NSScreen.screens.first?.frame.height ?? 0
        let f = main.frame
        let rect = CGRect(x: f.minX, y: screenH - f.maxY, width: f.width, height: f.height)
        guard let img = fn(rect, array, 1 | (1 << 3))?.takeRetainedValue() else { return nil }
        return NSBitmapImageRep(cgImage: img).representation(using: .png, properties: [:])
    }

    static func snapshot(to path: String) {
        if env["BINARY_SNAPSHOT_MODE"] == "composite" {
            if let data = compositeImage() { try? data.write(to: URL(fileURLWithPath: path)) }
            return
        }
        if env["BINARY_SNAPSHOT_MODE"] == "screen" {
            for (i, w) in NSApp.windows.filter({ $0.isVisible && $0.contentView != nil }).enumerated() {
                guard let data = screenImage(w) else { continue }
                let file = i == 0 ? path : path.replacingOccurrences(of: ".png", with: "-\(i).png")
                try? data.write(to: URL(fileURLWithPath: file))
            }
            return
        }
        let windows = NSApp.windows.filter { $0.isVisible && $0.contentView != nil }
        for (i, window) in windows.enumerated() {
            // Sheets are separate windows; render each next to the main one.
            guard let view = window.contentView?.superview ?? window.contentView else { continue }
            guard let data = render(view) else { continue }
            let file = i == 0 ? path : path.replacingOccurrences(of: ".png", with: "-\(i).png")
            try? data.write(to: URL(fileURLWithPath: file))
        }
    }

    static func render(_ view: NSView) -> Data? {
        guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return nil }
        view.cacheDisplay(in: view.bounds, to: rep)
        return rep.representation(using: .png, properties: [:])
    }

    /// A text dump of client state, written next to the snapshot.
    static func dump(store: ServerStore, nav: Navigation) -> String {
        var lines: [String] = []
        for c in store.orderedConnections {
            lines.append("server \(c.displayName) status=\(c.status) sessions=\(c.sessions.count)")
            for s in c.sessions.values.sorted(by: { $0.updatedAt > $1.updatedAt }).prefix(8) {
                lines.append("  \(s.state) \(s.live ? "live" : "-") \(s.title.prefix(50))")
            }
        }
        lines.append("selection=\(String(describing: nav.selection))")
        if let editor = NSApp.orderedWindows.first(where: \.isVisible)?.firstResponder as? NSTextView {
            lines.append("focused text=\(editor.string.debugDescription) marked=\(editor.hasMarkedText())")
        }
        let mirrors = MirrorIndex(store.orderedConnections)
        for c in store.orderedConnections {
            lines.append("mirrors hidden on \(c.displayName): \(mirrors.hidden(on: c.id).count), parents carried to it: \(mirrors.parents[c.id]?.count ?? 0)")
        }
        // Rough timings of the work redone on every update.
        func ms(_ n: Int, _ f: () -> Void) -> String {
            let t = Date()
            for _ in 0..<n { f() }
            return String(format: "%.2fms", Date().timeIntervalSince(t) * 1000 / Double(n))
        }
        let org = SessionOrganizer()
        for c in store.orderedConnections {
            lines.append("timing \(c.displayName) n=\(c.sessions.count) build=\(ms(20) { _ = SidebarBuilder.build(c, org: org, query: "") })")
        }
        if let menu = NSApp.mainMenu {
            lines.append("menus: " + menu.items.map { $0.title }.joined(separator: " | "))
            // Two menu items on the same shortcut.
            var seen: [String: String] = [:]
            func walk(_ m: NSMenu) {
                for item in m.items {
                    if let sub = item.submenu { walk(sub) }
                    guard !item.keyEquivalent.isEmpty else { continue }
                    let key = "\(item.keyEquivalentModifierMask.rawValue)-\(item.keyEquivalent)"
                    if let other = seen[key] { lines.append("shortcut clash: \(other) / \(item.title) (\(item.keyEquivalent))") }
                    seen[key] = item.title
                }
            }
            walk(menu)
            if let session = menu.items.first(where: { $0.title == "Session" })?.submenu {
                lines.append("session menu: " + session.items.map { $0.title + ($0.keyEquivalent.isEmpty ? "" : " [\($0.keyEquivalentModifierMask.rawValue >> 17) \($0.keyEquivalent.debugDescription)]") + ($0.isEnabled ? "" : " (off)") }.joined(separator: " | "))
            }
        }
        // Selectable text runs: each FlowTextView holds a message's paragraphs and lists.
        func textViews(_ v: NSView) -> [FlowTextView] {
            ((v as? FlowTextView).map { [$0] } ?? []) + v.subviews.flatMap(textViews)
        }
        if let root = NSApp.windows.first(where: { $0.isVisible })?.contentView {
            let tvs = textViews(root)
            let paras = tvs.map { $0.string.components(separatedBy: "\n").count }
            lines.append("flowText views=\(tvs.count) maxParagraphsInOne=\(paras.max() ?? 0)")
            for tv in tvs.prefix(6) {
                let used = tv.layoutManager.map { $0.usedRect(for: tv.textContainer!) } ?? .zero
                let docY: Int = {
                    guard let sv = tv.enclosingScrollView, let doc = sv.documentView else { return -1 }
                    return Int(tv.convert(NSPoint.zero, to: doc).y)
                }()
                lines.append("  flow docY=\(docY) frame=\(Int(tv.frame.width))x\(Int(tv.frame.height)) super=\(Int(tv.superview?.frame.width ?? -1))x\(Int(tv.superview?.frame.height ?? -1)) container=\(Int(tv.textContainer?.size.width ?? -1)) used=\(Int(used.width))x\(Int(used.height)) chars=\(tv.string.count)")
            }
        }
        // Scroller styles, to check that no wide legacy scrollers remain.
        func scrollViews(_ v: NSView) -> [NSScrollView] {
            ((v as? NSScrollView).map { [$0] } ?? []) + v.subviews.flatMap(scrollViews)
        }
        for w in NSApp.windows where w.isVisible {
            guard let root = w.contentView?.superview ?? w.contentView else { continue }
            let all = scrollViews(root)
            let legacy = all.filter { $0.scrollerStyle == .legacy }
            lines.append("window size=\(Int(w.frame.width))x\(Int(w.frame.height)) min=\(Int(w.minSize.width)) title=\(w.title)")
            lines.append("window \(w.title): scrollViews=\(all.count) legacy=\(legacy.count) system=\(NSScroller.preferredScrollerStyle == .legacy ? "legacy" : "overlay")")
            for sv in all.prefix(8) {
                let origin = sv.convert(NSPoint.zero, to: nil)
                lines.append("  scroll x=\(Int(origin.x)) frame=\(Int(sv.frame.width)) clip=\(Int(sv.contentView.frame.width)) doc=\(Int(sv.documentView?.frame.width ?? -1)) offsetX=\(Int(sv.contentView.bounds.origin.x)) visible=\(Int(sv.visibleRect.width)) | docH=\(Int(sv.documentView?.frame.height ?? -1)) offsetY=\(Int(sv.contentView.bounds.origin.y)) viewH=\(Int(sv.contentView.bounds.height)) subviews=\(sv.documentView?.subviews.count ?? -1)")
            }
        }
        return lines.joined(separator: "\n")
    }
    #endif
}
