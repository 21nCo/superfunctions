# {{name}}

{{description}}

Built with [cliFn](https://github.com/21nCo/superfunctions/tree/dev/clifn) and [commander](https://github.com/tj/commander.js).

## Develop

```bash
npm install
npm run build
node dist/cli.js hello
npm test
```

`npm run dev` recompiles on every change. `npm link` puts `{{bin}}` on your `PATH`. The command `{{bin}}` comes from the package name: the part after any scope, with each character other than a lowercase letter, digit, `-` or `_` as `-`, leading characters up to the first letter or digit dropped, cut to 64 characters (or from the scope, or `cli`, when that leaves nothing), with `-cli` appended to a Windows device name such as `con`. It also names the config and update-check directories.

## Commands

```bash
{{bin}} hello [name]            # Hello, world!
{{bin}} config set <key> <value>
{{bin}} config get <key>
{{bin}} completion <shell>      # bash, zsh or fish
```

Every command takes these flags:

- `--json`: print exactly one JSON document on stdout, `{"ok":true,"data":...}` or `{"ok":false,"error":{"code","message"}}`, also for a mistyped command or option and a missing or extra argument (code `USAGE_ERROR`), and for `--help` and `--version` (`{"ok":true,"data":{"help":"…"}}`, `{"ok":true,"data":{"version":"…"}}`); messages go to stderr as JSON lines.
- `-q, --quiet`: print errors only.
- `--verbose`: print debug messages.
- `--no-color`: turn off colour (`NO_COLOR` and `FORCE_COLOR` work too).
- `-y, --yes`: never prompt.

## Shell completion

```bash
{{bin}} completion bash   # or zsh, fish
```

The script goes to stdout and the install instructions to stderr (not with `--quiet`). `--json` returns both in the result document.

## Update notice

After a command in an interactive terminal, `{{bin}}` checks the npm registry at most once a day and says on stderr when a newer version is published. It never checks in JSON mode, in CI (`CI`), when `NO_UPDATE_NOTIFIER` is set, or when `<BIN>_NO_UPDATE_CHECK` is set (`{{bin}}` upper-cased, with `-` and `.` as `_`). `{{bin}} completion` never checks, since shells run it at start.

## Settings

`{{bin}} config set` writes `config.json` in your per-user config directory (`$XDG_CONFIG_HOME/{{bin}}`, by default `~/.config/{{bin}}`, on Linux and macOS; `%APPDATA%\{{bin}}` on Windows).

## CI

`.github/workflows/ci.yml` builds and tests on Ubuntu with Node 20 and 22. It runs `npm ci --ignore-scripts`, so dependencies cannot run install scripts in CI (the build and test steps run explicitly), and so commit the `package-lock.json` that `npm install` writes.
