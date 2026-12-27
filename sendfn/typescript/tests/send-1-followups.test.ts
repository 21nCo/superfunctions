import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SendFnProviderDependencyError } from '../src/errors';
import { loadProviderSdk } from '../src/utils/provider-dependency';
import { StrongMockAdapter } from './mock-adapter';

const app = { name: 'test-app', delete: vi.fn(async () => undefined) };
const deleteApp = vi.fn(async () => undefined);

vi.mock('#sendfn-sdk/fcm', () => ({
  default: () => ({
    app: { initializeApp: () => app, cert: () => ({}), deleteApp },
    messaging: { getMessaging: () => ({}) },
  }),
}));

const fcm = { serviceAccountKey: { project_id: 'test-project' }, projectId: 'test-project' } as any;
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('FCM close', () => {
  it('shares one deletion, retries after a failure and stays closed after a success', async () => {
    const { FcmProvider } = await import('../src/push/fcm');
    const provider = new FcmProvider(fcm);
    deleteApp.mockRejectedValueOnce(new Error('transient'));

    const first = await Promise.allSettled([provider.close(), provider.close()]);
    expect(first.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(deleteApp).toHaveBeenCalledTimes(1);

    // Firebase has already unregistered the app, so the retry goes to the app itself.
    app.delete.mockRejectedValueOnce(new Error('transient again'));
    await expect(provider.close()).rejects.toThrow('transient again');
    await Promise.all([provider.close(), provider.close()]);
    await provider.close();
    expect(deleteApp).toHaveBeenCalledTimes(1);
    expect(app.delete).toHaveBeenCalledTimes(2);
  });

  it('deletes the Firebase app when a later constructor step throws', async () => {
    const { sendfn } = await import('../src/sendfn');
    const failing = { initialize: () => { throw new Error('test-initialize-failure'); } } as any;
    expect(() => sendfn({
      database: new StrongMockAdapter() as any,
      pushProviders: { ios: failing },
      push: { providers: { fcm } } as any,
    })).toThrow('test-initialize-failure');
    expect(deleteApp).toHaveBeenCalledTimes(1);
  });

  it('retries a failed Firebase rollback and preserves the constructor error', async () => {
    const { sendfn } = await import('../src/sendfn');
    const original = new Error('test-initialize-failure');
    deleteApp.mockRejectedValueOnce(new Error('test-stop-failure'));

    expect(() => sendfn({
      database: new StrongMockAdapter() as any,
      pushProviders: { ios: { initialize: () => { throw original; } } as any },
      push: { providers: { fcm } } as any,
    })).toThrow(original);
    await vi.waitFor(() => expect(app.delete).toHaveBeenCalledTimes(1));
    expect(deleteApp).toHaveBeenCalledTimes(1);
  });
});

describe('provider SDK errors', () => {
  const report = (error: Error) => {
    try {
      loadProviderSdk('firebase-admin', (onError) => onError(error));
    } catch (thrown) {
      return thrown as SendFnProviderDependencyError;
    }
    throw new Error('expected loadProviderSdk to throw');
  };

  it('names the entry point an installed package lacks and keeps the original error', () => {
    const original = Object.assign(
      new Error('Package subpath \'./app\' is not defined by "exports" in /tmp/node_modules/firebase-admin/package.json'),
      { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' },
    );
    const error = report(original);
    expect(error).toBeInstanceOf(SendFnProviderDependencyError);
    expect(error.message).toContain('has no firebase-admin/app entry point');
    expect(error.message).not.toContain('npm install');
    expect(error.cause).toBe(original);
  });

  it('still says to install a package that is missing', () => {
    const original = Object.assign(new Error("Cannot find module 'firebase-admin/app'"), { code: 'MODULE_NOT_FOUND' });
    const error = report(original);
    expect(error.message).toContain('npm install firebase-admin');
    expect(error.cause).toBe(original);
  });

  it('names a missing CommonJS entry point and says to install or upgrade', () => {
    const original = Object.assign(new Error("Cannot find module 'firebase-admin/messaging'"), { code: 'MODULE_NOT_FOUND' });
    const error = report(original);
    expect(error.message).toContain('firebase-admin/messaging entry point');
    expect(error.message).toContain('Install or upgrade');
    expect(error.cause).toBe(original);
  });
});

describe('package metadata and documentation', () => {
  const packageJson = JSON.parse(read('../package.json'));
  const documents = {
    readme: read('../README.md'),
    providers: read('../../docs/content/docs/providers.md'),
    reference: read('../../docs/content/docs/reference/typescript.md'),
  };

  it('maps the edge entry for legacy type resolution', () => {
    expect(packageJson.typesVersions['*'].edge).toEqual([packageJson.exports['./edge'].types.replace('./', '')]);
  });

  it.each(Object.entries(documents))('pins every firebase-admin install in %s', (_name, text) => {
    const installs = text.match(/npm install [^\n`]*firebase-admin\S*/g) ?? [];
    expect(installs.length).toBeGreaterThan(0);
    for (const install of installs) expect(install).toMatch(/firebase-admin@\^1[24](?=\s|`|$)/);
  });

  it.each([['readme', documents.readme], ['reference', documents.reference]])('names the installed Express adapter version in %s', (_name, text) => {
    const [, installed] = /@superfunctions\/http-express@(\d+\.\d+\.\d+)/.exec(text) ?? [];
    const named = [...text.matchAll(/adapter\s+(\d+\.\d+\.\d+)/gi)].map(([, version]) => version);
    expect(installed).toBeDefined();
    expect(named).toEqual([installed, installed]);
  });

  it.each(Object.entries(documents))('says what Firebase Admin 14 needs in %s', (_name, text) => {
    expect(text).toMatch(/firebase-admin@\^14`[^|]*?needs\s+Node\.js 22/);
    expect(text).toMatch(/firebase-admin@\^14`[^|]*?release after 0\.0\.8/);
  });

  it.each([['readme', documents.readme], ['reference', documents.reference]])('separates 0.0.8 from later releases in %s', (_name, text) => {
    expect(text).toMatch(/\*\*After 0\.0\.8, or built from source:\*\* the schemas come from `zod\/v3`/);
    expect(text).toMatch(/\*\*In 0\.0\.8:\*\* the schemas come from SendFn's own zod 3/);
    expect(text).toContain('After 0.0.8, or built from source, every route accepts request bodies up to');
  });

  it('documents the zod contract and the minimum release for the Cloudflare provider', () => {
    for (const text of [documents.readme, documents.reference]) expect(text).toContain('zod/v3');
    expect(documents.readme).toContain('From `sendfn` 0.0.8, `sendfn/edge` ships');
  });
});
