/**
 * Fixture Worker for the FileFn workerd smoke test: a Hono host app that mounts
 * FileFn at /files with `basePath: '/files'`, backed by the in-memory db
 * adapter and an in-memory storage adapter. FileFn is created per request so
 * its `runtime.defer` hook is that request's `ctx.waitUntil`; the adapters live
 * at module scope, so state persists for the isolate's lifetime, which the
 * smoke test relies on across requests. A cron trigger runs session cleanup.
 * The hook is a method that reads `ctx` through `this`, and it counts each
 * `waitUntil` registration so the test can assert lifetime extension directly.
 * A second mount at /expiring issues sessions that expire at once, which the
 * cron test cleans up. The /sealed-list mount exercises built-in list
 * continuations when a store matches a tenant ID case-insensitively, and
 * /authorized-list those of a host with its own authorizer.
 */
import { Hono } from 'hono';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createFileFn, drainDeferredWork, type FileFnConfig, type FileFnRuntime, type Processor } from '@filefn/server';
import { createMemoryStorage } from './memory-storage.js';

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

const database = memoryAdapter();
const storage = createMemoryStorage();
let lastCleanup: unknown = null;
let waitUntilRegistrations = 0;
let uploadFailureWrites = 0;

class WaitUntilRuntime implements FileFnRuntime {
  constructor(private readonly ctx: ExecutionContextLike) {}

  defer(work: Promise<unknown>): void {
    this.ctx.waitUntil(work);
    waitUntilRegistrations += 1;
  }
}

const uppercase: Processor = {
  name: 'uppercase',
  supportedMimeTypes: ['text/plain'],
  async process(input, getData) {
    // Yield across timers so the work outlives the response unless it is deferred.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const source = new TextDecoder().decode(await getData());
    return {
      success: true,
      artifacts: [{
        kind: 'uppercase',
        data: new TextEncoder().encode(source.toUpperCase()),
        mimeType: 'text/plain',
        storageKey: `${input.storageKey}.uppercase`,
      }],
    };
  },
};

function fileFnFor(
  ctx: ExecutionContextLike,
  mount: { basePath: string; uploadSessionTtlSeconds?: number } = { basePath: '/files' },
  overrides: Partial<FileFnConfig> = {},
) {
  const config: FileFnConfig = {
    database,
    storage,
    ...mount,
    namespace: 'smoke',
    policies: [{ name: 'note', contentTypes: ['text/plain'], visibility: 'private' }],
    auth: {
      required: true,
      resolveSession: async (request) => {
        const principalId = request.headers.get('x-smoke-user');
        return principalId ? { principalId, tenantId: 'smoke_tenant' } : null;
      },
    },
    processing: { enabled: true, processors: [uppercase] },
    runtime: new WaitUntilRuntime(ctx),
    ...overrides,
  };
  return createFileFn(config);
}

