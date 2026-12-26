import { afterEach, describe, expect, it, vi } from 'vitest';
import { authenticateApiKey, createApiKey, rotateApiKey, revokeApiKeyById } from '../core/api-keys.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { setup, signInToApiKeys } from './api-key-helpers.js';

const MESSAGE = 'The API key could not be stored';

afterEach(() => vi.restoreAllMocks());

/** Fails every key write as Drizzle and PostgreSQL do: the statement's values and the row are in the error text. */
function failKeyWrites(config: AuthFnRuntimeConfig, wrapped: boolean) {
  const hashes: string[] = [];
  const database = new Proxy(config.database, {
    get(target, property) {
      if (property !== 'create' && property !== 'update' && property !== 'updateMany') return Reflect.get(target, property);
      return async (params: { model: string; data: Record<string, unknown> }) => {
        if (params.model !== 'api_keys') return target[property](params as never);
        const [stored] = await target.findMany<Record<string, unknown>>({ model: 'api_keys', namespace: 'authfn' });
        const row = { ...stored, ...params.data };
        hashes.push(String(row.secretHash));
        const text = `write api_keys params: ${JSON.stringify(row)}`;
        const driver = Object.assign(new Error(text), { name: 'PostgresError', code: '23514', detail: text });
        // A code is reported only when it looks like one, never when it could be a value.
        throw wrapped ? Object.assign(new Error(text), { code: row.secretHash, cause: driver }) : driver;
      };
    }
  });
  return { failing: { ...config, database } as AuthFnRuntimeConfig, hashes };
}

describe.each([['driver', false], ['wrapped', true]] as const)('a failed api key write with a %s error', (_name, wrapped) => {
  it('puts neither the error text nor the row in a response, event or log', async () => {
    vi.stubEnv('AUTHFN_DEBUG_ERRORS', 'true');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { config, events, ada, issue } = await setup({ plugin: { secretPrefix: 'test-prefix' } });
    const key = await issue(ada.id);
    const { failing, hashes } = failKeyWrites(config, wrapped);
    const request = await signInToApiKeys(failing, ada);
    const post = (body?: object) => ({ method: 'POST', body: body && JSON.stringify(body) });
    const writes: Array<[string, RequestInit]> = [
      ['', post({ name: 'new' })],
      [`/${key.keyId}/rotate`, post()],
      [`/${key.keyId}`, { method: 'PATCH', body: '{"name":"changed"}' }],
      [`/${key.keyId}/disable`, post()],
      [`/${key.keyId}/enable`, post()],
      [`/${key.keyId}`, { method: 'DELETE' }]
    ];
    for (const [path, init] of writes) {
      const answer = await request(path, init);
      expect(answer.status).toBe(500);
      const seen = [answer.text, JSON.stringify(events), JSON.stringify(log.mock.calls)].join('\n');
      expect(seen).not.toContain(hashes.at(-1));
      expect(seen).not.toContain('test-prefix_');
      expect(seen).not.toContain('params:');
      expect(answer.body.error).toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR', message: MESSAGE, retryable: true });
      expect(answer.text).not.toContain('PostgresError');
      expect(events.at(-1)).toMatchObject({
        type: 'authfn.request.failed',
        metadata: { message: MESSAGE, cause: { name: wrapped ? 'Error' : 'PostgresError', message: '23514' } }
      });
    }
    expect(hashes).toHaveLength(writes.length);
    expect(log).toHaveBeenCalledTimes(writes.length);
    vi.unstubAllEnvs();
  });

  it('keeps the row out of what server code catches', async () => {
    const { config, ada, issue } = await setup();
    const key = await issue(ada.id);
    const { failing, hashes } = failKeyWrites(config, wrapped);
    for (const write of [
      () => createApiKey(failing, { userId: ada.id, name: 'new' }),
      () => rotateApiKey(failing, { userId: ada.id }, key.keyId),
      () => revokeApiKeyById(failing, key.keyId),
      () => authenticateApiKey(failing, key.secret)
    ]) {
      const error = await write().then(() => null, (thrown) => thrown);
      expect(error).toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR', message: MESSAGE, status: 500 });
      for (const { message, stack } of [error, error.cause]) expect(`${message}${stack}`).not.toContain(hashes.at(-1));
    }
  });
});
