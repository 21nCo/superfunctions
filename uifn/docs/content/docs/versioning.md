---
title: "Versions and status"
description: "How mature UIFn is, what can change between releases, and how to upgrade."
---

UIFn is early. Every package is at 0.0.x on npm, and the headless and styled packages are
released separately (for example `@uifn/svelte` 0.0.5 and `@uifn/components-svelte` 0.0.3 today).

What that means for you:

- **Breaking changes can land in any release before 1.0.** Old names are removed rather than
  kept as aliases. Pin exact versions (`npm install @uifn/svelte@0.0.5`) and upgrade on purpose.
- **Keep the packages of one framework in step.** Each styled package depends on an exact
  version of its headless package and of `@uifn/components`, so upgrade them together and let
  npm resolve the shared `@uifn/core`, `@uifn/dom` and `@uifn/adapter-kit` versions.
- **After 1.0**, the stable packages follow semantic versioning: breaking changes only in major
  releases.

## Experimental packages

`@uifn/patterns` holds larger, composed patterns built on the primitives. It is published under
the `experimental` dist-tag and is not covered by the guarantees above:

```sh
npm install @uifn/patterns@experimental
```

## Where to find changes

Each package keeps a `CHANGELOG.md` in its folder in the
[repository](https://github.com/21nCo/superfunctions/tree/dev/uifn); not every published package
includes it. Release notes are also on
[GitHub releases](https://github.com/21nCo/superfunctions/releases).
