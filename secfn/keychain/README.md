# @secfn/keychain

A small key store for Node programs. It keeps secrets in the store the system already has: the macOS Keychain, the
Windows Credential Manager, or the Secret Service on Linux (GNOME Keyring, KWallet and others).

```sh
npm install @secfn/keychain
```

```ts
import { KeyStoreError, openKeyStore } from '@secfn/keychain';

const keys = openKeyStore({ service: 'My Program' }); // no dot in the service

const state = await keys.available(); // { ok: true } or { ok: false, reason }
if (!state.ok) throw new Error(`No key store: ${state.reason}`);

try {
  await keys.set('api-key', secret); // replaces
  await keys.get('api-key');         // the secret, or null when it is not there
  await keys.names();                // ['api-key']
  await keys.remove('api-key');      // true, or false when it was not there
} catch (error) {
  if (error instanceof KeyStoreError) console.error(error.reason);
}
```

There is no fallback. When the system has no store, the answer is `unavailable`: nothing is written to a file, and no
environment variable is read. On Linux the kernel keyring is never used, because it forgets its entries.

The native library ([`@napi-rs/keyring`](https://github.com/Brooooooklyn/keyring-node)) loads at the first call, not
at import. Calls go to it one at a time. This and the time limit below count for each thread, so use the store from one
thread only. Node 20 or later, ESM only.

## Errors

Every failure is a `KeyStoreError` with a `reason` and a fixed message. A secret, a name, or the library's own message
or cause is never part of it.

| `reason` | Meaning |
| --- | --- |
| `unavailable` | There is no store, or the library cannot be loaded on this computer. |
| `locked` | The store said that it is locked, or the call took longer than `timeoutMs`. |
| `refused` | The person closed or refused the system's window. |
| `failed` | Everything else, including input that is not allowed. |

The library gives no error codes, only texts, so some situations cannot be told apart. They are `failed`:

- **macOS** reports the same error for a wrong password, for a locked keychain whose window cannot be shown, and for an
  entry of another program that may not be read. A keychain that is locked in a session without windows, such as SSH, is
  therefore `failed`, not `locked`.
- **macOS, `set` over an existing entry**: when the person refuses the access that the replacement needs, the library
  reports only that the entry already exists. That is `failed`, not `refused`. The old value stays.
- **macOS in an app with translations** (an app bundle with its own language folders, such as some Electron apps)
  translates the texts. When it does not run in English, `refused` and a missing keychain can come back as `failed`.
  A normal `node` process always gets the English texts.
- **Linux** reports a closed window and a window that could not be shown in the same way. A locked store in a session
  without a display is therefore `refused`, except in `names()`, which opens no window and answers `locked`.
- **Windows** opens no window for these entries, so `refused` and a locked store do not occur.

`available()` never writes, never throws and opens no window: it asks for an entry that cannot exist. macOS and Linux
answer that question for a locked store too, so `{ ok: true }` means that there is a store, not that it is unlocked. On Linux a
provider that has no default collection yet also answers `{ ok: true }`, and `set` is then `failed`.

### Time limit

A call that waits for the person cannot be stopped. After `timeoutMs` (default 60 seconds, counted from the moment the
library starts the call) it answers `locked`. The window stays open, and until the person has answered it every other
call in the thread answers `locked` at once. If the person then agrees, a `set` or `remove` that timed out still takes
effect. The program may not be able to exit before that.

On Linux the connection to the Secret Service is made on the main thread, before the time limit can act.

## The three systems

| | macOS | Windows | Linux |
| --- | --- | --- | --- |
| Where | the default keychain (login) | Credential Manager, generic credentials | default collection of the Secret Service |
| Longest secret | no limit here | 1,280 characters (UTF-16) | no limit here |
| Unlocks | asks the person | open while signed in | asks the person |
| Without a store | no default keychain | network sign-in | no D-Bus session or no provider, common on servers and in containers |

- **Windows size limit.** One credential holds 2,560 bytes. `set` refuses a longer secret with `failed` before it writes
  anything, so an earlier value stays. Secrets are not split over several entries.
- **Windows names.** An entry is filed as `<name>.<service>` without regard to case. Names or services that differ only in
  case share an entry. Other services of this package never do, because a service must not contain a dot. `names()` of
  service `c` still lists what another program filed under a name that ends in `.c`. Use no `*` or `?` in a service.
- **Who can read.** The macOS permission belongs to the program that saved the entry, which is `node` itself. Another
  script run by the same `node` can read the entry without a question. After Node is updated or replaced, macOS may ask
  again. On Windows and on most Linux desktops every program of the signed-in person can read the entries.

## Listing names

The library can list entries only together with their secrets. `names()` drops the secrets at once and returns the names,
sorted, but the system treats it as a read of every entry:

- macOS may ask the person once for each entry. Entries that are refused or cannot be read are missing from the list,
  without an error. The list covers every keychain in the person's search list, not only the default one.
- Linux does not ask. A locked entry makes the whole call `locked`.

Keep your own list of names when you can, and use `get` for one entry.

## Limits of the input

`service` and names: not empty, no control characters, at most 255 bytes in UTF-8. `service`: also no dot, on every
system, because on Windows two services could then share one entry. Names may contain dots. A secret: not empty and valid
Unicode. `timeoutMs`: above 0 and at most 2,147,483,647. Anything else is `failed`, before the library is loaded.

## Tests

`@secfn/keychain/testing` has the same store in memory. `fail` makes an operation fail with a reason.

```ts
import { createMemoryKeyStore } from '@secfn/keychain/testing';

const keys = createMemoryKeyStore({
  entries: { 'api-key': 'test-api-key' },
  fail: (operation) => (operation === 'set' ? 'refused' : undefined),
});
```
