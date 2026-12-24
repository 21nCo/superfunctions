import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import FormResetHarness from './fixtures/FormResetHarness.svelte';
import { settle, watchWrites, type Field } from './typing-support';

afterEach(cleanup);

const field = () => screen.getByTestId<Field>('field');
const appText = () => screen.getByTestId('text').textContent;
const type = (text: string) => watchWrites(field()).type(text);
const press = async (button: 'update' | 'set' | 'clear') => {
  screen.getByTestId(button).click();
  await settle();
};
const reset = async () => {
  screen.getByTestId<HTMLFormElement>('form').reset();
  await settle();
};
const sent = () => new FormData(screen.getByTestId<HTMLFormElement>('form')).get('field');
const show = async (props: Record<string, unknown>) => {
  const { rerender } = render(FormResetHarness, { props: props as never });
  await settle();
  return async (next: Record<string, unknown>) => {
    await rerender(next as never);
    await settle();
  };
};

const controls = ['input', 'textarea'] as const;
const modes = ['props', 'spread', 'bind'] as const;

describe('a form reset', () => {
  it.each([
    ...controls.flatMap((control) => modes.map((mode) => [control, mode, 'start'] as const)),
    ...modes.map((mode) => ['textarea', mode, undefined] as const),
  ])('takes back the text typed in the %s (%s, defaultValue %j), also after a later update', async (control, mode, defaultValue) => {
    await show({ control, mode, field: { defaultValue } });
    for (const text of ['typed', 'typed again']) {
      await type(text);
      expect(field().value).toBe(text);
      await reset();
      expect(field().value).toBe(defaultValue ?? '');
      await press('update');
      expect(field().value).toBe(defaultValue ?? '');
      // A value that starts undefined looks like no value to the field, so an app that binds one has to clear it itself.
      if (mode === 'bind') expect(appText()).toBe(text);
    }
  });

  it.each([['shown', 'reset'], ['shown', ''], ['same', 'same']])('puts a textarea with value %j on its defaultValue %j', async (value, defaultValue) => {
    await show({ control: 'textarea', field: { value, defaultValue } });
    expect(field().value).toBe(value);
    await reset();
    expect(field().value).toBe(defaultValue);
    // The app still gives its value.
    await press('update');
    expect(field().value).toBe(value);
  });
});

describe('a form reset and the value an app binds', () => {
  it.each(controls.flatMap((control) => [undefined, 'start'].flatMap((defaultValue) => [
    [control, defaultValue, 'typed'], [control, defaultValue, 'original'],
  ] as const)))('leaves what the app puts back in the %s in its own reset handler (defaultValue %j, typed %j)', async (control, defaultValue, text) => {
    await show({ control, mode: 'bind', field: { value: 'stored', defaultValue }, onResetSet: 'original' });
    // The second text is what the app already holds when it puts it back.
    await type(text);
    await reset();
    expect(appText()).toBe('original');
    await press('update');
    expect([field().value, appText()]).toEqual(['original', 'original']);
  });

  it.each(controls)('stays in step with the %s when a text that starts undefined is cleared in the reset handler', async (control) => {
    await show({ control, mode: 'bind', onResetSet: '' });
    await type('typed');
    await reset();
    expect([field().value, appText()]).toEqual(['', '']);
    await press('update');
    expect([field().value, appText()]).toEqual(['', '']);
  });

  it.each(controls)('leaves a value the app set after an input event that changed nothing in the %s', async (control) => {
    await show({ control, mode: 'bind', field: { value: 'original' } });
    await type('original');
    await press('set');
    await reset();
    await press('update');
    expect([field().value, appText()]).toEqual(['set', 'set']);
  });

  it.each(controls)('leaves the text the app trimmed in the %s with a defaultValue', async (control) => {
    await show({ control, mode: 'bind', field: { defaultValue: 'reset' }, normalize: (text: string) => text.trim() });
    await type(' edited ');
    expect([field().value, appText()]).toEqual(['edited', 'edited']);
    await reset();
    expect(appText()).toBe('edited');
    await press('update');
    expect([field().value, appText()]).toEqual(['edited', 'edited']);
  });
});

