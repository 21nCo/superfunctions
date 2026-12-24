import { cleanup, render, screen } from '@testing-library/svelte';
import { VERSION } from 'svelte/compiler';
import { afterEach, describe, expect, it } from 'vitest';
import FormResetHarness from './fixtures/FormResetHarness.svelte';
import { settle, watchWrites, type Field } from './typing-support';

/** Text somebody typed while the app gave no value, which the app then holds and takes away. */
export function describeClearedText(version: RegExp) {
  afterEach(() => cleanup());

  const field = () => screen.getByTestId<Field>('field');
  const form = () => screen.getByTestId<HTMLFormElement>('form');
  const type = (text: string) => watchWrites(field()).type(text);
  const press = async (button: 'update' | 'clear' | 'null') => {
    screen.getByTestId(button).click();
    await settle();
  };
  const state = () => [screen.getByTestId('text').textContent, field().value, new FormData(form()).get('field')];
  const show = async (props: Record<string, unknown>) => {
    const { rerender } = render(FormResetHarness, { props: props as never });
    await settle();
    return rerender as (next: Record<string, unknown>) => Promise<void>;
  };

  it('runs on the Svelte version it is meant for', () => expect(VERSION).toMatch(version));

  it('leaves an input that became a checkbox sending "on"', async () => {
    const next = await show({ control: 'input', mode: 'bind', field: { defaultValue: '' } });
    await type('typed');
    await next({ field: { type: 'checkbox' } });
    await press('clear');
    (field() as HTMLInputElement).checked = true;
    expect(new FormData(form()).get('field')).toBe('on');
  });

  describe.each((['input', 'textarea'] as const).flatMap((control) => (['bind', 'oninput'] as const).flatMap(
    (mode) => [undefined, null].flatMap((value) => [undefined, '', 'start'].map((defaultValue) => [control, mode, value, defaultValue] as const)),
  )))('text the app clears in the %s (%s, value %j, defaultValue %j)', (control, mode, value, defaultValue) => {
    it.each(['clear', 'null'] as const)('is no longer shown or sent (%s)', async (button) => {
      await show({ control, mode, field: { value, defaultValue } });
      for (const text of ['typed', 'typed', 'more']) {
        await type(text);
        await press('update');
        expect(state()).toEqual([text, text, text]);
        await press(button);
        expect(state()).toEqual(['', '', '']);
        await press('update');
        expect(state()).toEqual(['', '', '']);
      }
    });

    it.each([null, undefined])('is no longer sent after the app stores %j in its reset handler', async (onResetSet) => {
      await show({ control, mode, field: { value, defaultValue }, onResetSet, clearOnReset: true, clicked: false });
      await type('typed');
      form().reset();
      await settle();
      expect(state()).toEqual(['', '', '']);
      await press('update');
      expect(state()).toEqual(['', '', '']);
    });
  });
}
