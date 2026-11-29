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
```

## What you get

- `src/cli.ts`: a commander program with the global flags `--json`, `--quiet`, `--verbose`, `--no-color` and `--yes`, each command run through cliFn's runner (`runAction` with `resolveRunnerOptions`).
- `hello [name]`: returns its result as data, so `my-cli hello --json` prints exactly one document, `{"ok":true,"data":{"message":"Hello, world!"}}`; failures print `{"ok":false,"error":{"code","message"}}` with a non-zero exit code.
- `config get <key>` and `config set <key> <value>`: settings in the per-user config directory (`createProjectConfig({ appName })`).
- `completion <shell>`: bash, zsh and fish scripts read from the commander program (`fromCommander`), with install instructions on stderr (`completionInstructions`).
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

The name follows npm's rules for new packages: lowercase letters, digits, `-`, `.`, `_` and `~`, an optional `@scope/`, no leading `.` or `_`, at most 214 characters, not a Node.js core module. The part after the scope (where npm does not allow `~`) becomes the command and names the CLI's config directory and shell completion, so it must also start with a letter or digit and hold at most 64 lowercase letters, digits, `-` and `_`: npm accepts `my.cli`, but shell completion cannot use a `.` in a command name. Any other name fails with `CLIFN_CREATE_INVALID_NAME`.

The directory must be empty or new; a non-empty one fails with `CLIFN_CREATE_TARGET_NOT_EMPTY`. With `--force` the template's files replace files of the same name and every other file is left as it is; nothing is deleted. Every file is written inside the directory, and nothing is written when a file the template writes, or a directory it writes into, already exists as something else: a symbolic link (even a broken one), a directory where the template has a file, a file where it has a directory, or a file with a second hard link fails with `CLIFN_CREATE_TARGET_CONFLICT`, listing those entries.

With `--json` the result document lists the directory, name, command, description, every file written and the next steps.

## Requirements

Node.js 20 or later.
