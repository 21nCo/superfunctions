import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthFnConfigError, hasScopes, type AuthFnRuntimeConfig } from 'authfn';
import { createApiKeyRateLimitAdmission } from 'authfn/core/api-key-limit-admission';
import { createApiKeyQuotaAdmission } from 'authfn/core/api-key-quota-admission';
import {
  createApiKey, getApiKey, updateApiKey, verifyApiKey, type ApiKeyAdmission, type ApiKeyPolicy, type ApiKeyPolicyDecision
} from 'authfn/core/api-keys';
import { createUser } from 'authfn/core/users';
import { createMemoryAtomicKVStore } from '../../../../packages/db/src/adapters/memory/stores.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { createClientAddressResolver } from '../../../../secfn/core/src/network/client-address.js';
import { KeyIpPolicyService } from '../../../../secfn/server/src/key-ip-policy.js';
import { createKeyPolicyEvaluator, KEY_POLICY_DENIAL_STAGES, type KeyPolicyEvent } from '../../../../secfn/server/src/key-policy-eval.js';
import { billing, plan, resource } from '../../../core/src/__tests__/billfn-fixture.js';
import {
  createAuthFnCanonicalGateway,
  createAuthFnGatewayKeyAdmission,
  createInMemoryAuthFnPlacementDirectory,
  type AuthFnGatewayKeyAdmissionOptions,
  type AuthFnGatewayKeyPolicyInput,
  type AuthFnGatewayProtectedRoute,
  type AuthFnGatewayProtectedRoutesOptions
} from '../index.js';

type RateLimitStore = Parameters<typeof createApiKeyRateLimitAdmission>[1]['atomicStore'];
type Verification = AuthFnGatewayKeyPolicyInput['verification'];

const AUTHORITY = 'https://account.example.com';
const INSTALLATION = 'installation_main';
const CLIENT = '198.51.100.7';
const BLOCKED = '203.0.113.9';
const PROXY = '10.0.0.5';
const READ = '/docs/read/1';
const WRITE = '/docs/write/1';
const OPEN = '/open/1';
const FORBIDDEN = { code: 'AUTHFN_FORBIDDEN', message: 'This request is not allowed', retryable: false };
const FAILED = { code: 'AUTHFN_INTERNAL_ERROR', message: 'The API key could not be verified', retryable: true };
const ROUTES: AuthFnGatewayProtectedRoute[] = [
  { path: '/docs/read/**', backend: 'work', permission: 'docs:read', apiId: 'api_docs' },
  { path: '/docs/write/**', backend: 'work', permission: 'docs:write', apiId: 'api_docs' },
  { path: '/open/**', backend: 'work' }
];

let server: Server;
let origin: string;
let received: string[];

