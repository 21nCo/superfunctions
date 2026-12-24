import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import EarlyEditsHarness from './fixtures/EarlyEditsHarness.svelte';
import { serverContainer, useSsrHarness } from './ssr-support';
import { settle, watchWrites } from './typing-support';

const { renderSsr, hydrateStrict } = useSsrHarness('/tests/early-edits-ssr-entry.ts', 'renderEarlyEditsSsr', EarlyEditsHarness);

afterEach(() => cleanup());

const byId = <T extends HTMLElement = HTMLInputElement>(id: string) => screen.getByTestId<T>(id);
const app = () => JSON.parse(byId('app').textContent ?? '{}') as Record<string, unknown>;
const formData = () => Object.fromEntries(new FormData(byId<HTMLFormElement>('form')));

/** Render on the server, let a person edit the page, then load the scripts. */
async function load(props: Record<string, unknown>, edit?: () => void) {
  const report = vi.fn();
  const container = serverContainer(renderSsr(props));
  edit?.();
  const { assertQuiet } = hydrateStrict(container, { ...props, report });
  await settle();
  assertQuiet();
  return report;
}

const EDITS = {
  text: ['typed', () => { byId('text').value = 'typed'; }, () => byId('text').value],
  area: ['typed\nmore', () => { byId('area').value = 'typed\nmore'; }, () => byId('area').value],
  checked: [true, () => { byId('checked').checked = true; }, () => byId('checked-box').getAttribute('aria-checked') === 'true'],
  radio: ['b', () => { byId('radio-b').checked = true; }, () => (byId('radio-box-b').getAttribute('aria-checked') === 'true' ? 'b' : 'a')],
  select: ['b', () => { byId<HTMLSelectElement>('select').value = 'b'; }, () => byId<HTMLSelectElement>('select').value],
} as const;
const stored = { text: 'stored', area: 'stored', checked: false, radio: 'a', select: 'a' };
const sent = (values: Record<string, unknown>) => {
  const { checked, ...rest } = values;
  // A form sends line breaks as CRLF only on the wire; FormData keeps them as typed.
  return checked ? { ...rest, checked: 'on' } : rest;
};

describe('an edit made before the scripts have loaded', () => {
  it.each(Object.keys(EDITS) as (keyof typeof EDITS)[])('stays in the %s control and reaches the app once', async (control) => {
    const [value, edit, shown] = EDITS[control];
    const report = await load({}, edit);
    expect(shown()).toBe(value);
    expect(report.mock.calls).toEqual([[control, value]]);
    expect(app()).toEqual({ ...stored, [control]: value });
    expect(formData()).toEqual(sent({ ...stored, [control]: value }));
  });

  it('stays in every control at once, also when the app does not bind them', async () => {
    const report = await load({ bound: false }, () => Object.values(EDITS).forEach(([, edit]) => edit()));
    const values = Object.fromEntries(Object.entries(EDITS).map(([control, [value]]) => [control, value]));
    expect(Object.fromEntries(Object.entries(EDITS).map(([control, [, , shown]]) => [control, shown()]))).toEqual(values);
    expect(report.mock.calls).toEqual(Object.entries(values));
    expect(formData()).toEqual(sent(values));
  });

  it.each([
    ['date', '2026-12-24', '2026-12-31'], ['time', '10:30', '11:45'], ['datetime-local', '2026-12-24T10:30', '2026-12-31T11:45'],
    ['number', '5', '15'], ['range', '5', '15'], ['color', '#112233', '#445566'], ['email', 'a@example.com', 'b@example.com'],
    ['date', '2026-12-24', ''],
  ])('stays in a %s field (%s to %s)', async (type, text, typed) => {
    const report = await load({ input: { type }, text }, () => { byId('text').value = typed; });
    expect(byId('text').value).toBe(typed);
    expect(app().text).toBe(typed);
    expect(report.mock.calls).toEqual([['text', typed]]);
  });

  it('unticks a checkbox', async () => {
    const report = await load({ checked: true }, () => { byId('checked').checked = false; });
    expect(byId('checked-box').getAttribute('aria-checked')).toBe('false');
    expect(report.mock.calls).toEqual([['checked', false]]);
    expect(formData()).not.toHaveProperty('checked');
  });

  it('does not change a read-only checkbox or radio group', async () => {
    const report = await load({ readOnly: true }, () => { EDITS.checked[1](); EDITS.radio[1](); });
    expect([byId('checked').checked, byId('radio-a').checked, byId('radio-b').checked]).toEqual([false, true, false]);
    expect(app()).toEqual(stored);
    expect(report).not.toHaveBeenCalled();
  });

  // The two together: neither the kept edit nor a later one is written back, so the caret and undo history stay.
  it.each(['text', 'area'] as const)('and typing afterwards in the %s field are never written back', async (control) => {
    const container = serverContainer(renderSsr({}));
    const field = byId(control);
    const watched = watchWrites(field);
    await watched.type('stXored', 3);
    const { assertQuiet } = hydrateStrict(container, {});
    await settle();
    expect(app()[control]).toBe('stXored');
    expect(field.selectionStart).toBe(3);
    await watched.type('stXYored', 4);
    expect(app()[control]).toBe('stXYored');
    expect(field.selectionStart).toBe(4);
    expect(watched.writes).toEqual([]);
    assertQuiet();
  });
});

