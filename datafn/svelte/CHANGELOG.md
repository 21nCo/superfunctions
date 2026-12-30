# Changelog

## 0.1.2

### Fixed

- After a change of account, a Svelte store that is opened again starts from what
  its signal gives then, not from the last rows it has shown, and an open store
  with its own `equals` shows `initialData` or the new rows. A deferred store that
  has started before starts at once when it is opened again. Use it with
  `@datafn/client` 0.2.2 or later, and update both when your app changes accounts
  without a reload.
