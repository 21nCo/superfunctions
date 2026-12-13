// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import {
  FIRST_PARTY_THEMES,
  createMemoryProfileStorage,
  createProfileStore,
  definePolicy,
  type AppearancePolicy,
  type AppearanceProfileRegistry,
  type AppearanceProfileStorage,
  type SavedAppearance,
} from '@uifn/theme';
import ProfilesHarness from './fixtures/ProfilesHarness.svelte';
import type { AppearanceSchemeFamily } from '../src/index.js';

afterEach(() => cleanup());

const registry: AppearanceProfileRegistry = {
  typefaces: [
    { id: 'humanist', label: 'Humanist', family: 'system-ui, sans-serif' },
    { id: 'serif', label: 'Serif', family: 'Georgia, serif' },
  ],
};

function setup(options: { appearance?: SavedAppearance; storage?: AppearanceProfileStorage; labels?: Record<string, unknown>; createId?: () => string; families?: AppearanceSchemeFamily[]; inContainer?: boolean; saveAppearance?: (appearance: SavedAppearance) => unknown; registry?: AppearanceProfileRegistry; policy?: AppearancePolicy } = {}) {
  let next = 0;
  const reg = options.registry ?? registry;
  const store = createProfileStore(options.storage ?? createMemoryProfileStorage(), {
    ...reg,
    createId: options.createId ?? (() => `profile-${(next += 1)}`),
  });
  const onapply = vi.fn();
  const onchange = vi.fn();
  const saveAppearance = vi.fn(options.saveAppearance);
  const result = render(ProfilesHarness, {
    props: { store, registry: reg, appearance: options.appearance, labels: options.labels, families: options.families, policy: options.policy, inContainer: options.inContainer, appearanceStore: { save: saveAppearance }, onapply, onchange },
  });
  return { ...result, store, onapply, onchange, saveAppearance };
}

const nameField = () => screen.getByRole('textbox', { name: 'Profile name' }) as HTMLInputElement;
const list = () => screen.getByRole('list', { name: 'Saved profiles' });
const rows = () => within(list()).getAllByRole('listitem');
const row = (name: string) => rows().find((item) => item.querySelector('[data-uifn-settings-part="profile-name-text"]')?.textContent === name)!;
const rowNames = () => screen.queryAllByRole('listitem').map((item) => item.querySelector('[data-uifn-settings-part="profile-name-text"]')?.textContent);
const status = () => screen.getByRole('status').textContent?.trim();
const shown = () => JSON.parse(screen.getByTestId('appearance').textContent ?? 'null');
const settle = async () => { await tick(); await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); };

async function saveProfile(name: string) {
  await fireEvent.input(nameField(), { target: { value: name } });
  await fireEvent.click(screen.getByRole('button', { name: 'Save current appearance' }));
  await settle();
}

function summary(name: string) {
  return Object.fromEntries([...row(name).querySelectorAll('dl > div')].map((item) => [item.querySelector('dt')?.textContent, item.querySelector('dd')?.textContent]));
}

