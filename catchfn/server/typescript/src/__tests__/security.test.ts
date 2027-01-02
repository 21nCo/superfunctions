import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Adapter } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { ConflictError, PayloadTooLargeError } from '@superfunctions/http';
import {
  catchfn,
  CatchFnConflictError,
  createCatchFnRouter,
  createCatchFnServer,
  getCatchFnSchema,
  CatchFnService,
  CatchFnValidationError,
  type CatchFnRouterConfig,
  type CatchFnServiceConfig,
} from '../index.js';

const HIDDEN = 'test-hidden-value';
const USER_INFO = ['user', HIDDEN].join(':');
const CARD = Array(4).fill('1234').join('-');
const report = { id: 'one', timestamp: 1, title: 'Bug', severity: 'high' as const };
/** 200 characters that redaction makes longer. */
const GROWING = `${'x'.repeat(183)} ${'1234'.repeat(4)}`;
const attachment = (fields: object) => ({
  attachments: [{ id: 'a', name: 'a.png', type: 'image/png', size: 1, ...fields }],
});

let db: Adapter;

beforeEach(() => {
  db = memoryAdapter({ debug: false });
});

afterEach(() => vi.restoreAllMocks());

const rows = () => db.findMany<Record<string, unknown>>({ model: 'catchfn_bugs', where: [] });

function client(http: Partial<CatchFnRouterConfig> = {}, config: Partial<CatchFnServiceConfig> = {}) {
  const { router } = createCatchFnServer({ db, ...config, http: { authorize: () => true, ...http } });
  const answer = async (request: Request) => {
    const response = await router.handle(request);
    return { status: response.status, body: await response.json() };
  };
  return {
    get: (path: string) => answer(new Request(`http://localhost${path}`)),
    post: (body: unknown) => answer(new Request('http://localhost/bugs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body),
    })),
  };
}

describe('authorize', () => {
  it('is required to build the router', () => {
    const service = new CatchFnService({ db });
    for (const config of [undefined, {}, { authorize: true }]) {
      expect(() => createCatchFnRouter(service, config as never)).toThrow(/authorize is required/);
      expect(() => createCatchFnServer({ db, http: config as never })).toThrow(/authorize is required/);
      expect(() => catchfn().createServer({ database: db, http: config as never })).toThrow(/authorize is required/);
    }
  });

  it.each([
    ['denies', () => false],
    ['answers something else than true', () => 'yes' as never],
    ['rejects', async () => Promise.reject(new Error(HIDDEN))],
    ['throws', () => { throw new Error(HIDDEN); }],
  ])('answers 401 on every route when it %s', async (_name, authorize) => {
    await new CatchFnService({ db }).createBug(report);
    const { get, post } = client({ authorize });
    for (const answer of [await post({ ...report, id: 'two' }), await get('/bugs/one'), await get('/bugs')]) {
      expect(answer).toEqual({ status: 401, body: { error: 'Unauthorized' } });
    }
    expect((await rows()).map(({ id }) => id)).toEqual(['one']);
  });
});

