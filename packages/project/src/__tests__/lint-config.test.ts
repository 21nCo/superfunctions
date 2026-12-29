import { describe, expect, it } from 'vitest';
import { validateLintConfig, type LintConfig } from '../index.js';

const config = {
  adopt: ['webhooks', { fn: 'queue', paths: ['packages/domain/**'] }, { fn: 'uifn' }],
  decline: { searchfn: { reason: 'Custom retrieval' }, middleware: { issue: 'SFNS-357' } },
  scopes: { authfn: ['services/account/**'] },
  adapterDirs: ['packages/db/src/adapters/**'],
  allow: { 'db/no-raw-driver-imports': ['scripts/migrate/**'] },
  exceptions: [
    { rule: 'middleware/no-rate-limit-tables', paths: ['src/rate-limit.ts'], issue: 'SFNS-357', expires: '2028-02-29' },
    { rule: 'db/no-raw-driver-imports', paths: ['src/migrate.ts'], issue: 'SFNS-357' },
  ],
  rules: { 'middleware/no-hand-rolled-limiter': 'warn', 'queue/no-queue-tables': 'off' },
  ratchet: { scope: 'adopted', baseline: '.superfunctions/lint-baseline.json' },
  versionLag: { maxMinorsBehind: 0, ignore: ['@mdfn/*'] },
  packs: ['@uifn/lint'],
} satisfies LintConfig;

describe('validateLintConfig', () => {
  it.each([undefined, {}, config])('accepts %j', input => {
    expect(validateLintConfig(input)).toEqual([]);
  });

  it.each([
    [null, '/lint'],
    [[], '/lint'],
    [new Date(0), '/lint'],
    [{ adopt: 'webhooks' }, '/lint/adopt'],
    [{ adopt: [''] }, '/lint/adopt/0'],
    [{ adopt: [{}] }, '/lint/adopt/0/fn'],
    [{ adopt: [{ fn: 'queue', paths: [7] }] }, '/lint/adopt/0/paths/0'],
    [{ decline: ['searchfn'] }, '/lint/decline'],
    [{ decline: { searchfn: {} } }, '/lint/decline/searchfn'],
    [{ decline: { searchfn: { reason: false } } }, '/lint/decline/searchfn/reason'],
    [{ decline: { searchfn: { issue: 'no issue' } } }, '/lint/decline/searchfn/issue'],
    [{ scopes: { authfn: 'server/**' } }, '/lint/scopes/authfn'],
    [{ adapterDirs: [false] }, '/lint/adapterDirs/0'],
    [{ allow: { 'db/no-raw-driver-imports': [false] } }, '/lint/allow/db~1no-raw-driver-imports/0'],
    [{ exceptions: [{}] }, '/lint/exceptions/0/rule'],
    [{ exceptions: [{ ...config.exceptions[0], paths: 'src/**' }] }, '/lint/exceptions/0/paths'],
    [{ exceptions: [{ ...config.exceptions[0], issue: undefined }] }, '/lint/exceptions/0/issue'],
    [{ exceptions: [{ ...config.exceptions[0], issue: 'see SFNS-357' }] }, '/lint/exceptions/0/issue'],
    [{ exceptions: [{ ...config.exceptions[0], expires: '2027-02-29' }] }, '/lint/exceptions/0/expires'],
    [{ rules: { 'test/rule~1': 'warning' } }, '/lint/rules/test~1rule~01'],
    [{ ratchet: { scope: 'changed' } }, '/lint/ratchet/scope'],
    [{ ratchet: { baseline: true } }, '/lint/ratchet/baseline'],
    [{ versionLag: { maxMinorsBehind: -1 } }, '/lint/versionLag/maxMinorsBehind'],
    [{ versionLag: { maxMinorsBehind: 0.5 } }, '/lint/versionLag/maxMinorsBehind'],
    [{ versionLag: { ignore: [null] } }, '/lint/versionLag/ignore/0'],
    [{ packs: [42] }, '/lint/packs/0'],
  ])('reports invalid values at their JSON Pointer (%j)', (input, path) => {
    expect(validateLintConfig(input)).toContainEqual({ path, message: expect.any(String) });
  });

  it('validates exception entries even when the array overrides entries()', () => {
    const exceptions = Object.assign([{ ...config.exceptions[0], issue: undefined }], {
      entries: () => [].entries(),
    });
    expect(validateLintConfig({ exceptions })).toEqual([
      { path: '/lint/exceptions/0/issue', message: expect.any(String) },
    ]);
  });

  it('names unknown keys and reports errors together', () => {
    expect(validateLintConfig({
      packz: [],
      adopt: [{ fn: 'queue', 'path~/': [] }],
      packs: 42,
    })).toEqual([
      { path: '/lint/packz', message: expect.stringContaining('packz') },
      { path: '/lint/adopt/0/path~0~1', message: expect.stringContaining('path~/') },
      { path: '/lint/packs', message: 'Expected an array.' },
    ]);
  });
});
