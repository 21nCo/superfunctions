---
title: "Patching edge cases"
description: "Exactly what each collector reads and replaces, and the limits against page code that patches the same APIs."
---

This page is the detailed contract behind [Patching and `stop()`](/docs/patching-and-stop). You
need it only if your page or a library also wraps `console`, `fetch`, `XMLHttpRequest` or
`WebSocket`, or patches platform intrinsics.

## Console and network
`ConsoleCollector` wraps `console.log/info/warn/error/debug`; `NetworkCollector`
wraps `fetch` and `XMLHttpRequest.prototype.open/send`. Overlapping collectors
share one set of wrappers. `stop()` on the last running collector restores
exactly the functions that were replaced, but only where its own wrapper is
still installed: if another library wrapped them after `start()`, the catchfn
wrapper stays in that chain, passes calls through and records nothing.

The network collector never changes the application's request: the original
arguments pass through untouched (a `null` or `undefined` receiver of `fetch`
becomes `globalThis`), and observation never runs the application's
iterators, getters or conversions (except the fulfilled value's `then` read
described below). The page's `fetch` and
`XMLHttpRequest.prototype.open` run first. Before they run, observation reads
only a string URL argument, or a platform `URL` argument through the `href`
getter captured when catchfn loads. The `URL` is read only where that
getter's brand check runs no Proxy trap, which a probe checks at load.
Browsers and current Node check an internal slot, which runs none. On Node
18.17 the brand check runs a trap, so there a `URL` argument is recorded as
`[UNREAD_URL]`. A `Request`, `init` or headers
argument is read only after the call returns, and `send` reads nothing from
its arguments. A native `fetch`, or a wrapper that calls one synchronously,
has read the request by then. The application's own arguments and results
are read through the `URL`, `Request`, `Response`, `Headers`, `Promise`,
`XMLHttpRequest` and `EventTarget` getters and methods captured at load, so a
patch the page makes to those later never runs on them. Two exceptions:

- An `XMLHttpRequest` defined or replaced after catchfn loads has its getters
  captured when `start()` installs the wrappers.
- Redacting the captured URL string after the call uses the live `URL` and
  `URLSearchParams` API (see [Redaction](/docs/redaction)), so a page that patches it can run
  code at that point.

Known limit: no script can tell a Proxy apart, so a stateful Proxy `init` or
headers object can observe the reads made after the call. Attribution can be
wrong after the input is consumed through a `fetch` installed before `start()`
that defers the native call, or through a reused `init` or `Request`,
including values an earlier wrapper changed.

When the page's `fetch` returns a plain platform `Promise` (not a subclass,
with no own properties, while `Promise.prototype.constructor` and
`Promise[Symbol.species]` are still the platform's), `fetch` returns a
promise derived from it through the `Promise.prototype.then` captured at load.
It settles with the same value or
reason one microtask later and carries the application's rejection handling:
a rejection the application leaves unhandled is reported once, with the
original reason, and a handled one is not reported. Observation records
`status`, `statusText`, `duration` and response headers from it and never
raises. Only that promise's identity changes. Two limits follow from deriving
a native promise, and no script can avoid them:

- Resolving the derived promise reads the page value's `then`, as resolving
  any promise does. A platform `Response` has none, unless the page adds one
  (on the response, `Response.prototype` or `Object.prototype`); a callable
  one is then adopted.
- Only handlers on the returned promise count. A rejection handled solely on
  the page's own promise (by a `fetch` wrapper installed before `start()`, or
  on a shared promise) is reported as unhandled if the caller drops the
  returned promise.

Any other result (a custom thenable, a `Promise` subclass, a promise with own
properties, or any promise once the page replaced Promise's `constructor` or
species) is returned unchanged, its `then` is never called by catchfn, and
it is recorded when the call is made, without `status` or `duration`. A
stopped wrapper reads nothing at all. What observation then records:

- `init.headers` is captured only from a platform `Headers` object (not a
  subclass, and only while neither it nor `Headers.prototype` has a replaced
  iterator), a plain array of `[name, value]` string pairs or a plain record
  of string data properties. Any other form (a generator, `Map.entries()`, an
  accessor, a custom iterator, a non-string value, more than 200 pairs) is
  not read and the request is recorded without `requestHeaders`. The headers
  of a `Request` input and of the response are read from the platform's own
  header list, so a replaced `Headers` iterator does not affect them. On a
  runtime whose `Headers.prototype.forEach` runs the iterator (Node 18.17,
  probed at load), no headers are recorded while the iterator is replaced.
