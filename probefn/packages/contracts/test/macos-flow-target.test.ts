import { describe, expect, it } from 'vitest';

import { isProbefnError } from '../src/errors.js';
import { parseMacosFlow, type MacosAppTarget } from '../src/flow.js';

function flow(target: Partial<MacosAppTarget>) {
  return { version: 1, target: { kind: 'macos-app', bundleId: 'dev.probefn.fixture', ...target }, steps: [{ command: 'app.quit' }] };
}

describe('macOS flow target', () => {
  it('refuses launch arguments together with attach without repeating them', () => {
    let error: unknown;
    try {
      parseMacosFlow(flow({ attach: true, arguments: ['--token', 'test-launch-argument'] }));
    } catch (caught) {
      error = caught;
    }
    if (!isProbefnError(error)) throw new Error('expected parseMacosFlow to throw a ProbefnError');
    expect(error.code).toBe('E_CONFIG_INVALID');
    expect(error.message).toBe('Invalid macOS flow: target.arguments: arguments cannot be combined with attach: true.');
    expect(error.details).toEqual({ issues: [{ path: 'target.arguments', message: 'arguments cannot be combined with attach: true' }] });
    const shown = `${error.message} ${JSON.stringify(error.details)}`;
    expect(shown).not.toContain('--token');
    expect(shown).not.toContain('test-launch-argument');
  });

  it.each<Partial<MacosAppTarget>>([
    { attach: true },
    { attach: true, arguments: [] },
    { attach: false, arguments: ['--demo'] },
    { arguments: ['--demo'] },
    {},
  ])('accepts the target settings %j', target => {
    const document = flow(target);
    expect(parseMacosFlow(document)).toEqual(document);
  });
});
