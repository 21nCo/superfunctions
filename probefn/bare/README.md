# @probefn/cli

ProbeFn is local-first browser evidence for coding agents and for people who need to:

- drive local web apps through Playwright-backed automation
- inspect runtime evidence (console, network, page errors, layout) instead of guessing root causes
- review design quality and responsive behavior
- detect and explain visual regressions
- keep reusable local auth profiles

Nothing needs a hosted ProbeFn service. Sessions, artifacts, design audits, baselines, reports and auth profiles all
live in your project folder.

## Install

ProbeFn needs Node.js 22.13.0 or newer. Run it without installing:

```sh
npx @probefn/cli --help
```

Or add it to a project, which puts the `probefn` command in its `node_modules/.bin`:

```sh
npm install --save-dev @probefn/cli
```

Browsers are not downloaded when you install the package. Install the Chromium that Playwright drives once:

```sh
npx @probefn/cli browsers install
```

## Use it from the command line

Commands run in the current folder: config and artifacts default to that folder, never the package's install folder.

```sh
# Start a session for the app described in probefn.config.ts, then capture and audit it
npx @probefn/cli session start --config probefn.config.ts --mode mixed --browser chromium --json
npx @probefn/cli page find --session SESSION_ID --query "Save button" --json
npx @probefn/cli checkpoint create --session SESSION_ID --name landing --include-trace --include-styles --json
npx @probefn/cli audit design --session SESSION_ID --checkpoint chk_landing --json
npx @probefn/cli report export --session SESSION_ID --format json

# Run a flow file, and keep a reusable login
npx @probefn/cli run flow --session SESSION_ID --file flows/checkout.yaml --json
npx @probefn/cli auth profile save --session SESSION_ID --profile customer-admin --json
```

Commands: `session`, `page`, `checkpoint`, `audit`, `baseline`, `report`, `auth`, `run` and `mcp`. Pass `--json` for the
canonical JSON envelope, and `--help` for the list.

## Use it from an agent (MCP)

`probefn mcp serve --stdio` starts the MCP server with the same tools (`probefn_session_start`, `probefn_page_find`,
`probefn_checkpoint_create`, `probefn_page_design_audit`, `probefn_baseline_compare`, `probefn_report_export`,
`probefn_run_flow` and the rest). Add it to an MCP client:

```json
{
  "mcpServers": {
    "probefn": { "command": "npx", "args": ["-y", "@probefn/cli", "mcp", "serve", "--stdio"] }
  }
}
```

The event tools (`probefn_page_get_console`, `probefn_page_get_network`, `probefn_page_get_page_errors`) take
`{ sessionId, limit?, cursor? }` and return one page of events with a cursor for the next.

## Configure

A `probefn.config.ts` (or `.js`) in the project describes the app and where evidence is kept:

```ts
export default {
  schemaVersion: '1.0',
  projectName: 'local-app',
  artifactRoot: '.artifacts',
  baselineRoot: '.artifacts/baselines',
  defaultBrowser: 'chromium',
  defaultMode: 'mixed',
  devServers: {
    web: {
      mode: 'spawn',
      name: 'web',
      command: 'npm run dev -- --port 4173',
      cwd: '.',
      url: 'http://127.0.0.1:4173',
      readyPattern: 'Local:',
      timeoutMs: 120000,
      envAllowlist: [],
    },
  },
};
```

`storageCaps.maxArtifactBytes`, `maxEventsPerSink` and `maxAccountingDatabaseBytes` limit what a run may store; later
limits can tighten them but not raise them. A failed cap returns `E_STORAGE_CAP_EXCEEDED` and commits no partial
checkpoint.

## Requirements and notes

- Node.js 22.13.0 or newer: the artifact store uses the built-in `node:sqlite`, which Node 22 reports as experimental on
  stderr.
- Zod 4.6.6 or newer is installed with the package; config files that import Zod helpers must use Zod 4.
- `run flow` keeps one live browser page through its steps and finalizes a Playwright trace under the run folder.

## Docs

- [Getting started](https://github.com/21nCo/superfunctions/blob/dev/probefn/docs/getting-started.md)
- [Agent consumption](https://github.com/21nCo/superfunctions/blob/dev/probefn/docs/agent-consumption.md)
- [Artifacts](https://github.com/21nCo/superfunctions/blob/dev/probefn/docs/artifacts.md)
- [Visual baselines](https://github.com/21nCo/superfunctions/blob/dev/probefn/docs/baselines.md)
- [macOS app flows](https://github.com/21nCo/superfunctions/blob/dev/probefn/docs/macos-flows.md)

## Packages

`@probefn/cli` is the one published ProbeFn package: the CLI and the MCP server. The runtime workspaces it is built from
(`@probefn/contracts`, `core`, `storage`, `browser-runner`, `dev-server`, `analyzers`, `session-reporter`,
`visual-baselines`, `mcp-server` and `cli-app`) are private and bundled into it, so they are not on npm.
