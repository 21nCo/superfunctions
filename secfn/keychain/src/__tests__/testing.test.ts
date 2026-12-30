import { describe, expect, it } from 'vitest';
import { KeyStoreError, type KeyStoreReason } from '../errors.js';
import { createMemoryKeyStore } from '../testing.js';

describe('createMemoryKeyStore', () => {
  it('works like a store', async () => {
    const store = createMemoryKeyStore({ entries: { b: 'test-1' } });
    expect(await store.available()).toEqual({ ok: true });
    await store.set('a', 'test-2');
    await store.set('b', 'test-3');
    expect(await store.get('b')).toBe('test-3');
    expect(await store.get('c')).toBeNull();
    expect(await store.names()).toEqual(['a', 'b']);
    expect(await store.remove('b')).toBe(true);
    expect(await store.remove('b')).toBe(false);
    await expect(store.set('', 'test-4')).rejects.toBeInstanceOf(KeyStoreError);
  });

  it.each([
    ['unavailable', 'unavailable'], ['locked', 'locked'], ['refused', 'locked'], ['failed', 'unavailable'],
  ] satisfies [KeyStoreReason, string][])('fails with %s when told to', async (reason, availableReason) => {
    const asked: unknown[] = [];
    const store = createMemoryKeyStore({ entries: { a: 'test-1' }, fail: (...call) => { asked.push(call); return reason; } });
    expect(await store.available()).toEqual({ ok: false, reason: availableReason });
    for (const call of [store.get('a'), store.set('a', 'test-2'), store.remove('a'), store.names()]) {
      await expect(call).rejects.toMatchObject({ name: 'KeyStoreError', reason });
    }
    expect(asked).toEqual([['available'], ['get', 'a'], ['set', 'a'], ['remove', 'a'], ['names']]);
  });
});
