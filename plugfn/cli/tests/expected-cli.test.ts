import { describe, expect, it } from 'vitest';
import { expectedCliMismatch } from '../src/utils/expected-cli.js';

const pkg = { name: '@plugfn/cli', version: '0.3.1' };

describe('expectedCliMismatch', () => {
  it('passes and clears a matching expectation', () => {
    const env: NodeJS.ProcessEnv = { BARE_EXPECTED_CLI: '@plugfn/cli@0.3.1' };
    expect(expectedCliMismatch(pkg, env)).toBeUndefined();
    expect(env.BARE_EXPECTED_CLI).toBeUndefined();
  });

  it('refuses another version of this CLI', () => {
    expect(expectedCliMismatch(pkg, { BARE_EXPECTED_CLI: '@plugfn/cli@0.3.2' })).toBe(
      'expected @plugfn/cli 0.3.2, found 0.3.1; run npx @plugfn/cli@0.3.2'
    );
  });

  it('ignores an expectation for another package, and no expectation', () => {
    const env: NodeJS.ProcessEnv = { BARE_EXPECTED_CLI: '@plugfn/client@0.3.1' };
    expect(expectedCliMismatch(pkg, env)).toBeUndefined();
    expect(env.BARE_EXPECTED_CLI).toBe('@plugfn/client@0.3.1');
    expect(expectedCliMismatch(pkg, {})).toBeUndefined();
  });
});
