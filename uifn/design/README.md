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

## Compile to React

```ts
import { compileReact } from '@uifn/design';

const result = compileReact(parsedJson, canvasMetadata);
if (result.ok) await writeFile('design.jsx', result.code);
```

The second argument is the parsed UIfn [canvas metadata](../catalog/README.md#canvas-metadata) for the document's catalog version. Verify its signature before you pass it. The result is `{ ok: true, code }`, or the same path-based diagnostics as `validateDesign` and no code. The same input always gives the same code.

The code is a JSX module for the automatic JSX runtime, with a default-exported `Design` component. It imports each part from `@uifn/components-react/<primitive>` and, when the document has alternatives, `Variants` from `@iterbar/react`. Install both packages and React in the app, load `@uifn/components/styles.css` once, and apply the document's theme with `@uifn/theme`; the code does neither. In development, Iterbar switches between the alternatives. A production build renders the default.

- A slot's nodes go inside the matching part, wrapped in the parts the catalog places around it. Only the slots a file names, and those wrappers, are rendered: name a slot with an empty array to render an empty part, such as a meter's `track` and `range`.
- Slots within one component follow the catalog's anatomy order. Nodes within a slot keep the file's order.
- A token reference reads the theme value from a `tokens` constant in the module.
- Text and props are printed as JavaScript literals, never as markup.
- Unknown props and slots, values that don't match the component's prop type, missing required props and nodes inside an `img`, `input` or `textarea` are reported. So are parts that need their own prop, such as a tab trigger's `value`, because format v1 has no place for it.
- Values that make a component throw when it renders are reported too: an empty image cropper `src` or QR code `value` or `label`, a QR code `value` too long for its error correction, a negative pagination `count` or timer time, a slider `step` that isn't positive or a `min` above its `max`, an invalid `locale` (including one with a Unicode extension on a date input or picker), and a non-empty initial value on a file input.
- A dialog, alert dialog, drawer, popover, floating panel or tour that renders its `content` needs a `title` with text, because it throws when it opens without an accessible name. A missing, empty or blank title is reported at the `title` slot, also when a slot inside `content` is the only one named. A component in the title counts only through the text in its own slots, or the item labels a select draws. Text in a popup that opens outside the title, such as a menu's `content`, and the value of a form field do not count.
- A date picker's `value` or `defaultValue` in April of the year -271821 or September of the year 275760, the first and last months a JavaScript date can hold, is reported, because the picker cannot draw a full grid for them.
- A steps `count` above 1,000, a pagination `siblingCount` that would show more than 1,000 entries, and a pagination `count` with more pages than JavaScript can count exactly are reported, because the component would build a list of that length. A large `count` with the default `siblingCount` compiles.
- A color picker reads only hex colors and `rgb()` with spaces, so a color token in another format, such as `oklch()`, is reported.
- Leave a select's `native` slot and a QR code's `image` slot empty. Their components draw the options and the code from the props, and nodes there would replace them, so they are reported.
- Give a textarea its text with `defaultValue`.
- A structured prop, such as a combobox's `items` or a tour's `steps`, is checked for the fields its component declares. Items, tree nodes and tour steps also need their own non-empty key. An accordion's initial value must name its `items`.
- A file upload's `accept` list becomes the comma-separated string its component takes. A few props are in the catalog but not in the components, such as a clipboard's `value`, and are reported.
- `@iterbar/react` 0.6.0 declares Node.js 22.13 or later. On Node.js 20 npm installs it with an engine warning, and refuses it when `engine-strict` is on.

## Compile to Svelte

```ts
import { compileSvelte } from '@uifn/design';

const result = compileSvelte(parsedJson, canvasMetadata);
if (result.ok) await writeFile('Design.svelte', result.code);
```

Pass the same verified canvas metadata as for React. The Svelte compiler uses the same slot and token rules and returns the same result shape. It generates a Svelte 5 component with part imports from `@uifn/components-svelte/<primitive>` and, for documents with alternatives, snippets passed to `Variants` from `@iterbar/svelte`. In the Svelte app, run `npm install @uifn/components-svelte`. If the document has alternatives, also run `npm install @iterbar/svelte`. Set up the app's styles and theme as above. Iterbar can switch variants in a development build, and production renders the explicit default.

The Svelte target reports `sideOffset`, `alignOffset` and `collisionPadding` on popover, tooltip and hover card as unsupported props. Omit them to use the adapter's default positioning.

`@iterbar/svelte` 0.6.0 requires Svelte 5.57.3 or later in the 5.x series and declares Node.js 22.13 or later. On Node.js 20, npm installs it with an engine warning unless `engine-strict` is on.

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
