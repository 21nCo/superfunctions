---
package: "@superfunctions/cli"
description: Initialize, validate, and manage schema configuration from the terminal.
---

Use the CLI to set up a project that uses Superfunctions libraries with database schemas. Run it to generate migration or schema files, inspect schema versions, and find the apply command for your ORM.

<!-- package-facts -->

## Install

Use the `superfunctions` npm package for the terminal command:

```sh
npm install -D superfunctions
```

Install `@superfunctions/cli` directly if your project imports `defineConfig`. Both packages provide the `superfunctions` and `sfs` commands.

For schema generation, install your adapter and ORM separately. Both `generate-schema` and `generate-migration` also require TypeScript 5.5 or later, below 7:

```sh
npm install -D 'typescript@>=5.5 <7'
```

## Initialize and validate configuration

In a project with `"type": "module"` in `package.json`, run these commands from the project directory:

```sh
npx superfunctions init
npx superfunctions validate
```

The first command writes an ES module, `superfunctions.config.js`, if it is absent. It detects the ORM from `package.json` and defaults to Drizzle. The second checks the configuration structure.

If your project declares `"type": "commonjs"` or omits `type`, validate an existing config in place. This sequence checks for `superfunctions.config.mjs` first, then `superfunctions.config.js`. It initializes and renames the generated ES module only when both paths are unused:

```sh
if [ -e superfunctions.config.mjs ] || [ -L superfunctions.config.mjs ]; then
  npx superfunctions validate --config superfunctions.config.mjs
elif [ -e superfunctions.config.js ] || [ -L superfunctions.config.js ]; then
  npx superfunctions validate
else
  npx superfunctions init &&
    mv -n superfunctions.config.js superfunctions.config.mjs &&
    npx superfunctions validate --config superfunctions.config.mjs
fi
```

Use `--config superfunctions.config.mjs` with each command that reads an `.mjs` config. Add your library declarations and adapter settings before generating migrations.

| Command | What it does |
| --- | --- |
| `generate-migration --dry-run` | Previews pending migration output without writing files. |
| `generate-schema` | Writes ORM schema files for your libraries. |
| `status` | Connects to the configured database to compare stored and available schema versions. |
| `how-to-migrate` | Prints the command your ORM uses to apply migrations. |

## Main exports

- `defineConfig(config)` gives editors a typed config for the adapter, migration directory, and library paths or discovery settings.
- `SuperfunctionsConfig` describes the project configuration consumed by the schema commands.

See the [CLI README](https://github.com/21nCo/superfunctions/tree/dev/packages/cli#readme) for ORM-specific setup. The [Project package](/docs/packages/tooling/project) exposes project discovery to library authors.
