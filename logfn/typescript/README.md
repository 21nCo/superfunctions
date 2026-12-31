# @logfn/core

Structured logging for browser and server with redaction, enrichment, sampling
and bounded transports. No runtime dependencies.

**Status:** beta. The package is 0.x, so a minor release can change the API.

```bash
npm install @logfn/core
```

Use the scoped name: the unscoped `logfn` package on npm belongs to someone else.

Coming from 0.1? The
[changelog](https://github.com/21nCo/superfunctions/blob/dev/logfn/typescript/CHANGELOG.md)
lists what to change. The HTTP framework middleware of 0.1 (`http/express`,
`http/fastify`, `http/hono`) and its ingest handler (`http/watch`) are not part
of this version.

## Entry points

| Import | Contents |
| --- | --- |
| `@logfn/core` | Logger, pipeline stages, console and HTTP sinks, plus both helper sets below |
| `@logfn/core/browser` | Everything runtime-neutral plus `captureBrowserErrors` and `attachFlushHooks`; no server code |
| `@logfn/core/server` | Everything runtime-neutral plus `registerProcessHandlers` |
| `@logfn/core/conformance/key-decision-events.json` | Key-decision event fixtures for producers and consumers |
| `@logfn/core/conformance/redaction-vectors.json` | Shared redaction vectors (also used by the Python package) |

Each entry ships ESM (`.js`), CommonJS (`.cjs`) and type declarations. No
entry imports a Node or DOM module, so all of them bundle for browsers; the
package tests bundle `browser` and the root entry with esbuild's browser
platform and fail on any Node built-in.

## Quick start

```typescript
import { createLogger, enrichContext, redactSecFn, sample, sinkHttp } from "@logfn/core";

// Without sinks a logger writes to the local console only.
const local = createLogger({ name: "my-app" });

// Remote delivery is always explicit.
const http = sinkHttp({ url: "https://collector.example.com/ingest" });
const logger = createLogger({
  name: "my-service",
  level: "info",
  pipeline: [enrichContext({ service: "billing" }), redactSecFn(), sample({ info: 0.1 })],
  sinks: [http],
});

logger.error("charge failed", new Error("card declined"));
await logger.flush();
```

To authenticate to the collector, pass `auth: { token }` to `sinkHttp`; the token
is sent as `Authorization: Bearer <token>`.

`devLogger(name)` logs pretty, colored output at `debug`. `serverLogger({ name,
url?, level? })` logs redacted JSON to the console and adds an HTTP sink only
when `url` is given.

## Logger

- Levels: `trace`, `debug`, `info`, `warn`, `error`, `fatal`. The default is
  `info` when `NODE_ENV` is `production`, otherwise `debug`.
- `child({ name, level, ctx, trustedContext, tags, correlation })` inherits sinks, pipeline,
  context and correlation ids.
- An `Error` context is logged as `ctx.error`; any other non-record context
  (string, array, `Date`, `String` wrapper, bytes) as `ctx.value`, never
  spread. Non-array tags (also `baseTags` and child `tags`) are ignored; a child without `ctx` adds none.
- `trustedContext` (logger and `child` option) holds facts the program has
  checked itself, such as who acted and where. Every event carries them in its
  own top-level field `trusted`, beside `ctx`:

  ```ts
  const logger = createLogger({ name: "api", trustedContext: { region: "eu" } });
  logger.child({ trustedContext: { requestId } }).info("saved", { region: "us" });
  // { ..., ctx: { region: "us" }, trusted: { region: "eu", requestId } }
  ```

  A reader that needs to know who did something, or where, must use `trusted`
  only, never `ctx`: base, child and call context and `enrichContext` can write
  any name into `ctx`, but nothing into `trusted`. Only a pipeline stage of the
  program itself can change it. Read it from the structured event or the JSON
  output, not from the pretty console text, which a message can imitate.
  - A child inherits the fields and its own value wins; a value of `undefined`
    is left out, also when the child would inherit one. Values are read once, when the logger or child is created,
    into a JSON-safe copy, and each event gets its own copy of that.
  - The `trusted` record the logger puts into an event holds at most 8 KB of
    JSON, measured before any stage or redaction, which can make the sent field
    larger. Past that it gets `_truncated: true`
    and the room is given out in key order: a value that no longer fits becomes
    `"[max-size]"`, and later ones that fit are kept. A name that does not fit
    even with that marker is left out, so put the facts you need most first.
    A child applies the limit to its own merged facts: one the parent had to
    cut is whole again when the child makes room for it.
  - It is redacted like `ctx`, but `allowlist` does not apply to it: exempt a
    fact with `trustedAllowlist: ["trusted.region"]`, which in turn does not
    exempt a `region` in `ctx.trusted`. Redaction never renames the field
    or hides its size marks. An app that lists `trusted` as a sensitive key
    (`keys: ["trusted"]`) hides the checked facts too: the whole field becomes
    `"[redacted]"`, a text instead of a record, unless `allowlist` names `trusted`.
    The same happens when a redactor's own rules would change the name `trusted`
    to one it treats as sensitive. Another field that redaction renames to
    `trusted` or `trusted#<n>` is kept under a numbered name such as
    `trusted#2`. If that is not the name it had before, its value is always
    masked, also when `allowlist` names it.
  - It counts towards the 64 KB event limit, but an oversized event loses its
    `ctx`, not `trusted`.
- Logging calls and `flush()` never throw. Pipeline and sink failures go to
  `onError` (default `console.error`). `flush()` first waits for pending
  async sink calls (also those made through child loggers, and for up to 16 rounds those an `onError` starts meanwhile), then flushes
  every sink.
  Reading a sink's `flush` or a sink's or stage's `name` is inside the same
  isolation: a throwing getter is reported, and sibling sinks still flush.
  An `onError` that logs through a failing sink, or calls `flush()` while a
  sink's flush fails, is never called for the failure it caused, whether the
  sink throws at once or its promise rejects later (also through child
  loggers or another logger's `onError`); that failure goes to
  `console.error` instead, so one error cannot start a loop.
- `stats()` shows what was lost, for the logger, its parent and its children
  together: `{ dropped, sinks: [{ sink, pending, failedFlushes, dropped }] }`.
  - The outer `dropped` counts events lost before any sink, because a pipeline
    stage or the logger failed. Sampled events are not counted.
  - `sinks` has one entry per distinct configured or attached sink. Its `dropped` counts events by reason:
    `sink_failed` (the sink threw or rejected) and the `sinkHttp` reasons
    `queue_full`, `delivery_failed`, `closed` and `redaction_failed`, which
    cover every logger that uses that sink. A custom sink can report those too,
    from a synchronous `stats()` that returns `droppedByReason`. It must leave
    out events whose call threw or rejected: the logger counts those.
  - `pending` counts async calls that have not settled. It keeps rising when a
    custom sink never settles, so bound the queue of such a sink yourself.
  - Reasons are a fixed list and values are numbers, so the counts hold no event
    content and do not grow with traffic. Read them from a health check or a
    metrics job; they start at zero with each process.
- `registerProcessHandlers(logger)` (server entry): on SIGTERM or SIGINT it
  logs the signal, flushes once, logs nothing after that flush and exits
  with 143 or 130 (128 + the signal number). A second signal while that
  flush is pending exits at once with its own code, so a sink whose flush
  never settles cannot block shutdown. It returns an unregister function.
- A pipeline stage that throws drops the event, so a failing redaction stage
  cannot let an unredacted event through.
- Events are sanitized after the pipeline: errors become `{ name, message,
  stack, cause }`, cycles become `"[circular]"` and unserializable values
  become `"[unserializable]"`. One walk copies at most `MAX_TRAVERSAL` (256K) values and string or key characters; past it values become `"[max-size]"` and object entries stop unread (no later getter runs), so objects shared many times cannot expand exponentially. `ctx`, `trusted` and each schema field (`ts`, `level`, ids) have their own budget; other fields share one. Listing an object's own keys stays linear in their number (JavaScript has no lazy key enumeration); value reads, copies and output are bounded by `MAX_TRAVERSAL`. A date is written as its built-in ISO text (no caller `toISOString` override runs) and is charged like a string, as is each tag on the tags budget. Binary data (`Buffer`, typed arrays,
  `DataView`, `ArrayBuffer`, `SharedArrayBuffer`) becomes `"[unserializable]"`
  too, also in the redaction stage: no text rule could find a secret in its
  bytes.
- Sinks bound the size, after their own redaction, so truncation can never
  cut a secret's delimiter before `sinkHttp` redacts it. Both built-in sinks
  (`validateAndSerialize`) keep every event within 64 KB of UTF-8 JSON: an
  oversized event loses its context; if its other fields are still large,
  metadata is cut to the schema fields of at most 256 characters and tags are
  removed; then the message is shortened. `trusted` is kept, unless a stage
  or redaction made it so large that the event still does not fit: then the same marker as
  for `ctx` replaces it. A `trusted` over `MAX_TRAVERSAL` gets that marker
  already when the event is sanitized, without `_originalSize`. A custom sink receives the
  sanitized event without a size bound.

### Correlation and per-sink event copies

```typescript
const requestLog = logger.child({ correlation: { requestId: "request-123", userId: "user-7" } });
requestLog.info("request accepted"); // requestId and userId are top-level event fields
```

- `correlation` (`traceId`, `spanId`, `requestId`, `userId`, `tenantId`), on
  `createLogger` or `child()`, is copied from the object's own fields. A child's
  values are merged over its parent's, and `undefined` clears an inherited
  value. IDs are strings. Other values are written as text, like tags.
  `userId` and `tenantId` are hidden only by the pipeline's or sinks' redaction.
- Each sink receives its own copy of an event, so a sink may change it.

### Add a sink to a running logger

```typescript
const events: LogEvent[] = [];
const detach = logger.addSink((batch) => {
  events.push(...batch); // events of the logger, its parents and its children
});
logger.info("import started");
detach();
```

- `addSink(sink)` attaches a sink to every logger that shares the same root,
  including siblings and children created later. It returns a detach function
  that may be called more than once.
- A sink that is attached twice, or also listed in `sinks`, receives each event
  once. It keeps receiving events until every attachment is detached, and after
  that only if it is in `sinks`.
- Detaching affects later events only. A flush already in progress can still
  flush the sink. A later `flush()` waits for pending calls, and flushes the
  sink only if it is still configured or attached. Flush a buffering sink
  before detaching it.
- When logging continues during `flush()`, an attached sink can flush in up
  to 16 rounds, each after pending calls settle. With every sink, attached or configured,
  only events logged before the last `flush()` starts are sure to be delivered:
  an event logged while it runs can stay behind when a sink is slow.
- `stats()` lists the attached sinks after the configured ones.

## Key-decision events

One closed, versioned event for every decision about an API key: `stage`
(`verify`, `request_limit`, `quota`, `permission` or `ip`), `decision` (`allow`
or `deny`), `category`, UTC `timestamp`, `correlation` (`requestId`, optional
`eventId`, `traceId`, `spanId`) and `identity` (safe ids, `keyRole`, `scopes`).

```ts
import { createKeyDecisionEvent, fromKeyDecisionLogEvent, toKeyDecisionLogEvent } from "@logfn/core";

const event = createKeyDecisionEvent({
  stage: "quota",
  decision: "deny",
  category: "quota_exceeded",
  correlation: { requestId: "req-1" },
  identity: { tenantId: "tenant-1", keyId: "key-1", scopes: ["billing:read"] },
});
const logEvent = toKeyDecisionLogEvent(event); // for any sink; the event is in ctx.keyDecision
const parsed = fromKeyDecisionLogEvent(logEvent); // { valid: true, event, issues: [] }
```

There is no free text. Ids are 1 to 255 letters, digits, `_`, `.` or `-`;
`category` is a lowercase code of at most 64 characters; a scope is `*`, a name,
`owner:action` or `owner:*`, and an event holds at most 100 scopes: AuthFn does
not limit the scopes of a key, so shorten a longer list. Anything else (unknown
fields and versions, spaces, quotes, header text, URLs, emails) is refused, and
so is a value shaped like a credential: `ak_`, `rk_` and `sk_` keys, AuthFn
secrets with any prefix, Google client secrets, Slack tokens, JWTs, hex of 40
characters or more, and long opaque values. A long opaque value is 32 or more
letters, digits, `_` or `-`, with a capital, a lowercase letter and a digit,
that has more than 28 characters left without its separators and readable parts
(words, numbers and hex groups between separators). So `user_` with a
27-character mixed-case id and `Acme-` with a UUID are accepted.
`createKeyDecisionEvent` and `toKeyDecisionLogEvent` then throw
`KeyDecisionEventError`, so catch it where an event must not affect a decision;
`validateKeyDecisionEvent` returns the issues. Neither repeats the refused
input.

Send the event through a logger, not by calling a sink yourself. A logging call
never throws and never awaits a sink's promise, so a sink that fails or hangs
asynchronously cannot change or hold up the decision, and `logger.stats()`
counts what was lost. Synchronous work of a sink still runs inside the call:

```ts
const { requestId, traceId, spanId } = event.correlation;
const { userId, tenantId } = event.identity;
const log = logger.child({ correlation: { requestId, traceId, spanId, userId, tenantId } });
log[event.decision === "deny" ? "warn" : "info"](event.eventType, { keyDecision: event });
```

The logger writes its own `name`, `ts` and tags around the event, so a consumer
must rely only on `ctx.keyDecision`, read with `fromKeyDecisionLogEvent`.

`@logfn/core/conformance/key-decision-events.json` holds fixtures for both sides.
`logEvent` is what `toKeyDecisionLogEvent(event)` returns, and a consumer reads
the same `event` back from it (or `received`, where `sinkHttp` redacts scopes).
`refused` lists
events a consumer must refuse. The contract has no minor versions: an older
consumer refuses any newer version and any added field, so upgrade consumers
before producers.

A scope whose owner is an HTTP auth header name (`authorization`, `cookie`,
`apikey`, `x-…`, or a name ending in `-key`, `-token`, `-secret`, `-session` and the
like) is refused, because `cookie:value` could be a header. Leave such a scope
out of the event; `api_key:read` is fine.

Limits: these rules go by shape, so they miss some secrets and refuse some ids;
never pass a secret. Apart from the fixed forms above (key prefixes, AuthFn,
Google and Slack secrets, JWTs, long hex), they cannot recognize a secret with
at most 28 opaque characters, with or without a readable prefix, or one in only
lowercase letters and digits; 32-character hex trace ids must pass. Separators
and readable parts inside a random value count too, so about one in ten random
32-character base64url values passes, and under 0.1% of 43-character ones. In a
run of 32 or more characters, an id with more than 28 opaque characters is
refused, and so is an id that ends in `_` and 32 mixed-case characters, the form
of an AuthFn secret.

Use your own request id, not a caller's header. `sinkHttp` always runs the
general redaction below, which writes a scope such as `secrets:read` as
`secrets:[redacted]`; that form is still valid.

## Redaction

`redactSecFn(options)` (stage) and `redactEvent(event, options)` redact the
message, context (recursively, including error name, message, stack and cause) and
every other event field, object keys and top-level field names included (it redacts the sanitized copy, so error fields obey `keys` and `allowlist` like record keys):

- Values under credential-named keys at any depth, of any type (`password`,
  `secret`, `apiKey`, `authorization`, `cookie`, `credentials`, keys ending in
  `token`, `jwt` or `signature`, and a few exact names such as `auth`, `sid`).
  Keys are compared lowercased with punctuation removed; `maxTokens` and
  `tokenCount` are kept. A key whose redacted text is such a name counts too.
- URL credentials (`scheme://<userinfo>@host`, up to the last `@` of the
  authority as URL parsers read it), credential query and fragment
  values (names are percent-decoded; the value runs to the next `&`, `#`,
  whitespace or quote; parameters inside a percent-encoded URL such as a
  redirect target are found too), `name=value` or `Name: value` pairs inside
  strings (any JSON whitespace, newlines and CRLF included, may surround the
  separator, and escaped `\n`/`\r`/`\t` may follow it in once-escaped JSON;
  quoted names may contain spaces and take either separator, as in
  `"api key" = x` or `'api key': x`; quoted values are consumed whole, escaped
  quotes and once-escaped JSON included, across lines to the closing quote
  (a multi-line PEM key included) or to the end of the text when
  unterminated, with any text glued to the closing quote, where a credential
  key or bearer token also takes its own value in; an object or
  array value is consumed to its balanced closing bracket, across lines, or
  to the end of the text when unbalanced), and bearer tokens. A value that already starts with
  the replacement is left alone only when the replacement is all of it.
- Email addresses, by default. `patterns` replaces this default extra list but
  never disables the credential rules.

Each rule reads only caller text: a marker one rule writes is never part of a
later match (`https://MASK@host/path` keeps its host for any replacement), a
sensitive value that runs into a marker takes the whole marker in, and
touching markers are written as one. The rules then run again, keeping the
markers, until the text stops changing and also stays the same with its markers
read as text; text that does not settle in four passes becomes the replacement,
so redacting twice changes nothing. A `patterns` entry that matches the
replacement itself is the exception: its markers are redacted again on each call.

Options: `keys` (extra sensitive key names), `allowlist` (exact exempt paths
such as `user.email`, `items[0]`, `userId`; ctx paths start at the ctx root
and other fields, `msg` included, are named by their field name, in one namespace, so
`userId` exempts both the `userId` field and `ctx.userId`, but not
`ctx.user.userId`), `trustedAllowlist` (the same for the checked facts in the
`trusted` field, such as `trusted.region`; a path names nested fields only, so none exempts
a fact whose own key contains `.` or `[`, and the usual rules apply to it; `allowlist` does not apply there, but naming `trusted` in it
keeps the field from being masked as a whole: the names and values of a record are still
redacted, a text is kept as it is), `patterns`, `replacement`
(default `"[redacted]"`; it must not be empty or read as a sensitive key name
such as `SECRET`, which throws; it is inserted
literally, `$&` or `$1` are not expanded). Cycles become `"[circular]"` and
nesting beyond 32 levels becomes `"[max-depth]"`. Dates are redacted as the
ISO text sanitization writes, so the output is final: no later step adds
unredacted text. The output, like sanitization's, is plain data only: arrays
become fresh plain arrays (an `Array` subclass, a `Symbol.species` override
or a proxy keeps no inherited `toJSON`) and functions, symbols and bigints
become `"[unserializable]"`, so serializing it runs no caller code. Own `__proto__` keys are kept as ordinary keys, here and in
sanitization. Distinct keys that redact
to the same text (two email keys) keep every value: later ones are stored
under `"<key>#2"`, `"#3"` and so on, in key order (an allowlisted top-level name too). Schema field names (`msg`, `level`,
`ctx`, `trusted`, `tags`, the ids) are never renamed or taken: an extra field whose name
redacts to one is kept under `"<name>#2"`, for `trusted` with its value masked unless it had
that name before. When a rule would rename the field `trusted`, or gives another
field the name `trusted` or the name it would give `trusted`, the name written
can differ from the one the rule gives, so to hide such a field list its
original name in the `keys` of that same redactor.

Every value kind is handled alike by redaction and sanitization: `NaN` and
`Infinity` become text; `new String`, `new Number` and `new Boolean` (JS only) become
their primitive, read with the built-in `valueOf` (never an own `toString` or
`valueOf`), so a boxed string is redacted as text, not split into one key per
character; boxed bigints and symbols, like bigints, symbols, functions and
binary data, become `"[unserializable]"`. Any other object (class instances,
`Map`, `Set`, `URL`, proxies) becomes a plain object of its own enumerable
string keys and `toJSON` is never called, so a `URL` becomes `{}`. Kinds are found by brand, not `instanceof`, so an error, date or buffer from another realm (a `vm` context, an iframe) is handled like a local one (an error is what `Error.isError` or the brand check accepts, so a `DOMException` stays an error on every engine; a foreign one, whose class sets its own tag, is read as a record).
Tags are text: strings (also `String` wrappers) are kept, numbers and booleans written as text, and any other tag value becomes `"[unserializable]"` in sanitization and redaction alike, as its JSON text would hide sensitive keys from redaction.

Text rules are heuristics with known limits (the same in both runtimes):
unquoted names with spaces (`pass word=x`), escaped whitespace before the
separator (`\"token\"\n:` in serialized JSON), text after a closing bracket
that ends an unquoted value (`password=abc}TAIL`), a quoted value right after
an unquoted marker (`password=[redacted]"X"`) and query strings encoded twice
(`%253Ftoken%253D`) are not redacted. Log credentials as structured context
under a credential key rather than inside free text.

The rules are shared with the Python package through
`conformance/redaction-vectors.json`; both test suites run every vector, and
whenever `logfn/python` is present the TypeScript suite checks that its copy
matches byte for byte. Rules JSON cannot express (dates, plain-data output
for subclassed or proxied arrays, lists and tuples, own `toJSON` functions)
are covered by each runtime's own tests.

## Sinks

### `sinkConsole({ json, color, levelColors })`

Writes synchronously to the console; `error` and `fatal` go to `console.error`,
`warn` to `console.warn`.

### `sinkHttp(options)`

Posts `{"events": [...]}` to `url` in batches.

- Constructing the sink performs no I/O; the url must be absolute http(s)
  and must not embed credentials.
- Every event is made JSON-safe, redacted (every field, keys included) and
  size-bounded before it is queued, so the request body is exactly what was
  redacted (`redact` adds options; it cannot be turned off).
- The queue holds at most `maxQueue` events (default 5000); the oldest are
  dropped beyond that. A full `batch` (default 50) is sent at once, a partial
  one after `flushIntervalMs` (default 1000).
- Each attempt times out after `timeoutMs` (default 3000; must be above 0).
  The response body is never read: it is cancelled and the request aborted
  once the status is known, so a collector that holds a body open keeps no
  connection. Network errors,
  timeouts, 408, 429 and 5xx are retried up to `retry.attempts` (default 5)
  with exponential backoff from `retry.backoffMs` (default 200). Other
  responses, and exhausted retries, drop the batch. Redirects are never
  followed (`redirect: "manual"`): a 3xx drops the batch without a retry, so
  the body and credentials cannot reach another origin.
- Calling the sink never throws or waits. `flush()` resolves once every event
  accepted before the call is sent or dropped, across as many batches and
  retries as that takes, and never rejects (on a hidden browser page events can
  stay queued, see below); events logged while it waits keep
  their interval timer. `close()` drops later events and settles everything
  accepted before it. `stats()` returns
  `{ queued, inFlight, sent, dropped, droppedByReason, failedBatches }`; `onDrop(count, reason)`
  and `onError(error)` report losses.
- Background timers are unref'd so they do not keep a Node process alive;
  while a caller awaits `flush()` or `close()` the retry backoff and request
  timeout do, so the awaited batch is sent or dropped before exit. In
  browsers the request uses `keepalive` when the body fits in 60,000 bytes of
  UTF-8, a limit shared by all open `keepalive` requests of the page's HTTP
  sinks; otherwise it is sent without `keepalive`.
- When a browser page is hidden or about to unload, a sink with the default
  memory queue hands its undelivered events to the browser at once, as
  `keepalive` requests with the usual headers, cookies and redirect rule, as
  far as they fit in what is left of those 60,000 bytes. They count as sent
  only once the collector confirms them. What does not fit, is not confirmed or
  fails stays queued, and `attachFlushHooks` starts no other request for it.
  While the page is hidden, the sink sends only what fits in this way, also of
  events logged meanwhile, and the rest goes out when the page is visible
  again. A `flush()` on a hidden page waits for open requests containing
  events accepted before the call, then resolves with the rest still queued.
  Hiding the page also stops retry backoff for requests from the memory queue.
  A pending `beforeunload` hook uses the same keepalive-only flush rule even
  while the page is visible. Only
  `close()` still sends or drops everything. On a page that stays open after
  all, the usual delivery goes on. Events can still be lost when the page
  closes, and an event can arrive twice. A configured `fetch` that ignores its
  abort `signal` may still deliver an event after `timeoutMs`, even one already
  counted as dropped. The sink listens for these page events until `close()`,
  so close a sink you no longer use.
- `fetch` can be supplied; by default `globalThis.fetch` is used per request.
  An instrumented `fetch`, `onDrop` or `onError` may log to the same sink or
  call its `flush()`/`close()`: those calls join the running delivery and
  settle with it. A `fetch` that awaits its own sink's `flush()` before
  responding waits on itself, so that attempt ends only at `timeoutMs`.
  A drop or error caused while `onDrop` or `onError` runs (for example by
  logging to a closed or full sink) is counted in `stats()` but not reported
  to that callback again, so a callback is never re-entered. Events that
  `onDrop` or `onError` logs to the same sink synchronously (directly or
  through a logger) are their diagnostics: when a batch made only of them
  later fails or is dropped, it is counted, its error goes to
  `console.error`, and neither callback is called, so a collector that
  always fails cannot turn one event into an endless chain of requests. A
  batch that also holds an independent event is reported as usual. Events a
  callback logs later (after an `await` or a timer) are not recognized as
  its diagnostics. Events the sink's own `fetch` logs synchronously are diagnostics too: a queue holding only them is sent
  after `flushIntervalMs`, so such a `fetch` adds at most one request per interval. Events it logs after an `await` are ordinary events,
  so with a small `batch` (such as 1) each starts the next request at once, an endless chain: do not, or log through a logger without that sink.
- Redaction runs synchronously in the logging call over the whole,
  untruncated event (linear in its size; about 0.5-1.2 s for a 10 MiB
  message), so keep very large payloads out of log calls.

#### Keep events across page loads (`offlineBuffer: "indexeddb"`)

By default undelivered events wait in memory and can be lost when the page closes.
A browser app can store them in IndexedDB instead:

```typescript
const http = sinkHttp({
  url: "https://collector.example.com/ingest",
  auth: { token },
  offlineBuffer: "indexeddb",
  offlineKey: accountId, // stored as is: an id, never a secret
});
```

- Events are stored before they are sent, already redacted, and only the exact
  events the collector accepted are removed. A new sink for the same queue
  sends what an earlier page left behind after `flushIntervalMs`, or on
  `flush()`.
- Delivery is at least once. The collector can receive an event twice: when
  two tabs share a queue, or when the page closes between the response and the
  removal.
- When delivery fails after all attempts, the events stay stored, `onError` is
  called, and the sink tries again after 30 seconds (or `flushIntervalMs` when
  that is longer), on `flush()`, or on the next page load.
- `flush()` and `close()` reject when events could not be stored, sent or
  removed after sending. After a failed `close()` the sink accepts no new
  events, but `close()` can be called again.
- `flush()` and `close()` cover every event stored before the call and the
  events the sink itself accepted before it. When tabs share a queue, they may
  also cover, and reject for, an event that another tab stores around the call.
- While `flush()` cannot read the store, `onError` is called for the first
  failure only, so it may call `flush()` itself. The others go to
  `console.error`, and each `flush()` still rejects.
- A collector that answers 400, 413 or 422 may refuse the content of an event.
  The batch is split until the refused events are alone, and the others are
  delivered. After ten refusals that leave events stored, with no acceptance
  between them, delivery pauses. The next delivery resumes after those rows.
  A refused event stays stored and is retried like a failed delivery. A proxy can
  give the same answer for a reason that passes. Until it is accepted or
  displaced by newer events, `flush()` and `close()` reject, and new events
  wait up to 30 seconds (or `flushIntervalMs` when that is longer) for the
  next try.
- When your collector uses one of these statuses only for events it will never
  accept, list it: `permanentRejections: [422]`. An event refused alone with
  that status is then dropped as `delivery_failed`.
- The queue keeps the newest `maxQueue` events, counted over all tabs that share
  it. The sink whose write exceeds the limit counts the drop (`queue_full`), and
  `stats().queued` includes the stored events as of its last access.
- A queue belongs to `url` plus `offlineKey`. A sink with `auth`, `headers` or
  a url with a query or fragment must set `offlineKey`; use one per account, and
  per destination when headers or a secret select it, so that no event is sent
  with another account's credentials or to another project. The path is stored
  too, so do not use this mode with a secret in the path. The query is stored
  only as a hash, and another query is another queue.
- `sinkHttp` throws for a url parameter named like a credential (`token`,
  `sid`, or a name in `redact.keys`): it could be a secret or select the
  destination. Send a secret in `auth` or `headers`. When the value is public,
  add the parameter in a custom `fetch` and make it part of `offlineKey`.
- Requests are made with `credentials: "omit"`: the browser's cookies can belong
  to another account by the time stored events are sent. Authenticate with
  `auth` or `headers`. A custom `fetch` must keep this setting.
- `sinkHttp` throws when IndexedDB is not available, as in server-side
  rendering. Events that cannot be stored later (for example on a full disk)
  are lost and not sent: the storage error goes to `onError`, and the promise
  returned by the sink call rejects. The sink's `stats()` leaves them out; a
  logger counts them as `sink_failed`.
- An event logged just before the page closes can be lost while its write is
  still running.
- Events that `onDrop`, `onError` or `fetch` log synchronously to the same sink
  are stored too, and count towards `maxQueue`. They are sent after
  `flushIntervalMs` or with other events, and neither callback is called when
  only such events are lost.

## Other stages

- `enrichContext(static, dynamic?)`: adds fields; event context wins.
- `sample(rates, { random })`: per-level keep rate (defaults: error, fatal,
  warn 1; info 0.1; debug 0.01; trace 0).
- `withRequestIds({ generate })`: adds W3C-sized trace, span and request ids
  when the event has none. `parseW3CTraceContext(header)` validates a
  `traceparent` value.

## Development

```bash
npx turbo run build typecheck test lint --filter=@logfn/core...
```

`npm test` runs the unit and conformance tests and then
`scripts/verify-packed.mjs`, which packs the package, installs the tarball
offline into a clean project outside the repository and runs ESM, CommonJS and
type-checked consumers against it.
