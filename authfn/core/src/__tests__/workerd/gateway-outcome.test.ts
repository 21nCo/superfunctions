import { afterEach, expect, inject, it, vi } from 'vitest';
import type { AuthFnGatewayOutcome } from '../../core/gateway-protected-routes.js';
import { createHarness } from '../gateway-harness.js';

afterEach(() => { vi.unstubAllGlobals(); });

function gateway(baseUrl = inject('slowBackend')) {
  const outcomes: AuthFnGatewayOutcome[] = [];
  const { send } = createHarness(undefined, {
    protectedRoutes: {
      backends: { work: { baseUrl } },
      routes: [{ path: '/work/**', backend: 'work' }],
      admit: () => ({ admitted: true, onOutcome: (outcome) => { outcomes.push(outcome); } })
    }
  });
  return { outcomes, send };
}

it.each([undefined, null, 'client gone', Object.assign(new Error(), { name: 'ResponseAborted' }), { message: 'left' }])('tells a client that left from an answer, with the abort reason %s', async (reason) => {
  const { outcomes, send } = gateway();
  const client = new AbortController();
  const left = send('/work/1', [], { signal: client.signal });
  setTimeout(() => client.abort(reason), 200);
  await left;
  expect(await (await send('/work/1', [])).text()).toBe('late');
  expect(outcomes).toEqual([{ type: 'abandoned' }, { type: 'answered', status: 200 }]);
});

it('tells a call that failed by itself in the instant in which the client left', async () => {
  const { outcomes, send } = gateway('http://127.0.0.1:1');
  const client = new AbortController();
  const call = fetch;
  // The runtime's own error, delivered together with the abort.
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    try {
      return await call(url, init);
    } catch (error) {
      client.abort(error);
      throw error;
    }
  });
  await send('/work/1', [], { signal: client.signal });
  expect(client.signal.aborted).toBe(true);
  expect(outcomes).toEqual([{ type: 'failed' }]);
});

it('tells which client left when two requests share one call', async () => {
  const { outcomes, send } = gateway();
  const client = new AbortController();
  const call = fetch;
  let shared: Promise<Response> | undefined;
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => shared ??= call(url, init));
  const both = [send('/work/1', [], { signal: client.signal }), send('/work/1', [])];
  setTimeout(() => client.abort(), 200);
  expect((await Promise.all(both)).map(({ status }) => status)).toEqual([502, 502]);
  expect(outcomes.map(({ type }) => type).sort()).toEqual(['abandoned', 'failed']);
});
