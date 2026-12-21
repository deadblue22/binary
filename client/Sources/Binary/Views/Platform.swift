import SwiftUI
#if os(iOS)
import UIKit
#else
import AppKit
#endif

// The few UIKit types and calls the shared code touches, under one name.
// The app is iOS only; the AppKit side lets the shared models, stores and
// helpers build on a Mac too, for their tests (client/Package.swift).

#if os(iOS)
typealias PlatformImage = UIImage
typealias PlatformColor = UIColor
typealias PlatformFont = UIFont
#else
typealias PlatformImage = NSImage
typealias PlatformColor = NSColor
typealias PlatformFont = NSFont
#endif

extension Image {
    init(platformImage image: PlatformImage) {
        #if os(iOS)
        self.init(uiImage: image)
        #else
        self.init(nsImage: image)
        #endif
    }
}

extension PlatformImage {
    /// A decoded bitmap at one point per pixel.
    convenience init(bitmap cg: CGImage) {
        #if os(iOS)
        self.init(cgImage: cg)
        #else
        self.init(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
        #endif
    }
}

extension PlatformColor {
    static func srgb(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1) -> PlatformColor {
        #if os(iOS)
        UIColor(red: r, green: g, blue: b, alpha: a)
        #else
        NSColor(srgbRed: r, green: g, blue: b, alpha: a)
        #endif
    }
}

extension Color {
    /// A color that resolves per appearance (light / dark).
    static func dynamic(_ light: PlatformColor, _ dark: PlatformColor) -> Color {
        #if os(iOS)
        Color(uiColor: UIColor { traits in traits.userInterfaceStyle == .dark ? dark : light })
        #else
        Color(nsColor: NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
        })
        #endif
    }
}

/// The installed font families.
var fontFamilies: Set<String> {
    #if os(iOS)
    Set(UIFont.familyNames)
    #else
    Set(NSFontManager.shared.availableFontFamilies)
    #endif
}

/// Puts text on the clipboard.
func copy(_ s: String) {
    #if os(iOS)
    UIPasteboard.general.string = s
    #else
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(s, forType: .string)
    #endif
}

/// Hands a link to the system (browser, Mail, …).
@MainActor
func openExternal(_ url: URL) {
    #if os(iOS)
    UIApplication.shared.open(url)
    #else
    NSWorkspace.shared.open(url)
    #endif
}
