import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import FieldTypingHarness from './fixtures/FieldTypingHarness.svelte';

type Field = HTMLInputElement | HTMLTextAreaElement;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) {
    await tick();
    await Promise.resolve();
  }
}

/** Record every programmatic write to the field's value; what a person types does not go through the setter. */
function watchWrites(field: Field): { writes: string[]; type(text: string, caret?: number): Promise<void> } {
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const native = Object.getOwnPropertyDescriptor(prototype, 'value')!;
  const writes: string[] = [];
  Object.defineProperty(field, 'value', {
    configurable: true,
    get: () => native.get!.call(field),
    set(next: string) {
      writes.push(next);
      native.set!.call(field, next);
    },
  });
  return {
    writes,
    async type(text, caret) {
      native.set!.call(field, text);
      if (caret !== undefined) field.setSelectionRange(caret, caret);
      field.dispatchEvent(new Event('input', { bubbles: true }));
      await settle();
    },
  };
}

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

  it('shows a value the app normalises when it passes value and oninput', async () => {
    render(FieldTypingHarness, { props: { mode: 'value', initial: 'AB', normalize: (text: string) => text.toUpperCase() } });
    await settle();
    await watchWrites(field()).type('ABc');
    expect(field().value).toBe('ABC');
    expect(appText()).toBe('ABC');
  });
});
