import { describe, expect, it } from 'vitest';
import {
  ASSERTION_HEADER,
  AUTH,
  CLIENT_HEADERS,
  PLAIN_FIELDS,
  PUBLIC,
  RESOURCE,
  callerFields,
  createHarness,
  headerEntries,
  placement
} from './gateway-harness.js';

describe('AuthFn canonical gateway inbound caller identity', () => {
  it.each([
    ['public', PUBLIC, false],
    ['AuthFn', AUTH, true],
    ['resource', RESOURCE, true]
  ])('removes the fields and keeps client headers on an allowed %s route', async (_label, path, routed) => {
    const { dispatched, resolved, send } = createHarness();

    expect((await send(path, [...CLIENT_HEADERS, ...PLAIN_FIELDS])).status).toBe(200);

    expect(dispatched).toHaveLength(1);
    expect(callerFields(dispatched[0])).toEqual([]);
    expect(headerEntries(dispatched[0])).toEqual(expect.arrayContaining(CLIENT_HEADERS));
    expect(dispatched[0].headers.has(ASSERTION_HEADER)).toBe(routed);
    // A host resolver cannot mistake a forged field for a verified one either.
    expect(resolved).toHaveLength(routed ? 1 : 0);
    expect(resolved.flatMap(callerFields)).toEqual([]);
  });

  it.each([
    ['mixed case', PLAIN_FIELDS.map(([name, value]) => [name.replace('x-authfn-caller', 'X-AuthFn-CALLER'), value])],
    ['repeated', PLAIN_FIELDS.flatMap(([name, value]) => [[name, value], [name, `${value}-again`]])],
    ['repeated in mixed case', PLAIN_FIELDS.flatMap(([name, value]) => [[name.toUpperCase(), value], [name, value]])],
    ['underscored', PLAIN_FIELDS.flatMap(([name, value]) => [[name.replaceAll('-', '_'), value], [name.replace('caller-', 'caller_'), value]])],
    ['unlisted', [['x-authfn-caller-tenant', 'forged-tenant']]]
  ] as [string, [string, string][]][])('removes %s forms on every route', async (_label, fields) => {
    for (const path of [PUBLIC, AUTH, RESOURCE]) {
      const { dispatched, send } = createHarness();
      expect((await send(path, [CLIENT_HEADERS[0], ...fields])).status).toBe(200);
      expect(dispatched).toHaveLength(1);
      expect(callerFields(dispatched[0])).toEqual([]);
    }
  });

  it.each([
    ['AuthFn', AUTH, 400],
    ['resource', RESOURCE, 401]
  ])('does not let the fields stand in for a credential on a denied %s route', async (_label, path, status) => {
    const { dispatched, resolved, send } = createHarness();

    expect((await send(path, PLAIN_FIELDS)).status).toBe(status);

    expect(resolved).toHaveLength(1);
    expect(resolved.flatMap(callerFields)).toEqual([]);
    expect(dispatched).toEqual([]);
  });

  it.each([AUTH, RESOURCE])('sends no fields to a cell that refuses the request on %s', async (path) => {
    // The gateway still trusts its cached placement; the cell sees that the identity is moving.
    const { directory, dispatched, send } = createHarness();
    expect((await send(path, CLIENT_HEADERS)).status).toBe(200);
    await directory.compareAndSet({
      identityKey: 'person:ada',
      expectedEpoch: 1,
      expectedState: 'active',
      placement: placement('us-east-1', 2, 'moving')
    });

    expect((await send(path, [...CLIENT_HEADERS, ...PLAIN_FIELDS])).status).toBe(503);

    expect(dispatched).toHaveLength(2);
    expect(dispatched.flatMap(callerFields)).toEqual([]);
  });

  it.each([AUTH, RESOURCE])('removes the fields from the retry after a stale placement on %s, body intact', async (path) => {
    const { directory, dispatched, send } = createHarness();
    expect((await send(path, CLIENT_HEADERS)).status).toBe(200);
    await directory.compareAndSet({
      identityKey: 'person:ada',
      expectedEpoch: 1,
      expectedState: 'active',
      placement: placement('eu-west-1', 2)
    });

    const response = await send(path, [...CLIENT_HEADERS, ...PLAIN_FIELDS], { method: 'POST', body: 'test-body' });

    expect(await response.json()).toEqual({ regionId: 'eu-west-1', body: 'test-body' });
    expect(dispatched).toHaveLength(3);
    expect(dispatched.flatMap(callerFields)).toEqual([]);
  });

  it('removes underscored forms of the routing fields', async () => {
    const { dispatched, send } = createHarness();

    expect((await send(AUTH, [CLIENT_HEADERS[0], ['x_authfn_routing_assertion', 'forged']])).status).toBe(200);

    expect(headerEntries(dispatched[0]).filter(([, value]) => value === 'forged')).toEqual([]);
  });
});