describe('controls nobody touched', () => {
  it.each([
    {}, { bound: false }, { checked: true }, { radio: undefined, select: undefined, text: '', area: '' }, { area: 'one\r\ntwo' },
    { input: { type: 'color' }, text: '' }, { input: { type: 'range', min: 10, max: 20 }, text: '' },
    { input: { type: 'range', min: 10, max: 20, step: 5 }, text: '3' }, { input: { type: 'number' }, text: '1.0' },
    { input: { type: 'date' }, text: 'not a date' }, { input: { type: 'hidden' } },
  ])('report nothing, loaded from the server or rendered in the browser (%j)', async (props) => {
    expect((await load(props)).mock.calls).toEqual([]);
    document.body.replaceChildren();
    const report = vi.fn();
    render(EarlyEditsHarness, { props: { ...props, report } });
    await settle();
    expect(report.mock.calls).toEqual([]);
  });

  it('take a value that differs in the browser without calling it an edit', async () => {
    const container = serverContainer(renderSsr({ text: 'server', area: 'server' }));
    const report = vi.fn();
    hydrateStrict(container, { text: 'browser', area: 'browser', checked: true, radio: 'b', select: 'b', report });
    await settle();
    expect([byId('text').value, byId('area').value]).toEqual(['browser', 'browser']);
    expect(formData()).toEqual({ text: 'browser', area: 'browser', checked: 'on', radio: 'b', select: 'b' });
    expect(report).not.toHaveBeenCalled();
  });
});

describe('the server HTML of a Textarea', () => {
  it.each(['plain', '\nstarts on a new line', 'ends </textarea><b>here</b> & there', ''])('holds the text %j', (area) => {
    const container = serverContainer(renderSsr({ area }));
    const textarea = byId('area');
    expect(textarea.value).toBe(area);
    expect(textarea.hasAttribute('value')).toBe(false);
    expect(container.querySelector('b')).toBeNull();
    document.body.replaceChildren();
    serverContainer(renderSsr({ area, bound: false }));
    expect(byId('area').value).toBe(area);
  });
});

describe('the default of a server-rendered input', () => {
  // The server writes the defaultValue of the input it draws itself under its own name, so the field shows it once the scripts have loaded.
  it.each([
    [{ bound: true }, 'value'], [{ bound: false }, 'defaultvalue'], [{ bound: false, rendered: true }, 'value'],
  ] as const)('stays its default once the scripts have loaded (%j, sent as %s)', async (props, attribute) => {
    const html = serverContainer(renderSsr(props));
    const input = html.querySelector('[data-testid="text"]');
    expect(['value', 'defaultvalue'].filter((name) => input?.getAttribute(name) === 'stored')).toEqual([attribute]);
    html.remove();
    await load(props);
    expect(byId('text').value).toBe('stored');
    byId('text').value = 'typed';
    byId<HTMLFormElement>('form').reset();
    await settle();
    expect([byId('text').value, byId('text').defaultValue]).toEqual(['stored', 'stored']);
  });

  it.each([false, true])('is still followed by a field nobody typed in (drawn by the app: %s)', async (rendered) => {
    await load({ bound: false, rendered });
    byId<HTMLFormElement>('form').reset();
    expect(byId('text').value).toBe('stored');
    // The browser shows a new default only in a field that nothing has written to.
    byId('text').defaultValue = 'changed';
    expect(byId('text').value).toBe('changed');
  });
});
