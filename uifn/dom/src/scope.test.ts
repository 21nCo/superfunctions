import { createUIFnEnvironment, type UIFnEnvironment } from '@uifn/core/environment';
import { describe, expect, it } from 'vitest';
import { createUIFnDomScope } from './scope';

function documentDouble(): Document {
  const document = {
    nodeType: 9,
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    defaultView: {},
  };
  return document as unknown as Document;
}

function scopeIdOf(root: Document, environment?: UIFnEnvironment): string {
  const scope = createUIFnDomScope({ root, environment });
  const { scopeId } = scope.environment;
  scope.destroy();
  return scopeId;
}

describe('DOM scope identity', () => {
  it.each<[string, UIFnEnvironment | undefined]>([
    ['no environment', undefined],
    ['an environment without an ID source', { locale: 'de-DE' }],
    ['an empty scopeId', { scopeId: '' }],
  ])('gives every scope created with %s its own scopeId, across documents too', (_label, environment) => {
    const page = documentDouble();
    const scopeIds = [page, page, documentDouble()].map((root) => scopeIdOf(root, environment));
    expect(new Set(scopeIds).size).toBe(3);
    for (const scopeId of scopeIds) expect(scopeId).toMatch(/^uifn-dom-\d+$/);
  });

  it.each([
    ['raw', { scopeId: 'account' }],
    ['resolved', createUIFnEnvironment({ scopeId: 'account' })],
  ])('keeps the ID source of a %s environment', (_label, environment) => {
    const scope = createUIFnDomScope({ root: documentDouble(), environment });
    expect(scope.environment.scopeId).toBe('account');
    expect(scope.environment.generateId('trigger')).toBe('account-trigger-1');
    scope.destroy();
  });
});
