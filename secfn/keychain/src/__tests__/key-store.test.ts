import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeyStoreError, openKeyStore } from '../index.js';
import { Library } from '../library.js';
import { createKeyStore } from '../store.js';
import { fakeKeyring, libraryError } from './helpers.js';

const failure = (reason: string) => expect.objectContaining({ name: 'KeyStoreError', reason });

afterEach(() => { vi.useRealTimers(); });

describe('entries', () => {
  it('saves, reads, replaces, lists and removes', async () => {
    const store = fakeKeyring().open();
    expect(await store.get('b')).toBeNull();
    expect(await store.names()).toEqual([]);
    await store.set('b', 'test-secret-1');
    await store.set('a', 'test-secret-a');
    await store.set('b', 'test-secret-2');
    expect(await store.get('b')).toBe('test-secret-2');
    expect(await store.names()).toEqual(['a', 'b']);
    expect(await store.remove('b')).toBe(true);
    expect(await store.remove('b')).toBe(false);
    expect(await store.get('b')).toBeNull();
    expect(await store.names()).toEqual(['a']);
  });

  it('keeps services apart', async () => {
    const fake = fakeKeyring();
    await fake.open({ service: 'one' }).set('a', 'test-secret');
    expect(await fake.open({ service: 'two' }).get('a')).toBeNull();
    expect(await fake.open({ service: 'two' }).names()).toEqual([]);
  });

  it('returns names only, although the library lists the secrets', async () => {
    const store = fakeKeyring().open();
    await store.set('a', 'test-secret');
    expect(inspect(await store.names())).not.toContain('test-secret');
  });

  it('always pins Linux to the Secret Service', async () => {
    const fake = fakeKeyring('linux');
    const store = fake.open();
    await store.available();
    await store.set('a', 'test-secret');
    await store.get('a');
    await store.names();
    await store.remove('a');
    expect(fake.options).toHaveLength(5);
    for (const options of fake.options) expect(options).toEqual({ linux: { store: 'secret-service' } });
  });
});

describe('available', () => {
  it('answers ok and writes nothing', async () => {
    const fake = fakeKeyring();
    expect(await fake.open().available()).toEqual({ ok: true });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatch(/^get secfn-keychain-probe-/u);
    expect(fake.entries.size).toBe(0);
  });

  it.each([
    ['Secret Service: object locked', 'locked'],
    ['Secret Service: unlock prompt was dismissed', 'locked'],
    ['A default keychain could not be found.', 'unavailable'],
    ['something else', 'unavailable'],
  ])('says of "%s": %s', async (text, reason) => {
    const fake = fakeKeyring();
    fake.state.during = () => { throw libraryError('Platform failure', text); };
    expect(await fake.open().available()).toEqual({ ok: false, reason });
  });
});

describe('loading', () => {
  it('loads at the first call, once', async () => {
    const fake = fakeKeyring();
    const store = fake.open();
    expect(fake.state.loads).toBe(0);
    await store.get('a');
    await fake.open({ service: 'other' }).get('a');
    expect(fake.state.loads).toBe(1);
  });

  it.each(['darwin', 'freebsd'] as const)('is unavailable when the library cannot be used (%s)', async (platform) => {
    const load = vi.fn(async () => { throw new Error('Cannot find native binding'); });
    const store = createKeyStore({ service: 'test-service' }, new Library(platform, load));
    expect(await store.available()).toEqual({ ok: false, reason: 'unavailable' });
    for (const call of [store.get('a'), store.set('a', 'test-secret'), store.remove('a'), store.names()]) {
      await expect(call).rejects.toEqual(failure('unavailable'));
    }
    expect(load).toHaveBeenCalledTimes(platform === 'freebsd' ? 0 : 1);
  });

  it.each([['linux', 'unavailable'], ['darwin', 'failed'], ['win32', 'failed']] as const)(
    'on %s, an entry that cannot be opened is %s',
    async (platform, reason) => {
      const fake = fakeKeyring(platform);
      fake.state.construct = () => { throw libraryError('Platform failure', 'DBus error: no such name'); };
      await expect(fake.open().get('a')).rejects.toEqual(failure(reason));
    },
  );
});