describe('refused requests', () => {
  it.each([
    { id: '' }, { id: ' ' }, { timestamp: -1 }, { timestamp: 1.5 }, { timestamp: '1' }, { timestamp: 2 ** 53 },
    { title: ' ' }, { severity: 'urgent' }, { tags: [''] }, { breadcrumbs: [{ type: 'click', timestamp: 1 }] },
    { sessionId: 'x'.repeat(201) }, { replayId: 'x'.repeat(201) }, { integration: { issueId: 'x'.repeat(201) } },
    { id: GROWING }, { sessionId: GROWING }, { integration: { issueId: GROWING } }, { app: { name: GROWING } },
    { id: 'a\0' }, { integration: { issueId: 'a\0' } },
    // Half a surrogate pair, which UTF-8 stores as U+FFFD: another name than the one sent.
    { app: { name: 'shop\ud800' } }, { app: { name: '\udc00shop' } }, { id: 'a\ud800' }, { integration: { issueId: 'a\ud800' } },
    { title: 'a\ud800' }, { tags: ['a\ud800'] }, { metadata: { 'a\udc00': 1 } }, { description: 'x'.repeat(100001) },
    { title: '\u{1f6d2}'.repeat(2001) }, { tags: ['\u{1f6d2}'.repeat(201)] },
    { metadata: JSON.parse(`${'{"a":'.repeat(150)}1${'}'.repeat(150)}`) },
  ])('stores nothing for an invalid report (%#)', async (change) => {
    expect((await client().post({ ...report, ...change })).status).toBe(400);
    expect(await rows()).toEqual([]);
  });

  it.each([
    '"metadata":{"total":1e400}', '"metadata":{"nested":[{"total":-1e400}]}', '"extra":1e400', '"metadata":{"token":1e400}', '"app":{"name":"shop","build":1e400}',
    '"consoleLogs":[{"level":"log","args":[1e400],"timestamp":1}]',
    '"attachments":[{"id":"a","name":"a","type":"a","scale":1e400}]',
  ])('stores nothing for a number too large to keep: %s', async (field) => {
    const body = `{${JSON.stringify(report).slice(1, -1)},${field}}`;
    expect(await client().post(body)).toEqual({ status: 400, body: { error: 'Invalid request' } });
    expect(await rows()).toEqual([]);
    const kept = JSON.parse(body.replaceAll('1e400', '1e300'));
    if (kept.metadata?.token) kept.metadata.token = '[REDACTED]';
    expect(await client().post(body.replaceAll('1e400', '1e300'))).toMatchObject({ status: 201, body: kept });
  });

  it('stores nothing for a malformed or oversized body', async () => {
    const { post } = client();
    for (const body of ['{', '[]', 'null']) expect((await post(body)).status).toBe(400);
    const description = 'x'.repeat(262144);
    expect(await post({ ...report, metadata: { description } })).toEqual({ status: 413, body: { error: 'Payload too large' } });
    await expect(new CatchFnService({ db }).createBug({ ...report, metadata: { description } })).rejects.toThrow(/maxPayloadSize/);
    expect(await rows()).toEqual([]);
  });

  it.each([[0xff], [0xc3], [0xc0, 0xaf], [0xed, 0xa0, 0x80]])(
    'stores nothing for a body that is not UTF-8 (%#)', async (...bytes) => {
      // Read leniently, each of these names would become one that ends in U+FFFD.
      const [start, end] = JSON.stringify({ ...report, app: { name: 'shop|' } }).split('|');
      const body = Buffer.concat([Buffer.from(start), Buffer.from(bytes), Buffer.from(end)]);
      const scopes = [{}, { app: 'shop\ufffd' }];
      for (const scope of scopes) {
        expect(await client({}, scope).post(body)).toEqual({ status: 400, body: { error: 'Invalid request' } });
      }
      expect(await rows()).toEqual([]);
    });

  it('stops reading a streamed body at the size limit', async () => {
    let sent = 0;
    const cancelled = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(new Uint8Array(1024).fill(0x20));
      },
      cancel: cancelled,
    });
    const { router } = createCatchFnServer({ db, http: { authorize: () => true, maxBodyBytes: 4096 } });
    const response = await router.handle(
      new Request('http://localhost/bugs', { method: 'POST', body, duplex: 'half' } as RequestInit));
    expect(response.status).toBe(413);
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalled());
    expect(sent).toBeLessThan(20);
    expect(await rows()).toEqual([]);
  });

  it('accepts a repeat once and refuses other content under the same id', async () => {
    const { post } = client();
    const first = await post(report);
    expect(first.status).toBe(201);
    expect(await post(report)).toEqual(first);
    expect(await post({ ...report, title: 'Other' })).toEqual({ status: 409, body: { error: 'Bug id already exists' } });
    expect(await rows()).toHaveLength(1);
  });

  it.each(['limit=0', 'limit=201', 'limit=-1', 'limit=1e1', 'limit=', 'offset=-1', `offset=${'9'.repeat(16)}`, 'from=x', 'to=', 'from=%20', 'tag='])(
    'answers 400 for a list with %s', async (query) => {
      expect(await client().get(`/bugs?${query}`)).toEqual({ status: 400, body: { error: 'Invalid request' } });
    });
});

