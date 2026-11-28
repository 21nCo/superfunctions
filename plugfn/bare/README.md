# plugfn

PlugFn's front door:

- `import … from "plugfn"` gives [`@plugfn/core`](https://www.npmjs.com/package/@plugfn/core), pinned to exactly this version.
  Up to 0.3.0 the `plugfn` package was the core itself; from 0.3.1 the core is published as `@plugfn/core`, and
  `plugfn` re-exports it with the same named exports.
- It keeps the core's `superfunctions` metadata, so `superfunctions generate-migration plugfn` finds PlugFn through
  `plugfn` as before.
- `npx plugfn <command>` runs [`@plugfn/cli`](https://www.npmjs.com/package/@plugfn/cli) at exactly this version.

An older `@plugfn/cli` installed globally or in the project also provides a `plugfn` command, and `npx plugfn` runs
that one first. Uninstall it (for example `npm uninstall -g @plugfn/cli`), or name the release explicitly:
`npm exec --package=plugfn@0.3.1 -- plugfn --version`.

Installing `plugfn` as a library installs only the core; the command fetches the CLI when it runs (unless the same
CLI version is installed). The scoped `@plugfn/*` packages stay the way to install a single part; see the
[PlugFn README](https://github.com/21nCo/superfunctions/tree/dev/plugfn#readme).