const app = new Hono();
app.get('/', (c) => c.text('host app'));
app.all('/files/*', async (c) => {
  const response = await fileFnFor(c.executionCtx).router.handle(c.req.raw);
  return response ?? c.notFound();
});
app.all('/expiring/*', async (c) => {
  const fileFn = fileFnFor(c.executionCtx, { basePath: '/expiring', uploadSessionTtlSeconds: 0 });
  const response = await fileFn.router.handle(c.req.raw);
  return response ?? c.notFound();
});
app.post('/deferred-drain/upload/init', async (c) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const fileFn = fileFnFor(c.executionCtx, { basePath: '/deferred-drain' }, {
    namespace: 'deferred_drain',
    observability: { events: { emit: () => pending } },
  });

  try {
    const response = await fileFn.router.handle(c.req.raw);
    if (!response?.ok) return response ?? c.notFound();

    const controller = new AbortController();
    let abortEventReachedLaterListener = false;
    controller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation());
    controller.signal.addEventListener('abort', () => { abortEventReachedLaterListener = true; });

    const waiting = drainDeferredWork(fileFn, { signal: controller.signal });
    controller.abort();
    const interrupted = await waiting;
    release();
    const settled = await drainDeferredWork(fileFn);
    return c.json({ interrupted, settled, abortEventReachedLaterListener });
  } finally {
    release();
  }
});
app.all('/stat-unavailable/*', async (c) => {
  const statlessStorage = { ...storage };
  delete (statlessStorage as Partial<typeof storage>).statObject;
  const fileFn = fileFnFor(c.executionCtx, { basePath: '/stat-unavailable' }, {
    storage: statlessStorage,
    observability: {
      async metrics(metric) {
        if (metric.kind !== 'filefn.upload') return;
        await new Promise((resolve) => setTimeout(resolve, 50));
        uploadFailureWrites += 1;
      },
    },
  });
  return (await fileFn.router.handle(c.req.raw)) ?? c.notFound();
});
const sealedDatabase = memoryAdapter();
const findSealedFiles: typeof sealedDatabase.findMany = (params) => sealedDatabase.findMany({
  ...params,
  // Simulate a store whose tenant equality is looser than the built-in rule.
  where: params.model !== 'files' ? params.where : params.where?.map((clause) =>
    clause.field === 'tenantId' && clause.operator === 'eq' && clause.value === 'smoke_tenant'
      ? { ...clause, operator: 'in', value: ['smoke_tenant', 'SMOKE_TENANT'] }
      : clause),
});
const looseDatabase = new Proxy(sealedDatabase, {
  get(target, property, receiver) {
    return property === 'findMany' ? findSealedFiles : Reflect.get(target, property, receiver);
  },
});
function publicListFile(fileId: string, tenantId: string, updatedAt: string) {
  return {
    fileId, tenantId, ownerId: 'smoke_owner', visibility: 'public', policy: 'note',
    mimeType: 'text/plain', size: 1, name: `${fileId}.txt`, metadata: {}, currentVersionId: `ver_${fileId}`,
    createdAt: updatedAt, updatedAt,
  };
}
let sealedListSeeded: Promise<unknown> | undefined;
app.all('/sealed-list/*', async (c) => {
  sealedListSeeded ??= sealedDatabase.createMany({
    model: 'files',
    namespace: 'sealed',
    data: [
      publicListFile('file_denied', 'SMOKE_TENANT', '2026-03-20T00:00:02.000Z'),
      publicListFile('file_allowed', 'smoke_tenant', '2026-03-20T00:00:01.000Z'),
    ],
  });
  await sealedListSeeded;
  const fileFn = fileFnFor(c.executionCtx, { basePath: '/sealed-list' }, {
    database: looseDatabase,
    namespace: 'sealed',
    listScanLimit: 1,
    listCursorKey: 'test-list-cursor-key-not-a-real-secret',
  });
  return (await fileFn.router.handle(c.req.raw)) ?? c.notFound();
});
const authorizedDatabase = memoryAdapter();
let authorizedListSeeded: Promise<unknown> | undefined;
app.all('/authorized-list/*', async (c) => {
  authorizedListSeeded ??= authorizedDatabase.createMany({
    model: 'files',
    namespace: 'authorized',
    data: [
      publicListFile('file_denied', 'smoke_tenant', '2026-03-20T00:00:02.000Z'),
      publicListFile('file_allowed', 'smoke_tenant', '2026-03-20T00:00:01.000Z'),
    ],
  });
  await authorizedListSeeded;
  const fileFn = fileFnFor(c.executionCtx, { basePath: '/authorized-list' }, {
    database: authorizedDatabase,
    namespace: 'authorized',
    authorizer: {
      async canRead(file) { return file.fileId === 'file_allowed'; },
      async canWrite() { return false; },
      async canDelete() { return false; },
    },
    listScanLimit: 1,
    listCursorKey: 'test-list-cursor-key-not-a-real-secret',
  });
  return (await fileFn.router.handle(c.req.raw)) ?? c.notFound();
});
app.get('/__smoke/last-cleanup', (c) => c.json(lastCleanup));
app.get('/__smoke/wait-until', (c) => c.json({ registrations: waitUntilRegistrations }));
app.get('/__smoke/upload-failure-writes', (c) => c.json(uploadFailureWrites));

export default {
  fetch: app.fetch,
  async scheduled(_controller: unknown, _env: unknown, ctx: ExecutionContextLike) {
    lastCleanup = await fileFnFor(ctx).cleanupExpiredSessions();
  },
};
