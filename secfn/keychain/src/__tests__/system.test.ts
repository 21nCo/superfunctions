import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { openKeyStore } from '../index.js';

// Writes to the real key store of this computer, so it runs only when asked to.
it.runIf(process.env.SECFN_KEYCHAIN_SYSTEM_TEST === '1')('keeps entries in the key store of this computer', async () => {
  const keys = openKeyStore({ service: `secfn-keychain-test-${randomUUID()}`, timeoutMs: 20_000 });
  try {
    expect(await keys.available()).toEqual({ ok: true });
    expect(await keys.names()).toEqual([]);
    expect(await keys.get('a')).toBeNull();
    await keys.set('a', 'test-api-token');
    expect(await keys.get('a')).toBe('test-api-token');
    await keys.set('a', 'test-api-token-2');
    expect(await keys.get('a')).toBe('test-api-token-2');

    if (process.platform === 'win32') {
      // The longest value fits. One character more changes nothing, with and without an older value.
      const longest = 'test-'.repeat(256);
      await keys.set('b', longest);
      expect(await keys.get('b')).toBe(longest);
      for (const name of ['b', 'c']) {
        await expect(keys.set(name, `${longest}x`)).rejects.toMatchObject({ reason: 'failed', message: expect.stringContaining('1280 characters') });
      }
      expect(await keys.get('b')).toBe(longest);
      expect(await keys.get('c')).toBeNull();
      expect(await keys.names()).toEqual(['a', 'b']);
      expect(await keys.remove('b')).toBe(true);
    }

    expect(await keys.names()).toEqual(['a']);
    expect(await keys.remove('a')).toBe(true);
    expect(await keys.remove('a')).toBe(false);
    expect(await keys.get('a')).toBeNull();
    expect(await keys.names()).toEqual([]);
  } finally {
    for (const name of ['a', 'b', 'c']) await keys.remove(name);
  }
}, 120_000);
