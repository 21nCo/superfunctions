---
title: Collections and tests
description: Run portable request suites with assertions and reports.
---

`@apifn/collections` reads and writes OpenCollection YAML, converts OpenAPI operations to collection requests, and runs them sequentially or in parallel. A collection directory contains `opencollection.yml`, request YAML files, and optional environments.

Import the generated spec into its own directory, then run it against the mock from [Getting started](/docs/getting-started). Without `--base-url`, the collection uses the spec's first `servers` URL, or `http://localhost:3000` when it has none. `import` refuses an output directory that isn't empty, such as the starter collection `init` created, unless you pass `--force`, which removes its collection files before reading the spec, so a missing or malformed spec leaves the directory without a collection. Import into a fresh directory, as here, to keep the old one until the new import succeeds.

```sh
npx @apifn/cli import openapi .apifn/openapi.yml --output .apifn/imported --base-url http://localhost:4010
npx @apifn/cli test .apifn/imported --env development --reporter json --env-var id=123
```

Imported requests keep path parameters as variables such as `{{id}}`. Give each a value (`--env-var`, or the `development` environment file) and check the report for `Unresolved variable` warnings: a request with an unresolved variable is still sent, and a mock may answer it.

Keep environment-specific base URLs and credentials out of reusable request definitions: pass them with `--env-var KEY=value`, a `--dotenv` file, or `--allow-env NAME` for a named process variable. The runner supports assertions, bounded retries, timeouts, and console, JSON, JUnit, or silent reports.

Pre-request and test scripts do not run by default: the runner rejects selected requests that contain scripts before it sends any request. Pass `--allow-scripts` (or `allowScripts: true` in code) only for a collection you trust as fully as local code. Scripts run in a Node `vm` context, which exposes host objects and is not an isolation boundary.

Read the [collections reference](/docs/reference/collections) for the request model and runner options, and the [CLI reference](/docs/reference/cli) for `test` and `import` flags.
