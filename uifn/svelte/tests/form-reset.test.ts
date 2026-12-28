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

describe('a form reset of a textarea the app does not bind', () => {
  it.each(['props', 'spread'].flatMap((mode) => ['start', undefined].map((defaultValue) => [mode, defaultValue] as const)))(
    'takes back the text typed (%s, defaultValue %j), also after a later update',
    async (mode, defaultValue) => {
      await show({ control: 'textarea', mode, field: { defaultValue } });
      for (const text of ['typed', 'typed again']) {
        await type(text);
        expect(field().value).toBe(text);
        await reset();
        expect(field().value).toBe(defaultValue ?? '');
        await press('update');
        expect(field().value).toBe(defaultValue ?? '');
      }
    },
  );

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

describe('a form reset and the value an app binds to an input', () => {
  it.each([undefined, 'start'].flatMap((defaultValue) => [
    [defaultValue, 'typed'], [defaultValue, 'original'],
  ] as const))('leaves what the app puts back in its own reset handler (defaultValue %j, typed %j)', async (defaultValue, text) => {
    await show({ control: 'input', mode: 'bind', field: { value: 'stored', defaultValue }, onResetSet: 'original' });
    // The second text is what the app already holds when it puts it back.
    await type(text);
    await reset();
    expect(appText()).toBe('original');
    await press('update');
    expect([field().value, appText()]).toEqual(['original', 'original']);
  });

  it('stays in step when a text that starts undefined is cleared in the reset handler', async () => {
    await show({ control: 'input', mode: 'bind', onResetSet: '' });
    await type('typed');
    await reset();
    expect([field().value, appText()]).toEqual(['', '']);
    await press('update');
    expect([field().value, appText()]).toEqual(['', '']);
  });

  it('leaves a value the app set after an input event that changed nothing', async () => {
    await show({ control: 'input', mode: 'bind', field: { value: 'original' } });
    await type('original');
    await press('set');
    await reset();
    await press('update');
    expect([field().value, appText()]).toEqual(['set', 'set']);
  });

  it('leaves the text the app trimmed in a field with a defaultValue', async () => {
    await show({ control: 'input', mode: 'bind', field: { defaultValue: 'reset' }, normalize: (text: string) => text.trim() });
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
    ['textarea', 'spread', 'start'], ['textarea', 'spread', undefined], 
    ['textarea', 'props', 'start'], ['input', 'props', 'start'], ['input', 'props', undefined],
  ] as const)('stays in the %s (%s, defaultValue %j) when another prop changes', async (control, mode, defaultValue) => {
    await show({ control, mode, field: { defaultValue } });
    await type('typed');
    await press('update');
    expect(field().value).toBe('typed');
  });

  it('reaches the app that binds the input, and a value the app sets afterwards is shown', async () => {
    await show({ control: 'input', mode: 'bind' });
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
  it.each([undefined, ''])(
    'gives way to the text the app clears in its own reset handler (value %j)',
    async (value) => {
      await show({ control: 'input', mode: 'bind', field: { value, defaultValue: 'start' }, onResetSet: '' });
      await type('typed');
      await reset();
      expect([field().value, sent()]).toEqual(['', '']);
      await press('update');
      expect([field().value, sent(), appText()]).toEqual(['', '', '']);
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

  it('is shown when it changes later in a textarea nobody typed in, and only there', async () => {
    const next = await show({ control: 'textarea', field: { defaultValue: 'one' } });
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
