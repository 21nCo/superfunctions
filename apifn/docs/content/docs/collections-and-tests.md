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

### Pre-request worker compatibility

On Node, ApiFn runs each trusted pre-request script in a fresh worker. The worker ships inside the runner so bundling the runner does not require copying a separate entry file. The runner starts the 10-second deadline before launch and terminates a worker that reaches it, including during code that runs after an `await`. A timeout or worker heap-limit failure is reported as a pre-request script error. The failed request is skipped and the collection continues unless `bail` is enabled. Runtimes without worker threads use the existing VM timers.

ApiFn configures a 128 MiB V8 old-generation heap limit for each worker. A process-wide `--max-old-space-size` set on Node's command line or through `NODE_OPTIONS` takes precedence. Custom cookie methods run synchronously on the host. If a method blocks the host event loop, the runner can enforce the deadline and continue only after the method returns. A result the host receives before the deadline is kept even when the worker is still delivering console output: the runner applies it at the deadline and terminates the worker, which can cut off output not yet delivered. A result still queued when the host handles an expired deadline is discarded. [Node.js worker resource limits](https://nodejs.org/api/worker_threads.html#new-workerfilename-options)

| Script behavior | How ApiFn carries it across the worker boundary |
| --- | --- |
| Edit the method, URL, headers, body, or environment variables. Assign a `URL` object to `req.url` and keep using its properties in later scripts. | The runner sends request and environment data to the worker and applies edits when the worker returns, including after a script throws normally. URL objects in `req.url` travel as their `href` with a separate type marker and are reconstructed on receipt. Sequential requests share environment changes. Parallel requests keep their own environment. If the worker terminates before returning, the runner has no request or environment edits to apply. |
| Use the default cookie jar or a caller-supplied `CookieJar`. Read writes immediately and share the same jar with parallel requests, the HTTP client created by the runner, and response scripts. | The worker forwards each synchronous cookie call to the runner and waits for its result. The runner invokes the method on the original jar with its receiver intact and reconstructs `URL` arguments for custom jars. When a method returns the original jar, the worker returns its local proxy so scripts can chain jar calls. Cookie writes take effect when the call runs and remain visible if the script later fails. |
| Write to `console.debug`, `error`, `info`, `log`, and `warn`. | The VM uses Node’s console methods. Node forwards the worker’s standard output and standard error to the host process. Capture those streams to collect pre-request script output. |
| Read responses in `tests` and `post-response` scripts, use `res.json()`, and report assertions. | These scripts run on the host VM with the existing response values and assertion handling. HTTP responses stay on the host. The standalone script helpers also use the host VM. |

Read the [collections reference](/docs/reference/collections) for the request model and runner options, and the [CLI reference](/docs/reference/cli) for `test` and `import` flags.
