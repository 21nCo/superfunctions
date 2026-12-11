// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "probefn-macos-helper",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "probefn-macos-helper", targets: ["probefn-macos-helper"]),
        .library(name: "ProbeFnMacCore", targets: ["ProbeFnMacCore"]),
    ],
    targets: [
        // Protocol, request handling and the accessibility backend contract. No AppKit.
        .target(name: "ProbeFnMacCore"),
        // The stdin/stdout executable and the AXUIElement / CGEvent backend.
        .executableTarget(name: "probefn-macos-helper", dependencies: ["ProbeFnMacCore"]),
        .testTarget(name: "ProbeFnMacCoreTests", dependencies: ["ProbeFnMacCore"]),
    ]
)
