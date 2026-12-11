import XCTest
@testable import ProbeFnMacCore

final class LineServerTests: XCTestCase {
    private func run(_ input: [String]) -> [String] {
        let handler = RequestHandler(backend: FakeBackend(), scheduler: FakeScheduler())
        var lines = input[...]
        var output: [String] = []
        LineServer.run(handler: handler, readLine: { lines.popFirst() }, writeLine: { output.append($0) })
        return output
    }

    func testOneResponseLinePerRequestLine() {
        let output = run([#"{"id":"1","type":"ping"}"#, "", "   ", #"{"id":"2","type":"ping"}"#])
        XCTAssertEqual(output, [
            #"{"id":"1","ok":true,"result":{"protocol":1}}"#,
            #"{"id":"2","ok":true,"result":{"protocol":1}}"#,
        ])
    }

    func testErrorResponseShapeAndNullId() {
        XCTAssertEqual(run(["nope"]), [
            #"{"error":{"code":"malformed_json","message":"line is not a valid request object"},"id":null,"ok":false}"#,
        ])
    }

    func testAMalformedLineDoesNotStopTheLoop() {
        let output = run(["nope", #"{"id":"1","type":"ping"}"#])
        XCTAssertEqual(output.count, 2)
        XCTAssertTrue(output[1].contains(#""ok":true"#))
    }

    func testOversizedLineIsRejectedUnparsed() {
        let big = #"{"id":"1","type":"ping","text":""# + String(repeating: "a", count: LineServer.maxLineBytes) + #""}"#
        let output = run([big])
        XCTAssertEqual(output.count, 1)
        XCTAssertTrue(output[0].contains("line_too_long"))
    }

    func testOversizedWhitespaceLineStillGetsAnError() {
        let output = run([String(repeating: " ", count: LineServer.maxLineBytes + 1)])
        XCTAssertEqual(output.count, 1)
        XCTAssertTrue(output[0].contains("line_too_long"))
    }

    func testAResponseThatCannotEncodeStillAnswersTheLine() {
        let backend = FakeBackend()
        backend.elements["nan"] = ElementNode(role: "AXSlider", identifier: "nan", value: .double(.nan))
        let handler = RequestHandler(backend: backend, scheduler: FakeScheduler())
        var lines = [#"{"id":"0","type":"launch","bundleId":"dev.probefn.fixture"}"#, #"{"id":"1","type":"read","identifier":"nan"}"#][...]
        var output: [String] = []
        LineServer.run(handler: handler, readLine: { lines.popFirst() }, writeLine: { output.append($0) })
        XCTAssertEqual(output.count, 2)
        XCTAssertTrue(output[1].contains("backend_failure"))
        XCTAssertTrue(output[1].contains(#""id":"1""#))
    }

    func testShutdownStopsReadingAfterItsResponse() {
        let output = run([#"{"id":"1","type":"shutdown"}"#, #"{"id":"2","type":"ping"}"#])
        XCTAssertEqual(output, [#"{"id":"1","ok":true,"result":{}}"#])
    }

    func testResponsesNeverContainARawNewline() {
        let output = run([#"{"id":"a\nb","type":"explode"}"#])
        XCTAssertEqual(output.count, 1)
        XCTAssertFalse(output[0].contains("\n"))
    }

    func testEndOfInputEndsTheLoop() {
        XCTAssertEqual(run([]), [])
    }
}
