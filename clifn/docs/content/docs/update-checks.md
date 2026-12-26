---
title: Update checks
description: Opt in to a cached npm latest check and show the notice on stderr.
---

Start `startUpdateCheck` before your action so the lookup can overlap command work. Pass your npm package name, the installed version and your executable's app name. Give the handle to `runAction`, which prints a notice on stderr after the action finishes in text mode. The exit code and stdout keep their normal meaning.

In this example, replace the package name and version with values from your CLI's own `package.json`. Pass your parsed JSON flag to both the check and the runner.

<!-- requires-network -->
<!-- example -->
```ts
import { resolveRunnerOptions, runAction, startUpdateCheck } from "@clifn/core";

const json = process.argv.includes("--json");
const updateCheck = startUpdateCheck({
  name: "@example/my-cli",
  currentVersion: "1.0.0",
  appName: "my-cli",
  terminal: { json },
});

process.exitCode = await runAction(
  (_, ctx) => {
    if (ctx.output.mode === "text") ctx.output.info("Ready");
    return { data: { ready: true } };
  },
  undefined,
  { ...resolveRunnerOptions({ json }), updateCheck },
);
```

## When it runs

- A check is skipped in JSON mode, without interactive stdin and stderr, or when `CI`, `NO_UPDATE_NOTIFIER` or the app-specific opt-out has a non-empty value. The opt-out for `my-cli` is `MY_CLI_NO_UPDATE_CHECK`. The explicit update-check `CI` opt-out includes strings such as `0` and `false`.
- Keep the check off commands used by shell startup or scripts, such as `completion`. If you want `--quiet` to avoid the request as well as the notice, skip calling `startUpdateCheck`. The runner suppresses the notice for quiet runs.
- The check requests the package's npm dist-tags and compares the `latest` release. An explicit `registryUrl` can use HTTP or HTTPS. Otherwise, the check uses an HTTPS URL from `npm_config_registry` or `NPM_CONFIG_REGISTRY`, in that order, then falls back to the public npm registry. The check only produces a suggested command. Installation remains up to the user.

The check has a 1,500 ms default deadline measured from when it starts. Registry failures, malformed responses and timeouts are advisory and can be cached, as are successful lookups. The cache lives at `<state>/update-check.json`. Repeated runs reuse fresh results for 24 hours by default. A notice is normally claimed once in that interval, with a race possible when two processes read before either claim is saved. If the state directory is a symbolic link, the check keeps no cache and no record of the notice: a later run asks the registry again within its deadline, and the notice can repeat from one run to the next. See [app directories](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/app-directories.md) for the state path.
