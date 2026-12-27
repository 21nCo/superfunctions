import { describe, expect, it, vi } from 'vitest';

const calls: string[] = [];
const sdk = {
  app: {
    initializeApp: vi.fn((options: unknown, name: string) => { calls.push('init:' + name); return { options, name }; }),
    cert: vi.fn((key: unknown) => ({ key })),
    deleteApp: vi.fn(async () => { calls.push('delete'); }),
  },
  messaging: {
    getMessaging: vi.fn(() => ({
      sendEachForMulticast: async (message: { tokens: string[] }) => ({
        successCount: message.tokens.length,
        failureCount: 0,
        responses: message.tokens.map(() => ({ success: true })),
      }),
    })),
  },
};

vi.mock('#sendfn-sdk/fcm', () => ({ default: () => sdk }));

describe('FCM provider with the modular Firebase Admin API', () => {
  it('initializes, sends a multicast and deletes the app through modular entry points', async () => {
    const { FcmProvider } = await import('../src/push/fcm');
    const provider = new FcmProvider({ serviceAccountKey: { project_id: 'test-project' }, projectId: 'test-project' } as any);
    const response = await provider.sendPush({ deviceTokens: ['tok-1', 'tok-2'], title: 'Hello', body: 'World' });
    expect(response.successCount).toBe(2);
    expect(sdk.app.cert).toHaveBeenCalledWith({ project_id: 'test-project' });
    await Promise.all([provider.close(), provider.close()]);
    await provider.close();
    expect(calls.filter((call) => call === 'delete')).toHaveLength(1);
  });

  it('deletes the app when messaging cannot be created', async () => {
    const { FcmProvider } = await import('../src/push/fcm');
    sdk.messaging.getMessaging.mockImplementationOnce(() => { throw new Error('no messaging'); });
    calls.length = 0;
    expect(() => new FcmProvider({ serviceAccountKey: {} } as any)).toThrow('no messaging');
    await Promise.resolve();
    expect(calls).toContain('delete');
  });
});

describe('loadProviderSdk', () => {
  it('reports a missing modular export as a missing provider SDK', async () => {
    const { loadProviderSdk } = await import('../src/utils/provider-dependency');
    const { SendFnProviderDependencyError } = await import('../src/errors');
    const error = Object.assign(new Error('Package subpath \'./app\' is not defined by "exports" in /tmp/node_modules/firebase-admin/package.json'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    expect(() => loadProviderSdk('firebase-admin', (onError) => onError(error))).toThrow(SendFnProviderDependencyError);
    const windows = Object.assign(new Error('Package subpath \'./app\' is not defined by "exports" in C:\\app\\node_modules\\firebase-admin\\package.json'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    expect(() => loadProviderSdk('firebase-admin', (onError) => onError(windows))).toThrow(SendFnProviderDependencyError);
    expect(() => loadProviderSdk('apns2', (onError) => onError(error))).toThrow(error);
  });
});
