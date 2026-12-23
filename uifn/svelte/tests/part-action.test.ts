import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSveltePartAction } from '../lib/internal/props.js';

afterEach(() => {
  document.body.replaceChildren();
});

describe('Svelte part action reconciliation', () => {
  it('preserves generated declarations alongside string styles and clears the string on update', () => {
    const node = document.createElement('div');
    node.style.setProperty('--positioned', '1');
    const action = createSveltePartAction(() => undefined)(node, {
      style: { width: '25%', opacity: 0.5 },
      attributes: { style: 'width: 40%; color: red !important; --gap: 8px; padding: var(--gap)' },
    });
    expect(node.style.width).toBe('40%');
    expect(node.style.opacity).toBe('0.5');
    expect(node.style.color).toBe('red');
    expect(node.style.getPropertyPriority('color')).toBe('important');
    expect(node.style.padding).toBe('var(--gap)');

    action.update({ style: { width: '50%' } });
    expect(node.style.width).toBe('50%');
    expect(node.style.opacity).toBe('');
    expect(node.style.color).toBe('');
    expect(node.style.padding).toBe('');

    action.update({ attributes: { style: 'width: 60%' } });
    expect(node.style.width).toBe('60%');
    action.destroy();
    expect(node.style.width).toBe('');
    expect(node.style.getPropertyValue('--positioned')).toBe('1');
  });

  it('leaves an existing important declaration in place when the part style loses the cascade', () => {
    const node = document.createElement('div');
    node.style.setProperty('width', '10px', 'important');
    const action = createSveltePartAction(() => undefined)(node, {
      attributes: { style: 'width: 40%' },
    });
    expect(node.style.width).toBe('10px');

    action.update({ attributes: { style: 'color: red' } });
    action.destroy();
    expect(node.style.width).toBe('10px');
    expect(node.style.getPropertyPriority('width')).toBe('important');
  });

  it('restores the renderer’s original style text around string style updates', () => {
    const node = document.createElement('div');
    const original = '--gap: 8px; padding: var(--gap); padding-left: 12px';
    node.setAttribute('style', original);
    const action = createSveltePartAction(() => undefined)(node, {
      attributes: { style: 'color: red' },
    });
    expect(node.getAttribute('style')).toBe(`${original};color: red`);
    action.update({ attributes: { style: 'color: blue' } });
    expect(node.getAttribute('style')).toBe(`${original};color: blue`);
    action.destroy();
    expect(node.getAttribute('style')).toBe(original);
  });

  it('rewrites the style attribute only when the string changes or a declaration was lost', () => {
    const node = document.createElement('div');
    const style = 'max-height: 160px; overflow-y: auto; --gap: 8px; padding: var(--gap)';
    const action = createSveltePartAction(() => undefined)(node, { attributes: { style } });
    // What a popup positioner writes between two renders.
    node.style.setProperty('min-inline-size', '66.390625px');
    const setAttribute = vi.spyOn(node, 'setAttribute');
    const styleWrites = () => setAttribute.mock.calls.filter(([name]) => name === 'style').length;

    action.update({ data: { state: 'open' }, attributes: { style } });
    expect(node.dataset.state).toBe('open');
    expect(styleWrites()).toBe(0);

    node.style.removeProperty('max-height');
    action.update({ attributes: { style } });
    expect(node.style.maxHeight).toBe('160px');

    node.style.setProperty('max-height', '10px');
    action.update({ attributes: { style } });
    expect(node.style.maxHeight).toBe('160px');

    action.update({ attributes: { style: 'max-height: 80px' } });
    expect(node.style.maxHeight).toBe('80px');
    expect(node.style.overflowY).toBe('');
    action.destroy();
    expect(node.style.maxHeight).toBe('');
    expect(node.style.getPropertyValue('min-inline-size')).toBe('66.390625px');
  });

  it('restores a replaced shorthand that uses var() while keeping other declarations', () => {
    const node = document.createElement('div');
    const style = 'padding: var(--gap); --gap: 8px; --other-gap: 20px';
    const action = createSveltePartAction(() => undefined)(node, { attributes: { style } });
    node.style.setProperty('min-inline-size', '66.390625px');
    node.style.setProperty('padding', 'var(--other-gap)');
    action.update({ attributes: { style } });
    expect(node.style.padding).toBe('var(--gap)');
    expect(node.style.getPropertyValue('min-inline-size')).toBe('66.390625px');
  });

  it.each([
    ['moves behind its logical twin', 'padding-left: 8px; padding-inline-start: 20px', 'padding-left', '8px'],
    ['is followed by an added logical twin', 'padding-left: 8px', 'padding-inline-start', '20px'],
    ['is followed by the same size on the other axis', 'min-height: 10px', 'min-inline-size', '66.390625px'],
    ['is followed by the opposite side', 'inset-inline-end: auto', 'left', '1.5px'],
    ['is partly overridden and uses var()', 'padding: var(--gap); padding-left: 3px', 'left', '1.5px'],
  ])('puts declarations back in order without rewriting the attribute when one %s', (_, style, property, value) => {
    const node = document.createElement('div');
    const action = createSveltePartAction(() => undefined)(node, { attributes: { style } });
    node.style.removeProperty(property);
    node.style.setProperty(property, value);
    const setAttribute = vi.spyOn(node, 'setAttribute');
    const written = style.split(';').map((declaration) => declaration.split(':')[0]?.trim());

    action.update({ attributes: { style } });
    expect(setAttribute.mock.calls.filter(([name]) => name === 'style')).toEqual([]);
    const names = Array.from({ length: node.style.length }, (_unused, index) => node.style.item(index));
    expect(names.at(-1)).toBe(written.at(-1));
    if (!written.includes(property)) expect(node.style.getPropertyValue(property)).toBe(value);
  });

  it('puts back exactly the text of values that contain separators, comments and priorities', () => {
    const node = document.createElement('div');
    const style = '/* a; b */ --text: "x;y"; --empty:; background-image: url(data:image/png;base64,AAAA); color: red !important; color: blue; width: 66.390625px';
    const action = createSveltePartAction(() => undefined)(node, { attributes: { style } });
    const read = () => ['--text', 'background-image', 'color', 'width'].map((name) => (
      [node.style.getPropertyValue(name).trim(), node.style.getPropertyPriority(name)]
    ));
    const before = read();
    expect(before[2]).toEqual(['red', 'important']);
    for (const name of ['--text', 'background-image', 'color', 'width']) node.style.removeProperty(name);
    action.update({ attributes: { style } });
    expect(read()).toEqual(before);
  });

  it('keeps a later important longhand that the part does not own when its shorthand is put back', () => {
    const node = document.createElement('div');
    node.setAttribute('style', 'padding-left: 1px !important');
    const style = 'padding: 4px';
    const action = createSveltePartAction(() => undefined)(node, { attributes: { style } });
    node.style.setProperty('top', '2px');
    action.update({ attributes: { style } });
    expect(node.style.paddingLeft).toBe('1px');
    expect(node.style.getPropertyPriority('padding-left')).toBe('important');
    expect(node.style.paddingTop).toBe('4px');
  });

  it('preserves focus while reactive part attributes are updated', () => {
    const node = document.createElement('div');
    document.body.append(node);
    const registered: Array<HTMLElement | null> = [];
    const action = createSveltePartAction((value) => registered.push(value))(node, {
      id: 'date-input-segment',
      tabIndex: 0,
      data: { state: 'idle' },
    });

    node.focus();
    expect(document.activeElement).toBe(node);

    action.update({
      id: 'date-input-segment',
      tabIndex: 0,
      data: { state: 'focused' },
    });

    expect(document.activeElement).toBe(node);
    expect(node.tabIndex).toBe(0);
    expect(node.dataset.state).toBe('focused');
    expect(registered).toEqual([node]);

    action.destroy();
    expect(registered).toEqual([node, null]);
  });

  it('rebinds events without retaining stale handlers', () => {
    const first = vi.fn();
    const second = vi.fn();
    const node = document.createElement('button');
    document.body.append(node);
    const action = createSveltePartAction(() => undefined)(node, {
      on: { click: first },
    });

    node.click();
    action.update({ on: { click: second } });
    node.click();

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    action.destroy();
  });

  it('passes the key code on, so a key the IME handles (229) can be told apart', () => {
    const keydown = vi.fn();
    const node = document.createElement('input');
    document.body.append(node);
    const action = createSveltePartAction(() => undefined)(node, { on: { keydown } });
    const event = new KeyboardEvent('keydown', { key: 'Enter' });
    Object.defineProperty(event, 'keyCode', { value: 229 });
    node.dispatchEvent(event);
    expect(keydown).toHaveBeenCalledWith(expect.objectContaining({ key: 'Enter', keyCode: 229 }));
    action.destroy();
  });
});
