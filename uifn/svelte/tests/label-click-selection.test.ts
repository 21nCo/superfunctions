import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { tick } from 'svelte';
import LabelClickHarness from './fixtures/LabelClickHarness.svelte';
import { serverContainer, useSsrHarness } from './ssr-support';

const { renderSsr, hydrateStrict } = useSsrHarness('/tests/label-click-ssr-entry.ts', 'renderLabelClickSsr', LabelClickHarness);

afterEach(() => cleanup());

async function settle(): Promise<void> {
  for (let index = 0; index < 6; index += 1) {
    await tick();
    await Promise.resolve();
  }
}

const byId = (id: string) => screen.getByTestId(id);
const app = () => JSON.parse(byId('app').textContent ?? '[]') as unknown[];
const form = () => byId('form') as HTMLFormElement;
/** What is on screen, what the form would send and, when bound, what the app holds. */
const seen = () => ({
  screen: [byId('checkbox-box'), byId('a-box'), byId('b-box')].map((box) => box.getAttribute('aria-checked')),
  form: Object.fromEntries(new FormData(form())),
});

const WAYS = {
  'the label text': async (name: string) => userEvent.click(byId(name === 'checkbox' ? 'checkbox-text' : `${name}-text`)),
  'the box': async (name: string) => userEvent.click(byId(`${name}-box`)),
  'the Space key': async (name: string) => {
    byId(`${name}-box`).focus();
    await userEvent.keyboard(' ');
  },
} as const;
const ways = Object.keys(WAYS) as (keyof typeof WAYS)[];

describe.each([
  { inputFirst: true, bound: true }, { inputFirst: false, bound: true }, { inputFirst: true, bound: false },
])('Checkbox and RadioGroup in a label (%j)', (layout) => {
  it.each(ways)('change once through %s', async (way) => {
    const onChecked = vi.fn();
    const onRadio = vi.fn();
    render(LabelClickHarness, { props: { ...layout, checked: false, radio: 'a', onChecked, onRadio } });
    await settle();
    await WAYS[way]('checkbox');
    await WAYS[way]('b');
    await settle();
    expect(seen()).toEqual({ screen: ['true', 'false', 'true'], form: { agree: 'on', pick: 'b' } });
    expect(onChecked.mock.calls).toEqual([[true]]);
    expect(onRadio.mock.calls).toEqual([['b']]);
    if (layout.bound) expect(app()).toEqual([true, 'b']);

    await WAYS[way]('checkbox');
    await settle();
    expect(seen()).toEqual({ screen: ['false', 'false', 'true'], form: { pick: 'b' } });
    expect(onChecked.mock.calls).toEqual([[true], [false]]);
  });
});

describe('Checkbox and RadioGroup in a label', () => {
  it.each(ways)('change once through %s after a server render', async (way) => {
    const onChecked = vi.fn();
    const onRadio = vi.fn();
    const props = { checked: false, radio: 'a', onChecked, onRadio };
    const container = serverContainer(renderSsr(props));
    const { assertQuiet } = hydrateStrict(container, props);
    await settle();
    await WAYS[way]('checkbox');
    await WAYS[way]('b');
    await settle();
    expect(seen()).toEqual({ screen: ['true', 'false', 'true'], form: { agree: 'on', pick: 'b' } });
    expect(app()).toEqual([true, 'b']);
    expect(onChecked.mock.calls).toEqual([[true]]);
    expect(onRadio.mock.calls).toEqual([['b']]);
    assertQuiet();
  });

  it('go back to their defaults on screen, in the form and in the app when the form is reset', async () => {
    const onChecked = vi.fn();
    const onRadio = vi.fn();
    render(LabelClickHarness, { props: { bound: false, checked: false, radio: 'a', onChecked, onRadio } });
    await settle();
    await WAYS['the label text']('checkbox');
    await WAYS['the label text']('b');
    await settle();
    form().reset();
    await settle();
    expect(seen()).toEqual({ screen: ['false', 'true', 'false'], form: { pick: 'a' } });
    expect(onChecked.mock.calls).toEqual([[true], [false]]);
    expect(onRadio.mock.calls).toEqual([['b'], ['a']]);
    // Nothing is left to put back, so a second reset reports nothing.
    form().reset();
    await settle();
    expect(onChecked).toHaveBeenCalledTimes(2);
    expect(onRadio).toHaveBeenCalledTimes(2);
  });

  it.each([{ checked: undefined }, { checked: false }])('clear a bound value when the form is reset (starting at %j)', async (start) => {
    render(LabelClickHarness, { props: start });
    await settle();
    await WAYS['the label text']('checkbox');
    await settle();
    expect(app()[0]).toBe(true);
    form().reset();
    await settle();
    expect(app()[0]).toBe(false);
    expect(seen().screen[0]).toBe('false');
    expect(seen().form).not.toHaveProperty('agree');
  });

  it.each([{ disabled: true }, { readOnly: true }])('do not change when %j', async (locked) => {
    const onChecked = vi.fn();
    const onRadio = vi.fn();
    render(LabelClickHarness, { props: { ...locked, checked: true, radio: 'a', onChecked, onRadio } });
    await settle();
    const before = seen();
    for (const way of ways) {
      await WAYS[way]('checkbox');
      await WAYS[way]('b');
    }
    await settle();
    expect(seen().screen).toEqual(before.screen);
    expect((byId('checkbox-input') as HTMLInputElement).checked).toBe(true);
    // jsdom does not check the earlier radio again after a cancelled click, as browsers do; form-controls.spec.ts in
    // @uifn/dom's browser suite covers that.
    expect((byId('b-input') as HTMLInputElement).checked).toBe(false);
    expect(onChecked).not.toHaveBeenCalled();
    expect(onRadio).not.toHaveBeenCalled();
  });
});
