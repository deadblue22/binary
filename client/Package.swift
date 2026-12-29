// swift-tools-version:5.10
import PackageDescription

// The code the iOS app (iOS/project.yml) shares from Sources/Binary that
// builds on a Mac as well: models, networking, stores and the view layer's
// platform-neutral helpers. It is here so that `swift test` covers it; the
// app itself compiles these files directly. The rest of Sources/Binary is
// SwiftUI / UIKit views that build only for iOS (scripts/build-ios.sh).
let package = Package(
    name: "Binary",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "BinaryShared", targets: ["BinaryShared"]),
    ],
    targets: [
        .target(
            name: "BinaryShared",
            path: "Sources/Binary",
            sources: [
                "Models",
                "Network",
                "Stores",
                "App/DebugHooks.swift",
                "Views/BareLinks.swift",
                "Views/ComposerBuffer.swift",
                "Views/Format.swift",
                "Views/MarkdownParser.swift",
                "Views/ModelLadder.swift",
                "Views/Platform.swift",
                "Views/SearchHighlight.swift",
                "Views/TextStorageUpdate.swift",
                "Views/Theme.swift",
            ]
        ),
        .testTarget(name: "BinaryTests", dependencies: ["BinaryShared"]),
    ]
)
