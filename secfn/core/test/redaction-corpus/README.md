# Redaction corpus

The shared case set for the SecFn redaction engine (SEC-6). It holds every existing OAuth, SearchFn, SecFn scanner and nos detector case in one input format, runs each case against the product implementation that ships today, and commits what that implementation hides as the floor a shared engine must meet.

## Layout

- `schema.ts`: the case manifest format and its validator.
- `evaluate.ts`: span resolution and the floor each case records.
- `cases/<product>.ts`: the cases, grouped by source.
- `drivers/<product>.ts`: one driver per suite, running cases against the shipped implementation; `drivers/vendor/` holds the released oauth-core source.
- `floor/<product>.json`: the recorded floor, one line per case.
- `manifest.test.ts`: schema, coverage and floor checks.

## Case format

Each case has an `id`, an `origin` (`source` coverage key, `repository`, `ref`, and a `file` and `test` name or a `card`; `reconstructed` when the defect record was not available locally and the case is rebuilt from its family description), a `status`, the `product`, the `entry` it runs through, an optional `context` (known secrets, field rules, named public fields, options), the `input` (a literal, or `{ build }` for values that need runtime construction), the `hidden` spans that must not appear in the output, the `safe` text that must survive exactly, and optional `bounds`.

Statuses:

- `shipped`: behavior of a released version. The shipped implementation hides every hidden span, keeps every safe span and meets the bounds.
- `intended`: an approved fix that is not shipped yet. The floor records what ships today.
- `deferred`: accepted as pre-existing or deferred; `disposition` names where it is tracked.

Cases in the `detection-only` group are scanner-only negatives (fixtures, templates, paths, identifiers, allow markers). They describe what a detector reports, not output policy.

Fixture secrets are obviously fake and assembled at runtime; no committed literal has a real credential format.

## Drivers and the floor

| Product | Implementation | Hidden means | Safe means |
| --- | --- | --- | --- |
| `oauth` | `@superfunctions/oauth-core` 0.2.2: `packages/oauth-core/src/redaction.ts` at tag `superfunctions-oauth-core-v0.2.2`, vendored in `drivers/vendor/` (pinned by SHA-256) because `dev` has unreleased changes | no part of the span (nor a delimiter-separated fragment of three or more characters) is in the redacted value | the text is in the redacted value; a named field keeps its value and type at its path |
| `searchfn` | `@searchfn/adapter-meilisearch` 0.1.1 and `@searchfn/adapter-postgres` 0.2.0: their shared `src/internal/redaction.ts` on `dev`, unchanged since those tags. The `@searchfn/adapter-contracts` helper on `next` is not released, so cases only it meets are `intended` | as for `oauth` | as for `oauth` |
| `secfn` | `@secfn/core` 0.0.5 scanner on `dev` | the input is reported and no report (table, JSON, SARIF) prints the span or a fragment of it. A finding's `context` field is not printed by any report, so it is not output here. Spans no single finding covers are also listed under `unflagged` | no finding flags the text |
| `nos` | `thyaravind/nos` `secret-detectors.mjs` at `0cdbb19e` | a finding's match covers the span | no finding flags the text |

Error stacks hold machine paths, so span offsets are located in the input without them; the redacted output a reader sees still includes them.

Each floor entry lists the hidden spans the implementation hides (`hidden`) and misses (`missed`), and the safe spans it keeps (`kept`) and loses (`lost`); `secfn` entries also list `unflagged` spans. A `shipped` case has no missed, lost or unflagged span. Spans are `start-end` offsets in the input (in the named field for structured input, or in the visible text of a value).

nos is a private repository, so CI checks its committed floor alone. To run its driver and re-record its floor, point `NOS_AUTOMATIONS_DIR` at a nos checkout. To re-record every floor after a deliberate change:

```sh
REDACTION_CORPUS_RECORD=1 NOS_AUTOMATIONS_DIR=<nos checkout> npx vitest run test/redaction-corpus/manifest.test.ts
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
<!-- coverage:end -->
