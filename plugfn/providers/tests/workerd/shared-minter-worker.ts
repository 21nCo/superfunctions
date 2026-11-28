// The Worker the workerd lane sends real HTTP invocations to (`SELF.fetch`): one
// GitHub App minter at module scope, shared by every request, as in production.
import { createGitHubAppMinter, type GitHubAppMinter } from '../../src/github-app/index.js';
import { generateTestAppKeys, NOW_MS } from '../github-app/helpers.js';

let minter: GitHubAppMinter | undefined;
let posts = 0;
/** Moves the minter's hold clock forward, so a test need not wait out the POST deadline. */
let offsetMs = 0;
let dispatched: () => void = () => undefined;

const REQUEST = {
  installation: 42,
  scope: { repositories: ['app'], permissions: { contents: 'read' } },
  ttl: 3600,
  idempotencyKey: 'test-operation-cross-request',
} as const;

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/setup') {
      const keys = await generateTestAppKeys();
      posts = 0;
      offsetMs = 0;
      minter = createGitHubAppMinter({
        appId: 12345,
        privateKey: keys.pkcs8Pem,
        now: () => NOW_MS,
        monotonicNow: () => performance.now() + offsetMs,
        // GitHub never answers the POST before the first request ends.
        fetch: (async (_input: unknown, init?: RequestInit) => {
          if (init?.method === 'POST') {
            posts += 1;
            dispatched();
            return new Promise<never>(() => undefined);
          }
          return new Response(null, { status: 204 });
        }) as typeof fetch,
      });
      return new Response('ready');
    }
    if (url.pathname === '/advance') {
      offsetMs += Number(url.searchParams.get('ms'));
      return new Response(String(posts));
    }
    if (url.pathname === '/mint') {
      const pending = minter!.mint(REQUEST);
      if (url.searchParams.get('wait') === 'dispatch') {
        // Answers once the POST is sent, before any headers: this request then ends.
        await new Promise<void>((resolve) => (dispatched = resolve));
        pending.catch(() => undefined);
        return new Response('dispatched');
      }
      return pending.then(
        () => new Response('minted'),
        (error: { code?: string }) => new Response(String(error.code), { status: 502 }),
      );
    }
    return new Response('not found', { status: 404 });
  },
};
