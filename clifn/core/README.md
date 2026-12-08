# clifn

Reusable CLI primitives for Superfunctions packages and downstream CLIs.

`clifn` remains a single package at `clifn/core`, published as `@clifn/core`. It is the shared parser-agnostic CLI toolkit for generic concerns that repeat across Superfunctions CLIs, while each owning CLI keeps its product-specific command graph and behavior.

Current public subpaths:

- `@clifn/core/credentials`
- `@clifn/core/config`
- `@clifn/core/client`
- `@clifn/core/ui`
- `@clifn/core/stdio`
- `@clifn/core/prompt`

New additive subpaths are exported for the generic CLI-builder surface:

- `@clifn/core/output`
- `@clifn/core/runner`
- `@clifn/core/config-loader`
- `@clifn/core/env`
- `@clifn/core/diagnostics`
- `@clifn/core/exec`
- `@clifn/core/scaffold`
- `@clifn/core/paths`
- `@clifn/core/terminal`

## Install

```bash
npm install @clifn/core
```

## Conduct CLI-style usage

```ts
import { createCredentialStore } from "@clifn/core/credentials";
import { createProjectConfig } from "@clifn/core/config";
import { createApiClient } from "@clifn/core/client";
import { readJsonStdin, writeJsonStdout } from "@clifn/core/stdio";

const credentials = createCredentialStore();
const config = createProjectConfig();
const profile = String(config.get("profile") ?? "default");

const api = createApiClient({
  credentials,
  profile,
  projectId: String(config.get("projectId") ?? ""),
});

const input = await readJsonStdin<{ command: string }>();
process.stderr.write(`running command: ${input.command}\n`);
const result = await api.post("/runs", input);
writeJsonStdout(result.data);
```

## Generic CLI usage

```ts
import { prompt } from "@clifn/core/prompt";
import { ui } from "@clifn/core/ui";

const target = await prompt.select("Target environment", [
  "local",
  "staging",
  "production",
]);
const confirmed = await prompt.confirm(`Deploy to ${target}?`);

if (!confirmed) {
  ui.warn("deployment cancelled");
} else {
  ui.success(`deployment started for ${target}`);
}
```

## Shared CLI-builder quick start

```ts
import { runAction } from "@clifn/core/runner";

const exitCode = await runAction(
  async ({ name }, ctx) => {
    ctx.output.info(`hello ${name}`);
  },
  { name: "world" },
  {
    verbose: false,
  }
);

process.exitCode = exitCode;
```

## Parser compatibility patterns

`clifn` stays parser-agnostic. The owning CLI keeps parser choice and parser dependencies, while `clifn` supplies the reusable execution and output primitives underneath.

The current repository already uses all three parser styles:

- `hostfn/cli`, `plugfn/cli`, and `extfn/cli` use `commander`
- `apifn/cli` uses `cac`
- `datafn/cli` uses raw `node:util.parseArgs`

The parser canaries under `clifn/core/tests/fixtures/*` prove that `runAction()` and the shared output service work in each style without adding parser libraries to `clifn` runtime dependencies.

### `commander`

```ts
import { Command } from "commander";
import { runAction } from "@clifn/core/runner";

const program = new Command();

program.option("--json", "Emit machine-readable output");
program
  .command("greet")
  .option("--name <name>", "Name to greet", "world")
  .action(async (options, command) => {
    const globals = command.parent?.opts() ?? {};

    process.exitCode = await runAction(
      async ({ name }, ctx) => {
        ctx.output.info(`hello ${name}`);
      },
      { name: options.name },
      {
        mode: globals.json ? "json" : "text",
      }
    );
  });

await program.parseAsync(process.argv);
```

### `cac`

```ts
import { cac } from "cac";
import { runAction } from "@clifn/core/runner";

const cli = cac("demo");

cli.option("--json", "Emit machine-readable output");
cli
  .command("greet")
  .option("--name <name>", "Name to greet")
  .action(async (options) => {
    process.exitCode = await runAction(
      async ({ name }, ctx) => {
        return {
          data: {
            ok: true,
            name,
          },
        };
      },
      { name: options.name ?? "world" },
      {
        mode: options.json ? "json" : "text",
      }
    );
  });

cli.parse(process.argv, { run: false });
await cli.runMatchedCommand();
```

### `node:util.parseArgs`

```ts
import { parseArgs } from "node:util";
import { runAction } from "@clifn/core/runner";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: "string" },
    json: { type: "boolean" },
  },
});

if (positionals[0] === "greet") {
  process.exitCode = await runAction(
    async ({ name }, ctx) => {
      ctx.output.info(`hello ${name}`);
    },
    { name: values.name ?? "world" },
    {
      mode: values.json ? "json" : "text",
    }
  );
}
```

Consumer ownership stays explicit:

- `clifn` owns the parser-agnostic runner/output/diagnostics/config/env/exec/scaffold helpers
- the consuming CLI owns command registration, parser wiring, and parser package installation
- parser libraries such as `commander` and `cac` remain consumer dependencies or test-only canary dependencies, not `clifn` runtime dependencies

## API Overview

### Compatibility promise

- Existing imports for `@clifn/core/credentials`, `@clifn/core/config`, `@clifn/core/client`, `@clifn/core/ui`, `@clifn/core/stdio`, and `@clifn/core/prompt` remain valid.
- The new subpaths are additive and do not replace any existing import path.
- `@clifn/core/ui` remains the compatibility-facing terminal helper path even as newer shared output primitives land in `@clifn/core/output`.

### `@clifn/core/credentials`

- `createCredentialStore(path?)` -> INI profile store.
- `createCredentialStore({ appName })` -> the same store at `<config>/credentials` from `resolveAppPaths(appName)`; `{ path }` equals the string form. Without an argument the Conduct default `~/.conduct/credentials` stays.
- `MissingProfileError` -> typed error when profile is not found.

### `@clifn/core/config`