it('counts characters as the Python server does, and accepts what it accepts', async () => {
  const cart = '\u{1f6d2}';
  const fields = {
    title: cart.repeat(2000), tags: [cart.repeat(200)], sessionId: cart.repeat(200), app: { name: cart.repeat(200), version: null },
    ...attachment({ size: undefined }),
  };
  expect(await client().post({ ...report, ...fields })).toMatchObject({ status: 201, body: { title: fields.title, app: fields.app } });
});

it('filters by an empty value that is sent', async () => {
  const service = new CatchFnService({ db });
  await service.createBug({ ...report, sessionId: '', replayId: '', integration: { issueId: '' } });
  await service.createBug({ ...report, id: 'two', sessionId: 's', replayId: 'r', integration: { issueId: 'i' } });
  for (const field of ['sessionId', 'replayId', 'issueId']) {
    expect((await client().get(`/bugs?${field}=`)).body.map(({ id }: { id: string }) => id)).toEqual(['one']);
  }
});

const COLUMN_FILTERS = ['app', 'severity', 'sessionId', 'replayId', 'issueId'];

it.each([['a NUL', 'a\0'], ['half of a surrogate pair', 'shop\ud800'], ['201 characters', 'x'.repeat(201)]])(
  'asks the database for no filter and no id with %s', async (_name, value) => {
    const reads = [vi.spyOn(db, 'findMany'), vi.spyOn(db, 'findOne')];
    const service = new CatchFnService({ db });
    for (const field of COLUMN_FILTERS) {
      await expect(service.listBugs(50, 0, { [field]: value })).rejects.toThrow(CatchFnValidationError);
    }
    expect(await service.getBug(value)).toBeNull();
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });

it('answers a NUL in a filter with 400 and in an id as an unknown id', async () => {
  const { get } = client();
  for (const field of COLUMN_FILTERS) {
    expect(await get(`/bugs?${field}=a%00`)).toEqual({ status: 400, body: { error: 'Invalid request' } });
  }
  const unknown = await get('/bugs/unknown');
  expect(unknown).toEqual({ status: 404, body: { error: 'Bug not found' } });
  expect(await get('/bugs/a%00')).toEqual(unknown);
});

it('looks up an id as it was sent when redaction makes it too long for the column', async () => {
  const findOne = vi.spyOn(db, 'findOne');
  expect(await new CatchFnService({ db }).getBug(GROWING)).toBeNull();
  expect(findOne.mock.calls.map(([{ where }]) => where[0].value)).toEqual([GROWING]);
});

it('filters by a tag with a NUL, which the column holds as hex', async () => {
  const service = new CatchFnService({ db });
  await service.createBug({ ...report, tags: ['a\0'] });
  await service.createBug({ ...report, id: 'two', tags: ['a'] });
  const findMany = vi.spyOn(db, 'findMany');
  expect((await client().get('/bugs?tag=a%00')).body.map(({ id }: { id: string }) => id)).toEqual(['one']);
  expect(findMany.mock.calls[0][0].where).toMatchObject([{ field: 'tags', value: '|6100|' }]);
});

it('asks the database for whole milliseconds only', async () => {
  const findMany = vi.spyOn(db, 'findMany');
  await new CatchFnService({ db }).createBug(report);
  for (const [query, found] of [['from=0.5&to=1.5', 1], ['from=1.1', 0], ['to=0.9', 0], ['from=-1e300&to=1e300', 1]] as const) {
    expect((await client().get(`/bugs?${query}`)).body).toHaveLength(found);
  }
  for (const [{ where }] of findMany.mock.calls) {
    for (const clause of where ?? []) expect(clause).toMatchObject({ value: expect.toSatisfy(Number.isSafeInteger) });
  }
});

it('opens a report from before redaction under the id that the list shows', async () => {
  await db.create({ model: 'catchfn_bugs', data: { ...report, id: CARD, app: 'default', receivedAt: 1, tags: '' } });
  const { get, post } = client();
  const [{ id }] = (await get('/bugs')).body;
  expect(await get(`/bugs/${id}`)).toMatchObject({ status: 200, body: { id: CARD, title: 'Bug' } });
  const masked = await post({ ...report, id: CARD, title: 'New' });
  expect(await get(`/bugs/${masked.body.id}`)).toMatchObject({ status: 200, body: { title: 'New' } });
});

