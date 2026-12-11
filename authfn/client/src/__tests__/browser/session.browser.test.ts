import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { authFnPasswordPlugin } from '@authfn/password';
import { createTestServer } from '../test-server.js';
import { memoryAdapter } from '../../../../../packages/db/src/testing/index.js';
import type {
  AuthFnRestorableSession,
  AuthFnRestorableSessionOptions,
  AuthFnRestorableSessionState,
  AuthFnSessionEnvelope,
  AuthFnSessionHintStore
} from '../../index.js';

/**
 * Chromium contract test of the restorable session: pages of one browser
 * context share the origin's cookies, IndexedDB and BroadcastChannel; the
 * app and a real AuthFn server (password sign-in) are served on
 * https://app.example.com through request interception, which can hold a
 * computed /auth/session answer back or fail the request as if offline.
 */

const APP = 'https://app.example.com';
const page = `<!doctype html><html><head><script src="/handoff-test.js"></script></head><body></body></html>`;

declare const authfnTest: {
  client: {
    signUpWithPassword(input: { email: string; password: string }): Promise<AuthFnSessionEnvelope>;
    signOut(): Promise<{ ok: boolean }>;
  };
  label(state: AuthFnRestorableSessionState): string;
  makeSession(authority?: string): AuthFnRestorableSession;
  makeSharedSessions(authority?: string): AuthFnRestorableSession[];
  session(): AuthFnRestorableSession;
  createRestorableSession(options: AuthFnRestorableSessionOptions): AuthFnRestorableSession;
  sessionStates: string[];
  sessionStore(): AuthFnSessionHintStore;
};

const AUTHORITY = `${APP}/auth`;
/** A second authority label: the host's regional resolution moved a tab there. */
const US_AUTHORITY = `${APP}/auth-us`;

let browser: Browser;
let bundle: string;

beforeAll(async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./entry.ts', import.meta.url))],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    write: false
  });
  bundle = result.outputFiles[0]!.text;
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
});

