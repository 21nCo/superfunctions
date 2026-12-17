import Foundation
@testable import ProbeFnMacCore

/// A scheduler whose clock only moves when the code under test sleeps.
final class FakeScheduler: Scheduler {
    var now = 0
    var sleeps: [Int] = []
    func nowMs() -> Int { now }
    func sleepMs(_ milliseconds: Int) {
        sleeps.append(milliseconds)
        now += milliseconds
    }
}

/// An in-memory accessibility backend. Elements are keyed by identifier.
final class FakeBackend: AccessibilityBackend {
    var installed: Set<String> = ["dev.probefn.fixture"]
    var running = false
    var elements: [String: ElementNode] = [:]
    var calls: [String] = []
    /// When set, the app "quits" after this many `element` lookups.
    var quitAfterLookups: Int?
    private var lookups = 0
    var shot = Screenshot(png: Data([0x89, 0x50, 0x4E, 0x47]), width: 2, height: 3)
    let app = AppInfo(pid: 4242, bundleId: "dev.probefn.fixture")

    func launch(bundleId: String, arguments: [String]) throws -> AppInfo {
        calls.append("launch \(bundleId) \(arguments.joined(separator: ","))")
        guard installed.contains(bundleId) else { throw HelperError(.appNotFound, "not installed") }
        running = true
        return app
    }

    func attach(bundleId: String) throws -> AppInfo {
        calls.append("attach \(bundleId)")
        guard running, bundleId == app.bundleId else { throw HelperError(.appNotRunning, "not running") }
        return app
    }

    func isRunning(_ app: AppInfo) -> Bool { running }

    func terminate(_ app: AppInfo) throws {
        calls.append("terminate")
        running = false
    }

    func tree(app: AppInfo, rootIdentifier: String?, maxDepth: Int) throws -> ElementNode? {
        calls.append("tree \(rootIdentifier ?? "-") \(maxDepth)")
        if let rootIdentifier { return elements[rootIdentifier] }
        return ElementNode(role: "AXApplication", children: Array(elements.values).sorted { ($0.identifier ?? "") < ($1.identifier ?? "") })
    }

    func element(app: AppInfo, identifier: String) throws -> ElementNode? {
        lookups += 1
        if let limit = quitAfterLookups, lookups > limit {
            running = false
            throw HelperError(.appTerminated, "quit")
        }
        return elements[identifier]
    }

    func click(app: AppInfo, identifier: String) throws { calls.append("click \(identifier)") }

    func type(app: AppInfo, identifier: String?, text: String) throws {
        calls.append("type \(identifier ?? "-") \(text)")
    }

    func press(app: AppInfo, keyCode: UInt16, modifiers: Set<Modifier>) throws {
        calls.append("press \(keyCode) \(modifiers.map { $0.rawValue }.sorted().joined(separator: "+"))")
    }

    func screenshot(app: AppInfo) throws -> Screenshot { shot }
}

func button(_ id: String, enabled: Bool = true, value: String? = nil) -> ElementNode {
    ElementNode(role: "AXButton", identifier: id, title: id, value: value.map { .string($0) }, enabled: enabled)
}
