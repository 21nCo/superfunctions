# @secfn/cli

Command-line tools for SecFn.

<!-- region:commands -->
```bash
secfn scan
secfn scan --path .
secfn scan --staged
secfn scan --git-history --commits 100
secfn scan --format json
secfn scan --fail-on high
secfn scan --baseline secfn-baseline.json

# With SECFN_ENDPOINT and SECFN_API_KEY set in the environment:
secfn env pull --set production
secfn env run --set production -- npm run build
```

The scan output formats are `table`, `json`, and `sarif`.

`--staged` scans the staged content recorded in the Git index (what the next commit will contain), not the working-tree files, so unstaged local edits neither hide nor add findings.

The scanner uses the default SecFn secret rule pack and reporter interfaces from `@secfn/core`. Supply-chain and bad-code checks should be added as future rule packs using the same extension model.

Scan output never contains a raw matched secret: JSON drops the `match` field, and each finding's `context` snippet has every secret detected in that file, plus whole PEM and PGP-armored private-key blocks, redacted, including secrets whose findings a baseline filters out. Overlapping matches are redacted as one span, so no fragment of either survives.

The `env` commands read the endpoint from `SECFN_ENDPOINT` and the API key from `SECFN_API_KEY`. Prefer these to flags: command-line arguments are visible to other local users and stay in shell history.

- The endpoint must use `https://`. Plain `http://` is accepted only for the literal addresses `127.0.0.0/8` and `[::1]`, and never with port 0. An endpoint that contains a user name or a password is refused. Plain `http://` requests go straight to this machine, never through a proxy. Redirects are not followed.
- Both commands refuse to start while `NODE_DEBUG` is set to any value, also an empty one. Remove it from the environment first.
- A server reached over plain `http://` has five minutes to finish its response.
- On Linux and macOS `env pull --output <file>` puts the secrets in a new file that only you can read and write (mode `0600`) and replaces the destination with it in one step. If the write fails, or `SIGINT` (Ctrl-C), `SIGTERM` or `SIGHUP` interrupts it, the previous file stays unchanged and the temporary file is removed. Known limit, where the previous file is replaced after all: on some network drives the replacement can succeed and still report an error. The pull then fails although the new file is in place. Any other abrupt end, such as `SIGQUIT`, `SIGKILL` or a crash, can leave an owner-only `.secfn-*.tmp` file beside the destination.
- On Linux and macOS `env pull --output` refuses a destination that is a symlink or not a regular file. It also refuses a drive that does not keep the mode `0600`, and on macOS a folder whose access rules new files inherit. Known limit: a drive can report the mode but not enforce it, such as a macOS drive that is set to ignore owners or a Linux CIFS mount with `noperm`. Other users may read the file there, and `env pull` cannot see it. Known limit: a symlink or special file that another program running as you puts at the destination between the last check and the replacement is replaced. The secrets still go only into the new owner-only file.
- On Windows `env pull --output` writes straight into the destination, and the mode `0600` does not limit who can read it: a new file gets the access rules of its folder, and an existing file keeps its own. A failed save can damage the old file. Save only to a folder that other users cannot read, and check the access rules that new files get from it. Because an existing file keeps its own access rules, check them first or save to a new file.
- `env run` does not pass its own `SECFN_API_KEY` to the command. A secret of that name in the set is still passed.
<!-- endregion:commands -->
- `http://localhost` is refused, because the name stands for two addresses and another service can use the same port on one of them. Write the address the SecFn server listens on: `http://127.0.0.1:<port>` or `http://[::1]:<port>`.
