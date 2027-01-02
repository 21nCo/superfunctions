---
package: "@superfunctions/lint"
description: Check how far Superfunctions dependencies are behind npm latest, and suggest replacements from a rule.
---

<!-- package-facts -->

## Version lag

Set `lint.versionLag` in the project configuration to enable the version-lag rule when calling `runLint`. The runner contacts npm only when this setting is present. An empty object enables the rule with its defaults.

| Setting | Default | Behavior |
| --- | --- | --- |
| `maxMinorsBehind` | `2` | The number of minor versions a dependency may lag within the same major. Set a non-negative integer. Any older major triggers a finding regardless of this setting. |
| `ignore` | `[]` | Package-name globs to skip, such as `@mcpfn/*`. The rule skips matching packages before looking them up. |

The rule compares a dependency's exact npm pin or its resolved installed version with the package's npm `latest` dist-tag. It compares the major and minor components, using the numeric core for prereleases and the second component as the minor for `0.x` releases. Patch-only differences do not trigger a finding.

| Finding | When it appears |
| --- | --- |
| `superfunctions/version-lag` | The dependency is on an older major or exceeds the allowed minor gap within the same major. |
| `superfunctions/version-lag-unknown` | The rule cannot compare versions, for example when it has no comparable dependency version, npm lookup fails or times out, or npm's `latest` tag is missing or invalid. |

Both findings default to warning severity.

## Finding severity

A rule's `check(file, ctx)` can set `defaultSeverity` to `info`, `warn`, or `error` on an individual `ctx.report()` call. Project rule overrides, adoption decisions (including configured adapters and libraries), adoption scopes, allow entries, exceptions, and inline disables take precedence. Adoption inferred from a dependency alone still permits the default. The baseline uses the resolved finding.

## Suggestions

A rule's `check(file, ctx)` can pass a `suggestion` to `ctx.report()`. The finding that `runLint` returns has the same `suggestion`, and leaves it out when the rule gave none.

| Form | Use |
| --- | --- |
| `string` | Advice in words. |
| `{ replacement, exact }` | Text that can take the place of `match`. `exact` is `true` when the replacement keeps the value of the match, and `false` when it is only the nearest choice. |

The rule passes this suggestion as `ctx.report({ match: 'p-[12px]', index, suggestion })`:

```ts
const suggestion = { replacement: 'p-uifn-3', exact: true };
```

## Source file extensions

A pack can set `fileExtensions: ['html', 'css']` to include those source files in a lint run. Write extensions in lowercase without dots. The runner combines the extensions requested by all packs and applies the usual file exclusions. A pack's rules run on the default source file types and the extra types it requests.

## Source lexer

`lex(source, language, options?)` accepts `'script'`, `'markup'`, `'sql'`, or `'css'`. It returns comment ranges, string entries, and masked `text` and `code` with offsets preserved. String entries provide an `offsets` map when their decoded value differs from the source. All offsets are zero-based UTF-16 indices and range ends are exclusive.

Set `sites` to `'jsx'`, `'svelte'`, `'vue'`, `'html'`, or `'astro'` to also get opening-tag `attributes` and embedded `styles` ranges. Use `'script'` for JSX and `'markup'` for the other four. Attribute value ranges exclude the surrounding quotes or braces. Imports remain available through `file.facet('imports')` when writing a rule pack.
