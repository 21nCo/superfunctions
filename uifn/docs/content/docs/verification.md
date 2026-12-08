---
title: "Verification"
description: "The package-surface checks and the version-bump rule for stable UIFn packages."
---

Run package-surface checks from the repository root:

```bash
npm run verify:uifn-package-graph
npm run verify:uifn-stable
npm run verify:uifn-lanes
```

Pull requests to `dev` that change a stable package's shipped code (sources, build configuration, published `package.json` fields including dependency pins) must bump that package's version and add a `## <version>` entry with content to its `CHANGELOG.md`. Tests, fixtures, stories and harnesses need neither when they are outside the files the package ships and its build inputs; Markdown never does. The full rule, including which build inputs outside a package count as shipped and how to check a change locally, is in the [UIFn README](https://github.com/21nCo/superfunctions/blob/dev/uifn/README.md#verification).

`verify:uifn-stable` covers only the stable lane. Run `npm run verify:uifn-phase-01` for the isolated proof that the stable lane executes with the experimental workspaces absent. `verify:uifn-lanes` always reports experimental results separately. The full 1.0 release remains fail-closed until the architecture, behavior, accessibility, compatibility, performance, security, and release gates are complete.

Private React, Svelte, and Solid Workbench apps live under `uifn/examples`. Integrated pattern and Superfunction panels are experimental-demo surfaces and are excluded from the stable package result.