describe('AppearanceProfiles', () => {
  it('starts empty, with the current appearance unsaved', () => {
    setup();
    expect(screen.getByText('No saved profiles yet.')).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Saved profiles' })).toBeNull();
    expect(status()).toBe('The current appearance is not saved as a profile.');
  });

  it('saves the current appearance as a named, active profile with its summary', async () => {
    const { store, onchange } = setup({ appearance: { scheme: { mode: 'dark', dark: 'uifn-high-contrast-dark' }, shape: 'round', typeface: 'serif', size: 1.125 } });
    await saveProfile('  Evening  ');
    expect(rowNames()).toEqual(['Evening']);
    expect(store.list()[0]).toMatchObject({ id: 'profile-1', name: 'Evening', appearance: { shape: 'round', typeface: 'serif', size: 1.125 } });
    expect(store.active?.id).toBe('profile-1');
    expect(row('Evening').getAttribute('aria-current')).toBe('true');
    expect(within(row('Evening')).getByText('Active')).toBeTruthy();
    expect(status()).toBe('');
    expect(nameField().value).toBe('');
    expect(summary('Evening')).toEqual({ 'Color scheme': 'Dark · High contrast', Shape: 'Round', Typeface: 'Serif', 'Interface size': '113%' });
    expect(onchange).toHaveBeenLastCalledWith(store.list());
  });

  it('summarises defaults, a system mode across two families, and a typeface the registry lacks', async () => {
    setup({ appearance: { scheme: { mode: 'system', dark: 'uifn-high-contrast-dark' }, typeface: 'mono-x' } });
    await saveProfile('Mixed');
    expect(summary('Mixed')).toEqual({ 'Color scheme': 'System · Standard / High contrast', Shape: 'Soft', Typeface: 'Default', 'Interface size': '100%' });
    cleanup();
    setup();
    await saveProfile('Plain');
    expect(summary('Plain')).toEqual({ 'Color scheme': 'System · Standard', Shape: 'Soft', Typeface: 'Default', 'Interface size': '100%' });
  });

  it.each([
    ['', 'Enter a profile name.'],
    ['   ', 'Enter a profile name.'],
    ['x'.repeat(61), 'Use 60 or fewer characters for the profile name.'],
    ['work', 'A profile already uses that name.'],
  ])('rejects the name %j with a message on the field', async (name, message) => {
    const { store } = setup();
    await saveProfile('Work');
    await saveProfile(name);
    expect(store.list()).toHaveLength(1);
    const field = nameField();
    const error = screen.getByText(message);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(field.getAttribute('aria-describedby')).toBe(error.id);
    expect(document.activeElement).toBe(field);
    await fireEvent.input(field, { target: { value: 'Other' } });
    expect(screen.queryByText(message)).toBeNull();
    expect(field.getAttribute('aria-invalid')).not.toBe('true');
    expect(field.getAttribute('aria-describedby')).toBeNull();
  });

  it('accepts a 60-character name', async () => {
    const { store } = setup();
    await saveProfile('y'.repeat(60));
    expect(store.list()[0]?.name).toBe('y'.repeat(60));
  });

  it('applies a profile: it becomes active and its appearance is written to the binding', async () => {
    const { store, onapply, saveAppearance } = setup({ appearance: { shape: 'round' } });
    await saveProfile('Round');
    await fireEvent.input(nameField(), { target: { value: 'Square' } });
    store.save('Square', { ...store.list()[0]!.appearance, shape: 'square' });
    await saveProfile('Third');
    expect(store.active?.name).toBe('Third');
    const square = store.list().find((profile) => profile.name === 'Square')!;
    await fireEvent.click(screen.getByRole('button', { name: 'Apply Square' }));
    expect(store.active?.id).toBe(square.id);
    expect(shown()).toMatchObject({ shape: 'square', scheme: { mode: 'system' } });
    expect(onapply).toHaveBeenCalledWith(square, square.appearance);
    expect(saveAppearance).toHaveBeenCalledTimes(1);
    expect(saveAppearance).toHaveBeenLastCalledWith(square.appearance);
    expect(saveAppearance.mock.calls[0]![0]).not.toBe(square.appearance);
    expect(row('Square').getAttribute('aria-current')).toBe('true');
    expect(row('Third').getAttribute('aria-current')).toBeNull();
  });

  it('renames a profile in place and returns focus to its rename button', async () => {
    const { store } = setup();
    await saveProfile('Work');
    await fireEvent.click(screen.getByRole('button', { name: 'Rename Work' }));
    await settle();
    const field = screen.getByRole('textbox', { name: 'New name for Work' }) as HTMLInputElement;
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe('Work');
    await fireEvent.input(field, { target: { value: ' Focus ' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    await settle();
    expect(store.list()[0]?.name).toBe('Focus');
    expect(rowNames()).toEqual(['Focus']);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Rename Focus' }));
  });

  it.each([
    ['', 'Enter a profile name.'],
    ['z'.repeat(61), 'Use 60 or fewer characters for the profile name.'],
    ['HOME', 'A profile already uses that name.'],
  ])('keeps the rename field open for the name %j with a message', async (name, message) => {
    const { store } = setup();
    await saveProfile('Home');
    await saveProfile('Work');
    await fireEvent.click(screen.getByRole('button', { name: 'Rename Work' }));
    await settle();
    const field = screen.getByRole('textbox', { name: 'New name for Work' });
    await fireEvent.input(field, { target: { value: name } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    await settle();
    const error = screen.getByText(message);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(field.getAttribute('aria-describedby')).toBe(error.id);
    expect(document.activeElement).toBe(field);
    expect(store.list().map((profile) => profile.name)).toEqual(['Home', 'Work']);
  });

  it('renames with Enter in the field', async () => {
    const { store } = setup();
    await saveProfile('Work');
    await fireEvent.click(screen.getByRole('button', { name: 'Rename Work' }));
    await settle();
    const field = screen.getByRole('textbox', { name: 'New name for Work' });
    await fireEvent.input(field, { target: { value: 'Desk' } });
    await fireEvent.submit(field.closest('form')!);
    await settle();
    expect(store.list()[0]?.name).toBe('Desk');
  });

  it('cancels a rename with the button or Escape', async () => {
    const { store } = setup();
    await saveProfile('Work');
    await fireEvent.click(screen.getByRole('button', { name: 'Rename Work' }));
    await settle();
    await fireEvent.input(screen.getByRole('textbox', { name: 'New name for Work' }), { target: { value: 'Other' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await settle();
    expect(screen.queryByRole('textbox', { name: 'New name for Work' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Rename Work' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Rename Work' }));
    await settle();
    await fireEvent.keyDown(screen.getByRole('textbox', { name: 'New name for Work' }), { key: 'Escape' });
    await settle();
    expect(screen.queryByRole('textbox', { name: 'New name for Work' })).toBeNull();
    expect(store.list()[0]?.name).toBe('Work');
  });

  it('asks before deleting, and cancelling keeps the profile', async () => {
    const { store } = setup();
    await saveProfile('Work');
    await saveProfile('Home');
    await fireEvent.click(screen.getByRole('button', { name: 'Delete Work' }));
    await settle();
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Delete “Work”?')).toBeTruthy();
    expect(within(dialog).getByText('The profile is removed. This cannot be undone.')).toBeTruthy();
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await settle();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(store.list().map((profile) => profile.name)).toEqual(['Work', 'Home']);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete Work' }));
  });

  it('deletes an inactive profile after confirmation and moves focus to the next profile', async () => {
    const { store, onchange } = setup();
    await saveProfile('Work');
    await saveProfile('Home');
    await saveProfile('Travel');
    await fireEvent.click(screen.getByRole('button', { name: 'Delete Home' }));
    await settle();
    await fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    await settle();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(rowNames()).toEqual(['Work', 'Travel']);
    expect(store.active?.name).toBe('Travel');
    expect(onchange).toHaveBeenLastCalledWith(store.list());
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Apply Travel' }));
  });

  it('deleting the active profile keeps the current appearance, now unsaved', async () => {
    const { store } = setup({ appearance: { shape: 'round' } });
    await saveProfile('Round');
    await fireEvent.click(screen.getByRole('button', { name: 'Delete Round' }));
    await settle();
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('The profile is removed. The current appearance stays as it is, but is no longer saved as a profile.')).toBeTruthy();
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await settle();
    expect(store.list()).toEqual([]);
    expect(store.active).toBeUndefined();
    expect(shown()).toEqual({ shape: 'round' });
    expect(status()).toBe('The current appearance is not saved as a profile.');
    expect(screen.getByText('No saved profiles yet.')).toBeTruthy();
    expect(document.activeElement).toBe(nameField());
  });

  it('says when the store could not keep a change', async () => {
    const storage: AppearanceProfileStorage = { get: () => null, set: () => { throw new Error('quota'); }, remove: () => undefined };
    setup({ storage });
    await saveProfile('Work');
    expect(rowNames()).toEqual(['Work']);
    expect(status()).toBe('Profiles could not be stored on this device, so this change lasts only until the page is closed.');
  });

  it('names a system-mode pair by the family that pairs exactly those themes', async () => {
    const families = [
      { id: 'standard', label: 'Standard', light: 'uifn-light', dark: 'uifn-dark' },
      { id: 'custom', label: 'Custom', light: 'uifn-light', dark: 'uifn-high-contrast-dark' },
    ];
    setup({ appearance: { scheme: { mode: 'system', dark: 'uifn-high-contrast-dark' } }, families });
    await saveProfile('Paired');
    expect(summary('Paired')['Color scheme']).toBe('System · Custom');
  });

  it('announces a name error when Enter submits the field', async () => {
    setup();
    await fireEvent.submit(nameField().closest('form')!);
    await settle();
    expect(screen.getByRole('alert').textContent).toBe('Enter a profile name.');
  });

  it('shows a save failure that is not about the name and keeps the typed name', async () => {
    const { store } = setup({ createId: () => 'same-id' });
    await saveProfile('First');
    await saveProfile('Second');
    expect(store.list().map((profile) => profile.name)).toEqual(['First']);
    expect(screen.getByRole('alert').textContent).toBe('The profile could not be saved. Try again.');
    expect(nameField().value).toBe('Second');
  });

  it('closes a rename with Escape from its buttons too', async () => {
    setup();
    await saveProfile('Work');
    await fireEvent.click(screen.getByRole('button', { name: 'Rename Work' }));
    await settle();
    await fireEvent.keyDown(screen.getByRole('button', { name: 'Save name' }), { key: 'Escape' });
    await settle();
    expect(screen.queryByRole('textbox', { name: 'New name for Work' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Rename Work' }));
  });

  it('after a delete, focuses the next profile\'s rename field while it is being renamed', async () => {
    setup();
    await saveProfile('Work');
    await saveProfile('Home');
    await fireEvent.click(screen.getByRole('button', { name: 'Rename Home' }));
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: 'Delete Work' }));
    await settle();
    await fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    await settle();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'New name for Home' }));
  });

  it('places the confirmation in the given container', async () => {
    setup({ inContainer: true });
    await saveProfile('Work');
    await fireEvent.click(screen.getByRole('button', { name: 'Delete Work' }));
    await settle();
    expect(screen.getByTestId('themed').contains(screen.getByRole('alertdialog'))).toBe(true);
  });

  it('names an exact family pair in light mode too', async () => {
    const families = [
      { id: 'standard', label: 'Standard', light: 'uifn-light', dark: 'uifn-dark' },
      { id: 'custom', label: 'Custom', light: 'uifn-light', dark: 'uifn-high-contrast-dark' },
    ];
    setup({ appearance: { scheme: { mode: 'light', dark: 'uifn-high-contrast-dark' } }, families });
    await saveProfile('Light custom');
    expect(summary('Light custom')['Color scheme']).toBe('Light · Custom');
  });

  it.each([
    ['throws', () => { throw new Error('quota'); }],
    ['returns false', () => false],
    ['rejects', () => Promise.reject(new Error('test-save-rejected'))],
    ['resolves to false', () => Promise.resolve(false)],
  ])('keeps an applied profile and says so when the appearance store %s', async (_case, save) => {
    const { store } = setup({ appearance: { shape: 'round' }, saveAppearance: save });
    await saveProfile('Round');
    await fireEvent.click(screen.getByRole('button', { name: 'Apply Round' }));
    await settle();
    expect(store.active?.name).toBe('Round');
    expect(shown()).toMatchObject({ shape: 'round' });
    expect(status()).toBe('The applied appearance could not be saved on this device, so it lasts only until the page is closed.');
  });

  it('shows no note when a save fails late after the appearance moved away and back', async () => {
    let reject: (error: unknown) => void = () => {};
    const saves = [() => new Promise((_resolve, fail) => { reject = fail; }), () => undefined];
    const { rerender } = setup({ appearance: { shape: 'round' }, saveAppearance: () => (saves.shift() ?? (() => undefined))() });
    await saveProfile('Round');
    await fireEvent.click(screen.getByRole('button', { name: 'Apply Round' }));
    await settle();
    const applied = shown();
    await rerender({ appearance: { shape: 'square' } });
    await settle();
    await rerender({ appearance: applied });
    await settle();
    reject(new Error('test-save-rejected'));
    await settle();
    expect(status()).toBe('');
  });

  it('says so when reading the result of a save throws', async () => {
    const result = Object.defineProperty({}, 'then', { get() { throw new Error('test-getter'); } });
    setup({ appearance: { shape: 'round' }, saveAppearance: () => result });
    await saveProfile('Round');
    await fireEvent.click(screen.getByRole('button', { name: 'Apply Round' }));
    await settle();
    expect(status()).toBe('The applied appearance could not be saved on this device, so it lasts only until the page is closed.');
  });

  it('shows no note when an asynchronous appearance store saves', async () => {
    setup({ appearance: { shape: 'round' }, saveAppearance: () => Promise.resolve(undefined) });
    await saveProfile('Round');
    await fireEvent.click(screen.getByRole('button', { name: 'Apply Round' }));
    await settle();
    expect(status()).toBe('');
  });

  it('cancels a rename on Escape before a containing overlay sees it, but not during composition', async () => {
    setup();
    await saveProfile('Work');
    await fireEvent.click(screen.getByRole('button', { name: 'Rename Work' }));
    await settle();
    const seen: boolean[] = [];
    const overlay = (event: Event) => { seen.push(event.defaultPrevented); };
    document.addEventListener('keydown', overlay, true);
    try {
      const field = screen.getByRole('textbox', { name: 'New name for Work' });
      await fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
      await settle();
      expect(screen.getByRole('textbox', { name: 'New name for Work' })).toBe(field);
      await fireEvent.keyDown(field, { key: 'Escape' });
      await settle();
      expect(seen).toEqual([false, true]);
      expect(screen.queryByRole('textbox', { name: 'New name for Work' })).toBeNull();
    } finally {
      document.removeEventListener('keydown', overlay, true);
    }
  });

  it('drops a pending delete and rename when the store is replaced', async () => {
    const { store, rerender } = setup();
    await saveProfile('Home');
    await fireEvent.click(screen.getByRole('button', { name: 'Delete Home' }));
    await settle();
    const other = createProfileStore(createMemoryProfileStorage(), { ...registry, createId: () => 'profile-1' });
    other.save('Work', store.list()[0]!.appearance);
    await rerender({ store: other });
    await settle();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(rowNames()).toEqual(['Work']);
    expect(other.list().map((profile) => profile.name)).toEqual(['Work']);
  });

  it('keeps the appearance-save note beside later status, and drops it once the appearance changes', async () => {
    const { store, rerender } = setup({ appearance: { shape: 'round' }, saveAppearance: () => false });
    await saveProfile('Round');
    await fireEvent.click(screen.getByRole('button', { name: 'Apply Round' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Delete Round' }));
    await settle();
    await fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    await settle();
    expect(store.list()).toEqual([]);
    expect(status()).toBe('The applied appearance could not be saved on this device, so it lasts only until the page is closed. The current appearance is not saved as a profile.');
    await rerender({ appearance: { shape: 'square' } });
    await settle();
    expect(status()).toBe('The current appearance is not saved as a profile.');
  });

  it('moves focus to the name field when a new store removes the focused rename field', async () => {
    const { rerender } = setup();
    await saveProfile('Work');
    await fireEvent.click(screen.getByRole('button', { name: 'Rename Work' }));
    await settle();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'New name for Work' }));
    await rerender({ store: createProfileStore(createMemoryProfileStorage(), registry) });
    await settle();
    expect(document.activeElement).toBe(nameField());
  });

  it('does not delete a profile that was replaced in the same store while confirming', async () => {
    const { store } = setup({ createId: () => 'fixed-id' });
    await saveProfile('Home');
    await fireEvent.click(screen.getByRole('button', { name: 'Delete Home' }));
    await settle();
    store.remove('fixed-id');
    store.save('Work', store.list()[0]?.appearance ?? ({} as never));
    await fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    await settle();
    expect(store.list().map((profile) => profile.name)).toEqual(['Work']);
    expect(rowNames()).toEqual(['Work']);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete Work' }));
  });

  it('moves focus to the name field when the profile being confirmed was removed meanwhile', async () => {
    const { store } = setup();
    await saveProfile('Home');
    await fireEvent.click(screen.getByRole('button', { name: 'Delete Home' }));
    await settle();
    store.remove(store.list()[0]!.id);
    await fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    await settle();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(nameField());
  });

  it('moves focus to the name field when a new store closes the delete confirmation', async () => {
    const { rerender } = setup();
    await saveProfile('Home');
    await fireEvent.click(screen.getByRole('button', { name: 'Delete Home' }));
    await settle();
    await rerender({ store: createProfileStore(createMemoryProfileStorage(), registry) });
    await settle();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(nameField());
  });

  it('does not bring the appearance-save note back once the choices moved away', async () => {
    const { rerender } = setup({ appearance: { shape: 'round' }, saveAppearance: () => false });
    await saveProfile('Round');
    await fireEvent.click(screen.getByRole('button', { name: 'Apply Round' }));
    expect(status()).toContain('The applied appearance could not be saved');
    const applied = shown();
    await rerender({ appearance: { shape: 'square' } });
    await settle();
    await rerender({ appearance: applied });
    await settle();
    expect(status()).toBe('');
  });

  it('names derived families from every registered theme, as the picker does', async () => {
    const light = FIRST_PARTY_THEMES['uifn-light'];
    const dark = FIRST_PARTY_THEMES['uifn-dark'];
    const themes = { acme: { theme: { ...light, name: 'acme' } }, 'acme-light': { theme: { ...light, name: 'acme-light' } }, 'acme-dark': { theme: { ...dark, name: 'acme-dark' } } };
    setup({ registry: { ...registry, themes }, appearance: { scheme: { mode: 'system', light: 'acme-light', dark: 'acme-dark' } } });
    await saveProfile('Acme');
    expect(summary('Acme')['Color scheme']).toBe('System · Acme light / Acme');
  });

  it('names the family a paired picker shows selected under the policy', async () => {
    const families = [
      { id: 'standard', label: 'Standard', light: 'uifn-light', dark: 'uifn-dark' },
      { id: 'custom', label: 'Custom', light: 'uifn-light', dark: 'uifn-high-contrast-dark' },
    ];
    const policy = definePolicy({ 'scheme.dark': { mode: 'fixed', value: 'uifn-high-contrast-dark' } }, registry);
    setup({ policy, families, appearance: { scheme: { mode: 'system', light: 'uifn-light', dark: 'uifn-high-contrast-dark' } } });
    await saveProfile('Shared');
    expect(summary('Shared')['Color scheme']).toBe('System · Standard');
  });

  it('summarises a profile as the policy applies it', async () => {
    const policy = definePolicy({
      'scheme.light': { mode: 'editable', options: ['uifn-light'], default: 'uifn-light' },
      'scheme.dark': { mode: 'editable', options: ['uifn-dark'], default: 'uifn-dark' },
      shape: { mode: 'fixed', value: 'square' },
    }, registry);
    setup({ policy, appearance: { scheme: { mode: 'system', light: 'uifn-high-contrast-light', dark: 'uifn-high-contrast-dark' }, shape: 'round' } });
    await saveProfile('Contrast');
    expect(summary('Contrast')).toMatchObject({ 'Color scheme': 'System · Standard', Shape: 'Square' });
  });

  it('only refreshes a stale row on Apply, Rename or Cancel when the store changed elsewhere', async () => {
    const { store, onapply } = setup({ createId: () => 'fixed-id', appearance: { shape: 'round' } });
    await saveProfile('Home');
    store.select(null);
    store.remove('fixed-id');
    store.save('Work', { ...store.list()[0]?.appearance, shape: 'square' } as never);
    await fireEvent.click(screen.getByRole('button', { name: 'Apply Home' }));
    await settle();
    expect(onapply).not.toHaveBeenCalled();
    expect(store.active).toBeUndefined();
    expect(rowNames()).toEqual(['Work']);

    await fireEvent.click(screen.getByRole('button', { name: 'Rename Work' }));
    await settle();
    store.rename('fixed-id', 'Desk');
    await fireEvent.input(screen.getByRole('textbox', { name: 'New name for Work' }), { target: { value: 'Office' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    await settle();
    expect(store.list().map((profile) => profile.name)).toEqual(['Desk']);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Rename Desk' }));

    await fireEvent.click(screen.getByRole('button', { name: 'Delete Desk' }));
    await settle();
    store.remove('fixed-id');
    await fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
    await settle();
    expect(screen.queryByRole('list', { name: 'Saved profiles' })).toBeNull();
    expect(document.activeElement).toBe(nameField());
  });

  it('names families as the picker does under the policy it is given', async () => {
    const light = FIRST_PARTY_THEMES['uifn-light'];
    const dark = FIRST_PARTY_THEMES['uifn-dark'];
    const themes = { acme: { theme: { ...light, name: 'acme' } }, 'acme-light': { theme: { ...light, name: 'acme-light' } }, 'acme-dark': { theme: { ...dark, name: 'acme-dark' } } };
    const reg = { ...registry, themes };
    const policy = definePolicy({
      'scheme.light': { mode: 'editable', options: ['acme-light'], default: 'acme-light' },
      'scheme.dark': { mode: 'editable', options: ['acme-dark'], default: 'acme-dark' },
    }, reg);
    setup({ registry: reg, policy, appearance: { scheme: { mode: 'system', light: 'acme-light', dark: 'acme-dark' } } });
    await saveProfile('Acme');
    expect(summary('Acme')['Color scheme']).toBe('System · Acme');
  });

  it('takes label overrides, extending the error messages', async () => {
    setup({ labels: { save: 'Keep', errors: { 'empty-name': 'Name it.' } } });
    await fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
    await settle();
    expect(screen.getByText('Name it.')).toBeTruthy();
    await fireEvent.input(nameField(), { target: { value: 'x'.repeat(61) } });
    await fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
    await settle();
    expect(screen.getByText('Use 60 or fewer characters for the profile name.')).toBeTruthy();
  });
});
