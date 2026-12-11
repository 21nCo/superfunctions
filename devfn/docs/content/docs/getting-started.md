---
title: Getting started
description: Initialize, trust, inspect, and start a local profile.
---

DevFn needs Node 22 or newer. Install `@devfn/cli` in the repository you want to run. In `@devfn/cli` 0.1.1 the `devfn` command does nothing when npm starts it through its bin link (`npx @devfn/cli`, `npm exec devfn` or `node_modules/.bin/devfn`): it exits 0 without output. Until a release fixes this, install the package and run its entry file with Node, as the examples here do with a `devfn` shell function. `init` previews detected configuration; review it before accepting generated files. The first load of any manifest needs `--trust`, even for JSON, because it can declare lifecycle commands. Trust is bound to the exact manifest digest, so an edit requires review and trust again.

```sh
npm install --save-dev @devfn/cli
devfn() { node node_modules/@devfn/cli/dist/index.js "$@"; }
devfn init
# Review the preview, then write the manifest:
devfn init --yes
devfn doctor --trust
devfn up --profile default
devfn status --json
devfn logs app
devfn down
```

Profiles containing public processes or ports also require `--allow-public` on every start. `up --json` emits one lifecycle receipt with state, instance and invocation IDs, allocations, managed resources, and resolved URLs. Read-only commands return structured command data in JSON mode; failures use stable `DEVFN_*` codes and exit nonzero. `devfn restart` checks the profile, registered domains, and replacement ports before stopping a ready instance, then starts it again from the current working tree; if that start fails, the previous processes are not relaunched.

Runtime files default to `.devfn/` with owner-only permissions. If the manifest configures `environmentOutputs`, inspect and back up any pre-existing target file before starting: DevFn overwrites configured outputs and cannot restore their former contents. See the [migration guide](/docs/migration).
