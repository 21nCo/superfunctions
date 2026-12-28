# Function server setup

How a Superfunction is set up on a server. The short rules are in the repository `AGENTS.md`; this page has the details. `scripts/architecture/function-declarations.mjs` checks them in CI.

## Two steps

```ts
// app.ts: the description. The Superfunctions CLI loads this file.
export const auth = authfn({ plugins: [authFnPasswordPlugin(), authFnApiKeyPlugin()] });

// server.ts: the running part.
const server = auth.createServer({ database, environment });
```

**The declaration** is a value made of schema, plugins and config. It has:

- `getSchema()`, which returns `{ version, schemas }`, the shape the Superfunctions CLI reads;
- `createServer(options)`;
- the symbol `Symbol.for("superfunctions.app")`, whose value is `{ libraryName, packageName }`. The CLI resolves the package it names, so it must be one of the function's own.

Importing the package and building the declaration must work with an empty environment. Neither may connect, listen, look up a name, start a process, or import a database driver. AuthFn (`authfn/core/src/index.ts`) is the model.

**`createServer({ database, ... })`** starts the function. The option is called `database` in every function. Encryption keys, providers, queues and callbacks go here, not into the declaration.

The package also carries `superfunctions.initFunction` in its `package.json`. It names a function that the package exports. It may be the older one-step function, so that the CLI keeps finding older apps.

## Variants

| The function | What it needs |
| -- | -- |
| has tables in the common form (AuthFn) | everything above |
| writes its own tables | the symbol's value also says `migrations: "own"`; no `getSchema()` in the common form and no `package.json` field |
| has a server but no tables (McpFn) | a declaration with `createServer()`, without `getSchema()`, the symbol or a `database` option |
| has a helper that owns a table outside the main server | the helper's module publishes `getSchema()`; the main entry is not split |
| has no server and no tables; private local files of a CLI, such as ProbeFn's, do not count | nothing |

## The list

`function-declarations.json` has one entry per function folder:

- `declaration`: the module and export that build it, and a sample `config`. `{ "$call": "<module>#<export>", "args": [...] }` inside the config stands for the result of that call, such as a plugin. `"tables": false` marks a server without tables.
- `schema`: the module and export of a helper's `getSchema()`.
- `outside`: why the rule does not apply.
- `exception`, next to `declaration` or `schema`: the issue and what is missing. The entry names the module and export that the issue will add.

`initFunctions` lists the packages whose `superfunctions.initFunction` names a missing function, each with that name and its issue.

To make a function comply, change the package and delete its `exception` in the same pull request. If the final module, export or required config differs from the entry, correct the entry too. A new function gets a `declaration` entry and no exception: CI refuses an exception that the base branch does not have.

## The check

```sh
npx turbo run build --filter=@authfn/password
node scripts/architecture/function-declarations.mjs --filter=./authfn/core --filter=./authfn/password
```

Without a filter it loads everything in the list, which must be built. It needs Node.js 22.15 or later.

Each declaration loads in a child process of its own with an empty environment and a time limit. Network calls (`fetch`, `WebSocket`, `net`, `tls`, `http`, `http2`, `dgram`, `dns`), child processes, worker threads and known database drivers are closed off. Every blocked call is recorded and fails the check, even when the package catches the error. So does an error after the declaration was returned. A package that is not built fails; it is never skipped.

In CI the step receives the build filters of its job and loads only what the job built. A change to the check or its list builds the packages of the functions that already comply, and those of every entry that changed. When the job built only some of the packages in a sample's `plugins` list, the function loads with those; a sample that needs another unbuilt package is left out. Functions that were left out are named in the output, and full runs load all of them.

The check catches a package that reaches for a database or the network by accident. It is not a sandbox, and it does not see:

- file access, or a database driver that is not on its list;
- what `createServer()` does or how its options are named, because it is never called;
- an exception that is out of date because the function complies under another module or export than its entry names;
- Python and Swift packages.
