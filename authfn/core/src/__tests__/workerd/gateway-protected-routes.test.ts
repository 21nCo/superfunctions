/// <reference types="@cloudflare/vitest-pool-workers" />
import { fetchMock } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createAuthFnCanonicalGateway, createInMemoryAuthFnPlacementDirectory } from '../../core/gateway-routing.js';

// The Node tests in @authfn/multi-region cover the rules; this shows the same code runs on Workers.
const BACKEND = 'http://notes.test';

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => fetchMock.deactivate());

function send(path: string, init?: RequestInit): Promise<Response> {
  const unused = () => { throw new Error('not a protected route'); };
  return createAuthFnCanonicalGateway({
    publicAuthority: 'https://account.example.com',
    placementDirectory: createInMemoryAuthFnPlacementDirectory(),
    keyring: { active: { keyId: 'routing-test', secret: 'test-routing-secret-with-enough-entropy' } },
    resolveIdentity: unused,
    selectInitialRegion: unused,
    resolveCell: unused,
    dispatch: unused,
    protectedRoutes: {
      backends: { notes: { baseUrl: BACKEND } },
      routes: [{ path: '/notes/*', backend: 'notes' }],
      admit: () => ({ admitted: true })
    }
  }).handle(new Request(`https://account.example.com${path}`, init));
}

it('forwards a request and passes a redirect through on workerd', async () => {
  fetchMock.get(BACKEND).intercept({ method: 'POST', path: '/notes/1?x=1', body: 'text' }).reply(200, 'stored');
  fetchMock.get(BACKEND).intercept({ path: '/notes/2' }).reply(302, '', { headers: { location: '/notes/3' } });
  expect(await (await send('/notes/1?x=1', { method: 'POST', body: 'text' })).text()).toBe('stored');
  const moved = await send('/notes/2');
  expect([moved.status, moved.headers.get('location')]).toEqual([302, '/notes/3']);
});

it('answers a failed backend with the typed error on workerd', async () => {
  fetchMock.get(BACKEND).intercept({ path: '/notes/1' }).replyWithError(new Error('internal text'));
  const response = await send('/notes/1');
  expect(response.status).toBe(502);
  const text = await response.text();
  expect(text).toContain('AUTHFN_BACKEND_UNAVAILABLE');
  expect(text).not.toContain('internal text');
});
