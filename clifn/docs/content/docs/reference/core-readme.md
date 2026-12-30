---
title: Package README
description: The npm package guide for CliFn.
---

cliFn is a toolkit for building Node.js command-line tools. Your parser handles commands, arguments, help and version flags. Call cliFn from your actions for text and JSON results, terminal behavior, per-app settings, update notices and shell completion. Keep Commander, cac, Node's `parseArgs` or whichever parser you already use.

## Start a CLI

With Node.js 20 or later, generate a TypeScript project:

```sh
npm create @clifn@latest my-cli -- --yes
cd my-cli
npm install
npm run build
node dist/cli.js hello Ada --json
npm test
```

The command prints `{"ok":true,"data":{"message":"Hello, Ada!"}}` followed by a newline. The starter also wires up `config get`, `config set`, `completion <shell>` and npm update checks. Edit `src/cli.ts` to register commands and `src/commands/` to implement them. Use `npm link` to put `my-cli` on your PATH.

For an existing CLI, run `npm install @clifn/core`. The package is ESM and requires Node.js 20 or later.

## Return a JSON result

Pass the parsed flags through `resolveRunnerOptions`. When `json` is true, return `data` for stdout and use `ctx.output` for messages on stderr. The example captures both streams. Omit the custom writers in your CLI and assign the runner's result to `process.exitCode` at the entry point.

<!-- example -->
```ts
import assert from "node:assert/strict";
import { resolveRunnerOptions, runAction } from "@clifn/core";

const stdout: string[] = [];
const stderr: string[] = [];
const exitCode = await runAction(
  ({ name }, ctx) => {
    ctx.output.info("Preparing greeting");
    return { data: { message: `Hello, ${name}!` } };
  },
  { name: "Ada" },
  {
    ...resolveRunnerOptions({ json: true }),
    stdout: (text) => { stdout.push(text); },
    stderr: (text) => { stderr.push(text); },
  },
);
assert.equal(exitCode, 0);
assert.equal(stdout.join(""), '{"ok":true,"data":{"message":"Hello, Ada!"}}\n');
assert.equal(stderr.join(""), '{"level":"info","message":"Preparing greeting"}\n');
```

Use the [JSON output guide](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/json-output.md) to wire parse failures, failure codes and diagnostics into the same document format.

## Resolve terminal behavior

Map a parser's default `color: true` for a lone `--no-color` option to `"auto"` so environment and terminal rules still apply. Use the runner's `nonInteractive` value to decide whether to prompt.

<!-- example -->
```ts
import assert from "node:assert/strict";
import { resolveRunnerOptions } from "@clifn/core/terminal";

const flags = { color: false, yes: true };
const options = resolveRunnerOptions({
  color: flags.color === false ? false : "auto",
  yes: flags.yes,
});
assert.equal(options.color, false);
assert.equal(options.nonInteractive, true);
```

See the [terminal guide](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/terminal.md) for precedence and piped output.

## Find per-app directories

Use your executable name as the app name. This example supplies a home and platform so it returns the same paths on every host.

<!-- example -->
```ts
import assert from "node:assert/strict";
import { resolveAppPaths } from "@clifn/core/paths";

const paths = resolveAppPaths("my-cli", { platform: "linux", env: {}, homedir: "/home/ada" });
assert.equal(paths.config, "/home/ada/.config/my-cli");
```

Omit the second argument in your CLI to use its environment. Pass the same name to `createProjectConfig({ appName: "my-cli" })` for a JSON settings store. See [app directories](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/app-directories.md).

## Start an update check

Start the check before running an action. Pass the actual npm package name and installed version, and pass the executable name separately. This example sets JSON mode, which skips both cache access and the registry request.

<!-- example -->
```ts
import assert from "node:assert/strict";
import { resolveRunnerOptions, runAction, startUpdateCheck } from "@clifn/core";

const flags = { json: true };
const updateCheck = startUpdateCheck({
  name: "@example/my-cli",
  currentVersion: "1.0.0",
  appName: "my-cli",
  terminal: { json: flags.json },
});
let stdout = "";
let stderr = "";
const exitCode = await runAction(
  () => ({ data: { ready: true } }),
  undefined,
  {
    ...resolveRunnerOptions(flags),
    updateCheck,
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
  },
);
assert.equal(exitCode, 0);
assert.equal(stdout, '{"ok":true,"data":{"ready":true}}\n');
assert.equal(stderr, "");
```

