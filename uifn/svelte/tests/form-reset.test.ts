import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import FormResetHarness from './fixtures/FormResetHarness.svelte';
import { settle, watchWrites, type Field } from './typing-support';

afterEach(cleanup);

const field = () => screen.getByTestId<Field>('field');
const type = (text: string) => watchWrites(field()).type(text);
const press = async (button: 'update' | 'save' | 'set' | 'clear') => {
  screen.getByTestId(button).click();
  await settle();
};
const reset = async () => {
  screen.getByTestId<HTMLFormElement>('form').reset();
  await settle();
};
/** The app hears of a reset only after the browser is done with it. */
const resetAndTell = async () => {
  await reset();
  await new Promise((resolve) => { setTimeout(resolve); });
  await settle();
};
const show = async (props: Record<string, unknown>) => {
  render(FormResetHarness, { props: props as never });
  await settle();
};

const controls = ['input', 'textarea'] as const;

describe('a form reset', () => {
  it.each(controls.flatMap((control) => (['props', 'spread', 'bind'] as const).flatMap((mode) => [
    [control, mode, 'start'], [control, mode, undefined],
  ] as const)))('takes back the text typed in the %s (%s, defaultValue %j), also after a later update', async (control, mode, defaultValue) => {
    await show({ control, mode, field: { defaultValue } });
    for (const text of ['typed', 'typed again']) {
      await type(text);
      expect(field().value).toBe(text);
      await reset();
      expect(field().value).toBe(defaultValue ?? '');
      await press('update');
      expect(field().value).toBe(defaultValue ?? '');
    }
  });

  it.each([['shown', 'reset'], ['shown', ''], ['same', 'same']])('puts a textarea with value %j on its defaultValue %j', async (value, defaultValue) => {
    await show({ control: 'textarea', field: { value, defaultValue } });
    expect(field().value).toBe(value);
    await reset();
    expect(field().value).toBe(defaultValue);
    await resetAndTell();
    await press('update');
    expect(field().value).toBe(defaultValue);
  });
});

describe('a form reset and the app that binds the field', () => {
  const appText = () => screen.getByTestId('text').textContent;

  it.each(controls.flatMap((control) => [[control, 'start'], [control, undefined]] as const))(
    'hands the app the text the reset puts back in the %s (defaultValue %j)', async (control, defaultValue) => {
      await show({ control, mode: 'bind', field: { defaultValue } });
      for (const text of ['typed', 'typed again']) {
        await type(text);
        expect(appText()).toBe(text);
        await reset();
        await vi.waitFor(() => expect(appText()).toBe(defaultValue ?? ''));
        expect(field().value).toBe(defaultValue ?? '');
      }
    },
  );

  it.each([
    ['', undefined, ''], ['shown', undefined, ''], ['shown', 'reset', 'reset'],
  ])('takes the typed text back from a textarea bound to %j (defaultValue %j), also when the page changes with it', async (value, defaultValue, expected) => {
    await show({ control: 'textarea', mode: 'bind', field: { value, defaultValue } });
    for (const text of ['typed', 'typed again']) {
      await type(text);
      await press('save');
      expect(field().value).toBe(expected);
      await vi.waitFor(() => expect(appText()).toBe(expected));
      await press('update');
      expect([field().value, appText()]).toEqual([expected, expected]);
    }
  });

  it.each([['reset', 'reset'], [undefined, 'shown']])('leaves an untouched textarea and its app with one text (defaultValue %j)', async (defaultValue, expected) => {
    await show({ control: 'textarea', mode: 'bind', field: { value: 'shown', defaultValue } });
    await resetAndTell();
    expect([field().value, appText()]).toEqual([expected, expected]);
    await press('update');
    expect([field().value, appText()]).toEqual([expected, expected]);
  });

  it.each([
    ['input', undefined], ['input', 'start'], ['textarea', undefined], ['textarea', 'start'],
  ] as const)('leaves the text the app puts back in its own reset handler in the %s (defaultValue %j)', async (control, defaultValue) => {
    await show({ control, mode: 'bind', field: { value: 'stored', defaultValue }, onResetSet: 'original' });
    for (const edit of [() => type('typed'), () => type('typed again'), () => press('set')]) {
      await edit();
      await resetAndTell();
      expect([field().value, appText()]).toEqual(['original', 'original']);
    }
  });

  it('leaves the original in a form nobody touched when the app puts it back on a reset', async () => {
    await show({ control: 'textarea', mode: 'bind', field: { value: 'original' }, onResetSet: 'original' });
    await resetAndTell();
    expect([field().value, appText()]).toEqual(['original', 'original']);
  });

  it('takes back typed text the app changed as it came in, but not a text the app set later', async () => {
    await show({ control: 'textarea', mode: 'bind', field: { value: '' }, normalize: (text: string) => text.trim() });
    await type('typed ');
    expect(appText()).toBe('typed');
    await resetAndTell();
    expect([field().value, appText()]).toEqual(['', '']);
    await type('typed ');
    await press('set');
    await resetAndTell();
    expect([field().value, appText()]).toEqual(['set', 'set']);
  });

  it('keeps the value the app sets while its form is being reset', async () => {
    await show({ control: 'textarea', mode: 'bind', field: { value: 'shown' } });
    await type('typed');
    screen.getByTestId('form').addEventListener('reset', () => screen.getByTestId('set').click());
    await reset();
    await new Promise((resolve) => { setTimeout(resolve); });
    expect([field().value, appText()]).toEqual(['set', 'set']);
  });

  it.each(controls)('changes nothing in the %s when the app cancels the reset', async (control) => {
    await show({ control, mode: 'bind' });
    await type('typed');
    screen.getByTestId('form').addEventListener('reset', (event) => event.preventDefault());
    await reset();
    await new Promise((resolve) => { setTimeout(resolve); });
    expect([field().value, appText()]).toEqual(['typed', 'typed']);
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
    expect(field().defaultValue).toBe(defaultValue ?? '');
  });

  it.each(controls)('reaches the app that binds the %s, and a value the app sets afterwards is shown', async (control) => {
    await show({ control, mode: 'bind' });
    await type('typed');
    expect(screen.getByTestId('text').textContent).toBe('typed');
    await press('set');
    expect(field().value).toBe('set');
    // From here on the value is the app's: taking it away empties the field.
    await type('set, then typed');
    await press('clear');
    expect(field().value).toBe('');
  });

  it('is removed from an input when the app that binds it takes the text away', async () => {
    await show({ control: 'input', mode: 'bind' });
    await type('typed');
    await press('clear');
    expect(field().value).toBe('');
    await type('more');
    await press('clear');
    expect(field().value).toBe('');
  });
});
