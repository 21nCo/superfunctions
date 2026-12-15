// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import {
  FIRST_PARTY_THEMES,
  definePolicy,
  type AppearancePolicyInput,
  type AppearanceProfileRegistry,
  type SavedAppearance,
} from '@uifn/theme';
import AppearanceHarness from './fixtures/AppearanceHarness.svelte';
import SettingsHarness from './fixtures/SettingsHarness.svelte';
import ReactiveAppearanceHarness from './fixtures/ReactiveAppearanceHarness.svelte';
import NestedSettingsHarness from './fixtures/NestedSettingsHarness.svelte';
import { deriveSchemeFamilies, mergeLabels } from '../src/settings/appearance.js';
import { DEFAULT_APPEARANCE_PROFILES_LABELS, DEFAULT_APPEARANCE_SETTINGS_LABELS, type AppearanceSettingsLabelOverrides } from '../src/index.js';

afterEach(() => cleanup());

const registry: AppearanceProfileRegistry = {
  typefaces: [
    { id: 'humanist', label: 'Humanist', family: 'system-ui, sans-serif' },
    { id: 'serif', label: 'Serif', family: 'Georgia, serif' },
  ],
};

function setup(input: AppearancePolicyInput = {}, options: { appearance?: SavedAppearance; registry?: AppearanceProfileRegistry; dir?: 'ltr' | 'rtl'; families?: { id: string; label: string; light?: string; dark?: string }[]; labels?: Record<string, unknown>; save?: (appearance: SavedAppearance) => unknown; onerror?: (error: unknown, appearance: SavedAppearance) => void; inForm?: boolean } = {}) {
  const reg = options.registry ?? registry;
  const policy = definePolicy(input, reg);
  const save = vi.fn(options.save);
  const onchange = vi.fn();
  const result = render(AppearanceHarness, {
    props: { policy, registry: reg, appearance: options.appearance, store: { save }, onchange, dir: options.dir, families: options.families, labels: options.labels, inForm: options.inForm, onerror: options.onerror },
  });
  const last = () => save.mock.calls.at(-1)?.[0] as SavedAppearance | undefined;
  const effective = () => onchange.mock.calls.at(-1)?.[1];
  return { ...result, policy, save, onchange, last, effective };
}

const group = (name: string) => screen.getByRole('group', { name });
const radio = (groupName: string, name: string) => within(group(groupName)).getByRole('radio', { name }) as HTMLInputElement;
const checkedIn = (groupName: string) => within(group(groupName)).getAllByRole('radio').find((input) => (input as HTMLInputElement).checked)?.getAttribute('value');
const groupNames = () => screen.queryAllByRole('group').map((element) => element.querySelector('legend')?.textContent);

