import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudflareApiError, syncZoneRoutes } from '../src/index.js';

const token = 'test-cloudflare-api-token';
const zoneId = 'test-zone';
const routePath = `/zones/${zoneId}/workers/routes`;
const route = { pattern: 'example.test/docs/*', script: 'docs' };
const options = { zoneId, routes: [route], token };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('syncZoneRoutes', () => {
  it.each([
    {
      // services/frontend/scripts/frontend-config.mjs at nucleum #728
      fixture: 'nucleum #728',
      routes: ['nucleum', 'memotron', 'pointron'].map(product => ({
        pattern: `${product}.21n.dev/*`, script: `nucleus-web-${product}-dev`,
      })),
    },
    {
      // routesFor('dev', ...) from scripts/cloudflare-docs/config.mjs
      fixture: 'superfunctions docs',
      routes: ['hostfn', 'billfn', 'iconfn'].map(product => ({
        pattern: `${product}.21n.site/docs*`, script: `superfunctions-${product}-docs-dev`,
      })),
    },
  ])('replays the create, no-op and update decisions of $fixture', async ({ routes }) => {
    const [created, matched, updated] = routes;
    const transport = vi.fn()
      .mockResolvedValueOnce([
        { id: 'matching', ...matched },
        { id: 'repoint', ...updated, script: 'retired-worker' },
      ])
      .mockResolvedValueOnce({ id: 'added', ...created })
      .mockResolvedValueOnce({ id: 'repoint', ...updated });
    const log = vi.fn();

    const result = await syncZoneRoutes({ ...options, routes, cloudflare: transport, log });
    expect(transport.mock.calls).toEqual([
      [routePath, token, { method: 'GET' }],
      [routePath, token, { method: 'POST', body: created }],
      [`${routePath}/repoint`, token, { method: 'PUT', body: updated }],
    ]);
    expect(result).toMatchObject({ zoneId, dryRun: false, created: 1, ok: 1, updated: 1 });
    expect(result.routes.map(item => item.outcome)).toEqual(['created', 'ok', 'updated']);
    expect(log.mock.calls.flat()).toEqual(result.routes);
  });

  it('normalizes the zone name and scopes lookup to the requested account', async () => {
    const accountId = 'test-account';
    const name = 'example.test';
    const cloudflare = vi.fn()
      .mockResolvedValueOnce([
        { id: 'other-zone', name, account: { id: 'other-account' } },
        { id: zoneId, name, account: { id: accountId } },
      ])
      .mockResolvedValueOnce([]);

    await syncZoneRoutes({ zoneName: name.toUpperCase(), accountId: ` ${accountId} `, routes: [], token, cloudflare });
    const [zoneQuery, firstToken, request] = cloudflare.mock.calls[0];
    expect(firstToken).toBe(token);
    expect(request).toEqual({ method: 'GET' });
    const query = new URLSearchParams(zoneQuery.split('?')[1]);
    expect(query.get('account.id')).toBe(accountId);
    expect(query.get('name')).toBe(name);
    expect(cloudflare).toHaveBeenNthCalledWith(2, routePath, token, { method: 'GET' });
  });

  it('rejects a blank explicit account scope before making any request', async () => {
    const cloudflare = vi.fn();
    await expect(syncZoneRoutes({ token, zoneName: 'example.test', accountId: ' ', routes: [], cloudflare }))
      .rejects.toThrow('A Cloudflare account ID must not be blank');
    expect(cloudflare).not.toHaveBeenCalled();
  });

  it.each([
    { zones: [], message: 'not found' },
    { zones: [{ id: 'first', name: 'example.test' }, { id: 'second', name: 'example.test' }], message: 'ambiguous' },
  ])('stops before listing routes when the zone is $message', async ({ zones, message }) => {
    const cloudflare = vi.fn().mockResolvedValue(zones);
    await expect(syncZoneRoutes({ zoneName: 'example.test', token, routes: [route], cloudflare })).rejects.toThrow(message);
    expect(cloudflare).toHaveBeenCalledTimes(1);
  });

  it('plans creates and updates without writing on a dry run', async () => {
    const changed = { pattern: 'example.test/api/*', script: 'api' };
    const cloudflare = vi.fn().mockResolvedValue([{ ...changed, id: 'existing', script: null }]);
    const result = await syncZoneRoutes({ ...options, routes: [route, changed], dryRun: true, cloudflare });
    expect(result).toMatchObject({ created: 1, updated: 1, ok: 0, dryRun: true });
    expect(cloudflare.mock.calls).toEqual([[routePath, token, { method: 'GET' }]]);
  });

  it('keeps distinct legacy routes when both spellings match exactly', async () => {
    const routes = [route, { pattern: 'Example.test/docs/*', script: 'legacy-docs' }];
    const cloudflare = vi.fn().mockResolvedValue(routes.map(item => ({ ...item, id: item.script })));
    await expect(syncZoneRoutes({ ...options, routes, cloudflare })).resolves.toMatchObject({
      ok: 2, created: 0, updated: 0,
    });
    expect(cloudflare.mock.calls).toEqual([[routePath, token, { method: 'GET' }]]);
  });

  it('rejects multiple spellings for a new pattern before writing', async () => {
    const routes = [route, { ...route, pattern: 'Example.test/docs/*' }];
    const cloudflare = vi.fn().mockResolvedValue([]);
    await expect(syncZoneRoutes({ ...options, routes, cloudflare })).rejects.toThrow('only in hostname case');
    expect(cloudflare.mock.calls).toEqual([[routePath, token, { method: 'GET' }]]);
  });

  it.each([
    { pattern: 'https://EXAMPLE.test/Docs/*', conflicts: true },
    { pattern: 'https://EXAMPLE.test/docs/*', conflicts: false },
  ])('preserves path case and checks for hostname case conflicts in $pattern', async ({ pattern, conflicts }) => {
    const cloudflare = vi.fn().mockResolvedValue([{ id: 'test-route', pattern: 'https://example.test/Docs/*', script: 'docs' }]);
    const result = syncZoneRoutes({ ...options, routes: [route, { pattern, script: 'other' }], dryRun: !conflicts, cloudflare });
    if (conflicts) {
      await expect(result).rejects.toThrow('only in hostname case');
    } else {
      await expect(result).resolves.toMatchObject({ created: 2, dryRun: true });
    }
    expect(cloudflare.mock.calls).toEqual([[routePath, token, { method: 'GET' }]]);
  });

  it('stops after a failed list request and redacts transport errors', async () => {
    const cloudflare = vi.fn().mockRejectedValue(new Error(`unavailable for ${token}`));
    await expect(syncZoneRoutes({ ...options, cloudflare })).rejects.toMatchObject({
      name: 'CloudflareApiError',
      message: 'Cloudflare API request failed: unavailable for [redacted]',
    });
    expect(cloudflare).toHaveBeenCalledTimes(1);
  });

  it('preserves status and redacted details from a transport API error', async () => {
    const cloudflare = vi.fn().mockRejectedValue(new CloudflareApiError(
      `Request throttled for ${token}`,
      429,
      [{ code: 10000, message: `Rate limit for ${token}` }],
    ));
    await expect(syncZoneRoutes({ ...options, cloudflare })).rejects.toMatchObject({
      message: 'Request throttled for [redacted]',
      status: 429,
      errors: [{ code: 10000, message: 'Rate limit for [redacted]' }],
    });
  });

  it('resumes a partial sync by reading the current routes again', async () => {
    const other = { pattern: 'example.test/other/*', script: 'other' };
    const saved = { id: 'created', ...route };
    const cloudflare = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(saved)
      .mockRejectedValueOnce(new Error('interrupted'))
      .mockResolvedValueOnce([saved])
      .mockResolvedValueOnce({ id: 'other', ...other });
    const input = { ...options, routes: [route, other], cloudflare };

    await expect(syncZoneRoutes(input)).rejects.toBeInstanceOf(CloudflareApiError);
    await expect(syncZoneRoutes(input)).resolves.toMatchObject({ created: 1, ok: 1, updated: 0 });
    expect(cloudflare.mock.calls.slice(3)).toEqual([
      [routePath, token, { method: 'GET' }],
      [routePath, token, { method: 'POST', body: other }],
    ]);
  });

  it.each([200, 403])('surfaces a redacted API error on HTTP %s', async status => {
    const transport = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      success: status !== 200,
      errors: [{ code: 10000, message: `invalid token ${token}` }],
      result: [],
    }), { status }));
    vi.stubGlobal('fetch', transport);
    const promise = syncZoneRoutes({ ...options, token: ` ${token}\t` });
    await expect(promise).rejects.toBeInstanceOf(CloudflareApiError);
    await expect(promise).rejects.toMatchObject({
      status,
      errors: [{ code: 10000, message: 'invalid token [redacted]' }],
      message: expect.not.stringContaining(token),
    });
    expect(transport.mock.calls[0][1].headers.authorization).toBe(`Bearer ${token}`);
  });
});
