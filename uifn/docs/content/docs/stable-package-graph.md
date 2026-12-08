---
title: "Stable package graph"
description: "The authoritative machine-readable DAG is uifn/package-graph.json."
---

| Package | Layer | Current role |
| --- | --- | --- |
| `@uifn/core` | core | Framework-agnostic controllers and pure logic |
| `@uifn/dom` | DOM | Owned browser-service boundary |
| `@uifn/adapter-kit` | adapters | Shared binding and conformance contract |
| `@uifn/react` | adapters | React headless package |
| `@uifn/svelte` | adapters | Svelte headless package |
| `@uifn/solid` | adapters | Solid headless package |
| `@uifn/tokens` | styling | Semantic token contracts |
| `@uifn/theme` | styling | Theme contracts and mounting |
| `@uifn/recipes` | styling | Framework-neutral part recipes |
| `@uifn/theme-tailwind` | styling | Generated Tailwind integration |
| `@uifn/components` | styled-neutral | Framework-neutral contracts, CSS, recipes, and metadata |
| `@uifn/components-react` | styled adapter | React styled-package boundary |
| `@uifn/components-svelte` | styled adapter | Svelte styled-package boundary |
| `@uifn/components-solid` | styled adapter | Solid styled-package boundary |
| `@uifn/registry` | delivery | Source installation, locks, diff, update, versioned presets, and Create CLI |
| `@uifn/storybook` | workshop | Storybook integration and documentation tooling |

The authoritative machine-readable DAG is `uifn/package-graph.json`. React, Svelte, and Solid are equal stable targets. Stable packages cannot depend on examples, product demos, or experimental products.

The private `@uifn/create` editor is a client of the same preset contract. Run `npm --workspace @uifn/create run dev` for the schema-driven configurator.
