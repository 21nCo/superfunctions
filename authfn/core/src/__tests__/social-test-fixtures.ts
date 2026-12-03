function createIdToken(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.signature`;
}

export function createGoogleFetcher(providerAccountId = 'google-user-01') {
  return async (url: string) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      return createResponse({
        status: 200,
        body: JSON.stringify({
          access_token: 'google-access-token',
          refresh_token: 'google-refresh-token',
          token_type: 'Bearer',
          scope: 'openid email profile',
          id_token: createIdToken({
            sub: providerAccountId,
            email: 'ada@example.com',
            email_verified: true,
            name: 'Ada Lovelace'
          })
        })
      });
    }

    throw new Error(`unexpected fetch: ${url}`);
  };
}

export function createGithubFetcher(options?: { failTokenExchange?: boolean; rateLimited?: boolean }) {
  return async (url: string) => {
    if (url === 'https://github.com/login/oauth/access_token') {
      if (options?.rateLimited) {
        return createResponse({
          status: 429,
          body: JSON.stringify({
            error: 'slow_down',
            error_description: 'provider is rate limited'
          })
        });
      }

      if (options?.failTokenExchange) {
        return createResponse({
          status: 500,
          body: JSON.stringify({
            error: 'server_error',
            error_description: 'github-client-secret should stay hidden'
          })
        });
      }

      return createResponse({
        status: 200,
        body: JSON.stringify({
          access_token: 'github-access-token',
          token_type: 'Bearer',
          scope: 'read:user user:email'
        })
      });
    }

    if (url === 'https://api.github.com/user') {
      return createResponse({
        status: 200,
        body: JSON.stringify({
          id: 4242,
          login: 'ada',
          name: 'Ada Lovelace'
        })
      });
    }

    if (url === 'https://api.github.com/user/emails') {
      return createResponse({
        status: 200,
        body: JSON.stringify([
          {
            email: 'ada@example.com',
            verified: true,
            primary: true
          }
        ])
      });
    }

    throw new Error(`unexpected fetch: ${url}`);
  };
}

export function cookieHeaderFromSetCookies(setCookies: string[]): string {
  return setCookies
    .map((cookie) => cookie.slice(0, cookie.indexOf(';')))
    .filter((pair) => !pair.endsWith('='))
    .join('; ');
}

function createResponse(input: { status: number; body: string }) {
  return new Response(input.body, {
    status: input.status,
    headers: { 'content-type': 'application/json' }
  });
}
