import { render } from 'solid-js/web';
import { it } from 'vitest';
import { checkToolbarFocus, createToolbarFocusFixture } from '../../testing/tests/toolbar-focus';
import { MdfnToolbar } from './index';

it('navigates the Markdown toolbar and preserves editor focus on a mouse press', async () => {
  const { target, props, cleanup } = createToolbarFocusFixture();
  const dispose = render(() => <MdfnToolbar {...props} />, target);
  try {
    await checkToolbarFocus(target);
  } finally {
    dispose();
    cleanup();
  }
});
