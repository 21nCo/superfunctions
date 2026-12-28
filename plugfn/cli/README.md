# PlugFn CLI

Command-line interface for the PlugFn SDK. The `plugfn` package runs it as `npx plugfn`, at the same version.

## Installation

```bash
npm install --save-dev @plugfn/cli
```

## Commands

<!-- region:commands -->
Runtime commands discover only `plugfn.config.json` in the current directory. Use `--config <path>` to select
another JSON file. JSON is read as data without a trust flag. Runtime commands report a configuration error
if the selected JSON lacks PlugFn runtime methods.

To run an existing TS, JS, MJS, or CJS config, use both `--config <path>` and `--trust-config`, including
in scripts and CI. The flag authorizes code execution from the selected file and its imports. Discovery
stays JSON-only. The selected config should export the configured server as `plug` or as its default export.
`init` writes a `plugfn.config.ts` that exports the declaration for schema generation and a `createPlug`
factory. To use a runtime command, call that factory with your database and auth in a separate runtime
config and export the result. Existing configs that use the deprecated `plugFn(...)` still work.
Every inspection command takes `--json` for machine-readable output.

```bash
npx @plugfn/cli init                                          # project structure, plugfn.config.ts, .env.example, example code
npx @plugfn/cli init --directory ./my-project
npx @plugfn/cli add-provider --name shopify --auth api-key    # provider template in ./src/providers/shopify
npx @plugfn/cli doctor --config ./plugfn.runtime.ts --trust-config
npx @plugfn/cli providers list --config ./plugfn.runtime.ts --trust-config
npx @plugfn/cli providers inspect github --config ./plugfn.runtime.ts --trust-config
npx @plugfn/cli connections list --user-id test-user --provider github \
  --config ./plugfn.runtime.ts --trust-config
echo '{"owner":"example-owner","repo":"example-repo","issueNumber":1}' > params.json
npx @plugfn/cli test --provider github --user-id test-user --action issues.get --params-file ./params.json \
  --config ./plugfn.runtime.ts --trust-config
npx @plugfn/cli sync backfill --provider gmail --connection gmail-conn-456 --resource messages \
  --config ./plugfn.runtime.ts --trust-config
npx @plugfn/cli webhooks replay --receipt receipt-123 --config ./plugfn.runtime.ts --trust-config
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