- `init.method` and `init.headers` are read only from own data properties.
- The URL is read from a string, a platform `URL` (only where the load-time
  probe found its `href` brand check trap-free) or a platform `Request`;
  any other input is recorded as `"[UNREAD_URL]"` (`UNREAD_URL`), and a method
  that is not a string as `"[UNREAD_METHOD]"` (`UNREAD_METHOD`).

The captured URL goes through `redactUrl` and the captured headers through
`redactHeaders`.

## Errors

`ErrorCollector` adds `error` and `unhandledrejection` listeners to the
global (the window, or a worker's global scope) and removes them on the last
`stop()`; it replaces nothing and never cancels an event, so the page's own
handlers and the browser's console report run as before. Where the global is
not an event target (plain Node) it records nothing. The listeners go on
through the `EventTarget` methods captured at load, or, where the global is
not a platform event target but has its own `addEventListener` (a test
environment such as Vitest's jsdom, which copies a window's members onto
Node's global), through that method. There a running collector counts as a
page error listener, so the environment no longer fails a test on an
uncaught error while it runs.

- An uncaught error is read from a platform `ErrorEvent` through the getters
  captured at load: `message` is the browser's text (`"Uncaught Error: boom"`)
  when it has one. The collector omits `data:` filenames because they contain
  inline source. Other filenames go through `redactUrl`. The numeric `lineno`
  and `colno` are kept. An `error` event that is not an `ErrorEvent` (one the page
  dispatches itself) is ignored.
- An unhandled rejection's reason is read through the captured
  `PromiseRejectionEvent` getter, and an `unhandledrejection` event that is
  not a `PromiseRejectionEvent` is ignored. Only on a runtime without that
  class is the reason read from the event's own `reason` data property.
- A thrown value or reason that is an `Error` gives `name`, `message` and
  `stack`, serialized as one entry; reading diagnostics can run the error's own
  getters. A linear scan replaces absolute and `data:` stack URLs with
  `[REDACTED_URL]` without expanding the retained input prefix. A URL token's
  numeric suffix can belong to the URL, so the scan masks it too. The browser's
  numeric error-event fields described above still carry locations. A `data:`
  token masks the rest of its line because inline source can include spaces
  and frame-like text. That rule can also hide a function label that contains
  `data:`. Any other value is serialized into
  `value`, and `message` holds it as text (a string as is, anything else as
  its JSON). An uncaught error whose `ErrorEvent.error` is `null` or
  `undefined` has no `value`: a cross-origin `"Script error."` and an
  uncaught `throw null` or `throw undefined` look the same there, and only the
  browser's `message` tells them apart. A rejection keeps a `null` or
  `undefined` reason in `value`.

## WebSockets

`WebSocketCollector` replaces the global `WebSocket` with a `Proxy` of the
page's class (statics, `prototype`, `instanceof` and subclassing keep
working) and wraps the `send` its sockets inherit, on the prototype that
defines it (`WebSocket.prototype`, also when the global is a subclass); the last `stop()` restores
both where its own wrapper is still installed, as above. Every target is
resolved before anything is replaced, so `start()` never throws: a global it
cannot replace (or a failure part way) is rolled back, a wrapper it cannot
remove is left inert, and the collector records nothing. Each restore runs on its own, so one that throws
does not stop the others. Only sockets constructed while a collector runs
are observed: the constructor adds `open`, `message`, `close` and `error`
listeners before the page can add its own. They are removed after the
socket's `close` event and from every socket on the last `stop()`; the
page's own listeners stay and the socket is never closed. Sockets are held
only weakly, so a running collector never keeps one alive, also one that
fails without a `close` event. A restart observes
new sockets only. A class that extended `WebSocket` before `start()`
constructs through the page's own class and is not observed.

- Messages record their direction and their size in bytes: a string's UTF-8
  length (counted with the `String.prototype.charCodeAt` captured at load),
  or the size of an `ArrayBuffer`, typed array, `DataView` or `Blob`
  through the platform getters captured at load, each used only when a
  probe at load shows its brand check runs no `Proxy` trap. A browser's
  `Blob` getter qualifies; Node's reads a symbol property, which runs a
  trap, so on Node a `Blob` is recorded without `size`. Another payload
  type is recorded without `size`. The payload itself is never recorded.
- `send()` on a socket constructed while no collector ran is passed straight
  to the page's `send`, unobserved. On an observed socket the page's `send`
  always receives the caller's arguments unchanged, and observing it runs
  no page code. Before it only the socket's membership and `readyState`,
  the clock, and the length of an `ArrayBuffer`, typed array or `DataView`
  are read (a library's `send` may transfer the buffer, detaching it). A
  `Blob` and a string are sized after the `send` returns; `readyState` is
  read again only for an object the platform's own `send` converts (below).
- Only a `send()` on an open socket is recorded, its `readyState` read
  before the call through the getter captured at load: the platform throws
  while connecting (it still throws) and discards the data once the socket
  is closing or closed (nothing is recorded). A `send` that transmits and
  then closes the socket is recorded. An object other than binary data (a
  bare `SharedArrayBuffer` included) is converted by the `send` itself,
  which can run page code that closes the socket and discards the data, and
  is recorded without `size`. Through the platform's own `send` (the one the
  `WebSocket` at load defines; a replacement installed on its prototype
  before catchfn loads counts as it), which never closes a socket itself,
  such an object is recorded only if the socket is still open after the call.
  Through a library's or subclass's `send` the collector cannot tell that
  discard from a library that transmits and then closes, so the state
  before the call decides and such a discard is recorded as sent.
- Event attributes are read only through the platform getters. A `message`
  or `close` event the page dispatches on a socket itself, which is not a
  platform `MessageEvent` or `CloseEvent`, is ignored where the runtime has
  that class. Only on a runtime without the class (or for a stand-in socket
  class without a `url` or `readyState` getter) is the attribute read from
  an own data property; a getter there is never run.
- In a browser window or worker, which fires socket events trusted, an
  untrusted event (`isTrusted` false, read through the platform getter) is
  ignored, whatever its type. Node fires its socket events untrusted, so
  there `isTrusted` is not checked; instead, on every runtime, an `open` is
  recorded once and only on a socket whose `readyState` is open (or
  closing, when an earlier listener closed it during the event), and a
  `close` only on a socket whose `readyState` is closed. A page-dispatched
  `error` event is not detected on Node.
- `url` is the socket's `url` attribute (through the getter captured at load
  when the global class inherits from the platform's) through `redactUrl`. A close
  event records `code` and `wasClean` through the `CloseEvent` getters
  captured at load. On a runtime without a global `CloseEvent` (Node 22),
  whose close events keep them in getters, they are omitted rather than read
  through a getter that cannot be verified. Its `reason` is not recorded.
- A refused handshake fires `error`; browsers and Node 24 then fire a
  `close` with code 1006, which Node 22 omits. The collector records what
  the runtime emits.
- A recorded `size` is always a nonnegative safe integer; a size a platform
  getter reports as anything else is omitted and the event kept.
- `start()` reentered while it installs (page code run by reading the global
  or adding a listener) is a no-op, and a `stop()` during that install leaves
  the session at once: a socket constructed meanwhile is never observed, also
  after a restart. Each collector holds at most one subscription.
- Timestamps of the console, error and WebSocket collectors come from the `Date.now`
  captured at load. An observation whose clock gives anything but a
  nonnegative safe integer is dropped; the event or send itself is unchanged.
  Loading never throws: with no `Date.now` to capture then (a throwing
  accessor, or none), every observation is dropped.

Known limit: against hostile same-realm page code (patched intrinsics such as `Set`
methods, accessor-backed sockets or payloads, Proxies, forwarding
library `send` methods), WebSocket send evidence is best-effort. Such code
can make a `send` the platform discarded be recorded as sent, run while a
send is observed, start a collector that then receives a send already under
way, or report a binary size that differs from what the platform sent. These
stay guaranteed: `send()` behaves as without the collector, collectors never
throw, every event is valid v1, `stop()` restores every hook CatchFn still
owns, and each instance holds one subscription. If another library wraps
`send` after CatchFn starts, `stop()` leaves that later wrapper in place and
CatchFn's wrapper may stay in its call chain, recording nothing.
