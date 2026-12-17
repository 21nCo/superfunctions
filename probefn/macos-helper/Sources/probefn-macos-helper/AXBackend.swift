import AppKit
import ApplicationServices
import Foundation
import ProbeFnMacCore
import ScreenCaptureKit

/// The real backend: AXUIElement for the tree and actions, CGEvent for keyboard input
/// and the click fallback, ScreenCaptureKit for window screenshots.
final class AXBackend: AccessibilityBackend {
    private static let maxNodes = 20_000
    private static let maxSearchDepth = 64
    private var failOnStale = false
    private static let launchTimeout: TimeInterval = 30

    // MARK: application lifecycle

    func launch(bundleId: String, arguments: [String]) throws -> AppInfo {
        try requireTrusted()
        if let running = Self.runningApplication(bundleId) {
            return AppInfo(pid: running.processIdentifier, bundleId: bundleId)
        }
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) else {
            throw HelperError(.appNotFound, "no installed application has bundle id \(bundleId)")
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.arguments = arguments
        configuration.activates = false
        let semaphore = DispatchSemaphore(value: 0)
        var launched: NSRunningApplication?
        var failure: Error?
        NSWorkspace.shared.openApplication(at: url, configuration: configuration) { app, error in
            launched = app
            failure = error
            semaphore.signal()
        }
        if semaphore.wait(timeout: .now() + Self.launchTimeout) == .timedOut {
            throw HelperError(.timeout, "launching \(bundleId) took longer than \(Int(Self.launchTimeout)) s")
        }
        guard let launched else {
            throw HelperError(.actionFailed, "cannot launch \(bundleId): \(failure?.localizedDescription ?? "unknown error")")
        }
        return AppInfo(pid: launched.processIdentifier, bundleId: bundleId)
    }

    func attach(bundleId: String) throws -> AppInfo {
        try requireTrusted()
        guard let running = Self.runningApplication(bundleId) else {
            throw HelperError(.appNotRunning, "no running application has bundle id \(bundleId)")
        }
        return AppInfo(pid: running.processIdentifier, bundleId: bundleId)
    }

    func isRunning(_ app: AppInfo) -> Bool {
        // NSRunningApplication state only refreshes on a run-loop turn, which this
        // process never takes, so ask the kernel as well.
        guard Self.processExists(app.pid) else { return false }
        guard let running = NSRunningApplication(processIdentifier: app.pid) else { return false }
        return !running.isTerminated
    }

    func terminate(_ app: AppInfo) throws {
        guard let running = NSRunningApplication(processIdentifier: app.pid), !running.isTerminated else {
            throw HelperError(.appTerminated, "application \(app.bundleId) is no longer running")
        }
        if !running.terminate() {
            throw HelperError(.actionFailed, "application \(app.bundleId) refused to quit")
        }
        // Wait for the process to go, so a following launch cannot pick up the dying instance.
        let deadline = DispatchTime.now() + 5
        while isRunning(app) && DispatchTime.now() < deadline { Thread.sleep(forTimeInterval: 0.05) }
    }

    // MARK: tree and lookup

    func tree(app: AppInfo, rootIdentifier: String?, maxDepth: Int) throws -> ElementNode? {
        var budget = Self.maxNodes
        let root: AXUIElement
        if let rootIdentifier {
            guard let found = try find(app: app, identifier: rootIdentifier) else { return nil }
            root = found
        } else {
            root = AXUIElementCreateApplication(app.pid)
        }
        return try node(root, depth: maxDepth, budget: &budget, includeChildren: true, strict: false)
    }

    func element(app: AppInfo, identifier: String) throws -> ElementNode? {
        guard let found = try find(app: app, identifier: identifier) else { return nil }
        var budget = 1
        // While reading the matched element's own state, a stale element is a failed read.
        failOnStale = true
        defer { failOnStale = false }
        return try node(found, depth: 0, budget: &budget, includeChildren: false, strict: true)
    }

    private func find(app: AppInfo, identifier: String) throws -> AXUIElement? {
        let root = AXUIElementCreateApplication(app.pid)
        var visited = 0
        var truncated = false
        if let match = try search(root, identifier: identifier, depth: 0, visited: &visited, truncated: &truncated) {
            return match
        }
        if truncated {
            throw HelperError(.actionFailed, "search limit reached before finding '\(identifier)'")
        }
        return nil
    }

    private func search(_ element: AXUIElement, identifier: String, depth: Int, visited: inout Int, truncated: inout Bool) throws -> AXUIElement? {
        if depth > Self.maxSearchDepth {
            // Skip the deep branch (without charging its nodes) but keep searching siblings.
            truncated = true
            return nil
        }
        visited += 1
        if visited > Self.maxNodes {
            truncated = true
            return nil
        }
        // Exact match on the UTF-8 bytes: Swift's `==` would equate canonically equivalent strings.
        if let found = try stringAttribute(element, "AXIdentifier"), Array(found.utf8) == Array(identifier.utf8) {
            return element
        }
        for child in try children(element) {
            if let match = try search(child, identifier: identifier, depth: depth + 1, visited: &visited, truncated: &truncated) {
                return match
            }
            if visited > Self.maxNodes { return nil }
        }
        return nil
    }

