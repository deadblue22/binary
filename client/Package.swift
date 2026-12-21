// swift-tools-version:5.10
import PackageDescription

let package = Package(
    name: "Binary",
    platforms: [.macOS(.v14)],
    targets: [
        // Frame timing, main-thread time and memory, shared by the rendering
        // benchmark (Sources/Binary/Bench) and the performance overlay.
        .target(name: "FrameMetrics", path: "Sources/FrameMetrics"),
        .executableTarget(
            name: "Binary",
            dependencies: ["FrameMetrics"],
            path: "Sources/Binary"
        ),
        .testTarget(name: "BinaryTests", dependencies: ["Binary", "FrameMetrics"]),
    ]
)
