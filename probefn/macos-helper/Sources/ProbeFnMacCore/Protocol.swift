import Foundation

/// Machine-readable error codes. The names are part of the protocol (see PROTOCOL.md).
public enum ErrorCode: String {
    case malformedJSON = "malformed_json"
    case lineTooLong = "line_too_long"
    case invalidRequest = "invalid_request"
    case unknownType = "unknown_type"
    case noSession = "no_session"
    case appNotFound = "app_not_found"
    case appNotRunning = "app_not_running"
    case appTerminated = "app_terminated"
    case elementNotFound = "element_not_found"
    case actionFailed = "action_failed"
    case timeout = "timeout"
    case permissionDenied = "permission_denied"
    case backendFailure = "backend_failure"
}

public struct HelperError: Error, Equatable {
    public let code: ErrorCode
    public let message: String

    public init(_ code: ErrorCode, _ message: String) {
        self.code = code
        self.message = message
    }
}

/// One request line. Every field except `type` is optional here; each request type
/// validates the fields it needs and answers `invalid_request` for a missing or bad one.
public struct Request: Decodable {
    public var id: String?
    public var type: String
    public var bundleId: String?
    public var arguments: [String]?
    public var identifier: String?
    public var text: String?
    public var key: String?
    public var modifiers: [String]?
    public var condition: String?
    public var expected: String?
    public var timeoutMs: Int?
    public var maxDepth: Int?
    public var path: String?
}

public struct Response: Encodable {
    public var id: String?
    public var ok: Bool
    public var result: JSONValue?
    public var error: ErrorBody?

    public struct ErrorBody: Encodable, Equatable {
        public var code: String
        public var message: String
    }

    public static func success(id: String?, _ result: JSONValue) -> Response {
        Response(id: id, ok: true, result: result, error: nil)
    }

    public static func failure(id: String?, _ error: HelperError) -> Response {
        Response(id: id, ok: false, result: nil, error: ErrorBody(code: error.code.rawValue, message: error.message))
    }

    // `id` is always present on the wire (null when the request had none), and a
    // success never carries `error` nor a failure `result`.
    private enum CodingKeys: String, CodingKey { case id, ok, result, error }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(ok, forKey: .ok)
        try container.encodeIfPresent(result, forKey: .result)
        try container.encodeIfPresent(error, forKey: .error)
    }
}

public enum Modifier: String, CaseIterable {
    case command, shift, option, control
}

public struct AppInfo: Equatable {
    public var pid: Int32
    public var bundleId: String

    public init(pid: Int32, bundleId: String) {
        self.pid = pid
        self.bundleId = bundleId
    }
}

public struct Rect: Equatable {
    public var x: Double
    public var y: Double
    public var width: Double
    public var height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }
}

/// One element of the accessibility tree, as the backend reports it.
public struct ElementNode: Equatable {
    public var role: String
    public var identifier: String?
    public var title: String?
    public var value: JSONValue?
    public var enabled: Bool
    public var frame: Rect?
    public var children: [ElementNode]

    public init(
        role: String,
        identifier: String? = nil,
        title: String? = nil,
        value: JSONValue? = nil,
        enabled: Bool = true,
        frame: Rect? = nil,
        children: [ElementNode] = []
    ) {
        self.role = role
        self.identifier = identifier
        self.title = title
        self.value = value
        self.enabled = enabled
        self.frame = frame
        self.children = children
    }

    public var json: JSONValue {
        var object: [String: JSONValue] = [
            "role": .string(role),
            "enabled": .bool(enabled),
            "children": .array(children.map { $0.json }),
        ]
        if let identifier { object["identifier"] = .string(identifier) }
        if let title { object["title"] = .string(title) }
        if let value { object["value"] = value }
        if let frame {
            object["frame"] = .object([
                "x": .double(frame.x), "y": .double(frame.y),
                "width": .double(frame.width), "height": .double(frame.height),
            ])
        }
        return .object(object)
    }
}

public struct Screenshot: Equatable {
    public var png: Data
    public var width: Int
    public var height: Int

    public init(png: Data, width: Int, height: Int) {
        self.png = png
        self.width = width
        self.height = height
    }
}