In an interactive text run the runner can write an update notice to stderr once the action finishes. See [update checks](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/update-checks.md) for opt-outs, cache behavior and timeouts.

## Generate completion

Generate a script from Commander, cac or a small spec. Emit the script itself on stdout for redirection and install instructions on stderr.

<!-- example -->
```ts
import assert from "node:assert/strict";
import { completionInstructions, renderCompletion } from "@clifn/core/completion";

const { script } = renderCompletion({
  name: "my-cli",
  options: [],
  commands: [{ name: "hello", options: [] }],
}, "bash");
const instructions = completionInstructions("my-cli", "bash").join("\n") + "\n";
assert.match(script, /^complete -o default -F \S+ my-cli$/m);
assert.match(script, /hello/);
assert.ok(instructions.includes("my-cli completion bash > ~/.local/share/bash-completion/completions/my-cli"));
process.stdout.write(script);
process.stderr.write(instructions);
```

See the [completion guide](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/completion.md) for bash, zsh and fish setup.

## Generate commands from OpenAPI

Use `@clifn/core/openapi` with Commander to expose selected OpenAPI 3.1 operations as commands backed by your own API client. The [OpenAPI guide](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/openapi.md) includes a working example, argument and flag mappings, HTTP exit codes and cursor paging.

## Generate commands from MCP tools

Use `@clifn/core/mcp` with Commander to expose the tools of an MCP registry as commands, so one set of tool definitions serves agents and the command line. Input properties become options when their flags are available. Use `--input` to pass the whole argument object, including any property whose flag is taken. Results print through the runner. The generated command checks only the constraints it reads from the schema, skipping enums without a `type` and required names missing from `properties`, so the function that runs the tool must validate its own input.

The [MCP guide](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/mcp.md) includes a working example, the option mappings, exit codes and image handling.

Known limits in 0.15.0:

- An `enum` without a `type` becomes a JSON option. Its choices are not listed in the help and not checked.
- A name in `required` that is missing from `properties` is not reported when it is left out.
- A malformed JSON option is refused only after the program's `preAction` hooks have run.
- With `--input -`, a stdin stream that closes without ending, or was destroyed before the run, gives no error. The run can wait, or stop without calling the tool.
- Values a host sets on a generated command have no single rule across hooks and repeated parses in one process. For example, a value set by a `preSubcommand` hook in a later run is ignored, and a string set by a `preAction` hook for a JSON option is parsed as if it were typed.
- Control characters stay as they are in the error for an unknown option or subcommand, in a host's update notice and in an error thrown by a host's `onDiagnostics`. In text mode, line breaks and tabs stay as they are in the name of a missing required property that has no option of its own.
- If the `error` method of a generated command cannot be redefined, adding the commands stops with a `TypeError`.

## Compatibility notes

Existing public imports, defaults and output are preserved. New behavior is opt-in through optional settings or additional exports. The [export reference](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/reference/exports.md) lists the supported entry points.

- `runAction` with `{ mode: "json" }` keeps the original line-oriented output. Use `jsonStyle: "document"` for one result. `resolveRunnerOptions({ json: true })` selects it for new CLIs.
- `createCredentialStore()` defaults to `~/.conduct/credentials` and `createProjectConfig()` to `conduct.config.json` in the working directory. Pass `{ appName }` to use your own per-user location, or supply a path explicitly.
- Legacy `ui` and `prompt` imports remain supported. The default prompt writes questions to stdout. Use `createPrompt({ output: process.stderr, nonInteractive })` to keep stdout available for command results.

See [Built with cliFn](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/built-with-clifn.md) for production examples. Guides also cover [config loading and environment variables](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/configuration.md), [diagnostics](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/output-and-diagnostics.md), [credentials and HTTP retries](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/credentials-and-client.md), and [subprocesses and scaffolding](https://github.com/21nCo/superfunctions/blob/dev/clifn/docs/content/docs/automation.md).
