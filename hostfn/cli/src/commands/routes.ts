import { readFile } from 'node:fs/promises';
import type { RouteSyncResult, RouteSyncSummary } from '@hostfn/cloudflare';
import type { Command } from 'commander';
import { z } from 'zod';

const routeConfig = z.object({
  zone: z.string().trim().min(1).optional(),
  routes: z.array(z.object({
    pattern: z.string().trim().min(1),
    script: z.string().trim().min(1),
  })),
});

interface SyncOptions {
  config: string;
  zone?: string;
  tokenEnv: string;
  dryRun?: boolean;
  json?: boolean;
}

async function sync(options: SyncOptions): Promise<void> {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(options.tokenEnv)) {
    throw new Error('--token-env must name an environment variable');
  }
  const token = process.env[options.tokenEnv];
  if (!token?.trim()) throw new Error(`Set ${options.tokenEnv} before syncing routes`);

  const raw = await readFile(options.config, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Route config must contain valid JSON');
  }

  const result = routeConfig.safeParse(parsed);
  if (!result.success) {
    const errors = result.error.issues.map(issue => `  - ${issue.path.join('.') || 'config'}: ${issue.message}`).join('\n');
    throw new Error(`Invalid route config:\n${errors}`);
  }
  const config = result.data;
  const zoneName = (options.zone ?? config.zone)?.trim();
  if (!zoneName) throw new Error('Set zone in the config or pass --zone');

  const { syncZoneRoutes } = await import('@hostfn/cloudflare');
  const applied: RouteSyncResult[] = [];
  let summary: RouteSyncSummary;
  try {
    summary = await syncZoneRoutes({
      zoneName,
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID || undefined,
      token,
      routes: config.routes,
      dryRun: options.dryRun,
      log: result => {
        if (!options.dryRun && result.outcome !== 'ok') applied.push(result);
      },
    });
  } catch (error) {
    for (const { outcome, pattern, script } of applied) {
      console.error(`${outcome} ${pattern} -> ${script} (applied before failure)`);
    }
    throw error;
  }
  if (options.json) {
    console.log(JSON.stringify(summary));
    return;
  }
  const prefix = summary.dryRun ? 'Dry run: ' : '';
  for (const { outcome, pattern, script } of summary.routes) {
    console.log(`${prefix}${outcome} ${pattern} -> ${script}`);
  }
  console.log(`${prefix}${summary.created} created, ${summary.ok} ok, ${summary.updated} updated`);
}

export function registerRoutesCommand(program: Command): void {
  program
    .command('routes')
    .description('Manage Cloudflare Workers routes')
    .command('sync')
    .description('Reconcile the configured routes in one Cloudflare zone')
    .requiredOption('--config <file>', 'JSON route config')
    .option('--zone <name>', 'Override the zone in the config')
    .option('--token-env <name>', 'Environment variable holding the API token', 'CLOUDFLARE_API_TOKEN')
    .option('--dry-run', 'Show the proposed changes without writing')
    .option('--json', 'Print the summary as JSON')
    .action(async (options: SyncOptions) => {
      try {
        await sync(options);
      } catch (error) {
        console.error(error instanceof Error ? error.message : 'Route sync failed');
        process.exitCode = 1;
      }
    });
}
