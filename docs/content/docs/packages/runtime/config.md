---
package: "@superfunctions/config"
description: Read and validate environment-driven runtime settings.
---

Use these readers at startup when settings such as worker concurrency, feature flags, and service endpoints come from environment variables. Read each value once and pass the resulting settings to the code that needs them.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/config
```

The TypeScript declarations use Node.js types. If your project does not already include them, run `npm install -D @types/node`.

## Read a bounded worker setting

```ts
import { readIntEnv } from "@superfunctions/config";

const concurrency = readIntEnv("WORKER_CONCURRENCY", {
  defaultValue: 4,
  min: 1,
  max: 32,
});

console.log(concurrency);
```

## Main exports

| Export | Behavior |
| --- | --- |
| `readIntEnv` | Reads a safe integer with optional bounds. A missing or empty value uses the validated default. Invalid values throw. |
| `readIntEnvOrDefault` | Uses the validated default for a missing, empty, invalid, or out-of-range integer. |
| `readStringEnv` | Reads a string. A missing value uses the default. Pass `allowEmpty: true` to accept empty and whitespace-only strings. |
| `readBooleanEnv` | Accepts `true`, `1`, `yes`, `false`, `0`, and `no`, ignoring case and surrounding spaces. Missing and empty values use the default. |
| `ConfigError` | Carries `ENV_VALUE_INVALID` or `ENV_VALUE_OUT_OF_RANGE`. |

The readers use `process.env` by default. Pass an explicit `env` object in a test or when the runtime provides settings through a different source. Load any environment files before calling the reader. Use the strict integer reader for settings whose fallback could hide a deployment error.

See the [package source](https://github.com/21nCo/superfunctions/tree/dev/packages/config) and the [Queue](/docs/packages/runtime/queue) page for the runtime settings a worker needs.