describe('reasons', () => {
  it.each([
    ['Platform failure', 'User canceled the operation.', 'refused'],
    ['Platform failure', 'A default keychain could not be found.', 'unavailable'],
    ["Couldn't access platform storage", 'No keychain is available. You may need to restart your computer.', 'unavailable'],
    ["Couldn't access platform storage", 'The specified keychain could not be found.', 'unavailable'],
    ["Couldn't access platform storage", 'The specified keychain is not a valid keychain file.', 'unavailable'],
    ["Couldn't access platform storage", 'Windows ERROR_NO_SUCH_LOGON_SESSION', 'unavailable'],
    ["Couldn't access platform storage", 'Secret Service: unlock prompt was dismissed', 'refused'],
    ["Couldn't access platform storage", 'Secret Service: object locked', 'locked'],
    ['Platform failure', 'No DBus session or Secret Service provider found', 'unavailable'],
    ['zbus error', 'org.freedesktop.Secret.Error.IsLocked: locked', 'locked'],
    // More than one situation has these texts.
    ['Platform failure', 'The user name or passphrase you entered is not correct.', 'failed'],
    ['Platform failure', 'User interaction is not allowed.', 'failed'],
    ["Couldn't access platform storage", 'This keychain cannot be modified.', 'failed'],
    ['Platform failure', 'Vorgang wurde durch Benutzer:in abgebrochen.', 'failed'],
  ])('%s: %s -> %s', async (prefix, text, reason) => {
    const fake = fakeKeyring();
    fake.state.during = () => { throw libraryError(prefix, text); };
    const store = fake.open();
    for (const call of [() => store.get('a'), () => store.set('a', 'test-secret'), () => store.remove('a'), () => store.names()]) {
      await expect(call()).rejects.toEqual(failure(reason));
    }
  });

  it.each([
    ['prompt dismissed', 'SS error: prompt dismissed', 'refused'],
    ['object locked', 'SS Error: object locked', 'locked'],
    ['no provider', 'no secret service provider or dbus session found', 'unavailable'],
  ])('knows the texts of the Linux list: %s', async (_, text, reason) => {
    const fake = fakeKeyring('linux');
    fake.state.during = (operation) => { if (operation === 'list') throw new Error(text); };
    await expect(fake.open().names()).rejects.toEqual(failure(reason));
  });

  it.each([['a text', 'boom'], ['nothing', undefined], ['an error that cannot be read', new Proxy(new Error('x'), { get() { throw new Error('y'); } })]])(
    'is failed when the library throws %s',
    async (_, thrown) => {
      const fake = fakeKeyring();
      fake.state.during = () => { throw thrown; };
      await expect(fake.open().get('a')).rejects.toEqual(failure('failed'));
    },
  );

  it('goes on after a failure', async () => {
    const fake = fakeKeyring();
    fake.state.during = () => { throw new Error('once'); };
    const store = fake.open();
    await expect(store.get('a')).rejects.toEqual(failure('failed'));
    fake.state.during = undefined;
    expect(await store.get('a')).toBeNull();
  });
});

describe('secrecy', () => {
  const secret = 'test-secret-that-must-not-leak';

  it.each([
    ['while it runs', (fake: ReturnType<typeof fakeKeyring>, error: Error) => { fake.state.during = () => { throw error; }; }],
    ['while it opens', (fake: ReturnType<typeof fakeKeyring>, error: Error) => { fake.state.construct = () => { throw error; }; }],
  ])('drops a library error that holds the secret, thrown %s', async (_, arrange) => {
    const fake = fakeKeyring();
    arrange(fake, Object.assign(libraryError(`Bad value ${secret}`, `cause ${secret}`), { password: secret }));
    const store = fake.open();
    for (const call of [store.set('a-name', secret), store.get('a-name'), store.remove('a-name'), store.names()]) {
      const error = await call.then(() => { throw new Error('expected a failure'); }, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(KeyStoreError);
      const { message, stack, cause } = error as KeyStoreError;
      expect(cause).toBeUndefined();
      expect(Object.getOwnPropertyNames(error).sort()).toEqual(['message', 'reason', 'stack']);
      for (const text of [message, stack, String(error), JSON.stringify(error), inspect(error, { showHidden: true, depth: null })]) {
        expect(text).not.toContain(secret);
        expect(text).not.toContain('Bad value');
      }
    }
  });

  it('does not repeat a secret or name it refuses', async () => {
    const store = fakeKeyring('win32').open();
    const errors = await Promise.all([
      store.set('a', secret.repeat(100)), store.set('a', `${secret}\ud800`), store.set(`${secret}\n`, 'test-secret'),
    ].map((call) => call.then(() => undefined, (error: unknown) => error)));
    for (const error of errors) {
      expect(error).toEqual(failure('failed'));
      expect(inspect(error)).not.toContain(secret);
    }
  });
});

describe('one call at a time', () => {
  it('never overlaps, also between services, and keeps the order', async () => {
    const fake = fakeKeyring();
    const [one, two] = [fake.open({ service: 'one' }), fake.open({ service: 'two' })];
    await Promise.all([one.set('a', 'test-1'), two.set('b', 'test-2'), one.get('a'), two.names(), one.remove('a')]);
    expect(fake.state.mostAtOnce).toBe(1);
    expect(fake.calls.filter((call) => !call.includes('probe'))).toEqual(['set a', 'set b', 'get a', 'list', 'remove a']);
  });

  it('answers locked after the time is over, until the old call has ended', async () => {
    vi.useFakeTimers();
    const fake = fakeKeyring();
    let finish!: () => void;
    fake.state.during = () => new Promise<void>((resolve) => { finish = resolve; });
    const store = fake.open();
    const hanging = expect(store.set('a', 'test-secret')).rejects.toEqual(failure('locked'));
    const waiting = expect(store.get('b')).rejects.toEqual(failure('locked'));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fake.calls).toEqual(['set a']);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([hanging, waiting]);

    // At once: no timer runs here.
    await expect(store.get('c')).rejects.toEqual(failure('locked'));
    await expect(fake.open({ service: 'other' }).names()).rejects.toEqual(failure('locked'));
    expect(await store.available()).toEqual({ ok: false, reason: 'locked' });
    expect(fake.calls).toEqual(['set a']);

    fake.state.during = undefined;
    finish();
    await vi.advanceTimersByTimeAsync(0);
    // The person said yes after all: the late write counts, and the store works again.
    expect(await store.get('a')).toBe('test-secret');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start the list when the time was over during the probe', async () => {
    vi.useFakeTimers();
    const fake = fakeKeyring();
    let finish!: () => void;
    fake.state.during = () => new Promise<void>((resolve) => { finish = resolve; });
    const store = fake.open({ timeoutMs: 5 });
    const late = expect(store.names()).rejects.toEqual(failure('locked'));
    await vi.advanceTimersByTimeAsync(5);
    await late;
    fake.state.during = undefined;
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls).not.toContain('list');
    expect(await store.names()).toEqual([]);
  });

  it('drops a late error', async () => {
    vi.useFakeTimers();
    const fake = fakeKeyring();
    let fail!: (error: Error) => void;
    fake.state.during = () => new Promise<void>((_, reject) => { fail = reject; });
    const store = fake.open({ timeoutMs: 5 });
    const late = expect(store.get('a')).rejects.toEqual(failure('locked'));
    await vi.advanceTimersByTimeAsync(5);
    await late;
    fake.state.during = undefined;
    fail(new Error('late'));
    await vi.advanceTimersByTimeAsync(0);
    expect(await store.available()).toEqual({ ok: true });
  });

  it('counts the time of each call on its own', async () => {
    vi.useFakeTimers();
    const fake = fakeKeyring();
    fake.state.during = () => new Promise<void>((resolve) => { setTimeout(resolve, 40_000); });
    const store = fake.open();
    const both = Promise.all([store.get('a'), store.get('b')]);
    await vi.advanceTimersByTimeAsync(80_000);
    expect(await both).toEqual([null, null]);
  });
});

