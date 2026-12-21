import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { postgresMarkerFixture } from '../../../test/helpers/postgres-marker-fixture.mjs';
import { generateSchemas } from '../../commands/generate-schema.js';
import { generateMigrations } from '../../commands/generate.js';
import { showStatus } from '../../commands/status.js';
import { autoDiscoverLibraryFiles, toRelativePaths } from '../../utils/auto-discover.js';
import { discoverSuperfunctionsPackages, getSuperfunctionsRegistry } from '../../utils/discover-packages.js';

// Keep the filesystem discovery and CLI code real. Only the database connection
// and the consumer's schema package import from the CLI module are substituted.
vi.mock('@superfunctions/golden-profile', () => import('./fixtures/library/index.mjs'));
vi.mock('../../utils/adapter-helper.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../utils/adapter-helper.js')>(),
  createAdapterFromConfig: vi.fn(async () => ({
    dialect: 'postgres',
    rawConnection: { query: postgresMarkerFixture({ relation: { oid: null } }) },
    adapter: {
      initialize: async () => {},
      getSchemaVersion: async () => 0,
      isHealthy: async () => ({ healthy: true }),
    },
    close: async () => {},
  })),
}));

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const cases = [
  { name: 'account-settings', adapter: 'drizzle', config: 'superfunctions.config.mjs' },
  { name: 'prisma', adapter: 'prisma', config: 'superfunctions.config.json' },
  { name: 'kysely', adapter: 'kysely', config: 'superfunctions.config.json' },
  { name: 'auto-discover', adapter: 'drizzle', config: 'superfunctions.config.json' },
  { name: 'monorepo apps/web', adapter: 'drizzle', config: 'superfunctions.config.json', workspace: 'apps/web' },
  { name: 'monorepo apps/worker', adapter: 'kysely', config: 'superfunctions.config.json', workspace: 'apps/worker' },
] as const;

describe.each(cases)('$name', (fixture) => {
  let root: string;
  let cwd: string;
  let previousCwd: string;
  let previousExitCode: typeof process.exitCode;
  let output: string[];

  beforeEach(async () => {
    previousCwd = process.cwd();
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'sf-cli-golden-'));
    const workspace = 'workspace' in fixture ? fixture.workspace : '';
    cwd = path.join(root, workspace);
    await fs.cp(path.join(fixtures, workspace ? 'monorepo' : fixture.name), root, { recursive: true });
    await fs.cp(path.join(fixtures, 'library'), path.join(root, 'node_modules/@superfunctions/golden-profile'), { recursive: true });
    await fs.cp(path.join(fixtures, 'golden-profile.config.ts'), path.join(cwd, 'golden-profile.config.ts'));

    process.chdir(cwd);
    output = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => output.push(format(...args)));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(previousCwd);
    process.exitCode = previousExitCode;
    await fs.rm(root, { recursive: true, force: true });
  });

  function transcript() {
    expect(console.error).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    return output.join('\n').replaceAll(root, '.');
  }

  it('discovers installed packages, the registry, and library files', async () => {
    const registry = getSuperfunctionsRegistry(cwd);
    expect(registry).toMatchSnapshot('registry');
    expect(discoverSuperfunctionsPackages(cwd)).toMatchSnapshot('packages');
    const files = await autoDiscoverLibraryFiles(cwd, registry, true);
    expect(files.every((file) => path.isAbsolute(file))).toBe(true);
    expect(toRelativePaths(files, root)).toMatchSnapshot('library files');
  });

  it('generates the ORM schema in a disposable directory', async () => {
    // The schema command has no dry-run flag. Capture both stdout and the files
    // it writes to the temporary project.
    await generateSchemas({ config: fixture.config, adapter: fixture.adapter, output: './generated', force: false });
    const generated = path.join(cwd, 'generated');
    const files = await fs.readdir(generated);
    expect(files).toHaveLength(1);
    expect(transcript()).toMatchSnapshot('schema output');
    const content = await fs.readFile(path.join(generated, files[0]), 'utf8');
    // Quote each line so the snapshot can preserve generated trailing spaces.
    expect({ [files[0]]: content.split('\n') }).toMatchSnapshot('schema file');
  });

  it('prints the migration without writing it in dry-run mode', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));
    await generateMigrations(fixture.config, undefined, true);
    expect(transcript()).toMatchSnapshot('migration dry run');
    await expect(fs.stat(path.join(cwd, 'migrations'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports schema status', async () => {
    await showStatus(fixture.config);
    expect(transcript()).toMatchSnapshot('status');
  });
});
