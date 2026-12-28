import { describe, expect, it } from 'vitest';
import { toUIFnPartEvent } from '../events';

describe('toUIFnPartEvent', () => {
  it('copies typed key, pointer and modifier fields and leaves wrong types out', () => {
    const target = { value: 'abc', selectionStart: 1, selectionEnd: null };
    const native = {
      type: 'keydown', key: 'Enter', keyCode: 229, isComposing: false, altKey: true, ctrlKey: 'no', metaKey: false,
      shiftKey: undefined, button: 0, clientX: 4, clientY: '5', pointerType: 'mouse', relatedTarget: null,
      inputType: 'insertText', data: null, currentTarget: target, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() {},
    };
    const event = toUIFnPartEvent('keydown', native as unknown as Event);
    expect(event).toMatchObject({
      type: 'keydown', key: 'Enter', keyCode: 229, isComposing: false, altKey: true, metaKey: false, button: 0,
      clientX: 4, pointerType: 'mouse', relatedTarget: null, inputType: 'insertText', data: null, value: 'abc',
      selectionStart: 1, selectionEnd: null,
    });
    expect(event.ctrlKey).toBeUndefined();
    expect(event.shiftKey).toBeUndefined();
    expect(event.clientY).toBeUndefined();
    expect(event.nativeEvent).toBe(native);
    expect(event.currentTarget).toBe(target);
    expect(event.defaultPrevented).toBe(false);
    event.preventDefault?.();
    expect(event.defaultPrevented).toBe(true);
  });

  it('reports AltGr from the modifier state, and nothing for events without one', () => {
    const native = { currentTarget: null, getModifierState: (modifier: string) => modifier === 'AltGraph' };
    expect(toUIFnPartEvent('keydown', native as unknown as Event).altGraph).toBe(true);
    expect(toUIFnPartEvent('focus', { currentTarget: null } as unknown as Event).altGraph).toBeUndefined();
  });

  it('carries plain-text clipboard data on paste, and nothing when reading it throws', () => {
    const paste = toUIFnPartEvent('paste', { clipboardData: { getData: (type: string) => `text:${type}` }, currentTarget: null } as unknown as Event);
    expect(paste.data).toBe('text:text/plain');
    const blocked = toUIFnPartEvent('paste', { clipboardData: { getData: () => { throw new Error('denied'); } }, currentTarget: null } as unknown as Event);
    expect(blocked.data).toBeUndefined();
    const input = toUIFnPartEvent('input', { data: 'x', clipboardData: { getData: () => 'ignored' }, currentTarget: null } as unknown as Event);
    expect(input.data).toBe('x');
  });
});