describe('text typed in a field without a value', () => {
  it.each([
    ['textarea', 'spread', 'start'], ['textarea', 'spread', undefined], ['input', 'spread', 'start'],
    ['textarea', 'props', 'start'], ['input', 'props', 'start'], ['input', 'props', undefined],
  ] as const)('stays in the %s (%s, defaultValue %j) when another prop changes', async (control, mode, defaultValue) => {
    await show({ control, mode, field: { defaultValue } });
    await type('typed');
    await press('update');
    expect(field().value).toBe('typed');
  });

  it.each(controls)('reaches the app that binds the %s, and a value the app sets afterwards is shown', async (control) => {
    await show({ control, mode: 'bind' });
    await type('typed');
    expect(appText()).toBe('typed');
    await press('set');
    expect(field().value).toBe('set');
    // Now the value is the app's: taking it away empties the field.
    await type('set, then typed');
    await press('clear');
    expect(field().value).toBe('');
  });

  it('is removed from an input when the app that binds it takes the text away', async () => {
    await show({ control: 'input', mode: 'bind' });
    for (const text of ['typed', 'more']) {
      await type(text);
      await press('clear');
      expect(field().value).toBe('');
    }
  });
});

describe('the defaultValue of a field', () => {
  it.each(controls.flatMap((control) => [undefined, ''].map((value) => [control, value] as const)))(
    'gives way to the text the app clears in its own reset handler (%s, value %j)',
    async (control, value) => {
      await show({ control, mode: 'bind', field: { value, defaultValue: 'start' }, onResetSet: '' });
      await type('typed');
      await reset();
      // A textarea goes to its default first and shows the app's text on its next update.
      if (control === 'input') expect([field().value, sent()]).toEqual(['', '']);
      await press('update');
      expect([field().value, sent(), appText()]).toEqual(['', '', '']);
    },
  );

  it.each([['text', 'start', 'typed'], ['number', 5, '15'], ['date', '2026-12-24', '2026-12-31']])(
    'comes back in an untouched and an edited %s field',
    async (inputType, defaultValue, text) => {
      await show({ control: 'input', field: { type: inputType, defaultValue } });
      expect([field().value, sent()]).toEqual([String(defaultValue), String(defaultValue)]);
      await reset();
      expect(field().value).toBe(String(defaultValue));
      await type(text);
      await reset();
      await press('update');
      expect([field().value, sent()]).toEqual([String(defaultValue), String(defaultValue)]);
    },
  );

  it.each([['number', 5, '15'], ['date', '2026-12-24', '2026-12-31']])(
    'gives way in a %s field that the app clears in its own reset handler',
    async (inputType, defaultValue, text) => {
      await show({ control: 'input', mode: 'bind', field: { type: inputType, defaultValue }, onResetSet: '' });
      await type(text);
      await reset();
      expect([field().value, field().defaultValue, sent()]).toEqual(['', '', '']);
    },
  );

  it.each(controls)('is shown when it changes later in a %s nobody typed in, and only there', async (control) => {
    const next = await show({ control, field: { defaultValue: 'one' } });
    await next({ field: { defaultValue: 'two' } });
    expect([field().value, field().defaultValue]).toEqual(['two', 'two']);
    await type('typed');
    await next({ field: { defaultValue: 'three' } });
    expect([field().value, field().defaultValue]).toEqual(['typed', 'three']);
    await reset();
    expect(field().value).toBe('three');
  });

  it.each(controls.flatMap((control) => [undefined, null].map((gone) => [control, gone] as const)))(
    'is never the text "null" in a %s when it goes away (%j)',
    async (control, gone) => {
      const next = await show({ control, field: { defaultValue: 'one' } });
      await next({ field: { defaultValue: gone } });
      expect([field().value, field().defaultValue, sent()]).toEqual(['', '', '']);
      await next({ field: { defaultValue: 'two' } });
      expect(field().value).toBe('two');
    },
  );

  it.each(controls)('returns in a %s when the app stops giving a value', async (control) => {
    const next = await show({ control, field: { defaultValue: 'start', value: 'given' } });
    await next({ field: { defaultValue: 'start' } });
    expect([field().value, field().defaultValue]).toEqual(['', 'start']);
    await reset();
    expect(field().value).toBe('start');
  });

  it('leaves the text the app trimmed on the first edit of an input, not "null", on a reset', async () => {
    await show({ control: 'input', mode: 'bind', field: { defaultValue: 'start' }, normalize: (text: string) => text.trim() });
    await type(' edited ');
    await reset();
    expect([field().value, sent(), appText()]).toEqual(['edited', 'edited', 'edited']);
  });
});
