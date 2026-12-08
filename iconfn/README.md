# IconFn

<!-- region:intro -->
IconFn is a build-time icon pipeline built on Iconify's open icon data.
Choose icons from your installed sets and generate typed React or Svelte components,
plain SVG files, or a sprite. IconFn records licenses and detects stale generated files.
<!-- endregion:intro -->

Install the command and the icon sets you plan to use.

```sh
npm install iconfn @iconify-json/lucide
```

Add an `iconfn.config.json` listing icon references and output targets. Run
`npx iconfn generate` to write the output, then commit the config, lockfile,
generated icons and notices. Run `npx iconfn generate --check` in CI to detect
drift, and `npx iconfn check` to find missing icon references in source files.

- [Configuration, commands and license policy](typescript/README.md)
- [Runnable examples](typescript/examples/README.md)
- [Technical specification](SPEC.md)
