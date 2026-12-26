import type { AuthFnRuntimeConfig } from '../index.js';
import { issueSessionCookies } from '../core/cookies.js';
import { issueSession } from '../core/sessions.js';
import { createTestServer } from './test-server.js';

/** Signs the user in and returns a caller of the `/auth/api-keys` routes. `init.headers` replace the defaults. */
export async function signInToApiKeys(config: AuthFnRuntimeConfig, user: { id: string; primaryEmail?: string }) {
  const auth = createTestServer(config);
  const issued = await issueSession(config, {}, {
    request: new Request('https://account.example.com/auth/session'),
    userId: user.id,
    primaryEmail: user.primaryEmail,
    methods: ['password']
  });
  const cookie = Object.values(issueSessionCookies(issued.cookiePolicy!, issued.sessionToken, issued.csrfToken))
    .map((value) => value.slice(0, value.indexOf(';'))).join('; ');
  return async (path: string, init: RequestInit = {}) => {
    const response = await auth.router.handle(new Request(`https://account.example.com/auth/api-keys${path}`, {
      ...init,
      headers: { cookie, 'content-type': 'application/json', 'x-authfn-csrf': issued.csrfToken, ...init.headers }
    }));
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  };
}
