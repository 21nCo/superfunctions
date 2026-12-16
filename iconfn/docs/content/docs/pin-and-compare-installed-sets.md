---
title: "Pin and compare installed sets"
description: "Pin the installed icon set versions in a lockfile and see what changed after an upgrade."
---

Commit `iconfn.lock.json` alongside your config. The first `iconfn generate`
creates it with each configured set's package and exact version, plus a
SHA-256 hash of each configured icon's normalized SVG body and its viewBox
dimensions. Configs in the same directory share the file, with a snapshot
under each config's filename. Local SVG sets use a `local:<prefix>` package
label and a `local` version. Their body hashes
still track changes to the artwork.

After upgrading an installed set, preview the changes and regenerate:

```sh
npx @iconfn/cli diff
npx @iconfn/cli diff --json
npx @iconfn/cli generate --update-lock
```

Diff reports added, removed and changed configured icons. An icon counts as removed
when you delete it from the configuration or when its new set version no longer
contains it; in the second case, remove or replace it in the configuration. A version-only
change with identical bodies and dimensions reports no icon changes. Diff leaves files
untouched and accepts `--config path`. The JSON output uses the CLI schema
and returns the sorted `added`, `removed` and `changed` reference lists.

Plain generation and `iconfn generate --check` fail with exit code 2 if a
configured set differs from its pin. In CI, `--check` also reports stale
output or a missing or outdated lock without writing files. Pass
`--update-lock` on its own to accept a new version after checking the diff.

IconFn records an update as pending in the lock until it finishes writing the
outputs. If generation stops, `diff` reports the pending update on stderr.
Retry `generate` to finish it. If a write failure restored the previous pins
and the installed sets still differ, check the diff and rerun
`generate --update-lock`.

A local SVG is validated and imported from the same file snapshot.
