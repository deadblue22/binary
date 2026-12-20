// swift-tools-version:5.10
import PackageDescription

// Frames on the glass (bench/SPEC.md "Glass"): `glass` watches a benchmark
// window from outside the app with ScreenCaptureKit; `glass-test` is a window
// with known defects to check that it sees them.
let package = Package(
    name: "Glass",
    platforms: [.macOS(.v14)],
    targets: [
        .target(name: "GlassCore", path: "Sources/GlassCore"),
        .executableTarget(name: "glass", dependencies: ["GlassCore"], path: "Sources/glass"),
        .executableTarget(name: "glass-test", dependencies: ["GlassCore"], path: "Sources/glass-test"),
        .testTarget(name: "GlassTests", dependencies: ["GlassCore"], path: "Tests/GlassTests"),
    ]
)
