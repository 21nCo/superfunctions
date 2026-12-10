import Foundation
import ProbeFnMacCore

/// Reads one line from stdin without buffering more than the protocol limit: bytes past
/// the limit are discarded up to the newline, and the oversized line is reported as a
/// line longer than the limit. A line that is not valid UTF-8 is passed on as text that
/// is not JSON, so it gets `malformed_json` instead of being silently repaired.
func readBoundedLine() -> String? {
    var bytes: [UInt8] = []
    var oversized = false
    var sawAny = false
    while true {
        let c = getchar_unlocked()
        if c == EOF {
            if !sawAny { return nil }
            break
        }
        sawAny = true
        if c == 0x0A { break }
        if bytes.count < LineServer.maxLineBytes {
            bytes.append(UInt8(c))
        } else {
            oversized = true
        }
    }
    if oversized { return String(repeating: "x", count: LineServer.maxLineBytes + 1) }
    if bytes.last == 0x0D { bytes.removeLast() }
    return String(validatingUTF8: bytes.map { CChar(bitPattern: $0) } + [0]) ?? "\u{1}"
}

setvbuf(stdout, nil, _IOLBF, 0)
let handler = RequestHandler(backend: AXBackend())
LineServer.run(
    handler: handler,
    readLine: readBoundedLine,
    writeLine: { print($0) }
)
