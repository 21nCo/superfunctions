import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import FieldTypingHarness from './fixtures/FieldTypingHarness.svelte';
import { settle, watchWrites, type Field } from './typing-support';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const field = () => screen.getByTestId<Field>('field');
const appText = () => screen.getByTestId('text').textContent;

describe('typing in a field whose value the app controls', () => {
  it.each([
    ['input', 'bind'], ['input', 'value'], ['textarea', 'bind'], ['textarea', 'value'],
  ] as const)('keeps the caret in the middle of the %s (%s) and writes nothing back', async (control, mode) => {
    render(FieldTypingHarness, { props: { control, mode, initial: 'abXcdef' } });
    await settle();
    expect(field().value).toBe('abXcdef');
    const { writes, type } = watchWrites(field());
    await type('abYXcdef', 3);
    expect(appText()).toBe('abYXcdef');
    expect(writes).toEqual([]);
    expect(field().selectionStart).toBe(3);
    await type('abYZXcdef', 4);
    expect(appText()).toBe('abYZXcdef');
    expect(writes).toEqual([]);
    expect(field().selectionStart).toBe(4);
  });

  // A date, time or number field reports '' while it is partly typed. Any write, even of '', clears what is on screen.
  it.each([
    ['date', '2026-12-24'], ['time', '10:30'], ['number', '15'],
  ])('does not write to a partly typed %s field', async (type, initial) => {
    render(FieldTypingHarness, { props: { type, initial } });
    await settle();
    const watched = watchWrites(field());
    await watched.type('');
    expect(appText()).toBe('');
    expect(watched.writes).toEqual([]);
  });

  it.each(['input', 'textarea'] as const)('shows the value the app normalises or resets in the %s', async (control) => {
    render(FieldTypingHarness, { props: { control, initial: 'abc', normalize: (text: string) => text.trim() } });
    await settle();
    const { writes, type } = watchWrites(field());
    // The stored value ends up unchanged, so only the field still holds the space.
    await type('abc ');
    expect(appText()).toBe('abc');
    expect(field().value).toBe('abc');
    await type(' abcd');
    expect(field().value).toBe('abcd');
    expect(writes).toEqual(['abc', 'abcd']);

    screen.getByTestId('reset').click();
    await settle();
    expect(field().value).toBe('reset');
  });

  const reset = async () => {
    screen.getByTestId('reset').click();
    await settle();
  };

  it.each([
    ['input', 'bind'], ['input', 'value'], ['textarea', 'bind'], ['textarea', 'value'],
  ] as const)('empties the %s (%s) when the app takes the value away, once', async (control, mode) => {
    render(FieldTypingHarness, { props: { control, mode, initial: 'abc', resetTo: () => undefined } });
    await settle();
    await watchWrites(field()).type('typed');
    await reset();
    expect(field().value).toBe('');
    // Without a value the field is the person's: a later render does not empty it again.
    field().value = 'later';
    await reset();
    expect(field().value).toBe('later');
  });

  it.each([
    ['1.5', '1.50', '1.50'], ['007', '7', '7'], ['1', '0x1', ''],
    // The app stores numbers: the text the person typed for the same number stays.
    ['1.0', 1, '1.0'],
  ])('shows %j in a number field the app sets to %j as %j', async (typed, stored, shown) => {
    render(FieldTypingHarness, { props: { type: 'number', initial: '3', resetTo: () => stored } });
    await settle();
    await watchWrites(field()).type(typed);
    await reset();
    expect(field().value).toBe(shown);
  });

  it('follows a changed defaultValue in a textarea nobody typed in', async () => {
    const props = { control: 'textarea', mode: 'value', initial: undefined, resetTo: () => undefined } as const;
    const { rerender } = render(FieldTypingHarness, { props: { ...props, defaultValue: 'one' } });
    await reset();
    await rerender({ ...props, defaultValue: 'two' });
    await settle();
    expect(field()).toMatchObject({ defaultValue: 'two' });
    expect(field().hasAttribute('defaultvalue')).toBe(false);
  });

  it('shows a value the app normalises when it passes value and oninput', async () => {
    render(FieldTypingHarness, { props: { mode: 'value', initial: 'AB', normalize: (text: string) => text.toUpperCase() } });
    await settle();
    await watchWrites(field()).type('ABc');
    expect(field().value).toBe('ABC');
    expect(appText()).toBe('ABC');
  });
});
