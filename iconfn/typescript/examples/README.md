# IconFn examples

Each directory has a configuration and a small entry that uses two Lucide icons.
Copy an example directory into your project. Run the commands from the project
root, replacing `./examples/react` or `./examples/svelte` with the path to the
corresponding copy.

```sh
npm install --save-dev @iconfn/cli @iconify-json/lucide
npx @iconfn/cli generate --config ./examples/react/iconfn.config.json
npx @iconfn/cli generate --check --config ./examples/react/iconfn.config.json
```

For the React and Svelte component examples, run the source check from the
example directory after generation. The config matches the import in the example
and includes its source file. The Svelte check loads the compiler from your
project, so install Svelte 5.20 or later there before running it.

```sh
(cd ./examples/react && npx @iconfn/cli check --unused-fail)
npx @iconfn/cli generate --config ./examples/svelte/iconfn.config.json
(cd ./examples/svelte && npx @iconfn/cli check --unused-fail)
```

| Example | How to use it |
| --- | --- |
| [React](react/example.tsx) | Install it in a React project and render the exported `Example` component. |
| [Svelte](svelte/Example.svelte) | Import `Example.svelte` in a Svelte 5.20 or later project. |
| [Plain SVG](svg/example.html) | Open the HTML file alongside the generated SVG assets. |
| [Sprite React](sprite/example.tsx) and [Sprite Svelte](sprite/Example.svelte) | Serve the `generated` directory alongside the page and render either wrapper with its typed icon names. |

From a repository checkout, the packed consumer runs generation, `--check`, and
framework validation for these examples, plus the React and Svelte source checks. Run it after `pnpm install --frozen-lockfile`.

```sh
node iconfn/typescript/scripts/packed-consumer.mjs
```
