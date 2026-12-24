---
title: "Configuration and generation"
description: "The fields of iconfn.config.json and what generate writes."
---

Put `iconfn.config.json` beside the icon sources and generated directories. The
[configuration schema](https://github.com/21nCo/superfunctions/blob/dev/iconfn/typescript/schema/iconfn.config.schema.json) describes each field.

| Field | Meaning |
| --- | --- |
| `$schema` | Optional schema URL for editor validation and completion. |
| `icons` | Icon references in `prefix:name` form, or objects with `icon` and `name` to assign a PascalCase component name. |
| `targets` | One or more output targets. Each has a `framework` (`react`, `svelte`, `svg`, or `sprite`) and an `outDir` inside the config directory. Optional `importPath` names the index import to check in source. |
| `check` | Source scan options. `include` provides project-relative globs, and `stringProps` names attributes holding icon references. |
| `spriteUrl` | Same-origin URL serving the generated sprite. Omit the fragment so IconFn can append each symbol name. |
| `allowLicenses` | Additional exact SPDX identifiers or expressions your project allows, subject to the [license policy](/docs/license-policy). |
| `custom` | Local sets keyed by prefix. Each set has a `dir`, `license`, and `author`, plus optional `monochrome` conversion. |

For a Next.js app using Turbopack, set `"extensionlessImports": true` on the
`react` target. This lets Turbopack resolve the generated TypeScript source from
the same named-export barrel. The default `false` emits `.js` specifiers for
TypeScript projects that compile the files to Node-compatible JavaScript.

Run `npx @iconfn/cli generate` after editing the config. Commit the config, lockfile,
generated files and attribution notices. In CI, run `npx @iconfn/cli generate --check`
to detect stale files and `npx @iconfn/cli check` to spot missing icon references.
Use `--config` to select a different file, `--help` for command syntax and
`--version` for the installed CLI version.

Standalone SVGs and components rewrite references to IDs inside each icon.
Unresolved local fragments keep their names so the host document can supply the
definitions. The sprite keeps unresolved fragments isolated within its symbols.
