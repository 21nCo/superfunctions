# @uifn/design

The UIfn design file format stores a component tree, theme and named alternatives as JSON. The package validates parsed JSON against a canonical UIfn catalog supplied by the caller.

```js
import { validateDesign } from '@uifn/design';

const result = validateDesign(JSON.parse(designSource), canonicalCatalog);
if (result.ok) {
  const saved = JSON.stringify(result.design, null, 2);
  // Save the design using the application's existing file handling.
} else {
  for (const { path, reason } of result.diagnostics) {
    console.error(path, reason);
  }
}
```

The catalog can be the canonical catalog document itself. The API needs its `catalogVersion` and `primitives[].id`. A successful result preserves the input's arrays, IDs, literal text, token references and alternative selections. Diagnostics use JSON Pointer paths, with the empty string pointing to the entire document.

## Format v1

The [JSON Schema](schema/v1.json) is available at the package subpath `@uifn/design/schema/v1.json`. See the complete [workspace settings design](examples/workspace-settings.uifn.json) in the source repository.

- The envelope contains `formatVersion: 1`, the exact `catalogVersion`, an inline UIfn token `theme`, and an ordered `nodes` array.
- A `component` node names a canonical `primitive`. Its optional `props` map holds JSON values or reference objects such as `{ "$token": "text.primary" }`. A direct prop object containing `$token` is reserved for references and must have just that field. Use the theme's public names, such as `text.primary` and `density.comfortable`.
- A component's optional `slots` map holds an ordered array of nodes per named slot. A `text` node stores the literal `text` string.
- An `alternatives` node has a globally unique `slot`, 2–64 `alternatives` with unique `name` values and ordered `nodes`, and an explicit `default` matching one of those names. A file may contain up to 256 groups, including groups inside alternative branches. Group and alternative names must be 1–64 ASCII letters, digits, underscores, dots or hyphens, and start with a letter or digit.

The schema checks document structure. `validateDesign` also checks the pinned catalog, primitive IDs, UIfn theme semantics, token names, slot and alternative uniqueness, the default and the total slot count. Use a consumer's catalog metadata for checks specific to a primitive's props or anatomy.

## Format migrations

`migrateDesign(parsedJson, canonicalCatalog)` returns the same result shape. V1 is the first supported format. Valid v1 input is returned unchanged by both APIs. Neither API reads or writes files.

To add v2, retain the v1 schema and validator, add and export the v2 schema, then register v2's validator and the v1-to-v2 upgrade in the migration table in `src/index.ts`. Update the target version and validate each intermediate format before advancing. Each upgrade receives a private working copy and must return a document with the next format version. Extend the migration contract tests with the new format.
