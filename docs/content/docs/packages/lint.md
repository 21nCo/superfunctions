---
package: "@superfunctions/lint"
description: Check how far Superfunctions dependencies are behind npm latest.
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
