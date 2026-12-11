---
title: CLI reference
description: Develop, build, scan, and package extension targets.
---

The shipped binary is `extfn`, from `@extfn/cli`. Install it in your project (`npm install -D @extfn/cli`) before running `npx extfn`: without a local install, npx looks for an unscoped `extfn` package, which is not published.

## Global options

```text
Usage: extfn [options] [command]

Options:
  --json
  --quiet
  --verbose
  --color
```

`--json` switches command output to machine-readable mode. `--quiet` and `--verbose` are shared CLI concerns provided through `clifn`.

## dev

```text
Usage: extfn dev [options]

Options:
  --config <path>
  --target <target>
  --open
  --no-open
  --browser <browser>
```

Behavior:

- `extfn dev` watches exactly one target.
- If the config declares multiple targets, `--target` is required.
- The unpacked extension is emitted under `dist/<target>-dev`.
- `--open` tries to launch a browser session.
- `--no-open` prints the unpacked extension path and keeps watching.
- Firefox launch support opens the browser to `about:debugging#/runtime/this-firefox`; loading is still manual.

Examples:

```bash
npx extfn dev --config extfn/examples/vanilla-messaging-demo/extfn.config.ts --target chromium-mv3 --no-open
npx extfn dev --config extfn/examples/svelte-multi-content-demo/extfn.config.ts --target firefox-mv3 --open --browser firefox
```

## build

```text
Usage: extfn build [options]

Options:
  --config <path>
  --target <target>
```

Behavior:

- Builds all configured targets by default.
- `--target` accepts one target or a comma-separated target list.
- Uses `@extfn/vite` as the only build engine.
- Writes unpacked production outputs under `dist/<target>`.

Examples:

```bash
npx extfn build --config extfn/examples/vanilla-messaging-demo/extfn.config.ts
npx extfn build --config extfn/examples/svelte-multi-content-demo/extfn.config.ts --target chromium-mv3,firefox-mv3
```

## scan

```text
Usage: extfn scan [options]

Options:
  --config <path>
  --target <target>
  --report-dir <path>
  --format <format>
  --no-strict
```

Behavior:

- Scans built outputs and writes JSON reports under `dist/scan` by default.
- `--format text` prints the human summary.
- `--format json` returns the structured JSON payload.
- `--format sarif` emits SARIF for review tooling.
- Strict mode is on by default.
- `--no-strict` keeps the same findings but returns success instead of failing on error-severity findings.

Examples:

```bash
npx extfn scan --config extfn/examples/vanilla-messaging-demo/extfn.config.ts
npx extfn scan --config extfn/examples/svelte-datafn-demo/extfn.config.ts --format sarif
npx extfn scan --config extfn/examples/svelte-multi-content-demo/extfn.config.ts --no-strict
```

## package

```text
Usage: extfn package [options]

Options:
  --config <path>
  --target <target>
  --out-dir <path>
  --no-scan
  --no-strict
```

Behavior:

- Always rebuilds the selected targets before scanning or creating archives, even when build output already exists.
- Writes archives to `dist/packages`, relative to the directory containing `extfn.config.ts`, unless `--out-dir` or `EXTFN_PACKAGE_OUT_DIR` is set.
- Runs `scan` by default before emitting archives.
- Chromium archives use `.zip`.
- Firefox archives use `.xpi`.
- `--no-scan` skips the scan step entirely.
- `--no-strict` keeps scan report generation but does not block archive emission on error findings.

Examples:

```bash
npx extfn package --config extfn/examples/svelte-multi-content-demo/extfn.config.ts
npx extfn package --config extfn/examples/svelte-multi-content-demo/extfn.config.ts --target firefox-mv3
npx extfn package --config extfn/examples/svelte-datafn-demo/extfn.config.ts --no-strict
```

## Recommended repo-root validation matrix

```bash
npx extfn --help
npx extfn build --target chromium-mv3 --config extfn/examples/vanilla-messaging-demo/extfn.config.ts
npx extfn scan --target chromium-mv3 --config extfn/examples/vanilla-messaging-demo/extfn.config.ts
npx extfn build --config extfn/examples/svelte-multi-content-demo/extfn.config.ts
npx extfn scan --config extfn/examples/svelte-multi-content-demo/extfn.config.ts
npx extfn package --target firefox-mv3 --config extfn/examples/svelte-multi-content-demo/extfn.config.ts
npx extfn build --config extfn/examples/svelte-datafn-demo/extfn.config.ts
npx extfn scan --config extfn/examples/svelte-datafn-demo/extfn.config.ts
```
