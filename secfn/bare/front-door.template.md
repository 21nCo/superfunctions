# secfn

SecFn stores application secrets encrypted in your own database, hands them to trusted processes with scoped access,
and scans code for secrets that should not be there. It is early software: expect breaking changes between releases.

## Install

```bash
npm install secfn
npx secfn --help
```

`import ... from "secfn"` gives the SecFn core: encryption, the secret scanner and its reporters, shared types and
schema discovery. The `secfn` command runs the SecFn CLI at exactly this package's version. It uses a matching local
installation when available and otherwise fetches the CLI through npm. Installing `secfn` as a library only installs
the core and its dependencies.

`secfn` 0.0.1 and 0.0.2 on npm are early releases from before this design and have a different API.

## Library

<!-- include ../core/README.md#usage -->

To import the `@secfn/core/id` subpath, add `@secfn/core` next to `secfn` at the same version. See the
[core README](../core/README.md).

## Command line

Run each command below as `npx secfn ...`, or as `secfn ...` where the package is installed.

<!-- include ../cli/README.md#commands -->

## Configuration

The `env` commands read these variables when the matching flag is left out. `scan` needs no configuration.

| Variable | Flag | What it is |
| --- | --- | --- |
| `SECFN_ENDPOINT` | `--endpoint` | Address of your SecFn server |
| `SECFN_API_KEY` | `--api-key` | Service token that may read the secret set |
| `SECFN_ENVIRONMENT` | `--environment` | Environment to read the set for |

For a server on this machine, write the address it listens on, such as `http://127.0.0.1:3000`; `http://localhost` is
refused, because the name stands for two addresses.

## Documentation

- [Overview](../docs/content/docs/index.md) and [getting started](../docs/content/docs/getting-started.md)
- [Server](../docs/content/docs/server.md), [secrets and sets](../docs/content/docs/secrets-and-sets.md) and
  [runtime](../docs/content/docs/runtime.md)
- [Scanning](../docs/content/docs/scanning.md)
- [Scope and permissions](../docs/content/docs/scope-and-permissions.md) and
  [audit and rate limits](../docs/content/docs/audit-and-rate-limits.md)
- [Migrations](../docs/content/docs/migrations.md) and
  [operations and limits](../docs/content/docs/operations-and-limits.md)

## Packages

`secfn` is the front door; the scoped packages remain for installing one part.

| Package | What it is |
| --- | --- |
| `secfn` | The core as `import "secfn"`, and the `secfn` command |
| `@secfn/core` | Encryption, scanner, shared types and schema, which `secfn` re-exports at the same version |
| `@secfn/cli` | The command line that `npx secfn` runs, at the same version |
| `@secfn/server` | Server, vault, audit, access control and runtime APIs on your database |
| `@secfn/runtime` | Read-only client that loads secrets with a service token |

## License

MIT
