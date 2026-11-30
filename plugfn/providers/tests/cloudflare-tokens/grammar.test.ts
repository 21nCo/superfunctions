import { describe, expect, it } from 'vitest';
import { ScopeError } from '@plugfn/core/scopes';
import { createCloudflareTokenScopeGrammar } from '../../src/cloudflare-tokens/index.js';
import { ACCOUNT, CATALOGUE, cfId, GROUPS, OTHER_ACCOUNT, PARENT_SCOPE, PARENT_TOKEN, ZONE_A, ZONE_B } from './helpers.js';

const grammar = createCloudflareTokenScopeGrammar(CATALOGUE);

describe('Cloudflare token scope grammar', () => {
  it('accepts a child scope inside the parent and returns a frozen snapshot of exactly it', () => {
    const decision = grammar.isSubset(
      { account: ACCOUNT, permissionGroups: [GROUPS.dnsRead], zones: [ZONE_A, ZONE_A], workersScripts: ['omr-build'], lifetime: 900 },
      PARENT_SCOPE,
    );
    expect(decision.ok).toBe(true);
    expect(Object.isFrozen(decision.scope)).toBe(true);
    expect({ ...decision.scope }).toEqual({ account: [ACCOUNT], permissionGroups: [GROUPS.dnsRead], zones: [ZONE_A], workersScripts: ['omr-build'], lifetime: 900 });
  });

  it.each([
    ['a permission group the parent lacks', { permissionGroups: [GROUPS.workersWrite] }, 'not_in_envelope', 'permissionGroups'],
    ['a script outside the parent glob', { permissionGroups: [GROUPS.scriptWrite], workersScripts: ['prod-api'] }, 'not_in_envelope', 'workersScripts'],
    ['another account', { account: OTHER_ACCOUNT, permissionGroups: [GROUPS.dnsRead] }, 'not_in_envelope', 'account'],
    ['a longer lifetime', { permissionGroups: [GROUPS.dnsRead], lifetime: 7200 }, 'exceeds_envelope', 'lifetime'],
  ])('refuses %s', (_label, change, code, dimension) => {
    const decision = grammar.isSubset({ account: ACCOUNT, lifetime: 900, ...change }, PARENT_SCOPE);
    expect(decision.ok).toBe(false);
    expect(decision.violations.map((v) => [v.code, v.dimension])).toContainEqual([code, dimension]);
  });

  it('covers a narrower parent only with what it names: exact zones and a script prefix', () => {
    const parent = { account: ACCOUNT, permissionGroups: [GROUPS.dnsRead], zones: [ZONE_A], lifetime: 600 };
    expect(grammar.isSubset({ account: ACCOUNT, permissionGroups: [GROUPS.dnsRead], zones: [ZONE_A], lifetime: 600 }, parent).ok).toBe(true);
    expect(grammar.isSubset({ account: ACCOUNT, permissionGroups: [GROUPS.dnsRead], zones: [ZONE_B], lifetime: 600 }, parent).ok).toBe(false);
    expect(grammar.isSubset({ account: ACCOUNT, permissionGroups: [GROUPS.dnsRead], zones: ['*'], lifetime: 600 }, parent).ok).toBe(false);
  });

  it.each([
    ['a permission group outside the catalogue', { permissionGroups: [cfId(0xdead)] }],
    ['an unknown field', { permission_groups: [GROUPS.dnsRead] }],
    ['two accounts', { account: [ACCOUNT, OTHER_ACCOUNT] }],
    ['an upper-case account ID', { account: ACCOUNT.toUpperCase() }],
    ['a zone that is not an ID', { zones: ['example.com'] }],
    ['a script name with a slash', { workersScripts: ['a/b'] }],
    ['a glob in the middle', { workersScripts: ['omr-*-x'] }],
    ['a lifetime under a minute', { lifetime: 59 }],
    ['a lifetime over a day', { lifetime: 86_401 }],
    ['no lifetime', { lifetime: undefined }],
  ])('does not normalise %s', (_label, change) => {
    const result = grammar.normalize({ account: ACCOUNT, lifetime: 900, ...change } as never);
    expect(result.ok).toBe(false);
    expect(result.violations[0]?.code).toBe('malformed');
  });

  it('classifies each permission group read or write from the catalogue, and nothing else as risky', () => {
    expect(grammar.classifyRisk({ account: ACCOUNT, permissionGroups: [GROUPS.dnsRead, GROUPS.accountRead], zones: [ZONE_A], lifetime: 900 })).toBe('read');
    expect(grammar.classifyRisk({ account: ACCOUNT, permissionGroups: [GROUPS.dnsRead, GROUPS.dnsWrite], zones: [ZONE_A], lifetime: 900 })).toBe('write');
    expect(grammar.classifyRisk({ account: ACCOUNT, zones: ['*'], workersScripts: ['*'], lifetime: 900 })).toBe('read');
  });

  it('rejects a catalogue entry that is not a 32-hex ID classified read or write on a known resource', () => {
    expect(() => createCloudflareTokenScopeGrammar({ 'Zone Read': { access: 'read', resource: 'zone' } })).toThrow(TypeError);
    expect(() => createCloudflareTokenScopeGrammar({ [cfId(1)]: { access: 'admin', resource: 'zone' } } as never)).toThrow(TypeError);
    expect(() => createCloudflareTokenScopeGrammar({ [cfId(1)]: { access: 'read', resource: 'user' } } as never)).toThrow(TypeError);
    expect(() => createCloudflareTokenScopeGrammar({})).toThrow(TypeError);
  });

  it('keeps its own frozen copy of the catalogue', () => {
    const catalogue = { [cfId(1)]: { access: 'read' as const, resource: 'zone' as const } };
    const own = createCloudflareTokenScopeGrammar(catalogue);
    catalogue[cfId(1)].access = 'write' as never;
    expect(own.permissionGroups[cfId(1)]).toEqual({ access: 'read', resource: 'zone' });
    expect(Object.isFrozen(own.permissionGroups)).toBe(true);
    expect(own.classifyRisk({ account: ACCOUNT, permissionGroups: [cfId(1)], lifetime: 60 })).toBe('read');
  });
});

