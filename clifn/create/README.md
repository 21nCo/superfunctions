# @clifn/create

Creates a TypeScript command-line tool built on [`@clifn/core`](https://www.npmjs.com/package/@clifn/core) and [commander](https://github.com/tj/commander.js), ready to build, test and publish.

```bash
npm create @clifn@latest my-cli
```

It asks for the package name and description, writes the project into `my-cli` and prints the next steps:

```bash
cd my-cli
npm install
npm run build
node dist/cli.js hello
npm test
npm link   # puts the my-cli command on your PATH
```

## What you get

- `src/cli.ts`: a commander program with the global flags `--json`, `--quiet`, `--verbose`, `--no-color` and `--yes`, each command run through cliFn's runner (`runAction` with `resolveRunnerOptions`).
- `hello [name]`: returns its result as data, so `my-cli hello --json` prints exactly one document, `{"ok":true,"data":{"message":"Hello, world!"}}`; failures print `{"ok":false,"error":{"code","message"}}` with a non-zero exit code. A mistyped command or option and a missing or extra argument are such failures (code `USAGE_ERROR`). With `--json`, `--help` and `--version` print one document too: `{"ok":true,"data":{"help":"…"}}` and `{"ok":true,"data":{"version":"…"}}`.
- `config get <key>` and `config set <key> <value>`: settings in the per-user config directory (`createProjectConfig({ appName })`).
- `completion <shell>`: bash, zsh and fish scripts read from the commander program (`fromCommander`), with install instructions on stderr (`completionInstructions`). It never runs the update check, since shells run it at start.
- An update notice: in an interactive terminal the CLI checks the npm registry for its own package at most once a day (`startUpdateCheck`) and says on stderr when a newer version is out. It never checks in JSON mode, in CI, or with `NO_UPDATE_NOTIFIER` or `<BIN>_NO_UPDATE_CHECK` set.
- `test/cli.test.ts`: Vitest tests that run the built CLI in a child process and parse its `--json` output.
- `.github/workflows/ci.yml`: build and test on Ubuntu with Node 20 and 22.

## Options

```text
npm create @clifn@latest [directory] -- [options]
create-clifn [directory] [options]

--name <name>         npm package name (default: the directory's name)
--description <text>  package description
-y, --yes             never prompt; use flags and defaults
--force               write into a non-empty directory
--json                print one JSON result document on stdout
-h, --help            print the help
```

Pass options after `--` with `npm create`, so npm does not read them itself. Without a terminal (CI, a pipe, `--json`) or with `--yes` it never prompts: the name comes from `--name` or the directory, and the description from `--description` or a default.

The name follows npm's rules for new packages and is written to `package.json` as given: lowercase, at most 214 characters, not starting with `.`, `-` or `_`, an optional `@scope/`, and after it only letters, digits, `-`, `.` and `_` (not starting with `.`); an unscoped name is not `node_modules`, `favicon.ico` or a Node.js core module. Any other name fails with `CLIFN_CREATE_INVALID_NAME`.

The command (the `bin`, which also names the CLI's config and cache directories and its shell completion) comes from the name after the scope: each `.` (any character but a lowercase letter, digit, `-` or `_`) becomes `-`, leading characters up to the first letter or digit are dropped, and it is cut to 64 characters. So `my.cli` and `@acme/my.cli` give the command `my-cli`, and `@acme/-cli` gives `cli`. When nothing is left, the command comes from the scope the same way (`@acme/_` gives `acme`), and failing that it is `cli` (`@_/_`). A command that Windows reserves for a device (`con`, `prn`, `aux`, `nul`, `com0`-`com9`, `lpt0`-`lpt9`) gets `-cli` appended, so `con` and `@acme/con` give `con-cli`, which Windows can use as a config and cache directory name; the package name stays as given. Only a name npm refuses fails with `CLIFN_CREATE_INVALID_NAME`. The command is the default directory, and the result and next steps show it.

The directory must be empty or new; a non-empty one fails with `CLIFN_CREATE_TARGET_NOT_EMPTY`. With `--force` the template's files replace files of the same name and every other file is left as it is; nothing is deleted. Before anything is written, it checks that every file lands inside the directory. Nothing is written when the directory itself is a symbolic link (even a broken one; links among its parent directories are fine), or when a file the template writes, or a directory it writes into, already exists as something else: a symbolic link (even a broken one), a directory where the template has a file, a file where it has a directory, or a file with a second hard link fails with `CLIFN_CREATE_TARGET_CONFLICT`, listing those entries.

With `--json` the result document lists the directory, name, command, description, every file written and the next steps.

## Requirements

Node.js 20 or later.
