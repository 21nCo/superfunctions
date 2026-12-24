import { cleanup, render, screen } from '@testing-library/svelte';
import { VERSION } from 'svelte/compiler';
import { afterEach, describe, expect, it } from 'vitest';
import InputDefaultHarness from './fixtures/InputDefaultHarness.svelte';
import { serverContainer, useSsrHarness } from './ssr-support';
import { settle, watchWrites } from './typing-support';

type Props = Record<string, unknown>;

/**
 * The default of an Input, mounted and hydrated, drawn by UIfn and by the app. Svelte 5.57 changed when hydration takes
 * the default of an app's own `<input {...props}>` away, so a package on each side of that version runs these.
 */
export function describeInputDefault(version: RegExp) {
  const { renderSsr, hydrateStrict } = useSsrHarness('/tests/input-default-ssr-entry.ts', 'renderInputDefaultSsr', InputDefaultHarness);
  afterEach(() => cleanup());

  const field = () => screen.getByTestId<HTMLInputElement>('field');
  const sent = () => new FormData(screen.getByTestId<HTMLFormElement>('form')).get('field');
  const reset = async () => {
    screen.getByTestId<HTMLFormElement>('form').reset();
    await settle();
  };
  const show = async (hydrated: boolean, props: { field: Props; drawn?: Props }) => {
    let app: Props;
    if (hydrated) app = hydrateStrict(serverContainer(renderSsr(props)), props).app;
    else app = render(InputDefaultHarness, { props }).component as Props;
    await settle();
    return async (next: Props) => {
      (app.set as (next: Props) => void)(next);
      await settle();
    };
  };

  it('runs on the Svelte version it is meant for', () => expect(VERSION).toMatch(version));

  describe.each([
    [false, undefined], [false, {}], [true, undefined], [true, {}],
  ] as const)('an Input with a defaultValue (hydrated: %s, drawn by the app: %j)', (hydrated, drawn) => {
    it.each([['text', 'start', 'typed'], ['number', 5, '15'], ['date', '2026-12-24', '2026-12-31']])('goes back to it on a reset (%s)', async (type, defaultValue, typed) => {
      await show(hydrated, { field: { type, defaultValue }, drawn });
      expect([field().value, sent()]).toEqual([String(defaultValue), String(defaultValue)]);
      await reset();
      expect([field().value, sent()]).toEqual([String(defaultValue), String(defaultValue)]);
      await watchWrites(field()).type(typed);
      expect(field().value).toBe(typed);
      await reset();
      expect([field().value, sent()]).toEqual([String(defaultValue), String(defaultValue)]);
    });

    // No reset before the change: a reset makes an edited field follow its default again.
    it('shows a later one while nobody has typed, and only then', async () => {
      const set = await show(hydrated, { field: { defaultValue: 'one' }, drawn });
      await set({ defaultValue: 'two' });
      expect([field().value, field().defaultValue]).toEqual(['two', 'two']);
      await watchWrites(field()).type('typed');
      await set({ defaultValue: 'three' });
      expect([field().value, field().defaultValue]).toEqual(['typed', 'three']);
    });

    it.each([[undefined], [null]])('never holds the text "null" when it goes away (%j)', async (gone) => {
      const set = await show(hydrated, { field: { defaultValue: 'one' }, drawn });
      await set({ defaultValue: gone });
      expect([field().value, field().defaultValue, sent()]).toEqual(['', '', '']);
      await set({ defaultValue: 'two' });
      expect(field().value).toBe('two');
    });

    it.each(['', 'given', 'start'])('takes the value the app gives later, %j, and returns to its default without it', async (value) => {
      const set = await show(hydrated, { field: { defaultValue: 'start' }, drawn });
      await set({ defaultValue: 'start', value });
      expect([field().value, field().defaultValue, sent()]).toEqual([value, value, value]);
      await reset();
      expect(field().value).toBe(value);
      await set({ defaultValue: 'start' });
      expect([field().value, field().defaultValue]).toEqual(['', 'start']);
      await reset();
      expect(field().value).toBe('start');
    });
  });

  describe.each([false, true])('an app that draws the Input itself (hydrated: %s)', (hydrated) => {
    it.each([
      [{ type: 'checkbox', defaultValue: 'yes' }, 'yes'], [{ type: 'radio', defaultValue: 'yes' }, 'yes'],
      [{ type: 'checkbox' }, 'on'], [{ type: 'checkbox', value: 'given' }, 'given'],
    ])('keeps its own defaultChecked (%j)', async (props, value) => {
      await show(hydrated, { field: props, drawn: { defaultChecked: true } });
      expect([field().checked, sent()]).toEqual([true, value]);
    });

    it.each(['hidden', 'submit', ...(hydrated ? ['text'] : [])])('keeps its own value when a %s becomes a checkbox', async (type) => {
      const set = await show(hydrated, { field: { type }, drawn: { value: 'own', checked: true } });
      await set({ type: 'checkbox' });
      field().checked = true;
      expect(sent()).toBe('own');
    });

    it('keeps its own value attribute', async () => {
      await show(hydrated, { field: { type: 'hidden' }, drawn: { value: 'own' } });
      expect(sent()).toBe('own');
    });
  });

  it.each([false, true])('leaves inputs whose value is not text alone without a defaultValue (hydrated: %s)', async (hydrated) => {
    for (const type of ['checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'file', 'hidden']) {
      const set = await show(hydrated, { field: { type } });
      expect(field().hasAttribute('value')).toBe(false);
      await set({ type, 'aria-invalid': true });
      expect([type, field().hasAttribute('value')]).toEqual([type, false]);
      cleanup();
      document.body.replaceChildren();
    }
  });

  it.each(['submit', 'hidden', 'checkbox'])('gives a %s its defaultValue, and then the value of the app', async (type) => {
    const set = await show(false, { field: { type, defaultValue: 'first' } });
    expect([field().value, field().getAttribute('value')]).toEqual(['first', 'first']);
    await set({ type, value: 'second' });
    expect([field().value, field().getAttribute('value')]).toEqual(['second', 'second']);
  });

  it.each(['checkbox', 'radio'])('sends no empty value for a %s once the app takes its value away', async (type) => {
    const set = await show(false, { field: { type, value: 'given' }, drawn: { defaultChecked: true } });
    expect(sent()).toBe('given');
    await set({ type });
    expect(sent()).toBe('on');
    await set({ type, value: 'given', defaultValue: 'start' });
    await set({ type, defaultValue: 'start' });
    expect(sent()).toBe('start');
  });

  describe.each([
    [false, undefined], [false, {}], [true, undefined], [true, {}],
  ] as const)('a box without a value of its own (hydrated: %s, drawn by the app: %j)', (hydrated, drawn) => {
    const check = async () => {
      field().checked = true;
      await settle();
    };

    it.each([['checkbox', undefined], ['checkbox', null], ['radio', undefined], ['radio', null]])('sends no empty value once its defaultValue goes away (%s, %j)', async (type, gone) => {
      const set = await show(hydrated, { field: { type, defaultValue: 'yes' }, drawn });
      await set({ type, defaultValue: gone });
      await check();
      expect(sent()).toBe('on');
      await set({ type, defaultValue: 'later' });
      expect(sent()).toBe('later');
    });

    it.each([['checkbox', {}], ['checkbox', { defaultValue: 'start' }], ['radio', {}], ['radio', { defaultValue: 'start' }]])('never sends the text typed before it became a %s (%j)', async (type, props) => {
      const set = await show(hydrated, { field: props, drawn });
      await watchWrites(field()).type('typed');
      await set({ ...props, type });
      await check();
      expect(sent()).toBe('on');
    });
  });

  it('keeps the text of a field that becomes hidden', async () => {
    const set = await show(false, { field: { defaultValue: 'start' } });
    await watchWrites(field()).type('typed');
    await set({ type: 'hidden', defaultValue: 'start' });
    expect(sent()).toBe('typed');
  });
}