describe('Cloudflare token scope grammar: an unreadable catalogue', () => {
  const boom = (): Error => new Error(`boom ${PARENT_TOKEN}`);
  it.each([
    ['a catalogue proxy whose keys throw', () => new Proxy({}, { ownKeys: () => { throw boom(); } })],
    ['an entry whose access getter throws', () => ({ ...CATALOGUE, [GROUPS.accountRead]: { get access(): never { throw boom(); }, resource: 'account' } })],
    ['an entry whose resource getter throws', () => ({ ...CATALOGUE, [GROUPS.accountRead]: { access: 'read', get resource(): never { throw boom(); } } })],
  ])('raises the fixed invalid-catalogue TypeError, with no cause, for %s', (_label, catalogue) => {
    let thrown: unknown;
    try {
      createCloudflareTokenScopeGrammar(catalogue() as never);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TypeError);
    const error = thrown as TypeError;
    expect(error.message).toMatch(/^permissionGroups must map 32-character hexadecimal IDs/);
    expect(error.cause).toBeUndefined();
    for (const text of [error.message, String(error.stack), JSON.stringify(error)]) {
      expect(text).not.toContain(PARENT_TOKEN);
      expect(text).not.toContain('boom');
    }
  });
});

describe('Cloudflare token scope grammar: classification errors carry no cause', () => {
  const boom = (): Error => new Error(`boom ${PARENT_TOKEN}`);
  const grammar = createCloudflareTokenScopeGrammar(CATALOGUE);
  const throwingLifetime = () => ({ account: ACCOUNT, permissionGroups: [cfId(1)], get lifetime(): never { throw boom(); } });

  const expectClean = (error: Error) => {
    expect(error.cause).toBeUndefined();
    expect(Object.hasOwn(error, 'cause') ? error.cause : undefined).toBeUndefined();
    for (const text of [error.message, String(error.stack), JSON.stringify(error)]) {
      expect(text).not.toContain(PARENT_TOKEN);
      expect(text).not.toContain('boom');
    }
  };

  it.each([
    ['classifyRisk with a throwing input getter', () => grammar.classifyRisk(throwingLifetime() as never), 'Scope request for "cloudflare" does not fit the grammar'],
    ['classifyScope with a value it never returned', () => grammar.classifyScope(throwingLifetime() as never), 'Scope grammar "cloudflare": classifyScope accepts only a scope this grammar returned'],
  ])('raises a ScopeError with the fixed message and no cause from %s', (_label, call, message) => {
    let thrown: unknown;
    try {
      call();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ScopeError);
    expect((thrown as ScopeError).message).toBe(message);
    expectClean(thrown as ScopeError);
  });

  it('keeps the violations of a request that does not fit', () => {
    let thrown: unknown;
    try {
      grammar.classifyRisk(throwingLifetime() as never);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ScopeError).violations.map((v) => v.code)).toEqual(['malformed']);
  });

  it('never rethrows a captured catalogue error a later catalogue mutated and threw again', () => {
    let captured: unknown;
    try {
      createCloudflareTokenScopeGrammar({} as never);
    } catch (error) {
      captured = error;
    }
    expect(captured).toBeInstanceOf(TypeError);
    Object.defineProperty(captured, 'cause', { value: boom(), enumerable: true });
    let thrown: unknown;
    try {
      createCloudflareTokenScopeGrammar(new Proxy({}, { ownKeys: () => { throw captured; } }) as never);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown).not.toBe(captured);
    expect((thrown as TypeError).message).toBe('permissionGroups must list at least one permission group');
    expectClean(thrown as TypeError);
  });
});
