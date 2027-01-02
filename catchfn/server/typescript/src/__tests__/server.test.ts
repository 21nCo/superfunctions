import { beforeEach, describe, expect, it } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/testing';
import { catchfn, createCatchFnServer, type BugReportEvent, type CatchFnServerConfig } from '../index.js';

const http = { authorize: () => true };
const report: BugReportEvent = {
  id: 'bug_1',
  timestamp: 1,
  title: 'Checkout failed',
  severity: 'high',
  tags: ['checkout'],
  breadcrumbs: [{ type: 'navigation', timestamp: 0, message: '/checkout' }],
};

it('declares every report field the service stores', async () => {
  const app = catchfn();
  const database = memoryAdapter({ debug: false });
  const completeReport: Required<BugReportEvent> = {
    ...report,
    tags: ['checkout'],
    breadcrumbs: [],
    description: 'Checkout returned an error',
    consoleLogs: [],
    networkRequests: [],
    deviceInfo: { platform: 'test' },
    user: { id: 'test-user' },
    environment: 'test',
    release: 'test-release',
    attachments: [],
    integration: { issueId: 'test-issue' },
    metadata: { source: 'test' },
    steps: [],
    app: { name: 'test-app' },
    sessionId: 'test-session',
    replayId: 'test-replay',
  };
  await app.createServer({ database, http }).service.createBug(completeReport);
  const [stored] = await database.findMany({ model: 'catchfn_bugs', where: [] });
  const { version, schemas } = app.getSchema();

  expect(version).toBe(1);
  expect(schemas).toHaveLength(1);
  expect(schemas[0].modelName).toBe('catchfn_bugs');
  expect(Object.keys(schemas[0].fields).sort()).toEqual(Object.keys(stored).sort());
  expect(catchfn({ tableName: 'bugs' }).getSchema().schemas[0].modelName).toBe('bugs');
});

describe.each([
  ['createCatchFnServer', createCatchFnServer],
  ['catchfn().createServer', ({ db, tableName, http }: CatchFnServerConfig) =>
    catchfn({ tableName }).createServer({ database: db, http })],
] as const)('%s', (_name, startServer) => {
  let router: ReturnType<typeof createCatchFnServer>['router'];

  const get = (path: string) => router.handle(new Request(`http://localhost${path}`));
  const post = (body: unknown) =>
    router.handle(
      new Request('http://localhost/bugs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );

  beforeEach(() => {
    router = startServer({ db: memoryAdapter({ debug: false }), http }).router;
  });

  it('creates a report and reads it back', async () => {
    const created = await post(report);
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ ...report, receivedAt: expect.any(Number) });

    const read = await get('/bugs/bug_1');
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject(report);
  });

  it.each([
    ['bigint', (value: number) => BigInt(value)],
    ['text', (value: number) => String(value)],
  ])('answers with number times when the database returns them as %s', async (_type, stored) => {
    const db = memoryAdapter({ debug: false });
    const expected = { ...report, timestamp: 1767225600000, receivedAt: 1767225600001 };
    await db.create({
      model: 'catchfn_bugs',
      data: { ...expected, timestamp: stored(expected.timestamp), receivedAt: stored(expected.receivedAt) },
    });
    router = startServer({ db, http }).router;

    const read = await get('/bugs/bug_1');
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject(expected);
    const listed = await get('/bugs');
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject([expected]);
  });

  it('lists reports newest first with limit and offset', async () => {
    for (const timestamp of [1, 3, 2]) {
      expect((await post({ ...report, id: `bug_${timestamp}`, timestamp })).status).toBe(201);
    }
    const ids = async (path: string) =>
      ((await (await get(path)).json()) as BugReportEvent[]).map((bug) => bug.id);

    expect(await ids('/bugs')).toEqual(['bug_3', 'bug_2', 'bug_1']);
    expect(await ids('/bugs?limit=1&offset=1')).toEqual(['bug_2']);
  });

  it.each(['title', 'severity'] as const)('answers 400 without a %s and stores nothing', async (field) => {
    const { [field]: _omitted, ...incomplete } = report;
    expect((await post(incomplete)).status).toBe(400);
    expect(await (await get('/bugs')).json()).toEqual([]);
  });

  it.each([
    ['id', undefined],
    ['id', ' '],
    ['timestamp', undefined],
    ['timestamp', '2026-01-01'],
    ['timestamp', 1.5],
  ])('answers 400 naming %s when it is %j and stores nothing', async (field, value) => {
    const refused = await post({ ...report, [field]: value });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: expect.stringContaining(field) });
    expect(await (await get('/bugs')).json()).toEqual([]);
  });

  it('answers 404 for an unknown id', async () => {
    expect((await get('/bugs/missing')).status).toBe(404);
  });

  it('stores reports in the configured table', async () => {
    const db = memoryAdapter({ debug: false });
    await startServer({ db, tableName: 'bugs', http }).service.createBug(report);
    expect(await db.findMany({ model: 'bugs', where: [] })).toHaveLength(1);
  });
});