describe('AppearanceSettings', () => {
  it('shows every axis the policy makes editable, with the effective choices checked', () => {
    setup();
    expect(groupNames()).toEqual(['Mode', 'Color scheme', 'Shape', 'Typeface', 'Interface size', 'Density']);
    expect(checkedIn('Mode')).toBe('system');
    expect(checkedIn('Color scheme')).toBe('uifn');
    expect(checkedIn('Shape')).toBe('soft');
    expect(checkedIn('Interface size')).toBe('1');
    expect(checkedIn('Density')).toBe('comfortable');
    expect(within(group('Typeface')).getAllByRole('radio').map((input) => input.getAttribute('value'))).toEqual(['humanist', 'serif']);
    expect(within(group('Interface size')).getAllByRole('radio').map((input) => input.closest('label')?.textContent?.trim())).toEqual(['88%', '94%', '100%', '106%', '113%', '125%']);
    expect(screen.getByRole('button', { name: 'Reset to defaults' })).toBeTruthy();
  });

  it('hides fixed axes and offers only the allowed options', () => {
    setup({
      'scheme.mode': { mode: 'fixed', value: 'dark' },
      shape: { mode: 'editable', options: ['soft', 'round'] },
      typeface: { mode: 'fixed', value: 'serif' },
      size: { mode: 'fixed', value: 1 },
      density: { mode: 'editable', options: ['compact', 'comfortable'] },
    });
    expect(groupNames()).toEqual(['Color scheme', 'Shape', 'Density']);
    expect(within(group('Shape')).getAllByRole('radio').map((input) => input.getAttribute('value'))).toEqual(['soft', 'round']);
    expect(within(group('Density')).getAllByRole('radio').map((input) => input.getAttribute('value'))).toEqual(['compact', 'comfortable']);
  });

  it('shows only the colour scheme when it is the only editable setting', () => {
    setup({
      shape: { mode: 'fixed', value: 'square' },
      typeface: { mode: 'fixed', value: undefined },
      size: { mode: 'fixed', value: 1 },
      density: { mode: 'fixed', value: 'comfortable' },
    });
    expect(groupNames()).toEqual(['Mode', 'Color scheme']);
  });

  it('shows a note and no reset when the policy fixes every setting', () => {
    setup({
      'scheme.mode': { mode: 'fixed', value: 'light' },
      'scheme.light': { mode: 'fixed', value: 'uifn-light' },
      'scheme.dark': { mode: 'fixed', value: 'uifn-dark' },
      shape: { mode: 'fixed', value: 'square' },
      typeface: { mode: 'fixed', value: undefined },
      size: { mode: 'fixed', value: 1 },
      density: { mode: 'fixed', value: 'comfortable' },
    });
    expect(screen.queryAllByRole('group')).toHaveLength(0);
    expect(screen.getByText('These appearance settings are managed for you.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reset to defaults' })).toBeNull();
  });

  it('updates and saves the appearance as soon as an editable axis changes', async () => {
    const { save, last, effective } = setup();
    await fireEvent.click(radio('Shape', 'Round'));
    expect(last()).toEqual({ shape: 'round' });
    expect(effective().shape).toBe('round');
    expect(checkedIn('Shape')).toBe('round');
    await fireEvent.click(radio('Mode', 'Dark'));
    await fireEvent.click(radio('Typeface', 'Serif'));
    await fireEvent.click(radio('Interface size', '113%'));
    await fireEvent.click(radio('Density', 'Compact'));
    expect(last()).toEqual({ shape: 'round', scheme: { mode: 'dark' }, typeface: 'serif', size: 1.125, density: 'compact' });
    expect(effective()).toMatchObject({ scheme: { mode: 'dark', light: 'uifn-light', dark: 'uifn-dark' }, typeface: 'serif', size: 1.125, density: 'compact' });
    expect(save).toHaveBeenCalledTimes(5);
  });

  it('picks a paired light and dark theme from a family', async () => {
    const { last, effective } = setup();
    const families = within(group('Color scheme')).getAllByRole('radio');
    expect(families.map((input) => input.closest('label')?.textContent?.trim())).toEqual(['Standard', 'High contrast']);
    await fireEvent.click(radio('Color scheme', 'High contrast'));
    expect(last()).toEqual({ scheme: { light: 'uifn-high-contrast-light', dark: 'uifn-high-contrast-dark' } });
    expect(effective().scheme).toEqual({ mode: 'system', light: 'uifn-high-contrast-light', dark: 'uifn-high-contrast-dark' });
    expect(checkedIn('Color scheme')).toBe('uifn-high-contrast');
    const swatches = group('Color scheme').querySelectorAll('[data-theme-id]');
    expect([...swatches].map((swatch) => swatch.getAttribute('data-theme-id'))).toEqual(['uifn-light', 'uifn-dark', 'uifn-high-contrast-light', 'uifn-high-contrast-dark']);
    expect((swatches[0].firstElementChild as HTMLElement).style.backgroundColor).not.toBe('');
  });

  it('changes only the editable side of a pair', async () => {
    const { last } = setup({ 'scheme.dark': { mode: 'fixed', value: 'uifn-dark' } });
    expect(group('Color scheme').querySelectorAll('[data-theme-id]')).toHaveLength(2);
    await fireEvent.click(radio('Color scheme', 'High contrast'));
    expect(last()).toEqual({ scheme: { light: 'uifn-high-contrast-light' } });
  });

  it('uses the families the app passes', async () => {
    const { last } = setup({}, { families: [{ id: 'mixed', label: 'Mixed', light: 'uifn-light', dark: 'uifn-high-contrast-dark' }, { id: 'plain', label: 'Plain', light: 'uifn-light', dark: 'uifn-dark' }] });
    expect(checkedIn('Color scheme')).toBe('plain');
    await fireEvent.click(radio('Color scheme', 'Mixed'));
    expect(last()).toEqual({ scheme: { light: 'uifn-light', dark: 'uifn-high-contrast-dark' } });
  });

  it('offers separate light and dark pickers when families cannot reach every allowed theme', async () => {
    const paper = { theme: { ...FIRST_PARTY_THEMES['uifn-light'], name: 'paper' } };
    const { last } = setup({}, { registry: { ...registry, themes: { paper } } });
    expect(groupNames().slice(0, 3)).toEqual(['Mode', 'Light color scheme', 'Dark color scheme']);
    expect(within(group('Light color scheme')).getAllByRole('radio').map((input) => input.closest('label')?.textContent?.trim())).toEqual(['Standard', 'High contrast', 'Paper']);
    expect(within(group('Dark color scheme')).getAllByRole('radio').map((input) => input.getAttribute('value'))).toEqual(['uifn-dark', 'uifn-high-contrast-dark']);
    await fireEvent.click(radio('Light color scheme', 'Paper'));
    expect(last()).toEqual({ scheme: { light: 'paper' } });
  });

  it('resets editable axes to the policy defaults and keeps saved choices for fixed axes', async () => {
    const { last, effective } = setup(
      { shape: { mode: 'editable', options: ['square', 'soft'], default: 'square' }, size: { mode: 'fixed', value: 1 } },
      { appearance: { shape: 'soft', size: 1.25, density: 'spacious', scheme: { mode: 'dark' } } },
    );
    expect(checkedIn('Shape')).toBe('soft');
    await fireEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    expect(last()).toEqual({ size: 1.25 });
    expect(effective()).toMatchObject({ shape: 'square', size: 1, density: 'comfortable', scheme: { mode: 'system' } });
    expect(checkedIn('Shape')).toBe('square');
    expect(checkedIn('Density')).toBe('comfortable');
  });

  it('keeps a saved choice the policy overrides when another axis changes', async () => {
    const { last } = setup({ shape: { mode: 'fixed', value: 'soft' } }, { appearance: { shape: 'round' } });
    await fireEvent.click(radio('Density', 'Spacious'));
    expect(last()).toEqual({ shape: 'round', density: 'spacious' });
  });

  it('offers every scheme option a product lists, its default included', async () => {
    const { last } = setup({ 'scheme.light': { mode: 'editable', options: ['uifn-light', 'uifn-dark'], default: 'uifn-dark' } });
    expect(groupNames()).toContain('Light color scheme');
    expect(within(group('Light color scheme')).getAllByRole('radio').map((input) => input.closest('label')?.textContent?.trim())).toEqual(['Standard (Light)', 'Standard (Dark)']);
    expect(checkedIn('Light color scheme')).toBe('uifn-dark');
    await fireEvent.click(radio('Light color scheme', 'Standard (Light)'));
    await fireEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    expect(last()).toEqual({});
    expect(checkedIn('Light color scheme')).toBe('uifn-dark');
  });

  it('accepts app families that pair any themes the policy allows', async () => {
    const { last } = setup({}, { families: [{ id: 'plain', label: 'Plain', light: 'uifn-light', dark: 'uifn-dark' }, { id: 'midnight', label: 'Midnight', light: 'uifn-dark', dark: 'uifn-dark' }] });
    await fireEvent.click(radio('Color scheme', 'Midnight'));
    expect(last()).toEqual({ scheme: { light: 'uifn-dark', dark: 'uifn-dark' } });
    expect(checkedIn('Color scheme')).toBe('midnight');
  });

  it('shows one card per distinct choice', () => {
    setup({ 'scheme.dark': { mode: 'fixed', value: 'uifn-dark' } }, { families: [
      { id: 'a', label: 'First', light: 'uifn-light', dark: 'uifn-dark' },
      { id: 'b', label: 'Second', light: 'uifn-light', dark: 'uifn-high-contrast-dark' },
      { id: 'c', label: 'Third', light: 'uifn-high-contrast-light', dark: 'uifn-dark' },
    ] });
    expect(within(group('Color scheme')).getAllByRole('radio').map((input) => input.getAttribute('value'))).toEqual(['a', 'c']);
  });

  it('names derived families through labels', () => {
    setup({}, { labels: { scheme: 'Palette', families: { uifn: 'Classique', 'uifn-high-contrast': 'Contraste élevé' } } });
    expect(within(group('Palette')).getAllByRole('radio').map((input) => input.closest('label')?.textContent?.trim())).toEqual(['Classique', 'Contraste élevé']);
  });

  it('applies a change even when the store throws, and reports the error', async () => {
    const failure = new Error('test-quota-exceeded');
    const onerror = vi.fn();
    const { onchange } = setup({}, { save: () => { throw failure; }, onerror });
    await fireEvent.click(radio('Shape', 'Round'));
    expect(onchange).toHaveBeenCalledTimes(1);
    expect(checkedIn('Shape')).toBe('round');
    expect(onerror).toHaveBeenCalledWith(failure, expect.objectContaining({ shape: 'round' }));
  });

  it('applies a change when the store rejects, without an unhandled rejection', async () => {
    const failure = new Error('test-save-rejected');
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const onerror = vi.fn();
      const { onchange } = setup({}, { save: () => Promise.reject(failure), onerror });
      await fireEvent.click(radio('Shape', 'Round'));
      expect(onchange).toHaveBeenCalledTimes(1);
      expect(checkedIn('Shape')).toBe('round');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(onerror).toHaveBeenCalledWith(failure, expect.objectContaining({ shape: 'round' }));
      cleanup();

      // Without onerror the failure is logged instead.
      setup({}, { save: () => Promise.reject(failure) });
      await fireEvent.click(radio('Density', 'Compact'));
      expect(checkedIn('Density')).toBe('compact');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(consoleError).toHaveBeenCalledWith(expect.any(String), failure);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
      consoleError.mockRestore();
    }
  });

  it.each([
    ['returns false', () => false],
    ['resolves to false', () => Promise.resolve(false)],
  ])('reports a store that %s, keeping the change', async (_case, save) => {
    const onerror = vi.fn();
    setup({}, { save, onerror });
    await fireEvent.click(radio('Shape', 'Round'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(checkedIn('Shape')).toBe('round');
    expect(onerror).toHaveBeenCalledTimes(1);
    expect(onerror).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ shape: 'round' }));
  });

  it('calls an onerror that throws only once for a false result', async () => {
    const onerror = vi.fn((error: unknown) => { throw error; });
    setup({}, { save: () => false, onerror });
    const handler = (event: ErrorEvent) => event.preventDefault();
    window.addEventListener('error', handler);
    try {
      await fireEvent.click(radio('Shape', 'Round')).catch(() => {});
    } finally {
      window.removeEventListener('error', handler);
    }
    expect(onerror).toHaveBeenCalledTimes(1);
    expect(checkedIn('Shape')).toBe('round');
  });

  it('reports nothing when a store saves through a thenable that fulfils', async () => {
    const onerror = vi.fn();
    setup({}, { save: () => ({ then: (resolve: (value: unknown) => void) => resolve(undefined) }), onerror });
    await fireEvent.click(radio('Shape', 'Round'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onerror).not.toHaveBeenCalled();
  });

  it('reports a native promise whose then getter throws', async () => {
    const onerror = vi.fn();
    const result = Promise.resolve(undefined);
    const failure = new Error('test-getter');
    Object.defineProperty(result, 'then', { get() { throw failure; } });
    setup({}, { save: () => result, onerror });
    await fireEvent.click(radio('Shape', 'Round'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onerror).toHaveBeenCalledWith(failure, expect.objectContaining({ shape: 'round' }));
  });

  it('reads the then of a save result once', async () => {
    let reads = 0;
    const result = Object.defineProperty({}, 'then', { get() { reads += 1; return (resolve: (value: unknown) => void) => resolve(undefined); } });
    setup({}, { save: () => result });
    await fireEvent.click(radio('Shape', 'Round'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads).toBe(1);
  });

  it('keeps a default label when a label map entry is undefined', () => {
    setup({}, { labels: { families: { uifn: undefined, 'uifn-high-contrast': 'Contraste élevé' } } });
    expect(within(group('Color scheme')).getAllByRole('radio').map((input) => input.closest('label')?.textContent?.trim())).toEqual(['Standard', 'Contraste élevé']);
    expect(mergeLabels({ modes: { dark: undefined } }).modes.dark).toBe('Dark');
  });

  it('freezes the nested default label maps', () => {
    for (const key of ['modes', 'shapes', 'densities', 'families'] as const) {
      expect(Object.isFrozen(DEFAULT_APPEARANCE_SETTINGS_LABELS[key])).toBe(true);
    }
    expect(() => { (DEFAULT_APPEARANCE_SETTINGS_LABELS.families as Record<string, string>).uifn = 'Changed'; }).toThrow(TypeError);
    expect(mergeLabels(undefined).families.uifn).toBe('Standard');
    expect(Object.isFrozen(DEFAULT_APPEARANCE_PROFILES_LABELS.errors)).toBe(true);
  });

  it('follows in-place edits of a $state appearance and takes a $state registry', async () => {
    render(ReactiveAppearanceHarness);
    expect(checkedIn('Mode')).toBe('light');
    expect(within(group('Light color scheme')).getAllByRole('radio').map((input) => input.getAttribute('value'))).toContain('paper');
    await fireEvent.click(screen.getByRole('button', { name: 'Make dark' }));
    expect(checkedIn('Mode')).toBe('dark');
  });

  it('keeps a choice the app adds in place when users change another one', async () => {
    render(ReactiveAppearanceHarness);
    await fireEvent.click(screen.getByRole('button', { name: 'Make compact' }));
    expect(checkedIn('Density')).toBe('compact');
    await fireEvent.click(radio('Shape', 'Round'));
    expect(JSON.parse(screen.getByTestId('saved').textContent!)).toMatchObject({ density: 'compact', shape: 'round' });
  });

  it('keeps the scheme pickers and focus in place while a theme is chosen', async () => {
    setup({}, { appearance: { scheme: { light: 'uifn-dark' } } });
    expect(groupNames()).toContain('Color scheme');
    expect(checkedIn('Color scheme')).toBeUndefined();
    const first = within(group('Color scheme')).getAllByRole('radio')[0];
    first.focus();
    await fireEvent.keyDown(first, { key: 'End' });
    expect(checkedIn('Color scheme')).toBe('uifn-high-contrast');
    expect(document.activeElement?.getAttribute('value')).toBe('uifn-high-contrast');
  });

  it('offers the scheme a reset lands on, even from the other side', async () => {
    const darkDefault = { ...registry, defaults: { scheme: { mode: 'light', light: 'uifn-dark' } } } as AppearanceProfileRegistry;
    setup({}, { registry: darkDefault, appearance: { scheme: { light: 'uifn-light' } } });
    await fireEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    expect(checkedIn('Light color scheme')).toBe('uifn-dark');
  });

  it('uses separate scheme pickers when the default pair is not a family', async () => {
    const mixed = { ...registry, defaults: { scheme: { light: 'uifn-high-contrast-light', dark: 'uifn-dark' } } } as AppearanceProfileRegistry;
    setup({}, { registry: mixed, appearance: { scheme: { light: 'uifn-light' } } });
    expect(groupNames()).not.toContain('Color scheme');
    await fireEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    expect(checkedIn('Light color scheme')).toBe('uifn-high-contrast-light');
    expect(checkedIn('Dark color scheme')).toBe('uifn-dark');
  });

  it('keeps the families an app names paired even when the default pair is not one of them', () => {
    setup({}, { families: [{ id: 'contrast', label: 'High contrast', light: 'uifn-high-contrast-light', dark: 'uifn-high-contrast-dark' }] });
    expect(groupNames()).toContain('Color scheme');
    expect(groupNames()).not.toContain('Light color scheme');
    expect(within(group('Color scheme')).getAllByRole('radio').map((input) => input.getAttribute('value'))).toEqual(['contrast']);
  });

  it('extends the default label maps instead of replacing them', () => {
    setup({}, { labels: { families: { acme: 'Acme' }, modes: undefined } });
    expect(within(group('Color scheme')).getByRole('radio', { name: /Standard/ })).toBeTruthy();
    expect(radio('Mode', 'Dark')).toBeTruthy();
  });

  it('offers no scheme choice when the policy allows none of the families an app names', () => {
    setup({ 'scheme.light': { mode: 'editable', options: ['uifn-high-contrast-light'], default: 'uifn-high-contrast-light' } }, { families: [{ id: 'standard', label: 'Standard', light: 'uifn-light', dark: 'uifn-dark' }] });
    expect(groupNames()).not.toContain('Color scheme');
    expect(groupNames()).not.toContain('Light color scheme');
    expect(groupNames()).not.toContain('Dark color scheme');
  });

  it('takes part of a label map in its typed overrides', () => {
    const labels: AppearanceSettingsLabelOverrides = { modes: { dark: 'Nuit' } };
    setup({}, { labels });
    expect(radio('Mode', 'Nuit')).toBeTruthy();
    expect(radio('Mode', 'Light')).toBeTruthy();
  });

  it('keeps its radios out of a surrounding form', async () => {
    setup({}, { inForm: true });
    const form = screen.getByRole('form', { name: 'Preferences' }) as HTMLFormElement;
    expect([...new FormData(form).keys()]).toEqual([]);
    form.reset();
    expect(checkedIn('Shape')).toBe('soft');
  });

  it('skips getters on a saved appearance, as the policy resolver does', () => {
    const saved = { density: 'compact' } as Record<string, unknown>;
    Object.defineProperty(saved, 'shape', { enumerable: true, get() { throw new Error('test-getter'); } });
    setup({}, { appearance: saved as SavedAppearance });
    expect(checkedIn('Shape')).toBe('soft');
    expect(checkedIn('Density')).toBe('compact');
  });

  it('groups a stem theme with its family whatever the registration order', () => {
    const themes = {
      'ocean-light': { theme: { ...FIRST_PARTY_THEMES['uifn-light'], name: 'ocean-light' } },
      ocean: { theme: { ...FIRST_PARTY_THEMES['uifn-light'], name: 'ocean' } },
      'ocean-dark': { theme: { ...FIRST_PARTY_THEMES['uifn-dark'], name: 'ocean-dark' } },
    };
    expect(deriveSchemeFamilies({ themes }, ['ocean-light', 'ocean', 'ocean-dark'])).toEqual([
      { id: 'ocean-light', label: 'Ocean light', light: 'ocean-light' },
      { id: 'ocean', label: 'Ocean', light: 'ocean', dark: 'ocean-dark' },
    ]);
  });

  it('gives each theme a family when suffixed ids collide', () => {
    const dark = (name: string) => ({ theme: { ...FIRST_PARTY_THEMES['uifn-dark'], name } });
    const themes = { paper: dark('paper'), 'paper-dark-dark': dark('paper-dark-dark'), 'paper-dark': dark('paper-dark') };
    const families = deriveSchemeFamilies({ themes }, ['paper', 'paper-dark-dark', 'paper-dark']);
    expect(families.map((family) => family.dark).sort()).toEqual(['paper', 'paper-dark', 'paper-dark-dark']);
    expect(new Set(families.map((family) => family.id)).size).toBe(3);
  });

  it('operates every picker from the keyboard', async () => {
    const { last } = setup();
    const expectations: [string, string, string, string][] = [
      // group, next after the checked option, after Home, after End
      ['Mode', 'system', 'light', 'system'],
      ['Color scheme', 'uifn-high-contrast', 'uifn', 'uifn-high-contrast'],
      ['Shape', 'round', 'square', 'round'],
      ['Typeface', 'serif', 'humanist', 'serif'],
      ['Interface size', '1.0625', '0.875', '1.25'],
      ['Density', 'spacious', 'compact', 'spacious'],
    ];
    for (const [name, next, first, end] of expectations) {
      const inputs = within(group(name)).getAllByRole('radio') as HTMLInputElement[];
      const start = inputs.find((input) => input.checked) ?? inputs[0];
      start.focus();
      await fireEvent.keyDown(start, { key: name === 'Mode' ? 'ArrowLeft' : 'ArrowRight' });
      if (name === 'Mode') {
        // Mode starts on its last option (System): left moves back to Dark, then right returns to System.
        expect(checkedIn(name)).toBe('dark');
        await fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
      }
      expect(checkedIn(name)).toBe(next);
      expect((document.activeElement as HTMLInputElement).value).toBe(next);
      await fireEvent.keyDown(document.activeElement!, { key: 'Home' });
      expect(checkedIn(name)).toBe(first);
      await fireEvent.keyDown(document.activeElement!, { key: 'End' });
      expect(checkedIn(name)).toBe(end);
      await fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
      expect(checkedIn(name)).toBe(first);
    }
    expect(last()).toMatchObject({ shape: 'square', typeface: 'humanist', size: 0.875, density: 'compact' });
    const reset = screen.getByRole('button', { name: 'Reset to defaults' });
    reset.focus();
    await fireEvent.click(reset);
    expect(last()).toEqual({});
  });

  it('mirrors the left and right arrows in right-to-left text', async () => {
    setup({}, { dir: 'rtl' });
    const soft = radio('Shape', 'Soft');
    soft.focus();
    await fireEvent.keyDown(soft, { key: 'ArrowLeft' });
    expect(checkedIn('Shape')).toBe('round');
    await fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(checkedIn('Shape')).toBe('soft');
  });

  it('leaves modified arrow keys to the browser', async () => {
    const { save } = setup();
    const soft = radio('Shape', 'Soft');
    soft.focus();
    await fireEvent.keyDown(soft, { key: 'ArrowRight', altKey: true });
    expect(save).not.toHaveBeenCalled();
  });
});

function viewport(wide: boolean) {
  const listeners = new Set<() => void>();
  const media = {
    matches: wide,
    addEventListener: (_type: 'change', listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: 'change', listener: () => void) => listeners.delete(listener),
  };
  return {
    matchMedia: vi.fn(() => media),
    set(next: boolean) {
      media.matches = next;
      for (const listener of listeners) listener();
    },
    count: () => listeners.size,
  };
}

describe('SettingsLayout', () => {
  let original: typeof window.matchMedia;
  beforeEach(() => { original = window.matchMedia; });
  afterEach(() => { window.matchMedia = original; });

  function setupLayout(wide: boolean, props: { current?: string; withLinks?: boolean; without?: string; revised?: boolean } = {}) {
    const media = viewport(wide);
    window.matchMedia = media.matchMedia as unknown as typeof window.matchMedia;
    const oncurrent = vi.fn();
    const result = render(SettingsHarness, { props: { ...props, oncurrent } });
    return { ...result, media, oncurrent };
  }

  const nav = () => screen.queryByRole('navigation', { name: 'Settings' });

  it('shows the section list beside the first section on wide screens', async () => {
    const { media, oncurrent } = setupLayout(true);
    await tick();
    expect(media.matchMedia).toHaveBeenCalledWith('(min-width: 768px)');
    expect(within(nav()!).getAllByRole('button').map((button) => button.textContent?.trim())).toEqual(['Profile', 'Appearance', 'Notifications']);
    expect(screen.getByRole('button', { name: 'Profile' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('region', { name: 'Profile' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Profile' })).toBeTruthy();
    expect(screen.getByText('Your name and photo.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'All settings' })).toBeNull();

    const appearance = screen.getByRole('button', { name: 'Appearance' });
    appearance.focus();
    await fireEvent.click(appearance);
    expect(oncurrent).toHaveBeenLastCalledWith('appearance');
    expect(screen.getByText('Appearance fields')).toBeTruthy();
    expect(appearance.getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('button', { name: 'Profile' }).hasAttribute('aria-current')).toBe(false);
    expect(document.activeElement).toBe(appearance);
  });

  it('shows the list, then one section with a way back, on narrow screens', async () => {
    const { oncurrent } = setupLayout(false);
    await tick();
    expect(nav()).toBeTruthy();
    expect(screen.queryByRole('region')).toBeNull();
    expect(screen.getByRole('button', { name: 'Profile' }).hasAttribute('aria-current')).toBe(false);

    await fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    await tick();
    expect(oncurrent).toHaveBeenLastCalledWith('notifications');
    expect(nav()).toBeNull();
    const heading = screen.getByRole('heading', { name: 'Notifications' });
    expect(document.activeElement).toBe(heading);
    expect(screen.getByText('Notification fields')).toBeTruthy();

    await fireEvent.click(screen.getByRole('button', { name: 'All settings' }));
    await tick();
    expect(oncurrent).toHaveBeenLastCalledWith(undefined);
    expect(screen.queryByRole('region')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Notifications' }));
  });

  it('opens a narrow screen on the chosen section and follows the viewport', async () => {
    const { media } = setupLayout(false, { current: 'appearance' });
    await tick();
    expect(nav()).toBeNull();
    expect(screen.getByRole('region', { name: 'Appearance' })).toBeTruthy();
    media.set(true);
    await tick();
    expect(nav()).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Appearance' }).getAttribute('aria-current')).toBe('page');
    expect(screen.queryByRole('button', { name: 'All settings' })).toBeNull();
  });

  it('renders link entries and leaves modified clicks to the browser', async () => {
    const { oncurrent } = setupLayout(true, { withLinks: true });
    await tick();
    const link = screen.getByRole('link', { name: 'Notifications' });
    expect(link.getAttribute('href')).toBe('#notifications');
    await fireEvent.click(link, { ctrlKey: true });
    expect(oncurrent).not.toHaveBeenCalledWith('notifications');
    await fireEvent.click(link);
    expect(oncurrent).toHaveBeenLastCalledWith('notifications');
  });

  it('opens a section from a button with a modifier key held', async () => {
    const { oncurrent } = setupLayout(true);
    await tick();
    await fireEvent.click(screen.getByRole('button', { name: 'Notifications' }), { shiftKey: true });
    expect(oncurrent).toHaveBeenLastCalledWith('notifications');
  });

  it('keeps focus in place when the viewport crosses the breakpoint', async () => {
    const { media, oncurrent } = setupLayout(true);
    await tick();
    const heading = screen.getByRole('heading', { name: 'Profile' });
    heading.focus();
    media.set(false);
    await tick();
    expect(oncurrent).toHaveBeenLastCalledWith('profile');
    expect(screen.getByRole('region', { name: 'Profile' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Profile' }));

    screen.getByRole('button', { name: 'All settings' }).focus();
    media.set(true);
    await tick();
    await tick();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Profile' }));
  });

  it('moves focus from the list to the shown section when the screen narrows', async () => {
    const { media } = setupLayout(true, { current: 'appearance' });
    await tick();
    screen.getByRole('button', { name: 'Appearance' }).focus();
    media.set(false);
    await tick();
    await tick();
    expect(nav()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Appearance' }));
  });

  it('moves focus to the section the app opens on a narrow screen', async () => {
    const { rerender } = setupLayout(false);
    await tick();
    screen.getByRole('button', { name: 'Profile' }).focus();
    await rerender({ current: 'notifications' });
    await tick();
    await tick();
    expect(nav()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Notifications' }));
  });

  it('returns focus to a remaining entry when the app removes the open section', async () => {
    const { rerender } = setupLayout(false, { current: 'appearance' });
    await tick();
    screen.getByRole('heading', { name: 'Appearance' }).focus();
    await rerender({ without: 'appearance' });
    await tick();
    await tick();
    expect(nav()).not.toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Profile/ }));
  });

  it('moves focus to a remaining entry when the app removes the focused one', async () => {
    const { rerender } = setupLayout(false);
    await tick();
    screen.getByRole('button', { name: /Appearance/ }).focus();
    await rerender({ without: 'appearance' });
    await tick();
    await tick();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Profile/ }));
  });

  it('leaves focus alone when another layout loses the entry with the same id', async () => {
    setupLayout(false);
    const other = render(SettingsHarness, { props: {} });
    await tick();
    const focused = screen.getAllByRole('button', { name: /Appearance/ })[0];
    focused.focus();
    await other.rerender({ without: 'appearance' });
    await tick();
    await tick();
    expect(document.activeElement).toBe(focused);
  });

  it('keeps focus in a nested layout when its outer layout updates', async () => {
    const media = viewport(false);
    window.matchMedia = media.matchMedia as unknown as typeof window.matchMedia;
    const { rerender } = render(NestedSettingsHarness, { props: {} });
    await tick();
    const entry = within(screen.getByRole('navigation', { name: 'Account settings' })).getByRole('button', { name: /Email/ });
    entry.focus();
    await rerender({ extra: true });
    await tick();
    await tick();
    expect(document.activeElement).toBe(entry);
  });

  it('moves focus to the heading when the app replaces the shown section\'s content', async () => {
    const { rerender } = setupLayout(true, { current: 'appearance' });
    await tick();
    screen.getByRole('button', { name: 'Edit theme' }).focus();
    await rerender({ revised: true });
    await tick();
    await tick();
    expect(screen.getByText('Revised appearance fields')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Appearance' }));
  });

  it('leaves focus in the section when the app re-renders it with the same content', async () => {
    const { rerender } = setupLayout(true, { current: 'appearance' });
    await tick();
    const control = screen.getByRole('button', { name: 'Edit theme' });
    control.focus();
    await rerender({ withLinks: true });
    await tick();
    await tick();
    expect(document.activeElement).toBe(control);
  });

  it('stops listening to the viewport when it unmounts', async () => {
    const { media, unmount } = setupLayout(true);
    await tick();
    expect(media.count()).toBe(1);
    unmount();
    expect(media.count()).toBe(0);
  });
});
