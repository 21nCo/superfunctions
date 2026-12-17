import Foundation

/// Turns one request into one response. Holds the single target application of this helper.
public final class RequestHandler {
    public static let defaultWaitTimeoutMs = 5_000
    public static let maxTimeoutMs = 120_000
    public static let defaultTreeDepth = 8
    public static let maxTreeDepth = 64
    public static let pollIntervalMs = 100

    private let backend: AccessibilityBackend
    private let scheduler: Scheduler
    private var app: AppInfo?
    public private(set) var shouldExit = false

    public init(backend: AccessibilityBackend, scheduler: Scheduler = SystemScheduler()) {
        self.backend = backend
        self.scheduler = scheduler
    }

    /// Handles one raw line. Never throws: every failure becomes an error response.
    public func handle(line: String) -> Response {
        guard let data = line.data(using: .utf8) else {
            return .failure(id: nil, HelperError(.malformedJSON, "line is not valid UTF-8"))
        }
        // A raw NUL is never valid JSON text; it also marks UTF-16/32 input that Foundation would accept.
        if data.contains(0) {
            return .failure(id: nil, HelperError(.malformedJSON, "line contains a NUL byte"))
        }
        let request: Request
        do {
            var decoded = try JSONDecoder().decode(Request.self, from: data)
            // Integer arguments must be written as integers (no fraction or exponent).
            if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                for name in ["timeoutMs", "maxDepth"] {
                    if let number = object[name] as? NSNumber, CFGetTypeID(number) == CFNumberGetTypeID(),
                       CFNumberIsFloatType(number), !decoded.badFields.contains(name) {
                        decoded.badFields.append(name)
                    }
                }
            }
            request = decoded
        } catch {
            return .failure(id: Self.bestEffortId(data), HelperError(.malformedJSON, "line is not a valid request object"))
        }
        do {
            return .success(id: request.id, try dispatch(request))
        } catch let error as HelperError {
            return .failure(id: request.id, error)
        } catch {
            return .failure(id: request.id, HelperError(.backendFailure, "\(error)"))
        }
    }

    // A request that fails to decode still gets its id echoed when it has a string one.
    private static func bestEffortId(_ data: Data) -> String? {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return object["id"] as? String
    }

    private func dispatch(_ request: Request) throws -> JSONValue {
        if !request.badFields.isEmpty {
            throw HelperError(.invalidRequest, "field(s) with the wrong type: \(request.badFields.joined(separator: ", "))")
        }
        if request.type.isEmpty { throw HelperError(.invalidRequest, "empty 'type'") }
        if let identifier = request.identifier, identifier.isEmpty {
            throw HelperError(.invalidRequest, "missing or empty field 'identifier'")
        }
        switch request.type {
        case "ping":
            return .object(["protocol": .int(1)])
        case "launch":
            let bundleId = try required(request.bundleId, "bundleId")
            let info = try backend.launch(bundleId: bundleId, arguments: request.arguments ?? [])
            app = info
            return appJSON(info)
        case "attach":
            let bundleId = try required(request.bundleId, "bundleId")
            let info = try backend.attach(bundleId: bundleId)
            app = info
            return appJSON(info)
        case "tree":
            let current = try session()
            let depth = try boundedDepth(request.maxDepth)
            return try guarded(current, verifyAlive: true) {
                guard let node = try backend.tree(app: current, rootIdentifier: request.identifier, maxDepth: depth) else {
                    throw notFound(request.identifier)
                }
                return .object(["tree": node.json])
            }
        case "click":
            let current = try session()
            let identifier = try required(request.identifier, "identifier")
            return try guarded(current) {
                try requireElement(current, identifier)
                try backend.click(app: current, identifier: identifier)
                return .object([:])
            }
        case "type":
            let current = try session()
            let text = try required(request.text, "text")
            return try guarded(current) {
                if let identifier = request.identifier { try requireElement(current, identifier) }
                try backend.type(app: current, identifier: request.identifier, text: text)
                return .object([:])
            }
        case "press":
            let current = try session()
            let key = try required(request.key, "key")
            guard let keyCode = KeyMap.keyCode(for: key) else {
                throw HelperError(.invalidRequest, "unknown key '\(key)'")
            }
            let modifiers = try parseModifiers(request.modifiers)
            return try guarded(current) {
                try backend.press(app: current, keyCode: keyCode, modifiers: modifiers)
                return .object([:])
            }
        case "read":
            let current = try session()
            let identifier = try required(request.identifier, "identifier")
            return try guarded(current, verifyAlive: true) {
                let element = try requireElement(current, identifier)
                return .object(["value": element.value ?? .null])
            }
        case "wait":
            return try wait(request)
        case "screenshot":
            let current = try session()
            return try guarded(current) {
                let shot = try backend.screenshot(app: current)
                var result: [String: JSONValue] = ["width": .int(shot.width), "height": .int(shot.height)]
                if let path = request.path {
                    do {
                        try shot.png.write(to: URL(fileURLWithPath: path))
                    } catch {
                        throw HelperError(.actionFailed, "cannot write screenshot to \(path)")
                    }
                    result["path"] = .string(path)
                } else {
                    result["png"] = .string(shot.png.base64EncodedString())
                }
                return .object(result)
            }
        case "quit":
            let current = try session()
            try guarded(current) { try backend.terminate(current) }
            app = nil
            return .object([:])
        case "shutdown":
            shouldExit = true
            return .object([:])
        default:
            throw HelperError(.unknownType, "unknown request type '\(request.type)'")
        }
    }

    // MARK: wait

    private func wait(_ request: Request) throws -> JSONValue {
        let current = try session()
        let condition = request.condition ?? "exists"
        guard ["exists", "absent", "enabled", "valueEquals"].contains(condition) else {
            throw HelperError(.invalidRequest, "unknown condition '\(condition)'")
        }
        let identifier = try required(request.identifier, "identifier")
        let expected: String? = condition == "valueEquals" ? try required(request.expected, "expected") : nil
        let timeout = try boundedTimeout(request.timeoutMs)
        let deadline = scheduler.nowMs() + timeout

        while true {
            var element: ElementNode?
            var transient: HelperError?
            do {
                element = try backend.element(app: current, identifier: identifier)
            } catch let error as HelperError {
                if error.code == .permissionDenied || error.code == .backendFailure { throw error }
                element = nil
                transient = error
            }
            if !backend.isRunning(current) {
                // An app that quit has no element; that only satisfies "absent".
                app = nil
                if condition == "absent" { return .object([:]) }
                throw HelperError(.appTerminated, "application \(current.bundleId) is no longer running")
            }
            if transient == nil {
                switch condition {
                case "exists": if element != nil { return .object([:]) }
                case "absent": if element == nil { return .object([:]) }
                case "enabled": if element?.enabled == true { return .object([:]) }
                default: if element?.value.flatMap(Self.text) == expected { return .object([:]) }
                }
            }
            if scheduler.nowMs() >= deadline {
                if let transient { throw transient }
                throw HelperError(.timeout, "condition '\(condition)' on '\(identifier)' not met within \(timeout) ms")
            }
            scheduler.sleepMs(min(Self.pollIntervalMs, max(1, deadline - scheduler.nowMs())))
        }
    }

    /// The text form `valueEquals` compares against: strings as they are, numbers and booleans as JSON.
    static func text(_ value: JSONValue) -> String? {
        switch value {
        case .string(let text): return text
        case .bool(let flag): return flag ? "true" : "false"
        case .int(let number): return String(number)
        case .double(let number):
            return number == number.rounded() && abs(number) < 1e15 ? String(Int(number)) : String(number)
        default: return nil
        }
    }

    // MARK: helpers

    private func session() throws -> AppInfo {
        guard let app else {
            throw HelperError(.noSession, "send launch or attach first")
        }
        return app
    }

    /// Runs `body`; an application that is gone turns any failure into `app_terminated`.
    private func guarded<T>(_ current: AppInfo, verifyAlive: Bool = false, _ body: () throws -> T) throws -> T {
        guard backend.isRunning(current) else {
            app = nil
            throw HelperError(.appTerminated, "application \(current.bundleId) is no longer running")
        }
        do {
            let result = try body()
            // A tree or value read that raced a quit must not come back as a result.
            if verifyAlive && !backend.isRunning(current) {
                app = nil
                throw HelperError(.appTerminated, "application \(current.bundleId) quit during the request")
            }
            return result
        } catch let error as HelperError {
            if error.code != .appTerminated && !backend.isRunning(current) {
                app = nil
                throw HelperError(.appTerminated, "application \(current.bundleId) quit during the request")
            }
            if error.code == .appTerminated { app = nil }
            throw error
        }
    }

    @discardableResult
    private func requireElement(_ current: AppInfo, _ identifier: String) throws -> ElementNode {
        guard let element = try backend.element(app: current, identifier: identifier) else {
            throw notFound(identifier)
        }
        return element
    }

    private func notFound(_ identifier: String?) -> HelperError {
        HelperError(.elementNotFound, "no element with AXIdentifier '\(identifier ?? "")'")
    }

    private func required(_ value: String?, _ name: String) throws -> String {
        guard let value, !value.isEmpty else {
            throw HelperError(.invalidRequest, "missing or empty field '\(name)'")
        }
        return value
    }

    private func boundedDepth(_ value: Int?) throws -> Int {
        guard let value else { return Self.defaultTreeDepth }
        guard (0...Self.maxTreeDepth).contains(value) else {
            throw HelperError(.invalidRequest, "maxDepth must be between 0 and \(Self.maxTreeDepth)")
        }
        return value
    }

    private func boundedTimeout(_ value: Int?) throws -> Int {
        guard let value else { return Self.defaultWaitTimeoutMs }
        guard (0...Self.maxTimeoutMs).contains(value) else {
            throw HelperError(.invalidRequest, "timeoutMs must be between 0 and \(Self.maxTimeoutMs)")
        }
        return value
    }

    private func parseModifiers(_ names: [String]?) throws -> Set<Modifier> {
        var result = Set<Modifier>()
        for name in names ?? [] {
            let modifier: Modifier?
            switch name.lowercased() {
            case "command", "cmd": modifier = .command
            case "shift": modifier = .shift
            case "option", "alt": modifier = .option
            case "control", "ctrl": modifier = .control
            default: modifier = nil
            }
            guard let modifier else { throw HelperError(.invalidRequest, "unknown modifier '\(name)'") }
            result.insert(modifier)
        }
        return result
    }

    private func appJSON(_ info: AppInfo) -> JSONValue {
        .object(["pid": .int(Int(info.pid)), "bundleId": .string(info.bundleId)])
    }
}
