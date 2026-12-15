---
title: Integrations and Svelte
description: Mount Svelte components in extension pages, and add DataFn sync with its own package.
---

`@extfn/svelte` provides page and content mounting adapters. It does not turn an extension page into SvelteKit. Shared UI that imports `$app/*` directly needs host interfaces for navigation, session and other app state before it can run in an extension. The [host abstraction guide](/docs/reference/consumer-host-abstraction) shows a migration pattern.

For DataFn sync in an extension, install `@datafn/extfn`. It is a DataFn package: see the [DataFn ExtFn guide](https://github.com/21nCo/superfunctions/blob/dev/datafn/extfn/README.md).
