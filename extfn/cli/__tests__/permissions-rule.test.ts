import { describe, expect, it } from 'vitest';

import { permissionsRule } from '../src/scan/rules/permissions.js';

function evaluate(manifest: Record<string, unknown>) {
  return permissionsRule.evaluate({
    target: 'chromium-mv3',
    outputDir: 'dist/chromium-mv3',
    manifestPath: 'dist/chromium-mv3/manifest.json',
    manifest,
    files: [],
  });
}

describe('permissions rule', () => {
  it.each([
    '<all_urls>',
    '*://*/*',
    'https://*/*',
    'http://*/*',
    'https://*/',
    'https://*/api/*',
    'https://*:*/*',
    'http://*:*/*',
    '*://*:*/*',
  ])('warns once about the broad host permission %s', (entry) => {
    const finding = expect.objectContaining({
      ruleId: 'SCAN-PERM-001',
      severity: 'warning',
      file: 'manifest.json',
      message:
        'Host permission scope is broad; prefer optional permissions or activeTab where possible.',
    });

    expect(evaluate({ host_permissions: [entry] })).toEqual([finding]);
    expect(
      evaluate({ host_permissions: ['https://example.test/*', entry, entry] })
    ).toEqual([finding]);
  });

  it.each([
    'https://example.test/*',
    '*://*.example.test/*',
    'https://example.test/https://*/*',
    'https://*:8443/*',
    'https://*',
    'https://*:*',
    'file:///*',
    'ws://*/*',
  ])('does not warn about the host permission %s', (entry) => {
    expect(evaluate({ host_permissions: [entry] })).toEqual([]);
  });

  it.each([
    ['optional host permissions', { optional_host_permissions: ['https://*/*'] }],
    [
      'content script matches',
      { content_scripts: [{ matches: ['https://*/*'], js: ['content.js'] }] },
    ],
  ])('does not read %s', (_name, manifest) => {
    expect(evaluate(manifest)).toEqual([]);
  });
});
