import { beforeEach, describe, expect, it } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/testing';
import { createCatchFnServer, type BugReportEvent } from '../index.js';

const report: BugReportEvent = {
  id: 'bug_1',
  timestamp: 1,
  title: 'Checkout failed',
  severity: 'high',
  tags: ['checkout'],
  breadcrumbs: [{ type: 'navigation', timestamp: 0, message: '/checkout' }],
};

describe('createCatchFnServer', () => {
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
    router = createCatchFnServer({ db: memoryAdapter({ debug: false }) }).router;
  });

  it('creates a report and reads it back', async () => {
    const created = await post(report);
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ ...report, receivedAt: expect.any(Number) });

    const read = await get('/bugs/bug_1');
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject(report);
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

  it('answers 404 for an unknown id', async () => {
    expect((await get('/bugs/missing')).status).toBe(404);
  });

  it('stores reports in the configured table', async () => {
    const db = memoryAdapter({ debug: false });
    await createCatchFnServer({ db, tableName: 'bugs' }).service.createBug(report);
    expect(await db.findMany({ model: 'bugs', where: [] })).toHaveLength(1);
  });
});