it('reads a payload that the database returns decoded', async () => {
  await db.create({ model: 'catchfn_bugs', data: { ...report, app: 'default', receivedAt: 1, tags: '', payload: report } });
  expect((await client().get('/bugs/one')).body).toEqual({ ...report, receivedAt: 1 });
});

it('names distinct indexes within the 63 bytes PostgreSQL keeps', () => {
  for (const table of ['t'.repeat(63), 't'.repeat(50)]) {
    const names = getCatchFnSchema(table)[table].indexes!.map(({ name }) => name);
    expect(new Set([table, ...names]).size).toBe(6);
    expect(Math.max(...names.map((name) => name.length))).toBeLessThanOrEqual(63);
  }
  // The Python server's tests expect the same name.
  expect(getCatchFnSchema('t'.repeat(63))['t'.repeat(63)].indexes![0].name).toBe(`${'t'.repeat(41)}_fe60147e_app_time`);
});

describe('redaction', () => {
  it('redacts the Referer header as a URL', async () => {
    const headers = { Referer: `https://${USER_INFO}@example.test/a?token=${HIDDEN}&page=2` };
    await new CatchFnService({ db }).createBug({
      ...report, networkRequests: [{ url: '/a', method: 'GET', timestamp: 1, requestHeaders: headers, responseHeaders: headers }],
    });
    const text = JSON.stringify(await rows());
    expect(text).not.toContain(HIDDEN);
    expect(text).toContain('page=2');
  });

  it.each([
    ['spaces', `/a${' '.repeat(250000)}b`],
    ['sensitive parameters', `/a?${Array.from({ length: 20000 }, (_, index) => `token${index}=1`).join('&')}`],
  ])('redacts a URL with many %s in linear time', async (_name, url) => {
    const start = performance.now();
    await new CatchFnService({ db, maxPayloadSize: 2 ** 20 }).createBug({ ...report, metadata: { url } });
    // Work that grows with the square of the length takes from ten seconds to minutes here.
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it('keeps secrets out of every column and leaves the values beside them', async () => {
    const headers = { Authorization: HIDDEN, Cookie: HIDDEN, 'set-cookie': HIDDEN, Accept: 'text/html' };
    const url = `https://${USER_INFO}@example.test/a?refresh_token=${HIDDEN}&page=2`;
    const long = 'long text '.repeat(2000);
    await new CatchFnService({ db }).createBug({
      ...report,
      id: CARD,
      tags: [CARD, 'ui'],
      sessionId: CARD,
      replayId: CARD,
      app: { name: CARD },
      description: long,
      integration: { issueId: CARD, issueUrl: url },
      metadata: { apiKey: HIDDEN, note: 'kept', deep: { a: { b: { c: { d: { e: { f: 1 } } } } } }, href: 'https://EXAMPLE.test/a b' },
      networkRequests: [{ url, method: 'GET', timestamp: 1, requestHeaders: headers, responseHeaders: headers }],
      ...{ custom: { password: HIDDEN, color: 'blue' } },
    });
    const [row] = await rows();
    const text = JSON.stringify(row);
    expect(text).not.toContain(HIDDEN);
    expect(text).not.toContain(CARD);
    expect(row.tags).not.toContain(Buffer.from(CARD).toString('hex'));
    expect(new Set([row.id, row.app, row.sessionId, row.replayId, row.issueId]).size).toBe(1);
    const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
    const redacted = { Authorization: '[REDACTED]', Cookie: '[REDACTED]', 'set-cookie': '[REDACTED]', Accept: 'text/html' };
    expect(payload).toMatchObject({
      description: long,
      metadata: { apiKey: '[REDACTED]', note: 'kept', deep: { a: { b: { c: { d: { e: { f: 1 } } } } } }, href: 'https://EXAMPLE.test/a b' },
      custom: { password: '[REDACTED]', color: 'blue' },
      networkRequests: [{ url: expect.stringMatching(/^https:\/\/example\.test\/a\?refresh_token=.*REDACTED.*&page=2$/), requestHeaders: redacted, responseHeaders: redacted }],
    });
  });

  it('keeps and redacts the fields of app that the types do not name', async () => {
    const saved = await new CatchFnService({ db }).createBug({ ...report, app: { name: 'shop', ...{ build: 7, apiKey: HIDDEN } } });
    expect(saved.app).toEqual({ name: 'shop', build: 7, apiKey: '[REDACTED]' });
    expect((await rows())[0].app).toBe('shop');
  });

  it('keeps a field named __proto__ as redacted data, wherever it is', async () => {
    const extra = `"__proto__":{"note":"kept","apiKey":"${HIDDEN}"}`;
    const { get, post } = client();
    const created = await post(`{${JSON.stringify(report).slice(1, -1)},${extra},"metadata":{${extra}},"app":{"name":"shop",${extra}},
      "networkRequests":[{"url":"/a","method":"GET","timestamp":1,"requestHeaders":{"__proto__":"kept","Cookie":"${HIDDEN}"}}]}`);
    expect(created.status).toBe(201);
    const own = (value: object) => Object.getOwnPropertyDescriptor(value, '__proto__')?.value;
    for (const { body } of [created, await get('/bugs/one')]) {
      for (const part of [body, body.metadata, body.app]) expect(own(part)).toEqual({ note: 'kept', apiKey: '[REDACTED]' });
      const { requestHeaders } = body.networkRequests[0];
      expect([own(requestHeaders), requestHeaders.Cookie]).toEqual(['kept', '[REDACTED]']);
    }
    expect((await post(`{${JSON.stringify(report).slice(1, -1)},"integration":{"__proto__":1}}`)).status).toBe(400);
  });

  it('judges a name longer than the SDK serializes by its words', async () => {
    const plain = 'n'.repeat(11000);
    const sensitive = [`${plain}password`, `${'n'.repeat(995)}password${plain}`];
    const saved = await new CatchFnService({ db }).createBug({
      ...report,
      metadata: Object.fromEntries([plain, ...sensitive].map((name) => [name, HIDDEN])),
    });
    expect(Object.values(saved.metadata!)).toEqual([HIDDEN, '[REDACTED]', '[REDACTED]']);
  });

  // The cases of the Python server's tests.
  it.each([
    `/reset?token=${HIDDEN}`,
    `https://api.example/x?key=${HIDDEN}`,
    `//${USER_INFO}@example.test/api`,
    `/api#access_token=${HIDDEN}`,
    `https:///${USER_INFO}@example.test/`,
    `https:\\\\${USER_INFO}@example.test/`,
    `\u0000https:///${USER_INFO}@example.test/`,
    `https:/\t/${USER_INFO}@example.test/`,
    `/\t/${USER_INFO}@example.test/`,
    `https:${USER_INFO}@example.test/`,
    `https:${USER_INFO}@catchfn.invalid/`,
    `https:/${USER_INFO}@catchfn.invalid/`,
    `postgres://${USER_INFO}@example.test/db`,
    `ws:\\\\${USER_INFO}@example.test/`,
    `wss:${USER_INFO}@example.test/`,
    `ftp:/${USER_INFO}@example.test/`,
  ])('redacts the URL %j', async (url) => {
    const saved = await new CatchFnService({ db }).createBug({ ...report, metadata: { url } });
    expect(saved.metadata?.url).not.toContain(HIDDEN);
  });

  // The Python server's tests have the same cases.
  it.each([
    [`q=%FF&token=${HIDDEN}&r=%C0%AF`, 'q=%FF&token=%5BREDACTED%5D&r=%C0%AF'],
    [`q=a+b%20c&token=${HIDDEN}`, 'q=a+b%20c&token=%5BREDACTED%5D'],
    [`tag=1&token=${HIDDEN}&tag=2&token=${HIDDEN}`, 'tag=1&token=%5BREDACTED%5D&tag=2&token=%5BREDACTED%5D'],
    [`debug&token=${HIDDEN}&&x=`, 'debug&token=%5BREDACTED%5D&&x='],
    [`q=\u00e9 b&token=${HIDDEN}`, 'q=\u00e9 b&token=%5BREDACTED%5D'],
    [`a%2db=1=2&t%6Fken=a=${HIDDEN}`, 'a%2db=1=2&t%6Fken=%5BREDACTED%5D'],
    [`?key=kept&token=${HIDDEN}`, '?key=kept&token=%5BREDACTED%5D'],
    ['q=%FF \u00e9', 'q=%FF \u00e9'],
  ])('stores the query %j as %j', async (query, stored) => {
    const saved = await new CatchFnService({ db }).createBug({
      ...report, metadata: { url: `https://${USER_INFO}@example.test/a?${query}#top`, href: `/a?${query}` },
    });
    expect(saved.metadata).toEqual({ url: `https://example.test/a?${stored}#top`, href: `/a?${stored}` });
  });

  it.each(['https://example.test/page?debug', 'https://EXAMPLE.test', '/path?x=a%20b', 'https://app.example/open?path=C:\\dir'])(
    'stores the URL %j unchanged', async (url) => {
      const saved = await new CatchFnService({ db }).createBug({ ...report, metadata: { url } });
      expect(saved.metadata?.url).toBe(url);
    });

  it('reads a card-like id back under the id it returned', async () => {
    const { get, post } = client();
    const created = await post({ ...report, id: CARD });
    expect(created.status).toBe(201);
    expect(created.body.id).not.toBe(CARD);
    for (const id of [created.body.id, CARD]) expect(await get(`/bugs/${id}`)).toEqual({ status: 200, body: created.body });
    expect(await post({ ...report, id: CARD })).toEqual(created);
  });
});

describe('attachment URLs', () => {
  it.each([
    { url: 'https://files.example.test/a.png?X-Amz-Security-Token=capability' },
    { url: 'http://files.example.test/a@2x.png' },
    { url: 'https://[2001:db8::1]:8443/a.png' },
    { url: '/files/a.png' },
    { url: 'files/a b.png' },
    { dataUrl: 'data:image/png;base64,AAAA' },
  ])('keeps %j', async (fields) => {
    expect(await client().post({ ...report, ...attachment(fields) })).toMatchObject({ status: 201, body: attachment(fields) });
  });

  it.each([
    { url: 'javascript:alert(1)' },
    { url: 'java\nscript:alert(1)' },
    { url: ' https://files.example.test/a.png' },
    { url: 'data:image/png;base64,AAAA' },
    { url: 'file:///a.png' },
    { url: `https://${USER_INFO}@files.example.test/a.png` },
    { url: `https:///${USER_INFO}@files.example.test/a.png` },
    { url: `//${USER_INFO}@files.example.test/a.png` },
    { url: '\\\\files.example.test/a.png' },
    { url: 'https://files.example.test:65536/a.png' },
    { url: 'https://files.example.test:port/a.png' },
    { url: 'https://[::1/a.png' },
    { url: 'https://files example.test/a.png' },
    { url: '' },
    { dataUrl: 'https://files.example.test/a.png' },
    { dataUrl: 'javascript:alert(1)' },
    { dataUrl: 'data:text/plain#a,b' },
  ])('refuses %j', async (fields) => {
    expect((await client().post({ ...report, ...attachment(fields) })).status).toBe(400);
    expect(await rows()).toEqual([]);
  });
});

/** A database that compares text without case and has no exact operator, such as MySQL. */
function withoutCase(adapter: Adapter): Adapter {
  const { capabilities } = adapter;
  const fold = <T extends Parameters<Adapter['findMany']>[0]>(params: T) => {
    const app = params.where?.find((clause) => 'field' in clause && clause.field === 'app');
    return { app: app && 'value' in app ? String(app.value).toLowerCase() : undefined, rest: { ...params, where: params.where?.filter((clause) => clause !== app) } };
  };
  const matches = (row: Record<string, unknown>, app?: string) => app === undefined || String(row.app).toLowerCase() === app;
  return {
    ...adapter,
    capabilities: { ...capabilities, operations: { ...capabilities.operations, exactStringEquality: false } },
    findOne: async (params) => {
      const { app, rest } = fold(params);
      const row = await adapter.findOne<Record<string, unknown>>(rest);
      return (row && matches(row, app) ? row : null) as never;
    },
    findMany: async (params) => {
      const { app, rest: { limit, offset = 0, select: _select, ...rest } } = fold(params);
      const all = (await adapter.findMany<Record<string, unknown>>(rest)).filter((row) => matches(row, app));
      return all.slice(offset, limit === undefined ? undefined : offset + limit) as never;
    },
    deleteMany: async (params) => {
      const { app, rest } = fold(params);
      const all = (await adapter.findMany<Record<string, unknown>>(rest)).filter((row) => matches(row, app));
      return adapter.deleteMany({ model: params.model, where: [{ field: 'id', operator: 'in', value: all.map(({ id }) => id) }] });
    },
  } as Adapter;
}

/** Case-insensitive, and an old report of SHOP takes the id of `report` just before a delete. */
function takenDuringDelete(): Adapter {
  const old = withoutCase(db);
  return {
    ...old,
    deleteMany: async (params) => {
      await db.delete({ model: 'catchfn_bugs', where: [{ field: 'id', operator: 'eq', value: report.id }] });
      // The same receipt time, from a server whose clock is behind.
      await new CatchFnService({ db, app: 'SHOP', now: () => 0 }).createBug(report);
      return old.deleteMany(params);
    },
  } as Adapter;
}

describe('app scope', () => {
  it.each([['exact', (adapter: Adapter) => adapter], ['case-insensitive', withoutCase]])(
    'reads and deletes no other application in a database with %s text', async (_name, wrap) => {
      const adapter = wrap(db);
      const upper = new CatchFnService({ db: adapter, app: 'SHOP', now: () => 0 });
      const lower = new CatchFnService({ db: adapter, app: 'shop', now: () => 0 });
      for (let index = 0; index < 6; index += 1) {
        await (index % 2 ? lower : upper).createBug({ ...report, id: `bug_${index}`, timestamp: index });
      }
      const ids = async (...page: number[]) => (await lower.listBugs(...page)).map(({ id }) => id);

      expect(await lower.getBug('bug_0')).toBeNull();
      expect(await ids()).toEqual(['bug_5', 'bug_3', 'bug_1']);
      expect(await ids(2)).toEqual(['bug_5', 'bug_3']);
      expect(await ids(2, 1)).toEqual(['bug_3', 'bug_1']);
      expect(await ids(2, 3)).toEqual([]);
      expect(await new CatchFnService({ db: adapter, app: 'shop', now: () => 3 * 86400000 }).cleanup(1)).toBe(3);
      expect((await upper.listBugs()).map(({ id }) => id)).toEqual(['bug_4', 'bug_2', 'bug_0']);
    });

  it.each(['SHOP', 'shop'])('keeps a new report of %s that takes an id while cleanup deletes it', async (app) => {
    const old = withoutCase(db);
    await new CatchFnService({ db: old, app: 'shop', now: () => 0 }).createBug(report);
    const now = () => 3 * 86400000;
    const reused = {
      ...old,
      deleteMany: async (params) => {
        await db.delete({ model: 'catchfn_bugs', where: [{ field: 'id', operator: 'eq', value: report.id }] });
        await new CatchFnService({ db, app, now }).createBug(report);
        return old.deleteMany(params);
      },
    } as Adapter;
    expect(await new CatchFnService({ db: reused, app: 'shop', now }).cleanup(1)).toBe(0);
    expect(await rows()).toMatchObject([{ id: report.id, app }]);
  });

  it('deletes no old report of another application that takes an id while cleanup deletes it', async () => {
    await new CatchFnService({ db, app: 'shop', now: () => 0 }).createBug(report);
    expect(await new CatchFnService({ db: takenDuringDelete(), app: 'shop', now: () => 3 * 86400000 }).cleanup(1)).toBe(0);
    expect(await rows()).toMatchObject([{ id: report.id, app: 'SHOP' }]);
  });

  it('cleans up rows written without an app key in a case-insensitive database', async () => {
    for (const app of ['shop', 'SHOP']) {
      await db.create({ model: 'catchfn_bugs', data: { ...report, id: app, app, receivedAt: 0, tags: '' } });
    }
    expect(await new CatchFnService({ db: withoutCase(db), app: 'shop' }).cleanup(1)).toBe(1);
    expect((await rows()).map(({ id }) => id)).toEqual(['SHOP']);
  });

  it('cleans up rows whose tags are still a list or missing', async () => {
    for (const [id, tags] of [['list', ['a']], ['none', null]]) {
      await db.create({ model: 'catchfn_bugs', data: { ...report, id, app: 'shop', receivedAt: 0, tags } });
    }
    expect(await new CatchFnService({ db: withoutCase(db), app: 'shop' }).cleanup(1)).toBe(2);
  });

  it.each([['a list', ['a']], ['null', null], ['left out', undefined]])(
    'deletes no old report of another application that takes the id of a row whose tags are %s', async (_name, tags) => {
      await db.create({ model: 'catchfn_bugs', data: { ...report, app: 'shop', receivedAt: 0, ...(tags !== undefined && { tags }) } });
      expect(await new CatchFnService({ db: takenDuringDelete(), app: 'shop' }).cleanup(1)).toBe(0);
      expect(await rows()).toMatchObject([{ id: report.id, app: 'SHOP' }]);
    });

  it('cleans up every old report while another cleanup deletes some', async () => {
    const shared = withoutCase(db);
    for (let index = 0; index < 1001; index += 1) {
      await db.create({ model: 'catchfn_bugs', data: { ...report, id: `bug_${String(index).padStart(4, '0')}`, app: 'shop', receivedAt: 0, tags: '' } });
    }
    let first = true;
    const concurrent = {
      ...shared,
      findMany: async (params) => {
        const page = await shared.findMany(params);
        if (first) await db.delete({ model: 'catchfn_bugs', where: [{ field: 'id', operator: 'eq', value: 'bug_0000' }] });
        first = false;
        return page;
      },
    } as Adapter;
    await new CatchFnService({ db: concurrent, app: 'shop' }).cleanup(1);
    expect(await rows()).toEqual([]);
  });

  it('refuses a scope that the app column cannot hold', () => {
    for (const app of ['x'.repeat(201), 'a\0', 'shop\ud800', '\udc00shop']) {
      expect(() => new CatchFnService({ db, app })).toThrow(/Invalid app scope/);
    }
  });

  it.each(['shop\u{1f6d2}', 'shop\ufffd'])('accepts %j as the scope and the name of an application', async (app) => {
    const { get, post } = client({}, { app });
    const created = await post({ ...report, app: { name: app } });
    expect(created).toMatchObject({ status: 201, body: { app: { name: app } } });
    expect(await get('/bugs/one')).toEqual({ status: 200, body: created.body });
  });

  it('answers a conflict for an id that another application holds', async () => {
    await new CatchFnService({ db, app: 'SHOP' }).createBug(report);
    const unique = { ...db, create: async () => Promise.reject(new Error('unique')) } as Adapter;
    await expect(new CatchFnService({ db: unique, app: 'shop' }).createBug(report)).rejects.toThrow(CatchFnConflictError);
  });

  it('refuses a report of another application', async () => {
    const answer = await client({}, { app: 'shop' }).post({ ...report, app: { name: 'SHOP' } });
    expect(answer.status).toBe(400);
    expect(await rows()).toEqual([]);
  });
});

it('lists one report past the longest page to the service and not over HTTP', async () => {
  const service = new CatchFnService({ db });
  for (let index = 0; index < 201; index += 1) await service.createBug({ ...report, id: `bug_${index}` });
  expect(await service.listBugs(201)).toHaveLength(201);
  expect((await client().get('/bugs?limit=200')).body).toHaveLength(200);
  expect((await client().get('/bugs?limit=201')).status).toBe(400);
});

it.each([
  new SyntaxError(HIDDEN),
  new ConflictError(HIDDEN, HIDDEN),
  new PayloadTooLargeError(HIDDEN),
])('answers the fixed message when the database fails with %o', async (error) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const fail = async () => Promise.reject(error);
  db = { ...db, create: fail, findOne: fail, findMany: fail } as Adapter;
  const { get, post } = client();
  for (const answer of [await post(report), await get('/bugs/one'), await get('/bugs')]) {
    expect(answer).toEqual({ status: 500, body: { error: 'Internal Server Error' } });
  }
});

it('logs where a request failed without the values that a database error quotes', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const cause = Object.assign(new Error(`Key (id)=(${HIDDEN}) exists`), { code: '23505' });
  const fail = async () => Promise.reject(Object.assign(new Error(`insert failed, params: ${HIDDEN}\n    at ${HIDDEN}`), { cause }));
  db = { ...db, findOne: fail } as Adapter;
  expect((await client().get('/bugs/one')).status).toBe(500);
  const text = log.mock.calls.flat().join(' ');
  expect(text).toContain('Error 23505');
  expect(text).toContain('security.test.ts');
  expect(text).not.toContain(HIDDEN);
});
