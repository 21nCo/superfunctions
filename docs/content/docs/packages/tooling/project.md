---
package: "@superfunctions/project"
description: Inspect a Superfunctions project's configuration, libraries, and source.
---

Use Project to build tooling that needs to read the same configuration and library metadata as the Superfunctions CLI. It locates configuration, discovers installed libraries and their config files, and can inspect initialization calls without running the application source.

<!-- package-facts -->

## Install

Build the package from the [public source](https://github.com/21nCo/superfunctions/tree/dev/packages/project). In a checkout with dependencies installed, run `npm run build` from `packages/project`. Use Node.js 20 or later and run the example with the built workspace package available.

## Find and read the project configuration

Run this in a directory that has a trusted `superfunctions.config.*` file. Follow the [CLI configuration steps](/docs/packages/tooling/cli#initialize-and-validate-configuration) to set up or reuse an `.mjs` config in a CommonJS project.

```js
import { findConfig, loadConfigModule } from "@superfunctions/project";

const { configPath } = await findConfig(process.cwd());
if (configPath === null) throw new Error("No Superfunctions config in this directory");

await loadConfigModule(configPath);
console.log("Loaded configuration from", configPath);
```

`findConfig` also reports nested configs separately. Loading a JavaScript or TypeScript config can execute that file, so use a checkout you trust. Install the optional `jiti` peer when loading `.ts` or `.mts` configs.

`readDependencies` and `loadProject` mark a peer declaration with `optionalPeer: true` when its manifest sets `peerDependenciesMeta[name].optional`.
`satisfiesNpmRange(version, range)` tests an installed version against an npm range and returns `undefined` for a spec without a comparable range.

## Main exports

- `findConfig` and `loadConfigModule` locate and read configuration. Use `loadProject` to inspect workspace members and their dependencies together.
- `discoverSuperfunctionsPackages` reads package metadata. `discoverLibraryConfigs` finds library config files.
- `parseInitCalls` finds library initialization calls in a source file. It requires TypeScript 5.5 or later, below 7, for the compiler API.
- `loadSource` from `@superfunctions/project/source` loads lower-level source analysis helpers. It also requires TypeScript 5.5 or later, below 7, and returns `typescript-unavailable` when the compiler API cannot be loaded.

See the [Project README](https://github.com/21nCo/superfunctions/tree/dev/packages/project#readme) for config loader differences and optional dependencies.
