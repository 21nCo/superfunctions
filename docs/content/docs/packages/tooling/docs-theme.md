---
package: "@superfunctions/docs-theme"
description: Reuse the layout and navigation helpers from the older Fumadocs-based documentation system.
---

Use this package to maintain a React and Fumadocs 15 site built with the older Superfunctions documentation system. It supplies the root shell, layout options, and theme tokens. The current Superfunctions documentation site uses DocsFn. The package exports below describe the source checkout. The npm install supports the package root and `@superfunctions/docs-theme/tokens.css`.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/docs-theme fumadocs-ui@15 react@19 react-dom@19 mermaid@11 next-themes@0.4
```

## Configure docs navigation

Pass the returned options to your Fumadocs layout:

```js
import { createBaseLayoutOptions } from "@superfunctions/docs-theme";

const options = createBaseLayoutOptions(
  "Example Docs",
  { user: "21nCo", repo: "superfunctions", branch: "dev" },
  "/docs",
);

console.log(options.nav.url); // /docs
```

## Main exports

- `DocsRootLayout` provides the shared HTML and body wrapper.
- `createBaseLayoutOptions` sets the docs title, docs URL, and repository link.
- The `@superfunctions/docs-theme/tokens.css` entry supplies shared CSS variables.
- In a build from the source checkout, `DocsSiteRoot` from `@superfunctions/docs-theme/root` adds the theme provider, and `Mermaid` from `@superfunctions/docs-theme/mermaid` renders a diagram from chart text.

See the [theme source](https://github.com/21nCo/superfunctions/tree/dev/packages/docs-theme) for layout and token definitions. For this site's documentation, use the [package directory](/docs/packages).
