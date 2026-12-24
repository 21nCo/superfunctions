import { describe, expect, it } from 'vitest';
import { createToastController } from './toast';

describe('toast action and close buttons', () => {
  it('are non-submitting buttons with no redundant role', () => {
    const toast = createToastController({ toasts: [{ id: 'a', title: 'Saved', duration: null }] }, { scopeId: 'test-toast' });
    for (const part of [toast.parts.action, toast.parts.close]) {
      const props = part.getProps('a');
      expect(props.attributes).toMatchObject({ type: 'button' });
      expect(props.role).toBeUndefined();
    }
    expect(toast.parts.close.getProps('a').aria).toMatchObject({ controls: toast.parts.root.getProps('a').id, label: 'Dismiss notification' });
    toast.destroy();
  });
});
