import Foundation

/// The line loop: one request line in, one response line out. Input and output are
/// closures so tests (and the executable) supply their own.
public enum LineServer {
    /// A request line longer than this is rejected without being parsed.
    public static let maxLineBytes = 1_048_576

    public static func run(
        handler: RequestHandler,
        readLine: () -> String?,
        writeLine: (String) -> Void
    ) {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        while !handler.shouldExit, let line = readLine() {
            let oversized = line.utf8.count > maxLineBytes
            if !oversized && line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
            let response: Response
            if oversized {
                response = .failure(id: nil, HelperError(.lineTooLong, "request line exceeds \(maxLineBytes) bytes"))
            } else {
                response = handler.handle(line: line)
            }
            // Responses never contain a raw newline: JSONEncoder escapes them.
            if let data = try? encoder.encode(response), let text = String(data: data, encoding: .utf8) {
                writeLine(text)
            } else {
                // The result could not be encoded (a non-finite number, say): still answer the line.
                let fallback = Response.failure(id: response.id, HelperError(.backendFailure, "response could not be encoded"))
                if let data = try? encoder.encode(fallback), let text = String(data: data, encoding: .utf8) {
                    writeLine(text)
                }
            }
        }
    }
}
