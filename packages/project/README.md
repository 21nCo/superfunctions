# @superfunctions/project

Reads a project that uses Superfunctions: its `superfunctions.config`, the Superfunctions packages in `node_modules`, their `<library>.config` files and the initialization calls in its source. `@superfunctions/cli` is built on it.

```sh
npm install @superfunctions/project
```

`jiti` and `typescript` are optional peers, loaded only when needed:

| Peer | Needed for |
|---|---|
| `jiti` | `loadConfigModule` and `loadLibraryConfig` on a `.ts` file |
| `typescript` 5.5 or later, below 7 | `parseInitCalls` and `loadSource` |

TypeScript 7 can be installed next to this package, but it has no compiler API to parse with. The rest of the package works with it.
The `loadConfigModule` loader also uses `jiti` for `.mts` files.

## Config

```ts
import { findConfig, loadConfigModule } from "@superfunctions/project";

const { configPath, nested } = await findConfig(process.cwd());
const config = configPath && (await loadConfigModule(configPath)).value;
```

- `findConfig(cwd)` looks for `superfunctions.config` with the extensions `ts`, `mts`, `mjs`, `js`, `cjs` and `json`, in that order. `configPath` is the one in `cwd`, or `null`. `nested` has one path for each directory below it that has a config, skipping `node_modules`, `dist` and `build`.
- `loadConfigModule(path, options)` loads `.ts`, `.mts`, `.js`, `.mjs`, `.cjs` and `.json`.
- `loadConfig(path)` is the loader of the CLI's schema commands. It rejects `.ts`, and returns `null` when the file does not exist.

Use `loadProject` to read a project and its workspace members together. It returns the config, per-package scopes, adoption sources, classified dependencies, workspace catalogs and a project file walker. Pass a directory whose JavaScript and TypeScript configs you trust.
Adoption scans keep library source reads inside the project and trust `name` and `superfunctions` from manifests found by normal `node_modules` lookup, including hoisted and linked installs outside the project.

```ts
import { loadProject } from "@superfunctions/project";

const project = await loadProject({ cwd: process.cwd() });
console.log(project.scopes.map(({ cwd, adoption }) => ({ cwd, adoption })));
```

## Libraries

- `discoverSuperfunctionsPackages(cwd)` lists the installed packages whose `package.json` has a `superfunctions` field with an `initFunction`. `getSuperfunctionsRegistry(cwd)` maps those functions to their packages.
- `readSuperfunctionsField(pkgJson)` returns the whole `superfunctions` field, including keys this package does not know.
- `discoverLibraryConfigs(cwd)` finds `<library>.config` files, and `loadLibraryConfig(path)` loads one.

## Source

`parseInitCalls(file, registry)` reads the config passed to each initialization call without running the file:

```ts
import { getSuperfunctionsRegistry, parseInitCalls } from "@superfunctions/project";

const result = await parseInitCalls("src/auth.ts", getSuperfunctionsRegistry());
if (result.status === "parsed") console.log(result.inits);
else console.log("Install typescript 5.5 or later, below 7, to read initialization calls", result.cause);
```

`@superfunctions/project/source` also exports `loadSource`, which gives the synchronous `parseLibraryInitializations` and the helpers `parseSourceFile`, `findCalls`, `findImports` and `evaluateLiteral`. Both functions return the status `typescript-unavailable`, with the cause, when `typescript` is not installed or has no compiler API:

```ts
import { loadSource } from "@superfunctions/project/source";

const loaded = await loadSource();
if (loaded.status === "loaded") {
  const { findImports, parseSourceFile } = loaded.source;
  console.log(findImports(parseSourceFile("example.ts", 'import "example";')));
}
```
