---
title: "UIFn"
description: "Headless and styled UI primitives for React, Svelte, and Solid."
---

`uifn` is the clean-room UI primitive and component system for Superfunctions. Its stable architecture is one private behavior runtime, one public controller contract, one owned DOM layer, thin framework-native adapters, framework-isolated styled packages, and a deterministic package/source delivery pipeline.

## Install

Headless packages, one per framework:

```sh
npm install @uifn/react
npm install @uifn/svelte
npm install @uifn/solid
```

Styled components, one per framework:

```sh
npm install @uifn/components-react @uifn/components
npm install @uifn/components-svelte @uifn/components
npm install @uifn/components-solid @uifn/components
```

Import the shared styles once in your app to apply the public visual defaults:

```ts
import "@uifn/components/styles.css";
```

## Pages

- [Stable package graph](/docs/stable-package-graph)
- [Experimental products](/docs/experimental-products)
- [Verification](/docs/verification)
- [Versioning](/docs/versioning)

Source: [uifn on GitHub](https://github.com/21nCo/superfunctions/tree/dev/uifn).
