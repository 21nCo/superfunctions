# ProbeFn macOS helper protocol

`probefn-macos-helper` reads one JSON request per line on stdin and writes one JSON response per line on stdout. It answers every request line, in order, one at a time. stderr is free for diagnostics and is not part of the protocol.

Protocol version: **1** (`ping` reports it).

## Framing

- One JSON object per line, UTF-8, terminated by `\n`. Blank lines are ignored.
- A request line longer than 1,048,576 bytes is answered with `line_too_long` and not parsed.
- A line containing a raw NUL byte (which includes UTF-16 or UTF-32 text) is `malformed_json`.
- A response never contains a raw newline.
- End of input ends the helper. `shutdown` ends it after its response.
- One helper drives one application at a time. `launch` or `attach` sets that application; every other request acts on it.

## Request

```json
{"id":"1","type":"click","identifier":"greet-button"}
```

| Field | Type | Used by |
| --- | --- | --- |
| `id` | string, optional | echoed in the response; `null` when absent |
| `type` | string, required | every request |
| `bundleId` | string | `launch`, `attach` |
| `arguments` | string array | `launch` (passed to the application) |
| `identifier` | string | element requests; matches `AXIdentifier` exactly |
| `text` | string | `type` |
| `key` | string | `press` |
| `modifiers` | string array | `press`: `command`/`cmd`, `shift`, `option`/`alt`, `control`/`ctrl` |
| `condition` | string | `wait`: `exists` (default), `absent`, `enabled`, `valueEquals` |
| `expected` | string | `wait` with `valueEquals` |
| `timeoutMs` | integer 0–120000 (no fraction or exponent) | `wait` (default 5000) |
| `maxDepth` | integer 0–64 (no fraction or exponent) | `tree` (default 8) |
| `path` | string | `screenshot`: write the PNG here instead of returning it |

Unknown fields are ignored. A missing or empty required field, an empty `type` or `identifier`, or a field with the wrong JSON type is `invalid_request`; the response still carries the request's string `id`. An explicit `null` for any request argument counts as the wrong type (`type` itself must be a string, or the line is `malformed_json`). A non-string `id` is treated as absent.

## Response

Success:

```json
{"id":"1","ok":true,"result":{}}
```

Failure:

```json
{"id":"1","ok":false,"error":{"code":"element_not_found","message":"no element with AXIdentifier 'x'"}}
```

`id` is always present (`null` when the request had no string `id`). A success has `result` and no `error`; a failure has `error` and no `result`. `message` is for people and may change; `code` is the contract.

## Requests

### `ping`

Request: `{"id":"1","type":"ping"}`
Response: `{"id":"1","ok":true,"result":{"protocol":1}}`

### `launch`

Launches the application by bundle id without activating it, or reuses it when already running.

Request: `{"id":"1","type":"launch","bundleId":"dev.probefn.fixture","arguments":["--demo"]}`
Response: `{"id":"1","ok":true,"result":{"pid":4242,"bundleId":"dev.probefn.fixture"}}`
Errors: `permission_denied`, `app_not_found`, `timeout` (launch took over 30 s), `action_failed`.

### `attach`

Attaches to an already running application.

Request: `{"id":"1","type":"attach","bundleId":"dev.probefn.fixture"}`
Response: as `launch`.
Errors: `permission_denied`, `app_not_running`.

### `tree`

The accessibility tree below the element with `identifier`, or below the application when `identifier` is absent. Each node has `role`, `enabled`, `children`, and when present `identifier`, `title`, `value` (string, integer, number or boolean) and `frame` (`x`, `y`, `width`, `height`, screen points). The walk stops at `maxDepth` levels and at 20,000 nodes. Identifier lookups search at most 20,000 nodes and 64 levels; a search that finds nothing because a limit skipped part of the tree, or because the application did not answer, is `action_failed`, never `element_not_found`. `read` and `wait` report a failed `AXValue` or `AXEnabled` read as `action_failed` rather than a default.

Request: `{"id":"1","type":"tree","maxDepth":2}`
Response: `{"id":"1","ok":true,"result":{"tree":{"role":"AXApplication","enabled":true,"children":[{"role":"AXWindow","enabled":true,"children":[]}]}}}`
Errors: `no_session`, `element_not_found`, `app_terminated`, `invalid_request`.

### `click`

Presses the element (`AXPress`); when the element has no press action, clicks the center of its frame with mouse events.

A press that opens a modal can make the target unresponsive for a few seconds; the helper then reports success, because the press was delivered.

