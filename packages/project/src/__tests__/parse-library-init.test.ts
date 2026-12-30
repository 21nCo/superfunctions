import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLibraryInitializations } from '../source/init-calls.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('parseLibraryInitializations', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = path.join(__dirname, `parse-library-init-${Date.now()}`);
    fs.mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('resolves local config and namespace bindings through a non-canonical absolute path', () => {
    const registry = { authfn: 'authfn' };
    const config = { namespace: 'test_namespace' };
    const filePath = path.join(testDir, 'auth.ts');
    fs.writeFileSync(filePath, `const namespace = '${config.namespace}'; const config = { namespace }; authfn(config);`);
    const nonCanonical = [testDir, '..', path.basename(testDir), 'auth.ts'].join(path.sep);
    const parsed = parseLibraryInitializations(nonCanonical, registry);
    expect(parsed[0]?.config).toEqual(config);
    expect(parsed).toEqual(parseLibraryInitializations(filePath, registry));
  });

  it.each(['__proto__', '...{ __proto__ }'])(
    'evaluates %s as own data without changing the config prototype', (entry) => {
      const filePath = path.join(testDir, 'plug.ts');
      fs.writeFileSync(filePath, `const __proto__ = { namespace: 'test-namespace' }; plugFn({ ${entry} });`);
      const [{ config }] = parseLibraryInitializations(filePath, { plugFn: 'plugfn' });
      expect(Object.getPrototypeOf(config)).toBe(Object.prototype);
      expect(Object.hasOwn(config, '__proto__')).toBe(true);
      expect(config.namespace).toBeUndefined();
    },
  );

  it('skips a call without a config, with the calls inside it, and still reads the calls after it', () => {
    const filePath = path.join(testDir, 'nested.ts');
    fs.writeFileSync(filePath, `
      wrap(createExample({ name: 'inside-skipped' })).init();
      createExample({ name: 'after', nested: createExample({ name: 'inside-read' }) });
    `);
    const registry = { createExample: 'example', "wrap(createExample({ name: 'inside-skipped' })).init": 'wrapper' };
    const names = parseLibraryInitializations(filePath, registry).map(({ config }) => config.name);
    expect(names).toEqual(['after', 'inside-read']);
  });

  it('preserves function-call descriptors and evaluated arguments for authfn plugins', () => {
    const filePath = path.join(testDir, 'auth.ts');
    fs.writeFileSync(
      filePath,
      `
      import { createAuthFn, authFnPasswordPlugin, authFnApiKeyPlugin } from '@authfn/core';

      const apiKeyConfig = { secretPrefix: 'demo' };

      function createDelivery() {
        return { send: () => ({ sent: true }) };
      }

      const auth = createAuthFn({
        database: db,
        namespace: 'authfn_pw_demo',
        plugins: [
          authFnPasswordPlugin({
            requireEmailVerifiedForSignIn: true,
            otp: {
              maxAttempts: 5,
              delivery: createDelivery()
            }
          }),
          authFnApiKeyPlugin(apiKeyConfig)
        ]
      });

      export default auth;
      `
    );

    const parsed = parseLibraryInitializations(filePath, {
      createAuthFn: '@authfn/core'
    });

    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.config).toMatchObject({
      namespace: 'authfn_pw_demo',
      plugins: [
        {
          __functionCall: 'authFnPasswordPlugin',
          __args: [
            {
              requireEmailVerifiedForSignIn: true,
              otp: {
                maxAttempts: 5,
                delivery: {
                  __functionCall: 'createDelivery',
                  __args: []
                }
              }
            }
          ]
        },
        {
          __functionCall: 'authFnApiKeyPlugin',
          __args: [{ secretPrefix: 'demo' }]
        }
      ]
    });
  });
});
