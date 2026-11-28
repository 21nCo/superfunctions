# filefn

The front door to FileFn: `import … from "filefn"` gives
[`@filefn/server`](https://www.npmjs.com/package/@filefn/server), pinned to exactly the same
version. FileFn has no command-line tool, so this package has no command. The
Superfunctions CLI's schema discovery reads `@filefn/server`'s metadata, so a project
that runs `superfunctions generate-schema` depends on `@filefn/server` directly, at the
same version as `filefn`.

The scoped `@filefn/*` packages stay the way to install a single part; see the
[FileFn documentation](https://github.com/21nCo/superfunctions/blob/dev/filefn/docs/content/docs/index.md).