- `createProjectConfig(path?)` -> JSON project config store.
- `createProjectConfig({ appName, fileName? })` -> `<config>/<fileName>` (default `config.json`); `{ cwd?, fileName }` -> a project-local file; `{ path }` equals the string form. Without an argument the Conduct default `conduct.config.json` stays.
- `{ appName }` stores resolve only the config directory for the current platform (`env` and `homedir` may be passed through, a different `platform` throws); `fileName` must stay inside its directory. Only own properties of the options object are read (enumerable or not; inherited keys are ignored). The selector of the form (`appName`, `path`, or `fileName` for a project-local file) must be a string, and an optional key set to `undefined` (`fileName` beside `appName`, `cwd`, `env`, `homedir`) takes its default. A selector set to `undefined` or a non-string, a key from another form, or an unknown key throws `InvalidStoreOptionsError` (`CLIFN_INVALID_STORE_OPTIONS`) instead of falling back to another form or the Conduct default. Every own property descriptor is captured before any getter runs, and each getter is called once. An object-form target must name a file: `{ path: "" }`, a path ending in a separator or a root (`C:\`, `\\server\share`), `.` or `..`, and a NUL character in `path`, `fileName` or `cwd` throw `InvalidStoreOptionsError` before any filesystem call; the string form is used as given. `fileName` cannot start with a drive (`C:`) before or after normalization (`./C:x`). On Windows no `fileName` segment, and not the base name of an object-form target, may contain `:`, be a device name (`nul`, `CON.json`) or end with a dot or space, since Windows would open a device or another name. Loading the module does not fail when the home or working directory is unavailable; the no-argument defaults are still taken at import when they can be.
- `InvalidConfigError` -> typed error for invalid JSON/object shapes.

### `@clifn/core/client`

- `createApiClient(config)` -> authenticated HTTP client with retries.
- `HttpFailureError` -> typed error for non-2xx responses.
- `HttpRequestError` -> typed error for network/transport failures.

### `@clifn/core/ui`

- `ui.success`, `ui.error`, `ui.warn`, `ui.info`
- `ui.spinner(message)` -> start/stop/succeed/fail
- `ui.table(rows)` -> deterministic table output

### `@clifn/core/stdio`

- `readJsonStdin<T>()` -> parse one JSON document from stdin.
- `writeJsonStdout(value)` -> serialize one JSON document + trailing newline.
- `InvalidJsonStdinError` -> typed deterministic parse failure.

### `@clifn/core/prompt`

- `prompt.select`
- `prompt.multiSelect`
- `prompt.text`
- `prompt.confirm`
- `createPrompt({ ask?, output?, nonInteractive? })`: with `nonInteractive: true` every prompt throws `PromptInputError` with code `CLIFN_PROMPT_NON_INTERACTIVE`; an options object that names `output` or `nonInteractive` writes questions to `output`, else stderr. `createPrompt()`, `createPrompt({ ask })` and `prompt` keep writing to stdout.

### New shared CLI-builder modules

These module entrypoints are the generic surface that repository CLIs can share:

- `@clifn/core/output`
  - generic text/JSON output service contract
  - quiet/verbose behavior
  - deterministic table rendering
  - spinner surface
- `@clifn/core/runner`
  - parser-agnostic action runner contract
  - `updateCheck` (a `startUpdateCheck` handle): in text mode its notice is written to stderr after the action, on success or failure, without changing the exit code
  - normalized action context with output, diagnostics, exec, scaffold, cwd, env, and non-interactive state
  - `jsonStyle: 'document'` with `mode: 'json'` (D8) prints exactly one newline-terminated JSON document on stdout, on success or failure: `{"ok":true,"data":...}` or `{"ok":false,"error":{"code","message","details"?}}`, with `diagnostics` only when there are any. Every log level, and a spinner's `succeed`/`fail` message, is a JSON line on stderr (`quiet` and `verbose` apply as in JSON lines), and streamed child output (`exec.command(file, args, { streamOutput: true })`) goes to stderr unless that command passes its own `stdout`/`stderr` writer. `output.json()` and `output.table()` are collected: when the action returns no `data`, the last `json` value becomes `data`; absent data, or data JSON leaves out, prints `null`; a stderr warning names each call that was not used. Leaving `jsonStyle` out keeps JSON lines, and text mode is unchanged
  - document error codes and exit codes follow the CLI-12 classification: a string `code` matching `^[A-Z][A-Z0-9_]{1,63}$`, else a message that is exactly `CLIFN_...` (with a fixed description), else `CLIFN_RUNNER_FAILED`; the exit code is an integer `exitCode` from 1 to 125, else 1. Plain-object `details` (with a null prototype or the `Object.prototype` of any realm, such as a `vm` context) are kept when they serialize to a JSON object and left out otherwise; a diagnostic whose code or message is not a string, whose severity is not `error`, `warning` or `info`, or that cannot be serialized, is left out with a fixed stderr warning
  - document redaction is key-based on the emitted structure: in `data` (including the `json()` fallback), error `details` and diagnostic `details`, every object key matching the sensitive-key pattern (`authorization`, `token`, `secret`, `password`, `cookie`, `api key`, `session id`, `access key`, `refresh token`, case-insensitive, with or without `-`/`_`) or `DOCKER_AUTH_CONFIG` prints `"[REDACTED]"`. Keys are matched after each `toJSON` runs, so keys a projection creates are covered. Messages (thrown, diagnostic and log) print as given, and a custom `toJSON` that renames a sensitive key (`password` to `pw`) or puts a secret under an unrelated key prints what it returns: callers supply safe messages and safe projections. Redaction covers the stdout document only: stderr log lines print their message and `details` as given, as in JSON lines
  - document bounds: values are serialized in one pass that follows `JSON.stringify` (each member, getter and `toJSON` is read or run once, in native order; a `JSON.rawJSON` value prints its raw text; an index accessor installed on `Array.prototype` is not supported); bigints print as strings, an object already being serialized prints `"[Circular]"`, and a `toJSON` that keeps projecting back to the same value for the same member key is cut with `"[Circular]"` after 64 nested projections for that key; projections for other keys (a finite sibling of the cut branch) print in full, at any depth and in any member order, and a `toJSON` that keeps branching back to itself under several keys fails on the bounds below. A document is at most 2,097,152 characters including its newline (2 MiB of text, a sixteenth of a 32 MiB old generation), or less where the engine's maximum string length or a sixteenth of V8's whole heap limit (a worker given small `resourceLimits`) is smaller. The budget is fixed: no `--max-old-space-size`, `--max-semi-space-size`, `--minor-ms` or `NODE_OPTIONS` value raises it (Node reports no old-generation limit, and the flags that size one may be out of sight of a worker or changed before the module loads), so the document text, the copy that joins it and the diagnostics a run keeps fit a 32 MiB old generation in every configuration. Document mode needs an old generation of at least 32 MiB: a smaller one is not detected (Node reports only the whole heap limit, whose young generation can hide it, as with `--max-old-space-size=8` on the main thread or a worker's small `maxOldGenerationSizeMb` beside a large `maxYoungGenerationSizeMb`), so it may run out of memory before the document is written. A larger result prints the bounded `CLIFN_RUNNER_FAILED` document (exit 1); write output of that size as JSON lines instead; a redacted value costs only its key and placeholder. Work has two allowances of its own: twice the document's characters, plus a quarter of them for the keys of members that print, for work that prints nothing, and six units per document character for work done for values that print. Every charge goes through one table, by the kind of work and whether its member is under a redacted key: each own key of each object costs 1 unit plus 1 per 64 characters of the key as it is listed (printed, left out, skipped by JSON such as a non-enumerable or symbol key, or under a redacted key; never given back, also when the object then fails, so listing the same object again and again stops), which also pays for matching the key against the sensitive-key pattern once, before its member is read; 32 units per typed-array index (or per item Node's built-in `Buffer` `toJSON` copies) and each character of a numeric string read as an array length or from a `Number` box go to the allowance for values that print (a typed array of numbers prints at least six characters per index), or under a redacted key to the allowance for work that prints nothing; each array item walked under a redacted key, each scan of text found too long to print, a bigint found too long to print (the characters left, or its decimal text) and each character of details or a diagnostic written and then left out go to the allowance for work that prints nothing (text that does not fit is never counted, so a member too long to print, such as an oversized `JSON.rawJSON` value, costs only what was written before it). A printed member costs at least its key's length plus four characters, so a document that fits spends at most a quarter of its characters' worth on keys, and its work that prints nothing keeps the whole twofold allowance in any member order; because each member's redaction is decided before its value is read, all the work of a member under a redacted key, its own projection included (a `Number` box's numeric string, a `Buffer` copied by Node's built-in `toJSON`), is charged as work that prints nothing, and printed values never use up that allowance. An array longer than the room left fails before its first item is read, a typed array is bounded by its length before its keys are listed (redacted or not), a `Buffer` projected by Node's built-in `toJSON` is read in place and bounded like an array by its length (a Proxy, a receiver that is not a typed array or a shadowed `length` fails instead of being copied), a bigint is checked against the characters left before it is converted (a check whose cost depends on those characters, not on the bigint's size), never converted under a redacted key, and converted by the primitive's own ToString (`String(value)`), which never reads `BigInt.prototype`, so a `toString` replaced even before the module loads is never called (the string encoder accepts only primitive strings), an array length and a boxed `Number` or `String` are converted as `JSON.stringify` converts them (`Symbol.toPrimitive`, `valueOf` and `toString` run once each, in native order) but a numeric string longer than 1,024 characters fails before it is read and a bigint from a `String` box is bounded and printed like any bigint, and nesting deeper than 512 levels fails; only one key list of an object is held, and the key lists of the objects open on the path may hold a quarter of the document's characters in keys together, at least 65,536 (a document whose members all print never comes near it, and a redacted subtree below that count is bounded by the work allowance alone), so an object nested below lists that hold more fails before its own keys are listed, even by a Proxy's `ownKeys` trap, and an object whose list would take them past it fails once that list is charged, before any of its descriptors is read; the engine takes a Proxy's key list (from its `ownKeys` trap, or its target's keys for a Proxy without that trap) before it can be charged, after which its descriptors are charged like any other keys. A result whose `data`, `exitCode` or `diagnostics` getter throws prints the same fixed document; returned `diagnostics` are read only from an array (what `Array.isArray` accepts, through proxies and realms): its length once, then each index; any other value (a generator or other iterable, a `Set`, a string, a `String` object of any realm, proxied or not, an array-like object or a primitive) is one unreadable entry, and no iterator is ever opened; a returned diagnostic that cannot be read (a throwing index getter, or a list whose length cannot be read or is a numeric string longer than 1,024 characters) is left out with a warning while its siblings, the data and the exit code are kept; each diagnostic is written once, when it is added or returned (each member read once, its details through their `toJSON`), and the run keeps that redacted text, never the object it was given, so a later change to the object is not printed; `ctx.diagnostics.list()` and `onDiagnostics` (called once) receive copies parsed from the text, redacted as the document prints them, without the entries that could not be read or printed, and the listener's throw after a successful action is the run's failure. What a run keeps for its diagnostics is bounded by the document limit: each kept diagnostic is one string of its text and its length, and their text by what a document can print after its smallest data, and the work of writing them by its own allowance of twice the limit (a string left out for size costs its length, at most the limit); reading returned or added diagnostics stops once nothing more can be kept. A diagnostic added while another is being written (from its getter or `toJSON`) is dropped with a warning, so it cannot spend the budget the diagnostic being written reserved. The listed copies always carry the code, severity, message and path; their details are parsed only while 32 units per character of details text fit an allowance of the limit (about the document's size in bytes), and past it a diagnostic is listed without details, though the document still prints them. Data that does not fit or cannot be serialized prints the fixed `{"ok":false,"error":{"code":"CLIFN_RUNNER_FAILED","message":"Unable to serialize the result document"}}` (exit 1), and stderr still warns for each diagnostic and `json()`/`table()` call it leaves out; error details that do not fit are left out and an error message that does not fit is replaced by a fixed one, keeping the code and exit code; diagnostics that do not fit after the data or error are left out with a warning, and a kept diagnostic whose details alone do not fit prints without them. A thrown value's code, message (or `name`) and exit code are read and classified before its `details`, so a details getter or projection cannot change them. The fixed failure document and the stderr warnings the runner writes are fixed text (`{"level":"warn","message":...}` lines), so nothing inherited such as an `Object.prototype.toJSON` changes them. Stderr log lines, spinner results, warnings and streamed child output without its own writer are advisory (a log or spinner call that fails while it formats its line, or whose writer throws, loses only that line): at most 20 warnings per kind plus one summary line, and a stderr writer that throws on them does not change the document or the exit code; a code longer than 64 characters, or a message longer than the document, is never scanned as a code
- `@clifn/core/config-loader`
  - shared config discovery and typed loading contract for TS/JS/MJS/CJS/JSON configs
  - uses the same Jiti-informed `.ts` loading path already established in `packages/cli` and `apifn/cli`
  - `policy: "data-only"` (type `ConfigLoaderPolicy`; the default `"executable"` is unchanged) for config from untrusted workspaces: discovery reads only `.json` candidates, so `config.json` is loaded even when `config.ts` sits beside it, and a TS, JS, MJS or CJS file is never imported (when no JSON candidate exists, a discovered executable file raises `CLIFN_CONFIG_UNTRUSTED`, naming it). An explicit TS, JS, MJS or CJS `configPath` raises `CLIFN_CONFIG_UNTRUSTED` before it is checked or imported unless the host passes `trustExecutableConfig: true`, its explicit non-interactive trust signal (such as a `--trust-config` flag); only the boolean `true` trusts, the loader never prompts, and discovery stays JSON-only with trust. An unknown `policy` value raises `CLIFN_CONFIG_INVALID` before any file is read
- `@clifn/core/env`
  - generic environment readers for strings, integers, and booleans
  - explicit missing, invalid, and out-of-range error codes for shared CLI callers
- `@clifn/core/diagnostics`
  - shared diagnostic model plus deterministic sort/redaction/formatting surface
- `@clifn/core/exec`
  - subprocess execution contract for buffered capture, streaming, and timeout reporting
- `@clifn/core/scaffold`
  - deterministic file and directory scaffolding contract with explicit overwrite policy
- `@clifn/core/paths`
  - `resolveAppPaths(appName, { platform?, env?, homedir? })` -> `{ config, state, cache }`: `$XDG_CONFIG_HOME`, `$XDG_STATE_HOME` and `$XDG_CACHE_HOME` (else `~/.config`, `~/.local/state`, `~/.cache`) followed by `/<app>` on Linux, macOS and other POSIX platforms; `%APPDATA%\<app>` and `%LOCALAPPDATA%\<app>\State` / `\Cache` on Windows (else `<home>\AppData\Roaming` / `Local`)
  - environment values count only when they are absolute paths (a UNC path needs a real server and share; device and extended-length `\\.\` / `\\?\` paths are not used, and the home directory follows the same rule); relative or empty values, and values containing a NUL character, use the defaults, and only a default reads the home directory (a home directory containing a NUL is invalid)
  - app names match `^[a-z0-9][a-z0-9._-]{0,63}$`, else `InvalidAppNameError` (`CLIFN_INVALID_APP_NAME`); on Windows (`platform: "win32"`, and the stores on Windows) a name also cannot end with `.` (Windows drops it, so `tool.` would share `tool`'s directories) or be a device name (`con`, `prn`, `aux`, `nul`, `com0`-`com9`, `lpt0`-`lpt9`), with or without an extension (`nul.txt`)
  - `ensureAppDir(dir)` creates a missing directory with mode `0o700` on POSIX and resolves to `dir`; concurrent calls on one path both resolve
  - symlinks or directories that another program plants under these paths are not defended against yet
- `@clifn/core/terminal`
  - `resolveTerminal({ env?, stdin?, stdout?, stderr?, json? })` -> `{ color, interactive, ci }`: a non-empty `NO_COLOR` disables colour; `FORCE_COLOR` `0`/`false` disables and `1`/`2`/`3`/`true` enables it; `TERM=dumb` disables it; otherwise colour follows whether stderr is a TTY. `ci` is `CI` set to anything but empty, `0` or `false`; `interactive` needs TTY stdin and stderr, no CI and no JSON
  - `resolveRunnerOptions({ json?, quiet?, verbose?, color?, yes?, nonInteractive? }, { env?, streams? })` -> runner options (`mode`, `'json'` with `jsonStyle: 'document'` for `json`; `color`, `stderrColor`, `quiet`, `verbose`, `nonInteractive`) from the flags your parser produced; `color: true`/`false` overrides the rules and `'auto'` uses them; `stderrColor` (errors, spinner) follows the rules and, in text mode, `color` (`info`, `success` and `warn` on stdout) also needs a TTY stdout unless `FORCE_COLOR` enables it (commander and cac give a lone `--no-color` a default of `true`, so pass `color: opts.color === false ? false : 'auto'`)
- `@clifn/core/update-check`
  - `startUpdateCheck({ name, currentVersion, appName, intervalMs?, timeoutMs?, registryUrl?, fetch?, now?, env?, terminal? })` -> `{ notice(), discard() }`: starts at once, never throws, and `notice()` resolves `Update available: 1.2.0 → 1.3.0 (npm i -g my-cli)` or `null` within the remaining `timeoutMs` (default 1,500 ms, counted from the start); pass the handle as `runAction(..., { updateCheck })` and text mode writes the notice as one stderr line after the action, keeping its exit code (JSON mode and `quiet` never ask for it)
  - skipped without a request or cache access (D10) in JSON mode (`terminal: { json: true }`), when the terminal is not interactive per `resolveTerminal`, when `CI`, `NO_UPDATE_NOTIFIER` or `<APP>_NO_UPDATE_CHECK` (the app name upper-cased, `-` and `.` as `_`) is set to a non-empty value, and when `currentVersion` is outside the version grammar; a result cached less than `intervalMs` ago (default 24 hours) is used without a request, and a notice is given at most once per `intervalMs`: it is claimed when the check settles, inside the timeout, when the cache read that settles it (the first read on a cache hit, a read after the registry answered on a refresh) and the clock then show no delivery within `intervalMs` and no other handle of the app in this process holds a claim; the claim time is recorded as `notifiedAt` in the cache in one background write (added to whatever entry is there, an error entry too, and kept across refreshes; the later of two deliveries is always kept), and the first `notice()` call gets the claimed notice with no file access, however long the action ran (a synchronously blocking one too), while later calls resolve `null` (a claim `intervalMs` old or more by then is dropped, as the next interval's notice may be another run's); once the check settles no I/O outlives it but that write (and a refresh write queued when the registry answered); a claim counts as the delivery, so a run that claims and never shows the notice (the action crashes, the process exits, `notice()` is never called) uses up that interval's notice, and `quiet` and JSON runs of `runAction` call the handle's optional `discard()` at the start, so they claim nothing; two processes whose claim reads both come before either claim is written (the window from one run's claim read to its rename) may both give it, the last-rename-wins boundary of concurrent instances
  - requests `GET <registry>/-/package/<name>/dist-tags` (a scoped name as `@scope%2Fname`) with `Accept: application/json`, from `registryUrl`, else an `https:` `npm_config_registry` / `NPM_CONFIG_REGISTRY`, else `https://registry.npmjs.org`; only `latest` is read, and a network error, timeout, status other than 200, body that is not JSON (or over 64 KiB) or missing `latest` caches `{ checkedAt, error: true }` and gives no notice
  - versions follow a closed grammar (D13), `MAJOR.MINOR.PATCH` with an optional `-prerelease` and ignored `+build`, compared by SemVer 2.0.0 precedence; a notice needs a `latest` that is greater and not a prerelease
  - the cache is `<state>/update-check.json` under `resolveAppPaths(appName).state`, written to a unique temporary file and renamed (mode `0o600` on POSIX), so concurrent runs leave one valid file; a missing, unreadable or malformed cache counts as never checked, and temporary files older than an hour are removed by the next write. A hostile registry or proxy beyond TLS, symlinks planted in the state directory and a hostile local user are not defended against yet
- `@clifn/core/completion`
  - `renderCompletion(spec, "bash" | "zsh" | "fish")` -> `{ script, skipped }`; with `"bash"`: subcommands (to three levels), their aliases, flags (each flag name at a level follows one definition: the level's own, else the nearest ancestor's that passes down) and the choices of a flag that takes a value; a value without choices is left to bash's default completion, and a following word that starts with `-` is not read as a value the flag may leave out (`valueOptional`). The script uses only bash 3.2 constructs (no `mapfile`, associative arrays or `compopt`), joins the parts of a word bash splits at `:` and `=`, runs such as `::` included (blanks keep separate words apart), shows no descriptions, stops completing flags and subcommands after a standalone `--`, and compares the words before the cursor without the quotes and backslashes typed into them (nothing is evaluated)
  - with `"fish"` (CLI-41): the same subcommands, aliases, flags (one definition per flag name and level, an `inherited: false` flag staying at its own level) and choices after a flag that takes a value, with descriptions (first line, at most 80 characters, control characters as spaces, in fish single quotes); a value without choices completes files, a flag whose value may be left out (`valueOptional`) offers its choices after it but lets a following word that starts with `-` complete as a flag, and after a standalone `--` no flags, subcommands or choices are offered while fish's default file completion still applies, as bash's `-o default` does. Every function the script defines is named `__clifn_<name>_…` (other characters of the name as `_` plus their hex code). Interactive fish checks and `fish --no-execute` are part of CLI-8
  - with `"zsh"` (CLI-42): a script for `compinit` built on `_arguments` and `_describe`, with the same subcommands, aliases, flags (one definition per flag name and level, an `inherited: false` flag staying at its own level) and choices after a flag that takes a value (`--flag value` and `--flag=value`; files when it has no choices; a value that may be left out is declared with `::`), with descriptions (first line, at most 80 characters, control characters as spaces, escaped for POSIX single quotes and for `_arguments` and `_describe` fields); after a standalone `--` only files are completed, at every level, while a `--` read as the value of the flag before it (`demo --format --`) ends nothing; words typed with quotes or backslashes are read by their value, and nothing is evaluated. Every function the script defines is named `__clifn_<name>`, or `__clifn_<name>_1_2` for a subcommand by position, so it never defines or replaces one of zsh's own completion functions; the file on `fpath` is `_<name>`, or `__clifn_<name>` when `_<name>` is one of zsh 5.9's completion-system functions, compared without case as on macOS file systems (a program named `files` or `Files` would otherwise replace `_files`). Autoloaded from that file the script runs itself, and sourced it registers itself with `compdef`. Interactive zsh checks are part of CLI-8
  - `fromCommander(program)` (commander 11 to 15: `commands`, `options[].long/short/description/required/optional/argChoices/hidden`, `name()`, `aliases()`, `description()`, `_hidden`) and `fromCac(cli)` (cac 6: `name`, `commands[].name/aliasNames/description/options`, `options[].rawName/description`, `globalCommand`) read a `CompletionSpec` from the parser's own objects without importing either library. commander's hidden commands and flags are left out, an optional `[value]` sets `valueOptional`, and each flag spelling is a long (`--x`) or a short (any single-dash spelling, such as `-v` or `-port`) by its dashes, whichever field holds it (commander 11 and 12 store `--verbose, -v` reversed); a second long or short spelling, such as the dual long `--ws, --workspace`, gets its own entry with the same value, choices and description; the spec follows commander's default parsing, where the outermost command that declares a spelling (in a hidden flag too) parses it at every level below, so a subcommand's entry for that spelling is left out and the ancestor's applies (`enablePositionalOptions()` and `passThroughOptions()` are not read), a default command (`isDefault`), whose flags commander also accepts at the program level, offers its flags under its own name only, and a variadic `<value...>` is described as taking one value, so the words after its first value are completed as commands and flags although commander reads them as further values. cac flags keep their declared dashes, an omitted description is allowed, a `<` anywhere in the value makes it required as cac reads it, the last default command's flags (the one cac runs for a bare program) are offered at the program level with `inherited: false`, each default command's aliases become commands with its flags, a command name or alias that several commands declare belongs to the last of them (the one cac runs), and each flag spelling takes a value, optional or not, as cac 6.7.14 parses it at each level (the global declarations with the command's own, by cac's option names), a global flag that parses differently in some command being offered at the program level with `inherited: false` and given to each command as it parses there; the `fromCac` doc comment lists where cac does something a completion cannot follow. An object of any other shape, a throwing getter or a sparse array included, throws `CompletionError` with `CLIFN_COMPLETION_UNSUPPORTED_PARSER`; a command object commander lists twice, or in a cycle, becomes one spec command for each set of spellings its ancestors declare
  - a spec can also be written by hand: `{ name, commands: [{ name, description?, aliases?, options, commands? }], options: [{ long?, short?, description?, takesValue, choices?, valueOptional?, inherited? }] }`, with flags written with their dashes (`--format`, `-f`); `inherited: false` keeps a flag from the level's subcommands, which keep their ancestor's definition of the same name
  - command, alias and flag names (without dashes) and choices must match `^[A-Za-z0-9][A-Za-z0-9:_-]*$`; any other name, a repeated name and a command below the third level is left out of the script and listed in `skipped` (`{ kind, name, path, reason }`); a command left out takes its aliases, flags and subcommands with it, and each of those names is listed too, with the command's reason (`invalid-name` for a name outside the grammar, `duplicate` for a flag spelling repeated at its level), at each place a reused command object appears (inside a command left out, a command object already on the path above it, kept levels included, is cut where it repeats; the kept levels themselves follow a cycle down to the third level); a command whose own name is outside the grammar is completed under its first usable alias, and one with no usable alias is left out the same way; a program name outside the grammar, a malformed spec, commands nested more than 32 deep once repeats are cut and a spec that would fill more than 100,000 `skipped` entries (limits that keep the listing of a reused command object at each place finite in time and memory) throw `CompletionError` with `CLIFN_COMPLETION_INVALID_SPEC`, and any shell other than `bash`, `zsh` or `fish` `CLIFN_COMPLETION_UNSUPPORTED_SHELL`
  - `completionInstructions(name, "bash", { command? })` returns the lines telling the user where the script goes (`~/.local/share/bash-completion/completions/<name>` or `eval` from `~/.bashrc`), `completionInstructions(name, "zsh", { command? })` the lines saving it as `_<name>` (or `__clifn_<name>`, saying why) in `~/.zfunc` with the `fpath` and `compinit` lines for `~/.zshrc`, and `completionInstructions(name, "fish", { command? })` the lines saving it to `~/.config/fish/completions/<name>.fish`; nothing writes files (D11)

### Shell completion

A `completion bash`, `completion zsh` or `completion fish` command takes a few lines. Read the spec from the program you already have, print the script on stdout, so users can redirect it to a file, and the instructions on stderr:

```ts
import { completionInstructions, fromCommander, renderCompletion } from "@clifn/core/completion";

program
  .command("completion")
  .description("Print a shell completion script")
  .argument("<shell>", "bash, zsh or fish")
  .action((shell) => {
    process.stdout.write(renderCompletion(fromCommander(program), shell).script);
    for (const line of completionInstructions(program.name(), shell)) process.stderr.write(`${line}\n`);
  });
```

With cac, use `fromCac(cli)` and `cli.name`. Interactive checks in a real bash, zsh or fish are part of CLI-8.

### Commands from an OpenAPI contract

`@clifn/core/openapi` (CLI-51) turns the operations you list from an OpenAPI 3.1 JSON document into Commander commands. In this example, `./api-client.js` provides the host client that makes each request.

```ts
import { readFileSync } from "node:fs";
import { Command } from "commander";
import { commandsFromOpenApi } from "@clifn/core/openapi";
import { client } from "./api-client.js";

const spec: unknown = JSON.parse(readFileSync(new URL("./openapi.json", import.meta.url), "utf8"));
const program = new Command("demo").option("--json", "print one JSON result document on stdout");

commandsFromOpenApi(spec, {
  program,
  include: ["Items", "getUser"], // tags or operation IDs; nothing is exposed by default
  call: async (operationId, { params, query, body }) => {
    const response = await client.request(operationId, { params, query, body });
    return { status: response.status, data: response.data };
  },
});

await program.parseAsync();
```

- Each operation becomes `<tag> <verb>` under its first tag: `list` (GET on a collection), `get` (GET whose last segment ends in a path parameter, such as `/items/{itemId}` or `/items/item-{itemId}`), `create` (POST), `update` (PUT, PATCH), `delete` (DELETE) or `search` (GET or POST on a path ending in `/search`); `naming: { operationId: "verb" }` names any other; `naming` must be a plain object (else `CLIFN_OPENAPI_INVALID_SPEC`), and each of its own entries, enumerable or not, for a selected operation or not, a command name (lowercase letters, digits and `-`) other than a help command name (else `CLIFN_OPENAPI_NAME_CONFLICT`, as for a getter entry, which is never run; a symbol key is `CLIFN_OPENAPI_INVALID_SPEC`), each read once and checked before anything is added. An operation's `operationId` and `tags` are read from its own fields only, as its Path Item's methods are: one it only inherits never selects, groups or dispatches it. Path parameters are positional arguments, query parameters are `--flags` (camelCase names in kebab case) with their schema's type (`string`, `integer`, `number`, `boolean` as `true`/`false`), enum (only its values of that type: `type: integer` beside `enum: [1, 1.5]` allows `1`, and an enum with none is `CLIFN_OPENAPI_UNSUPPORTED_PARAMETER`) and default, and reach `call` under their OpenAPI names, and a JSON request body comes from `--data <json>`, `--data @file`, `--data -` or, for a required body, stdin when it is not a terminal (a value starting with `-`, other than `-` itself, goes as `--data=<value>`).
- `call(operationId, { params, query, body })` is yours, so authentication, base URL and retries stay in the host; it returns `{ status, data }`. Each command reads the global `--json`, `--quiet`, `--verbose`, `--no-color` and `--yes` flags the program declares and sets `process.exitCode`. With `--json` a success prints one result document (`{"ok":true,"data":...}`, CLI-22). A status of 400 or more exits non-zero and prints `{"ok":false,"error":{"code","message","status","detail"}}` (written as text, so an inherited `toJSON` cannot change it), the detail taken from the `application/problem+json` body's `detail`, else its `title`: 400 `CLIFN_HTTP_BAD_REQUEST` and 422 `CLIFN_HTTP_UNPROCESSABLE` exit 3, 401 `CLIFN_HTTP_UNAUTHORIZED` and 403 `CLIFN_HTTP_FORBIDDEN` exit 4, 404 `CLIFN_HTTP_NOT_FOUND` 5, 409 `CLIFN_HTTP_CONFLICT` 6, 429 `CLIFN_HTTP_RATE_LIMITED` 7, 5xx `CLIFN_HTTP_SERVER_ERROR` 8 and any other `CLIFN_HTTP_FAILURE` 1. In text mode the problem is one `Error: <detail> (<code>, HTTP <status>)` line on stderr, its control characters escaped (`\x1b`). A flag typed on the command line, true or false, wins over `runnerOptions` (so `--json` selects JSON mode even when they say `mode: "text"`, `--no-json` text mode when they say `mode: "json"`, `--color` colour when they say `color: false` and `--no-quiet` the update notice when they say `quiet: true`), while a global flag's value from its default or the environment ranks below them, a JSON-mode run always prints the result document, whatever `runnerOptions.jsonStyle` says, and an update check in `runnerOptions` gets the runner's `discard()` or `notice()` for a problem as for a result. A `--data` that is missing (also a bare `--data` without a value) or not JSON exits 2 in both modes, without calling, with `CLIFN_OPENAPI_MISSING_DATA` or `CLIFN_OPENAPI_INVALID_DATA`; the error names the source (`--data`, `--data @<file>` or stdin) and at most the position where parsing stopped, never the input. A stdin that has already ended or been destroyed is `CLIFN_OPENAPI_MISSING_DATA`, and one that has failed (destroyed with an error, whose queued `error` event the read takes so it is never uncaught) or fails or closes before its end is `CLIFN_OPENAPI_INVALID_DATA`; the read never waits on a stream that cannot end and removes its listeners whatever the outcome. An operand beyond the path parameters (such as a body typed without `--data`) is `CLIFN_OPENAPI_UNEXPECTED_ARGUMENT`, exit 2, also without calling, whatever the program's `allowExcessArguments` setting: each generated command sets `allowExcessArguments(true)` for itself so this check, not commander, owns its operands. A required query flag that is neither given nor defaulted is `CLIFN_OPENAPI_MISSING_QUERY` (`items search needs --q <string>.`), exit 2, without calling; the generated action decides these usage errors from the run itself, in that order (extra operand, missing required flag, bare `--data`), before it reads a body. Each run uses only its own operands, query flags and `--data` and their declared defaults: nothing an earlier run on the same program gave (one that failed to parse included) reaches them, on commander 12 to 14. Its `--json`, `--quiet`, `--verbose`, `--no-color` and `--yes` are the values, with their sources, that commander holds for the run; on commander 12, which keeps the program's own option values from one parse to the next, a global or host option typed in an earlier, completed parse of the same program stays set, while commander 13 and later restore them before each parse. One parse of a program runs at a time. The generator wraps the `parse` and `parseAsync` of every command a parse can enter to reach a generated command: each generated command, its group, the `program` and every command above it, including one the `program` is nested under after generation (`root.addCommand(program)` or `outer.addCommand(root)`; the generator watches each of these commands' `parent` for that). Each call finds the root command the entered command has at that moment, and every entry under one root, from every `commandsFromOpenApi` call under it, shares one boundary. While a parse under that root is in flight, from its entry until it and the hooks and action it started settle (a synchronous `parse()` included), another parse entered through the root, a command above a mount, a mount, a group or a generated command, of a generated or a host command alike, is `CLIFN_OPENAPI_BUSY`, exit 2. The refusal prints the busy message and reports an `OpenApiCommandError` with `code: "CLIFN_OPENAPI_BUSY"` and `exitCode: 2`. `parse()` throws that error synchronously, and `parseAsync()` rejects with it. Handle the error in the caller to get the refused invocation's exit code. Only the admitted invocation and the host control `process.exitCode` during a busy refusal. If an option listener or ancestor hook attaches an existing generated mount while its host is parsing, the attachment admits that invocation immediately. This keeps the invocation active even while the attaching hook is paused. Attachment raises `CLIFN_OPENAPI_BUSY` when overlapping parses have already shared that ancestor's options. A subsequent sequential parse can attach safely. Generate commands during setup. For late mounting, use the same Commander installation for the mount and host, or initialize the host's installation with `commandsFromOpenApi` before its parse. A direct parse through an unrelated host command uses the host's own behavior. The tree above a generated command is fixed while it can run: a command that holds generated commands (a generated command, its group, the `program` and every command above it) takes one parent, once, and `addCommand` throws `CLIFN_OPENAPI_REPARENT` for any other listing (under another program, or under a `v1` alias command of the same one); nesting such a command while a parse under it is in flight (a synchronous `parse()` included) throws `CLIFN_OPENAPI_BUSY`, whether a hook of that parse, the host or another program's option listener or hook asks; and nesting it under a command the generator cannot guard (frozen, sealed, or with a `parent` that cannot be redefined) throws `CLIFN_OPENAPI_SEALED_COMMAND`. For an initialized Commander installation, `addCommand` rejects these moves before updating the command list, default command, or visibility. A covered command's root stays fixed during its parse. Once that parse settles, a valid attachment can go ahead. An idle tree may be nested under a root whose parse is in flight, by that parse's own hook too: its generated commands start from their defaults, and a flag of theirs that a command above claims fails that run as below. An admitted parse first restores the query flags and `--data` of every generated command under its root to their defaults, before commander parses anything or runs a hook, whichever command the parse entered, so the hooks above a generated command (such as a group's `preSubcommand`) see only the current run's values. Each time a parse reaches a command that holds generated commands (the command the parse entered, a command above the `program`, the `program`, a group or a generated command, including one used as another call's `program`), the generator repeats its generation check on that route, before that command parses anything: a query flag or `--data` of a generated command at or below it that this command or a command above it claims now, because the `program` was nested under that command, or the option added to it (by a hook of the same parse too), after generation, means that command is not parsed, so no `argParser`, option listener, hook, action or `call` of it or below it runs, rather than letting commander hand that flag to the claiming command. At the entry the command line is refused with `CLIFN_OPENAPI_NAME_CONFLICT`, exit 2, before commander reads it; further down the run fails with the same error, exit 2, in the output mode the commands above it already parsed (one CLI-22 document in JSON mode, one line on stderr in text mode). A claimer below that command is checked when the parse reaches it, so a line whose route never reaches the claimer (a host command, `--help`, another mount or group) runs as usual. The refused command line is never parsed: no option value or source of the program, its groups or its commands changes, no `argParser`, hook, action or `call` runs for it, and the running parse's update check is neither discarded nor printed, so the running command keeps its own host and program options (such as `--profile`), operands, query flags and `--data`. Refusals use the attempted mount's `runnerOptions` and the output settings declared along its command route, including flags added to generated groups. An option typed on the refused line takes precedence. If the route does not identify a mount, the first mount under that root supplies the writers.
- Supported forms are a closed set: path and query parameters, `application/json` request and response bodies and `application/problem+json` errors. Every selected operation is checked before any command is added, and anything else throws `OpenApiGenerationError`: `CLIFN_OPENAPI_UNSUPPORTED_PARAMETER` (header, cookie or non-scalar query parameters, a parameter described by `content` or with no `schema`, or a query schema with an in-place applicator: `allOf`, `anyOf`, `oneOf`, `not`, `if`/`then`/`else`, `dependentSchemas`, `$dynamicRef`), `CLIFN_OPENAPI_UNSUPPORTED_CONTENT_TYPE`, `CLIFN_OPENAPI_UNSUPPORTED_BODY` (a `oneOf` the body itself must match: on the schema, beside a `$ref` or reached through `allOf`, `anyOf`, `if`/`then`/`else` or `dependentSchemas`; one under `properties`, `items` or `not` is accepted, and an in-place `$dynamicRef` is rejected because it cannot be followed), `CLIFN_OPENAPI_UNSUPPORTED_CALLBACK`, `CLIFN_OPENAPI_UNSUPPORTED_OPERATION`, `CLIFN_OPENAPI_NAME_CONFLICT` (a group taking an existing command's name or alias, a group or verb taking the name or an alias of the program's help command, such as `helpCommand("assist")`, a query flag or `--data` taking any long spelling of the help option of the program or a command above it, such as `helpOption("-u, --usage")` or both spellings of `helpOption("--usage, --assist")`, or a query flag that is reserved, starts with `no-`, which commander reads as a negation, or that commander would store under another flag's name, such as `--v-2` and `--v2`, or a query flag or `--data` that the program or a command above it already declares under any of its long spellings, which commander would give to that command, or, on a program that stores option values as properties with `storeOptionsAsProperties()`, a query flag or `--data` whose value would land on a member of the command, such as `name` or `args`, or, on any program, a query flag commander would store under a name every object inherits, such as `--constructor` or `--to-string`), `CLIFN_OPENAPI_SEALED_COMMAND` (the `program` or a command above it is frozen, sealed or has a `parent` that cannot be redefined, so the generator could not keep its runs apart), `CLIFN_OPENAPI_UNKNOWN_INCLUDE` or `CLIFN_OPENAPI_INVALID_SPEC` (among others, a parameter that one `parameters` list, the Path Item's or the operation's, declares twice by name and location, while an operation's parameter still overrides the Path Item's, or a selected operation whose operation ID another operation in the document shares, since `call` is keyed by operation ID; an ID counts wherever the paths show it, also in a Path Item that cannot otherwise be read). Parameter names are letters, digits and `_`, with single `-` between words. A query schema's `type`, `enum`, `const` and `default` are read from beside its `$ref` as well as from the target: every `type` must agree (`integer` with `number` is `integer`), the flag allows the values every `enum` lists (a `const` is a one-value enum), and the nearest `default` wins. Plain validation keywords (`minimum`, `maximum`, `pattern`, `minLength`, `format`, ...) are accepted and left to the server. Host options are read when the commands are generated; declare them first. Fields beside a Path Item's local `$ref` are kept with those of the Path Item it references (one both give is `CLIFN_OPENAPI_INVALID_SPEC`, except `summary`, `description` and extensions, where the nearest wins); only the fields a Path Item declares as its own count, so a `__proto__` key or an inherited member never adds an operation or parameters, and a Path Item that cannot be read (an external or dangling `$ref`) fails generation only when it could hold a selection: an `include` operation ID not found elsewhere, or any tag. A local `$ref` is a JSON Pointer and may index an array (`#/paths/~1items/get/parameters/0`, `#/components/schemas/Item/allOf/0`); an index that is `-`, has a leading zero or is out of range is `CLIFN_OPENAPI_INVALID_SPEC`. `x-` extensions in the Paths and Responses objects are skipped, and a boolean request body schema is accepted. commander stays out of cliFn's dependencies: the generator uses the `program` you pass.

#### Cursor paging and text output

Configure paging by operation ID, for example `paging: { listItems: { cursorParam: "pageToken", nextField: "nextCursor" } }`. The command maps `--cursor <value>` to the named query parameter so callers can start from a given page. By default it makes one request and returns the response body, including the page envelope.

With `--all`, each successful response must contain an `items` array. The command follows the named next cursor field and collects items in server order into a single array. An absent, `null` or empty cursor ends paging. `--max-pages [count]` caps the total number of requests and defaults to 10. If the last allowed page still has a next cursor, the command returns the items collected so far with exit code 0 and prints a warning to stderr unless `--quiet` is set. In JSON mode the warning is a JSON line with `level: "warn"` and `details.maxPages`. The built-in warning writes to inherited stderr, including in Node.js Workers. On the main thread, the built-in warning waits for queued stderr output to drain, including when a host finishes flushing at process idle. Pass an explicit `runnerOptions.stderr` writer to capture warnings in a Worker, when the host stderr queue stalls or stays continuously nonempty, or when the host manages a blocking stderr descriptor. If a host continues writing diagnostics to the same inherited descriptor during paging, route those diagnostics and the cap warning through the same `runnerOptions.stderr` writer, even if the stderr queue drains between writes. Use the same shared writer if a Worker shares inherited stderr with records already queued in another thread, even when that thread only flushes earlier records during paging. Use a shared writer for earlier diagnostics queued in the same Worker as well, including when Node.js forwards Worker stderr automatically and the parent emits no diagnostics of its own. For a blocking descriptor, use a writer that can deliver the warning independently of its reader. If the queue never drains, the built-in warning can remain undelivered. CliFn handles throws and reported rejections from that writer. The writer handles asynchronous errors emitted by its own streams. Paging that ends at the limit emits no warning. If supplied, the limit must be a positive safe integer. An invalid limit fails before the first request with `CLIFN_OPENAPI_INVALID_PAGE_LIMIT` and exit code 2. A failed page replaces the entire result with its error. In JSON mode, collected items appear in the `data` field of one result document.

Paging flag collisions raise `CLIFN_OPENAPI_NAME_CONFLICT` during generation. If the spec declares the configured cursor query parameter, its schema must be a string. Other types raise `CLIFN_OPENAPI_UNSUPPORTED_PARAMETER`.

Text mode prints arrays of objects as a table and records as one `key: value` line per field. Scalars, mixed arrays and empty records use a single `value:` line. A response with no body produces no text. HTTP problems print on one stderr line and use the same exit codes as JSON mode.

## Adoption boundary

`clifn` is the shared home for generic CLI-builder concerns that appear across existing repository CLIs such as:

- `packages/cli` and `apifn/cli` for config loading patterns
- `hostfn/cli`, `plugfn/cli`, and `apifn/cli` for output and command-runner patterns
- `plugfn/cli` and `mcpfn/cli` for structured diagnostics and test/reporting surfaces

Responsibilities that belong in `clifn`:

- generic action execution
- generic output formatting and machine-readable output
- config discovery/loading contracts
- generic env readers
- generic diagnostics formatting
- generic subprocess helpers
- generic scaffolding helpers

Responsibilities that stay in the owning CLI:

- product-specific command graphs
- business/domain validation
- domain-specific scan rules
- deployment or packaging rules tied to one product
- browser-extension orchestration and manifest-aware behavior

## Representative adoption notes

### `packages/cli`

- Repeated pattern today:
  - config discovery and loading in `packages/cli/src/utils/load-library-config.ts`
  - config-path fallback logic in `packages/cli/src/utils/config.ts`
- `clifn` adoption target:
  - `@clifn/core/config-loader` for deterministic TS/JS/MJS/CJS/JSON loading
- Product-owned concerns that stay local:
  - schema and library semantics specific to `@superfunctions/cli`

### `apifn/cli`

- Repeated pattern today:
  - `cac` command registration in `apifn/cli/src/index.ts`
  - config loading in `apifn/cli/src/config.ts`
  - output helpers in `apifn/cli/src/utils/output.ts`
- `clifn` adoption target:
  - keep `cac`, but move generic concerns onto `@clifn/core/runner`, `@clifn/core/output`, and `@clifn/core/config-loader`
- Product-owned concerns that stay local:
  - OpenAPI generation, diff semantics, mock/serve behavior, and collection rules

### `hostfn/cli`

- Repeated pattern today:
  - `commander` command registration and repeated async `try/catch` wrappers in `hostfn/cli/src/index.ts`
  - logger formatting in `hostfn/cli/src/utils/logger.ts`
- `clifn` adoption target:
  - keep `commander`, but move shared action execution and output concerns onto `@clifn/core/runner`, `@clifn/core/output`, and `@clifn/core/exec`
- Product-owned concerns that stay local:
  - deployment workflows, SSH/server orchestration, runtime adapters, and host-specific validation

### `plugfn/cli`

- Repeated pattern today:
  - text/json rendering in `plugfn/cli/src/commands/runtime.ts`
  - structured diagnostics in `plugfn/cli/src/commands/test.ts`
- `clifn` adoption target:
  - `@clifn/core/output` for generic mode switching and transport
  - `@clifn/core/diagnostics` for stable diagnostic formatting
  - keep domain-specific formatters local where they encode provider/runtime semantics
- Product-owned concerns that stay local:
  - provider diagnostics, webhook fixtures, and integration-specific data shapes

### extfn adoption contract

`extfn/cli` is an explicit future adopter of the generic `clifn` surface, but only for generic CLI concerns.

`extfn/cli` SHOULD use:

- `@clifn/core/runner` for normalized action execution and exit handling
- `@clifn/core/output` for text/json output, quiet/verbose behavior, and spinner usage
- `@clifn/core/diagnostics` for stable formatting and redaction of generic diagnostics
- `@clifn/core/config-loader` for extension config discovery and loading
- `@clifn/core/env` for generic env parsing
- `@clifn/core/exec` for subprocess orchestration during builds and packaging
- `@clifn/core/scaffold` for template-free deterministic file creation

`extfn/cli` MAY keep:

- its preferred parser (`commander`, `cac`, or raw `parseArgs`)
- product-specific formatter helpers that encode extension semantics

`extfn/cli` MUST stay extfn-owned for:

- Vite-based extension orchestration
- browser launching behavior
- extension packaging rules and archive layout
- manifest-aware scan rules
- plugin-specific contracts such as extension plugin wiring
- target-specific extension validation

If `extfn/cli` needs a generic capability that is not yet exported by `clifn`, that capability should be added to `clifn` first instead of being reimplemented as extfn-local CLI infrastructure.

## Notes

- Package path follows repo convention: `clifn/core` workspace, package name `@clifn/core`.
- `clifn` is designed for public imports only; no private/internal path imports are required.
- The generic modules prefer repository-shared mechanisms, including the existing `packages/cli` loader pattern, before introducing new runtime dependencies.
- `@clifn/core/config-loader` rejects remote config URLs and unsupported extensions with explicit error codes.
- `@clifn/core/config-loader` with `policy: "data-only"` never runs a discovered config and runs an explicit TS/JS/MJS/CJS config only with `trustExecutableConfig: true` (`CLIFN_CONFIG_UNTRUSTED` otherwise).
- `@clifn/core/env` uses explicit `CLIFN_ENV_*` error codes for missing, invalid, and out-of-range values.
- `@clifn/core/completion` only builds script text: it never writes files and never imports `commander` or `cac`, reading their objects structurally instead.

## Conduct v0.3 compatibility note

`clifn` intentionally exposes stable subpath imports for Conduct and other CLIs:

- `@clifn/core/credentials`
- `@clifn/core/config`
- `@clifn/core/client`
- `@clifn/core/ui`
- `@clifn/core/stdio`
- `@clifn/core/prompt`

Use these public subpaths directly; do not import from internal `dist/*` paths.

## Application credentials and safe retry defaults

Pass `{ appName }` (or an explicit path) to `createCredentialStore` for each product so it stores credentials in its own config directory; the legacy no-argument default remains Conduct-specific. Writes hold an exclusive sibling `.lock`, write and fsync a unique mode-0600 temporary file, then rename it atomically. Concurrent writes fail with `CLIFN_CREDENTIAL_STORE_BUSY` rather than losing updates. After a process crash, stop all writers and inspect/remove only its stale lock before retrying. Symlink credential files are rejected. Filesystem permissions are a fallback, not encryption or an OS keychain.

The synchronous `CredentialStore` interface is injectable into `createApiClient`. A consumer keychain adapter should use a product-specific service name and profile account, store each complete `{backend,key}` value atomically, and expose only profile names in diagnostics. An asynchronous OS keychain can be loaded at CLI startup into a short-lived in-memory implementation; persist changes through the keychain before reporting success. Never serialize keychain values to a config file as an implicit fallback.

Only GET requests retry by default. `request({ ..., retrySafe: true })` opts in when the server guarantees idempotency for that operation; it does not manufacture such a guarantee. Non-replayable request bodies are not retried. A timed-out write may already have succeeded and must be reconciled.

Executable naming belongs to the consumer package. Rex's `rex-agent` package should declare both `rex` and `rex-agent` bins targeting the same entrypoint, detect an existing `rex` command and document the fallback. Do not use forced installation to overwrite another package's executable.
