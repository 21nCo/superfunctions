---
title: Getting started
description: Initialize, trust, inspect, and start a local profile.
---

DevFn needs Node 22 or newer. Install `@devfn/cli` in the repository you want to run, then run the `devfn` command with `npx devfn` (or `npm exec devfn --`). `init` previews detected configuration; review it before accepting generated files. For a `dev` or `start` script, `init` writes an `app` process that is ready only when `/` answers HTTP 200 (60 s timeout) and publishes `DEVFN_URL_APP`, so `devfn url app` prints its address. For `vite [dev|serve] [flags]` it runs Vite through `npm exec --offline` (or `corepack pnpm exec`) with `--host 127.0.0.1 --port {{env.PORT}} --strictPort`, replacing any `--host` of the script; for `next dev|start [flags]` it keeps the script and adds `--hostname 127.0.0.1` (Next reads `PORT`). Scripts with a port flag, `--`, shell syntax, a `pre`/`post` hook, a Vite flag with a space-separated value (write `--mode=staging`), `--strictPort`, or a Next host flag stay on the package-manager script with `PORT` and a `// REVIEW:` line. Check the readiness path, expected status and port handling against your app. The first load of any manifest needs `--trust`, even for JSON, because it can declare lifecycle commands. Trust is bound to the exact manifest digest, so an edit requires review and trust again.

```sh
npm install --save-dev @devfn/cli
npx devfn init
# Review the preview, then write the manifest:
npx devfn init --yes
npx devfn doctor --trust
npx devfn up --profile default
npx devfn status --json
npx devfn logs app
npx devfn down
```

Profiles containing public processes or ports also require `--allow-public` on every start. `up --json` emits one lifecycle receipt with state, instance and invocation IDs, allocations, managed resources, and resolved URLs. Read-only commands return structured command data in JSON mode; failures use stable `DEVFN_*` codes and exit nonzero. `npx devfn restart` checks the profile, registered domains, and replacement ports before stopping a ready instance, then starts it again from the current working tree; if that start fails, the previous processes are not relaunched.

Runtime files default to `.devfn/` with owner-only permissions. If the manifest configures `environmentOutputs`, inspect and back up any pre-existing target file before starting: DevFn overwrites configured outputs and cannot restore their former contents. See the [migration guide](/docs/migration).
