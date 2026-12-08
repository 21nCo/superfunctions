# IconFn

<!-- include ../README.md#intro -->

## Install

```sh
npm install iconfn @iconify-json/lucide
npx iconfn --version
```

The `iconfn` command uses the CLI at the matching version. It runs a matching
local CLI when one is installed and otherwise uses npm to fetch that version on
first use. An SDK-only install uses the icon configuration and resolution API.

## Quick start

Save this as `iconfn.config.json` and run `npx iconfn generate`.

```json
{
  "icons": ["lucide:house", "lucide:arrow-right"],
  "targets": [{ "framework": "svg", "outDir": "generated/icons" }]
}
```

The [configuration schema](../typescript/schema/iconfn.config.schema.json)
describes the options for selecting icon sets and generating files.

## SDK usage

<!-- include ../typescript/README.md#usage -->

## Command line

<!-- include ../cli/README.md#commands -->

## Icon generation and licenses

<!-- include ../typescript/README.md#pipeline -->

## Documentation

- [IconFn overview](../README.md)
- [Configuration schema](../typescript/schema/iconfn.config.schema.json)
- [CLI output schema](../typescript/schema/cli-output.schema.json)

## Packages

- `@iconfn/core` exports the configuration and icon resolution SDK.
- `@iconfn/cli` runs the version-matched IconFn command.

## License

MIT
