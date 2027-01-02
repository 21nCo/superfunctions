# Redaction corpus

The shared case set for the SecFn redaction engine (SEC-6). It holds every existing OAuth, SearchFn, SecFn scanner, nos detector, LogFn, CatchFn, ReviewFn and ProbeFn case, Nucleum's PostHog capture cases, and ApiFn's shared redaction vectors, capture shapes and collection runner cases, in one input format, runs each case against the product implementation that ships today, and commits what that implementation hides as the floor a shared engine must meet.

## Layout

- `schema.ts`: the case manifest format and its validator.
- `evaluate.ts`: span resolution and the floor each case records.
- `cases/<product>.ts`: the cases, grouped by source; `cases/logfn-generators.ts` holds the LogFn generators.
- `drivers/<product>.ts`: one driver per suite, running cases against the shipped implementation; `drivers/vendor/` holds the released oauth-core source, and `drivers/logfn_python.py` runs the Python LogFn redactor.
- `floor/<product>.json`: the recorded floor, one line per case (`floor/logfn-python.json` for the second LogFn runtime, plus `floor/logfn-python-cases.json` exported for Python CI).
- `test_logfn_python.py`: pytest entry point that runs `drivers/logfn_python.py` over `floor/logfn-python-cases.json` on Python 3.11 so the Python CI job checks the `logfn-python` floor too.
- `floor-suite.ts`: the floor, span and coverage checks every test file shares.
- `secret-literals.ts`: the check that no case file commits a credential-shaped literal.
- `manifest.test.ts`: the committed-literal check over every case file, plus schema, coverage and floor checks for OAuth, SearchFn, SecFn and nos.
- `logfn-watchfn-catchfn.test.ts`: the schema, coverage and floor checks for LogFn (both runtimes) and CatchFn, plus generator determinism and runtime agreement.
- `reviewfn-probefn-nucleum.test.ts`: the schema, coverage and floor checks for ReviewFn, ProbeFn and Nucleum, plus family coverage and the ReviewFn typed-field check.
- `apifn.test.ts`: the schema, coverage and floor checks for ApiFn, plus vector-file coverage and the dev provenance check.

## Case format

Each case has an `id`, an `origin` (`source` coverage key, `repository`, `ref`, and a `file` and `test` name or a `card`; `reconstructed` when the defect record was not available locally and the case is rebuilt from its family description), a `status`, the `product`, the `entry` it runs through, an optional `context` (known secrets, field rules, named public fields, options), the `input` (a literal, or `{ build }` for values that need runtime construction), the `hidden` spans that must not appear in the output, the `safe` text that must survive exactly, and optional `bounds`.

Statuses:

- `shipped`: behavior of a released version. The shipped implementation hides every hidden span, keeps every safe span and meets the bounds.
- `intended`: an approved fix that is not shipped yet. The floor records what ships today.
- `deferred`: accepted as pre-existing or deferred; `disposition` names where it is tracked.

