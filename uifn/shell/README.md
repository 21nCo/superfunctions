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

Sidebar widths round to whole pixels and stay within `sidebarWidthBounds`. `resizeSidebarByKey(key, shiftKey, direction)` moves the width 16 pixels per horizontal arrow press, or 64 with Shift. Pass `rtl` when the sidebar is on the right in a right-to-left layout. The right panel becomes available when the `rightPanel` option is supplied.

`state` is a read-only snapshot. Subscribers receive the current snapshot immediately. `destroy()` releases subscriptions and removes the viewport listener when the media source supports removal. In a non-browser environment the layout starts in desktop mode. Pass `matchMedia` to supply a different viewport source.

For Svelte, share one readable store so derived stores receive related changes in the same Svelte update.

```ts
import { readable } from 'svelte/store';

const layoutState = readable(layout.state, (set) => layout.subscribe(set));
```

Use a distinct `storageKey` for each independently persisted layout. The adapter exposes separate reads and writes, so simultaneous writes to the same key from different contexts can overwrite one another.