    private func node(_ element: AXUIElement, depth: Int, budget: inout Int, includeChildren: Bool, strict: Bool) throws -> ElementNode {
        budget -= 1
        if strict, try attribute(element, kAXRoleAttribute) == nil {
            // Every live element has a role; none means it was replaced after the match.
            throw HelperError(.actionFailed, "element changed while reading")
        }
        var kids: [ElementNode] = []
        if includeChildren && depth > 0 && budget > 0 {
            for child in try children(element) where budget > 0 {
                kids.append(try node(child, depth: depth - 1, budget: &budget, includeChildren: true, strict: strict))
            }
        }
        return ElementNode(
            role: try attr(strict) { try stringAttribute(element, kAXRoleAttribute) } ?? "AXUnknown",
            identifier: try attr(strict) { try stringAttribute(element, "AXIdentifier") },
            title: try attr(strict) { try stringAttribute(element, kAXTitleAttribute) },
            value: try attr(strict) { try valueAttribute(element) },
            enabled: try attr(strict) { try boolAttribute(element, kAXEnabledAttribute) } ?? true,
            frame: try attr(strict) { try frame(of: element) },
            children: kids
        )
    }

    // MARK: actions

    func click(app: AppInfo, identifier: String) throws {
        guard let target = try find(app: app, identifier: identifier) else {
            throw HelperError(.elementNotFound, "no element with AXIdentifier '\(identifier)'")
        }
        let status = AXUIElementPerformAction(target, kAXPressAction as CFString)
        if status == .success { return }
        // A press that opens a modal blocks the target's main thread, so AX times out
        // although the press was delivered. Report it as done, not as a failure.
        if status == .cannotComplete {
            if !isRunning(app) { throw HelperError(.appTerminated, "application \(app.bundleId) quit while pressing '\(identifier)'") }
            return
        }
        guard status == .actionUnsupported || status == .attributeUnsupported, let rect = try frame(of: target) else {
            throw try mapped(status, app: app, doing: "press '\(identifier)'")
        }
        // No AXPress: click the element's center with real mouse events.
        let point = CGPoint(x: rect.x + rect.width / 2, y: rect.y + rect.height / 2)
        for type in [CGEventType.leftMouseDown, .leftMouseUp] {
            guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else {
                throw HelperError(.actionFailed, "cannot create a mouse event")
            }
            event.postToPid(app.pid)
        }
    }

    func type(app: AppInfo, identifier: String?, text: String) throws {
        if let identifier {
            guard let target = try find(app: app, identifier: identifier) else {
                throw HelperError(.elementNotFound, "no element with AXIdentifier '\(identifier)'")
            }
            let status = AXUIElementSetAttributeValue(target, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            if status != .success { throw try mapped(status, app: app, doing: "focus '\(identifier)'") }
        }
        for character in text {
            let units = Array(String(character).utf16)
            guard
                let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
                let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
            else { throw HelperError(.actionFailed, "cannot create a keyboard event") }
            down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
            up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
            down.postToPid(app.pid)
            up.postToPid(app.pid)
        }
    }

    func press(app: AppInfo, keyCode: UInt16, modifiers: Set<Modifier>) throws {
        var flags = CGEventFlags()
        if modifiers.contains(.command) { flags.insert(.maskCommand) }
        if modifiers.contains(.shift) { flags.insert(.maskShift) }
        if modifiers.contains(.option) { flags.insert(.maskAlternate) }
        if modifiers.contains(.control) { flags.insert(.maskControl) }
        for isDown in [true, false] {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(keyCode), keyDown: isDown) else {
                throw HelperError(.actionFailed, "cannot create a keyboard event")
            }
            event.flags = flags
            event.postToPid(app.pid)
        }
    }

    // MARK: screenshot