A case with an `optIn` (`payment`, `identity`) is a product-context opt-in: the product chooses to hide it (CatchFn's card numbers and identity keys), and it is not a default every product must hide.

Cases in the `detection-only` group are scanner-only negatives (fixtures, templates, paths, identifiers, allow markers). They describe what a detector reports, not output policy.

A hidden span with `scoped: true` is checked only in the output at its `path`: ReviewFn keeps a credential spelled like an enum value (`completed`, `high`) in its typed field by design, while the same text must leave free-text fields; LogFn allowlist cases keep an allowlisted field at its path while checking other occurrences and short values at theirs. A hidden span with `exact: true` checks for the exact text in the output without input offsets or delimiter-fragment checks (used for LogFn conformance vector `absent` assertions, including texts under three characters, shared fragments, or default markers that never appear in the input); a driver that reports the serialized event has it checked there, as the conformance suites do, so safe text may hold it when JSON escaping keeps it out of the event. A scoped path with `maskedAs` is hidden only when its output field holds exactly that masked value (used for CatchFn's numeric byte-budget fields, where a changed number is not masked, and for every LogFn conformance vector field whose expected text holds the marker, so a partly masked value is a miss). `bounds.maxOutputBytes` checks that the serialized output stays within a UTF-8 byte ceiling (used for CatchFn's byte-budget cases). An `expect` object names facts the output must show besides its text (ProbeFn's redaction count and paths, a comparator's finding IDs, where an OAuth value was truncated); the driver reports them as `details`, the floor records them, and a shipped case must match them exactly.

Fixture secrets are obviously fake and assembled at runtime; no committed literal has a real credential format. A made-up value under a credential name (`password`, `token`, `secret`, `key` and the like), as a field or as `name=value` text, either reads as fake (`test-…`) or is assembled at runtime (`fake("pwd-", "private")`, `${…}`), so generic password detectors do not flag it; the case input stays the same. `manifest.test.ts` fails when a case file breaks this, through the `@secfn/core` scanner and a credential-assignment check over every string literal.

## Drivers and the floor

| Product | Implementation | Hidden means | Safe means |
| --- | --- | --- | --- |
| `oauth` | `@superfunctions/oauth-core` 0.2.2: `packages/oauth-core/src/redaction.ts` at tag `superfunctions-oauth-core-v0.2.2`, vendored in `drivers/vendor/` (pinned by SHA-256, kept LF through `.gitattributes`, and listed as an intentional copy in `.jscpd.json` and `.sonarcloud.properties`) because `dev` has unreleased changes. `details`: where a case naming `expect` truncated a string value, or the exact values of named fields carrying the configured `redactionMarker` | no part of the span (nor a delimiter-separated fragment of three or more characters) is in the redacted value | the text is in the redacted value; a named field keeps its value and type at its path |
| `searchfn` | `searchfn/adapter-contracts/src/redaction.ts` on `dev`, the shared redactor used by the Elasticsearch, Meilisearch and Postgres adapters | as for `oauth` | as for `oauth` |
| `secfn` | `@secfn/core` 0.0.5 scanner on `dev` | the input is reported and no report (table, JSON, SARIF) prints the span or a fragment of it. A finding's `context` field is not printed by any report, so it is not output here. Spans no single finding covers are also listed under `unflagged` | no finding flags the text |
| `nos` | `thyaravind/nos` `secret-detectors.mjs` at `0cdbb19e` | a finding's match covers the span | no finding flags the text |
| `logfn` | the dev TypeScript redactor, `logfn/typescript/src/pipeline/redact.ts` `redactEvent` (released as `@logfn/core` 0.2.0) | as for `oauth`, in the redacted event's JSON | as for `oauth` |
| `logfn` (`floor/logfn-python.json`) | the dev Python redactor, `logfn/python/src/logfn/redact.py` `redact_event` (released as `logfn` 0.1.0) | as for `oauth`, in the redacted event's JSON | as for `oauth` |
| `catchfn` | `catchfn` 0.3.0: `catchfn/typescript/src/utils/redaction.ts` on `dev`, unchanged since that release | as for `oauth` | as for `oauth` |
| `reviewfn` | ReviewFn on `dev`: `reviewfn/core/src/redaction.ts` with REV-45 and REV-46 (`redactHarnessOutput` after the run's own `verifyHarnessReferences`, `redactHarnessEvents`, `redactDisplayText`) and the CLI harness adapter's transcript (`reviewfn/harness-cli/src/adapter.ts`); unreleased after `@superfunctions/reviewfn-core` 0.1.3 | as for `oauth`; a `scoped` span only at its path. `details` counts the redacted output's references that still pass the run's checks, which a redacted spelling must never do, with inspected paths and uninspected scopes listed separately, and says whether slot links keep their targets and counts | a typed field keeps its value and type at its path |
| `probefn` | ProbeFn on `dev` (unreleased after `probefn-cli-v0.1.0`): `@probefn/storage` `redactSensitiveData` (`details`: count and paths, or the rejection), the core checkpoint writer (`createCheckpoint`, which masks DOM, accessibility and layout snapshots before writing them and rejects a capture it cannot mask safely; the output is every string in the written files or, for a rejection, the public error and every file left behind except the screenshot), and the visual-baseline comparator `diffSemanticLayouts` (`details`: finding IDs and the evidence each finding cites) | as for `oauth` | as for `oauth` |
| `apifn` | The ApiFn redactor, `apifn/core/src/redact.ts` on `dev` (`@apifn/core` 0.4.5, with API-80, API-71 and PR #1397). Direct replay uses `redactText`, `redactUrl`, `redactBody`, and `redactHeaders`. Cases from `redact-capture.test.ts` and the `-internal` cases from `redact-families.test.ts` (blocks 2007, 2030, 2176, and 2339, which call `redactBodyIn`) use the internal emitters called by those suites. `details.provenance`: run again with a recording capture (a header map one field at a time, its value as the input), every marker it writes over input was reported and every reported value is input text, as `redact-capture.test.ts` checks it; `details.stable`: a second pass changes nothing, as the vector file requires of its `structured` cases; `details.unchanged`: the output is the input exactly, for the `kept` references. The response collector (`createCredentialRegistry`) for the weak-name case (`details.unchanged`: its scrub returns the echo exactly), `redactJsonValue`, the registry's collect-then-scrub and add-then-scrub, and the collection runner's own redactor (`@apifn/collections` 0.0.9 `runCollection` source on `dev`; `details`: the sent request's headers, and whether its body holds a marker) | as for `oauth`; for the collector case, in the registry's scrub of a later echo of the case's spans | as for `oauth` |

Error stacks hold machine paths, so span offsets are located in the input without them; the redacted output a reader sees still includes them. A native stack that cannot be read without running code (an accessor, or a non-enumerable stack before Node 22) is unverified, so no hidden span is credited there. The same rule covers any value the harness cannot fully read (a proxy, an arguments object, a key, a class with private fields, a visible field behind an accessor): it is unknown, which never counts as hidden or kept and never stops the case. Explicit span text that is not found in an input with such a value is unverified too: its label starts with `unverified-` instead of giving offsets, and it counts as missed or lost. A proxy's traps are never run. A named safe field that holds an accessor or a function is lost, because neither shows that the value survived.

Nucleum has no implementation here, so its cases have no floor; they are checked for format, spans and coverage only.

Each floor entry lists the hidden spans the implementation hides (`hidden`) and misses (`missed`), and the safe spans it keeps (`kept`) and loses (`lost`); `secfn` entries also list `unflagged` spans. A `shipped` case has no missed, lost or unflagged span. Spans are `start-end` offsets in the input (in the named field for structured input, or in the visible text of a value).

### LogFn

LogFn's floor is what the two mirrored redactors on `dev` hide. They were first released in `@logfn/core` 0.2.0 and the Python `logfn` 0.1.0. Every LogFn case is still marked `intended`: the labels were not changed with those releases, so for LogFn they do not tell whether a case is released. The default rules on `next` (`default-redaction.ts` and `default_redaction.py`) are not on `dev` yet. Both runtimes run every LogFn case and must record the same floor; a case they disagree on is `deferred` with both floors recorded. A LogFn input has the shape of a conformance vector's `input` (`msg`, `ctx`, `tags`, `userId`, `tenantId`, `fields`, with the `$error`, `$ref`, `$bytes` and `$dag` encodings), plus `$subclass` (`{ items, serialized }`: a list subclass holding `items` whose own serializer yields `serialized`) and `$layers` (the vector's caller layers, carried in the input so their secrets are spans); `context.options.redaction` holds the vector's redaction `options`. A vector case hides its `absent` and `$match.excludes` texts and the input text its expected output replaces with the marker; a span that shares a fragment with other text is checked through its distinctive parts.

The Python driver needs Python 3.10 or later (`REDACTION_CORPUS_PYTHON` names another interpreter); without one, its committed floor is checked alone.

The LogFn generators come from `next` at `3258385847` (`default-redaction.test.ts` and `test_default_redaction.py` build the same inputs from the same key table and separator list). Each family enumerates its whole cross product; the corpus keeps a seeded sample (`SEED`, `SAMPLE_SIZES` in `cases/logfn.ts`), and a case ID ends in the item's index in the product. The test pins each family's size, its first sampled indices and a digest of the whole sample. The BMP family takes its letters from fixed ranges, so it does not depend on the runtime's Unicode version.

WatchFn's LogFn-integration cases need the WatchFn LogFn adapter, which is only on `next`; they are tracked in SEC-24.

### ReviewFn, ProbeFn and Nucleum

Every ReviewFn case is `intended`, because the REV-45 and REV-46 redaction on `dev` is not released yet. The CLI transcript case's adapter is unchanged since `reviewfn-harness-cli-v0.1.3`, but it runs on the dev core redactor, which changed after the `reviewfn-core` 0.1.3 that release pins. The cases come from the REV-45 and REV-46 contract tests and fixtures. The dev redactor meets each of them: it keeps typed fields, hides free text and keeps redacted references from passing the run's checks. Report assembly stores the events through `redactHarnessEvents`, which the event case runs; the assembly wiring, gate launch, archive, argument, strict UTF-8, truncated or overflow logs, missing proof and cleanup stay with ReviewFn as integration checks.

ProbeFn's storage redactor cases are `shipped`. The checkpoint and comparator cases come from the PROBE-9, PROBE-43 and PROBE-37 candidate (`daa66c269`), which is not reachable here, so they are rebuilt from the defect records as `reconstructed` and `intended`. Their floor is what `dev` persists today. The checkpoint cases hand the writer the snapshots a capture source returns, so live-value sampling and iframe retries are described by their inputs, not exercised. Persistence proof (count, digest, versioned manifest, a file replaced between write and manifest, retryability), pixels and trace ZIPs stay with ProbeFn.

Nucleum's TIDY-712 candidate (`07b67ce2a`) and its suite are not reachable here, so its cases are `reconstructed` and `intended`; the Nucleum migration reconciles them. Consent gating, route, replay and autocapture policy, and project-token handling stay with Nucleum.

### ApiFn

The ApiFn floor was measured against `dev` at `7368930512a9bac8f188c532c451cedfcc8ca759`, including the registered-path hostname matching change in PR #1397.

Each case records what the dev redactor hides today, the floor a shared engine must meet; the source tests themselves assert provenance, so the hidden spans of the capture shapes are that floor, not a separate ApiFn assertion. The ApiFn cases come from the shared vector file (`apifn/collections/__tests__/fixtures/redaction-vectors.json`, read where it lives, with `{V}` filled by a fake value at runtime) and the capture test's header and URL shapes. Every shape and configured text is a case; a combination case holds one form with every prefix and suffix, each text redacted on its own; a URL case holds the scheme x separator x userinfo x host references of one scheme and separator that a WHATWG parser reads with userinfo against the vector base (`userinfoRefs`), and the six `kept` references must come back unchanged. The other references only carry the capture test's provenance check, which stays with ApiFn, as do its source check that markers are written only through `mask()` and the `derivePieces` and `droppedMembers` work counts. Core cases with status `intended` record dev behavior. The redactor hides each of them with intact provenance, except two same-scheme relative references read against a base and a rate-limit count it masks under a weak `*tokens` header name (`deferred` to SEC-7). The runner cases are `shipped` in `@apifn/collections` 0.0.8.

The redact-families cases (`cases/apifn-families.ts`, `cases/apifn-families-part2.ts`, and `cases/apifn-families-part3.ts`) cover all 4,621 lines and 275 test blocks of `redact-families.test.ts` at `93b96d34b` (121 blocks in lines 1 to 1956, 43 blocks in lines 1957 to 3196 including the four API-71 coverage groups, and 111 blocks in lines 3197 to 4621 covering PR #553 review rounds 1 to 5, delta review, `form-body-media-type-parameter-match`, and the 7 API-80 `it.todo` rows now active on `dev`; `93b96d34b` is the pinned source of the test blocks while the existing `drivers/apifn.ts` replays every case against `dev`'s current `apifn/core/src/redact.ts`, which already includes API-71 and API-80). A case ID starts with a source line in its block; a case holds the block's table rows as a batch, each redacted on its own, so a span is hidden only when no row's output shows it. Per-row assertions of the source are recorded as `details`: `expected` (the whole output), `frozenExpected` (whether `dev` matches the frozen `split-reference/api-60` expectation where `dev` intentionally diverged), `keeps`, `absent` (in any letter case, decoded leniently per output when `decoded: true`), `segments` (the URL resolves to as many path segments, each exactly as written unless it shows a marker or held a hidden span; `"masked"` excuses only a segment that shows a marker), `sameCount`, `parses`, `stable` (including `"uncapped"` for non-structural uncapped rows), `suffixCheck` (suffix retention on non-structural rows), `targetCheck` (parsed host, path segments, safe query parameter and relative-reference preservation), `unchanged`, `member` (the emitted body's `value` member is the marker; a `"within"` row also takes a masked body, or a member that shows a marker and no longer holds the whole input value), `complete` (no collector reported its source incomplete), `parity` (captured exactly when a direct member is), `levels` (logarithmic registry level count and one-batch scrub parity), `finalUrlThrows`, `eitherCompleteOrEchoed`, `verified`, `walkCapture` (`walkJson` capture `unparsed`, `unparsedCount`, `found`, `foundCalls`, `notFoundCalls` and `throws`), `bodyCapture` (`redactBodyIn` capture `unparsed` and `found`, uniform or per row), `registryUnmutated` (supplied registry stays unchanged across standalone replay), `headerMapCheck` (`readHeaderMap` completeness, exact/sorted/contained headers and `redactHeaderMap` capture `unparsed`), `formClass` (`isFormBody` RFC 9110 classification), `reportShape` (result slot count, result statuses, exact summary object and undefined withheld fields at their output paths), `lifecycleCheck` (LogFn reporter throw and diagnostic emission counts), and `sourceCheck`. Exchanges go through `apifn.collectThenScrub` (one registry per exchange: collect the request, response and diagnostics, emit each field, scrub a later echo), registry work through `apifn.registry` (add or batch-add, then scrub), and the lines 2197 and 2202 source checks through `apifn.sourceCheck`. Line 673 (`has one exchange reader: no second traversal decides it`) has no manifest entry of its own and runs directly in `apifn.test.ts`. Work blocks record `details.linear`, the source's own check: timing (eight times the size under 24 times as long, with block 1207 using the frozen block's fastest-of-three samples including URL construction and a 0.05 ms floor on both sizes), deterministic URL-parse character count (line 2130), deterministic `View` character count (line 3176), decreasing-batch scrub ratio (line 2665), deterministic scrub call/character scaling (lines 3418 and 3968), or deterministic `isFormBody` proxy-read and array-visit counts (lines 4306 and 4478). The pinned relative URL todo rows (`2868-api71-userinfo-todo-url`) now check that dev's public `redactUrl` masks the inherited written and decoded userinfo. Known API-71 gaps whose remaining clauses are recorded on `dev`: `2868-api71-userinfo-todo-collect` (percent-encoded base drops host after collect-then-scrub), `2923-api71-xml-todo-unquoted-secret{,-plain,-xml}` (`dev` still emits the unquoted `client_secret` value while keeping the close tag, trailing tail and `redactText` idempotence), `2985-api71-shared-todo-getter` (changing getter is read twice; one `code`/`client_secret` name/value `collectRequest` cell drops `"safe sibling"`), and `2985-api71-shared-todo-access-first` (changing getter is read twice, misses `V` capture and drops `"safe sibling"`, while emitting no `V`). Withholding a whole result is the report boundary's rule, not the redactor's, and that boundary is not on `dev`. For the echo cases whose source runs through its own `engineReport` helper (and line 343), the driver restates that helper's rule, whatever the case expects: a collector that throws, a header map that is not all text, an incomplete response, caller-reported `provenanceIncomplete`, or a hop without its URL or Location triggers withholding. The request URL, response body and both redirect fields receive the marker even when missing. An absent request body, header map, exchange URL, response URL, sibling error or echo stays absent. As an opt-in exception for withheld `attempts` and `assertions` lists, only cases setting `withholdListFields: true` (the dedicated block 1135 capped rows) emit withheld `error` / `expected` fields on records and preserve empty capped slots as `undefined` (`null` in JSON) instead of filling them with the withholding marker; earlier report cases omit the option to keep their existing emitted shapes unchanged. The other work blocks run without it, so emission is timed too. So `withheld` (the named fields hold the withholding marker) and `reportShape` (which derives `summary` from the input `reportMeta.summary`, keeping numeric counts under withholding) check that rule in the driver, not product code; what the redactor itself does with such an exchange is recorded by `echoed` and `complete`.

The frozen report cases from `split-reference/api-60` (`18a274a25ab`) live in `cases/apifn-report.ts`:
- `apifn:split-reference:redact-families.test.ts`: covers all 90 `it`/`it.each` test declarations of `split-reference/api-60:apifn/core/__tests__/redact-families.test.ts` (comment line 210 contains the prose words `it (` which gives 91 under a naive regex; 26 blocks have titles not present in `93b96d34b`, not 28). 34 blocks have their own manifest entries (38 cases total: block 357 has URL and collector entries, block 1135 has dedicated `Infinity` and `2 ** 32` entries for attempts and assertions with withheld `error` and `expected`, block 1167 has report and LogFn entries, and block 1207 has its public `redactUrl` timing entry): the 26 unique report-boundary blocks (lines 138, 184, 193, 281, 295, 438, 445, 452, 544, 552, 631, 648, 660, 818, 828, 838, 848, 861, 873, 1017, 1028, 1048, 1068, 1135, 1140, 1167, covering `danglingPrefix` clipped-body trimming, untrusted/non-integer list lengths via `listLength`, revoked proxies, throwing descriptors, own `__proto__`, and report-level withholding; block 138 also records its second-scrub divergence separately as `expected: true, frozenExpected: false`) plus line 53, which checks the emitted response body in both field orders, line 1207 timing public `redactUrl`, and the 6 same-titled blocks that differ from `dev` (lines 262, 357, 990, 1199, 1255 where `dev` diverged after the round 14/15 ledger reset, each recording `expected: true` for `dev`'s output and `frozenExpected: false` against the frozen expectation, plus line 1243 at its frozen 4,000/1,000 `< 10` benchmark contract). The other 56 blocks match SEC-31 inputs and assertions verbatim aside from `sanitizeRunReport`/`sanitizeRequestResult` vs `engineReport`/`engineResult` (and `.replace` vs `replaceFirst` at L90, and L763 matching the L673 source check in `apifn.test.ts`): lines 27, 39, 81, 90, 103, 113, 128, 146, 169, 205, 217, 223, 248, 257, 268, 274, 287, 302, 345, 352, 368, 397, 404, 462, 497, 508, 521, 574, 607, 614, 618, 683, 697, 741, 747, 754, 763, 788, 794, 798, 885, 894, 910, 944, 950, 975, 981, 1079, 1084, 1090, 1097, 1194, 1202, 1214, 1225, 1239.
- `apifn:split-reference:logfn-boundary.test.ts`: covers all 14 test blocks of `split-reference/api-60:apifn/core/__tests__/logfn-boundary.test.ts` (lines 34, 52, 63, 79, 91, 116, 127, 155, 168, 189, 199, 232, 244, 257). `dev` exports a `logfnReporter` (`apifn/core/src/integrations/logfn.ts`) that does not redact and has no run lifecycle; only the redacting version lives on `split-reference/api-60`. So these 15 floors describe that frozen reporter's rules with `dev`'s redaction functions rather than exercising `dev`'s unredacting reporter: the driver restates the run-lifecycle rules (validating streamed outcome fields on `onRequestComplete`, buffering raw results until `onComplete`, emitting leveled diagnostic/result/summary events, widening and re-collecting active registries across overlapping runs, releasing buffered raw results even when a diagnostic sink throws, and dropping mixed streamed results when overlapping runs complete without `results`), just as it restates `withheld`, while delegating all credential collection and text/URL/JSON redaction to `dev`'s `createCredentialRegistry`, `collectNamed`, `redactTextIn`, `urlIn` and `walkJson`.

The API-80 cases (`cases/apifn-api80.ts`, alongside the three earlier `apifn/api80/*` cases in `cases/apifn.ts`) cover `apifn/core/__tests__/redact-api60-report-fields.test.ts` at `2971432367a`: bounded JSON traversal with per-slot unreadable fields, the standalone `redactJsonValue` final width recheck and `readHeaderMap` growth guard, case-insensitive free-text Basic/Bearer with adjacent labels and prose controls, same-key and collapsed-key joined header scrubs, decoded Basic password registration (including short word-boundary and unretainable values), and `standalone-redact-body-derived-pieces-not-registered` across ambiguous form/text, `text/plain`, JSON leaf, JSON member, markup echoes, and nested URL/XML paths.

`text/plain` free-text credential parity check (SEC-89): before API-80, `redact-families.test.ts` (L4186) noted that the text pass only registered opaque pieces for a `text/plain` body. On `dev` (with API-80's `capture.explicit`), a line-start `X-Api-Key: <value>` body is masked by `redactBody` and registered by both `collectRequest` and `collectResponse` for both `Content-Type: text/plain` and no `Content-Type`, while unconfirmed mid-line prose (such as `note: X-Api-Key: testplainpass`) is masked in output and intentionally left unregistered under both; no ApiFn gap remains.

The `@secfn/redaction-corpus` workspace runs the ApiFn and ReviewFn/ProbeFn/Nucleum suites with the source workspaces installed. `@secfn/core` runs the other TypeScript suites.

nos is a private repository, so CI checks its committed floor alone. To run its driver and re-record its floor, point `NOS_AUTOMATIONS_DIR` at a nos checkout. To re-record every floor after a deliberate change, run these commands from the repository root:

```sh
REDACTION_CORPUS_RECORD=1 NOS_AUTOMATIONS_DIR=/path/to/nos npm test -w @secfn/core -- test/redaction-corpus
REDACTION_CORPUS_RECORD=1 npm test -w @secfn/redaction-corpus
```

Intended cases with a time bound are slow on the shipped implementation (seconds per case), so a default run checks their committed floor without running them; set `REDACTION_CORPUS_SLOW=1` to run them too. Recording always runs every case.

The cases here are the closed set for these products. Forms found later outside it are deferred to SEC-7.

## Coverage

The test fails if a source below has no cases or a different count, or if a case names a source that is not listed. The table lists every case.

<!-- coverage:start -->
| Source | Contents | Cases |
| --- | --- | ---: |
| `oauth:redaction.test.ts` | `packages/oauth-core/src/__tests__/redaction.test.ts` on `dev` | 16 |
| `oauth:oauth-core.test.ts` | `packages/oauth-core/tests/oauth-core.test.ts` redaction block on `dev` | 5 |
| `oauth:redaction-entry.test.ts` | `redaction-entry.test.ts`: root and browser entry assertions | 2 |
| `oauth:redaction-gaps.test.ts` | `redaction-gaps.test.ts` at `54d97f7e6` (reference vectors only; not a baseline) | 6 |
| `oauth:SFNS-482` | SFNS-482 closed set: `code` and camelCase keys in structure and text, escaped authorization keys | 16 |
| `oauth:SFNS-485` | SFNS-485 relative and encoded forms | 6 |
| `oauth:shipped-floor` | Floor cases 0.2.2 already hides | 7 |
| `oauth:stress` | 1 MB, 128 KB and 64 KB guards from `redaction-gaps.test.ts` | 4 |
| `oauth:SFNS-383:assignment-key-run-hides-credential-suffix` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:authorization-line-redaction-crosses-embedded-url` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:credential-value-lone-cr-fails-open-quadratic` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:credential-value-terminator-weaker-than-base` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:credential-value-truncated-at-separator` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:diagnostic-error-code-cross-realm` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:diagnostic-error-code-masked` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:embedded-url-opaque-skips-text-redaction` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:embedded-url-opaque-span-skips-path-assignments` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:embedded-url-trailing-scan-swallows-neighbour` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:empty-public-assignment-consumes-credential-assignment` | SFNS-383 defect family (reconstructed) | 3 |
| `oauth:SFNS-383:hash-route-detection-splits-form-fragment` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:malformed-utf8-replacement-width` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:nested-percent-decode-invalid-utf8-replacement` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:nested-percent-utf8-replacement` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:nested-url-decode-layering` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:nested-url-encoding-throws-on-lone-surrogate` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:nested-url-malformed-utf8-replacement` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:nested-url-parameter-quadratic-scan` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:relative-url-bypasses-free-text-redaction` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:relative-url-encoded-key-quoted-value` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:relative-url-form-parameter-early-return` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:relative-url-quoted-glued-suffix-overmask` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:relative-url-skips-redaction` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:relative-url-splits-quoted-credentials` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:secret-field-getter-evaluated` | SFNS-383 defect family (reconstructed) | 1 |
| `oauth:SFNS-383:twice-encoded-absolute-userinfo` | SFNS-383 defect family (reconstructed) | 1 |
| `searchfn:redaction.test.ts` | `next:searchfn/adapter-contracts/__tests__/redaction.test.ts` | 20 |
| `searchfn:adapter-tests` | `next:` Elasticsearch, Meilisearch and Postgres adapter redaction tests | 3 |
| `searchfn:SFNS-319:form-1` | SFNS-319 form 1: scheme words and folded continuation | 4 |
| `searchfn:SFNS-319:form-2` | SFNS-319 form 2: bracket keys up to four segments, public control, five segments (deferred) | 11 |
| `searchfn:SFNS-319:form-3` | SFNS-319 form 3: quoted query and fragment values, apostrophe control | 3 |
| `searchfn:SFNS-319:form-4` | SFNS-319 form 4: authority passwords, callback-route control | 2 |
| `searchfn:SFNS-319:form-5` | SFNS-319 form 5: linear work across repeated fragments | 4 |
| `searchfn:SFNS-133:searchfn-auth-scheme-redaction-leaks-secret-values` | SFNS-133 defect family (reconstructed) | 1 |
| `searchfn:SFNS-133:searchfn-query-container-redaction-skips-encoded-keys` | SFNS-133 defect family (reconstructed) | 1 |
| `searchfn:SFNS-133:searchfn-redaction-fold-scan-quadratic` | SFNS-133 defect family (reconstructed) | 1 |
| `searchfn:SFNS-133:searchfn-structured-redaction-masks-operational-keys` | SFNS-133 defect family (reconstructed) | 1 |
| `searchfn:SFNS-133:searchfn-url-fragment-redaction-copies-secret-prefix` | SFNS-133 defect family (reconstructed) | 1 |
| `searchfn:SFNS-133:searchfn-url-prepass-strips-embedded-userinfo-scheme` | SFNS-133 defect family (reconstructed) | 1 |
| `searchfn:SFNS-133:searchfn-url-query-key-route-truncation` | SFNS-133 defect family (reconstructed) | 1 |
| `searchfn:SFNS-133:searchfn-url-redaction-rewrites-fragment-routes` | SFNS-133 defect family (reconstructed) | 1 |
| `searchfn:SFNS-133:searchfn-userinfo-span-quadratic-rescan` | SFNS-133 defect family (reconstructed) | 1 |
| `secfn:scanner.test.ts` | `secfn/core/src/__tests__/scanner.test.ts` on `dev` | 3 |
| `secfn:scanner-size.test.ts` | `secfn/core/src/__tests__/scanner-size.test.ts` on `dev` (content bound only) | 1 |
| `secfn:next:scanner.test.ts` | `next:secfn/core/src/__tests__/scanner.test.ts`: JSON omission, neighboring snippets, PEM and PGP material, overlap in both orders | 7 |
| `secfn:next:cli/run.test.ts` | `next:secfn/cli/src/run.test.ts` | 2 |
| `nos:secret-scan.test.mjs` | nos `secret-scan.test.mjs`: credential formats, inline/trailing/comment/long lines, long-line guard | 42 |
| `nos:detection-only` | nos `secret-scan.test.mjs` scanner-only negatives (`detection-only` group) | 26 |
| `logfn:default-redaction.test.ts` | `next:logfn/typescript/src/core/default-redaction.test.ts` and `next:logfn/python/tests/test_default_redaction.py`: named cases (keys and identities, scheme words, Authorization schemes, errors and cycles, quoted and unterminated values, structural and separator keys, exact paths, prototype keys, console, HTTP, whole JSON, escapes, subclass serialization) | 27 |
| `logfn:redact-cycles.test.ts` | `next:logfn/typescript/src/pipeline/redact-cycles.test.ts` | 1 |
| `logfn:generated:key-form` | Every table key x spelling x form x context (message, body string, structured field) | 40 |
| `logfn:generated:separator-escape` | Every table key x separator x literal or escaped spelling x placement x form | 40 |
| `logfn:generated:bmp-separator` | Separator agreement over BMP code points inside a key | 12 |
| `logfn:generated:nested-json` | JSON inside JSON strings, one to three layers, in a message and a body string | 10 |
| `logfn:generated:escape-layer` | Escaped and case-folded key letters, one decoded layer | 12 |
| `logfn:generated:long-separator` | Separator runs over 64 KiB after every table key, and before a value | 6 |
| `logfn:generated:shared-prefix` | Table keys that prefix a longer table key | 2 |
| `logfn:generated:no-at-sign` | The adversarial no-at-sign runs, each followed by an email | 8 |
| `logfn:generated:preview-email` | Body previews cut at 200 characters inside an email | 3 |
| `logfn:generated:preview-bearer` | Body previews cut at 200 characters inside a Bearer token | 3 |
| `logfn:generated:preview-password` | Body previews cut at 200 characters inside a `password=` value | 3 |
| `logfn:redaction-vectors.json` | `logfn/typescript/conformance/redaction-vectors.json` on `dev` (byte-identical to the Python copy) | 27 |
| `catchfn:redaction.test.ts` | `catchfn/typescript/test/redaction.test.ts` on `dev`: nesting and arrays, custom fields, byte-budget fixtures, prototype keys, cards, query names, userinfo, fragments, invalid URL, header casing | 20 |
| `catchfn:key-patterns` | Each built-in CatchFn key pattern; card and identity keys are opt-ins | 13 |
| `reviewfn:rev37-structured.contract.test.mjs` | `reviewfn/core/test/rev37-structured.contract.test.mjs` at REV-45 (`2bacdf384`): credentials spelled like keys, enums, event types and evidence kinds; telemetry; colliding IDs; pending reference probes on abort | 21 |
| `reviewfn:redact-harness-output-enum-allowlist` | REV-45 defect family | 1 |
| `reviewfn:redact-harness-output-untrusted-collections` | REV-45 defect family | 1 |
| `reviewfn:redacted-id-unsalted-digest-oracle` | REV-45 defect family | 1 |
| `reviewfn:redaction-collision-false-verification` | REV-45 defect family | 1 |
| `reviewfn:reference-probe-ignores-abort` | REV-45 defect family | 1 |
| `reviewfn:report-assembly-event-redaction-removed` | REV-45 defect family | 1 |
| `reviewfn:structured-evidence-reference-redaction` | REV-45 defect family | 1 |
| `reviewfn:verified-code-symbol-locator-mismatch` | REV-45 defect family | 1 |
| `reviewfn:verified-scope-echo-in-coverage-reason` | REV-45 defect family | 1 |
| `reviewfn:verified-source-excerpt-secret-echo` | REV-45 defect family | 1 |
| `reviewfn:gate-log-overlapping-credential-redaction` | REV-46 defect family | 1 |
| `reviewfn:REV-46:display-patterns` | Written for the corpus from `redactDisplayText` in `reviewfn/core/src/redaction.ts` at REV-46: a credential marker inside a value, `sk-` values | 2 |
| `reviewfn:harness-cli/redaction.test.ts` | `reviewfn/harness-cli/test/redaction.test.ts` (adapter unchanged since `reviewfn-harness-cli-v0.1.3`): a credential as written and under nested JSON escaping in a short CLI transcript; the 4 MB memory and time bound stays with that test | 1 |
| `probefn:storage/redaction.test.ts` | `probefn/packages/storage/test/redaction.test.ts` on `dev`, with its snapshot: values, counts and paths | 8 |
| `probefn:core/checkpoints.test.ts` | `probefn/packages/core/test/checkpoints.test.ts` on `dev`: a healthy checkpoint keeps its snapshots | 1 |
| `probefn:checkpoint-source.test.ts` | `browser-runner/test/checkpoint-source.test.ts` on the candidate (reconstructed): password, textarea, hidden CSRF, OTP and card classification, blank and short values | 6 |
| `probefn:checkpoint-redaction.ts` | `probefn/test/checkpoint-redaction.ts` on the candidate (reconstructed): nested frames, DOM escapes, run and session IDs, public ID names, reserved keys | 5 |
| `probefn:ax-assignment-span-breaks-structure` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:ax-sensitive-control-role-attribution` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:admin-checkpoint-source-drops-live-values` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-ax-iframe-capture-retry` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-ax-unchecked-state-spans` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-dom-snapshot-shape` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-fixed-key-credential-rejection` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-form-value-derived-field-leak` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-html-nonlinear-parse` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-html-script-double-escape-boundary` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-layout-foreign-control-type` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-layout-id-derived-from-form-value` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-live-form-sampling-race` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-long-value-propagation-cost` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-metadata-redaction-count` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-metadata-split-credential-rows` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-noscript-srcdoc-duplicate-text-credential` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-pairing-quadratic-group` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-redaction-analyzer-identity` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-redaction-marker-collision` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-redaction-rejection-marked-retryable` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-snapshot-assignment-value-boundaries` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-snapshot-shape-bypasses-redaction` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-text-element-srcdoc-false-failure` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-text-element-textarea-false-failure` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:dom-markup-pattern-coverage` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:dom-noscript-markup` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:form-value-global-substring-overredaction` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:layout-element-id-secret-leak` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:layout-elementid-form-value-leak` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:live-form-values-not-bound-to-capture` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:short-form-value-over-redaction` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:visual-baselines/compare.test.ts` | `probefn/packages/visual-baselines/test/compare.test.ts` on `dev`: the missing primary CTA finding | 1 |
| `probefn:PROBE-37` | PROBE-37 comparator cases (reconstructed): marker-free and partly masked layouts, repeated selectors, contradictory labels, legacy neutral evidence, primary-CTA legacy removal, distinct array references, moves and resizes | 8 |
| `probefn:checkpoint-masked-selector-semantic-identity` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:checkpoint-redaction-legacy-baseline-identity` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:redacted-layout-semantic-identity-collision` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:semantic-diff-same-label-matching-collapse` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `probefn:visual-baseline-normalized-finding-id-collision` | ProbeFn checkpoint redaction defect family (reconstructed) | 1 |
| `nucleum:TIDY-712` | TIDY-712 card acceptance (reconstructed): public-link fragment, OAuth code and state, access and session tokens, relative and encoded redirects, look-alikes, errors, bare and decoded Basic and Bearer values | 11 |
| `apifn:redaction-vectors.json:shapes` | `apifn/collections/__tests__/fixtures/redaction-vectors.json` `shapes`, through `redactText` | 112 |
| `apifn:redaction-vectors.json:configured` | The same file's `configured` texts, with their `redactHeaders` | 8 |
| `apifn:redaction-vectors.json:combinations` | The same file's `combinations`: one case per form, every prefix x suffix | 31 |
| `apifn:redaction-vectors.json:urls` | The same file's `urls`: `userinfoRefs` by scheme and separator through `redactUrl` against the base, and the `kept` references | 59 |
| `apifn:redaction-vectors.json:structured` | The same file's `structured` cases through the Layer 1 function their kind names; a second pass changes nothing | 41 |
| `apifn:redact-capture.test.ts` | `apifn/core/__tests__/redact-capture.test.ts` at `93b96d34b`: round 20-25 strong and weak-name header shapes, URL shapes on every URL position, the weak-name registry gate | 66 |
| `apifn:runner.test.ts` | `apifn/collections/__tests__/runner.test.ts` (`@apifn/collections` 0.0.8): header and body redaction in the run report | 2 |
| `apifn:API-80` | API-80 (`redact-api60-report-fields.test.ts` at `2971432367a`): bounded JSON traversal and standalone `redactJsonValue` width recheck, case-insensitive Basic/Bearer and adjacent labels, joined header values, decoded Basic passwords, and standalone derived-piece registration | 107 |
| `apifn:redact-families.test.ts` | `apifn/core/__tests__/redact-families.test.ts` at `93b96d34b`, all lines 1 to 4621: one case or more for 274 of the 275 test blocks (121 in lines 1 to 1956, 43 in lines 1957 to 3196, and all 111 in lines 3197 to 4621); line 673 is a direct check in `apifn.test.ts` | 447 |
| `apifn:split-reference:redact-families.test.ts` | `split-reference/api-60:apifn/core/__tests__/redact-families.test.ts` (`18a274a25ab`): 34 blocks with their own entries (38 cases) and 56 equivalent SEC-31 blocks | 38 |
| `apifn:split-reference:logfn-boundary.test.ts` | `split-reference/api-60:apifn/core/__tests__/logfn-boundary.test.ts` (`18a274a25ab`): all 14 LogFn reporting-boundary blocks | 15 |
<!-- coverage:end -->