Request: `{"id":"1","type":"click","identifier":"greet-button"}`
Response: `{"id":"1","ok":true,"result":{}}`
Errors: `no_session`, `element_not_found`, `app_terminated`, `action_failed`, `permission_denied`.

### `type`

Focuses the element when `identifier` is given, then types `text` as keyboard events to the application (any Unicode).

Request: `{"id":"1","type":"type","identifier":"name-field","text":"Ada"}`
Response: `{"id":"1","ok":true,"result":{}}`
Errors: as `click`.

### `press`

Presses one key with optional modifiers. `key` is a single ANSI-layout character (`a`–`z`, `0`–`9` and `` = - ] [ ' ; \ , / . ` ``) or one of: `return`/`enter`, `tab`, `space`, `delete`/`backspace`, `escape`/`esc`, `forwarddelete`, `home`, `end`, `pageup`, `pagedown`, `left`, `right`, `up`, `down`, `f1`–`f12`. Names are case-insensitive. An unknown key or modifier is `invalid_request`.

Request: `{"id":"1","type":"press","key":"a","modifiers":["command"]}`
Response: `{"id":"1","ok":true,"result":{}}`
Errors: `no_session`, `invalid_request`, `app_terminated`, `action_failed`.

### `read`

Reads the element's `AXValue` (`null` when it has none).

Request: `{"id":"1","type":"read","identifier":"name-field"}`
Response: `{"id":"1","ok":true,"result":{"value":"Ada"}}`
Errors: `no_session`, `element_not_found`, `app_terminated`.

### `wait`

Polls every 100 ms until the condition holds or `timeoutMs` passes. `valueEquals` compares `expected` with the value's text form (strings as they are, numbers and booleans as JSON, such as `1` or `true`). A lookup that fails while the application is running is retried until the deadline, then reported. `timeoutMs` 0 checks once. If the application quits while waiting, `absent` succeeds and the other conditions fail with `app_terminated`.

Request: `{"id":"1","type":"wait","identifier":"greeting-label","condition":"valueEquals","expected":"Hello, Ada!","timeoutMs":2000}`
Response: `{"id":"1","ok":true,"result":{}}`
Errors: `no_session`, `timeout`, `app_terminated`, `invalid_request`, `action_failed` (the last lookup failure, at the deadline).

### `screenshot`

Captures the application's frontmost on-screen window as PNG. Without `path` the PNG comes back base64 encoded in `png`; with `path` it is written there and `path` comes back instead.

Request: `{"id":"1","type":"screenshot","path":"/tmp/window.png"}`
Response: `{"id":"1","ok":true,"result":{"width":640,"height":480,"path":"/tmp/window.png"}}`
Errors: `no_session`, `permission_denied` (Screen Recording), `element_not_found` (no on-screen window), `app_terminated`, `action_failed`, `timeout` (over 30 s).

### `quit`

Asks the application to quit, waits up to 5 s for it to exit, and clears the session.

Request: `{"id":"1","type":"quit"}`
Response: `{"id":"1","ok":true,"result":{}}`
Errors: `no_session`, `app_terminated`, `action_failed`.

### `shutdown`

Answers, then ends the helper. The application keeps running.

Request: `{"id":"1","type":"shutdown"}`
Response: `{"id":"1","ok":true,"result":{}}`

## Error codes

| Code | Meaning |
| --- | --- |
| `malformed_json` | the line is not a JSON object with a string `type` |
| `line_too_long` | the line exceeds 1,048,576 bytes |
| `invalid_request` | a field is missing, empty, out of range or unknown |
| `unknown_type` | `type` is not a request above |
| `no_session` | no `launch` or `attach` yet, or the application was cleared by `quit` or after it terminated |
| `app_not_found` | no installed application has that bundle id |
| `app_not_running` | `attach` found no running application |
| `app_terminated` | the application quit before or during the request (the helper checked that the process is gone); the session is cleared |
| `element_not_found` | no element has that `AXIdentifier` |
| `action_failed` | the system refused the action |
| `timeout` | a `wait` condition, launch or screenshot ran out of time |
| `permission_denied` | Accessibility (or, for screenshots, Screen Recording) permission is missing for the helper |
| `backend_failure` | an unexpected internal error |

A malformed line gets an error response and the helper keeps reading. A target application that quits mid-request gets `app_terminated`; the helper itself stays up and accepts a new `launch` or `attach`.

## Scope

Elements are matched by `AXIdentifier` only (the SwiftUI `.accessibilityIdentifier` and AppKit `setAccessibilityIdentifier`). Label and position targeting, and iOS, are not supported.
