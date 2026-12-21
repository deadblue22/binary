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
@MainActor
enum DebugHooks {
    static let env = ProcessInfo.processInfo.environment
    static let scrollTop = env["BINARY_SCROLL_TOP"] == "1"
    static let expandTools = env["BINARY_EXPAND_TOOLS"] == "1"
}
