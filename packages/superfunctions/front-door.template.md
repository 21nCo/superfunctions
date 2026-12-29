# superfunctions

Super functions is a self-deployed stack for building modern software: data, files, search, auth, billing,
integrations, memory, mail and more, each a library you run inside your own app on your own database (see the
[list of functions](../../README.md#functions)). The `superfunctions` command manages their database schemas: it reads
how your app initializes each library, generates the migrations and ORM schema files they need (Drizzle, Prisma or
Kysely), and reports which libraries need migrating.

Some superfunctions are in early releases. The [list of functions](../../README.md#functions) shows a status for each
function in it: stable, beta or alpha. All npm packages are still 0.x, so a minor
release, or any release of a 0.0.x package, can change their API.

## Install

```bash
npm install --save-dev superfunctions typescript
npx superfunctions init
```

The CLI parses your initialization files with TypeScript, so install `typescript` too (above). Install your ORM and
its database driver next to it (for the PostgreSQL examples below, `npm install drizzle-orm pg`;
or `@prisma/client`, or `kysely`), then follow the quick start to point the
config at your libraries and database before generating migrations. The `superfunctions` command, and its
alias `sfs`, run the Superfunctions CLI at exactly this package's version: the copy installed in the project when
there is one, or else one npm fetches the first time, as `npx` would. This package exports no modules; install the
Superfunctions libraries by their own names.

`npx sfs` looks for an npm package named `sfs`, so use the alias once `superfunctions` is installed
(`npx sfs status`), or name the package: `npm exec --package=superfunctions -- sfs status`.

## Quick start

<!-- include ../cli/README.md#quickstart shift=-1 -->

`superfunctions init` writes the config as a plain object, which loads without `@superfunctions/cli` installed. The
examples above import `defineConfig` from `@superfunctions/cli` for editor types; that needs `@superfunctions/cli` as
a direct dependency at the same version (see "Moving from `@superfunctions/cli`" below).

## Commands

<!-- include ../cli/README.md#commands -->

## Troubleshooting

<!-- include ../cli/README.md#troubleshooting -->

## Moving from `@superfunctions/cli`

`@superfunctions/cli` provides the same `superfunctions` and `sfs` commands. If a project depends on both packages
directly at different versions, npm links those commands to one of them, possibly the older scoped CLI. Remove the
direct `@superfunctions/cli` dependency when you add `superfunctions`, or keep the two at the same version. Likewise,
uninstall a global `@superfunctions/cli` (`npm uninstall -g @superfunctions/cli`), or `npx superfunctions` keeps
running it.

## Documentation

The [CLI README](../cli/README.md) covers the rest:

- [making a library work with the CLI](../cli/README.md#for-library-authors-building-with-superfunctionsdb) (the
  `getSchema` export and the `superfunctions` field in `package.json`);
- [how it works](../cli/README.md#how-it-works) and what the parser reads;
- [adapter support](../cli/README.md#adapter-support) for Drizzle, Prisma and Kysely;
- the [FAQ](../cli/README.md#faq) and a [full-stack example](../cli/README.md#examples).

## Packages

| Package | What it is |
| --- | --- |
| `superfunctions` | The front door: the `superfunctions` and `sfs` commands |
| `@superfunctions/cli` | The CLI they run, at the same version, and its `defineConfig` helper and config types |

## License

MIT
