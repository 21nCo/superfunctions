import { describe, expect, it } from 'vitest';
import { expectedCliMismatch, isVersionRequest } from '../expected-cli';

const pkg = { name: '@uifn/registry', version: '0.0.4' };

describe('expectedCliMismatch', () => {
  it('ignores a missing or unrelated pin', () => {
    expect(expectedCliMismatch(pkg, {})).toBeUndefined();
    expect(expectedCliMismatch(pkg, { BARE_EXPECTED_CLI: '@plugfn/cli@1.0.0' })).toBeUndefined();
  });
  it('accepts and clears a matching pin', () => {
    const env: NodeJS.ProcessEnv = { BARE_EXPECTED_CLI: '@uifn/registry@0.0.4' };
    expect(expectedCliMismatch(pkg, env)).toBeUndefined();
    expect(env.BARE_EXPECTED_CLI).toBeUndefined();
  });
  it('reports a version mismatch', () => {
    expect(expectedCliMismatch(pkg, { BARE_EXPECTED_CLI: '@uifn/registry@0.0.5' }))
      .toBe('expected @uifn/registry 0.0.5, found 0.0.4; run npx @uifn/registry@0.0.5');
  });
});

describe('isVersionRequest', () => {
  it('matches the version flags only as the first argument', () => {
    expect(isVersionRequest(['--version'])).toBe(true);
    expect(isVersionRequest(['-v'])).toBe(true);
    expect(isVersionRequest(['version'])).toBe(true);
    expect(isVersionRequest(['list', '--version'])).toBe(false);
    expect(isVersionRequest([])).toBe(false);
  });
});
