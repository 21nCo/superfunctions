import Foundation
import ProbeFnMacCore

setvbuf(stdout, nil, _IOLBF, 0)
let handler = RequestHandler(backend: AXBackend())
LineServer.run(
    handler: handler,
    readLine: { Swift.readLine(strippingNewline: true) },
    writeLine: { print($0) }
)
