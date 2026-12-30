import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';

export async function initCommand(options: { directory: string }) {
  const { directory } = options;

  console.log(`🚀 Initializing PlugFn project in ${directory}...\n`);

  // Create directories
  const dirs = [
    'src',
    'src/providers',
    'src/workflows',
    'types',
  ];

  for (const dir of dirs) {
    const path = join(directory, dir);
    if (!existsSync(path)) {
      mkdirSync(path, { recursive: true });
      console.log(`✓ Created ${dir}/`);
    }
  }

  // Create config file
  const configPath = join(directory, 'plugfn.config.ts');
  if (!existsSync(configPath)) {
    writeFileSync(
      configPath,
      `import { plugfn, type PlugFnConfig } from 'plugfn';

// Export the declaration for Superfunctions schema generation.
export const plugApp = plugfn();

// Call this from your server with its configured database and auth provider.
export function createPlug(options: Pick<PlugFnConfig, 'database' | 'auth'>) {
  return plugApp.createServer({
    ...options,
    baseUrl: process.env.BASE_URL || 'http://localhost:3000',
    encryptionKey: process.env.ENCRYPTION_KEY!,
    integrations: {
      // Configure your integrations here.
      // github: {
      //   clientId: process.env.GITHUB_CLIENT_ID!,
      //   clientSecret: process.env.GITHUB_CLIENT_SECRET!,
      //   scopes: ['repo', 'user']
      // }
    },
    cache: {
      enabled: true,
      ttl: 300000
    },
    rateLimit: {
      enabled: true,
      respectProviderLimits: true
    }
  });
}
`
    );
    console.log(`✓ Created plugfn.config.ts`);
  }

  // A config from before `createPlug` stays as it is, and the example cannot import from it.
  const hasCreatePlug = /^export (?:function|const) createPlug\b/m.test(readFileSync(configPath, 'utf8'));

  // Create .env.example
  const envPath = join(directory, '.env.example');
  if (!existsSync(envPath)) {
    writeFileSync(
      envPath,
      `# PlugFn Configuration
BASE_URL=http://localhost:3000
# Generate with: openssl rand -hex 32
ENCRYPTION_KEY=replace-with-a-32-byte-hex-key

# Provider Credentials
# GITHUB_CLIENT_ID=
# GITHUB_CLIENT_SECRET=
# SLACK_CLIENT_ID=
# SLACK_CLIENT_SECRET=
# STRIPE_API_KEY=
`
    );
    console.log(`✓ Created .env.example`);
  }

  // Create example file
  const examplePath = join(directory, 'src/example.ts');
  if (!hasCreatePlug) {
    console.log('- Skipped src/example.ts: plugfn.config.ts does not export the createPlug function it needs');
  } else if (!existsSync(examplePath)) {
    writeFileSync(
      examplePath,
      `import { createPlug } from '../plugfn.config.js';
import { githubProvider } from '@plugfn/providers';

export function createExample(options: Parameters<typeof createPlug>[0]) {
  const plug = createPlug(options);
  plug.providers.register(githubProvider);

  async function connectGitHub(userId: string) {
    return plug.connections.getAuthUrl({
      userId,
      provider: 'github',
      redirectUri: 'http://localhost:3000/api/plugfn/callback'
    });
  }

  async function createIssue(userId: string) {
    return plug.action('github', 'issues.create', {
      userId,
      params: {
        owner: 'myorg',
        repo: 'myrepo',
        title: 'Test issue from PlugFn'
      }
    });
  }

  plug.webhooks.on('github', 'issues.opened', async (event) => {
    console.log('New issue:', event.data.issue.title);
  });

  return { plug, connectGitHub, createIssue };
}
`
    );
    console.log(`✓ Created src/example.ts`);
  }

  console.log('\n✅ PlugFn project initialized!');
  console.log('\nNext steps:');
  console.log('  1. Copy .env.example to .env and add your credentials');
  console.log(
    hasCreatePlug
      ? '  2. Call createPlug() from plugfn.config.ts in your server with your database and auth'
      : '  2. Configure your database and auth in plugfn.config.ts'
  );
  console.log('  3. Register providers and start building!');
  console.log('\nDocumentation: https://docs.superfunctions.dev/plugfn');
}
