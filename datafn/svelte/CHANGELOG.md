# Changelog

## Unreleased

### Fixed

- After a change of account, a Svelte store that is opened again no longer gives
  out rows of the account before: each time it is opened, it starts from what its
  signal gives then, and an open store with its own `equals` shows `initialData`
  or the new rows. A deferred store that is opened again starts at once. Use it
  with `@datafn/client` 0.2.2 or later, and update both when your app changes
  accounts without a reload.
