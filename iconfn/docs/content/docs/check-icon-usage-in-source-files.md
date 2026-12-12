---
title: "Check icon usage in source files"
description: "Find icon references in your source that the config does not list, and icons nothing uses."
---

Run `iconfn check` in CI to find missing icons. Set each target's `importPath`
to the exact module specifier used to import from its generated index, such
as `"$lib/icons"`. The check compares that specifier as written in the app.

```json
{
  "icons": ["lucide:house", "lucide:arrow-right"],
  "targets": [
    { "framework": "svelte", "outDir": "src/lib/icons", "importPath": "$lib/icons" },
    { "framework": "sprite", "outDir": "static/icons" }
  ],
  "check": {
    "include": ["src/**/*.{ts,tsx,js,jsx,svelte}"],
    "stringProps": ["icon"]
  }
}
```

By default, the check scans `src/**/*.{ts,tsx,js,jsx,svelte}`. Use project-relative
`check.include` globs with forward slashes to select other files. For Svelte
sources, use the Svelte compiler installed in the project. The check recognises
named index imports and named re-exports, direct named CommonJS accesses and destructuring for static string specifiers,
and sprite `Icon` names such as `name="lucide-house"`
or `name={'lucide-house'}`, and references such as `icon="lucide:house"`
when their prop names are in `check.stringProps`. When `name` is a configured
string prop, a `prefix:name` literal uses that check, and a kebab-case name on
`<Icon>` still uses the sprite check. Import the sprite wrapper via its
relative path, or via the configured sprite directory alias followed by
`/Icon`, `/Icon.js`, `/Icon.jsx`, `/Icon.tsx`, or `/Icon.svelte`. When
`importPath` names an explicit index filename,
the wrapper is its sibling. An extensionless `/index` can identify either
the directory or the index. Relative wrapper paths are matched from the
source file to the configured output directory. The check follows the local name of these imports,
ignores an `Icon` imported from another module, and reports a usage in a
shadowing scope as unknown. Comments and strings outside the
supported usages are ignored. A dynamic import of a configured specifier is
unknown, including a specifier formed from string literals. A TypeScript
`import icons = require(...)` is unknown for a configured specifier in executable TypeScript.
Imports in ambient declarations are ignored.
A spread can
be unknown when another tag using the same component binding in the same file
explicitly supplies one of the configured icon props.

Missing uses fail with exit code 1. Unused configured icons are reported by
default and also fail with `--unused-fail`. When a name cannot be resolved
statically, the check reports an unknown usage and avoids claiming icons are
unused. Pass `--config path` to select a config. `--json` returns `missing`,
`unused` and `unknown` using the published CLI schema. Missing and unknown
entries include the project-relative file, one-based line and usage kind.
