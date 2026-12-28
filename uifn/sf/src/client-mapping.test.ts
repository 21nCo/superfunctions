import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createAuthFnClient } from '@authfn/client';
import { createBillFnClient } from '@billfn/client';
import { describe, expect, it } from 'vitest';
import {
  authfnActions,
  authfnCalls,
  billfnActions,
  billfnCalls,
  errorFixtures,
  prototypeFields,
  unsupportedActions,
  variantFixtures,
} from '../fixtures/client-mapping';
import { createMockSuperfunctionClients } from './index';

type Call = { request: string; args: unknown[]; reply: unknown };
type Fixture = { calls: string[]; reply: unknown; args?: unknown[]; status?: number };

const allCalls: Record<string, Call> = { ...authfnCalls, ...billfnCalls };

/** A real client whose fetch answers with `reply` and records each request line. */
function realClient(backing: 'authfn' | 'billfn', reply: unknown, status = 200) {
  const sent: string[] = [];
  const options = {
    baseUrl: 'https://example.invalid',
    fetch: (async (input: string, init: RequestInit) => {
      sent.push(`${init.method} ${new URL(input).pathname}`);
      return new Response(JSON.stringify(reply), { status });
    }) as unknown as typeof fetch,
  };
  const client = backing === 'authfn' ? createAuthFnClient(options) : createBillFnClient(options);
  return { sent, client: client as unknown as Record<string, (...args: unknown[]) => Promise<unknown>> };
}

const replies: Record<string, unknown> = Object.fromEntries(Object.entries(allCalls).map(([name, call]) => [name, call.reply]));

function resolves(value: unknown, path: string[]): boolean {
  const [head, ...rest] = path;
  if (head === undefined) return value !== undefined;
  const list = head.endsWith('[]');
  const next = (value as Record<string, unknown> | undefined)?.[list ? head.slice(0, -2) : head];
  return list ? Array.isArray(next) && next.some((item) => resolves(item, rest)) : resolves(next, rest);
}

describe('prototype to real client mapping', () => {
  it.each([
    ...Object.entries(authfnCalls).map(([name, call]) => ['authfn', name, call as Call] as const),
    ...Object.entries(billfnCalls).map(([name, call]) => ['billfn', name, call as Call] as const),
  ])('%s %s sends its request and returns its envelope', async (backing, name, call) => {
    const { client, sent } = realClient(backing, call.reply);

    await expect(client[name](...call.args)).resolves.toEqual(call.reply);
    expect(sent).toEqual([call.request]);
  });

  it.each(
    Object.entries<Fixture>({ ...variantFixtures, ...errorFixtures }).flatMap(([name, fixture]) =>
      fixture.calls.map((call) => [name, call, fixture] as const),
    ),
  )('%s from %s passes through the real client', async (_name, call, fixture) => {
    const backing = call in authfnCalls ? 'authfn' : 'billfn';
    const { client } = realClient(backing, fixture.reply, fixture.status);

    await expect(client[call](...(fixture.args ?? allCalls[call].args))).resolves.toEqual(fixture.reply);
  });

  it('maps every prototype method to fixtures that exist, and keeps the mock consumers', () => {
    const mocks = createMockSuperfunctionClients();

    for (const [actions, mock, calls] of [
      [authfnActions, mocks.authClient, authfnCalls],
      [billfnActions, mocks.billClient, billfnCalls],
    ] as const) {
      expect(Object.keys(actions).sort()).toEqual(Object.keys(mock).sort());
      for (const action of Object.values(actions)) {
        if ('unsupported' in action) continue;
        for (const call of action.calls) expect(calls).toHaveProperty(call);
        expect(existsSync(fileURLToPath(new URL(`../fixtures/${action.fixture}.fixture.json`, import.meta.url)))).toBe(true);
      }
    }
  });

  it('acts on the subscription the screen shows, not the server default', () => {
    const shown = billfnCalls.getEntitlements.reply.data.subscription.id;

    for (const call of [billfnCalls.changeSubscription, billfnCalls.cancelSubscription, billfnCalls.resumeSubscription]) {
      expect(call.args[0]).toHaveProperty('subscriptionId', shown);
    }
  });

  it('flags the actions the clients do not support', () => {
    expect(billfnActions.listInvoices).toHaveProperty('unsupported');
    expect(billfnActions.manageSubscription).toHaveProperty('unsupported', expect.stringContaining('BILL-39'));
    expect(unsupportedActions.passkeys).toContain('passkey');
  });

  it('resolves every mapped field in its reply fixture', () => {
    for (const [model, fields] of Object.entries(prototypeFields)) {
      for (const [field, source] of Object.entries(fields)) {
        if (typeof source !== 'string') continue;
        const [call, path] = source.split(':');
        expect(resolves(replies[call], path.split('.')), `${model}.${field} -> ${source}`).toBe(true);
      }
    }
  });
});
