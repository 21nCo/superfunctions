# filefn

The front door to FileFn: `import … from "filefn"` gives
[`@filefn/server`](https://www.npmjs.com/package/@filefn/server), pinned to exactly the same
version. FileFn has no command-line tool, so this package has no command. It carries
the server's `superfunctions` metadata, so `superfunctions generate-schema` finds FileFn
through `filefn` too.

The scoped `@filefn/*` packages stay the way to install a single part; see the
[FileFn documentation](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/index.md).
