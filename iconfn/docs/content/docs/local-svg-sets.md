---
title: "Local SVG sets"
description: "Install @iconify/tools 5.0.14 or later in the 5.x series to generate icons from a local folder."
---

Install `@iconify/tools` 5.0.14 or later in the 5.x series, in the project that
contains the IconFn config, to generate icons from a local folder. IconFn loads it when the configuration defines a custom set.

```json
{
  "icons": ["brand:wordmark"],
  "custom": {
    "brand": {
      "dir": "./icons/brand",
      "license": "LicenseRef-ExampleBrand",
      "author": "Example Brand"
    }
  },
  "targets": [{ "framework": "svg", "outDir": "./generated/icons" }]
}
```

Choose a prefix that is unused by your installed `@iconify-json` sets and
`@iconify/json`. Keep regular SVG files directly in a folder inside the config
directory. Use a separate folder for generated output. Icon names come from
filenames such as `wordmark.svg` and `small-mark.svg`. IconFn lowercases names.
An invalid SVG filename stops generation and reports a suggested name. It skips symlinks,
subdirectories and other file types. Use inline styles on the SVG elements.
A root-level `<style>` can set `fill` and `stroke` using a single type, class,
or ID selector or a compound such as `path.mark.highlight`. Rules honor
specificity and source order. Inline declarations take precedence. Use
named colors, hex colors, `currentColor`, `inherit`, or `none`. Inline any
stylesheet using combinators, attribute selectors, selector lists, at-rules,
or other unsupported CSS before importing.
Comments inside an overlapping inline paint declaration are unsupported.
IconFn accepts declarations that the importer can preserve
as supported SVG attributes on that element, such as `fill`,
`stroke` and `opacity`. For properties such as `paint-order`, use the SVG
attribute directly. CSS escapes, `all` resets and `!important` declarations
are unsupported, as are inline CSS characters that change length when lowercased.
Use default root viewport fitting (`xMidYMid meet`). Adjust the source viewBox and
geometry if the original uses a different fit. Keep dimensions and metadata on the root and put presentation
attributes such as `paint-order` and `transform-origin` on the elements they
affect. When the root has direct definitions such as a mask, put all paint
declarations on the affected elements so they keep their colours during import.

Declare a license for each set. Use `LicenseRef-*` for your own license terms.
The generated license manifest records the declared license and author. Set
`"monochrome": true` to use `currentColor` for a single opaque paint colour.
Multi-colour icons and gradients retain their colours. A line, a local reference
to a line, or a path made of one straight segment can have a stroke without
painting a fill. Open paths that enclose an area still contribute their fill.
