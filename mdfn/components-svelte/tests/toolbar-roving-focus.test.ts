import { mount, unmount } from 'svelte';
import { it } from 'vitest';
import { checkToolbarFocus, createToolbarFocusFixture } from '../../testing/tests/toolbar-focus';
import MdfnToolbar from '../src/MdfnToolbar.svelte';

it('navigates the Markdown toolbar and preserves editor focus on a mouse press', async () => {
  const { target, props, cleanup } = createToolbarFocusFixture();
  const instance = mount(MdfnToolbar, { target, props });
  try {
    await checkToolbarFocus(target);
  } finally {
    await unmount(instance);
    cleanup();
  }
});
