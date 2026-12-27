# IconFn

<!-- region:intro -->
IconFn is a build-time icon pipeline built on Iconify's open icon data.
Choose icons from your installed sets and generate typed React or Svelte components,
plain SVG files, or a sprite. IconFn records licenses and detects stale generated files.

**Status:** beta. The packages are 0.x, so a minor release can change the config and commands.
<!-- endregion:intro -->

Install the CLI and the icon sets you plan to use.

```sh
npm install --save-dev @iconfn/cli @iconify-json/lucide
```

Add an `iconfn.config.json` listing icon references and output targets. Run
`npx @iconfn/cli generate` to write the output, then commit the config, lockfile,
generated icons and notices. Run `npx @iconfn/cli generate --check` in CI to detect
drift, and `npx @iconfn/cli check` to find missing icon references in source files.

For programmatic configuration and icon resolution, install and import
`@iconfn/core`.

- [Configuration, commands and license policy](typescript/README.md)
- [CLI reference](cli/README.md)
- [Runnable examples](typescript/examples/README.md)
- [Technical specification](SPEC.md)