describe('createRestorableSession in Chromium', () => {
  let context: BrowserContext;
  let offline: boolean;
  let held: { answered: () => void; release: Promise<void> } | null;
  let sessionRequests: number;

  beforeEach(async () => {
    const auth = createTestServer({
      database: memoryAdapter({ debug: false }),
      namespace: 'authfn',
      plugins: [authFnPasswordPlugin()]
    });
    offline = false;
    held = null;
    sessionRequests = 0;
    context = await browser.newContext();
    await context.route(/^https:\/\/app\.example\.com\//, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/handoff-test.js') {
        return route.fulfill({ contentType: 'text/javascript', body: bundle });
      }
      if (!url.pathname.startsWith('/auth/')) {
        return route.fulfill({ contentType: 'text/html', body: page });
      }
      if (url.pathname === '/auth/session') {
        sessionRequests += 1;
      }
      if (url.pathname === '/auth/session' && offline) {
        return route.abort('internetdisconnected');
      }
      const response = await auth.router.handle(new Request(url.href, {
        method: request.method(),
        headers: await request.allHeaders(),
        body: request.postDataBuffer() ?? undefined
      }));
      const body = Buffer.from(await response.arrayBuffer());
      if (url.pathname === '/auth/session' && held) {
        // The answer is computed now and delivered once the test releases it.
        const hold = held;
        held = null;
        hold.answered();
        await hold.release;
      }
      const headers: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        if (name !== 'set-cookie') {
          headers[name] = value;
        }
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length > 0) {
        headers['set-cookie'] = cookies.join('\n');
      }
      return route.fulfill({ status: response.status, headers, body });
    });
  });

  afterEach(async () => {
    await context.close();
  });

  async function openPage(): Promise<Page> {
    const tab = await context.newPage();
    await tab.goto(`${APP}/app`);
    return tab;
  }

  const signUp = (tab: Page, email: string) => tab.evaluate(async (address) => {
    const result = await authfnTest.client.signUpWithPassword({ email: address, password: 'test-restorable-browser-password' });
    if (!result.ok || !result.data.session) {
      throw new Error('sign-up failed');
    }
    await authfnTest.session().signedIn(result.data.session);
    return result.data.session.actorId;
  }, email);
  const start = (tab: Page) => tab.evaluate(async () => authfnTest.label(await authfnTest.makeSession().start()));
  const current = (tab: Page) => tab.evaluate(() => authfnTest.label(authfnTest.session().getState()));
  const states = (tab: Page) => tab.evaluate(() => [...authfnTest.sessionStates]);
  const stored = (tab: Page, authority = AUTHORITY) =>
    tab.evaluate(async (name) => JSON.stringify(await authfnTest.sessionStore().read(name)), authority);

  it('restores the hint after a reload, fences a delayed refresh and converges two tabs', async () => {
    const first = await openPage();
    expect(await start(first)).toBe('signed-out:authority');
    const ada = await signUp(first, 'ada@example.com');

    // Lifecycle: a reload restores the IndexedDB hint tentatively, then validates it.
    await first.reload();
    expect(await start(first)).toBe(`authenticated:${ada}`);
    expect(await states(first)).toEqual(['idle', 'restoring', `tentative:${ada}`, `authenticated:${ada}`]);

    const second = await openPage();
    expect(await start(second)).toBe(`authenticated:${ada}`);

    // The first tab's refresh is answered for ada, but the answer arrives only
    // after the second tab signed out and signed in as grace.
    let answered!: () => void;
    let release!: () => void;
    const answeredPromise = new Promise<void>((resolve) => {
      answered = resolve;
    });
    held = { answered, release: new Promise<void>((resolve) => { release = resolve; }) };
    const delayed = first.evaluate(async () => authfnTest.label(await authfnTest.session().refresh()));
    await answeredPromise;

    await second.evaluate(async () => {
      const signedOut = await authfnTest.client.signOut();
      if (!signedOut.ok) {
        throw new Error('sign-out failed');
      }
      await authfnTest.session().signedOut();
    });
    await expect.poll(() => current(first)).toBe('signed-out:storage');
    const grace = await signUp(second, 'grace@example.com');
    await expect.poll(() => current(first)).toBe(`authenticated:${grace}`);
    release();
    await delayed;
    await new Promise((resolve) => setTimeout(resolve, 200));

    const firstStates = await states(first);
    const afterSignOut = firstStates.slice(firstStates.indexOf('signed-out:storage'));
    expect(afterSignOut[0]).toBe('signed-out:storage');
    expect(afterSignOut).not.toContain(`authenticated:${ada}`);
    expect(await current(first)).toBe(`authenticated:${grace}`);
    expect(await current(second)).toBe(`authenticated:${grace}`);
    expect(JSON.parse(await stored(first))).toMatchObject({ hint: { actorId: grace } });

    // Offline is not a sign-out: the hint stays tentative and persisted.
    offline = true;
    expect(await first.evaluate(async () => authfnTest.label(await authfnTest.session().refresh())))
      .toBe(`unverified:transient:${grace}`);
    expect(JSON.parse(await stored(first))).toMatchObject({ hint: { actorId: grace } });
    offline = false;

    // Closing a tab tears nothing down for the others.
    await second.close();
    expect(await first.evaluate(async () => authfnTest.label(await authfnTest.session().refresh())))
      .toBe(`authenticated:${grace}`);
  });

  it('tells sessions sharing one store instance in a page about each other\'s writes', async () => {
    const tab = await openPage();
    const labels = await tab.evaluate(async () => {
      const [a, b] = authfnTest.makeSharedSessions();
      const until = async (done: () => boolean) => {
        for (let wait = 0; wait < 100 && !done(); wait += 1) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      await a!.start();
      await b!.start();
      const result = await authfnTest.client.signUpWithPassword({
        email: 'ada@example.com',
        password: 'test-restorable-browser-password'
      });
      if (!result.ok || !result.data.session) {
        throw new Error('sign-up failed');
      }
      await a!.signedIn(result.data.session);
      await until(() => b!.getState().status === 'authenticated');
      const signedIn = authfnTest.label(b!.getState());
      await authfnTest.client.signOut();
      await a!.signedOut();
      await until(() => b!.getState().status === 'signed-out');
      return [signedIn, authfnTest.label(b!.getState())];
    });
    expect(labels[0]).toMatch(/^authenticated:/);
    expect(labels[1]).toBe('signed-out:storage');
  });

  it('keeps tabs on different authorities from overwriting or signing out one another', async () => {
    const first = await openPage();
    expect(await start(first)).toBe('signed-out:authority');
    const ada = await signUp(first, 'ada@example.com');
    const second = await openPage();
    expect(await start(second)).toBe(`authenticated:${ada}`);

    // The host moves the second tab to another authority; both keep answering for ada.
    expect(await second.evaluate(async (authority) =>
      authfnTest.label(await authfnTest.session().setAuthority(authority)), US_AUTHORITY)).toBe(`authenticated:${ada}`);
    const requests = sessionRequests;
    await new Promise((resolve) => setTimeout(resolve, 500));
    // No tab revalidates because of the other's write: the records are per authority.
    expect(sessionRequests).toBe(requests);
    expect(JSON.parse(await stored(first, US_AUTHORITY))).toMatchObject({ hint: { actorId: ada, authority: US_AUTHORITY } });
    expect(JSON.parse(await stored(first))).toMatchObject({ hint: { actorId: ada, authority: AUTHORITY } });

    // A sign-out the first tab records for its authority does not sign out the moved tab.
    await first.evaluate(async () => {
      await authfnTest.session().signedOut();
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await current(first)).toBe('signed-out:sign-out');
    expect(await current(second)).toBe(`authenticated:${ada}`);
    expect(JSON.parse(await stored(second))).toMatchObject({ hint: null });
    expect(JSON.parse(await stored(second, US_AUTHORITY))).toMatchObject({ hint: { actorId: ada } });
    expect(sessionRequests).toBe(requests);

    // A reload on the moved authority restores its own hint.
    await second.reload();
    expect(await second.evaluate(async (authority) =>
      authfnTest.label(await authfnTest.makeSession(authority).start()), US_AUTHORITY)).toBe(`authenticated:${ada}`);
    expect(await states(second)).toEqual(['idle', 'restoring', `tentative:${ada}`, `authenticated:${ada}`]);
  });

  it('settles a superseded start() whose adapter stops the abort event in the capture phase and never answers', async () => {
    const tab = await openPage();
    const outcome = await tab.evaluate(async (us) => {
      const session = authfnTest.createRestorableSession({
        authority: `${location.origin}/auth`,
        store: authfnTest.sessionStore(),
        fetchSession: async ({ authority, signal }) => {
          if (authority === us) {
            return { ok: true, data: { session: null, token: null }, requestId: 'test-request' };
          }
          // A capture listener runs before every listener added without capture, and stops the event.
          signal.addEventListener('abort', (event) => event.stopImmediatePropagation(), { capture: true });
          return new Promise(() => undefined);
        }
      });
      const started = session.start().then(() => 'settled');
      await new Promise((resolve) => setTimeout(resolve, 50));
      await session.setAuthority(us);
      const result = await Promise.race([started, new Promise((resolve) => setTimeout(() => resolve('pending'), 2_000))]);
      return [result, authfnTest.label(session.getState())];
    }, US_AUTHORITY);
    expect(outcome).toEqual(['settled', 'signed-out:authority']);
  });
});
