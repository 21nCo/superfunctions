---
title: "Redaction"
description: "How LogFn redacts secrets from an event's message, context, tags and other fields before a sink sees them."
---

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
become fresh plain arrays (an `Array` subclass, an array with a `Symbol.species`
override or a proxied array is copied into a plain array, without its `toJSON`) and functions, symbols and bigints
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
Tags are text: strings (also `String` wrappers) are kept, numbers and booleans written as text, and any other tag value becomes `"[unserializable]"` in sanitization and redaction alike: written out as JSON text, an object's keys would no longer be visible to redaction.

Text rules are heuristics with known limits:
unquoted names with spaces (`pass word=x`), escaped whitespace before the
separator (`\"token\"\n:` in serialized JSON), text after a closing bracket
that ends an unquoted value (`password=abc}TAIL`), a quoted value right after
an unquoted marker (`password=[redacted]"X"`) and query strings encoded twice
(`%253Ftoken%253D`) are not redacted. Log credentials as structured context
under a credential key rather than inside free text.

The rules are shared with the Python package `logfn` (0.1.0 and later) through
`conformance/redaction-vectors.json`; both test suites run every vector, and
whenever `logfn/python` is present the TypeScript suite checks that its copy
matches byte for byte. Rules JSON cannot express (dates, plain-data output
for subclassed or proxied arrays, lists and tuples, own `toJSON` functions)
are covered by each runtime's own tests. The `trusted` field and
`trustedAllowlist` exist only in the JavaScript package.
