---
title: "Stable package graph"
description: "The stable UIFn packages, their layers and roles, as recorded in uifn/package-graph.json."
---

| Package | Layer | Current role |
| --- | --- | --- |
| `@uifn/core` | `core` | Framework-agnostic controllers and pure logic |
| `@uifn/dom` | `dom` | Owned browser-service boundary |
| `@uifn/adapter-kit` | `adapter-kit` | Shared binding and conformance contract |
| `@uifn/react` | `adapter` | React headless package |
| `@uifn/svelte` | `adapter` | Svelte headless package |
| `@uifn/solid` | `adapter` | Solid headless package |
| `@uifn/tokens` | `styling` | Semantic token contracts |
| `@uifn/theme` | `styling` | Theme contracts and mounting |
| `@uifn/recipes` | `styling` | Framework-neutral part recipes |
| `@uifn/theme-tailwind` | `styling` | Generated Tailwind integration |
| `@uifn/components` | `components-neutral` | Framework-neutral contracts, CSS, recipes, and metadata |
| `@uifn/components-react` | `components-framework` | React styled-package boundary |
| `@uifn/components-svelte` | `components-framework` | Svelte styled-package boundary |
| `@uifn/components-solid` | `components-framework` | Solid styled-package boundary |
| `@uifn/registry` | `registry` | Source installation, locks, diff, update, versioned presets, and Create CLI |
| `@uifn/storybook` | `storybook` | Storybook integration and documentation tooling |

The authoritative machine-readable DAG is `uifn/package-graph.json`. React, Svelte, and Solid are equal stable targets. Stable packages cannot depend on examples, product demos, or experimental products.

The private `@uifn/create` editor is a client of the same preset contract. Run `npm --workspace @uifn/create run dev` for the schema-driven configurator.
