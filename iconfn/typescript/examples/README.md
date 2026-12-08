# IconFn examples

Each directory has a configuration and a small entry that uses two Lucide icons.
Copy an example directory into your project. From the project root, replace
`./examples/react` below with the path to the copied directory.

```sh
npm install --save-dev @iconfn/cli @iconify-json/lucide
npx @iconfn/cli generate --config ./examples/react/iconfn.config.json
npx @iconfn/cli generate --check --config ./examples/react/iconfn.config.json
```

| Example | How to use it |
| --- | --- |
| [React](react/example.tsx) | Install it in a React project and render the exported `Example` component. |
| [Svelte](svelte/Example.svelte) | Import `Example.svelte` in a Svelte 5.20 or later project. |
| [Plain SVG](svg/example.html) | Open the HTML file alongside the generated SVG assets. |
| [Sprite React](sprite/example.tsx) and [Sprite Svelte](sprite/Example.svelte) | Serve the `generated` directory alongside the page and render either wrapper with its typed icon names. |

From a repository checkout, the packed consumer runs generation, `--check`, and
framework validation for these examples. Run it after `npm ci`.

```sh
node iconfn/typescript/scripts/packed-consumer.mjs
```
