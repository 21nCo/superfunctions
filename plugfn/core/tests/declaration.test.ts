import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AdapterWorkflowStorage,
  MemoryAdapter,
  NoopLogger,
  WorkflowStatus,
  mockProvider,
  plugFn,
  plugfn,
  type PlugFnConfig,
} from '../src/index.js';

const userId = 'test-user';

function serverOptions(database: MemoryAdapter): PlugFnConfig {
  return {
    database,
    auth: { authenticate: () => ({ userId }) },
    baseUrl: 'https://app.example.com',
    encryptionKey: Buffer.from('test-key'.repeat(4)).toString('hex'),
    integrations: {},
    logger: new NoopLogger(),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('PlugFn declaration', () => {
  it('loads the public entry point and describes all tables without a key, database, or fetch', async () => {
    vi.resetModules();
    vi.stubEnv('ENCRYPTION_KEY', undefined);
    const fetch = vi.fn(() => { throw new Error('Unexpected fetch'); });
    vi.stubGlobal('fetch', fetch);

    const { plugfn } = await import('../src/index.js');
    const app = plugfn();
    const schema = app.getSchema();

    expect(Reflect.get(app, Symbol.for('superfunctions.app'))).toEqual({
      libraryName: 'plugfn',
      packageName: '@plugfn/core',
    });
    expect(schema.version).toBe(9);
    expect(schema.schemas).toHaveLength(15);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps the missing-key error and starts reading workflows only at server creation', async () => {
    const database = new MemoryAdapter();
    const read = vi.spyOn(database, 'findMany');
    const options = serverOptions(database);
    const app = plugfn();
    app.getSchema();
    expect(read).not.toHaveBeenCalled();

    const { encryptionKey: _key, ...missingKey } = options;
    for (const start of [plugFn, app.createServer]) {
      expect(() => start(missingKey as PlugFnConfig)).toThrow('encryptionKey is required');
    }
    expect(read).not.toHaveBeenCalled();

    const server = app.createServer(options);
    expect(read).toHaveBeenCalledTimes(1);
    await expect(server.ready).resolves.toBeUndefined();
  });

  it('reads the same persisted connection and workflow through both setups', async () => {
    const database = new MemoryAdapter();
    const options = serverOptions(database);
    const legacy = plugFn(options);
    await legacy.ready;
    legacy.providers.register(mockProvider('test', {}));
    const connection = await legacy.connections.connect({
      userId,
      provider: 'test',
      credentials: { type: 'api-key', apiKey: 'test-api-key' },
    });
    const workflow = await new AdapterWorkflowStorage(database).create({
      userId,
      name: 'Test workflow',
      definition: { trigger: { provider: 'test', event: 'test.event' }, steps: [] },
      status: WorkflowStatus.Draft,
    });

    const server = plugfn().createServer(options);
    await server.ready;
    const connections = await legacy.connections.list({ userId });
    const workflows = await legacy.workflows.list({ userId });
    expect(connections.map(({ id }) => id)).toEqual([connection.id]);
    expect(workflows.map(({ id }) => id)).toEqual([workflow.id]);
    await expect(server.connections.list({ userId })).resolves.toEqual(connections);
    await expect(server.workflows.list({ userId })).resolves.toEqual(workflows);
  });
});
