import Foundation

/// Everything the helper needs from the operating system. The real implementation
/// (AXUIElement, CGEvent, ScreenCaptureKit) lives in the executable target; tests
/// inject a fake. Every method throws `HelperError`, and reports an application that
/// quit mid-call as `.appTerminated`.
public protocol AccessibilityBackend {
    /// Launches the application (or finds it already running) and returns its process.
    func launch(bundleId: String, arguments: [String]) throws -> AppInfo
    /// Finds an already running application. Throws `.appNotRunning` when there is none.
    func attach(bundleId: String) throws -> AppInfo
    func isRunning(_ app: AppInfo) -> Bool
    func terminate(_ app: AppInfo) throws

    /// The tree below the element with `identifier`, or below the application when nil.
    /// Returns nil when no element has that identifier.
    func tree(app: AppInfo, rootIdentifier: String?, maxDepth: Int) throws -> ElementNode?
    /// The first element whose `AXIdentifier` matches, without its children.
    func element(app: AppInfo, identifier: String) throws -> ElementNode?

    func click(app: AppInfo, identifier: String) throws
    /// Focuses `identifier` when given, then types `text` as keyboard events.
    func type(app: AppInfo, identifier: String?, text: String) throws
    func press(app: AppInfo, keyCode: UInt16, modifiers: Set<Modifier>) throws
    func screenshot(app: AppInfo) throws -> Screenshot
}

/// Time as the helper sees it. Tests drive a fake so a timeout takes no real time.
public protocol Scheduler {
    func nowMs() -> Int
    func sleepMs(_ milliseconds: Int)
}

public struct SystemScheduler: Scheduler {
    public init() {}

    public func nowMs() -> Int {
        Int(DispatchTime.now().uptimeNanoseconds / 1_000_000)
    }

    public func sleepMs(_ milliseconds: Int) {
        Thread.sleep(forTimeInterval: Double(milliseconds) / 1000)
    }
}

/// Virtual key codes (ANSI layout) for `press`.
public enum KeyMap {
    private static let named: [String: UInt16] = [
        "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51,
        "escape": 53, "esc": 53, "forwarddelete": 117, "home": 115, "end": 119,
        "pageup": 116, "pagedown": 121, "left": 123, "right": 124, "down": 125, "up": 126,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
        "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    ]
    private static let characters: [Character: UInt16] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
        "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
        "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38,
        "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47,
        "`": 50,
    ]

    public static func keyCode(for key: String) -> UInt16? {
        let lowered = key.lowercased()
        if let code = named[lowered] { return code }
        if lowered.count == 1, let character = lowered.first { return characters[character] }
        return nil
    }
}
