# @uifn/shell

Framework-neutral state for app shells. `createShellLayout` tracks the sidebar, right panel, and top bar and can persist layout preferences through the storage adapter exported by `@uifn/theme`.

```ts
import { createShellLayout } from '@uifn/shell';
import { createLocalStorageProfileStorage } from '@uifn/theme';

const layout = createShellLayout({
  sidebar: { mode: 'open', width: 256, minWidth: 160, maxWidth: 480 },
  rightPanel: { open: false },
  topBar: 'full',
  narrow: 768,
  storage: createLocalStorageProfileStorage(),
});

const unsubscribe = layout.subscribe(state => {
  console.log(state.sidebar, state.sidebarWidth);
});
layout.toggleSidebar();
layout.resizeSidebar(312);
layout.onNavigate();

unsubscribe();
layout.destroy();
```

The desktop sidebar can be open, collapsed, or hidden. Below the configured breakpoint, the sidebar toggles as an overlay even when the desktop sidebar is hidden. Navigation and Escape close it. `onEscape()` reports whether it handled Escape. Overlay visibility stays local to the current viewport. Desktop preferences survive viewport changes.

Sidebar widths round to whole pixels and stay within `sidebarWidthBounds`. `resizeSidebarByKey(key, shiftKey, direction)` moves the width 16 pixels per horizontal arrow press, or 64 with Shift. Pass `rtl` when the sidebar is on the right in a right-to-left layout. The right panel becomes available when the `rightPanel` option is supplied; `hasRightPanel` says whether it was.

`state` is a read-only snapshot. Subscribers receive the current snapshot immediately. `destroy()` releases subscriptions and removes the viewport listener when the media source supports removal. In a non-browser environment the layout starts in desktop mode. Pass `matchMedia` to supply a different viewport source.

For Svelte, share one readable store so derived stores receive related changes in the same Svelte update.

```ts
import { readable } from 'svelte/store';

const layoutState = readable(layout.state, (set) => layout.subscribe(set));
```

Use a distinct `storageKey` for each independently persisted layout. The adapter exposes separate reads and writes, so simultaneous writes to the same key from different contexts can overwrite one another.

## Shortcuts

Create one registry for the app's keyboard target and call `destroy()` when its owner unmounts. Subscribers hear the emptied registry once when it is destroyed, so labels read from it after that are gone.

```ts
import { createShortcuts } from '@uifn/shell';

const shortcuts = createShortcuts(window);
const unregister = shortcuts.register({ id: 'palette', keys: 'Mod+K', run: openPalette });
const popDialog = shortcuts.pushScope('dialog');
const label = shortcuts.describeShortcut('palette');
```

Register dialog shortcuts with `scope: 'dialog'` and call `popDialog()` on close. A higher scope takes precedence for matching chords and keys. `getSnapshot()` reports conflicts and the pending chord. Call `unregister()` when removing an individual shortcut.

Use `Mod`, `Ctrl`, `Alt` (or `Option`), `Shift`, and `Meta` as modifiers. `Mod` uses Meta on Apple platforms and Control elsewhere. Printable keys match the character in `KeyboardEvent.key`, including the keyboard layout's Option and Shift mappings. Named keys include Enter, Escape, Tab, Space, Backspace, Delete, the arrows, Home, End, PageUp, PageDown, and F1–F12.

Join up to three steps with `then`. Each step has 1,000 ms by default. A shortcut needs `allowInInput: true` to run in a text field. A bare printable key cannot start a shortcut there.

## Commands

```ts
import { createCommands } from '@uifn/shell';

const commands = createCommands({ groupOrder: ['workspace', 'help'] });
const unregister = commands.register({
  id: 'open-help',
  label: 'Open help',
  group: 'help',
  keywords: ['documentation'],
  run: openHelp,
});
await commands.search('> help', undefined);
await commands.run('open-help', undefined);
```

Results rank by exact label, label prefix, word prefix, keyword, and substring. Ties use recent successful use, the configured group order, then the locale's label order. An optional `when(context)` predicate controls availability.

Use `registerSource()` to add app results after the commands and subscribe to see batches as they arrive. `search()`, `getSnapshot()` and `subscribe()` share one session for the whole registry; call `createSearch()` to get a session of its own (with the same three methods and `destroy()`), so another consumer's searches neither replace its results nor cancel its sources. A query beginning with `>` searches commands alone. New queries cancel outstanding sources and discard stale results. Supply `onError` to handle a failing command or source. A command registered after a session has searched joins that session's results when it matches the last query and context. Call `unregister()` to remove a command, or `destroy()` when disposing of the registry; subscribers hear the emptied snapshot once.
