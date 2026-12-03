#!/usr/bin/env node

import { Command } from 'commander';
import { createRequire } from 'node:module';
import { initCommand } from './commands/init.js';
import { expectedCliMismatch } from './utils/expected-cli.js';
import { addProviderCommand } from './commands/add-provider.js';
import { testCommand } from './commands/test.js';
import {
  connectionsListCommand,
  doctorCommand,
  providersInspectCommand,
  providersListCommand,
  syncBackfillCommand,
  webhooksReplayCommand,
} from './commands/runtime.js';

const require = createRequire(import.meta.url);
const { name, version } = require('../package.json') as { name: string; version: string };

const mismatch = expectedCliMismatch({ name, version });
if (mismatch) {
  console.error(`plugfn: ${mismatch}`);
  process.exit(1);
}
const program = new Command();

program
  .name('plugfn')
  .description('CLI tool for PlugFn SDK')
  .version(version);

function runtimeCommand(parent: Command, name: string): Command {
  return parent.command(name)
    .option('--config <path>', 'Load a config file (default discovery: plugfn.config.json)')
    .option('--trust-config', 'Allow code execution from the file explicitly selected by --config');
}

// Init command
program
  .command('init')
  .description('Initialize a new PlugFn project')
  .option('-d, --directory <path>', 'Target directory', '.')
  .action(initCommand);

// Add provider command
program
  .command('add-provider')
  .description('Create a new provider from template')
  .option('-n, --name <name>', 'Provider name (required)')
  .option('-a, --auth <type>', 'Auth type (oauth2, api-key, jwt, basic)', 'api-key')
  .option('-o, --output <path>', 'Output directory', './src/providers')
  .action(addProviderCommand);

// Test command
runtimeCommand(program, 'test')
  .description('Test connections and actions')
  .option('-p, --provider <name>', 'Provider to test')
  .option('-u, --user-id <id>', 'User ID to resolve connections for')
  .option('-a, --action <name>', 'Action to test')
  .option('-c, --connection-id <id>', 'Connection ID to use')
  .option('--params-file <path>', 'JSON file with action params')
  .option('--webhook-fixture <path>', 'JSON file with webhook diagnostic fixture')
  .option('--json', 'Emit machine-readable JSON output')
  .option('--live', 'Run optional provider live health check')
  .action((options) => testCommand(options));

const providers = program.command('providers').description('Inspect registered providers');
runtimeCommand(providers, 'list')
  .description('List providers registered by the PlugFn runtime')
  .option('--json', 'Emit machine-readable JSON output')
  .action((options) => providersListCommand(options));
runtimeCommand(providers, 'inspect')
  .description('Inspect a registered provider')
  .argument('<provider>', 'Provider id')
  .option('--json', 'Emit machine-readable JSON output')
  .action((provider, options) => providersInspectCommand(provider, options));

const connections = program.command('connections').description('Inspect PlugFn connections');
runtimeCommand(connections, 'list')
  .description('List connections for a user')
  .option('-p, --provider <name>', 'Provider to filter by')
  .requiredOption('-u, --user-id <id>', 'User ID')
  .option('--json', 'Emit machine-readable JSON output')
  .action((options) => connectionsListCommand(options));

const sync = program.command('sync').description('Run PlugFn sync jobs');
runtimeCommand(sync, 'backfill')
  .description('Start a full backfill sync job')
  .requiredOption('-p, --provider <name>', 'Provider id')
  .requiredOption('-c, --connection <id>', 'Connection id')
  .requiredOption('-r, --resource <name>', 'Resource name')
  .option('-u, --user-id <id>', 'Actor user ID')
  .option('--json', 'Emit machine-readable JSON output')
  .action((options) => syncBackfillCommand(options));

const webhooks = program.command('webhooks').description('Inspect and replay PlugFn webhooks');
runtimeCommand(webhooks, 'replay')
  .description('Inspect a persisted webhook receipt and deliveries')
  .requiredOption('--receipt <id>', 'Webhook receipt id')
  .option('--json', 'Emit machine-readable JSON output')
  .action((options) => webhooksReplayCommand(options));

runtimeCommand(program, 'doctor')
  .description('Validate PlugFn runtime wiring')
  .option('--json', 'Emit machine-readable JSON output')
  .action((options) => doctorCommand(options));

try {
  await program.parseAsync(process.argv);
} catch (error) {
  program.error(error instanceof Error ? error.message : String(error));
}
