import { describe, expect, it, vi } from 'vitest';
import { applySolidPartProps } from '../props.js';

describe('Solid part events', () => {
  it('pass the key code on, so a key the IME handles (229) can be told apart', () => {
    const keydown = vi.fn();
    const node = document.createElement('input');
    document.body.append(node);
    const dispose = applySolidPartProps(node, { on: { keydown } });
    const event = new KeyboardEvent('keydown', { key: 'Enter' });
    Object.defineProperty(event, 'keyCode', { value: 229 });
    node.dispatchEvent(event);
    expect(keydown).toHaveBeenCalledWith(expect.objectContaining({ key: 'Enter', keyCode: 229 }));
    dispose();
    node.remove();
  });
});
