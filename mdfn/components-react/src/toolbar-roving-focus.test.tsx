// @vitest-environment jsdom

import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { it, vi } from 'vitest';
import { checkToolbarFocus, createToolbarFocusFixture } from '../../testing/tests/toolbar-focus';
import { MdfnToolbar } from './index';

it('navigates the Markdown toolbar and preserves editor focus on a mouse press', async () => {
  const { target, props, cleanup } = createToolbarFocusFixture();
  const root = createRoot(target);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await React.act(async () => { root.render(<MdfnToolbar {...props} />); });
    await checkToolbarFocus(target, (action) => React.act(async () => action()));
  } finally {
    await React.act(async () => root.unmount());
    vi.unstubAllGlobals();
    cleanup();
  }
});
