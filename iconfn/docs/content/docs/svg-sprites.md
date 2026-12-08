---
title: "SVG sprites"
description: "Generate one SVG with a symbol for every configured icon and companions for React and Svelte 5."
---

Generate one SVG with a symbol for every configured icon and companions for
React and Svelte 5. The example uses the Lucide and Phosphor sets, so install
`@iconify-json/lucide` and `@iconify-json/ph` first.

```json
{
  "icons": ["lucide:arrow-right", "ph:heart-fill"],
  "targets": [{ "framework": "sprite", "outDir": "./generated/sprite" }],
  "spriteUrl": "/assets/icons.svg"
}
```

Serve the generated `sprite.svg` at `spriteUrl`. Use a relative path or an
absolute HTTP(S) URL on the same origin as your app. The default `./sprite.svg`
resolves relative to the page. Omit the fragment from `spriteUrl` so the component
can append the symbol fragment.

In React, import `{ Icon }` from `./generated/sprite/Icon`. In Svelte, import the
default component from `./generated/sprite/Icon.svelte`. Both use the names in
the `IconName` type exported by `./generated/sprite/index`. In a Svelte-only
project with a broad TypeScript include, add `generated/sprite/Icon.tsx` to the
`tsconfig.json` excludes. Svelte uses `class` when both `class` and `className`
are provided.

```ts
import { createElement } from "react";
import { Icon } from "./generated/sprite/Icon";

const next = createElement(Icon, { name: "lucide-arrow-right", size: 24, title: "Next" });
```

Names use the kebab-case form of each configured component name. Each symbol
keeps its own viewBox and scope for internal fragment references. A custom
component `viewBox` controls framing and clipping while preserving the
symbol's dimensions. Pass a title for a named icon or omit it for a decorative icon. `iconfn generate --check` checks the
sprite, component files and license manifest.