beforeEach(async () => {
  received = [];
  server = createServer((request, response) => {
    received.push(request.url!);
    response.end('from work');
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
});

/** The real BillFn, the real limiter and SecFn's real evaluation, connected as the guides say. */
async function setup({ cache = false, limit = 100, quota = 10, reserver = {} }: {
  cache?: boolean; limit?: number; quota?: number; reserver?: Partial<Parameters<typeof createApiKeyQuotaAdmission>[0]['billing']>;
} = {}) {
  const events: { type: string; outcome?: string }[] = [];
  const decisions: KeyPolicyEvent[] = [];
  const config: AuthFnRuntimeConfig = {
    plugins: [],
    database: memoryAdapter({ debug: false }),
    scopes: { docs: ['read', 'write'] },
    apiKeyVerificationCache: cache,
    apiKeyRateLimit: { maxLimit: 1_000, minWindowSeconds: 1, default: { limit, windowSeconds: 3_600 } },
    observability: { events: { emit: async (event: (typeof events)[number]) => { events.push(event); } } } as never
  };
  const env = billing(undefined, { catalog: { plans: [plan('running', { [resource]: quota })] } });
  const addTenant = async (name: string, scopes = ['docs:read']) => {
    const { id } = await createUser(config, { primaryEmail: `${name}@example.com` });
    await env.entitle('running', id);
    return { userId: id, ...await createApiKey(config, { userId: id, name: 'test-key', scopes }) };
  };
  const ada = await addTenant('ada');

  const rateLimit = createApiKeyRateLimitAdmission(config, { atomicStore: createMemoryAtomicKVStore() as RateLimitStore });
  const reserve = createApiKeyQuotaAdmission({ billing: Object.assign(Object.create(env.billfn), reserver), resource });
  const steps: string[] = [];
  const settled: string[] = [];
  config.apiKeyAdmission = Object.assign(async (check: Parameters<ApiKeyAdmission>[0]) => {
    steps.push(check.key.keyId);
    const counted = await rateLimit(check);
    return counted.code === 'admitted' ? reserve(check) : counted;
  }, {
    settle: ((action, ...rest) => { settled.push(action); return reserve.settle!(action, ...rest); }) as NonNullable<ApiKeyAdmission['settle']>
  });

  const policies = createMemoryAtomicKVStore();
  const ipPolicies = new KeyIpPolicyService(policies as never);
  await ipPolicies.set({ owner: INSTALLATION, scope: 'api', id: 'api_docs' }, { deny: [BLOCKED] });
  const clientAddress = createClientAddressResolver({ trustedProxies: [PROXY] });
  const connection = ({ request, peerAddress }: Pick<AuthFnGatewayKeyPolicyInput, 'request' | 'peerAddress'>) =>
    ({ peerAddress, headers: request.headers });
  const evaluate = createKeyPolicyEvaluator<Omit<AuthFnGatewayKeyPolicyInput, 'action'>>({
    installation: INSTALLATION, verify: async ({ verification }) => verification,
    hasScopes, clientAddress, connection, ipPolicies,
    events: { requestId: () => 'req-1', emit: (event) => { decisions.push(event); } }
  });
  const asked: AuthFnGatewayKeyPolicyInput[] = [];
  const policy = async (input: AuthFnGatewayKeyPolicyInput): Promise<ApiKeyPolicyDecision> => {
    asked.push(input);
    if (input.action) return evaluate(input, input.action);
    return ipPolicies.check({
      owner: INSTALLATION, keyId: input.verification.key.keyId, apiId: 'undeclared', client: clientAddress(connection(input))
    });
  };

  /** Everything a refused request must leave as it was. */
  const state = async ({ userId, keyId } = ada) => {
    const { used, reserved } = (await env.billfn.getUsageQuota({ subject: { principalId: userId }, resource }))!;
    const { remaining } = await rateLimit.readStatus({ keyId, userId, externalIdentity: null });
    const { lastUsedAt } = (await getApiKey(config, { operator: true }, keyId))!;
    return { used, reserved, requestsLeft: remaining, holds: await env.holds(), lastUsedAt };
  };

  const open = (options: AuthFnGatewayKeyAdmissionOptions = { policy }, changes: Partial<AuthFnGatewayProtectedRoutesOptions> = {}) => {
    const peers = new WeakMap<Request, string | undefined>();
    const gateway = createAuthFnCanonicalGateway<string>({
      publicAuthority: AUTHORITY,
      placementDirectory: createInMemoryAuthFnPlacementDirectory([]),
      keyring: { active: { keyId: 'routing-test', secret: 'test-routing-secret-with-enough-entropy' } },
      resolveIdentity: () => ({ identityKey: 'person:ada' }),
      selectInitialRegion: () => 'us',
      resolveCell: (regionId) => ({ regionId, audience: `cell:${regionId}`, target: regionId }),
      dispatch: async () => new Response('from cell'),
      handleGlobal: () => new Response('from global'),
      protectedRoutes: {
        backends: { work: { baseUrl: origin } }, routes: ROUTES, peerAddress: (request) => peers.get(request),
        admit: createAuthFnGatewayKeyAdmission(config, options), ...changes
      }
    });
    return async (path: string, peer: string | undefined = CLIENT, headers: Record<string, string> = {}, secret = ada.secret) => {
      const request = new Request(`${AUTHORITY}${path}`, { headers: { authorization: `Bearer ${secret}`, ...headers } });
      peers.set(request, peer);
      const response = await gateway.handle(request);
      const text = await response.text();
      const { requestId: _requestId, ...error } = text.startsWith('{') ? JSON.parse(text).error : { requestId: '' };
      return { status: response.status, error, text };
    };
  };
  const checks = () => events.filter(({ type }) => type === 'authfn.api_key.verified').map(({ outcome }) => outcome);
  return { config, events, ada, addTenant, ipPolicies, policies, evaluate, policy, asked, decisions, steps, settled, state, open, checks };
}

/** No address at all, also against the default of `send`. */
const NOBODY = null as never as undefined;

describe.each([['off', false], ['on', true]])('gateway admission by policy and quota, verification cache %s', (_name, cache) => {
  it('admits a request with one evaluation, one hold and one settlement', async () => {
    const { open, state, asked, steps, settled, checks, decisions, ada } = await setup({ cache });
    expect(await open()(READ)).toMatchObject({ status: 200, text: 'from work' });
    expect(received).toEqual([READ]);
    expect(await state()).toMatchObject({ used: 1, reserved: 0, requestsLeft: 99, holds: ['committed'] });
    expect([asked.length, steps.length, settled, checks()]).toEqual([1, 1, ['commit'], ['allowed']]);
    expect(decisions.map(({ stage, decision, identity }) => [stage, decision, identity])).toEqual([['ip', 'allow', { keyId: ada.keyId, apiId: 'api_docs' }]]);
  });

  it.each([
    ['a permission the key lacks', WRITE, CLIENT], ['a denied address', READ, BLOCKED], ['an unknown address', READ, NOBODY]
  ])('refuses %s alike, and leaves no hold, count, usage or use', async (_reason, path, peer) => {
    const { open, state, asked, steps, settled, checks } = await setup({ cache, limit: 2 });
    const before = await state();
    expect(before).toEqual({ used: 0, reserved: 0, requestsLeft: 2, holds: [], lastUsedAt: null });
    const { status, error } = await open()(path, peer);
    expect([status, error]).toEqual([403, FORBIDDEN]);
    expect(await state()).toEqual(before);
    expect(received).toEqual([]);
    expect([asked.length, steps, settled, checks()]).toEqual([1, [], [], ['policy_denied']]);
  });

  it('refuses an exhausted quota and a repeated operation without the backend or a settlement', async () => {
    const { open, state, asked, settled, decisions, checks } = await setup({ cache, quota: 1 });
    const send = open();
    const operation = { 'idempotency-key': 'test-operation-1' };
    expect((await send(READ, CLIENT, operation)).status).toBe(200);
    const after = await state();
    expect(await send(READ, CLIENT, operation)).toMatchObject({ status: 409, error: { code: 'AUTHFN_CONFLICT', details: { state: 'committed' } } });
    const { status, error } = await send(READ);
    expect([status, error]).toEqual([429, { code: 'AUTHFN_USAGE_EXCEEDED', message: 'The usage allowed for this API key is used up', retryable: false }]);
    expect(await state()).toMatchObject({ used: after.used, reserved: 0 });
    expect([received, settled, asked.length]).toEqual([[READ], ['commit'], 3]);
    // Both are true: the policy allowed the request, and the quota then refused it.
    expect(decisions.map(({ stage, decision }) => `${stage} ${decision}`)).toEqual(Array(3).fill('ip allow'));
    expect(checks()).toEqual(['allowed', 'operation_repeated', 'usage_exceeded']);
  });

  it('decides each request anew, whatever was decided for another route, permission or address', async () => {
    const { open, ipPolicies, asked } = await setup({ cache });
    const send = open();
    const status = async (path: string, peer?: string) => (await send(path, peer)).status;
    expect([
      await status(READ), await status(WRITE), await status(READ, BLOCKED), await status(OPEN, BLOCKED), await status(READ),
      await status(READ, '2001:db8::1'), await status(READ, NOBODY), await status(READ)
    ]).toEqual([200, 403, 403, 200, 200, 200, 403, 200]);
    await ipPolicies.set({ owner: INSTALLATION, scope: 'api', id: 'api_docs' }, { allow: ['2001:db8::/32'] });
    expect([await status(READ), await status(READ, '2001:db8::1')]).toEqual([403, 200]);
    expect(asked).toHaveLength(10);
  });

  it.each<[string, (env: Awaited<ReturnType<typeof setup>>) => Promise<unknown>]>([
    ['the scopes', ({ config, ada }) => updateApiKey(config, { operator: true }, ada.keyId, { scopes: ['docs:write'] })],
    ['the IP rules', ({ ipPolicies }) => ipPolicies.set({ owner: INSTALLATION, scope: 'api', id: 'api_docs' }, { deny: [CLIENT] })]
  ])('serves a request being checked when %s change, and holds the change from the next check on', async (_what, change) => {
    const env = await setup({ cache });
    const { open, evaluate } = env;
    // The first check fills the cache, if there is one.
    expect((await open()(READ)).status).toBe(200);
    const policy = async (input: AuthFnGatewayKeyPolicyInput) => {
      const decision = await evaluate(input, input.action!);
      await change(env);
      return decision;
    };
    expect((await open({ policy })(READ)).status).toBe(200);
    expect(await open()(READ)).toMatchObject({ status: 403, error: FORBIDDEN });
    expect(received).toHaveLength(2);
  });

  it('applies the IP policy of the key on every route, also one without a permission', async () => {
    const { open, ipPolicies, ada, addTenant, state } = await setup({ cache });
    const bob = await addTenant('bob');
    const none = await addTenant('none', []);
    await ipPolicies.set({ owner: INSTALLATION, scope: 'key', id: ada.keyId }, { allow: ['192.0.2.1'] });
    const send = open();
    const before = await state();
    for (const path of [READ, OPEN]) {
      expect(await send(path)).toMatchObject({ status: 403, error: FORBIDDEN });
      expect((await send(path, CLIENT, {}, bob.secret)).status).toBe(200);
    }
    expect((await send(OPEN, NOBODY)).status).toBe(403);
    expect(await state()).toMatchObject({ ...before, holds: ['committed', 'committed'] });
    expect((await send(OPEN, '192.0.2.1')).status).toBe(200);
    // No permission is asked for there, so a key without scopes passes as before.
    expect((await send(OPEN, CLIENT, {}, none.secret)).status).toBe(200);
  });

  it('keeps the quota and the limit of one tenant apart from another tenant', async () => {
    const { open, addTenant, state } = await setup({ cache, quota: 1, limit: 2 });
    const bob = await addTenant('bob');
    const send = open();
    expect([(await send(READ)).status, (await send(READ)).status, (await send(READ)).status]).toEqual([200, 429, 429]);
    expect(await state(bob)).toMatchObject({ used: 0, reserved: 0, requestsLeft: 2 });
    expect((await send(READ, CLIENT, {}, bob.secret)).status).toBe(200);
  });

  it.each<[string, (policy: unknown) => unknown]>([
    ['throws', () => { throw new Error('test-policy-detail'); }],
    ['rejects', async () => { throw new Error('test-policy-detail'); }],
    ['gives nothing', () => undefined],
    ['gives another value', () => ({ allowed: 'true' })],
    ['gives the promise of a yes', () => ({ allowed: Promise.resolve(true) })],
    ['gives only a yes', () => true],
    ['could not decide', () => ({ allowed: false, category: 'policy_unavailable' })]
  ])('refuses with a retryable error when the policy %s', async (_name, answer) => {
    const { open, state, steps } = await setup({ cache });
    const before = await state();
    const { status, error } = await open({ policy: answer as never })(READ);
    expect([status, error]).toEqual([500, FAILED]);
    expect(await state()).toEqual(before);
    expect([received, steps]).toEqual([[], []]);
  });

  it('refuses with a retryable error when a SecFn policy cannot be read', async () => {
    const { open, state, policies } = await setup({ cache });
    const before = await state();
    vi.spyOn(policies, 'get').mockRejectedValue(new Error('test-policy-detail'));
    for (const path of [READ, OPEN]) {
      const { status, error, text } = await open()(path);
      expect([status, error]).toEqual([500, FAILED]);
      expect(text).not.toContain('test-policy-detail');
    }
    expect(await state()).toEqual(before);
    expect(received).toEqual([]);
  });

  it.each<[string, () => unknown]>([
    ['fails', async () => { throw new Error('test-billing-detail'); }], ['answers malformed', async () => ({ state: 'active' })]
  ])('refuses with a retryable error when BillFn %s', async (_name, reserveUsage) => {
    const { open, settled } = await setup({ cache, reserver: { reserveUsage: reserveUsage as never } });
    const { status, error } = await open()(READ);
    expect([status, error]).toEqual([500, FAILED]);
    expect([received, settled]).toEqual([[], []]);
  });

  it('gives verifyApiKey the same order without a gateway', async () => {
    const { config, ada, evaluate, state, steps, checks } = await setup({ cache, limit: 2, quota: 1 });
    const root = { keyId: 'key_test-root', rootScope: { type: 'installation' } } as const;
    const verify = (permission: string, peerAddress: string | null) => {
      const policy: ApiKeyPolicy = (verification) =>
        evaluate({ verification, request: new Request(AUTHORITY), peerAddress }, { permission, apiId: 'api_docs' });
      return verifyApiKey(config, root, ada.secret, { policy });
    };
    const before = await state();
    for (const [permission, peer] of [['docs:write', CLIENT], ['docs:read', BLOCKED], ['docs:read', null]] as const) {
      expect(await verify(permission, peer)).toEqual({ code: 'policy_denied', key: { keyId: ada.keyId, userId: ada.userId, externalIdentity: null, expiresAt: null } });
    }
    expect([await state(), steps]).toEqual([before, []]);
    expect((await verify('docs:read', CLIENT)).code).toBe('allowed');
    expect((await verify('docs:read', CLIENT)).code).toBe('usage_exceeded');
    expect((await verifyApiKey(config, root, 'ak_test-unknown', { policy: () => { throw new Error('not asked'); } })).code).toBe('invalid');
    expect(checks()).toEqual([...Array(3).fill('policy_denied'), 'allowed', 'usage_exceeded', 'invalid']);
    await expect(verifyApiKey(config, root, ada.secret, { policy: undefined as never })).rejects.toThrow(AuthFnConfigError);
  });
});

describe('the address of the client', () => {
  it.each<[string, number, string | undefined, string?]>([
    ['a direct client', 200, CLIENT],
    ['a direct client that names another one', 403, BLOCKED, CLIENT],
    ['a denied address in its IPv6 form', 403, `::ffff:${BLOCKED}`],
    ['text that is no address', 403, 'localhost'],
    ['an empty address', 403, ''],
    ['a proxy that names its client', 200, PROXY, CLIENT],
    ['a proxy that names a denied client', 403, PROXY, BLOCKED],
    ['a proxy behind which a client named another one', 403, PROXY, `${CLIENT}, ${BLOCKED}`],
    ['a proxy that names nobody', 403, PROXY],
    ['a proxy that names no address', 403, PROXY, 'unknown']
  ])('%s: %i', async (_name, expected, peer, forwarded) => {
    const { open } = await setup();
    const { status, error } = await open()(READ, peer, forwarded === undefined ? {} : { 'x-forwarded-for': forwarded });
    expect(status).toBe(expected);
    if (expected === 403) expect([error, received]).toEqual([FORBIDDEN, []]);
  });

  it('cannot be hidden from the policy with a Connection header', async () => {
    const { open } = await setup();
    expect((await open()(READ, PROXY, { 'x-forwarded-for': BLOCKED, connection: 'x-forwarded-for' })).status).toBe(403);
  });

  it.each<[string, AuthFnGatewayProtectedRoutesOptions['peerAddress']]>([
    ['is missing', undefined], ['throws', () => { throw new Error('test-detail'); }],
    ['answers later', (async () => CLIENT) as never], ['rejects', (async () => { throw new Error('test-detail'); }) as never]
  ])('is unknown when peerAddress %s', async (_name, peerAddress) => {
    const { open, asked } = await setup();
    const { status, error } = await open(undefined, { peerAddress })(READ);
    expect([status, error, asked[0]!.peerAddress]).toEqual([403, FORBIDDEN, null]);
  });

  it('is no part of what a hand-written admit gets when the option is left out', async () => {
    const { open } = await setup();
    const admit = vi.fn(async () => ({ admitted: true }) as const);
    expect((await open({}, { peerAddress: undefined, admit })(OPEN)).status).toBe(200);
    expect(Object.keys((admit.mock.calls as unknown[][])[0]![0] as object)).toEqual(['request', 'route']);
  });

  it('is read once for a request', async () => {
    const { open } = await setup();
    const peerAddress = vi.fn(() => CLIENT);
    expect((await open(undefined, { peerAddress })(READ)).status).toBe(200);
    expect(peerAddress).toHaveBeenCalledTimes(1);
  });
});

describe('the policy of the gateway', () => {
  it('gets the facts of the key and the request, without the secret, and cannot change them', async () => {
    const { open, ada, policy } = await setup();
    const seen: AuthFnGatewayKeyPolicyInput[] = [];
    const urls: string[] = [];
    const spy = async (input: AuthFnGatewayKeyPolicyInput) => {
      seen.push(structuredClone({ ...input, request: null }) as never);
      const decision = await policy(input);
      input.verification.scopes.push('*');
      (input.verification as { key: Partial<Verification['key']> }).key.userId = 'user_test-other';
      urls.push(input.request.url);
      expect(JSON.stringify([...input.request.headers as never as [string, string][]])).not.toContain(ada.secret);
      return decision;
    };
    const send = open({ policy: spy, headers: ['authorization', 'x-api-key'] });
    expect((await send(`${READ}?x=1`)).status).toBe(200);
    expect(seen).toEqual([{
      verification: { code: 'allowed', key: { keyId: ada.keyId, userId: ada.userId, externalIdentity: null, expiresAt: null }, scopes: ['docs:read'] },
      request: null, peerAddress: CLIENT, action: { permission: 'docs:read', apiId: 'api_docs' }
    }]);
    expect((await send(WRITE)).status).toBe(403);
    expect(urls).toEqual([`${AUTHORITY}${READ}?x=1`, `${AUTHORITY}${WRITE}`]);
  });

  it('adds no read of the key', async () => {
    const { config, open } = await setup();
    const find = vi.spyOn(config.database, 'findOne');
    const reads = async (send: ReturnType<typeof open>) => {
      find.mockClear();
      expect((await send(OPEN)).status).toBe(200);
      return find.mock.calls.length;
    };
    expect(await reads(open())).toBe(await reads(open({})));
  });

  it('is not asked about a key that may not act', async () => {
    const { open, asked } = await setup();
    expect((await open()(READ, CLIENT, {}, 'ak_test-unknown')).status).toBe(401);
    expect([asked, received]).toEqual([[], []]);
  });

  it('refuses a late answer, and counts nothing afterwards', async () => {
    const { open, state, steps } = await setup();
    const before = await state();
    let late!: (decision: ApiKeyPolicyDecision) => void;
    const answer = await open({ policy: () => new Promise((resolve) => { late = resolve; }) })(READ);
    expect([answer.status, answer.error]).toEqual([500, FAILED]);
    late({ allowed: true });
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect([await state(), steps, received]).toEqual([before, [], []]);
  });

  // Without a step, which would not start any more with so little time left.
  it.each([
    ['the policy', { api_keys: 3_000 }, 2_200],
    ['the second look at the owner', { users: 5_200 }, 0]
  ] as const)('does not mark a key as used when the time runs out during %s', async (_when, delays, policyTakes) => {
    const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
    const { config, open, ada, events } = await setup();
    delete config.apiKeyAdmission;
    delete config.apiKeyRateLimit;
    const find = config.database.findOne.bind(config.database);
    const reads: string[] = [];
    vi.spyOn(config.database, 'findOne').mockImplementation(async (query) => {
      reads.push(query.model);
      const count = reads.filter((model) => model === query.model).length;
      const delay = (delays as Record<string, number>)[query.model];
      if (delay && count === (query.model === 'users' ? 2 : 1)) await wait(delay);
      return find(query) as never;
    });
    const policy = async () => { await wait(policyTakes); return { allowed: true } as const; };
    expect(await open({ policy })(OPEN)).toMatchObject({ status: 500, error: FAILED });
    await wait(600);
    expect(reads.filter((model) => model === 'users')).toHaveLength(policyTakes ? 1 : 2);
    expect(events.filter(({ type }) => type === 'authfn.api_key.verified')).toEqual([]);
    expect(await getApiKey(config, { operator: true }, ada.keyId)).toMatchObject({ lastUsedAt: null });
  }, 10_000);

  it('goes before a missing step, and a step that is no function still fails the check', async () => {
    const { config, ada } = await setup();
    const root = { keyId: 'key_test-root', rootScope: { type: 'installation' } } as const;
    const policy = () => ({ allowed: true }) as const;
    expect((await verifyApiKey({ ...config, apiKeyAdmission: undefined }, root, ada.secret, { policy })).code).toBe('allowed');
    await expect(verifyApiKey({ ...config, apiKeyAdmission: null as never }, root, ada.secret, { policy })).rejects.toMatchObject({ status: 500 });
  });

  it('answers expired for a key that expires while the policy runs', async () => {
    const { config, open, ada, steps } = await setup();
    const expiresAt = new Date(Date.now() + 60_000);
    const { secret } = await createApiKey(config, { userId: ada.userId, name: 'test-key', expiresAt });
    const policy = vi.fn(() => { vi.setSystemTime(expiresAt.getTime() + 1); return { allowed: true } as const; });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      expect(await open({ policy })(OPEN, CLIENT, {}, secret)).toMatchObject({ status: 401, error: { code: 'AUTHFN_API_KEY_EXPIRED' } });
    } finally {
      vi.useRealTimers();
    }
    expect(policy).toHaveBeenCalledOnce();
    expect(steps).toEqual([]);
  });

  it('is not asked about a key that expires while its owner is read', async () => {
    const { config, ada } = await setup();
    let now = new Date();
    const expiring = await createApiKey(config, {
      userId: ada.userId, name: 'test-expiring-key', scopes: ['docs:read'], expiresAt: new Date(now.getTime() + 60_000)
    });
    const find = config.database.findOne.bind(config.database);
    vi.spyOn(config.database, 'findOne').mockImplementation(async (query) => {
      if (query.model === 'users') now = new Date(now.getTime() + 120_000);
      return find(query) as never;
    });
    const policy = vi.fn(() => { throw new Error('test-policy-down'); });
    const root = { keyId: 'key_test-root', rootScope: { type: 'installation' } } as const;
    expect((await verifyApiKey(config, root, expiring.secret, { policy, now: () => now })).code).toBe('expired');
    expect(policy).not.toHaveBeenCalled();
  });

  it('starts no full check when the time runs out during the cached one', async () => {
    const { config, open } = await setup({ cache: true });
    const send = open();
    expect((await send(OPEN)).status).toBe(200);
    const find = config.database.findOne.bind(config.database);
    const reads: string[] = [];
    vi.spyOn(config.database, 'findOne').mockImplementation(async (query) => {
      reads.push(query.model);
      if (reads.length <= 2) await new Promise((resolve) => { setTimeout(resolve, 5_200); });
      return find(query) as never;
    });
    expect((await send(OPEN)).status).toBe(500);
    await new Promise((resolve) => { setTimeout(resolve, 600); });
    expect(reads.sort()).toEqual(['api_keys', 'users']);
  }, 10_000);

  it('is needed by a route that declares a permission', async () => {
    const { open, steps } = await setup();
    const send = open({});
    expect(await send(READ)).toMatchObject({ status: 500, error: { code: 'AUTHFN_INTERNAL_ERROR' } });
    expect([received, steps]).toEqual([[], []]);
    expect((await send(OPEN)).status).toBe(200);
  });

  it('takes the categories with which SecFn says that it could not decide', () => {
    expect(Object.keys(KEY_POLICY_DENIAL_STAGES).filter((name) => name.endsWith('_unavailable')).sort())
      .toEqual(['permission_unavailable', 'policy_unavailable', 'verification_unavailable']);
  });

  it.each<[string, AuthFnGatewayKeyAdmissionOptions]>([
    ['undefined', { policy: undefined }], ['no function', { policy: {} as never }], ['misspelled', { polcy: () => ({ allowed: true }) } as never]
  ])('is refused at startup when it is %s', async (_name, options) => {
    const { config } = await setup();
    expect(() => createAuthFnGatewayKeyAdmission(config, options)).toThrow(AuthFnConfigError);
  });

  it.each<[string, Partial<AuthFnGatewayProtectedRoute>]>([
    ['a permission alone', { permission: 'docs:read' }], ['an API alone', { apiId: 'api_docs' }],
    ['a wildcard', { permission: 'docs:*', apiId: 'api_docs' }], ['every scope', { permission: '*', apiId: 'api_docs' }],
    ['an API that SecFn would refuse', { permission: 'docs:read', apiId: '\u{1f600}'.repeat(129) }],
    ['an API with a space', { permission: 'docs:read', apiId: 'api docs' }], ['an unknown field', { permissions: 'docs:read' } as never]
  ])('refuses a route with %s at startup', async (_name, fields) => {
    const { open } = await setup();
    expect(() => open(undefined, { routes: [{ path: '/docs', backend: 'work', ...fields }] })).toThrow(AuthFnConfigError);
  });

  it('refuses a peerAddress that is no function at startup', async () => {
    const { open } = await setup();
    expect(() => open(undefined, { peerAddress: CLIENT as never })).toThrow(AuthFnConfigError);
  });
});
