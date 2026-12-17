import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerRoutesCommand } from '../commands/routes.js';

const token = 'test-cloudflare-api-token';
const route = { pattern: 'example.test/docs/*', script: 'docs' };
const configZone = 'config.example.test';
let folder: string;
let config: string;
let exitCode: typeof process.exitCode;

function run(...options: string[]) {
  const program = new Command().exitOverride();
  registerRoutesCommand(program);
  return program.parseAsync(['routes', 'sync', '--config', config, ...options], { from: 'user' });
}

function apiResult(result: unknown) {
  return new Response(JSON.stringify({ success: true, result }));
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'hostfn-routes-test-'));
  config = join(folder, 'routes.json');
  exitCode = process.exitCode;
  await writeFile(config, JSON.stringify({ zone: configZone, routes: [route] }));
  vi.stubEnv('CLOUDFLARE_API_TOKEN', token);
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', '');
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
});

afterEach(async () => {
  process.exitCode = exitCode;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(folder, { recursive: true, force: true });
});

describe('hostfn routes sync', () => {
  it.each([true, false])('reports a JSON summary with dryRun=%s using the overrides', async dryRun => {
    vi.stubEnv('TEST_ROUTES_TOKEN', 'test-override-api-token');
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetch = vi.fn()
      .mockResolvedValueOnce(apiResult([{ id: 'test-zone', name: 'example.test' }]))
      .mockResolvedValueOnce(apiResult([]))
      .mockResolvedValueOnce(apiResult({ id: 'test-route', ...route }));
    vi.stubGlobal('fetch', fetch);

    await run('--zone', 'example.test', '--token-env', 'TEST_ROUTES_TOKEN', '--json', ...(dryRun ? ['--dry-run'] : []));

    expect(fetch).toHaveBeenCalledTimes(dryRun ? 2 : 3);
    if (!dryRun) {
      expect(fetch).toHaveBeenNthCalledWith(3, expect.stringContaining('/zones/test-zone/workers/routes'), expect.objectContaining({
        method: 'POST', body: JSON.stringify(route),
      }));
    }
    const [url, options] = fetch.mock.calls[0];
    expect(new URL(url).searchParams.get('name')).toBe('example.test');
    expect(options.headers.authorization).toBe('Bearer test-override-api-token');
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout.mock.calls[0][0])).toMatchObject({
      dryRun, created: 1, ok: 0, updated: 0, routes: [{ ...route, outcome: 'created' }],
    });
  });

  it('sets exit code 1 and writes API errors to stderr', async () => {
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      success: false,
      errors: [{ message: `invalid ${token}` }],
    }), { status: 403 })));

    await run('--json');

    expect(process.exitCode).toBe(1);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith('Cloudflare API request failed (HTTP 403): invalid [redacted]');
  });

  it('reports routes applied before a partial failure to stderr', async () => {
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const second = { ...route, pattern: 'example.test/second/*' };
    await writeFile(config, JSON.stringify({ zone: configZone, routes: [route, second] }));
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(apiResult([{ id: 'test-zone', name: configZone }]))
      .mockResolvedValueOnce(apiResult([]))
      .mockResolvedValueOnce(apiResult({ id: 'test-route', ...route }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: false, errors: [{ message: 'second route failed' }],
      }), { status: 400 })));

    await run('--json');

    expect(process.exitCode).toBe(1);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls.flat()).toEqual([
      'created example.test/docs/* -> docs (applied before failure)',
      'Cloudflare API request failed (HTTP 400): second route failed',
    ]);
  });

  it('does not fall back to the default token when the named variable is unset', async () => {
    vi.stubEnv('TEST_ROUTES_TOKEN', '');
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    await run('--token-env', 'TEST_ROUTES_TOKEN');

    expect(fetch).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledWith('Set TEST_ROUTES_TOKEN before syncing routes');
  });

  it.each(['', ' '])('rejects an explicitly blank account ID (%j)', async accountId => {
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', accountId);
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    await run('--json');

    expect(fetch).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledWith('A Cloudflare account ID must not be blank');
  });
});