describe('input', () => {
  it.each([
    ['an empty text', ''], ['a line break', 'a\nb'], ['a NUL', 'a\0b'], ['a C1 control', 'a\u0085b'],
    ['a lone surrogate', 'a\ud800'], ['256 bytes', 'é'.repeat(128)], ['a number', 1 as unknown as string],
  ])('refuses a service or name that is %s', async (_, value) => {
    const fake = fakeKeyring();
    expect(() => fake.open({ service: value })).toThrow(failure('failed'));
    const store = fake.open();
    for (const call of [store.get(value), store.set(value, 'test-secret'), store.remove(value)]) {
      await expect(call).rejects.toEqual(failure('failed'));
    }
    expect(fake.state.loads).toBe(0);
  });

  it.each(['darwin', 'linux', 'win32'] as const)('refuses a service with a dot, but not such a name (%s)', async (platform) => {
    const fake = fakeKeyring(platform);
    expect(() => fake.open({ service: 'b.c' })).toThrow(expect.objectContaining({ reason: 'failed', message: expect.stringContaining('must not contain a dot') }));
    expect(fake.state.loads).toBe(0);
    await fake.open({ service: 'c' }).set('a.b', 'test-secret');
    expect(await fake.open({ service: 'c' }).names()).toEqual(['a.b']);
  });

  it('accepts spaces, other scripts and 255 bytes', async () => {
    const store = fakeKeyring().open({ service: 'Subset Usage 東京' });
    await store.set('x'.repeat(255), 'test-secret');
    expect(await store.names()).toEqual(['x'.repeat(255)]);
  });

  it.each([['an empty text', ''], ['a lone surrogate', 'a\udc00'], ['undefined', undefined as unknown as string]])(
    'refuses a secret that is %s',
    async (_, secret) => {
      const fake = fakeKeyring();
      await expect(fake.open().set('a', secret)).rejects.toEqual(failure('failed'));
      expect(fake.state.loads).toBe(0);
    },
  );

  it('refuses a secret that one Windows credential cannot hold, before anything is written', async () => {
    const fake = fakeKeyring('win32');
    const store = fake.open();
    await store.set('a', 'x'.repeat(1_280));
    await expect(store.set('a', 'x'.repeat(1_281))).rejects.toEqual(failure('failed'));
    expect(fake.calls).toEqual(['set a']);
    expect(await store.get('a')).toBe('x'.repeat(1_280));
    await fakeKeyring('darwin').open().set('a', 'x'.repeat(5_000));
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, '5' as unknown as number])('refuses timeoutMs %s', (timeoutMs) => {
    expect(() => openKeyStore({ service: 'test-service', timeoutMs })).toThrow(failure('failed'));
  });
});
