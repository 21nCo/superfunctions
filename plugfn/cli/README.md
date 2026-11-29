# PlugFn CLI

Command-line interface for the PlugFn SDK. The `plugfn` package runs it as `npx plugfn`, at the same version.

## Installation

```bash
npm install --save-dev @plugfn/cli
```

## Commands

<!-- region:commands -->
Commands that inspect or exercise a runtime load it from the project's `plugfn.config.ts` (or `.js`, `.mjs`, `.cjs`),
which exports the configured `plugFn(...)` runtime as `plug` or as its default export (the file `init` writes leaves the
database and auth to fill in). Every inspection command takes `--json` for machine-readable output.

```bash
npx @plugfn/cli init                                          # project structure, plugfn.config.ts, .env.example, example code
npx @plugfn/cli init --directory ./my-project
npx @plugfn/cli add-provider --name shopify --auth api-key    # provider template in ./src/providers/shopify
npx @plugfn/cli doctor                                        # validate the runtime wiring
npx @plugfn/cli providers list
npx @plugfn/cli providers inspect github
npx @plugfn/cli connections list --user-id user-123 --provider github
echo '{"owner":"acme","repo":"app"}' > params.json   # the action's input
npx @plugfn/cli test --provider github --user-id user-123 --action issues.list --params-file ./params.json
npx @plugfn/cli test --provider github --user-id user-123 --action issues.list --params-file ./params.json --connection-id conn-123
npx @plugfn/cli sync backfill --provider gmail --connection gmail-conn-456 --resource messages
npx @plugfn/cli webhooks replay --receipt receipt-123
```

| Command | What it does |
| --- | --- |
| `init` | Creates the project structure, `plugfn.config.ts`, `.env.example` and example code (`--directory`, default `.`) |
| `add-provider` | Creates a provider from a template (`--name`, `--auth` oauth2, api-key, jwt or basic, `--output` default `./src/providers`) |
| `doctor` | Validates the PlugFn runtime wiring |
| `providers list`, `providers inspect <provider>` | Lists the providers the runtime registers, or describes one |
| `connections list` | Lists a user's connections (`--user-id`, optional `--provider`) |
| `test` | Tests a provider action for a user's connection: `--provider`, `--user-id` and `--action` are required; `--connection-id` picks one of the user's connections, `--params-file` supplies the action's input, `--webhook-fixture` a webhook diagnostic fixture; `--live` is accepted but for now only recorded in the report |
| `sync backfill` | Starts a full backfill sync job (`--provider`, `--connection`, `--resource`: a resource the provider syncs, such as Gmail's `messages`, which needs the Gmail provider registered and a tenant-scoped Gmail connection) |
| `webhooks replay` | Inspects a persisted webhook receipt and its deliveries (`--receipt`) |

`test` is still being hardened; don't treat a passing run as proof that a provider is production-ready.
<!-- endregion:commands -->

## License

MIT