    func screenshot(app: AppInfo) throws -> Screenshot {
        guard CGPreflightScreenCaptureAccess() else {
            throw HelperError(.permissionDenied, "Screen Recording permission is not granted to this helper")
        }
        let semaphore = DispatchSemaphore(value: 0)
        var outcome: Result<CGImage, Error>?
        Task {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                let windows = content.windows
                    .filter { $0.owningApplication?.processID == app.pid && $0.frame.width > 1 && $0.frame.height > 1 }
                    .sorted { $0.windowLayer < $1.windowLayer }
                guard let window = windows.first else {
                    throw HelperError(.elementNotFound, "application \(app.bundleId) has no on-screen window")
                }
                let filter = SCContentFilter(desktopIndependentWindow: window)
                let configuration = SCStreamConfiguration()
                let scale = CGFloat(filter.pointPixelScale)
                configuration.width = Int(window.frame.width * scale)
                configuration.height = Int(window.frame.height * scale)
                outcome = .success(try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration))
            } catch {
                outcome = .failure(error)
            }
            semaphore.signal()
        }
        if semaphore.wait(timeout: .now() + 30) == .timedOut {
            throw HelperError(.timeout, "screenshot took longer than 30 s")
        }
        switch outcome {
        case .success(let image):
            let rep = NSBitmapImageRep(cgImage: image)
            guard let png = rep.representation(using: .png, properties: [:]) else {
                throw HelperError(.actionFailed, "cannot encode the screenshot as PNG")
            }
            return Screenshot(png: png, width: image.width, height: image.height)
        case .failure(let error as HelperError):
            throw error
        case .failure(let error):
            throw HelperError(.actionFailed, "screenshot failed: \(error.localizedDescription)")
        case nil:
            throw HelperError(.backendFailure, "screenshot produced no result")
        }
    }

    // MARK: attribute access

    private func requireTrusted() throws {
        guard AXIsProcessTrusted() else {
            throw HelperError(.permissionDenied, "Accessibility permission is not granted to this helper")
        }
    }

    private static func runningApplication(_ bundleId: String) -> NSRunningApplication? {
        NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
            .first { !$0.isTerminated && processExists($0.processIdentifier) }
    }

    private static func processExists(_ pid: pid_t) -> Bool {
        kill(pid, 0) == 0 || errno == EPERM
    }

    private func attribute(_ element: AXUIElement, _ name: String) throws -> CFTypeRef? {
        var value: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(element, name as CFString, &value)
        switch status {
        case .success: return value
        // An element that vanished or is busy mid-walk reads as having no value; the
        // caller decides whether the application is gone.
        case .noValue, .attributeUnsupported, .notImplemented: return nil
        case .invalidUIElement:
            if failOnStale { throw HelperError(.actionFailed, "element changed while reading \(name)") }
            return nil
        // A busy application is not an absent element: report it so callers retry.
        case .cannotComplete: throw HelperError(.actionFailed, "application did not answer reading \(name)")
        default: throw try mapped(status, app: nil, doing: "read \(name)")
        }
    }

    private func stringAttribute(_ element: AXUIElement, _ name: String) throws -> String? {
        try attribute(element, name) as? String
    }

    private func boolAttribute(_ element: AXUIElement, _ name: String) throws -> Bool? {
        try attribute(element, name) as? Bool
    }

    /// A node's descriptive attributes may fail on a busy element without failing the walk.
    private func attr<T>(_ strict: Bool, _ body: () throws -> T?) throws -> T? {
        // `element` (read, wait) is strict: a failed read is an error, never a default.
        strict ? try body() : ((try? body()) ?? nil)
    }

    private func children(_ element: AXUIElement) throws -> [AXUIElement] {
        (try attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
    }

    private func valueAttribute(_ element: AXUIElement) throws -> JSONValue? {
        switch try attribute(element, kAXValueAttribute) {
        case let text as String: return .string(text)
        case let ref? where CFGetTypeID(ref) == CFBooleanGetTypeID():
            return .bool(CFBooleanGetValue((ref as! CFBoolean)))
        case let number as NSNumber:
            if !CFNumberIsFloatType(number) { return .int(number.intValue) }
            return number.doubleValue.isFinite ? .double(number.doubleValue) : nil
        default: return nil
        }
    }

    private func frame(of element: AXUIElement) throws -> Rect? {
        guard
            let positionRef = try attribute(element, kAXPositionAttribute),
            let sizeRef = try attribute(element, kAXSizeAttribute),
            CFGetTypeID(positionRef) == AXValueGetTypeID(),
            CFGetTypeID(sizeRef) == AXValueGetTypeID()
        else { return nil }
        var point = CGPoint.zero
        var size = CGSize.zero
        guard
            AXValueGetValue(positionRef as! AXValue, .cgPoint, &point),
            AXValueGetValue(sizeRef as! AXValue, .cgSize, &size)
        else { return nil }
        return Rect(x: point.x, y: point.y, width: size.width, height: size.height)
    }

    /// Maps an AX status to a protocol error. An application that is gone wins over the
    /// raw status, so a request that races a quit reports `app_terminated`.
    private func mapped(_ status: AXError, app: AppInfo?, doing action: String) throws -> HelperError {
        if let app, !isRunning(app) {
            return HelperError(.appTerminated, "application \(app.bundleId) quit while trying to \(action)")
        }
        switch status {
        case .apiDisabled:
            return HelperError(.permissionDenied, "Accessibility permission is not granted to this helper")
        default:
            return HelperError(.actionFailed, "cannot \(action): AXError \(status.rawValue)")
        }
    }
}
