import XCTest
@testable import ProbeFnMacCore

final class RequestHandlerTests: XCTestCase {
    var backend: FakeBackend!
    var scheduler: FakeScheduler!
    var handler: RequestHandler!

    override func setUp() {
        backend = FakeBackend()
        scheduler = FakeScheduler()
        handler = RequestHandler(backend: backend, scheduler: scheduler)
        backend.elements = [
            "greet-button": button("greet-button"),
            "name-field": ElementNode(role: "AXTextField", identifier: "name-field", value: .string("Ada")),
        ]
    }

    private func send(_ line: String) -> Response { handler.handle(line: line) }

    private func launch() {
        _ = send(#"{"id":"0","type":"launch","bundleId":"dev.probefn.fixture"}"#)
    }

    private func assertError(_ response: Response, _ code: ErrorCode, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertFalse(response.ok, file: file, line: line)
        XCTAssertEqual(response.error?.code, code.rawValue, file: file, line: line)
        XCTAssertNil(response.result, file: file, line: line)
    }

    // MARK: every request type

    func testPing() {
        let response = send(#"{"id":"1","type":"ping"}"#)
        XCTAssertTrue(response.ok)
        XCTAssertEqual(response.id, "1")
        XCTAssertEqual(response.result?["protocol"], .int(1))
    }

    func testLaunchPassesArgumentsAndReturnsProcess() {
        let response = send(#"{"id":"1","type":"launch","bundleId":"dev.probefn.fixture","arguments":["--demo"]}"#)
        XCTAssertTrue(response.ok)
        XCTAssertEqual(response.result?["pid"], .int(4242))
        XCTAssertEqual(response.result?["bundleId"], .string("dev.probefn.fixture"))
        XCTAssertEqual(backend.calls, ["launch dev.probefn.fixture --demo"])
    }

    func testLaunchUnknownBundleReportsAppNotFound() {
        assertError(send(#"{"id":"1","type":"launch","bundleId":"com.example.missing"}"#), .appNotFound)
    }

    func testAttachNeedsARunningApp() {
        assertError(send(#"{"id":"1","type":"attach","bundleId":"dev.probefn.fixture"}"#), .appNotRunning)
        backend.running = true
        XCTAssertTrue(send(#"{"id":"2","type":"attach","bundleId":"dev.probefn.fixture"}"#).ok)
    }

    func testTreeReturnsNestedElements() {
        launch()
        let response = send(#"{"id":"1","type":"tree","maxDepth":3}"#)
        XCTAssertTrue(response.ok)
        XCTAssertEqual(response.result?["tree"]?["role"], .string("AXApplication"))
        guard case .array(let children)? = response.result?["tree"]?["children"] else { return XCTFail("no children") }
        XCTAssertEqual(children.count, 2)
        XCTAssertEqual(backend.calls.last, "tree - 3")
    }

    func testTreeBelowAnIdentifier() {
        launch()
        let response = send(#"{"id":"1","type":"tree","identifier":"greet-button"}"#)
        XCTAssertEqual(response.result?["tree"]?["identifier"], .string("greet-button"))
        XCTAssertEqual(backend.calls.last, "tree greet-button \(RequestHandler.defaultTreeDepth)")
    }

    func testClick() {
        launch()
        XCTAssertTrue(send(#"{"id":"1","type":"click","identifier":"greet-button"}"#).ok)
        XCTAssertEqual(backend.calls.last, "click greet-button")
    }

    func testTypeWithAndWithoutIdentifier() {
        launch()
        XCTAssertTrue(send(#"{"id":"1","type":"type","identifier":"name-field","text":"héllo 👋"}"#).ok)
        XCTAssertEqual(backend.calls.last, "type name-field héllo 👋")
        XCTAssertTrue(send(#"{"id":"2","type":"type","text":"x"}"#).ok)
        XCTAssertEqual(backend.calls.last, "type - x")
    }

    func testPressKeyWithModifiers() {
        launch()
        XCTAssertTrue(send(#"{"id":"1","type":"press","key":"a","modifiers":["cmd","Shift"]}"#).ok)
        XCTAssertEqual(backend.calls.last, "press 0 command+shift")
        XCTAssertTrue(send(#"{"id":"2","type":"press","key":"Return"}"#).ok)
        XCTAssertEqual(backend.calls.last, "press 36 ")
    }

    func testReadValue() {
        launch()
        XCTAssertEqual(send(#"{"id":"1","type":"read","identifier":"name-field"}"#).result?["value"], .string("Ada"))
        XCTAssertEqual(send(#"{"id":"2","type":"read","identifier":"greet-button"}"#).result?["value"], .null)
    }

    func testWaitReturnsAsSoonAsTheConditionHolds() {
        launch()
        XCTAssertTrue(send(#"{"id":"1","type":"wait","identifier":"greet-button"}"#).ok)
        XCTAssertTrue(scheduler.sleeps.isEmpty)
        XCTAssertTrue(send(#"{"id":"2","type":"wait","identifier":"gone","condition":"absent"}"#).ok)
        XCTAssertTrue(send(#"{"id":"3","type":"wait","identifier":"name-field","condition":"valueEquals","expected":"Ada"}"#).ok)
        XCTAssertTrue(send(#"{"id":"4","type":"wait","identifier":"greet-button","condition":"enabled"}"#).ok)
    }

    func testWaitSeesAnElementThatAppearsLater() {
        launch()
        backend.elements["late"] = nil
        let scheduler = self.scheduler!
        let backend = self.backend!
        let delayed = DelayedBackend(inner: backend, scheduler: scheduler, appearAtMs: 250, identifier: "late")
        handler = RequestHandler(backend: delayed, scheduler: scheduler)
        _ = handler.handle(line: #"{"id":"0","type":"launch","bundleId":"dev.probefn.fixture"}"#)
        XCTAssertTrue(handler.handle(line: #"{"id":"1","type":"wait","identifier":"late","timeoutMs":1000}"#).ok)
        XCTAssertEqual(scheduler.sleeps, [100, 100, 100])
    }

    func testWaitTimesOutWithoutRealTime() {
        launch()
        let response = send(#"{"id":"1","type":"wait","identifier":"missing","timeoutMs":250}"#)
        assertError(response, .timeout)
        XCTAssertEqual(scheduler.now, 250)
    }

    func testWaitZeroTimeoutChecksOnce() {
        launch()
        assertError(send(#"{"id":"1","type":"wait","identifier":"missing","timeoutMs":0}"#), .timeout)
        XCTAssertTrue(scheduler.sleeps.isEmpty)
    }

    func testScreenshotInlineAndToFile() throws {
        launch()
        let inline = send(#"{"id":"1","type":"screenshot"}"#)
        XCTAssertEqual(inline.result?["png"], .string(backend.shot.png.base64EncodedString()))
        XCTAssertEqual(inline.result?["width"], .int(2))
        let path = NSTemporaryDirectory() + "probefn-helper-test-\(UUID().uuidString).png"
        defer { try? FileManager.default.removeItem(atPath: path) }
        let onDisk = send(#"{"id":"2","type":"screenshot","path":"\#(path)"}"#)
        XCTAssertEqual(onDisk.result?["path"], .string(path))
        XCTAssertNil(onDisk.result?["png"])
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: path)), backend.shot.png)
    }

    func testScreenshotToAnUnwritablePathIsAnActionFailure() {
        launch()
        assertError(send(#"{"id":"1","type":"screenshot","path":"/nonexistent-dir/x.png"}"#), .actionFailed)
    }

    func testQuitAndShutdown() {
        launch()
        XCTAssertTrue(send(#"{"id":"1","type":"quit"}"#).ok)
        XCTAssertFalse(backend.running)
        assertError(send(#"{"id":"2","type":"click","identifier":"greet-button"}"#), .noSession)
        XCTAssertFalse(handler.shouldExit)
        XCTAssertTrue(send(#"{"id":"3","type":"shutdown"}"#).ok)
        XCTAssertTrue(handler.shouldExit)
    }

    // MARK: errors

    func testMalformedLines() {
        for line in ["not json", "{", "[1,2]", #""text""#, #"{"id":"1"}"#, #"{"id":"1","type":5}"#] {
            assertError(send(line), .malformedJSON)
        }
    }

    func testMalformedLineKeepsAStringId() {
        XCTAssertEqual(send(#"{"id":"abc","type":5}"#).id, "abc")
        XCTAssertNil(send("garbage").id)
    }

    func testUnknownType() {
        assertError(send(#"{"id":"1","type":"explode"}"#), .unknownType)
    }

    func testActionsBeforeLaunchHaveNoSession() {
        for line in [
            #"{"id":"1","type":"click","identifier":"x"}"#, #"{"id":"1","type":"tree"}"#,
            #"{"id":"1","type":"read","identifier":"x"}"#, #"{"id":"1","type":"screenshot"}"#,
            #"{"id":"1","type":"press","key":"a"}"#, #"{"id":"1","type":"wait","identifier":"x"}"#,
            #"{"id":"1","type":"type","text":"x"}"#, #"{"id":"1","type":"quit"}"#,
        ] {
            assertError(send(line), .noSession)
        }
    }

    func testMissingOrBadFields() {
        launch()
        for line in [
            #"{"id":"1","type":"launch"}"#, #"{"id":"1","type":"click"}"#,
            #"{"id":"1","type":"click","identifier":""}"#, #"{"id":"1","type":"type"}"#,
            #"{"id":"1","type":"press","key":"nonsense"}"#,
            #"{"id":"1","type":"press","key":"a","modifiers":["hyper"]}"#,
            #"{"id":"1","type":"wait","identifier":"x","condition":"sometime"}"#,
            #"{"id":"1","type":"wait","identifier":"x","condition":"valueEquals"}"#,
            #"{"id":"1","type":"wait","identifier":"x","timeoutMs":-1}"#,
            #"{"id":"1","type":"wait","identifier":"x","timeoutMs":999999999}"#,
            #"{"id":"1","type":"tree","maxDepth":-1}"#, #"{"id":"1","type":"tree","maxDepth":1000}"#,
        ] {
            assertError(send(line), .invalidRequest)
        }
    }

    func testUnknownIdentifierReturnsANamedError() {
        launch()
        for type in ["click", "read"] {
            let response = send(#"{"id":"1","type":"\#(type)","identifier":"nope"}"#)
            assertError(response, .elementNotFound)
            XCTAssertTrue(response.error?.message.contains("nope") == true)
        }
        assertError(send(#"{"id":"2","type":"type","identifier":"nope","text":"x"}"#), .elementNotFound)
        assertError(send(#"{"id":"3","type":"tree","identifier":"nope"}"#), .elementNotFound)
        XCTAssertFalse(backend.calls.contains { $0.hasPrefix("click") || $0.hasPrefix("type") })
    }

    func testAppQuitBeforeTheRequestIsAppTerminated() {
        launch()
        backend.running = false
        assertError(send(#"{"id":"1","type":"click","identifier":"greet-button"}"#), .appTerminated)
        assertError(send(#"{"id":"2","type":"click","identifier":"greet-button"}"#), .noSession)
    }

    func testAppQuittingMidRequestIsAppTerminated() {
        launch()
        backend.quitAfterLookups = 0
        assertError(send(#"{"id":"1","type":"click","identifier":"greet-button"}"#), .appTerminated)
    }

    func testAppQuittingMidWaitIsAppTerminatedUnlessWaitingForAbsent() {
        launch()
        backend.quitAfterLookups = 1
        assertError(send(#"{"id":"1","type":"wait","identifier":"late","timeoutMs":1000}"#), .appTerminated)
        launch()
        backend.quitAfterLookups = 0
        XCTAssertTrue(send(#"{"id":"2","type":"wait","identifier":"greet-button","condition":"absent"}"#).ok)
    }

    func testWaitClearsTheSessionWhenTheAppQuit() {
        launch()
        backend.quitAfterLookups = 0
        assertError(send(#"{"id":"1","type":"wait","identifier":"greet-button","timeoutMs":1000}"#), .appTerminated)
        assertError(send(#"{"id":"2","type":"read","identifier":"greet-button"}"#), .noSession)
    }

    func testWaitKeepsPollingThroughTransientFailuresWhileTheAppLives() {
        launch()
        let flaky = FlakyBackend(inner: backend, failures: 2)
        handler = RequestHandler(backend: flaky, scheduler: scheduler)
        _ = handler.handle(line: #"{"id":"0","type":"launch","bundleId":"dev.probefn.fixture"}"#)
        XCTAssertTrue(handler.handle(line: #"{"id":"1","type":"wait","identifier":"greet-button","timeoutMs":1000}"#).ok)
        XCTAssertEqual(scheduler.sleeps.count, 2)
        // Still failing at the deadline: the last failure is reported.
        let always = FlakyBackend(inner: backend, failures: 1000)
        handler = RequestHandler(backend: always, scheduler: scheduler)
        _ = handler.handle(line: #"{"id":"0","type":"launch","bundleId":"dev.probefn.fixture"}"#)
        assertError(handler.handle(line: #"{"id":"2","type":"wait","identifier":"greet-button","timeoutMs":200}"#), .actionFailed)
    }

    func testWaitValueEqualsMatchesNumbersAndBooleans() {
        launch()
        backend.elements["slider"] = ElementNode(role: "AXSlider", identifier: "slider", value: .double(1))
        backend.elements["box"] = ElementNode(role: "AXCheckBox", identifier: "box", value: .bool(true))
        XCTAssertTrue(send(#"{"id":"1","type":"wait","identifier":"slider","condition":"valueEquals","expected":"1"}"#).ok)
        XCTAssertTrue(send(#"{"id":"2","type":"wait","identifier":"box","condition":"valueEquals","expected":"true"}"#).ok)
    }

    func testWrongFieldTypesAreInvalidRequestAndKeepTheId() {
        let numericId = send(#"{"id":7,"type":"ping"}"#)
        XCTAssertTrue(numericId.ok)
        XCTAssertNil(numericId.id)
        for line in [
            #"{"id":"1","type":"wait","identifier":"x","timeoutMs":"500"}"#,
            #"{"id":"1","type":"press","key":"a","modifiers":"cmd"}"#,
            #"{"id":"1","type":"launch","bundleId":"x","arguments":"--demo"}"#,
            #"{"id":"1","type":""}"#,
        ] {
            let response = send(line)
            assertError(response, .invalidRequest)
            XCTAssertEqual(response.id, "1")
        }
    }

    func testExplicitNullInATypedFieldIsInvalid() {
        launch()
        assertError(send(#"{"id":"1","type":"screenshot","path":null}"#), .invalidRequest)
    }

    func testWaitAbsentDoesNotSucceedWhileLookupsFailOnARunningApp() {
        launch()
        let flaky = FlakyBackend(inner: backend, failures: 1000)
        handler = RequestHandler(backend: flaky, scheduler: scheduler)
        _ = handler.handle(line: #"{"id":"0","type":"launch","bundleId":"dev.probefn.fixture"}"#)
        assertError(handler.handle(line: #"{"id":"1","type":"wait","identifier":"spinner","condition":"absent","timeoutMs":300}"#), .actionFailed)
    }

    func testWaitEnabledDoesNotSucceedWhileLookupsFail() {
        launch()
        let flaky = FlakyBackend(inner: backend, failures: 1000)
        handler = RequestHandler(backend: flaky, scheduler: scheduler)
        _ = handler.handle(line: #"{"id":"0","type":"launch","bundleId":"dev.probefn.fixture"}"#)
        assertError(handler.handle(line: #"{"id":"1","type":"wait","identifier":"greet-button","condition":"enabled","timeoutMs":200}"#), .actionFailed)
        assertError(handler.handle(line: #"{"id":"2","type":"read","identifier":"greet-button"}"#), .actionFailed)
    }

    func testReadThatRacesAQuitIsAppTerminated() {
        launch()
        let quitting = QuitOnReadBackend(inner: backend)
        handler = RequestHandler(backend: quitting, scheduler: scheduler)
        _ = handler.handle(line: #"{"id":"0","type":"launch","bundleId":"dev.probefn.fixture"}"#)
        assertError(handler.handle(line: #"{"id":"1","type":"tree"}"#), .appTerminated)
        assertError(handler.handle(line: #"{"id":"2","type":"tree"}"#), .noSession)
    }

    func testNonIntegerNumbersAndNulBytesAreRejected() {
        launch()
        for line in [
            #"{"id":"1","type":"tree","maxDepth":1e-324}"#,
            #"{"id":"1","type":"tree","maxDepth":64.000000000000001}"#,
            #"{"id":"1","type":"wait","identifier":"x","timeoutMs":1.5}"#,
        ] {
            assertError(send(line), .invalidRequest)
        }
        assertError(send("{\"id\":\"1\",\"type\":\"ping\"}\u{0}junk"), .malformedJSON)
        XCTAssertTrue(send(#"{"id":"1","type":"tree","maxDepth":3}"#).ok)
    }

    func testEmptyOptionalIdentifierIsRejected() {
        launch()
        assertError(send(#"{"id":"1","type":"tree","identifier":""}"#), .invalidRequest)
        assertError(send(#"{"id":"2","type":"type","identifier":"","text":"x"}"#), .invalidRequest)
    }

    func testBackendErrorsKeepTheirCode() {
        launch()
        let failing = FailingBackend(error: HelperError(.permissionDenied, "no AX"))
        handler = RequestHandler(backend: failing, scheduler: scheduler)
        _ = handler.handle(line: #"{"id":"0","type":"launch","bundleId":"dev.probefn.fixture"}"#)
        let response = handler.handle(line: #"{"id":"1","type":"click","identifier":"x"}"#)
        assertError(response, .permissionDenied)
    }

    // MARK: key map

    func testKeyMap() {
        XCTAssertEqual(KeyMap.keyCode(for: "A"), 0)
        XCTAssertEqual(KeyMap.keyCode(for: "Tab"), 48)
        XCTAssertEqual(KeyMap.keyCode(for: "f12"), 111)
        XCTAssertNil(KeyMap.keyCode(for: "ab"))
        XCTAssertNil(KeyMap.keyCode(for: ""))
    }
}

/// Wraps the fake so an element appears after a given amount of fake time.
final class DelayedBackend: AccessibilityBackend {
    let inner: FakeBackend
    let scheduler: FakeScheduler
    let appearAtMs: Int
    let identifier: String
    init(inner: FakeBackend, scheduler: FakeScheduler, appearAtMs: Int, identifier: String) {
        self.inner = inner; self.scheduler = scheduler; self.appearAtMs = appearAtMs; self.identifier = identifier
    }
    func launch(bundleId: String, arguments: [String]) throws -> AppInfo { try inner.launch(bundleId: bundleId, arguments: arguments) }
    func attach(bundleId: String) throws -> AppInfo { try inner.attach(bundleId: bundleId) }
    func isRunning(_ app: AppInfo) -> Bool { inner.isRunning(app) }
    func terminate(_ app: AppInfo) throws { try inner.terminate(app) }
    func tree(app: AppInfo, rootIdentifier: String?, maxDepth: Int) throws -> ElementNode? { try inner.tree(app: app, rootIdentifier: rootIdentifier, maxDepth: maxDepth) }
    func element(app: AppInfo, identifier: String) throws -> ElementNode? {
        if identifier == self.identifier { return scheduler.now >= appearAtMs ? button(identifier) : nil }
        return try inner.element(app: app, identifier: identifier)
    }
    func click(app: AppInfo, identifier: String) throws { try inner.click(app: app, identifier: identifier) }
    func type(app: AppInfo, identifier: String?, text: String) throws { try inner.type(app: app, identifier: identifier, text: text) }
    func press(app: AppInfo, keyCode: UInt16, modifiers: Set<Modifier>) throws { try inner.press(app: app, keyCode: keyCode, modifiers: modifiers) }
    func screenshot(app: AppInfo) throws -> Screenshot { try inner.screenshot(app: app) }
}

/// A backend whose actions all fail with one error.
final class FailingBackend: AccessibilityBackend {
    let error: HelperError
    init(error: HelperError) { self.error = error }
    private let app = AppInfo(pid: 1, bundleId: "dev.probefn.fixture")
    func launch(bundleId: String, arguments: [String]) throws -> AppInfo { app }
    func attach(bundleId: String) throws -> AppInfo { app }
    func isRunning(_ app: AppInfo) -> Bool { true }
    func terminate(_ app: AppInfo) throws { throw error }
    func tree(app: AppInfo, rootIdentifier: String?, maxDepth: Int) throws -> ElementNode? { throw error }
    func element(app: AppInfo, identifier: String) throws -> ElementNode? { button(identifier) }
    func click(app: AppInfo, identifier: String) throws { throw error }
    func type(app: AppInfo, identifier: String?, text: String) throws { throw error }
    func press(app: AppInfo, keyCode: UInt16, modifiers: Set<Modifier>) throws { throw error }
    func screenshot(app: AppInfo) throws -> Screenshot { throw error }
}

/// Fails `element` lookups with a transient error a set number of times, then delegates.
final class FlakyBackend: AccessibilityBackend {
    let inner: FakeBackend
    var failures: Int
    init(inner: FakeBackend, failures: Int) { self.inner = inner; self.failures = failures }
    func launch(bundleId: String, arguments: [String]) throws -> AppInfo { try inner.launch(bundleId: bundleId, arguments: arguments) }
    func attach(bundleId: String) throws -> AppInfo { try inner.attach(bundleId: bundleId) }
    func isRunning(_ app: AppInfo) -> Bool { inner.isRunning(app) }
    func terminate(_ app: AppInfo) throws { try inner.terminate(app) }
    func tree(app: AppInfo, rootIdentifier: String?, maxDepth: Int) throws -> ElementNode? { try inner.tree(app: app, rootIdentifier: rootIdentifier, maxDepth: maxDepth) }
    func element(app: AppInfo, identifier: String) throws -> ElementNode? {
        if failures > 0 {
            failures -= 1
            throw HelperError(.actionFailed, "cannot complete")
        }
        return try inner.element(app: app, identifier: identifier)
    }
    func click(app: AppInfo, identifier: String) throws { try inner.click(app: app, identifier: identifier) }
    func type(app: AppInfo, identifier: String?, text: String) throws { try inner.type(app: app, identifier: identifier, text: text) }
    func press(app: AppInfo, keyCode: UInt16, modifiers: Set<Modifier>) throws { try inner.press(app: app, keyCode: keyCode, modifiers: modifiers) }
    func screenshot(app: AppInfo) throws -> Screenshot { try inner.screenshot(app: app) }
}

/// Reports the app as gone once a tree has been read.
final class QuitOnReadBackend: AccessibilityBackend {
    let inner: FakeBackend
    var quit = false
    init(inner: FakeBackend) { self.inner = inner }
    func launch(bundleId: String, arguments: [String]) throws -> AppInfo { try inner.launch(bundleId: bundleId, arguments: arguments) }
    func attach(bundleId: String) throws -> AppInfo { try inner.attach(bundleId: bundleId) }
    func isRunning(_ app: AppInfo) -> Bool { !quit && inner.isRunning(app) }
    func terminate(_ app: AppInfo) throws { try inner.terminate(app) }
    func tree(app: AppInfo, rootIdentifier: String?, maxDepth: Int) throws -> ElementNode? {
        quit = true
        return ElementNode(role: "AXUnknown")
    }
    func element(app: AppInfo, identifier: String) throws -> ElementNode? { try inner.element(app: app, identifier: identifier) }
    func click(app: AppInfo, identifier: String) throws { try inner.click(app: app, identifier: identifier) }
    func type(app: AppInfo, identifier: String?, text: String) throws { try inner.type(app: app, identifier: identifier, text: text) }
    func press(app: AppInfo, keyCode: UInt16, modifiers: Set<Modifier>) throws { try inner.press(app: app, keyCode: keyCode, modifiers: modifiers) }
    func screenshot(app: AppInfo) throws -> Screenshot { try inner.screenshot(app: app) }
}
