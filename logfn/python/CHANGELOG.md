# Changelog

## 0.1.0

`logfn` 0.1.0, compared with 0.0.1.

### Migration

- Python 3.10 is the minimum version. 0.0.1 allowed Python 3.9, and pip keeps installing 0.0.1 there.
- Pass the message as the first argument: `logger.info("Signed in")`. `logger.info(msg="Signed in")` raises a `TypeError`, because `msg=` is now a context field like any other keyword.
- `SinkHttp` sends `{"events": [...]}`. 0.0.1 sent the bare array, so update your collector first. This also applies to `server_logger` with a `url`.
- `SinkHttp` raises a `ValueError` for a URL that is relative, not http(s) or contains credentials. 0.0.1 sent a user name and password in the URL as Basic authentication; pass that header in `headers` instead. `auth_token` still sends a bearer token.
- `SinkHttp` no longer uses the proxy environment variables, such as `HTTPS_PROXY`. If your collector is only reachable through a proxy, pass a `transport` that uses it.
- Convert values such as `UUID` and `Decimal` to text before you log them, for example `order_id=str(order_id)`. Values that have no JSON form, bytes included, are now logged as `[unserializable]`; the 0.0.1 console sink wrote their text. Dates, sets and exceptions are still logged.
- `sample` uses default rates for the levels you don't list: 0.1 for `info`, 0.01 for `debug`, 0 for `trace` and 1 for the others. 0.0.1 kept every event of those levels. Set a level to `1.0` to keep all its events.
- `redact(keys=[...])` names additional sensitive keys. In 0.0.1 it limited which context values your patterns were applied to; they now apply to the whole event.
- `enrich_context` keeps an event's own value when the added context has the same key. In 0.0.1 the added value won.
- A pipeline stage that raises drops the event. In 0.0.1 an ordinary exception was reported and the event went on without that stage.
- Timestamps end in `Z` and have milliseconds, such as `2026-01-14T12:00:00.000Z`. `with_request_ids` generates hex ids instead of UUIDs and adds a `spanId` with a new `traceId`.
- The built-in sinks keep each event within 64 KB. A larger event loses its context first.

### Security

- `server_logger` hides passwords, tokens, email addresses and similar values by default, also inside nested data. In 0.0.1 it wrote them in plain text.
- `redact()` works without arguments. It applies the credential rules also when you pass your own `patterns`, and `SinkHttp` redacts every event before sending it. The README describes what the rules cover and how to change them, for example with an `allowlist`.

### Added

- Request logger for the Superfunctions HTTP layer: `request_logger` and `get_request_logger` in `logfn.http`. Install `logfn[http]` and the FastAPI or Flask adapter to use it.

### Changed

- No required packages: `httpx` and `typing-extensions` are no longer installed with `logfn`.
- `SinkHttp` retries after network errors, timeouts and the statuses 408, 429 and 5xx; after any other refusal it drops the batch. `max_queue` limits the events waiting in the queue, excluding batches being sent, and the oldest queued events are dropped when the queue exceeds that limit. While an event loop is running, it sends events by itself. `flush_interval_ms` is how long it waits before it starts to send fewer events than a full batch. Without a running loop, events wait for `await logger.flush()`. 0.0.1 sent each batch once and ignored `flush_interval_ms`.
